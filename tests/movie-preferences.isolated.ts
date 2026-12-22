import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import type { Discovery } from "../packages/core/discovery";
import type { Hit } from "../packages/core/selection";
import { Requests } from "../packages/core/requests";
import { Searches, type Transport } from "../packages/core/search";
import { State } from "../packages/core/state";

test("isolated PG raw movie request persists preferences through restart, search and retry", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  let state = new State(schema);
  try {
    await state.migrate();
    const actor = "telegram:4646";
    const legacyActor = "telegram:5757";
    const title: Title = {
      id: "pref:probe",
      name: "Preference Probe",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state, () => ({
      search: async (query) => {
        assert.equal(query.includes("Preference Probe"), true);
        return [structuredClone(title)];
      },
    }));
    const offer = await requests.handle(
      actor,
      "raw-offer",
      "descarga la película Preference Probe con subtítulos en español y audio en español",
    );
    assert.match(offer.text, /Preference Probe \(2026, movie\)/);
    assert.match(offer.text, /Spanish subtitles requested/);
    assert.match(offer.text, /Spanish audio requested; not yet verified or guaranteed/);
    const confirmed = await requests.handle(actor, "raw-yes", "yes");
    assert.ok(confirmed.request);
    const requestId = confirmed.request;
    const persisted = (
      await state.pool.query(
        "select actor,audio_preference,subtitle_preference from requests where id=$1",
        [requestId],
      )
    ).rows[0];
    assert.deepEqual(persisted, {
      actor,
      audio_preference: "Spanish",
      subtitle_preference: "Spanish",
    });

    // A legacy request from another actor keeps NULL preferences and does not share the first actor's row.
    const legacy = await requests.handle(
      legacyActor,
      "raw-legacy",
      "download the Preference Probe movie",
    );
    assert.match(legacy.text, /Preference Probe \(2026, movie\)/);
    const legacyConfirmed = await requests.handle(legacyActor, "raw-legacy-yes", "yes");
    assert.ok(legacyConfirmed.request);
    const legacyRow = (
      await state.pool.query(
        "select actor,audio_preference,subtitle_preference from requests where id=$1",
        [legacyConfirmed.request],
      )
    ).rows[0];
    assert.deepEqual(legacyRow, {
      actor: legacyActor,
      audio_preference: null,
      subtitle_preference: null,
    });

    await state.close();
    state = new State(schema);
    const hits: Hit[] = [
      {
        provider: "prowlarr",
        origin: "1337x",
        ref: "1:probe-english",
        name: "Preference Probe 2026 2160p HDR10 English Audio",
        infoHash: "a".repeat(40),
        seeds: 10,
        bytes: 20 * 1024 ** 3,
      },
      {
        provider: "prowlarr",
        origin: "1337x",
        ref: "1:probe-subs",
        name: "Preference Probe 2026 2160p HDR10 Spanish Subs",
        infoHash: "b".repeat(40),
        seeds: 10,
        bytes: 20 * 1024 ** 3,
      },
      {
        provider: "prowlarr",
        origin: "1337x",
        ref: "1:probe-spanish",
        name: "Preference Probe 2026 2160p HDR10 Spanish Audio",
        infoHash: "c".repeat(40),
        seeds: 10,
        bytes: 20 * 1024 ** 3,
      },
    ];
    const seen: unknown[] = [];
    const discovery = {
      collect: async (_request: string, target: { preferences?: unknown }, check: () => Promise<boolean>) => {
        assert.equal(await check(), true);
        seen.push(structuredClone(target.preferences));
        return { hits: structuredClone(hits), notes: ["synthetic · 3 listings"] };
      },
    } as unknown as Discovery;
    const transport: Transport = {
      transfer: async () => {
        throw Error("UNEXPECTED_TRANSFER");
      },
      stop: async () => {
        throw Error("UNEXPECTED_STOP");
      },
    };
    const load = async (): Promise<never[]> => [];
    let searches = new Searches(state, transport, discovery, load);
    await searches.run(requestId);
    const first = (
      await state.pool.query("select phase,summary,attempt from searches where request=$1", [requestId])
    ).rows[0];
    assert.equal(first.phase, "review");
    assert.equal(first.attempt, 1);
    assert.deepEqual(seen[0], { audio: "Spanish", subtitles: "Spanish" });
    assert.match(first.summary, /Audio preference: Spanish audio matched/);
    const firstRows = (
      await state.pool.query(
        "select priority,release->>'ref' ref,decision from discoveries where request=$1 and attempt=1 order by priority",
        [requestId],
      )
    ).rows as { priority: number; ref: string; decision: { audioPreference?: { state: string } } }[];
    assert.equal(firstRows[0].ref, "1:probe-spanish");
    assert.equal(firstRows.find((row) => row.ref === "1:probe-spanish")?.decision.audioPreference?.state, "match");
    assert.equal(firstRows.find((row) => row.ref === "1:probe-subs")?.decision.audioPreference?.state, "unknown");
    assert.equal(firstRows.find((row) => row.ref === "1:probe-english")?.decision.audioPreference?.state, "mismatch");

    // Retry through the real control path, reload the process state, and rerun search.
    const retried = await state.tx((db) => control(db, actor, "/retry " + requestId.slice(0, 8)));
    assert.match(retried, /Search queued again/);
    await state.close();
    state = new State(schema);
    searches = new Searches(state, transport, discovery, load);
    await searches.run(requestId);
    const second = (
      await state.pool.query("select phase,summary,attempt from searches where request=$1", [requestId])
    ).rows[0];
    assert.equal(second.phase, "review");
    assert.equal(second.attempt, 2);
    assert.deepEqual(seen[1], { audio: "Spanish", subtitles: "Spanish" });
    assert.match(second.summary, /Audio preference: Spanish audio matched/);
    const secondRows = (
      await state.pool.query(
        "select priority,release->>'ref' ref from discoveries where request=$1 and attempt=2 order by priority",
        [requestId],
      )
    ).rows as { priority: number; ref: string }[];
    assert.equal(secondRows[0].ref, "1:probe-spanish");
    assert.deepEqual(
      (
        await state.pool.query(
          "select actor,audio_preference,subtitle_preference from requests where id=$1",
          [requestId],
        )
      ).rows[0],
      persisted,
    );

    // Same actor re-request changes only the explicit audio field, preserving the unspecified subtitle field.
    const changedRequests = new Requests(state, () => ({
      search: async () => [structuredClone(title)],
    }));
    const changedOffer = await changedRequests.handle(
      actor,
      "change-offer",
      "download the Preference Probe movie with English audio",
    );
    assert.match(changedOffer.text, /English audio requested; not yet verified or guaranteed/);
    const changed = await changedRequests.handle(actor, "change-yes", "yes");
    assert.match(changed.text, /Already requested\./);
    assert.match(changed.text, /English audio requested; not yet verified or guaranteed/);
    assert.match(changed.text, /Spanish subtitles requested; movie imports first, subtitles sought later/);
    assert.match(changed.text, /Preference updated for retry\./);
    assert.deepEqual(
      (
        await state.pool.query(
          "select id,actor,audio_preference,subtitle_preference from requests where actor=$1",
          [actor],
        )
      ).rows,
      [{ id: requestId, actor, audio_preference: "English", subtitle_preference: "Spanish" }],
    );
    const counts = (
      await state.pool.query(
        "select (select count(*)::int from requests where actor=$1) requests,(select count(*)::int from searches s join requests r on r.id=s.request where r.actor=$1) searches,(select count(*)::int from assets where title=$2) assets",
        [actor, title.id],
      )
    ).rows[0];
    assert.deepEqual(counts, { requests: 1, searches: 1, assets: 1 });
    assert.deepEqual(
      (
        await state.pool.query(
          "select audio_preference,subtitle_preference from requests where actor=$1",
          [legacyActor],
        )
      ).rows[0],
      { audio_preference: null, subtitle_preference: null },
    );

    // Restart/retry after the preference change uses the updated persisted values.
    const retriedAgain = await state.tx((db) => control(db, actor, "/retry " + requestId.slice(0, 8)));
    assert.match(retriedAgain, /Search queued again/);
    await state.close();
    state = new State(schema);
    searches = new Searches(state, transport, discovery, load);
    await searches.run(requestId);
    assert.deepEqual(seen[2], { audio: "English", subtitles: "Spanish" });
    const third = (
      await state.pool.query("select phase,summary,attempt from searches where request=$1", [requestId])
    ).rows[0];
    assert.equal(third.attempt, 3);
    assert.match(third.summary, /Audio preference: English audio matched/);
    const thirdRows = (
      await state.pool.query(
        "select priority,release->>'ref' ref from discoveries where request=$1 and attempt=3 order by priority",
        [requestId],
      )
    ).rows as { priority: number; ref: string }[];
    assert.equal(thirdRows[0].ref, "1:probe-english");

    // An installed movie can record a changed preference without a new request, search or download claim.
    await state.pool.query("update assets set state='available' where title=$1", [title.id]);
    const installedRequests = new Requests(state, () => ({
      search: async () => [structuredClone(title)],
    }));
    const installedOffer = await installedRequests.handle(
      actor,
      "installed-offer",
      "download the Preference Probe movie with English subtitles",
    );
    assert.match(installedOffer.text, /English subtitles requested/);
    const installed = await installedRequests.handle(actor, "installed-yes", "yes");
    assert.match(installed.text, /Preference Probe \(2026, movie\) · already in library/);
    assert.match(installed.text, /English audio requested; not yet verified or guaranteed/);
    assert.match(installed.text, /English subtitles requested/);
    assert.match(installed.text, /Preference saved\./);
    assert.ok(!/searching|queued/i.test(installed.text));
    assert.deepEqual(
      (
        await state.pool.query(
          "select id,actor,audio_preference,subtitle_preference from requests where actor=$1",
          [actor],
        )
      ).rows,
      [{ id: requestId, actor, audio_preference: "English", subtitle_preference: "English" }],
    );
    assert.deepEqual(
      (
        await state.pool.query(
          "select (select count(*)::int from requests where actor=$1) requests,(select count(*)::int from searches s join requests r on r.id=s.request where r.actor=$1) searches,(select count(*)::int from assets where title=$2 and state='available') assets",
          [actor, title.id],
        )
      ).rows[0],
      { requests: 1, searches: 1, assets: 1 },
    );
  } finally {
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema " + schema + " cascade").catch(() => undefined);
    await parent.close();
  }
});
