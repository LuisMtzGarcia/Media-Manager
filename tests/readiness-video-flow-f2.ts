import assert from "node:assert/strict";
import { Acquisition } from "../packages/core/acquire";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import type { Grant } from "../packages/core/grants";
import { rss } from "../packages/core/listings";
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
  publishSubtitleProof,
  qbittorrentClient,
  recordingHttp,
  rescanKeepsId,
  runSearchUntilSettled,
  torrentGrant,
} from "./readiness-video-flow-fixtures";

export async function runF2() {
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
    const positive: Title = {
      id: "animeMovie:readiness-moonlit-archive",
      name: "Moonlit Archive",
      year: 2025,
      kind: "animeMovie",
      aliases: [],
    };
    const refused: Title = {
      id: "animeMovie:readiness-moonlit-archive-dub",
      name: "Moonlit Archive Dub",
      year: 2025,
      kind: "animeMovie",
      aliases: [],
    };
    await state.tx(async (db) => {
      await state!.put(db, positive);
      await state!.put(db, refused);
    });
    const jpn = await clipFor(storage, 1, 1, "jpn");
    const eng = await clipFor(storage, 1, 2, "eng");
    const jpnHash = "d".repeat(40);
    const engHash = "f".repeat(40);
    const jpnName = "Moonlit Archive 2025 1080p Japanese";
    const engName = "Moonlit Archive Dub 2025 1080p English";
    const jpnPath = jpnName + ".mkv";
    const engPath = engName + ".mkv";
    const jpnProof = await publishSubtitleProof(storage, jpn.hash);
    const engProof = await publishSubtitleProof(storage, eng.hash);
    const jpnGrant = torrentGrant({
      title: positive,
      unit: 1,
      name: jpnName,
      hash: jpnHash,
      index: 0,
      path: jpnPath,
      bytes: jpn.bytes,
      sidecar: jpnProof,
    });
    const engGrant = torrentGrant({
      title: refused,
      unit: 1,
      name: engName,
      hash: engHash,
      index: 0,
      path: engPath,
      bytes: eng.bytes,
      sidecar: engProof,
    });
    const fake = fakeQbittorrent(
      storage,
      new Map([
        [jpnHash, { name: jpnName, files: [{ name: jpnPath, bytes: jpn.bytes }] }],
        [engHash, { name: engName, files: [{ name: engPath, bytes: eng.bytes }] }],
      ]),
    );
    const nyaaXml = (name: string, view: string, hash: string) =>
      `<rss version="2.0" xmlns:nyaa="https://nyaa.si/xmlns/nyaa"><channel><title>Nyaa</title><item><title>${name}</title><guid>https://nyaa.si/view/${view}</guid><nyaa:categoryId>1_2</nyaa:categoryId><nyaa:infoHash>${hash}</nyaa:infoHash><nyaa:size>900 MiB</nyaa:size><nyaa:seeders>9</nyaa:seeders></item></channel></rss>`;
    const jpnXml = nyaaXml(jpnName, "41001", jpnHash);
    const engXml = nyaaXml(engName, "41002", engHash);
    assert.equal(rss("nyaa", jpnXml, "1_2").length, 1);
    assert.equal(rss("nyaa", engXml, "1_2").length, 1);
    const provider = recordingHttp((url, init) => {
      if (url.hostname === "archive.org")
        return Response.json({ response: { docs: [] } });
      if (url.hostname === "127.0.0.1") {
        assert.equal(url.origin, "http://127.0.0.1:9696");
        assert.equal(init?.redirect, "error");
        assert.equal(new Headers(init?.headers).get("X-Api-Key"), "synthetic-prowlarr-key");
        if (url.pathname === "/api/v1/indexer")
          return Response.json([
            { id: 7, name: "1337x", enable: true, protocol: "torrent", supportsSearch: true },
          ]);
        if (url.pathname === "/api/v1/search") {
          assert.equal(url.searchParams.get("indexerIds"), "7");
          const query = url.searchParams.get("query") ?? "";
          const dub = /Dub/i.test(query);
          return Response.json([
            {
              title: dub
                ? "Moonlit Archive Dub 1999 1080p English"
                : "Moonlit Archive 1999 1080p Japanese",
              guid: dub ? "fixture-dub-1337" : "fixture-moon-1337",
              indexerId: 7,
              size: 900000000,
              seeders: 7,
              infoHash: "c".repeat(40),
              protocol: "torrent",
            },
          ]);
        }
      }
      if (url.hostname === "nyaa.si") {
        if (url.pathname === "/view/41001" || url.pathname === "/view/41002") {
          const dub = url.pathname === "/view/41002";
          return new Response(
            `<html><ul id="torrent-file-list"><li>${dub ? engName : jpnName}.mkv</li></ul><span>Submitter:</span><a href="/user/synthetic">synthetic</a></html>`,
          );
        }
        assert.equal(url.pathname, "/");
        assert.equal(url.searchParams.get("page"), "rss");
        assert.equal(url.searchParams.get("c"), "1_2");
        const query = url.searchParams.get("q") ?? "";
        return new Response(/Dub/i.test(query) ? engXml : jpnXml, {
          headers: { "content-type": "application/rss+xml" },
        });
      }
      assert.fail("unexpected synthetic provider URL: " + url.href);
    });
    const requests = new Requests(
      state,
      (name) =>
        ({
          search: async (query: string) =>
            /Dub/i.test(query) || /Dub/i.test(name) ? [refused] : [positive],
        }) as never,
      undefined,
      { suggest: async () => undefined } as never,
    );
    let grants: Grant[] = [];
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbittorrentClient(fake)),
      new Discovery(state, provider.http),
      async () => grants,
    );
    const offer = await requests.handle(
      "local",
      "f2-offer",
      "download the Moonlit Archive anime movie",
    );
    assert.match(offer.text, /Moonlit Archive \(2025, animeMovie\)/);
    const confirmed = await requests.handle("local", "f2-confirm", "yes 1");
    assert.ok(confirmed.request);
    const request = confirmed.request;
    await engine.run(request);
    const prowlarrAt = provider.calls.findIndex((call) => call.includes("/api/v1/search?"));
    const nyaaAt = provider.calls.findIndex((call) => call.startsWith("https://nyaa.si/"));
    assert.ok(prowlarrAt >= 0, "1337x search fixture reached");
    assert.ok(nyaaAt >= 0, "Nyaa fallback fixture reached");
    assert.ok(prowlarrAt < nyaaAt, "1337x must precede Nyaa fallback");
    assert.deepEqual(provider.errors, []);
    const rows = (
      await state.pool.query(
        "select release->>'infoHash' hash,decision->>'outcome' outcome,accepted from discoveries where request=$1",
        [request],
      )
    ).rows as { hash: string; outcome: string; accepted: boolean }[];
    assert.ok(
      rows.some((row) => row.hash === jpnHash && row.outcome === "review"),
      "Nyaa release persisted for review",
    );
    assert.ok(
      rows.some((row) => row.hash === "c".repeat(40) && row.outcome === "reject"),
      "wrong-year 1337x release rejected",
    );
    assert.ok(rows.every((row) => !row.accepted));
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [request])).rows[0]
        .phase,
      "review",
    );
    assert.equal(fake.transfers.length, 0);
    grants = [jpnGrant, engGrant];
    assert.match(
      await state.tx((db) => control(db, "local", `/retry ${request}`)),
      /queued again/i,
    );
    await engine.run(request);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [request])).rows[0]
        .phase,
      "review",
    );
    assert.equal(fake.transfers.length, 0);
    const key = (await grantKeys(state, request))[0];
    assert.match(
      await state.tx((db) => control(db, "local", `/approve ${request} ${key}`)),
      /Approved/i,
    );
    assert.match(
      await state.tx((db) => control(db, "local", `/acquire ${request}`)),
      /enabled/i,
    );
    await runSearchUntilSettled(engine, state, request);
    assert.equal(fake.transfers.length, 1);
    assert.equal(fake.transfers[0].hash, jpnHash);
    await processQueued(pipeline, state, request);
    const asset = (
      await state.pool.query(
        "select id,state,hash,report from assets where title=$1 and season=1 and unit=1",
        [positive.id],
      )
    ).rows[0] as { id: string; state: string; hash: string; report: { remote: string } };
    assert.equal(asset.state, "available");
    assert.equal(asset.hash, jpn.hash);
    const item = await assertJellyfinItem(storage, positive, 1, 1, asset.report.remote);
    const items = await jellyfinItems(storage);
    const positiveDir = (await expectedVideoPath(storage, positive, 1, 1)).replace(/\\[^\\]+$/, "");
    assert.equal(
      items.filter((entry) => entry.Path.startsWith(positiveDir)).length,
      1,
    );
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    await pipeline.process(asset.id);
    assert.equal(fake.transfers.length, 1);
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
      async () => [jpnGrant, engGrant],
    );
    await reopened.pool.query("update searches set due=now() where request=$1", [request]);
    await restarted.run(request);
    await reopenedPipeline.process(asset.id);
    assert.equal(fake.transfers.length, 1);
    await assertJellyfinItem(storage, positive, 1, 1, item.Id);
    await rescanKeepsId(storage, positive, 1, 1, asset.hash, item.Id);
    const restartedRequests = new Requests(
      reopened,
      (name) =>
        ({
          search: async (query: string) =>
            /Dub/i.test(query) || /Dub/i.test(name) ? [refused] : [positive],
        }) as never,
      undefined,
      { suggest: async () => undefined } as never,
    );
    const dubOffer = await restartedRequests.handle(
      "local",
      "f2-dub-offer",
      "download the Moonlit Archive Dub anime movie",
    );
    assert.match(dubOffer.text, /Moonlit Archive Dub \(2025, animeMovie\)/);
    const dubConfirmed = await restartedRequests.handle("local", "f2-dub-confirm", "yes 1");
    assert.ok(dubConfirmed.request);
    const dubRequest = dubConfirmed.request;
    await restarted.run(dubRequest);
    const dubKey = (await grantKeys(reopened, dubRequest))[0];
    assert.match(
      await reopened.tx((db) => control(db, "local", `/approve ${dubRequest} ${dubKey}`)),
      /Approved/i,
    );
    assert.match(
      await reopened.tx((db) => control(db, "local", `/acquire ${dubRequest}`)),
      /enabled/i,
    );
    let dubStep: { state: string; error: string | null } | undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      await reopened.pool.query("update searches set due=now() where request=$1", [dubRequest]);
      await restarted.run(dubRequest);
      dubStep = (
        await reopened.pool.query(
          "select state,error from acquisition_steps where request=$1",
          [dubRequest],
        )
      ).rows[0];
      if (dubStep?.state === "failed") break;
    }
    assert.equal(dubStep?.state, "failed");
    assert.equal(dubStep?.error, "AUDIO_REVIEW");
    assert.equal(fake.transfers.length, 2);
    assert.equal(fake.transfers[1].hash, engHash);
    const dubAsset = (
      await reopened.pool.query(
        "select id,state from assets where title=$1 and season=1 and unit=1",
        [refused.id],
      )
    ).rows[0] as { id: string; state: string };
    assert.equal(dubAsset.state, "needs_source");
    assert.equal(
      (await reopened.pool.query("select * from sources where asset=$1", [dubAsset.id])).rowCount,
      0,
    );
    const afterRefusal = await jellyfinItems(storage);
    assert.equal(afterRefusal.length, items.length);
    assert.equal(
      afterRefusal.some((entry) => entry.Path.includes("Moonlit Archive Dub")),
      false,
    );
    await reopened.pool.query("update searches set due=now() where request=$1", [dubRequest]);
    await restarted.run(dubRequest);
    assert.equal(fake.transfers.length, 2);
    console.log(
      "VIDEO_F2_OBSERVED",
      JSON.stringify({
        request,
        key,
        prowlarrAt,
        nyaaAt,
        transfers: fake.transfers.length,
        positiveId: item.Id,
        refused: { request: dubRequest, state: dubStep?.state, error: dubStep?.error },
        animeMovies: 1,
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
