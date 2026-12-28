import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Title } from "../packages/core/catalog";
import { manifest, type Grant } from "../packages/core/grants";
import { Searches } from "../packages/core/search";
import { digest, type State } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { QBittorrent } from "../packages/core/transfer";
import { Jellyfin, sampleClip } from "../packages/core/video";
import { videoPath } from "../packages/core/intake";
import type { Pipeline } from "../packages/core/worker";

export async function publishSubtitleProof(
  storage: Storage,
  hash: string,
  languages: string[] = ["en"],
) {
  const dir = ["Downloads", "Complete"];
  const tracks = [];
  for (const language of languages) {
    const body = Buffer.from(
      "1\n00:00:00,100 --> 00:00:02,400\n" +
        (language === "en" ? "Check one" : "Prueba uno") +
        "\n\n2\n00:00:03,000 --> 00:00:05,800\n" +
        (language === "en" ? "Check two" : "Prueba dos") +
        "\n",
    );
    const name = "check-" + digest(body) + ".srt";
    await storage.publish(dir, name, body);
    tracks.push({
      name,
      hash: digest(body),
      language,
      full: true,
      forced: false,
      verifiedDriftMs: 0,
    });
  }
  const sidecar = "proof-" + hash + ".json";
  await storage.publish(
    dir,
    sidecar,
    Buffer.from(JSON.stringify({ verifiedFor: hash, tracks })),
  );
  return sidecar;
}

export function torrentGrant(input: {
  title: Title;
  unit: number;
  season?: number;
  name: string;
  hash: string;
  index: number;
  path: string;
  bytes: Buffer;
  sidecar?: string;
  issuer?: string;
}): Grant {
  return manifest([
    {
      title: input.title.id,
      kind: input.title.kind,
      year: input.title.year,
      season: input.season ?? 1,
      unit: input.unit,
      name: input.name,
      authorized: true,
      bytes: input.bytes.length,
      sha256: digest(input.bytes),
      via: {
        type: "torrent",
        hash: input.hash,
        index: input.index,
        path: input.path,
      },
      ...(input.sidecar ? { sidecar: input.sidecar } : {}),
      ...(input.issuer ? { issuer: input.issuer } : {}),
    },
  ])[0];
}

export async function clipFor(
  storage: Storage,
  season: number,
  unit: number,
  audioLanguage: "eng" | "jpn",
) {
  const clip = await sampleClip(storage, season, unit, audioLanguage);
  const bytes = Buffer.from(clip.bytes);
  return { bytes, hash: digest(bytes) };
}

type FakeFile = {
  name: string;
  index: number;
  priority: number;
  progress: number;
  size: number;
  bytes: Buffer;
};
type FakeTorrent = {
  hash: string;
  name: string;
  state: string;
  savePath: string;
  files: FakeFile[];
};
export type TorrentSpec = {
  name: string;
  files: { name: string; bytes: Buffer }[];
};
export type FakeQbittorrent = {
  http: typeof fetch;
  events: string[];
  transfers: { hash: string; index: number; name: string; bytes: number }[];
  torrents: Map<string, FakeTorrent>;
};

