import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import sharp from "sharp";
import { bookPath } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import {
  Komga,
  type KomgaSeries,
  type KomgaSeriesPoster,
  type SeriesArtLibrary,
} from "../packages/core/komga";
import {
  backfillSeriesPosters,
  ensureSeriesPoster,
  type ManagedSeriesPoster,
  type SeriesArtDeps,
  type SeriesArtLedger,
} from "../packages/core/series-art";
import { digest } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";

const NOW = "2026-12-22T00:00:00.000Z";

function escapeXml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function image(color: string) {
  return await sharp({
    create: { width: 120, height: 180, channels: 3, background: color },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function workspace(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "mm-series-art-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let verifies = 0;
  const storage: Pick<Storage, "verify" | "dir"> = {
    verify: async () => {
      verifies++;
      return { free: 100 * 1024 ** 3, total: 200 * 1024 ** 3 };
    },
    dir: async (parts: string[]) => {
      const path = join(root, ...parts);
      const stat = await lstat(path).catch(() => null);
      if (!stat?.isDirectory() || stat.isSymbolicLink()) {
        throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      }
      return path;
    },
  };
  return { root, storage, verifies: () => verifies };
}

async function writeLocalBook(
  root: string,
  title: Title,
  unit: number,
  options: {
    volumesOnly?: boolean;
    image?: Buffer;
    series?: string;
    year?: number;
    number?: number;
    language?: string;
    artwork?: boolean;
  } = {},
) {
  const dest = bookPath(
    { ...title, volumesOnly: options.volumesOnly ?? title.volumesOnly },
    unit,
  );
  const page = options.image ?? (await image("#336699"));
  const bookDir = join(root, ...dest.parts);
  await mkdir(bookDir, { recursive: true });
  const xml =
    "<ComicInfo><Series>" +
    escapeXml(options.series ?? title.name) +
    "</Series><Number>" +
    (options.number ?? unit) +
    "</Number><Year>" +
    (options.year ?? title.year) +
    "</Year><PageCount>1</PageCount>" +
    (options.language ? "<LanguageISO>" + options.language + "</LanguageISO>" : "") +
    "</ComicInfo>";
  await writeFile(
    join(bookDir, dest.name),
    Buffer.from(
      zipSync({ "0001.jpg": page, "ComicInfo.xml": strToU8(xml) }, { level: 0 }),
    ),
  );
  if (options.artwork !== false) {
    const artDir = join(root, "Artwork", dest.parts[2]);
    await mkdir(artDir, { recursive: true });
    await writeFile(join(artDir, dest.stem + ".jpg"), page);
  }
  return { dest, page };
}

class MemoryLedger implements SeriesArtLedger {
  readonly records = new Map<string, ManagedSeriesPoster>();
  async get(seriesId: string) {
    return this.records.get(seriesId);
  }
  async set(record: ManagedSeriesPoster) {
    this.records.set(record.seriesId, record);
  }
  async remove(seriesId: string) {
    this.records.delete(seriesId);
  }
}

class FakeKomga implements SeriesArtLibrary {
  readonly entries = new Map<
    string,
    {
      series: KomgaSeries;
      posters: KomgaSeriesPoster[];
      images: Map<string, Buffer>;
      generated: Buffer;
    }
  >();
  uploads = 0;
  deletes = 0;
  private sequence = 0;

  constructor(private generated: Buffer) {}

  async addSeries(
    collection: string,
    folder: string,
    title: Title,
    options: {
      metadataTitle?: string;
      releaseDate?: string;
      posters?: { id: string; type: string; selected: boolean; image: Buffer }[];
    } = {},
  ) {
    const id = "series-" + (this.entries.size + 1);
    const posters: KomgaSeriesPoster[] = [];
    const images = new Map<string, Buffer>();
    for (const poster of options.posters ?? []) {
      posters.push({ id: poster.id, type: poster.type, selected: poster.selected });
      images.set(poster.id, poster.image);
    }
    this.entries.set(collection + "/" + folder, {
      series: {
        id,
        libraryId: "lib-" + collection,
        name: folder,
        url: folder,
        deleted: false,
        metadata: {
          title: options.metadataTitle ?? title.name,
          releaseDate: options.releaseDate ?? `${title.year}-01-01`,
        },
      },
      posters,
      images,
      generated: this.generated,
    });
    return id;
  }

  async seriesFor(collection: string, folder: string) {
    return this.entries.get(collection + "/" + folder)?.series ?? null;
  }

  async listSeriesPosters(seriesId: string) {
    const entry = [...this.entries.values()].find((value) => value.series.id === seriesId);
    return entry ? entry.posters.map((poster) => ({ ...poster })) : [];
  }

  async readSeriesThumbnail(seriesId: string) {
    const entry = [...this.entries.values()].find((value) => value.series.id === seriesId);
    if (!entry) throw Error("KOMGA_HTTP");
    const selected = entry.posters.find((poster) => poster.selected);
    return selected ? Buffer.from(entry.images.get(selected.id) ?? Buffer.alloc(0)) : entry.generated;
  }

  async addSeriesPoster(seriesId: string, bytes: Buffer, selected = true) {
    const entry = [...this.entries.values()].find((value) => value.series.id === seriesId);
    if (!entry) throw Error("KOMGA_HTTP");
    this.uploads++;
    const id = "upload-" + ++this.sequence;
    if (selected) for (const poster of entry.posters) poster.selected = false;
    const poster: KomgaSeriesPoster = {
      id,
      type: "USER_UPLOADED",
      selected,
      mediaType: "image/jpeg",
      fileSize: bytes.length,
    };
    entry.posters.push(poster);
    entry.images.set(id, Buffer.from(bytes));
    return { ...poster };
  }

  async deleteSeriesPoster(seriesId: string, posterId: string) {
    const entry = [...this.entries.values()].find((value) => value.series.id === seriesId);
    if (!entry) throw Error("KOMGA_HTTP");
    this.deletes++;
    entry.posters = entry.posters.filter((poster) => poster.id !== posterId);
    entry.images.delete(posterId);
  }
}

function fakeFetch(routes: Record<string, () => Response | Promise<Response>>, calls?: string[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls?.push(`${init?.method ?? "GET"} ${url}`);
    const route = routes[url];
    if (!route) throw Error(`unexpected fetch ${url}`);
    return await route();
  }) as typeof fetch;
}

test("selects verified local volume 1 for manga and local issue 1 for comics, then stays idempotent", async (t) => {
  const { root, storage } = await workspace(t);
  const generated = await image("#111111");
  const komga = new FakeKomga(generated);
  const ledger = new MemoryLedger();
  const deps: SeriesArtDeps = { storage, komga, ledger, now: () => NOW };

  const manga: Title = {
    id: "manga:lantern",
    name: "Lantern",
    year: 2024,
    kind: "manga",
    aliases: [],
    volumesOnly: true,
  };
  const mangaPage = await image("#114488");
  const mangaBook = await writeLocalBook(root, manga, 1, {
    volumesOnly: true,
    image: mangaPage,
    language: "en",
  });
  const mangaSeries = await komga.addSeries("Manga", mangaBook.dest.parts[2], manga);

  const firstManga = await ensureSeriesPoster(deps, manga);
  assert.equal(firstManga.status, "selected");
  assert.equal(firstManga.source, "local-vol1");
  assert.equal(firstManga.provider, "local-book");
  assert.equal(firstManga.candidateSha256, digest(mangaPage));
  assert.equal(firstManga.thumbnailSha256, digest(mangaPage));
  assert.equal(komga.uploads, 1);
  assert.equal(ledger.records.get(mangaSeries)?.posterId, firstManga.posterId);

  const repeatManga = await ensureSeriesPoster(deps, manga);
  assert.equal(repeatManga.status, "unchanged");
  assert.equal(repeatManga.posterId, firstManga.posterId);
  assert.equal(komga.uploads, 1);
  assert.equal(komga.deletes, 0);

  const comic: Title = {
    id: "comic:night-watch",
    name: "Night Watch",
    year: 2025,
    kind: "comic",
    aliases: [],
  };
  const comicPage = await image("#884411");
  const comicBook = await writeLocalBook(root, comic, 1, { image: comicPage });
  await komga.addSeries("Comics", comicBook.dest.parts[2], comic);

  const firstComic = await ensureSeriesPoster(deps, comic);
  assert.equal(firstComic.status, "selected");
  assert.equal(firstComic.source, "local-issue1");
  assert.equal(firstComic.provider, "local-book");
  assert.equal(firstComic.candidateSha256, digest(comicPage));
  assert.equal(komga.uploads, 2);

  const repeatComic = await ensureSeriesPoster(deps, comic);
  assert.equal(repeatComic.status, "unchanged");
  assert.equal(komga.uploads, 2);
  assert.equal(komga.deletes, 0);
});

test("uses official VIZ volume 1 when local volume 1 is absent, then metadata art and earliest collected cover", async (t) => {
  const { root, storage } = await workspace(t);
  const generated = await image("#111111");
  const komga = new FakeKomga(generated);
  const ledger = new MemoryLedger();
  const vizImage = await image("#aa0000");
  const metadataImage = await image("#00aa00");
  const calls: string[] = [];
  const fetch = fakeFetch(
    {
      "https://dw9to29mmj727.cloudfront.net/products/1974747247.jpg": () =>
        new Response(new Uint8Array(vizImage), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      "https://images.mangabaka.dev/series/star-trail": () =>
        new Response(new Uint8Array(metadataImage), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
    },
    calls,
  );
  const deps: SeriesArtDeps = { storage, komga, ledger, fetch, now: () => NOW };

  const kagurabachi: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const chapterImage = await image("#222222");
  const chapter = await writeLocalBook(root, kagurabachi, 120, {
    image: chapterImage,
    language: "en",
  });
  await komga.addSeries("Manga", chapter.dest.parts[2], kagurabachi);
  const official = await ensureSeriesPoster(deps, kagurabachi);
  assert.equal(official.status, "selected");
  assert.equal(official.source, "trusted-official-vol1");
  assert.equal(official.provider, "VIZ");
  assert.equal(official.candidateSha256, digest(vizImage));
  assert.ok(calls.some((call) => call.includes("dw9to29mmj727.cloudfront.net")));

  const starTrail: Title = {
    id: "mangabaka:9",
    name: "Star Trail",
    year: 2022,
    kind: "manga",
    aliases: [],
    artwork: ["https://images.mangabaka.dev/series/star-trail"],
  };
  const starChapter = await writeLocalBook(root, starTrail, 3, {
    image: await image("#333333"),
    language: "en",
  });
  await komga.addSeries("Manga", starChapter.dest.parts[2], starTrail);
  const representative = await ensureSeriesPoster(deps, starTrail);
  assert.equal(representative.status, "selected");
  assert.equal(representative.source, "series-art");
  assert.equal(representative.provider, "images.mangabaka.dev");
  assert.equal(representative.candidateSha256, digest(metadataImage));

  const oldTale: Title = {
    id: "mangabaka:10",
    name: "Old Tale",
    year: 2001,
    kind: "manga",
    aliases: [],
  };
  const earliestImage = await image("#0000aa");
  const earliestBook = await writeLocalBook(root, oldTale, 2, {
    image: earliestImage,
    language: "en",
  });
  await writeLocalBook(root, oldTale, 10, {
    image: await image("#000099"),
    language: "en",
  });
  await komga.addSeries("Manga", earliestBook.dest.parts[2], oldTale);
  const earliest = await ensureSeriesPoster(deps, oldTale);
  assert.equal(earliest.status, "selected");
  assert.equal(earliest.source, "earliest-collected");
  assert.equal(earliest.provider, "local-book");
  assert.equal(earliest.candidateSha256, digest(earliestImage));
});

test("preserves manual or unknown custom posters and only replaces ledger-managed art", async (t) => {
  const { root, storage } = await workspace(t);
  const generated = await image("#111111");
  const komga = new FakeKomga(generated);
  const ledger = new MemoryLedger();
  const deps: SeriesArtDeps = { storage, komga, ledger, now: () => NOW };

  const manualTitle: Title = {
    id: "comic:manual",
    name: "Manual Cover",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const manualBook = await writeLocalBook(root, manualTitle, 1, { image: await image("#444444") });
  const manualImage = await image("#abcdef");
  await komga.addSeries("Comics", manualBook.dest.parts[2], manualTitle, {
    posters: [{ id: "manual-1", type: "USER_UPLOADED", selected: true, image: manualImage }],
  });
  const manual = await ensureSeriesPoster(deps, manualTitle);
  assert.equal(manual.status, "preserved-manual");
  assert.equal(manual.previousPosterId, "manual-1");
  assert.equal(komga.uploads, 0);
  assert.ok(manual.seriesId);
  assert.deepEqual(await komga.readSeriesThumbnail(manual.seriesId), manualImage);

  const sidecarTitle: Title = {
    id: "comic:sidecar",
    name: "Sidecar Cover",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const sidecarBook = await writeLocalBook(root, sidecarTitle, 1, { image: await image("#555555") });
  const sidecarImage = await image("#fedcba");
  await komga.addSeries("Comics", sidecarBook.dest.parts[2], sidecarTitle, {
    posters: [{ id: "side-1", type: "SIDECAR", selected: false, image: sidecarImage }],
  });
  const sidecar = await ensureSeriesPoster(deps, sidecarTitle);
  assert.equal(sidecar.status, "preserved-manual");
  assert.equal(komga.uploads, 0);
  assert.ok(sidecar.seriesId);
  assert.deepEqual(await komga.readSeriesThumbnail(sidecar.seriesId), generated);

  const managedTitle: Title = {
    id: "comic:managed",
    name: "Managed Cover",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const managedPage = await image("#666666");
  const managedBook = await writeLocalBook(root, managedTitle, 1, { image: managedPage });
  const oldImage = await image("#777777");
  const managedSeries = await komga.addSeries("Comics", managedBook.dest.parts[2], managedTitle, {
    posters: [{ id: "old-managed", type: "USER_UPLOADED", selected: true, image: oldImage }],
  });
  await ledger.set({
    seriesId: managedSeries,
    posterId: "old-managed",
    sha256: digest(oldImage),
    source: "local-issue1",
    provider: "local-book",
    evidence: "previous managed poster",
    titleId: managedTitle.id,
    updatedAt: NOW,
  });
  const replaced = await ensureSeriesPoster(deps, managedTitle);
  assert.equal(replaced.status, "replaced");
  assert.equal(replaced.posterId !== "old-managed", true);
  assert.equal(komga.uploads, 1);
  assert.equal(komga.deletes, 1);
  const posters = await komga.listSeriesPosters(managedSeries);
  assert.deepEqual(
    posters.map((poster) => poster.id),
    [replaced.posterId],
  );
  assert.equal(posters[0]?.selected, true);
  assert.equal(ledger.records.get(managedSeries)?.posterId, replaced.posterId);

  const repeat = await ensureSeriesPoster(deps, managedTitle);
  assert.equal(repeat.status, "unchanged");
  assert.equal(komga.uploads, 1);
  assert.equal(komga.deletes, 1);
});

test("leaves the default when art is unavailable, untrusted, invalid or identity is unverified", async (t) => {
  const { root, storage } = await workspace(t);
  const generated = await image("#111111");
  const komga = new FakeKomga(generated);
  const ledger = new MemoryLedger();
  const calls: string[] = [];
  const fetch = fakeFetch(
    {
      "https://images.mangabaka.dev/invalid": () =>
        new Response(new Uint8Array(Buffer.from("this is not a valid image ".repeat(4))), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
    },
    calls,
  );
  const deps: SeriesArtDeps = { storage, komga, ledger, fetch, now: () => NOW };

  const bare: Title = {
    id: "manga:bare",
    name: "Bare Shelf",
    year: 2020,
    kind: "manga",
    aliases: [],
  };
  await komga.addSeries("Manga", bookPath(bare, 1).parts[2], bare);
  const none = await ensureSeriesPoster(deps, bare);
  assert.equal(none.status, "no-candidate");
  assert.equal(komga.uploads, 0);
  assert.ok(none.seriesId);
  assert.deepEqual(await komga.readSeriesThumbnail(none.seriesId), generated);

  const untrusted: Title = {
    id: "manga:untrusted",
    name: "Untrusted Art",
    year: 2020,
    kind: "manga",
    aliases: [],
    artwork: ["https://evil.example/cover.jpg"],
  };
  await komga.addSeries("Manga", bookPath(untrusted, 1).parts[2], untrusted);
  const rejectedOrigin = await ensureSeriesPoster(deps, untrusted);
  assert.equal(rejectedOrigin.status, "no-candidate");
  assert.equal(calls.length, 0);

  const invalid: Title = {
    id: "manga:invalid",
    name: "Invalid Art",
    year: 2020,
    kind: "manga",
    aliases: [],
    artwork: ["https://images.mangabaka.dev/invalid"],
  };
  await komga.addSeries("Manga", bookPath(invalid, 1).parts[2], invalid);
  const rejectedImage = await ensureSeriesPoster(deps, invalid);
  assert.equal(rejectedImage.status, "no-candidate");
  assert.ok(rejectedImage.notes?.includes("metadata-art:ART_FORMAT"));
  assert.equal(komga.uploads, 0);

  const wrongRun: Title = {
    id: "comic:wrong-run",
    name: "Wrong Run",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const wrongBook = await writeLocalBook(root, wrongRun, 1, { image: await image("#888888") });
  await komga.addSeries("Comics", wrongBook.dest.parts[2], wrongRun, {
    metadataTitle: "Another Series",
  });
  const unverified = await ensureSeriesPoster(deps, wrongRun);
  assert.equal(unverified.status, "unverified");
  assert.equal(komga.uploads, 0);

  const wrongYear: Title = {
    id: "comic:wrong-year",
    name: "Wrong Year",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const wrongYearBook = await writeLocalBook(root, wrongYear, 1, {
    image: await image("#999999"),
  });
  await komga.addSeries("Comics", wrongYearBook.dest.parts[2], wrongYear, {
    releaseDate: "2023-01-01",
  });
  assert.equal((await ensureSeriesPoster(deps, wrongYear)).status, "unverified");
  assert.equal(komga.uploads, 0);

  const offline: SeriesArtDeps = {
    ...deps,
    storage: {
      verify: async () => {
        throw Error("VOLUME_OFFLINE");
      },
      dir: storage.dir,
    },
  };
  const offlineResult = await ensureSeriesPoster(offline, wrongYear);
  assert.equal(offlineResult.status, "error");
  assert.equal(offlineResult.error, "VOLUME_OFFLINE");
  await assert.rejects(() => backfillSeriesPosters(offline, [bare, wrongRun]), /VOLUME_OFFLINE/);
  assert.equal(komga.uploads, 0);
});

test("backfill runs multiple titles and reports missing series without touching them", async (t) => {
  const { root, storage } = await workspace(t);
  const komga = new FakeKomga(await image("#111111"));
  const ledger = new MemoryLedger();
  const deps: SeriesArtDeps = { storage, komga, ledger, now: () => NOW };

  const first: Title = {
    id: "comic:first",
    name: "First Title",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const firstBook = await writeLocalBook(root, first, 1, { image: await image("#123456") });
  await komga.addSeries("Comics", firstBook.dest.parts[2], first);

  const missing: Title = {
    id: "comic:missing",
    name: "Missing Title",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const results = await backfillSeriesPosters(deps, [first, missing]);
  assert.deepEqual(
    results.map((result) => result.status),
    ["selected", "no-series"],
  );
  assert.equal(komga.uploads, 1);
});

test("Komga client uses exact folder lookup and authenticated poster endpoints", async (t) => {
  const { root, storage } = await workspace(t);
  const folder = "Folder (2024)";
  const seriesDir = join(root, "Library", "Manga", folder);
  await mkdir(seriesDir, { recursive: true });
  const generated = await image("#111111");
  const uploaded = await image("#222222");
  const calls: { method: string; url: string; auth: string | null; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  const originalPassword = process.env.KOMGA_PASSWORD;
  process.env.KOMGA_PASSWORD = "synthetic-poster-password";
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalPassword === undefined) delete process.env.KOMGA_PASSWORD;
    else process.env.KOMGA_PASSWORD = originalPassword;
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ method, url, auth: headers.get("authorization"), body: init?.body });
    if (method === "GET" && url.endsWith("/api/v1/libraries")) {
      return Response.json([
        {
          id: "lib-manga",
          name: "Manga",
          root: join(root, "Library", "Manga"),
          scanOnStartup: false,
          emptyTrashAfterScan: false,
          scanInterval: "DISABLED",
        },
      ]);
    }
    if (method === "GET" && url.includes("/api/v1/series?library_id=lib-manga")) {
      return Response.json({
        last: true,
        content: [
          {
            id: "series-1",
            libraryId: "lib-manga",
            name: folder,
            url: seriesDir,
            deleted: false,
            metadata: { title: "Folder", releaseDate: "2024-01-01" },
          },
        ],
      });
    }
    if (method === "GET" && url.endsWith("/api/v1/series/series-1/thumbnails")) {
      return Response.json([]);
    }
    if (method === "GET" && url.endsWith("/api/v1/series/series-1/thumbnail")) {
      return new Response(new Uint8Array(generated), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    if (method === "POST" && url.endsWith("/api/v1/series/series-1/thumbnails?selected=true")) {
      return Response.json({
        id: "poster-1",
        type: "USER_UPLOADED",
        selected: true,
        mediaType: "image/jpeg",
        fileSize: uploaded.length,
      });
    }
    if (method === "DELETE" && url.endsWith("/api/v1/series/series-1/thumbnails/poster-1")) {
      return new Response(null, { status: 204 });
    }
    throw Error(`unexpected Komga request ${method} ${url}`);
  }) as typeof fetch;

  const komga = new Komga(storage as unknown as Storage);
  const series = await komga.seriesFor("Manga", folder);
  assert.equal(series?.id, "series-1");
  assert.deepEqual(await komga.listSeriesPosters("series-1"), []);
  assert.deepEqual(await komga.readSeriesThumbnail("series-1"), generated);
  const poster = await komga.addSeriesPoster("series-1", uploaded, true);
  assert.equal(poster.id, "poster-1");
  assert.equal(poster.selected, true);
  await komga.deleteSeriesPoster("series-1", "poster-1");

  const post = calls.find((call) => call.method === "POST");
  assert.ok(post);
  assert.equal(post.url, "http://127.0.0.1:25601/api/v1/series/series-1/thumbnails?selected=true");
  assert.ok(post.auth?.startsWith("Basic "));
  assert.ok(post.body instanceof FormData);
  const file = post.body.get("file");
  assert.ok(file instanceof Blob);
  assert.equal(file.type, "image/jpeg");
  assert.equal(file.size, uploaded.length);
  assert.equal(calls.filter((call) => call.auth === null).length, 0);
  assert.equal(calls.some((call) => call.url.endsWith("/api/v1/series?library_id=lib-manga&size=100&page=0")), true);
});
