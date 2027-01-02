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
import { digest, type State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import { loadVerifiedEditionCatalogSync } from "../packages/core/verified-editions";
import { withSchema } from "./helpers/pg";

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

type Approval = {
  request: string;
  key: string;
  revision: number;
  actor: string;
  kind: string;
  identity?: string;
  hash?: string;
  volume?: { number: number; first: number; last: number; edition: string };
  file?: string;
};

async function seedApproval(
  state: State,
  options: {
    approval: Approval;
    title: Title;
    units: number[];
    planFiles: unknown[];
    release?: Record<string, unknown>;
  },
) {
  const { approval, title, units, planFiles } = options;
  await state.tx(async (db) => {
    await state.put(db, title);
  });
  await state.pool.query(
    "insert into requests(id,actor,title,season,units) values($1,$2,$3,1,$4)",
    [approval.request, approval.actor, title.id, units],
  );
  await state.pool.query(
    "insert into searches(request,attempt,revision,enabled) values($1,1,$2,true)",
    [approval.request, approval.revision],
  );
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3::jsonb,$4::jsonb,1,true)",
    [
      approval.request,
      approval.key,
      JSON.stringify(options.release ?? { infoHash: approval.hash ?? "b".repeat(40) }),
      JSON.stringify({ planFiles }),
    ],
  );
}

async function seedAssets(
  state: State,
  options: { title: Title; units: number[]; assetId: string; assetUnit: number },
) {
  for (const unit of options.units) {
    if (unit === options.assetUnit)
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,1,$3,'needs_source')",
        [options.assetId, options.title.id, unit],
      );
    else
      await state.pool.query(
        "insert into assets(title,season,unit,state) values($1,1,$2,'needs_source')",
        [options.title.id, unit],
      );
  }
}

async function assetRows(state: State, title: Title) {
  return (
    await state.pool.query(
      "select id,unit,state,covered_by from assets where title=$1 and season=1 order by unit",
      [title.id],
    )
  ).rows as { id: string; unit: number; state: string; covered_by: string | null }[];
}