export function fakeQbittorrent(
  storage: Storage,
  specs: Map<string, TorrentSpec>,
  password = "synthetic-qbit-password",
): FakeQbittorrent {
  const torrents = new Map<string, FakeTorrent>();
  const events: string[] = [];
  const transfers: FakeQbittorrent["transfers"] = [];
  const sid = "synthetic-sid";
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const text = (value: string, headers: Record<string, string> = {}) =>
    new Response(value, { status: 200, headers });
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "http://127.0.0.1:8081");
    assert.equal(init?.redirect, "error");
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/v2/auth/login") {
      assert.equal(method, "POST");
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("username"), "media-manager");
      assert.equal(body.get("password"), password);
      return text("Ok.", { "set-cookie": "SID=" + sid + "; Path=/" });
    }
    assert.equal(new Headers(init?.headers).get("Cookie"), "SID=" + sid);
    if (url.pathname === "/api/v2/torrents/add") {
      const form = init?.body as FormData;
      assert.ok(form instanceof FormData);
      const match = /^magnet:\?xt=urn:btih:([a-f0-9]{40})$/i.exec(
        String(form.get("urls") ?? ""),
      );
      assert.ok(match, "expected magnet");
      const hash = match[1].toLowerCase();
      const spec = specs.get(hash);
      assert.ok(spec, "unexpected torrent hash " + hash);
      const savePath = String(form.get("savepath") ?? "");
      assert.equal(savePath, await storage.dir(["Downloads", "Incomplete"]));
      assert.equal(form.get("tags"), "media-manager");
      assert.equal(form.get("autoTMM"), "false");
      assert.equal(form.get("stopped"), "false");
      assert.equal(form.get("stopCondition"), "MetadataReceived");
      assert.equal(torrents.has(hash), false, "torrent staged twice");
      torrents.set(hash, {
        hash,
        name: spec.name,
        state: "stoppedUP",
        savePath,
        files: spec.files.map((file, index) => ({
          name: file.name,
          index,
          priority: 1,
          progress: 0,
          size: file.bytes.length,
          bytes: file.bytes,
        })),
      });
      events.push("add:" + hash);
      return text("Ok.");
    }
    if (url.pathname === "/api/v2/torrents/info") {
      const hash = url.searchParams.get("hashes") ?? "";
      const torrent = torrents.get(hash);
      if (!torrent) return json([]);
      const total = torrent.files.reduce((sum, file) => sum + file.size, 0);
      const downloaded = torrent.files.reduce(
        (sum, file) => sum + file.progress * file.size,
        0,
      );
      return json([
        {
          hash: torrent.hash,
          name: torrent.name,
          tags: "media-manager",
          save_path: torrent.savePath,
          state: torrent.state,
          progress: downloaded / total,
          downloaded,
        },
      ]);
    }
    if (url.pathname === "/api/v2/torrents/files") {
      const hash = url.searchParams.get("hash") ?? "";
      const torrent = torrents.get(hash);
      assert.ok(torrent, "files for missing torrent");
      return json(
        torrent.files.map(({ bytes: _bytes, ...file }) => file),
      );
    }
    if (url.pathname === "/api/v2/torrents/filePrio") {
      const body = new URLSearchParams(String(init?.body));
      const hash = body.get("hash") ?? "";
      const torrent = torrents.get(hash);
      assert.ok(torrent);
      const ids = (body.get("id") ?? "").split("|").filter(Boolean).map(Number);
      const priority = Number(body.get("priority"));
      assert.ok(priority === 0 || priority === 1);
      for (const id of ids) {
        const file = torrent.files.find((item) => item.index === id);
        assert.ok(file);
        file.priority = priority;
      }
      events.push("prio:" + hash + ":" + body.get("id") + ":" + priority);
      return text("Ok.");
    }
    if (url.pathname === "/api/v2/torrents/stop") {
      const body = new URLSearchParams(String(init?.body));
      const hash = body.get("hashes") ?? "";
      const torrent = torrents.get(hash);
      assert.ok(torrent);
      torrent.state = "stoppedUP";
      events.push("stop:" + hash);
      return text("Ok.");
    }
    if (url.pathname === "/api/v2/torrents/start") {
      const body = new URLSearchParams(String(init?.body));
      const hash = body.get("hashes") ?? "";
      const torrent = torrents.get(hash);
      assert.ok(torrent);
      assert.ok(["stoppedDL", "stoppedUP"].includes(torrent.state));
      torrent.state = "uploading";
      for (const file of torrent.files) {
        if (file.priority > 0 && file.progress < 1) {
          const target = join(torrent.savePath, ...file.name.split("/"));
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, file.bytes);
          file.progress = 1;
          transfers.push({
            hash,
            index: file.index,
            name: file.name,
            bytes: file.size,
          });
        }
      }
      events.push("start:" + hash);
      return text("Ok.");
    }
    assert.fail("unexpected qBittorrent route " + method + " " + url.pathname);
  };
  return { http, events, transfers, torrents };
}

export function qbittorrentClient(fake: FakeQbittorrent, password = "synthetic-qbit-password") {
  return new QBittorrent(fake.http, { readPassword: async () => password });
}

