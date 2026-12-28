import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Title } from "../packages/core/catalog";
import { generateBook } from "../packages/core/books";
import { bind } from "../packages/core/intake";
import { bookOffer } from "../packages/core/book-acquisition";
import { decide, type Hit, type Target } from "../packages/core/selection";
import type { State } from "../packages/core/state";
import { digest } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import { loadVerifiedEditionCatalogSync } from "../packages/core/verified-editions";

const marvels: Title = {
  id: "comic:marvels-1994",
  name: "Marvels",
  year: 1994,
  kind: "comic",
  aliases: ["Marvels 1994", "Marvels Kurt Busiek", "Marvels Alex Ross"],
  finished: true,
};

const kingdom: Title = {
  id: "comic:kingdom-come-1996",
  name: "Kingdom Come",
  year: 1996,
  kind: "comic",
  aliases: ["Kingdom Come 1996", "Kingdom Come Mark Waid", "Kingdom Come Alex Ross"],
  finished: true,
};

function release(name: string, ref: string, id: string): Hit {
  return {
    provider: "getcomics",
    ref,
    name,
    issuer: "Zone-Empire",
    mirrors: ["pixeldrain:" + id],
    bytes: 10_000_000,
  };
}

type Edition = { volume_number: number; first_unit: number; last_unit: number };

