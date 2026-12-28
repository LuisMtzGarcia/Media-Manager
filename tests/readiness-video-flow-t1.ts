import assert from "node:assert/strict";
import { Acquisition } from "../packages/core/acquire";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import type { Grant } from "../packages/core/grants";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { State } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { Pipeline } from "../packages/core/worker";
import {
  assertJellyfinItem,
  clipFor,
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

export async function runT1() {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  let reopened: State | undefined;
  let pipeline: Pipeline | undefined;
  let reopenedPipeline: Pipeline | undefined;
  const previousSid = process.env.QBIT_SID;
  process.env.QBIT_SID = "synthetic-sid";
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    const storage = new Storage();
    pipeline = new Pipeline(state);
    const title: Title = {
      id: "tv:readiness-copper-valley-flow",
      name: "Copper Valley",
      year: 2024,
      kind: "tv",
      aliases: [],
      seasons: [
        { total: 4, released: 4 },
        { total: 3, released: 3 },
      ],
    };
    await state.tx((db) => state!.put(db, title));
    const hash = "1".repeat(40);
    const releaseName = "Copper Valley S01 1080p WEB-DL";
    const clips = new Map<number, { bytes: Buffer; hash: string; path: string }>();
    const grants: Grant[] = [];
    for (const unit of [1, 2, 3, 4]) {
      const clip = await clipFor(storage, 1, unit, "eng");
      const proof = await publishSubtitleProof(storage, clip.hash);
      const path = "Copper Valley S01E0" + unit + ".mkv";
      clips.set(unit, { ...clip, path });
      grants.push(
        torrentGrant({
          title,
          unit,
          name: releaseName,
          hash,
          index: unit - 1,
          path,
          bytes: clip.bytes,
          sidecar: proof,
        }),
      );
    }
    const fake = fakeQbittorrent(
      storage,
      new Map([
        [
          hash,
          {
            name: releaseName,
            files: [1, 2, 3, 4].map((unit) => ({
              name: clips.get(unit)!.path,
              bytes: clips.get(unit)!.bytes,
            })),
          },
        ],
      ]),
    );
    const provider = recordingHttp(() => {
      assert.fail("unexpected HTTP for a manifest-covered season");
    });
    const requests = new Requests(
      state,
      () => ({ search: async () => [title] }) as never,
      undefined,
      { suggest: async () => undefined } as never,
    );
    const ask = async (mid: string, text: string) => {
      const offer = await requests.handle("local", mid + "-offer", text);
      assert.match(offer.text, /Copper Valley \(2024, tv\)/);
      return requests.handle("local", mid + "-yes", "yes");
    };
    const first = await ask("t1-first", "download Copper Valley season 1 episode 1");
    assert.ok(first.request);
    const third = await ask("t1-third", "download Copper Valley season 1 episode 3");
    assert.ok(third.request);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [first.request])).rows[0]
        .units,
      [1],
    );
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [third.request])).rows[0]
        .units,
      [3],
    );
    const firstAssets = (
      await state.pool.query(
        "select id,unit,state from assets where title=$1 and season=1 order by unit",
        [title.id],
      )
    ).rows as { id: string; unit: number; state: string }[];
    assert.deepEqual(
      firstAssets.map((row) => row.unit),
      [1, 3],
    );
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbittorrentClient(fake)),
      new Discovery(state, provider.http),
      async () => grants,
    );
    for (const request of [first.request, third.request]) {
      await engine.run(request);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [request])).rows[0]
          .phase,
        "review",
      );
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
      await processQueued(pipeline, state, request);
    }
    assert.deepEqual(provider.calls, []);
    assert.deepEqual(
      fake.transfers.map((entry) => entry.name),
      ["Copper Valley S01E01.mkv", "Copper Valley S01E03.mkv"],
    );
    const beforeWhole = (
      await state.pool.query(
        "select id,unit,state,hash,filename,report from assets where title=$1 and season=1 and unit=any($2::int[]) order by unit",
        [title.id, [1, 3]],
      )
    ).rows as {
      id: string;
      unit: number;
      state: string;
      hash: string;
      filename: string;
      report: { remote: string };
    }[];
    assert.equal(beforeWhole.length, 2);
    assert.ok(beforeWhole.every((row) => row.state === "available"));
    const firstItems = new Map<number, string>();
    for (const unit of [1, 3]) {
      const row = beforeWhole.find((entry) => entry.unit === unit)!;
      const item = await assertJellyfinItem(storage, title, 1, unit, row.report.remote);
      firstItems.set(unit, item.Id);
    }
    const wholeOffer = await requests.handle(
      "local",
      "t1-whole-offer",
      "download Copper Valley season 1",
    );
    assert.match(wholeOffer.text, /Copper Valley \(2024, tv\)/);
    const whole = await requests.handle("local", "t1-whole-yes", "yes");
    assert.ok(whole.request);
    assert.deepEqual(
      (
        await state.pool.query("select title,season,units from requests where id=$1", [
          whole.request,
        ])
      ).rows[0],
      { title: title.id, season: 1, units: [2, 4] },
    );
    await engine.run(whole.request);
    const wholeKeys = await grantKeys(state, whole.request);
    assert.equal(wholeKeys.length, 2);
    for (const key of wholeKeys) {
      assert.match(
        await state.tx((db) => control(db, "local", `/approve ${whole.request} ${key}`)),
        /Approved/i,
      );
    }
    assert.match(
      await state.tx((db) => control(db, "local", `/acquire ${whole.request}`)),
      /enabled/i,
    );
    let settleError: unknown;
    try {
      await runSearchUntilSettled(engine, state, whole.request);
    } catch (error) {
      settleError = error;
    }
    if (settleError) {
      await processQueued(pipeline, state, whole.request);
      const steps = (
        await state.pool.query(
          "select ast.unit,a.state,a.error from acquisition_steps a join assets ast on ast.id=a.asset where a.request=$1 order by ast.unit",
          [whole.request],
        )
      ).rows;
      const assets = (
        await state.pool.query(
          "select unit,state from assets where title=$1 and season=1 order by unit",
          [title.id],
        )
      ).rows;
      console.log(
        "VIDEO_T1_FINDING",
        JSON.stringify({
          events: fake.events,
          transfers: fake.transfers.map((entry) => entry.name),
          steps,
          assets,
        }),
      );
      throw settleError;
    }
    assert.deepEqual(
      fake.transfers.map((entry) => entry.name).sort(),
      [
        "Copper Valley S01E01.mkv",
        "Copper Valley S01E02.mkv",
        "Copper Valley S01E03.mkv",
        "Copper Valley S01E04.mkv",
      ],
    );
    await processQueued(pipeline, state, whole.request);
    const finalAssets = (
      await state.pool.query(
        "select id,unit,state,hash,filename,report from assets where title=$1 and season=1 order by unit",
        [title.id],
      )
    ).rows as {
      id: string;
      unit: number;
      state: string;
      hash: string;
      filename: string;
      report: { remote: string };
    }[];
    assert.deepEqual(
      finalAssets.map((row) => row.unit),
      [1, 2, 3, 4],
    );
    assert.ok(finalAssets.every((row) => row.state === "available"));
    for (const unit of [1, 3]) {
      const before = beforeWhole.find((entry) => entry.unit === unit)!;
      const after = finalAssets.find((entry) => entry.unit === unit)!;
      assert.deepEqual(after, before);
      const item = await assertJellyfinItem(storage, title, 1, unit, before.report.remote);
      assert.equal(item.Id, firstItems.get(unit));
    }
    for (const unit of [2, 4]) {
      const row = finalAssets.find((entry) => entry.unit === unit)!;
      await assertJellyfinItem(storage, title, 1, unit, row.report.remote);
    }
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from requests where title=$1 and season=2",
          [title.id],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from assets where title=$1 and season=2",
          [title.id],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from follows where title=$1 and season=2",
          [title.id],
        )
      ).rows[0].n,
      0,
    );
    const items = await jellyfinItems(storage);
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
      async () => grants,
    );
    await reopened.pool.query("update searches set due=now() where request=$1", [whole.request]);
    await restarted.run(whole.request);
    for (const row of finalAssets) await reopenedPipeline.process(row.id);
    assert.equal(fake.transfers.length, 4);
    assert.equal((await jellyfinItems(storage)).length, items.length);
    for (const row of finalAssets) {
      await rescanKeepsId(storage, title, 1, row.unit, row.hash, row.report.remote);
    }
    const afterRestart = (
      await reopened.pool.query(
        "select id,unit,state,hash,filename,report from assets where title=$1 and season=1 order by unit",
        [title.id],
      )
    ).rows;
    assert.deepEqual(afterRestart, finalAssets);
    console.log(
      "VIDEO_T1_OBSERVED",
      JSON.stringify({
        first: first.request,
        third: third.request,
        whole: whole.request,
        transfers: fake.transfers.map((entry) => entry.name),
        units: finalAssets.map((row) => row.unit),
        stable: [1, 3].map((unit) => firstItems.get(unit)),
        season2: 0,
      }),
    );
  } finally {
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
