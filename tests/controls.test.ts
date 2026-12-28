import test from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import timersPromises = require("node:timers/promises");
import type { Title } from "../packages/core/catalog";
import { command, control, instructions } from "../packages/core/controls";
import { decide, type Hit, type Verdict } from "../packages/core/selection";
import { QBittorrent } from "../packages/core/transfer";
import type { Storage } from "../packages/core/storage";
import { megaPath } from "../packages/core/mega";

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

type TelegramTestSearch = {
  request: string;
  actor: string;
  title: Title;
  season: number;
  units: number[];
  phase: string;
  attempt: number;
  revision: number;
  changed: Date;
  summary: string;
  enabled: boolean;
  expires: Date;
};
type TelegramTestDiscovery = {
  request: string;
  key: string;
  release: Hit;
  decision: Pick<Verdict, "key" | "outcome" | "units" | "reasons" | "quality">;
  attempt: number;
  rejected: boolean;
  accepted: boolean;
  pack: boolean;
};
class TelegramControlsMemory {
  readonly searches = new Map<string, TelegramTestSearch>();
  readonly discoveries = new Map<string, TelegramTestDiscovery>();
  readonly logs: { request: string; code: string; detail: string }[] = [];
  trustedTouched = false;
  manifestWrites = 0;
  private nextRequest = 1;

  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }
  async query(sqlText: string, params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const low = sql.toLowerCase();
    const p = params;
    if (low.includes("trusted_sources")) {
      this.trustedTouched = true;
      throw Error("TRUSTED_SOURCES_TOUCHED");
    }
    if (low.startsWith("select 1 from owner_channels")) {
      const actor = String(p[0]);
      const allowed = /^telegram:[0-9]+$/.test(actor) || actor === "web:owner";
      return this.ok(allowed ? [{ ok: 1 }] : [], allowed ? 1 : 0);
    }
    if (low.startsWith("select s.*,r.actor,r.season,r.title,r.units,t.data->>'year' as catalog_year")) {
      const [actor, pattern] = [String(p[0]), String(p[1])];
      const prefix = pattern.endsWith("%") ? pattern.slice(0, -1) : pattern;
      return this.ok(
        [...this.searches.values()]
          .filter((row) => row.actor === actor && row.request.startsWith(prefix))
          .sort((a, b) => b.changed.getTime() - a.changed.getTime())
          .slice(0, 15)
          .map((row) => ({
            request: row.request,
            phase: row.phase,
            attempt: row.attempt,
            revision: row.revision,
            changed: row.changed,
            summary: row.summary,
            enabled: row.enabled,
            expires: row.expires,
            actor: row.actor,
            season: row.season,
            title: row.title.id,
            units: [...row.units],
            catalog_year: String(row.title.year),
            name: row.title.name,
            kind: row.title.kind,
            title_data: row.title,
            expired: row.expires.getTime() <= Date.now(),
          })),
      );
    }
    if (low.startsWith("select * from discoveries where request=$1 and key like $2")) {
      const [request, pattern, attempt, anyAttempt] = [
        String(p[0]),
        String(p[1]).replace(/%$/, ""),
        Number(p[2]),
        Boolean(p[3]),
      ];
      return this.ok(
        [...this.discoveries.values()]
          .filter(
            (row) =>
              row.request === request &&
              row.key.startsWith(pattern) &&
              (row.attempt === attempt || anyAttempt),
          )
          .slice(0, 2),
      );
    }
    if (low.startsWith("update searches set enabled=true where request=$1")) {
      const row = this.searches.get(String(p[0]));
      if (!row) return this.ok([], 0);
      row.enabled = true;
      return this.ok([], 1);
    }
    if (low.startsWith("update searches set phase=$2,due=now(),changed=now(),revision=revision+1")) {
      const row = this.searches.get(String(p[0]));
      if (!row) return this.ok([], 0);
      row.phase = String(p[1]);
      row.summary = String(p[2]);
      row.revision++;
      row.changed = new Date();
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set accepted=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.accepted = true;
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set pack=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.pack = true;
      return this.ok([], 1);
    }
    if (low.startsWith("insert into search_log(request,code,detail)")) {
      this.logs.push({ request: String(p[0]), code: String(p[1]), detail: String(p[2]) });
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "select * from discoveries where request=$1 and attempt=$2 order by priority,key limit 6 offset $3",
      )
    ) {
      const offset = Number(p[2] ?? 0) * 6;
      return this.ok(
        [...this.discoveries.values()]
          .filter((row) => row.request === String(p[0]) && row.attempt === Number(p[1]))
          .sort((a, b) => a.key.localeCompare(b.key))
          .slice(offset, offset + 6),
      );
    }
    if (
      low.startsWith(
        "select state,progress,error from acquisition_steps where request=$1 order by asset limit 6",
      )
    )
      return this.ok([]);
    throw Error("UNEXPECTED_QUERY: " + sql);
  }

  seed(
    title: Title,
    release: Hit,
    options: {
      actor?: string;
      season?: number;
      units?: number[];
      key?: string;
      decision?: Pick<Verdict, "key" | "outcome" | "units" | "reasons" | "quality">;
      pack?: boolean;
      rejected?: boolean;
    } = {},
  ) {
    const request = "11111111-1111-4111-8111-" + String(this.nextRequest++).padStart(12, "0");
    const key = options.key ?? "abcdef0123456789abcdef01";
    const season = options.season ?? 1;
    const units = options.units ?? [1];
    const [verdict] = decide({ data: title, season, units }, [release]);
    const decision = options.decision ?? {
      key: verdict.key,
      outcome: verdict.outcome,
      units: verdict.units,
      reasons: verdict.reasons,
      quality: verdict.quality,
    };
    this.searches.set(request, {
      request,
      actor: options.actor ?? "telegram:42",
      title,
      season,
      units: [...units],
      phase: "review",
      attempt: 1,
      revision: 0,
      changed: new Date(),
      summary: "",
      enabled: false,
      expires: new Date(Date.now() + 86400000),
    });
    this.discoveries.set(request + "|" + key, {
      request,
      key,
      release,
      decision,
      attempt: 1,
      rejected: options.rejected ?? false,
      accepted: false,
      pack: options.pack ?? false,
    });
    return {
      request,
      key,
      short: request.slice(0, 8),
      keyShort: key.slice(0, 12),
      search: () => this.searches.get(request)!,
      discovery: () => this.discoveries.get(request + "|" + key)!,
    };
  }
  asPool() {
    return this as unknown as PoolClient;
  }
}

