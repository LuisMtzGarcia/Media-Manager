import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Title } from "../packages/core/catalog";
import { generateBook } from "../packages/core/books";
import { bind } from "../packages/core/intake";
import { authorizedHits, manifest, type Grant } from "../packages/core/grants";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import { decide, type Hit, type Target } from "../packages/core/selection";
import type { State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import { loadVerifiedEditionCatalogSync } from "../packages/core/verified-editions";
import { digest } from "../packages/core/state";

const walkingDead: Title = {
  id: "comic:walking-dead-2003",
  name: "The Walking Dead",
  year: 2003,
  kind: "comic",
  aliases: ["Walking Dead", "The Walking Dead 2003"],
  finished: true,
  released: 12,
};
const units = [1, 2, 3, 4, 5, 6];
const target: Target = { data: walkingDead, season: 1, units };

test("curated comic collections cover every reconciliation title scope", () => {
  const catalog = loadVerifiedEditionCatalogSync();
  const scopes: [string, number, number][] = [
    ["comic:alias-2001", 1, 28],
    ["comic:daredevil-born-again", 227, 233],
    ["comic:y-the-last-man-2002", 1, 60],
    ["comic:walking-dead-2003", 1, 12],
    ["comic:batman-year-100", 1, 4],
    ["comic:spider-man-quality-of-life", 1, 4],
    ["comic:us-war-machine-2-0-2003", 1, 3],
    ["comic:saviour-1989", 1, 6],
    ["comic:batman-digital-justice", 1, 1],
    ["comic:iron-man-crash", 1, 1],
  ];
  for (const [id, first, last] of scopes) {
    const series = catalog.series.find((entry) => entry.title === id);
    assert.ok(series, id);
    assert.equal(series.kind, "comic");
    const editions = series.editions.filter(
      (edition) => edition.format === "collection" && /^en(?:-|$)/.test(edition.language),
    );
    assert.ok(editions.length, id);
    for (let unit = first; unit <= last; unit++)
      assert.ok(
        editions.some((edition) => edition.start <= unit && edition.end >= unit),
        `${id} #${unit}`,
      );
  }
});

test("comic volume sidecar grants map across verified issue ranges and unverified collections stay rejected", () => {
  const grant = manifest([
    {
      title: walkingDead.id,
      year: walkingDead.year,
      kind: "comic",
      season: 1,
      unit: 1,
      authorized: true,
      name: "The Walking Dead (2003) TPB Vol. 1",
      bytes: 200 * 1024 ** 2,
      sha256: "a".repeat(64),
      via: { type: "local", file: "Walking Dead TPB v01.cbz" },
      sidecar: "volume-walking-dead-tpb-v01",
    },
  ])[0] as Grant;
  assert.throws(
    () => manifest([{ ...grant, sidecar: "volume-../bad" }]),
    /BAD_MANIFEST/,
  );
  assert.equal(
    manifest([{ ...grant, bytes: 320 * 1024 ** 2 + 1 }]).length,
    1,
    "books have no size ceiling",
  );
  const volumes = new Map([["walking-dead-tpb-v01", { first: 1, last: 6, number: 1 }]]);
  const [hit] = authorizedHits({ ...target, volumes }, [grant]);
  assert.deepEqual(hit.coverage, units);
  assert.deepEqual(hit.volume, { first: 1, last: 6, number: 1 });
  assert.deepEqual(authorizedHits({ ...target, volumes: new Map() }, [grant]), []);

  const catalog = loadVerifiedEditionCatalogSync();
  const verified = "The Walking Dead (2003) TPB Vol. 1 (Digital).cbz";
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/walking-dead-tpb-1/",
    name: verified,
    issuer: "Zone-Empire",
    mirrors: ["pixeldrain:WalkingDeadTpb1"],
    bytes: 10_000_000,
  };
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict, false, catalog);
  assert.ok(offer);
  assert.equal(offer.unit, 1);
  assert.deepEqual(offer.plan.coverage, units);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 6,
    edition: "walking-dead-tpb-v01",
  });
  assert.equal(bookDecision(target, verdict, catalog).outcome, "review");

  // The listing states the exact requested run, so it is trusted as verified
  // contents even though the catalog has no Vol. 3 entry.
  const stated: Hit = {
    ...release,
    name: "The Walking Dead (2003) TPB Vol. 3 (collects #1-6).cbz",
  };
  const [statedVerdict] = decide(target, [stated]);
  const statedOffer = bookOffer(target, stated, statedVerdict, false, catalog);
  assert.ok(statedOffer);
  assert.deepEqual(statedOffer.plan.coverage, units);
  assert.deepEqual(statedOffer.plan.volume, {
    number: 3,
    first: 1,
    last: 6,
    edition: "listing-tpb-1-6",
  });
  assert.equal(bookDecision(target, statedVerdict, catalog).outcome, "review");

  // A listing that states a different range stays rejected.
  const unverified: Hit = {
    ...release,
    name: "The Walking Dead (2003) TPB Vol. 3 (collects #1-5).cbz",
  };
  const [unverifiedVerdict] = decide(target, [unverified]);
  assert.equal(bookOffer(target, unverified, unverifiedVerdict, false, catalog), undefined);
  assert.equal(bookDecision(target, unverifiedVerdict, catalog).outcome, "reject");
});