function approvalFor(
  volume: { number: number; first: number; last: number; edition: string },
  hash: string | null = "b".repeat(40),
) {
  return {
    request: "00000000-0000-4000-8000-0000000000aa",
    key: "k".repeat(24),
    revision: 0,
    actor: "local",
    kind: "comic",
    identity: "getcomics/Zone-Empire",
    ...(hash !== null ? { hash } : {}),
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
    const volume = {
      number: 1,
      first: 0,
      last: 4,
      edition: "listing-collection-0-4",
    };
    const assetId = "00000000-0000-4000-8000-000000000001";
    const storage = {
      intake: async () => ({ path: book.path, bytes: book.bytes }),
    } as unknown as Storage;
    await withSchema(async (state) => {
      await seedApproval(state, {
        approval: approvalFor(volume),
        title: marvels,
        units: [1, 2, 3, 4],
        planFiles: planFile(volume, [1, 2, 3, 4]),
      });
      await seedAssets(state, {
        title: marvels,
        units: [1, 2, 3, 4],
        assetId,
        assetUnit: 1,
      });
      const bound = await bind(
        state,
        storage,
        assetId,
        book.name,
        book.hash,
        `volume-${volume.edition}`,
        approvalFor(volume),
      );
      assert.deepEqual(bound, { id: assetId, status: "queued" });
      const rows = await assetRows(state, marvels);
      assert.deepEqual(
        rows.map((row) => row.unit),
        [0, 1, 2, 3, 4],
      );
      assert.deepEqual(
        rows.map((row) => [row.unit, row.state]),
        [
          [0, "covered"],
          [1, "queued"],
          [2, "covered"],
          [3, "covered"],
          [4, "covered"],
        ],
      );
      for (const row of rows.filter((row) => row.unit !== 1))
        assert.equal(row.covered_by, assetId, `unit ${row.unit}`);
      const source = (
        await state.pool.query("select volume_number,edition_id from sources where asset=$1", [
          assetId,
        ])
      ).rows[0] as { volume_number: number; edition_id: string };
      assert.equal(source.volume_number, 1);
      assert.equal(source.edition_id, volume.edition);
    });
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
      const storage = {
        intake: async () => ({ path: book.path, bytes: book.bytes }),
      } as unknown as Storage;
      await withSchema(async (state) => {
        const assetId = "00000000-0000-4000-8000-000000000002";
        const approval = approvalFor(volume, null);
        await seedApproval(state, {
          approval,
          title: item.title,
          units: item.units,
          planFiles: planFile(volume, offer.plan.coverage ?? []),
          release: hit as unknown as Record<string, unknown>,
        });
        await seedAssets(state, {
          title: item.title,
          units: item.units,
          assetId,
          assetUnit: offer.unit,
        });
        const bound = await bind(
          state,
          storage,
          assetId,
          book.name,
          book.hash,
          `volume-${volume.edition}`,
          approval,
        );
        assert.deepEqual(bound, { id: assetId, status: "queued" });
        assert.deepEqual(volume, {
          number: 1,
          first: 1,
          last: 4,
          edition: "listing-collection-1-4",
        });
        const rows = await assetRows(state, item.title);
        const extraUnits = rows.map((row) => row.unit).filter((unit) => !item.units.includes(unit));
        assert.deepEqual(
          extraUnits,
          item.title === kingdom ? [4] : [],
          item.name,
        );
      });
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
      edition: Edition | null;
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
        volume: { number: 1, first: 0, last: 3, edition: "listing-collection-0-3" },
        extras: [0],
      },
    ];
    let id = 10;
    for (const item of cases) {
      const assetId = "00000000-0000-4000-8000-0000000000" + String(id++);
      await withSchema(async (state) => {
        await seedApproval(state, {
          approval: approvalFor(item.volume),
          title: marvels,
          units: item.units,
          planFiles: planFile(
            item.volume,
            item.volume.edition === "marvels-collection-4-54"
              ? item.units.filter((unit) => unit >= 4 && unit <= 54)
              : item.units,
          ),
        });
        if (item.edition && item.edition.first_unit > 0) {
          await state.pool.query(
            "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values($1,$2,'collection','en',85,$3,$4,'2024-01-01',$5)",
            [
              marvels.id,
              item.volume.edition,
              item.edition.first_unit,
              item.edition.last_unit,
              item.edition.volume_number,
            ],
          );
        }
        await seedAssets(state, {
          title: marvels,
          units: item.units,
          assetId,
          assetUnit: item.assetUnit,
        });
        const bound = await bind(
          state,
          storage,
          assetId,
          book.name,
          book.hash,
          `volume-${item.volume.edition}`,
          approvalFor(item.volume),
        );
        assert.deepEqual(bound, { id: assetId, status: "queued" });
        const rows = await assetRows(state, marvels);
        const requested = new Set(item.units);
        const extraUnits = rows.map((row) => row.unit).filter((unit) => !requested.has(unit));
        assert.deepEqual(extraUnits, item.extras ?? [], item.volume.edition);
        for (const row of rows) {
          if (row.unit === item.assetUnit) {
            assert.equal(row.state, "queued", `bound unit ${row.unit}`);
            assert.equal(row.covered_by, null, `bound unit ${row.unit}`);
          } else if (row.unit >= item.volume.first && row.unit <= item.volume.last) {
            assert.equal(row.state, "covered", `covered unit ${row.unit}`);
            assert.equal(row.covered_by, assetId, `covered unit ${row.unit}`);
          } else {
            assert.equal(row.state, "needs_source", `uncovered unit ${row.unit}`);
          }
        }
        const covered = rows
          .filter((row) => row.state === "covered")
          .map((row) => row.unit);
        assert.deepEqual(
          covered,
          Array.from(
            { length: item.volume.last - item.volume.first + 1 },
            (_, index) => item.volume.first + index,
          ).filter((unit) => unit !== item.assetUnit),
          item.volume.edition,
        );
      });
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
    await withSchema(async (state) => {
      const assetId = "00000000-0000-4000-8000-000000000003";
      await seedApproval(state, {
        approval: approvalFor(disjointVolume),
        title: marvels,
        units: [1, 2, 3, 4],
        planFiles: planFile(disjointVolume, [1, 2, 3, 4]),
      });
      await seedAssets(state, {
        title: marvels,
        units: [2],
        assetId,
        assetUnit: 2,
      });
      await assert.rejects(
        bind(
          state,
          storage,
          assetId,
          book.name,
          book.hash,
          `volume-${disjointVolume.edition}`,
          approvalFor(disjointVolume),
        ),
        /COVERAGE_NOT_REQUESTED/,
      );
      const asset = (
        await state.pool.query("select state from assets where id=$1", [assetId])
      ).rows[0] as { state: string };
      assert.equal(asset.state, "needs_source");
      const sources = await state.pool.query("select 1 from sources where asset=$1", [assetId]);
      assert.equal(sources.rowCount, 0);
    });

    // Unknown editions and listing ids whose encoded range disagrees with the
    // approved plan remain rejected before any binding occurs.
    const unknownVolume = { number: 1, first: 1, last: 4, edition: "listing-collection-1-4" };
    await withSchema(async (state) => {
      const assetId = "00000000-0000-4000-8000-000000000004";
      await seedApproval(state, {
        approval: approvalFor({ ...unknownVolume, first: 0, last: 4 }),
        title: marvels,
        units: [1, 2, 3, 4],
        planFiles: planFile(unknownVolume, [1, 2, 3, 4]),
      });
      await seedAssets(state, {
        title: marvels,
        units: [1, 2, 3, 4],
        assetId,
        assetUnit: 1,
      });
      await assert.rejects(
        bind(
          state,
          storage,
          assetId,
          book.name,
          book.hash,
          `volume-${unknownVolume.edition}`,
          approvalFor({ ...unknownVolume, first: 0, last: 4 }),
        ),
        /VOLUME_REQUIRED/,
      );
      await assert.rejects(
        bind(
          state,
          storage,
          assetId,
          book.name,
          book.hash,
          "volume-not-a-real-edition",
          approvalFor(unknownVolume),
        ),
        /VOLUME_REQUIRED/,
      );
      const asset = (
        await state.pool.query("select state from assets where id=$1", [assetId])
      ).rows[0] as { state: string };
      assert.equal(asset.state, "needs_source");
      const sources = await state.pool.query("select 1 from sources where asset=$1", [assetId]);
      assert.equal(sources.rowCount, 0);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