const unseenTitles: Record<string, Title> = {
  movie: {
    id: "unseen:film-amber",
    name: "Amber Meridian",
    year: 2031,
    kind: "movie",
    aliases: [],
  },
  tv: {
    id: "unseen:tv-harbor",
    name: "Harbor Ledger",
    year: 2030,
    kind: "tv",
    aliases: [],
    seasons: [{ total: 8, released: 8 }],
  },
  anime: {
    id: "unseen:anime-ferry",
    name: "Star Ferry",
    year: 2027,
    kind: "anime",
    aliases: [],
    seasons: [{ total: 12, released: 12 }],
  },
  animeMovie: {
    id: "unseen:animemovie-voyage",
    name: "Star Ferry Voyage",
    year: 2027,
    kind: "animeMovie",
    aliases: [],
  },
  comic: {
    id: "unseen:comic-lantern",
    name: "Signal Lantern",
    year: 2029,
    kind: "comic",
    aliases: [],
  },
  manga: {
    id: "unseen:manga-tempest",
    name: "Paper Tempest",
    year: 2028,
    kind: "manga",
    aliases: [],
  },
};

function videoRelease(kind: "movie" | "tv" | "anime" | "animeMovie", overrides: Partial<Hit> = {}): Hit {
  const names: Record<typeof kind, string> = {
    movie: "Amber Meridian 2031 1080p WEB-DL",
    tv: "Harbor Ledger S01E01 1080p WEB-DL",
    anime: "Star Ferry S01E01 1080p BD",
    animeMovie: "Star Ferry Voyage 2027 1080p BD",
  };
  return {
    provider: kind === "tv" || kind === "movie" ? "prowlarr" : "nyaa",
    ref: kind === "tv" || kind === "movie" ? "1:abc" : "/view/42",
    name: names[kind],
    infoHash: "c".repeat(40),
    seeds: 5,
    issuer: "Independent Indexer",
    bytes: 4096,
    ...overrides,
  };
}

