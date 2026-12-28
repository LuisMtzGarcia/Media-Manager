import assert from "node:assert/strict";
import { Acquisition } from "../packages/core/acquire";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import type { Grant } from "../packages/core/grants";
import { Releases } from "../packages/core/releases";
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

export async function runT2() {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  let reopened: State | undefined;
  let finalState: State | undefined;
  let pipeline: Pipeline | undefined;
  let reopenedPipeline: Pipeline | undefined;
  let finalPipeline: Pipeline | undefined;
  const previousToken = process.env.TMDB_TOKEN;
  const previousKey = process.env.PROWLARR_KEY;
  const previousBrave = process.env.BRAVE_SEARCH_KEY;
  const previousSid = process.env.QBIT_SID;
  process.env.TMDB_TOKEN = "synthetic-tmdb-token";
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
      id: "tmdb-tv:424242",
      name: "Copper Headland",
      year: 2026,
      kind: "tv",
      aliases: [],
      seasons: [{ total: 4, released: 3, units: [1, 2, 3] }],
    };
    await state.tx((db) => state!.put(db, title));
    const clip = await clipFor(storage, 1, 4, "eng");
    const proof = await publishSubtitleProof(storage, clip.hash);
    const hash = "e".repeat(40);
    const releaseName = "Copper Headland S01E04 1080p WEB-DL";
    const path = releaseName + ".mkv";
    const grant = torrentGrant({
      title,
      unit: 4,
      name: releaseName,
      hash,
      index: 0,
      path,
      bytes: clip.bytes,
      sidecar: proof,
      issuer: "Synthetic 1337x",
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
            guid: "t2-episode-four",
            indexerId: 7,
            size: clip.bytes.length,
            seeders: 6,
            infoHash: hash,
            protocol: "torrent",
          },
        ]);
      }
      assert.fail("unexpected synthetic T2 URL " + url.href);
    });
    let airDate = "2099-01-01";
    const seasonResponse = () =>
      Response.json({
        season_number: 1,
        episodes: Array.from({ length: 4 }, (_, i) => ({
          show_id: 424242,
          season_number: 1,
          episode_number: i + 1,
          air_date: i === 3 ? airDate : `2026-01-0${i + 1}`,
        })),
      });
    const tmdbHttp: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/3/tv/424242/season/1");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer synthetic-tmdb-token");
      return seasonResponse();
    };
    const service = new Releases(state, tmdbHttp);
    const requests = new Requests(
      state,
      () => ({ search: async () => [title] }) as never,
      service,
      { suggest: async () => undefined } as never,
    );
    const offer = await requests.handle("local", "t2-offer", "/lookup tmdb Copper Headland");
    assert.match(offer.text, /Copper Headland \(2026, tv\)/);
    const confirmed = await requests.handle("local", "t2-confirm", "yes");
    assert.ok(confirmed.request);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [confirmed.request])).rows[0]
        .units,
      [1, 2],
    );
    const continueOffer = await requests.handle("local", "t2-continue-offer", "continue");
    assert.match(continueOffer.text, /Copper Headland/);
    const optedIn = await requests.handle("local", "t2-continue-yes", "yes");
    assert.ok(optedIn.request);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [optedIn.request])).rows[0]
        .units,
      [3],
    );
    assert.equal(
      (
        await state.pool.query(
          "select enabled from follows where actor='local' and title=$1 and season=1",
          [title.id],
        )
      ).rows[0].enabled,
      true,
    );
    await service.check();
    airDate = "2026-02-04";
    await state.pool.query("update follows set checked=now()-interval '2 hours' where title=$1", [
      title.id,
    ]);
    await state.pool.query(
      "update release_checks set checked=now()-interval '2 hours' where title=$1",
      [title.id],
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from follows where title=$1 and checked<now()-interval '1 hour'",
          [title.id],
        )
      ).rows[0].n,
      1,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from release_checks where title=$1 and checked<now()-interval '1 hour'",
          [title.id],
        )
      ).rows[0].n,
      1,
    );
    await pipeline.close();
    pipeline = undefined;
    await state.close();
    state = undefined;
    reopened = new State(schema);
    reopenedPipeline = new Pipeline(reopened);
    const restartedService = new Releases(reopened, tmdbHttp);
    await restartedService.check();
    const reconcileReturns = await Promise.all([
      new Requests(reopened).reconcile(),
      new Requests(reopened).reconcile(),
    ]);
    assert.deepEqual(reconcileReturns.sort(), [0, 1]);
    const additions = (
      await reopened.pool.query(
        "select id,units from requests where title=$1 and season=1 and units @> array[4]::int[]",
        [title.id],
      )
    ).rows as { id: string; units: number[] }[];
    assert.equal(additions.length, 1);
    assert.deepEqual(additions[0].units, [4]);
    const requestId = additions[0].id;
    assert.equal(
      (
        await reopened.pool.query(
          "select count(*)::int n from assets where title=$1 and season=1 and unit=4",
          [title.id],
        )
      ).rows[0].n,
      1,
    );
    assert.deepEqual(
      (
        await reopened.pool.query("select phase,enabled from searches where request=$1", [
          requestId,
        ])
      ).rows[0],
      { phase: "searching", enabled: false },
    );
    let grants: Grant[] = [];
    const engine = new Searches(
      reopened,
      new Acquisition(reopened, storage, qbittorrentClient(fake)),
      new Discovery(reopened, provider.http),
      async () => grants,
    );
    await engine.run(requestId);
    assert.ok(provider.calls.some((call) => call.includes("/api/v1/search?")));
    assert.deepEqual(provider.errors, []);
    const discovered = (
      await reopened.pool.query(
        "select release->>'infoHash' hash,release->>'name' name,decision->>'outcome' outcome from discoveries where request=$1",
        [requestId],
      )
    ).rows as { hash: string; name: string; outcome: string }[];
    assert.ok(
      discovered.some(
        (row) => row.hash === hash && /S01E04/.test(row.name) && row.outcome !== "reject",
      ),
    );
    assert.deepEqual(
      (
        await reopened.pool.query("select phase,enabled from searches where request=$1", [
          requestId,
        ])
      ).rows[0],
      { phase: "review", enabled: false },
    );
    assert.equal(fake.transfers.length, 0);
    assert.equal(
      (await reopened.pool.query("select * from acquisition_steps where request=$1", [requestId]))
        .rowCount,
      0,
    );
    grants = [grant];
    assert.match(
      await reopened.tx((db) => control(db, "local", `/retry ${requestId}`)),
      /queued again/i,
    );
    await engine.run(requestId);
    assert.equal(
      (await reopened.pool.query("select phase from searches where request=$1", [requestId]))
        .rows[0].phase,
      "review",
    );
    assert.equal(fake.transfers.length, 0);
    assert.equal(
      (await reopened.pool.query("select * from acquisition_steps where request=$1", [requestId]))
        .rowCount,
      0,
    );
    const key = (await grantKeys(reopened, requestId))[0];
    assert.equal(
      (
        await reopened.pool.query(
          "select accepted from discoveries where request=$1 and key=$2",
          [requestId, key],
        )
      ).rows[0].accepted,
      false,
    );
    const trusted = await reopened.tx((db) =>
      control(db, "local", `/trust ${requestId} ${key}`),
    );
    assert.match(trusted, /Trusted torrent\/Synthetic 1337x for tv/);
    assert.deepEqual(
      (
        await reopened.pool.query(
          "select actor,kind,identity from trusted_sources where actor='local'",
        )
      ).rows,
      [{ actor: "local", kind: "tv", identity: "torrent/Synthetic 1337x" }],
    );
    const acquired = await reopened.tx((db) =>
      control(db, "local", `/acquire ${requestId}`),
    );
    assert.match(acquired, /enabled/i);
    await runSearchUntilSettled(engine, reopened, requestId);
    assert.equal(fake.transfers.length, 1);
    assert.equal(fake.transfers[0].hash, hash);
    assert.equal(fake.transfers[0].name, path);
    await processQueued(reopenedPipeline, reopened, requestId);
    const asset = (
      await reopened.pool.query(
        "select id,state,hash,report from assets where title=$1 and season=1 and unit=4",
        [title.id],
      )
    ).rows[0] as { id: string; state: string; hash: string; report: { remote: string } };
    assert.equal(asset.state, "available");
    assert.equal(asset.hash, clip.hash);
    const item = await assertJellyfinItem(storage, title, 1, 4, asset.report.remote);
    const items = await jellyfinItems(storage);
    const titleDir = (await expectedVideoPath(storage, title, 1, 4)).replace(/\\[^\\]+$/, "");
    assert.equal(
      items.filter((entry) => entry.Path.startsWith(titleDir)).length,
      1,
    );
    assert.equal(
      (
        await reopened.pool.query(
          "select count(*)::int n from requests where title=$1 and season=1 and units @> array[4]::int[]",
          [title.id],
        )
      ).rows[0].n,
      1,
    );
    await reopened.pool.query("update searches set due=now() where request=$1", [requestId]);
    await engine.run(requestId);
    await reopenedPipeline.process(asset.id);
    assert.equal(fake.transfers.length, 1);
    await reopenedPipeline.close();
    reopenedPipeline = undefined;
    await reopened.close();
    reopened = undefined;
    finalState = new State(schema);
    finalPipeline = new Pipeline(finalState);
    const finalService = new Releases(finalState, tmdbHttp);
    await finalService.check();
    const replayReconcile = await Promise.all([
      new Requests(finalState).reconcile(),
      new Requests(finalState).reconcile(),
    ]);
    assert.deepEqual(replayReconcile, [0, 0]);
    const finalEngine = new Searches(
      finalState,
      new Acquisition(finalState, storage, qbittorrentClient(fake)),
      new Discovery(finalState, provider.http),
      async () => [grant],
    );
    await finalState.pool.query("update searches set due=now() where request=$1", [requestId]);
    await finalEngine.run(requestId);
    await finalPipeline.process(asset.id);
    assert.equal(fake.transfers.length, 1);
    assert.equal(
      (
        await finalState.pool.query(
          "select count(*)::int n from requests where title=$1 and season=1 and units @> array[4]::int[]",
          [title.id],
        )
      ).rows[0].n,
      1,
    );
    await assertJellyfinItem(storage, title, 1, 4, item.Id);
    await rescanKeepsId(storage, title, 1, 4, asset.hash, item.Id);
    assert.equal((await jellyfinItems(storage)).length, items.length);
    console.log(
      "VIDEO_T2_OBSERVED",
      JSON.stringify({
        request: requestId,
        key,
        reconcile: reconcileReturns,
        transfers: fake.transfers.length,
        assetId: asset.id,
        jellyfinId: item.Id,
        trusted: "torrent/Synthetic 1337x",
        imports: 1,
      }),
    );
  } finally {
    if (previousToken === undefined) delete process.env.TMDB_TOKEN;
    else process.env.TMDB_TOKEN = previousToken;
    if (previousKey === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousKey;
    if (previousBrave === undefined) delete process.env.BRAVE_SEARCH_KEY;
    else process.env.BRAVE_SEARCH_KEY = previousBrave;
    if (previousSid === undefined) delete process.env.QBIT_SID;
    else process.env.QBIT_SID = previousSid;
    await finalPipeline?.close().catch(() => undefined);
    await reopenedPipeline?.close().catch(() => undefined);
    await pipeline?.close().catch(() => undefined);
    await finalState?.close().catch(() => undefined);
    await reopened?.close().catch(() => undefined);
    await state?.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
  }
}
