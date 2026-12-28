import assert from "node:assert/strict";
import test from "node:test";
import { Acquisition } from "../packages/core/acquire";
import { generateBook } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { manifest } from "../packages/core/grants";
import { Pipeline } from "../packages/core/worker";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { syncVerifiedEditions } from "../packages/core/verified-editions";

const globals = globalThis as typeof globalThis & {
  __READINESS_ISOLATION_ACTIVE__?: boolean;
  __READINESS_PG_PORT__?: number;
  __READINESS_LIBRARY_ACTIVE__?: boolean;
};
assert.equal(globals.__READINESS_ISOLATION_ACTIVE__, true);
assert.ok(Number.isSafeInteger(globals.__READINESS_PG_PORT__));
assert.ok(globals.__READINESS_PG_PORT__! >= 20000 && globals.__READINESS_PG_PORT__! <= 65535);
assert.equal(process.env.AUDIT_LIBRARY, "komga");
assert.equal(globals.__READINESS_LIBRARY_ACTIVE__, true);

test("authorized compendium grants bind exactly one C4 and two C5 files", async () => {
  const parent = new State();
  let schema: string | undefined;
  let state: State | undefined;
  let pipeline: Pipeline | undefined;
  const c4: Title = {
    id: "comic:synthetic-c4-" + crypto.randomUUID(),
    name: "Silver Lattice",
    year: 2024,
    kind: "comic",
    aliases: [],
    released: 4,
    finished: true,
    firstVolume: [1, 2, 3, 4],
    volumesOnly: true,
  };
  const c5: Title = {
    id: "comic:synthetic-c5-" + crypto.randomUUID(),
    name: "Lantern Index",
    year: 2025,
    kind: "comic",
    aliases: [],
    released: 8,
    finished: true,
    firstVolume: [1, 2, 3, 4],
    volumesOnly: true,
  };
  const specs = [
    { title: c4, ranges: [{ first: 1, last: 4, volume: 1, edition: "fan-c4" }] },
    {
      title: c5,
      ranges: [
        { first: 1, last: 4, volume: 1, edition: "fan-c5-1" },
        { first: 5, last: 8, volume: 2, edition: "fan-c5-2" },
      ],
    },
  ];
  const bodies = new Map<string, Uint8Array>();
  const grantInputs = [];
  const catalogInput = (title: Title, ranges: (typeof specs)[number]["ranges"]) => ({
    version: 1,
    updated: "2025-02-15",
    sources: [
      {
        id: title === c4 ? "c4-publisher" : "c5-publisher",
        role: "publisher",
        publisher: "Synthetic Press",
        url: "https://press.example.invalid/series",
        checked: "2025-02-15",
      },
      {
        id: title === c4 ? "c4-collected" : "c5-collected",
        role: "collected-edition",
        publisher: "Synthetic Press",
        url: "https://press.example.invalid/series",
        checked: "2025-02-15",
      },
    ],
    series: [
      {
        title: title.id,
        name: title.name,
        year: title.year,
        kind: "comic",
        provenance: [
          title === c4 ? "c4-publisher" : "c5-publisher",
          title === c4 ? "c4-collected" : "c5-collected",
        ],
        checked: "2025-02-15",
        editions: ranges.map((range) => ({
          id: range.edition,
          format: "collection",
          collection: "compendium",
          volume: range.volume,
          language: "en",
          quality: 76,
          start: range.first,
          end: range.last,
          released: title === c4 ? "2024-12-10" : "2025-12-10",
        })),
      },
    ],
  });
  for (const spec of specs) {
    for (const range of spec.ranges) {
      const bytes = await generateBook({ ...spec.title, id: "demo", generated: true }, range.volume);
      const hash = digest(bytes);
      const id = (spec.title === c4 ? "c4pack" : "c5pack") + range.volume;
      bodies.set(id, bytes);
      grantInputs.push({
        title: spec.title.id,
        kind: "comic" as const,
        year: spec.title.year,
        season: 1,
        unit: range.first,
        issuer: "Authorized Synthetic Fan Publisher",
        name: `${spec.title.name} Compendium Volume ${range.volume}`,
        authorized: true as const,
        bytes: bytes.length,
        sha256: hash,
        via: { type: "pixeldrain" as const, ids: [id] },
        sidecar: "volume-" + range.edition,
      });
    }
  }
  const grants = manifest(grantInputs);
  const fetches: string[] = [];
  const fetchSnapshot = () => [...fetches];
  const callbackErrors: string[] = [];
  try {
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    for (const spec of specs) {
      await state.tx(async (db) => {
        await state!.put(db, spec.title);
        await syncVerifiedEditions(db, spec.title, catalogInput(spec.title, spec.ranges));
      });
    }
    const storage = new Storage();
    pipeline = new Pipeline(state);
    const acquisition = new Acquisition(state, storage, undefined, async (input) => {
      try {
        const url = new URL(String(input));
        fetches.push(url.pathname);
        const id = url.pathname.split("/")[3];
        const bytes = bodies.get(id);
        if (!bytes) throw Error("UNEXPECTED_SYNTHETIC_FILE " + id);
        if (url.pathname.endsWith("/info"))
          return Response.json({ name: "authorized-compendium.cbz", size: bytes.length });
        return new Response(new Uint8Array(bytes));
      } catch (error) {
        callbackErrors.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    });
    const engine = new Searches(state, acquisition, undefined, async () => grants);
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    for (const spec of specs) {
      const batches = spec.title === c4 ? [spec.ranges] : [[spec.ranges[0]], [spec.ranges[1]]];
      for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
        const batchRanges = batches[batchIndex];
        let confirmed: { request?: string };
        if (spec.title === c5 && batchIndex === 1) {
          await requests.handle("local", crypto.randomUUID(), "continue");
          confirmed = await requests.handle("local", crypto.randomUUID(), "yes");
        } else {
          const proposed = await requests.handle(
            "local",
            crypto.randomUUID(),
            `download ${spec.title.name} comic`,
          );
          assert.match(proposed.text, new RegExp(spec.title.name));
          confirmed = await requests.handle("local", crypto.randomUUID(), "yes");
        }
        assert.ok(confirmed.request);
        if (batchIndex === 0) {
          const initialRow = (
            await state.pool.query("select units from requests where id=$1", [confirmed.request])
          ).rows[0] as { units: number[] };
          assert.deepEqual(initialRow.units, [1, 2, 3, 4]);
        }
        if (spec.title === c5 && batchIndex === 1) {
          const continuedRow = (
            await state.pool.query("select units from requests where id=$1", [confirmed.request])
          ).rows[0] as { units: number[] };
          assert.deepEqual(continuedRow.units, [5, 6, 7, 8]);
        }
        const start = fetchSnapshot().length;
        await engine.run(confirmed.request);
        assert.deepEqual(fetchSnapshot().slice(start), []);
        const rows = (
          await state.pool.query("select key,release from discoveries where request=$1", [
            confirmed.request,
          ])
        ).rows as Array<{ key: string; release: Record<string, unknown> }>;
        assert.equal(rows.length, batchRanges.length);
        for (const row of rows) {
          const grant = grants.find(
            (entry) => entry.title === spec.title.id && entry.sha256 === row.release.sha256,
          );
          assert.ok(grant);
          const range = batchRanges.find((entry) => "volume-" + entry.edition === grant.sidecar);
          assert.ok(range);
          assert.deepEqual(
            row.release.coverage,
            Array.from({ length: range.last - range.first + 1 }, (_, index) => range.first + index),
          );
          await state.tx((db) => control(db, "intruder", `/approve ${confirmed.request} ${row.key}`));
          assert.equal(
            (
              await state.pool.query("select accepted from discoveries where request=$1 and key=$2", [
                confirmed.request,
                row.key,
              ])
            ).rows[0].accepted,
            false,
          );
          assert.match(
            await state.tx((db) => control(db, "local", `/approve ${confirmed.request} ${row.key}`)),
            /Approved/i,
          );
        }
        await engine.run(confirmed.request);
        assert.deepEqual(fetchSnapshot().slice(start), []);
        assert.match(
          await state.tx((db) => control(db, "local", `/acquire ${confirmed.request}`)),
          /enabled/i,
        );
        const expectedIds = batchRanges.map(
          (range) => (spec.title === c4 ? "c4pack" : "c5pack") + range.volume,
        );
        for (let round = 0; round < batchRanges.length; round++) {
          await engine.run(confirmed.request);
          const queued = (
            await state.pool.query(
              "select id from assets where title=$1 and season=1 and state='queued'",
              [spec.title.id],
            )
          ).rows as Array<{ id: string }>;
          if (queued.length !== 1) {
            const diagnostic: {
              rows: Array<{
                unit: number;
                state: string;
                last_error: string | null;
                phase: string | null;
              }>;
            } = await state.pool.query<{
              unit: number;
              state: string;
              last_error: string | null;
              phase: string | null;
            }>(
              "select a.unit,a.state,a.last_error,s.phase from assets a left join searches s on s.request=$2 where a.title=$1 and a.season=1 order by a.unit",
              [spec.title.id, confirmed.request],
            );
            assert.equal(
              queued.length,
              1,
              JSON.stringify({ queuedCount: queued.length, assets: diagnostic.rows }),
            );
          }
          await pipeline.process(queued[0].id);
        }
        const paths = fetchSnapshot().slice(start);
        assert.equal(paths.length, expectedIds.length * 2);
        for (const id of expectedIds) {
          assert.equal(paths.filter((path) => path === `/api/file/${id}/info`).length, 1);
          assert.equal(paths.filter((path) => path === `/api/file/${id}`).length, 1);
        }
        const assets = (
          await state.pool.query(
            "select id,unit,state,covered_by,filename,hash,report from assets where title=$1 and season=1 order by unit",
            [spec.title.id],
          )
        ).rows as Array<{
          id: string;
          unit: number;
          state: string;
          covered_by: string | null;
          filename: string;
          hash: string;
          report: Record<string, unknown> | null;
        }>;
        const through = Math.max(...batchRanges.map((range) => range.last));
        const expectedUnits = Array.from({ length: through }, (_, index) => index + 1);
        assert.deepEqual(
          assets.map((asset) => asset.state),
          expectedUnits.map(() => "available"),
        );
        for (const range of spec.ranges.slice(0, batchIndex + 1)) {
          const anchor = assets.find((asset) => asset.unit === range.first)!;
          assert.equal(anchor.covered_by, null);
          assert.ok(anchor.report?.remote);
          for (let unit = range.first + 1; unit <= range.last; unit++)
            assert.equal(assets.find((asset) => asset.unit === unit)!.covered_by, anchor.id);
        }
        const acquiredIds = spec.ranges
          .slice(0, batchIndex + 1)
          .map((range) => (spec.title === c4 ? "c4pack" : "c5pack") + range.volume);
        assert.equal(
          new Set(assets.map((asset) => asset.report?.remote).filter(Boolean)).size,
          acquiredIds.length,
        );
        assert.equal(
          (
            await state.pool.query("select * from sources where asset=any($1::uuid[])", [
              assets.map((asset) => asset.id),
            ])
          ).rowCount,
          acquiredIds.length,
        );
        assert.equal(
          (await state.pool.query("select * from follows where title=$1 and enabled", [spec.title.id]))
            .rowCount,
          0,
        );
        assert.deepEqual(callbackErrors, []);
        const beforeReplay = fetchSnapshot().length;
        await engine.run(confirmed.request);
        assert.equal(fetchSnapshot().length, beforeReplay);
      }
    }
  } finally {
    await pipeline?.close();
    await state?.close();
    if (schema) await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
