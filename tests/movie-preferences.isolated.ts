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
  } finally {
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema " + schema + " cascade").catch(() => undefined);
    await parent.close();
  }
});