function fixture(options: {
  title: Title;
  assetUnit: number;
  edition: Edition | null;
  editionId: string;
  units: number[];
  planFiles: Record<string, unknown>[];
  release?: Record<string, unknown>;
}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  let extras: number[] | undefined;
  let covered: unknown[] | undefined;
  let source: unknown[] | undefined;
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.startsWith("select a.id,t.data,a.season,a.unit from assets"))
      return {
        rows: [{ id: "asset-1", data: options.title, season: 1, unit: options.assetUnit }],
        rowCount: 1,
      };
    if (sql.startsWith("select volume_number,first_unit,last_unit from editions")) {
      const found =
        options.edition &&
        params[0] === options.title.id &&
        params[1] === options.editionId &&
        Number(params[2]) >= options.edition.first_unit &&
        Number(params[2]) <= options.edition.last_unit;
      return { rows: found ? [options.edition] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.startsWith("select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt"))
      return {
        rows: [
          {
            title: options.title.id,
            season: 1,
            units: options.units,
            pack: false,
            release: options.release ?? { infoHash: "b".repeat(40) },
            attempt: 1,
          },
        ],
        rowCount: 1,
      };
    if (sql.startsWith("select decision from discoveries where request=$1 and key=$2"))
      return { rows: [{ decision: { planFiles: options.planFiles } }], rowCount: 1 };
    if (sql.startsWith("insert into assets")) {
      extras = params[2] as number[];
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("select unit,state from assets where title=$1 and season=$2 and unit between")) {
      const first = Number(params[2]);
      const last = Number(params[3]);
      const rows = Array.from({ length: last - first + 1 }, (_, index) => ({
        unit: first + index,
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
  return {
    state,
    queries,
    extras: () => extras,
    covered: () => covered,
    source: () => source,
  };
}

function approvalFor(volume: { number: number; first: number; last: number; edition: string }) {
  return {
    request: "00000000-0000-4000-8000-0000000000aa",
    key: "k".repeat(24),
    revision: 0,
    actor: "local",
    kind: "comic",
    identity: "getcomics/Zone-Empire",
    hash: "b".repeat(40),
    volume,
    file: "Marvels.cbz",
  };
}

function planFile(
  volume: { number: number; first: number; last: number; edition: string },
  coverage: number[],
) {
  return [
    {
      file: "Marvels.cbz",
      kind: "volume",
      number: volume.number,
      coverage,
      quality: 85,
      editionId: volume.edition,
      editionFirst: volume.first,
      editionLast: volume.last,
      editionQuality: 85,
    },
  ];
}

async function tempBook(dir: string, title: Title, name: string) {
  const data = await generateBook(
    { ...title, id: "demo", name: title.name, year: title.year, generated: true },
    1,
  );
  const path = join(dir, name);
  await writeFile(path, data);
  return { path, name, bytes: data.length, hash: digest(data) };
}

test("a #0-4 collection covering requested issues 1-4 binds with extra #0 allowed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mm-collection-extras-"));
  try {
    const book = await tempBook(dir, marvels, "Marvels #0-4.cbz");
    const edition: Edition = { volume_number: 1, first_unit: 0, last_unit: 4 };
    const volume = {
      number: 1,
      first: 0,
      last: 4,
      edition: "marvels-collection-0-4",
    };
    const fx = fixture({
      title: marvels,
      assetUnit: 1,
      edition,
      editionId: volume.edition,
      units: [1, 2, 3, 4],
      planFiles: planFile(volume, [1, 2, 3, 4]),
    });
    const storage = {
      intake: async () => ({ path: book.path, bytes: book.bytes }),
    } as unknown as Storage;
    const bound = await bind(
      fx.state,
      storage,
      "00000000-0000-4000-8000-000000000001",
      book.name,
      book.hash,
      `volume-${volume.edition}`,
      approvalFor(volume),
    );
    assert.deepEqual(bound, { id: "00000000-0000-4000-8000-000000000001", status: "queued" });
    assert.deepEqual(fx.extras(), [0]);
    assert.deepEqual(fx.covered(), [
      "00000000-0000-4000-8000-000000000001",
      marvels.id,
      1,
      0,
      4,
    ]);
    assert.equal((fx.source() as unknown[])[5], 1);
    assert.equal((fx.source() as unknown[])[6], volume.edition);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("approved GetComics listing collections bind covering runs and split requests with extras allowed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mm-collection-listing-"));
  try {
    const catalog = loadVerifiedEditionCatalogSync();
    const cases: { title: Title; name: string; ref: string; id: string; units: number[] }[] = [
      {
        title: marvels,
        name: "Marvels #0-4 (1994) (Digital).cbz",
        ref: "/comics/marvels-0-4/",
        id: "Marvels04",
        units: [1, 2, 3, 4],
      },
      {
        title: kingdom,
        name: "Kingdom Come #1-4 (1996) (Digital).cbz",
        ref: "/comics/kingdom-come-1-4/",
        id: "KingdomCome14",
        units: [1, 2, 3],
      },
    ];
    for (const item of cases) {
      const hit = release(item.name, item.ref, item.id);
      const target: Target = { data: item.title, season: 1, units: item.units };
      const [verdict] = decide(target, [hit]);
      const offer = bookOffer(target, hit, verdict, false, catalog);
      assert.ok(offer, item.name);
      const volume = offer.plan.volume;
      assert.ok(volume, item.name);
      const book = await tempBook(dir, item.title, item.name.replace(/[^\w.-]/g, "_") + ".cbz");
      const fx = fixture({
        title: item.title,
        assetUnit: offer.unit,
        edition: null,
        editionId: volume.edition,
        units: item.units,
        planFiles: planFile(volume, offer.plan.coverage ?? []),
        release: hit as unknown as Record<string, unknown>,
      });
      const storage = {
        intake: async () => ({ path: book.path, bytes: book.bytes }),
      } as unknown as Storage;
      const bound = await bind(
        fx.state,
        storage,
        "00000000-0000-4000-8000-000000000002",
        book.name,
        book.hash,
        `volume-${volume.edition}`,
        approvalFor(volume),
      );
      assert.deepEqual(bound, { id: "00000000-0000-4000-8000-000000000002", status: "queued" });
      if (item.title === kingdom) {
        assert.deepEqual(volume, {
          number: 1,
          first: 1,
          last: 4,
          edition: "listing-collection-1-4",
        });
        assert.deepEqual(fx.extras(), [4]);
      } else {
        assert.deepEqual(volume, {
          number: 1,
          first: 1,
          last: 4,
          edition: "listing-collection-1-4",
        });
        assert.equal(fx.extras(), undefined);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("partial collections bind covered requested units and leave uncovered units acquirable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mm-collection-partial-"));
  try {
    const book = await tempBook(dir, marvels, "Marvels.cbz");
    const storage = {
      intake: async () => ({ path: book.path, bytes: book.bytes }),
    } as unknown as Storage;
    const cases: {
      units: number[];
      assetUnit: number;
      edition: Edition;
      volume: { number: number; first: number; last: number; edition: string };
      extras: number[] | undefined;
    }[] = [
      {
        units: Array.from({ length: 69 }, (_, index) => index + 4),
        assetUnit: 4,
        edition: { volume_number: 1, first_unit: 4, last_unit: 54 },
        volume: { number: 1, first: 4, last: 54, edition: "marvels-collection-4-54" },
        extras: undefined,
      },
      {
        units: [1, 2, 3, 4],
        assetUnit: 2,
        edition: { volume_number: 1, first_unit: 2, last_unit: 4 },
        volume: { number: 1, first: 2, last: 4, edition: "marvels-collection-2-4" },
        extras: undefined,
      },
      {
        units: [1, 2, 3, 4],
        assetUnit: 1,
        edition: { volume_number: 1, first_unit: 0, last_unit: 3 },
        volume: { number: 1, first: 0, last: 3, edition: "marvels-collection-0-3" },
        extras: [0],
      },
    ];
    let id = 10;
    for (const item of cases) {
      const fx = fixture({
        title: marvels,
        assetUnit: item.assetUnit,
        edition: item.edition,
        editionId: item.volume.edition,
        units: item.units,
        planFiles: planFile(item.volume, item.volume.edition === "marvels-collection-4-54"
          ? item.units.filter((unit) => unit >= 4 && unit <= 54)
          : item.units),
      });
      const assetId = "00000000-0000-4000-8000-0000000000" + String(id++);
      const bound = await bind(
        fx.state,
        storage,
        assetId,
        book.name,
        book.hash,
        `volume-${item.volume.edition}`,
        approvalFor(item.volume),
      );
      assert.deepEqual(bound, { id: assetId, status: "queued" });
      // Only the collection's covered range is marked covered; uncovered
      // requested units outside the range remain needs_source for search.
      assert.deepEqual(fx.covered(), [
        assetId,
        marvels.id,
        1,
        item.volume.first,
        item.volume.last,
      ]);
      assert.deepEqual(fx.extras(), item.extras, item.volume.edition);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collections with no requested overlap, wrong editions or mismatched runs stay rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mm-collection-reject-"));
  try {
    const book = await tempBook(dir, marvels, "Marvels.cbz");
    const storage = {
      intake: async () => ({ path: book.path, bytes: book.bytes }),
    } as unknown as Storage;
    // An approved listing range that covers none of the requested units and
    // does not contain the bound asset remains rejected.
    const disjointVolume = {
      number: 1,
      first: 5,
      last: 8,
      edition: "listing-collection-5-8",
    };
    const disjoint = fixture({
      title: marvels,
      assetUnit: 2,
      edition: null,
      editionId: disjointVolume.edition,
      units: [1, 2, 3, 4],
      planFiles: planFile(disjointVolume, [1, 2, 3, 4]),
    });
    await assert.rejects(
      bind(
        disjoint.state,
        storage,
        "00000000-0000-4000-8000-000000000003",
        book.name,
        book.hash,
        `volume-${disjointVolume.edition}`,
        approvalFor(disjointVolume),
      ),
      /COVERAGE_NOT_REQUESTED/,
    );

    // Unknown editions and listing ids whose encoded range disagrees with the
    // approved plan remain rejected before any binding occurs.
    const unknownVolume = { number: 1, first: 1, last: 4, edition: "listing-collection-1-4" };
    const unknown = fixture({
      title: marvels,
      assetUnit: 1,
      edition: null,
      editionId: unknownVolume.edition,
      units: [1, 2, 3, 4],
      planFiles: planFile(unknownVolume, [1, 2, 3, 4]),
    });
    await assert.rejects(
      bind(
        unknown.state,
        storage,
        "00000000-0000-4000-8000-000000000004",
        book.name,
        book.hash,
        `volume-${unknownVolume.edition}`,
        approvalFor({ ...unknownVolume, first: 0, last: 4 }),
      ),
      /VOLUME_REQUIRED/,
    );
    await assert.rejects(
      bind(
        unknown.state,
        storage,
        "00000000-0000-4000-8000-000000000004",
        book.name,
        book.hash,
        "volume-not-a-real-edition",
        approvalFor(unknownVolume),
      ),
      /VOLUME_REQUIRED/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
