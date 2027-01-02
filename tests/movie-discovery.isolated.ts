import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { Discovery } from "../packages/core/discovery";
import type { Grant } from "../packages/core/grants";
import type { MetadataProvider } from "../packages/core/providers";
import { movieRequest, Requests } from "../packages/core/requests";
import { Searches, type Transport } from "../packages/core/search";
import { fingerprint, type Hit } from "../packages/core/selection";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

const fixtureTitles: Title[] = [
  { id: "wikidata:Q126722991", name: "Ray Gunn", year: 2026, kind: "movie", aliases: [] },
  { id: "wikidata:Q65032373", name: "Ray Gun Virus", year: 1966, kind: "movie", aliases: [] },
];
const providerFor = (queries: string[]): ((name: string) => MetadataProvider) => (name) => {
  assert.equal(name, "movie");
  return {
    search: async (query) => {
      queries.push(query);
      return structuredClone(fixtureTitles);
    },
  };
};

const hash = (char: string) => char.repeat(40);
const candidate = (
  name: string,
  infoHash: string,
  seeds: number,
  bytes: number,
  ref: string,
  provider = "prowlarr",
  origin = "1337x",
): Hit => ({ provider, origin, ref, name, infoHash, seeds, bytes });

function syntheticHits(): Hit[] {
  return [
    candidate("Ray Gunn 2026 2160p HDR10", hash("a"), 12, 20 * 1024 ** 3, "7:top"),
    candidate("Ray Gunn 2026 1080p WEB-DL", hash("b"), 40, 8 * 1024 ** 3, "7:web-dl"),
    // Same info hash from a weaker listing must not become a second candidate.
    candidate("Ray Gunn 2026 1080p WEB-DL", hash("b"), 99, 4 * 1024 ** 3, "/view/9", "nyaa", "nyaa"),
    candidate("Ray Gunn 2026 2160p SDR", hash("c"), 80, 30 * 1024 ** 3, "7:sdr"),
    candidate("Ray Gunn 2026 720p", hash("d"), 99, 2 * 1024 ** 3, "7:720p"),
    candidate("Ray Gunn 1952 1080p", hash("e"), 10, 5 * 1024 ** 3, "7:wrong-year"),
    candidate("Ray Gun Virus 1966 1080p", hash("f"), 10, 5 * 1024 ** 3, "7:wrong-title"),
    candidate("Ray Gunn 2026 trailer 2160p HDR10", hash("1"), 10, 1024 ** 3, "7:trailer"),
    candidate("Ray Gunn 2026 1080p CAMRip", hash("2"), 10, 1024 ** 3, "7:camrip"),
  ];
}

async function count(state: State, sql: string, params: unknown[] = []) {
  return Number((await state.pool.query(sql, params)).rows[0].n);
}

async function logCount(state: State, request: string, code: string) {
  return count(
    state,
    "select count(*)::int n from search_log where request=$1 and code=$2",
    [request, code],
  );
}

async function searchRow(state: State, request: string) {
  return (await state.pool.query("select * from searches where request=$1", [request])).rows[0];
}