export function recordingHttp(
  handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
) {
  const calls: string[] = [];
  const errors: string[] = [];
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.origin + url.pathname + url.search);
    try {
      return await handler(url, init);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };
  return { http, calls, errors };
}

export async function grantKeys(state: State, request: string) {
  const rows = (
    await state.pool.query(
      "select key from discoveries where request=$1 and release->>'grant' is not null order by key",
      [request],
    )
  ).rows as { key: string }[];
  assert.ok(rows.length > 0, "expected at least one grant discovery");
  return rows.map((row) => row.key);
}

export async function runSearchUntilSettled(
  engine: Searches,
  state: State,
  request: string,
  max = 12,
) {
  for (let attempt = 0; attempt < max; attempt++) {
    const pending = (
      await state.pool.query(
        "select count(*)::int n from assets a join requests r on r.title=a.title and r.season=a.season where r.id=$1 and a.unit=any(r.units) and a.state='needs_source'",
        [request],
      )
    ).rows[0] as { n: number };
    if (!pending.n) return;
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
  }
  const steps = (
    await state.pool.query(
      "select ast.unit,a.state,a.error,a.progress,s.phase,s.summary from acquisition_steps a join assets ast on ast.id=a.asset join searches s on s.request=a.request where a.request=$1 order by ast.unit",
      [request],
    )
  ).rows;
  const assets = (
    await state.pool.query(
      "select a.unit,a.state,a.last_error from assets a join requests r on r.title=a.title and r.season=a.season where r.id=$1 and a.unit=any(r.units) order by a.unit",
      [request],
    )
  ).rows;
  throw Error("SEARCH_NOT_SETTLED " + JSON.stringify({ steps, assets }));
}

export async function processQueued(pipeline: Pipeline, state: State, request: string) {
  const rows = (
    await state.pool.query(
      "select a.id,a.unit from assets a join requests r on r.title=a.title and r.season=a.season where r.id=$1 and a.unit=any(r.units) and a.state='queued' order by a.unit",
      [request],
    )
  ).rows as { id: string; unit: number }[];
  for (const row of rows) await pipeline.process(row.id);
  return rows;
}

export type JellyfinItem = {
  Id: string;
  Path: string;
  Type: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
};

export async function jellyfinItems(storage: Storage) {
  const adapter = new Jellyfin(storage);
  const data = (await adapter.api(
    "Items?Recursive=true&IncludeItemTypes=Episode,Movie&Fields=Path&Limit=100",
  )) as { Items: JellyfinItem[] };
  return data.Items;
}

export async function expectedVideoPath(
  storage: Storage,
  title: Pick<Title, "kind" | "name" | "year">,
  season: number,
  unit: number,
) {
  const target = videoPath(title as Title, season, unit);
  return join(await storage.dir(target.parts), target.stem + ".mkv");
}

export async function assertJellyfinItem(
  storage: Storage,
  title: Pick<Title, "kind" | "name" | "year">,
  season: number,
  unit: number,
  expectedId?: string,
) {
  const file = await expectedVideoPath(storage, title, season, unit);
  for (let attempt = 0; attempt < 40; attempt++) {
    const items = await jellyfinItems(storage);
    const matches = items.filter((item) => item.Path === file);
    assert.equal(matches.length, 1, "expected one Jellyfin item for " + file);
    const item = matches[0];
    assert.equal(item.Type, title.kind === "tv" ? "Episode" : "Movie");
    if (expectedId) assert.equal(item.Id, expectedId);
    if (
      title.kind !== "tv" ||
      (item.ParentIndexNumber === season && item.IndexNumber === unit)
    )
      return item;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw Error("JELLYFIN_MAPPING_PENDING " + file);
}

export async function rescanKeepsId(
  storage: Storage,
  title: Pick<Title, "kind" | "name" | "year">,
  season: number,
  unit: number,
  hash: string,
  expectedId: string,
) {
  const file = await expectedVideoPath(storage, title, season, unit);
  const adapter = new Jellyfin(storage);
  assert.equal(await adapter.verify(file, hash), expectedId);
  const item = await assertJellyfinItem(storage, title, season, unit, expectedId);
  assert.equal(item.Id, expectedId);
  return item;
}