test("bounded Telegram authorization approves unseen film, TV and both anime types once without manifest or standing trust", async () => {
  for (const kind of ["movie", "tv", "anime", "animeMovie"] as const) {
    const memory = new TelegramControlsMemory();
    const release = videoRelease(kind);
    const seeded = memory.seed(unseenTitles[kind], release);
    const template = await control(
      memory.asPool(),
      "telegram:42",
      `/template ${seeded.short} ${seeded.keyShort} 1`,
    );
    assert.match(template, /Eligible for one-time Telegram authorization/);
    assert.doesNotMatch(template, /\.runtime\/sources\.json|sources manifest/i);
    const reply = await control(
      memory.asPool(),
      "telegram:42",
      `/approve ${seeded.request} ${seeded.key}`,
    );
    assert.match(reply, /^Approved /);
    assert.match(reply, /once for this exact release by Telegram/);
    assert.match(reply, /No standing trust, manifest, pack or bypass/);
    assert.equal(seeded.discovery().accepted, true);
    assert.equal(seeded.search().enabled, true);
    assert.equal(memory.trustedTouched, false);
    assert.equal(memory.manifestWrites, 0);
    assert.equal(memory.logs.filter((row) => row.code === "REVIEW").length, 1);

    const localMemory = new TelegramControlsMemory();
    const localSeed = localMemory.seed(unseenTitles[kind], release, { actor: "local" });
    const localReply = await control(
      localMemory.asPool(),
      "local",
      `/approve ${localSeed.request} ${localSeed.key}`,
    );
    assert.match(localReply, /Discovery only\. Verify permissions/);
    assert.doesNotMatch(localReply, /\.runtime\/sources\.json/);
    assert.equal(localSeed.discovery().accepted, false);
    assert.equal(localSeed.search().enabled, false);
  }
});

test("bounded Telegram authorization covers unseen comic and manga through supported book offers without manifest", async () => {
  const comicMemory = new TelegramControlsMemory();
  const comicRelease: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-lantern-1/",
    name: "Signal Lantern #1 (2029) (Digital)",
    issuer: "Signal Press",
    mirrors: ["pixeldrain:abc12345"],
    bytes: 2048,
  };
  const comic = comicMemory.seed(unseenTitles.comic, comicRelease);
  const comicReply = await control(
    comicMemory.asPool(),
    "telegram:42",
    `/approve ${comic.request} ${comic.key}`,
  );
  assert.match(comicReply, /^Approved /);
  assert.match(comicReply, /enabled acquisition for this exact book discovery/);
  assert.equal(comic.discovery().accepted, true);
  assert.equal(comic.search().enabled, true);
  assert.equal(comicMemory.trustedTouched, false);

  const mangaMemory = new TelegramControlsMemory();
  const mangaRelease: Hit = {
    provider: "nyaa",
    ref: "/view/777",
    name: "Paper Tempest c001 (2028) (Digital) (English)",
    infoHash: "d".repeat(40),
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Tempest c001.cbz"],
    bytes: 1024,
    language: "en",
  };
  const manga = mangaMemory.seed(unseenTitles.manga, mangaRelease);
  const mangaReply = await control(
    mangaMemory.asPool(),
    "telegram:42",
    `/approve ${manga.request} ${manga.key}`,
  );
  assert.match(mangaReply, /^Approved /);
  assert.equal(manga.discovery().accepted, true);
  assert.equal(manga.search().enabled, true);
  assert.equal(mangaMemory.trustedTouched, false);
});

