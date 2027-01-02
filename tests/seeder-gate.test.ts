import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import type { Title } from "../packages/core/catalog";
import { html, releases, rss } from "../packages/core/listings";
import { Searches, type Transport } from "../packages/core/search";
import type { Hit } from "../packages/core/selection";
import type { State } from "../packages/core/state";

test("Nyaa RSS and HTML never fabricate seeders from missing data", () => {
  const hash = (char: string) => char.repeat(40);
  const item = (view: number, title: string, seeders: string) =>
    `<item><title>${title}</title><guid>https://nyaa.si/view/${view}</guid>` +
    `<nyaa:infoHash>${hash(String(view % 10))}</nyaa:infoHash>` +
    `${seeders}<nyaa:size>1 GiB</nyaa:size></item>`;
  const body =
    `<rss><channel><title>Nyaa</title>` +
    item(1, "Paper Tempest v01", "<nyaa:seeders>7</nyaa:seeders>") +
    item(2, "Paper Tempest v02", "<nyaa:seeders>0</nyaa:seeders>") +
    item(3, "Paper Tempest v03", "") +
    "</channel></rss>";
  const rows = rss("nyaa", body);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => row.seeds),
    [7, 0, undefined],
  );

  const row = (view: number, seedCell: string) =>
    `<tr><td>3_1</td><td><a href="/view/${view}" title="Paper Tempest v0${view}">Paper Tempest v0${view}</a></td>` +
    `<td>magnet</td><td>1 GiB</td><td>today</td><td>${seedCell}</td><td>0</td><td>1</td></tr>`;
  const parsed = html("nyaa", "<table>" + row(1, "12") + row(2, "") + "</table>");
  assert.deepEqual(
    parsed.map((hit) => hit.seeds),
    [12, undefined],
  );
});

test("Prowlarr release parsing preserves missing and zero seeders as distinct", () => {
  const rows = releases([
    { guid: "a", indexerId: 1, title: "Paper Tempest v01", indexer: "nyaa", seeders: 9 },
    { guid: "b", indexerId: 1, title: "Paper Tempest v02", indexer: "nyaa", seeders: 0 },
    { guid: "c", indexerId: 1, title: "Paper Tempest v03", indexer: "nyaa" },
  ]);
  assert.deepEqual(
    rows.map((row) => row.seeds),
    [9, 0, undefined],
  );
});

const title: Title = {
  id: "unseen:film-amber",
  name: "Amber Meridian",
  year: 2031,
  kind: "movie",
  aliases: [],
};

function candidate(key: string, release: Hit, extra: Record<string, unknown> = {}) {
  return {
    key,
    release,
    decision: { outcome: "review", key, units: [1], reasons: [], quality: 1 },
    attempt: 1,
    priority: 0,
    accepted: false,
    trusted: false,
    pack: false,
    ...extra,
  };
}

function searchEngine(
  rows: Record<string, unknown>[],
  logRows: { detail: string }[] = [],
  discoveryRows: { name: string; outcome: string; reasons: string[] }[] = [],
  options: { title?: Title; attempt?: number } = {},
) {
  const request = "11111111-1111-4111-8111-111111111111";
  const queries: { sql: string; params: unknown[] }[] = [];
  const state = {
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.startsWith("select d.*,ts.actor")) return { rows, rowCount: rows.length };
        if (sql.startsWith("select detail from search_log"))
          return { rows: logRows, rowCount: logRows.length };
        if (sql.startsWith("select release->>'name' as name"))
          return { rows: discoveryRows, rowCount: discoveryRows.length };
        if (sql.startsWith("select to_char(date_trunc('day', now())"))
          return { rows: [{ at: "00:00", seconds: 3600 }], rowCount: 1 };
        throw Error("UNEXPECTED_POOL_QUERY: " + sql);
      },
    },
    tx: async (callback: (db: PoolClient) => Promise<void>) => {
      const db = {
        query: async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          if (sql.startsWith("select request from searches"))
            return { rows: [{ request }], rowCount: 1 };
          if (sql.startsWith("update searches set phase")) return { rows: [], rowCount: 1 };
          if (sql.startsWith("insert into search_log")) return { rows: [], rowCount: 1 };
          if (sql.startsWith("insert into search_alerts")) return { rows: [], rowCount: 1 };
          throw Error("UNEXPECTED_DB_QUERY: " + sql);
        },
      } as unknown as PoolClient;
      await callback(db);
    },
  } as unknown as State;
  const transport: Transport = {
    transfer: async () => "pending",
    stop: async () => {},
  };
  const searches = new Searches(state, transport, undefined, async () => []);
  const s = {
    request,
    actor: "local",
    attempt: options.attempt ?? 1,
    phase: "review",
    enabled: false,
    revision: 1,
    summary: "",
    data: options.title ?? title,
    season: 1,
    units: [1],
  };
  const choose = (
    searches as unknown as {
      choose: (search: typeof s, entries: unknown[]) => Promise<void>;
    }
  ).choose.bind(searches);
  return { choose: () => choose(s, []), queries };
}