test("binding a verified comic TPB sidecar covers the verified issue range and rejects unknown editions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mm-comic-collection-"));
  try {
    const data = await generateBook(
      { ...walkingDead, id: "demo", name: walkingDead.name, year: walkingDead.year, generated: true },
      1,
    );
    const path = join(dir, "Walking Dead TPB v01.cbz");
    await writeFile(path, data);
    const expected = digest(data);
    const assetId = "00000000-0000-4000-8000-000000000001";
    const planFiles = [
      {
        kind: "volume",
        number: 1,
        coverage: units,
        quality: 85,
        editionId: "walking-dead-tpb-v01",
        editionFirst: 1,
        editionLast: 6,
        editionQuality: 85,
      },
    ];

    function fixture(edition: null | { volume_number: number; first_unit: number; last_unit: number }) {
      const queries: { sql: string; params: unknown[] }[] = [];
      let covered: unknown[] | undefined;
      let source: unknown[] | undefined;
      const query = async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.startsWith("select a.id,t.data,a.season,a.unit from assets"))
          return { rows: [{ id: assetId, data: walkingDead, season: 1, unit: 1 }], rowCount: 1 };
        if (sql.startsWith("select volume_number,first_unit,last_unit from editions")) {
          const found =
            edition &&
            params[0] === walkingDead.id &&
            params[1] === "walking-dead-tpb-v01" &&
            Number(params[2]) >= edition.first_unit &&
            Number(params[2]) <= edition.last_unit;
          return { rows: found ? [edition] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.startsWith("select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt"))
          return {
            rows: [
              {
                title: walkingDead.id,
                season: 1,
                units,
                pack: false,
                release: { infoHash: "b".repeat(40) },
                attempt: 1,
              },
            ],
            rowCount: 1,
          };
        if (sql.startsWith("select decision from discoveries where request=$1 and key=$2"))
          return { rows: [{ decision: { planFiles } }], rowCount: 1 };
        if (sql.startsWith("select unit,state from assets where title=$1 and season=$2 and unit between")) {
          const rows = Array.from({ length: 6 }, (_, index) => ({
            unit: index + 1,
            state: "needs_source",
          }));
          return { rows, rowCount: rows.length };
        }
        if (sql.startsWith("update assets set state='covered',covered_by=$1")) {
          covered = params;
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("update assets set state='queued'")) return { rows: [], rowCount: 1 };
        if (sql.startsWith("update acquisition_steps set state='bound'"))
          return { rows: [], rowCount: 1 };
        if (sql.startsWith("insert into sources(asset,hash")) {
          source = params;
          return { rows: [], rowCount: 1 };
        }
        throw Error("UNEXPECTED_SQL: " + sql);
      };
      const state = {
        pool: { query },
        tx: async <T>(fn: (db: { query: typeof query }) => Promise<T>) => fn({ query }),
      } as unknown as State;
      return { state, queries, covered: () => covered, source: () => source };
    }

    const storage = {
      intake: async () => ({ path, bytes: data.length }),
    } as unknown as Storage;
    const verified = fixture({ volume_number: 1, first_unit: 1, last_unit: 6 });
    const approval = {
      request: "00000000-0000-4000-8000-0000000000aa",
      key: "k".repeat(24),
      revision: 0,
      actor: "local",
      kind: "comic",
      identity: "getcomics/Zone-Empire",
      hash: "b".repeat(40),
      volume: { number: 1, first: 1, last: 6, edition: "walking-dead-tpb-v01" },
    };
    const bound = await bind(
      verified.state,
      storage,
      assetId,
      "Walking Dead TPB v01.cbz",
      expected,
      "volume-walking-dead-tpb-v01",
      approval,
    );
    assert.deepEqual(bound, { id: assetId, status: "queued" });
    assert.deepEqual(verified.covered(), [assetId, walkingDead.id, 1, 1, 6]);
    assert.equal((verified.source() as unknown[])[5], 1);
    assert.equal((verified.source() as unknown[])[6], "walking-dead-tpb-v01");

    const unknown = fixture(null);
    await assert.rejects(
      bind(
        unknown.state,
        storage,
        assetId,
        "Walking Dead TPB v01.cbz",
        expected,
        "volume-walking-dead-tpb-v01",
        approval,
      ),
      /VOLUME_REQUIRED/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