test("natural Telegram movie request reaches review via real Searches.run without transfer, publishing or duplicates", async () => {
  await withSchema(async (state) => {
    const providerQueries: string[] = [];
    const requests = new Requests(state, providerFor(providerQueries));
    const natural = "download the raygun movie with Spanish subs";
    assert.deepEqual(movieRequest(natural), {
      query: "raygun",
      local: "raygun movie",
      subtitles: "Spanish subtitles requested; movie imports first, subtitles sought later",
    });

    const offer = await requests.handle("telegram:42", "tg-offer", natural);
    assert.match(
      offer.text,
      /Ray Gunn \(2026, movie\) #1 · search for sources · Spanish subtitles requested; movie imports first, subtitles sought later/,
    );
    assert.match(offer.text, /Reply yes to confirm, or cancel\./);
    assert.ok(!offer.text.includes("Ray Gun Virus"));
    assert.equal(offer.request, undefined);
    assert.deepEqual(providerQueries, ["raygun"]);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(await count(state, "select count(*)::int n from searches"), 0);

    // Replaying the same Telegram update returns the cached offer and does not lookup again.
    const offerReplay = await requests.handle("telegram:42", "tg-offer", natural);
    assert.deepEqual(offerReplay, offer);
    assert.deepEqual(providerQueries, ["raygun"]);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);

    // Another actor has no pending choice and cannot borrow this actor's message ID.
    const uninvitedYes = await requests.handle("telegram:99", "tg-yes-99", "yes");
    assert.match(uninvitedYes.text, /Choose a listed number or start a new search\./);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(await count(state, "select count(*)::int n from searches"), 0);

    const confirmed = await requests.handle("telegram:42", "tg-yes", "yes");
    assert.ok(confirmed.request);
    assert.match(confirmed.text, /Ray Gunn \(2026, movie\) · 1 · searching/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches"), 1);
    const created = (
      await state.pool.query(
        "select r.actor,r.title,r.units from requests r join searches s on s.request=r.id",
      )
    ).rows;
    assert.equal(created.length, 1);
    assert.equal(created[0].actor, "telegram:42");
    assert.equal(created[0].title, "wikidata:Q126722991");
    assert.deepEqual(created[0].units, [1]);
    assert.deepEqual(
      (await state.pool.query("select state from assets order by unit")).rows.map((row) => row.state),
      ["needs_source"],
    );

    // Same update ID from another actor is isolated by (actor, mid).
    const foreignReplay = await requests.handle("telegram:99", "tg-yes", "yes");
    assert.match(foreignReplay.text, /Choose a listed number or start a new search\./);
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches"), 1);

    // Replaying the confirmation returns the stored reply without a second request or search.
    const confirmReplay = await requests.handle("telegram:42", "tg-yes", "yes");
    assert.deepEqual(confirmReplay, confirmed);
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches"), 1);
    assert.equal(await count(state, "select count(*)::int n from assets"), 1);
    const events = (
      await state.pool.query("select code,trace from events order by id")
    ).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].code, "CONFIRMED");
    assert.equal(events[0].trace, confirmed.request);
    assert.deepEqual(providerQueries, ["raygun"]);

    const requestId = confirmed.request;
    const hits = syntheticHits();
    const discovery = new Discovery(state);
    let collectCalls = 0;
    discovery.collect = async (request, target, stillActive) => {
      collectCalls++;
      assert.equal(request, requestId);
      assert.equal(target.data.id, "wikidata:Q126722991");
      assert.equal(target.data.kind, "movie");
      assert.deepEqual(target.units, [1]);
      assert.equal(await stillActive(), true);
      return {
        hits: structuredClone(hits),
        notes: ["prowlarr · Ray Gunn 2026 · 9 listings", "archive · Ray Gunn 2026 · 0 listings"],
      };
    };
    const transportCalls: string[] = [];
    const transport: Transport = {
      transfer: async (_job, _active) => {
        transportCalls.push("transfer");
        throw Error("UNEXPECTED_TRANSFER");
      },
      stop: async (_job) => {
        transportCalls.push("stop");
        throw Error("UNEXPECTED_STOP");
      },
    };
    let loadCalls = 0;
    // No local offers and no rights grant for this request.
    const load = async (_request: string, _title: string): Promise<Grant[]> => {
      loadCalls++;
      return [];
    };
    const searches = new Searches(state, transport, discovery, load);
    await searches.run(requestId);

    assert.equal(collectCalls, 1);
    assert.equal(loadCalls, 1);
    let search = await searchRow(state, requestId);
    assert.ok(search);
    assert.equal(search.phase, "review");
    assert.equal(search.enabled, false);
    assert.equal(search.attempt, 1);
    const topHit = hits[0];
    const topKey = fingerprint(topHit);
    const summaryPattern =
      /^Ray Gunn 2026 2160p HDR10 · Review source and permissions with \/why [0-9a-f]{8} [0-9a-f]{12}/;
    assert.match(search.summary, summaryPattern);
    assert.match(
      search.summary,
      new RegExp(`/template ${requestId.slice(0, 8)} ${topKey.slice(0, 12)} 1$`),
    );

    let rows = (
      await state.pool.query("select * from discoveries where request=$1", [requestId])
    ).rows;
    assert.equal(rows.length, 8);
    const top = rows.find((row) => row.key === topKey);
    assert.ok(top);
    assert.equal(top.priority, 0);
    assert.equal(top.attempt, 1);
    assert.equal(top.release.name, "Ray Gunn 2026 2160p HDR10");
    assert.equal(top.release.origin, "1337x");
    assert.equal(top.release.infoHash, hash("a"));
    assert.equal(top.decision.outcome, "review");
    assert.ok(top.decision.reasons.includes("needs authorized file manifest"));
    assert.ok(top.decision.reasons.includes("verify audio, video and both subtitles"));
    assert.equal(top.release.grant, undefined);

    // Stronger competing listings rank below the top HDR candidate, duplicate hashes collapse,
    // and wrong year, wrong title, trailer and CAM listings are stored as rejected.
    const reviews = rows
      .filter((row) => !row.rejected && row.decision.outcome === "review")
      .sort((a, b) => a.priority - b.priority);
    assert.deepEqual(
      reviews.map((row) => row.release.name),
      [
        "Ray Gunn 2026 2160p HDR10",
        "Ray Gunn 2026 2160p SDR",
        "Ray Gunn 2026 1080p WEB-DL",
        "Ray Gunn 2026 720p",
      ],
    );
    assert.equal(rows.filter((row) => row.release.infoHash === hash("b")).length, 1);
    assert.equal(
      rows.find((row) => row.release.infoHash === hash("b"))?.release.ref,
      "7:web-dl",
    );
    for (const name of [
      "Ray Gunn 1952 1080p",
      "Ray Gun Virus 1966 1080p",
      "Ray Gunn 2026 trailer 2160p HDR10",
      "Ray Gunn 2026 1080p CAMRip",
    ]) {
      const rejected = rows.find((row) => row.release.name === name);
      assert.ok(rejected);
      assert.equal(rejected.decision.outcome, "reject");
      assert.ok(rejected.priority > top.priority);
    }
    assert.ok(rows.every((row) => row.release.grant === undefined));
    assert.ok(rows.every((row) => row.decision.outcome !== "eligible"));

    // Discovery only: no auto-transfer, manifest, publication or actor mix-up.
    assert.deepEqual(transportCalls, []);
    assert.equal(
      await count(state, "select count(*)::int n from acquisition_steps where request=$1", [
        requestId,
      ]),
      0,
    );
    assert.equal(await count(state, "select count(*)::int n from sources"), 0);
    assert.deepEqual(
      (await state.pool.query("select state from assets order by unit")).rows.map((row) => row.state),
      ["needs_source"],
    );
    assert.equal(await logCount(state, requestId, "QUERY"), 2);
    assert.equal(await logCount(state, requestId, "REVIEW"), 1);
    const alerts = (
      await state.pool.query("select body from search_alerts where request=$1", [requestId])
    ).rows;
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].body, /Ray Gunn 2026 2160p HDR10/);

    const actorList = await requests.handle("telegram:42", "tg-searches-42", "/searches");
    assert.match(actorList.text, /Ray Gunn · review · .*old · Ray Gunn 2026 2160p HDR10/);
    assert.match(actorList.text, /\/reject [0-9a-f]{8} [0-9a-f]{12}/);
    assert.match(actorList.text, /\/results [0-9a-f]{8}/);
    const otherList = await requests.handle("telegram:99", "tg-searches-99", "/searches");
    assert.equal(otherList.text, "No searches yet.");
    const otherCancel = await requests.handle(
      "telegram:99",
      "tg-cancel-99",
      `/cancel ${requestId}`,
    );
    assert.equal(otherCancel.text, "Use a unique request ID from /searches.");
    assert.equal((await searchRow(state, requestId)).phase, "review");

    // Force redelivery of the same search: every discovery upsert is idempotent.
    const firstKeys = rows.map((row) => row.key).sort();
    const firstPriorities = new Map(rows.map((row) => [row.key, row.priority]));
    await state.pool.query(
      "update searches set due=now()-interval '1 second' where request=$1",
      [requestId],
    );
    await searches.run(requestId);
    assert.equal(collectCalls, 2);
    rows = (
      await state.pool.query("select * from discoveries where request=$1", [requestId])
    ).rows;
    assert.equal(rows.length, 8);
    assert.deepEqual(rows.map((row) => row.key).sort(), firstKeys);
    assert.ok(rows.every((row) => row.attempt === 2));
    assert.ok(rows.every((row) => row.priority === firstPriorities.get(row.key)));
    search = await searchRow(state, requestId);
    assert.equal(search.phase, "review");
    assert.equal(search.attempt, 2);
    assert.equal(search.enabled, false);
    assert.equal(
      (await state.pool.query("select priority from discoveries where request=$1 and key=$2", [
        requestId,
        topKey,
      ])).rows[0].priority,
      0,
    );
    const alertsAfter = (
      await state.pool.query("select body from search_alerts where request=$1", [requestId])
    ).rows;
    assert.equal(alertsAfter.length, 1);
    assert.equal(await logCount(state, requestId, "REVIEW"), 1);
    assert.equal(await logCount(state, requestId, "QUERY"), 2);
    assert.deepEqual(transportCalls, []);
    assert.equal(
      await count(state, "select count(*)::int n from acquisition_steps where request=$1", [
        requestId,
      ]),
      0,
    );
    assert.equal(await count(state, "select count(*)::int n from sources"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches"), 1);
    assert.equal(await count(state, "select count(*)::int n from assets"), 1);

    const replayAfterRun = await requests.handle("telegram:42", "tg-yes", "yes");
    assert.deepEqual(replayAfterRun, confirmed);
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches"), 1);
    assert.equal(await count(state, "select count(*)::int n from assets"), 1);
    assert.deepEqual(providerQueries, ["raygun"]);
  });
});