test("bounded Telegram authorization refuses zero or unknown seeder manga torrents before book offer", async () => {
  for (const seeds of [0, undefined]) {
    const memory = new TelegramControlsMemory();
    const release: Hit = {
      provider: "nyaa",
      ref: "/view/778",
      name: "Paper Tempest c001 (2028) (Digital) (English)",
      infoHash: "e".repeat(40),
      seeds,
      issuer: "uploader",
      files: ["Paper Tempest c001.cbz"],
      bytes: 1024,
      language: "en",
    };
    const manga = memory.seed(unseenTitles.manga, release);
    const reply = await control(
      memory.asPool(),
      "telegram:42",
      `/approve ${manga.request} ${manga.key}`,
    );
    assert.match(
      reply,
      /No confirmed seeder; cannot approve a zero\/unknown-seeder torrent\./,
    );
    assert.equal(manga.discovery().accepted, false);
    assert.equal(manga.search().enabled, false);
  }
});

test("bounded Telegram authorization refuses generic URLs, unsupported providers, bad hashes, identity mismatches, extras and cross-actor requests", async () => {
  const memory = new TelegramControlsMemory();
  const movie = unseenTitles.movie;
  const cases: {
    name: string;
    release: Hit;
    expected?: RegExp;
    options?: Parameters<TelegramControlsMemory["seed"]>[2];
  }[] = [
    {
      name: "web URL",
      release: {
        provider: "web",
        ref: "https://example.invalid/amber",
        name: "Amber Meridian 2031 1080p",
        bytes: 4096,
      },
    },
    {
      name: "archive link",
      release: {
        provider: "archive",
        ref: "https://archive.org/details/amber",
        name: "Amber Meridian 2031 1080p",
        bytes: 4096,
      },
    },
    {
      name: "uppercase hash",
      release: videoRelease("movie", { infoHash: "C".repeat(40) }),
    },
    {
      name: "short hash",
      release: videoRelease("movie", { infoHash: "abc" }),
    },
    {
      name: "missing hash",
      release: videoRelease("movie", { infoHash: undefined }),
    },
    {
      name: "bad bytes",
      release: videoRelease("movie", { bytes: 0 }),
    },
    {
      name: "zero seeders",
      release: videoRelease("movie", { seeds: 0 }),
      expected: /No confirmed seeder; cannot approve a zero\/unknown-seeder torrent\./,
    },
    {
      name: "unknown seeders",
      release: videoRelease("movie", { seeds: undefined }),
      expected: /No confirmed seeder; cannot approve a zero\/unknown-seeder torrent\./,
    },
    {
      name: "extras without pack consent",
      release: videoRelease("movie", { extra: true }),
    },
    {
      name: "independent identity mismatch",
      release: videoRelease("movie", { name: "Other Film 2031 1080p WEB-DL" }),
      options: {
        decision: { key: "spoofed", outcome: "review", units: [1], reasons: [], quality: 1 },
      },
    },
  ];
  for (const item of cases) {
    const seeded = memory.seed(movie, item.release, item.options);
    const reply = await control(
      memory.asPool(),
      "telegram:42",
      `/approve ${seeded.request} ${seeded.key}`,
    );
    assert.match(
      reply,
      item.expected ?? /Discovery only\. One-time Telegram authorization requires/,
      item.name,
    );
    assert.doesNotMatch(
      reply,
      /\.runtime\/sources\.json|add this release to the local sources manifest/i,
      item.name,
    );
    assert.equal(seeded.discovery().accepted, false, item.name);
    assert.equal(seeded.search().enabled, false, item.name);
  }

  const wrongEpisode = memory.seed(
    unseenTitles.tv,
    videoRelease("tv", { name: "Harbor Ledger S01E02 1080p WEB-DL" }),
    {
      units: [1],
      decision: { key: "spoofed", outcome: "review", units: [1], reasons: [], quality: 1 },
    },
  );
  assert.match(
    await control(
      memory.asPool(),
      "telegram:42",
      `/approve ${wrongEpisode.request} ${wrongEpisode.key}`,
    ),
    /Discovery only\. One-time Telegram authorization requires/,
  );
  assert.equal(wrongEpisode.discovery().accepted, false);

  const eligible = memory.seed(movie, videoRelease("movie"));
  assert.match(
    await control(memory.asPool(), "telegram:99", `/approve ${eligible.short} ${eligible.keyShort}`),
    /Use a unique request ID/,
  );
  assert.equal(eligible.discovery().accepted, false);
  assert.equal(eligible.search().enabled, false);

  assert.match(
    await control(memory.asPool(), "telegram:42", `/trust ${eligible.request} ${eligible.key}`),
    /Discovery only\. Verify permissions/,
  );
  assert.equal(eligible.discovery().accepted, false);
  assert.equal(memory.trustedTouched, false);

  const local = memory.seed(movie, videoRelease("movie"), { actor: "local" });
  assert.match(
    await control(memory.asPool(), "local", `/approve ${local.request} ${local.key}`),
    /Discovery only\. Verify permissions/,
  );
  assert.equal(local.discovery().accepted, false);
  assert.equal(local.search().enabled, false);
  assert.equal(memory.trustedTouched, false);
  assert.equal(memory.manifestWrites, 0);
});