test("stored discovery selection excludes zero and unknown seeded torrents even if previously accepted", async () => {
  const base: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Zero Seeder Candidate 2031 1080p",
    infoHash: "a".repeat(40),
    seeds: 0,
    issuer: "uploader",
    bytes: 1024,
  };
  const unknown: Hit = {
    ...base,
    ref: "/view/2",
    name: "Unknown Seeder Candidate 2031 1080p",
    infoHash: "b".repeat(40),
    seeds: undefined,
  };
  const seeded: Hit = {
    ...base,
    ref: "/view/3",
    name: "Confirmed Seeder Candidate 2031 1080p",
    infoHash: "c".repeat(40),
    seeds: 2,
  };
  const engine = searchEngine([
    candidate("zero", base, { accepted: true }),
    candidate("unknown", unknown, { accepted: true }),
    candidate("seeded", seeded),
  ]);
  await engine.choose();
  const update = engine.queries.find(
    (query) =>
      query.params[1] === "review" || query.params[1] === "waiting",
  );
  assert.ok(update);
  assert.equal(update.params[1], "review");
  const summary = String(update.params[2]);
  assert.match(summary, /Confirmed Seeder Candidate/);
  assert.doesNotMatch(summary, /Zero Seeder Candidate|Unknown Seeder Candidate/);
});

test("stored discovery selection reports no viable match when only unconfirmed torrents exist", async () => {
  const base: Hit = {
    provider: "prowlarr",
    ref: "1:abc",
    name: "Unconfirmed Candidate 2031 1080p",
    infoHash: "d".repeat(40),
    seeds: undefined,
    issuer: "indexer",
    bytes: 1024,
  };
  const engine = searchEngine([candidate("unconfirmed", base, { accepted: true })]);
  await engine.choose();
  const update = engine.queries.find((query) => query.params[1] === "waiting");
  assert.ok(update);
  assert.match(String(update.params[2]), /No viable match/);
});

test("waiting reason reports temporary provider failures instead of no viable match", async () => {
  for (const code of ["PROVIDER_TEMPORARY", "PROVIDER_AUTH", "BUDGET", "PROVIDER_DNS"]) {
    const engine = searchEngine([], [{ detail: "getcomics · query · " + code }]);
    await engine.choose();
    const update = engine.queries.find((query) => query.params[1] === "waiting");
    assert.ok(update, code);
    const summary = String(update.params[2]);
    assert.match(summary, /Limited search/, code);
    assert.doesNotMatch(summary, /No viable match/, code);
  }
});

test("comic provider limits stay limited searches instead of empty-discovery stops", async () => {
  const comicTitle: Title = {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  for (const code of ["BUDGET", "BUDGET_SHARE", "COOLDOWN", "RATE_LIMIT", "PROVIDER_HTTP"]) {
    const engine = searchEngine([], [{ detail: "getcomics \u00b7 query \u00b7 " + code }], [], {
      title: comicTitle,
      attempt: 2,
    });
    await engine.choose();
    const update = engine.queries.find((query) => query.params[1] === "waiting");
    assert.ok(update, code);
    const summary = String(update.params[2]);
    assert.doesNotMatch(summary, /automatic retries stopped/i, code);
    assert.match(summary, /Limited search|asked us to wait|blocked access/i, code);
  }
});

test("first full search tells the user what was searched, seen and refused", async () => {
  const engine = searchEngine(
    [],
    [{ detail: "getcomics-rss \u00b7 Y: The Last Man \u00b7 3" }],
    [
      {
        name: "Y \u2013 The Last Man #1 \u2013 60 + TPB Vol. 1 \u2013 10 + Extras (2003-2008)",
        outcome: "reject",
        reasons: ["wrong year or run", "collection instead of issues"],
      },
    ],
  );
  await engine.choose();
  const update = engine.queries.find((query) => query.params[1] === "waiting");
  assert.ok(update);
  const summary = String(update.params[2]);
  assert.match(summary, /first full search/i);
  assert.match(summary, /getcomics-rss: Y: The Last Man/);
  assert.match(summary, /Y \u2013 The Last Man #1 \u2013 60/);
  assert.match(summary, /wrong year or run/);
  assert.match(summary, /collection instead of issues/);
});