import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { html, releases, rss } from "../packages/core/listings";
import { Searches, type Transport } from "../packages/core/search";
import type { Hit } from "../packages/core/selection";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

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

type StoredDiscovery = {
  key: string;
  release: Hit;
  decision: { outcome: string; key?: string; units?: number[]; reasons?: string[]; quality?: number };
  attempt?: number;
  priority?: number;
  accepted?: boolean;
  trusted?: boolean;
  pack?: boolean;
  rejected?: boolean;
  rejectSource?: string | null;
};

function candidate(key: string, release: Hit, extra: Partial<StoredDiscovery> = {}): StoredDiscovery {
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

async function seedAndChoose(
  state: State,
  options: {
    request?: string;
    title?: Title;
    attempt?: number;
    logs?: { detail: string }[];
    discoveries?: StoredDiscovery[];
  } = {},
) {
  const request = options.request ?? "11111111-1111-4111-8111-111111111111";
  const data = options.title ?? title;
  const attempt = options.attempt ?? 1;
  await state.tx(async (db) => {
    await db.query(
      "insert into titles(id,data) values($1,$2::jsonb) on conflict(id) do update set data=excluded.data",
      [data.id, JSON.stringify(data)],
    );
    await db.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,array[1])",
      [request, data.id],
    );
    await db.query(
      "insert into searches(request,phase,due,expires,attempt,revision,changed,summary,enabled) values($1,'review',now()+interval '1 day',now()+interval '30 days',$2,1,now(),'',false)",
      [request, attempt],
    );
    for (const log of options.logs ?? [])
      await db.query("insert into search_log(request,code,detail) values($1,'QUERY',$2)", [
        request,
        log.detail,
      ]);
    for (const row of options.discoveries ?? []) {
      const rejected = row.rejected ?? false;
      await db.query(
        "insert into discoveries(request,key,release,decision,attempt,priority,rejected,reject_source,accepted,pack) values($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,$9,$10)",
        [
          request,
          row.key,
          JSON.stringify(row.release),
          JSON.stringify(row.decision),
          row.attempt ?? 1,
          row.priority ?? 0,
          rejected,
          rejected ? (row.rejectSource ?? "auto") : null,
          row.accepted ?? false,
          row.pack ?? false,
        ],
      );
    }
  });
  const transport: Transport = {
    transfer: async () => "pending",
    stop: async () => {},
  };
  const searches = new Searches(state, transport, undefined, async () => []);
  const s = {
    request,
    actor: "local",
    attempt,
    phase: "review",
    enabled: false,
    revision: 1,
    summary: "",
    data,
    season: 1,
    units: [1],
  };
  const choose = (
    searches as unknown as {
      choose: (search: typeof s, entries: unknown[]) => Promise<void>;
    }
  ).choose.bind(searches);
  await choose(s, []);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  return { request, row, searches };
}

test("stored discovery selection excludes zero and unknown seeded torrents even if previously accepted", async () => {
  await withSchema(async (state) => {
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
    const { row } = await seedAndChoose(state, {
      discoveries: [
        candidate("zero", base, { accepted: true }),
        candidate("unknown", unknown, { accepted: true }),
        candidate("seeded", seeded),
      ],
    });
    assert.equal(row.phase, "review");
    const summary = String(row.summary);
    assert.match(summary, /Confirmed Seeder Candidate/);
    assert.doesNotMatch(summary, /Zero Seeder Candidate|Unknown Seeder Candidate/);
  });
});

test("stored discovery selection reports no viable match when only unconfirmed torrents exist", async () => {
  await withSchema(async (state) => {
    const base: Hit = {
      provider: "prowlarr",
      ref: "1:abc",
      name: "Unconfirmed Candidate 2031 1080p",
      infoHash: "d".repeat(40),
      seeds: undefined,
      issuer: "indexer",
      bytes: 1024,
    };
    const { row } = await seedAndChoose(state, {
      discoveries: [candidate("unconfirmed", base, { accepted: true })],
    });
    assert.equal(row.phase, "waiting");
    assert.match(String(row.summary), /No viable match/);
  });
});

test("waiting reason reports temporary provider failures instead of no viable match", async () => {
  await withSchema(async (state) => {
    const codes = ["PROVIDER_TEMPORARY", "PROVIDER_AUTH", "BUDGET", "PROVIDER_DNS"];
    for (let index = 0; index < codes.length; index++) {
      const code = codes[index]!;
      const request = "22222222-2222-4222-8222-" + String(index + 1).padStart(12, "0");
      const { row } = await seedAndChoose(state, {
        request,
        logs: [{ detail: "getcomics · query · " + code }],
      });
      assert.equal(row.phase, "waiting", code);
      const summary = String(row.summary);
      assert.match(summary, /Limited search/, code);
      assert.doesNotMatch(summary, /No viable match/, code);
    }
  });
});

test("comic provider limits stay limited searches instead of empty-discovery stops", async () => {
  await withSchema(async (state) => {
    const comicTitle: Title = {
      id: "comic:300-1998",
      name: "300",
      year: 1998,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 5,
    };
    const codes = ["BUDGET", "BUDGET_SHARE", "COOLDOWN", "RATE_LIMIT", "PROVIDER_HTTP"];
    for (let index = 0; index < codes.length; index++) {
      const code = codes[index]!;
      const request = "33333333-3333-4333-8333-" + String(index + 1).padStart(12, "0");
      const { row } = await seedAndChoose(state, {
        request,
        title: comicTitle,
        attempt: 2,
        logs: [{ detail: "getcomics \u00b7 query \u00b7 " + code }],
      });
      assert.equal(row.phase, "waiting", code);
      const summary = String(row.summary);
      assert.doesNotMatch(summary, /automatic retries stopped/i, code);
      assert.match(summary, /Limited search|asked us to wait|blocked access/i, code);
    }
  });
});

test("first full search tells the user what was searched, seen and refused", async () => {
  await withSchema(async (state) => {
    const { row } = await seedAndChoose(state, {
      logs: [{ detail: "getcomics-rss · Y: The Last Man · 3" }],
      discoveries: [
        {
          key: "y-the-last-man-1",
          release: {
            provider: "getcomics",
            ref: "/comics/y-the-last-man-1/",
            name: "Y \u2013 The Last Man #1 \u2013 60 + TPB Vol. 1 \u2013 10 + Extras (2003-2008)",
            issuer: "GetComics",
            bytes: 1024,
          },
          decision: {
            outcome: "reject",
            key: "y-the-last-man-1",
            units: [1],
            reasons: ["wrong year or run", "collection instead of issues"],
            quality: 1,
          },
        },
      ],
    });
    assert.equal(row.phase, "waiting");
    const summary = String(row.summary);
    assert.match(summary, /first full search/i);
    assert.match(summary, /getcomics-rss: Y: The Last Man/);
    assert.match(summary, /Y \u2013 The Last Man #1 \u2013 60/);
    assert.match(summary, /wrong year or run/);
    assert.match(summary, /collection instead of issues/);
  });
});