test("owner-scoped acquisition disable command is documented and rejects malformed requests without database access", async () => {
  assert.equal(command.test("/unacquire 12345678 7"), true);
  assert.match(instructions, /\/unacquire ID REVISION/);
  const db = {
    query: async () => {
      throw Error("DB_ACCESSED");
    },
  } as unknown as PoolClient;
  assert.match(await control(db, "local", "/unacquire bad 7"), /No changes made/);
  assert.match(await control(db, "local", "/unacquire 12345678"), /No changes made/);
});

test("/results shows the revision and closed search retry or acquire returns guidance not help", async () => {
  const memory = new TelegramControlsMemory();
  const seeded = memory.seed(unseenTitles.movie, videoRelease("movie"));
  seeded.search().revision = 7;
  const results = await control(memory.asPool(), "telegram:42", `/results ${seeded.short}`);
  assert.match(results, /revision 7/);
  assert.doesNotMatch(results, /Use \/lookup movie/);
  seeded.search().phase = "complete";
  const retry = await control(memory.asPool(), "telegram:42", `/retry ${seeded.short}`);
  assert.match(retry, /already complete|closed/i);
  assert.doesNotMatch(retry, /Use \/lookup movie/);
  const acquire = await control(memory.asPool(), "telegram:42", `/acquire ${seeded.short}`);
  assert.match(acquire, /already complete|closed/i);
  assert.doesNotMatch(acquire, /Use \/lookup movie/);
});

test("MEGAcmd only accepts a specific owner account path, no keys or patterns", () => {
  assert.equal(megaPath("/Books/My sample.cbz"), "My sample.cbz");
  for (const input of ["https://mega.nz/file/a#key", "/../foo.cbz", "/books/*.cbz", "--help", "/books"])
    assert.throws(() => megaPath(input));
});
test("torrent start requires managed stopped state and re-read priorities, stop never deletes", async (t) => {
  const hash = "a".repeat(40);
  const old = process.env.QBIT_SID;
  process.env.QBIT_SID = "test";
  const waits: number[] = [];
  const restoreWait = replaceProperty(timersPromises, "setTimeout", (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  });
  t.after(restoreWait);
  const storage = {
    dir: async () => "managed",
    verify: async () => ({ free: 2 ** 40 }),
  } as unknown as Storage;
  let priorities = [0, 1],
    folder = "managed";
  const actions: string[] = [];
  const qb = new QBittorrent(async (url, opt) => {
    const route = new URL(String(url)).pathname.split("/").at(-1) ?? "";
    if (route === "info")
      return Response.json([{ hash, state: "stoppedDL", tags: "media-manager", save_path: folder }]);
    if (route === "files")
      return Response.json(
        priorities.map((priority, index) => ({ index, name: index + ".mkv", size: 1024, priority })),
      );
    assert.equal(opt?.method, "POST");
    actions.push(route);
    return new Response("");
  });
  try {
    await assert.rejects(qb.start(storage, hash, [0]), /SELECTION_NOT_CONFIRMED/);
    assert.deepEqual(waits, Array(20).fill(250));
    assert.ok(!actions.includes("start"));
    priorities = [1, 0];
    await qb.start(storage, hash, [0]);
    await qb.stop(storage, hash);
    assert.deepEqual(actions.slice(-2), ["start", "stop"]);
    folder = "external";
    await assert.rejects(qb.stop(storage, hash), /UNMANAGED_TORRENT/);
  } finally {
    restoreWait();
    if (old) process.env.QBIT_SID = old;
    else delete process.env.QBIT_SID;
  }
});

