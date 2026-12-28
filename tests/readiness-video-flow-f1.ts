import assert from "node:assert/strict";
import { Acquisition } from "../packages/core/acquire";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { State } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { Pipeline } from "../packages/core/worker";
import {
  assertJellyfinItem,
  clipFor,
  expectedVideoPath,
  fakeQbittorrent,
  grantKeys,
  jellyfinItems,
  processQueued,
  qbittorrentClient,
  recordingHttp,
  rescanKeepsId,
  runSearchUntilSettled,
  torrentGrant,
} from "./readiness-video-flow-fixtures";

export async function runF1() {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  let reopened: State | undefined;
  let pipeline: Pipeline | undefined;
  let reopenedPipeline: Pipeline | undefined;
  const previousKey = process.env.PROWLARR_KEY;
  const previousBrave = process.env.BRAVE_SEARCH_KEY;
  const previousSid = process.env.QBIT_SID;
  process.env.PROWLARR_KEY = "synthetic-prowlarr-key";
  process.env.QBIT_SID = "synthetic-sid";
  delete process.env.BRAVE_SEARCH_KEY;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    const storage = new Storage();
    pipeline = new Pipeline(state);
    const title: Title = {
      id: "movie:readiness-signal-harbor-flow",
      name: "Signal Harbor",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state!.put(db, title));
    const clip = await clipFor(storage, 1, 1, "eng");
    const hash = "a".repeat(40);
    const releaseName = "Signal Harbor 2026 1080p WEB-DL";
    const path = releaseName + ".mkv";
    const grant = torrentGrant({
      title,
      unit: 1,
      name: releaseName,
      hash,
      index: 0,
      path,
      bytes: clip.bytes,
    });
    const fake = fakeQbittorrent(
      storage,
      new Map([[hash, { name: releaseName, files: [{ name: path, bytes: clip.bytes }] }]]),
    );
    const provider = recordingHttp((url, init) => {
      if (url.hostname === "archive.org")
        return Response.json({ response: { docs: [] } });
      assert.equal(url.origin, "http://127.0.0.1:9696");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("X-Api-Key"), "synthetic-prowlarr-key");
      if (url.pathname === "/api/v1/indexer")
        return Response.json([
          { id: 7, name: "1337x", enable: true, protocol: "torrent", supportsSearch: true },
        ]);
      if (url.pathname === "/api/v1/search") {
        assert.equal(url.searchParams.get("indexerIds"), "7");
        return Response.json([
          {
            title: releaseName,
            guid: "fixture-signal-harbor",
            indexerId: 7,
            size: clip.bytes.length,
            seeders: 8,
            infoHash: hash,
            protocol: "torrent",
          },
          {
            title: "Signal Harbor 1998 1080p",
            guid: "fixture-signal-harbor-decoy",
            indexerId: 7,
            size: clip.bytes.length,
            seeders: 8,
            infoHash: "b".repeat(40),
            protocol: "torrent",
          },
        ]);
      }
      assert.fail("unexpected synthetic Prowlarr route " + url.pathname);
    });
    const requests = new Requests(
      state,
      () => ({ search: async () => [title] }) as never,
      undefined,
      { suggest: async () => undefined } as never,
    );
    const offer = await requests.handle("local", "f1-offer", "download the Signal Harbor movie 2026");
    assert.match(offer.text, /Signal Harbor \(2026, movie\)/);
    const confirmed = await requests.handle("local", "f1-confirm", "yes");
    assert.ok(confirmed.request);
    const request = confirmed.request;
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbittorrentClient(fake)),
      new Discovery(state, provider.http),
      async () => [grant],
    );
    await engine.run(request);
    assert.ok(provider.calls.some((call) => call.includes("/api/v1/search?")));
    assert.deepEqual(provider.errors, []);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [request])).rows[0]
        .phase,
      "review",
    );
    const key = (await grantKeys(state, request))[0];
    const wrongActor = await state.tx((db) =>
      control(db, "telegram:999", `/approve ${request} ${key}`),
    );
    assert.match(wrongActor, /not found|No matching|request/i);
    assert.equal(
      (
        await state.pool.query(
          "select accepted from discoveries where request=$1 and key=$2",
          [request, key],
        )
      ).rows[0].accepted,
      false,
    );
    assert.equal(fake.transfers.length, 0);
    const approved = await state.tx((db) => control(db, "local", `/approve ${request} ${key}`));
    assert.match(approved, /Approved/i);
    const acquired = await state.tx((db) => control(db, "local", `/acquire ${request}`));
    assert.match(acquired, /enabled/i);
    await runSearchUntilSettled(engine, state, request);
    assert.equal(fake.transfers.length, 1);
    assert.equal(fake.transfers[0].hash, hash);
    assert.equal(fake.transfers[0].name, path);
    await processQueued(pipeline, state, request);
    const asset = (
      await state.pool.query(
        "select id,state,hash,filename,report from assets where title=$1 and season=1 and unit=1",
        [title.id],
      )
    ).rows[0] as {
      id: string;
      state: string;
      hash: string;
      filename: string;
      report: {
        remote: string;
        ready: boolean;
        pendingSubtitles: { status: string; verifiedFor: string; languages: string[] };
        subtitles: { ready: boolean; missing: string[] };
      };
    };
    assert.equal(asset.state, "available");
    assert.equal(asset.hash, clip.hash);
    assert.equal(asset.report.ready, false);
    assert.equal(asset.report.pendingSubtitles.status, "pending");
    assert.equal(asset.report.pendingSubtitles.verifiedFor, clip.hash);
    assert.deepEqual(asset.report.pendingSubtitles.languages, ["en"]);
    assert.equal(asset.report.subtitles.ready, false);
    assert.deepEqual(asset.report.subtitles.missing, ["en"]);
    const source = (
      await state.pool.query("select evidence from sources where asset=$1", [asset.id])
    ).rows[0] as { evidence: { pendingSubtitles: { status: string; verifiedFor: string } } };
    assert.equal(source.evidence.pendingSubtitles.status, "pending");
    assert.equal(source.evidence.pendingSubtitles.verifiedFor, clip.hash);
    const item = await assertJellyfinItem(storage, title, 1, 1, asset.report.remote);
    const file = await expectedVideoPath(storage, title, 1, 1);
    const items = await jellyfinItems(storage);
    assert.equal(
      items.filter((entry) => entry.Type === "Movie" && entry.Path.startsWith(file.slice(0, file.lastIndexOf("\\")))).length,
      1,
    );
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    await pipeline.process(asset.id);
    assert.equal(fake.transfers.length, 1);
    assert.equal((await jellyfinItems(storage)).length, items.length);
    await pipeline.close();
    pipeline = undefined;
    await state.close();
    state = undefined;
    reopened = new State(schema);
    reopenedPipeline = new Pipeline(reopened);
    const restarted = new Searches(
      reopened,
      new Acquisition(reopened, storage, qbittorrentClient(fake)),
      new Discovery(reopened, provider.http),
      async () => [grant],
    );
    await reopened.pool.query("update searches set due=now() where request=$1", [request]);
    await restarted.run(request);
    await reopenedPipeline.process(asset.id);
    assert.equal(fake.transfers.length, 1);
    await assertJellyfinItem(storage, title, 1, 1, item.Id);
    await rescanKeepsId(storage, title, 1, 1, asset.hash, item.Id);
    assert.equal((await jellyfinItems(storage)).length, items.length);
    console.log(
      "VIDEO_F1_OBSERVED",
      JSON.stringify({
        request,
        key,
        transfers: fake.transfers.length,
        assetId: asset.id,
        hash: asset.hash,
        jellyfinId: item.Id,
        pendingSubtitles: asset.report.pendingSubtitles,
        movies: 1,
      }),
    );
  } finally {
    if (previousKey === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousKey;
    if (previousBrave === undefined) delete process.env.BRAVE_SEARCH_KEY;
    else process.env.BRAVE_SEARCH_KEY = previousBrave;
    if (previousSid === undefined) delete process.env.QBIT_SID;
    else process.env.QBIT_SID = previousSid;
    await reopenedPipeline?.close().catch(() => undefined);
    await pipeline?.close().catch(() => undefined);
    await reopened?.close().catch(() => undefined);
    await state?.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
  }
}