test("anime movie grant drafts follow the movie subtitle rule", async () => {
  const memory = new TelegramControlsMemory();
  const seeded = memory.seed(unseenTitles.animeMovie, videoRelease("animeMovie"), {
    actor: "local",
  });
  const reply = await control(
    memory.asPool(),
    "local",
    `/template ${seeded.short} ${seeded.keyShort} 1`,
  );
  assert.match(reply, /anime movie drafts import without subtitles/);
  const draft = JSON.parse(reply.split("\n").slice(1).join("\n"));
  assert.equal("sidecar" in draft, false);
});

test("season-pack video grant drafts map only the requested episode file path and refuse missing or ambiguous episodes", async () => {
  const memory = new TelegramControlsMemory();
  const release = videoRelease("tv", {
    name: "Harbor Ledger S01 1080p COMPLETE",
    files: [
      "Season 01/Harbor.Ledger.S01E01.1080p.mkv",
      "Season 01/Harbor.Ledger.S01E01.1080p.sample.mkv",
      "Season 01/Harbor.Ledger.S01E02.1080p.mkv",
      "Season 01/Harbor.Ledger.S01E02.en.srt",
    ],
  });
  const one = memory.seed(unseenTitles.tv, release, { actor: "local", units: [1] });
  const first = await control(memory.asPool(), "local", `/template ${one.request} ${one.keyShort} 1`);
  assert.match(first, /Season-pack grants are one entry per requested episode/);
  const draft = JSON.parse(first.split("\n").slice(1).join("\n"));
  assert.equal(draft.unit, 1);
  assert.equal(draft.authorized, false);
  assert.equal(draft.via.type, "torrent");
  assert.equal(draft.via.path, "Season 01/Harbor.Ledger.S01E01.1080p.mkv");

  const two = memory.seed(unseenTitles.tv, release, { actor: "local", units: [2] });
  const second = await control(memory.asPool(), "local", `/template ${two.request} ${two.keyShort} 2`);
  const secondDraft = JSON.parse(second.split("\n").slice(1).join("\n"));
  assert.equal(secondDraft.unit, 2);
  assert.equal(secondDraft.via.path, "Season 01/Harbor.Ledger.S01E02.1080p.mkv");

  const missing = memory.seed(unseenTitles.tv, release, { actor: "local", units: [3] });
  const third = await control(
    memory.asPool(),
    "local",
    `/template ${missing.request} ${missing.keyShort} 3`,
  );
  assert.match(third, /Season-pack video grants are generated per requested episode/);
  assert.doesNotMatch(third, /"authorized"/);

  const ambiguous = videoRelease("tv", {
    name: "Harbor Ledger S01 1080p COMPLETE",
    files: ["Season 01/Harbor.Ledger.S01E01.1080p.mkv", "Season 01/Alt/Harbor.Ledger.S01E01.1080p.mkv"],
  });
  const both = memory.seed(unseenTitles.tv, ambiguous, { actor: "local", units: [1] });
  assert.match(
    await control(memory.asPool(), "local", `/template ${both.request} ${both.keyShort} 1`),
    /Season-pack video grants are generated per requested episode/,
  );
});
