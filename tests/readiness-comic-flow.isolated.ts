import assert from "node:assert/strict";
import test from "node:test";
import { generateBook } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { manifest } from "../packages/core/grants";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { State, digest } from "../packages/core/state";
import { Acquisition } from "../packages/core/acquire";
import { Storage } from "../packages/core/storage";
import { Pipeline } from "../packages/core/worker";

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

test("synthetic complete comic series and one-shot flow through consent to acquisition", async () => {
  const parent = new State();
  let schema: string | undefined;
  let state: State | undefined;
  let pipeline: Pipeline | undefined;
  const titles: Title[] = [
    {
      id: "comic:readiness-c1-" + crypto.randomUUID(),
      name: "Ivory Orbit",
      year: 2024,
      kind: "comic",
      aliases: [],
      released: 3,
      finished: true,
    },
    {
      id: "comic:readiness-c3-" + crypto.randomUUID(),
      name: "The Quiet Engine",
      year: 2025,
      kind: "comic",
      aliases: [],
      released: 1,
      finished: true,
    },
  ];
  const unitsByTitle = new Map<string, number[]>([
    [titles[0].id, [1, 2, 3]],
    [titles[1].id, [1]],
  ]);
  const bodies = new Map<string, Uint8Array>();
  const callbackErrors: string[] = [];
  const entries = [];
  for (const title of titles) {
    for (const unit of unitsByTitle.get(title.id)!) {
      const bytes = await generateBook({ ...title, id: "demo", generated: true }, unit);
      const sha256 = digest(bytes);
      const prefix = title === titles[0] ? "c1issue" : "c3issue";
      const id = prefix + String(unit).padStart(3, "0");
      bodies.set(id, bytes);
      entries.push({
        title: title.id,
        kind: "comic" as const,
        year: title.year,
        season: 1,
        unit,
        issuer: "Synthetic Press " + title.name,
        name: `${title.name} #${unit}`,
        authorized: true,
        bytes: bytes.length,
        sha256,
        via: { type: "pixeldrain" as const, ids: [id] },
      });
    }
  }
  const grants = manifest(entries);
  const fetches: Array<string> = [];
  const fetchSnapshot = (): string[] => [...fetches];
  try {
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    const storage = new Storage();
    pipeline = new Pipeline(state);
    const acquisition = new Acquisition(state, storage, undefined, async (input) => {
      try {
        const url = new URL(String(input));
        fetches.push(url.pathname);
        const parts = url.pathname.split("/");
        const id = parts[3];
        assert.ok(id);
        const bytes = bodies.get(id);
        if (!bytes) throw Error("UNEXPECTED_SYNTHETIC_FILE " + id);
        if (url.pathname.endsWith("/info"))
          return Response.json({ name: "synthetic.cbz", size: bytes.length });
        return new Response(new Uint8Array(bytes));
      } catch (error) {
        callbackErrors.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    });
    const engine = new Searches(state, acquisition, undefined, async () => grants);
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    for (const title of titles) await state.tx((db) => state!.put(db, title));
    const requestIds: string[] = [];
    for (const title of titles) {
      const prompt =
        title === titles[0] ? "download Ivory Orbit comic" : "download The Quiet Engine comic issue 1";
      const proposed = await requests.handle("local", crypto.randomUUID(), prompt);
      assert.match(proposed.text, new RegExp(title.name));
      const confirmed = await requests.handle("local", crypto.randomUUID(), "yes");
      assert.ok(confirmed.request);
      requestIds.push(confirmed.request);
      const fetchOffset = fetchSnapshot().length;
      const requestRow = (
        await state.pool.query("select units from requests where id=$1", [confirmed.request])
      ).rows[0] as { units: number[] };
      assert.deepEqual(requestRow.units, unitsByTitle.get(title.id));
      await engine.run(confirmed.request);
      assert.deepEqual(fetchSnapshot().slice(fetchOffset), []);
      const rows: Array<{ key: string; release: Record<string, unknown> }> = (
        await state.pool.query("select key,release from discoveries where request=$1 order by key", [
          confirmed.request,
        ])
      ).rows;
      assert.equal(rows.length, unitsByTitle.get(title.id)!.length);
      for (const row of rows) {
        const mapped = grants.find(
          (grant) => grant.title === title.id && grant.sha256 === row.release.sha256,
        );
        assert.ok(mapped);
        assert.deepEqual(row.release.coverage, [mapped.unit]);
        assert.match(
          await state.tx((db) => control(db, "local", `/approve ${confirmed.request} ${row.key}`)),
          /Approved/i,
        );
      }
      assert.match(
        await state.tx((db) => control(db, "local", `/acquire ${confirmed.request}`)),
        /enabled/i,
      );
      const expectedUnits = unitsByTitle.get(title.id)!;
      const expectedIds = expectedUnits.map(
        (unit) => (title === titles[0] ? "c1issue" : "c3issue") + String(unit).padStart(3, "0"),
      );
      for (let round = 0; round < expectedUnits.length; round++) {
        await engine.run(confirmed.request);
        const queued = (
          await state.pool.query(
            "select id,unit from assets where title=$1 and season=1 and state='queued' order by unit",
            [title.id],
          )
        ).rows as Array<{ id: string; unit: number }>;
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
            [title.id, confirmed.request],
          );
          assert.equal(
            queued.length,
            1,
            JSON.stringify({ queuedCount: queued.length, assets: diagnostic.rows }),
          );
        }
        for (const asset of queued) await pipeline.process(asset.id);
      }
      const paths = fetchSnapshot().slice(fetchOffset);
      assert.deepEqual(callbackErrors, []);
      assert.deepEqual(paths.length, expectedUnits.length * 2);
      assert.deepEqual(paths.filter((path) => path.endsWith("/info")).length, expectedUnits.length);
      assert.deepEqual(paths.filter((path) => !path.endsWith("/info")).length, expectedUnits.length);
      const fetchedIds = paths.map((path) => path.split("/")[3]);
      assert.deepEqual(fetchedIds.sort(), [...expectedIds, ...expectedIds].sort());
      for (const id of expectedIds) {
        assert.equal(paths.filter((path) => path === `/api/file/${id}/info`).length, 1);
        assert.equal(paths.filter((path) => path === `/api/file/${id}`).length, 1);
      }
      const completed: Array<{
        id: string;
        unit: number;
        state: string;
        report: Record<string, unknown> | null;
        filename: string;
        hash: string;
      }> = (
        await state.pool.query(
          "select id,unit,state,report,filename,hash from assets where title=$1 and season=1 order by unit",
          [title.id],
        )
      ).rows;
      assert.deepEqual(
        completed.map((row) => row.state),
        expectedUnits.map(() => "available"),
      );
      assert.ok(completed.every((row) => row.report?.remote));
      assert.equal(new Set(completed.map((row) => row.report?.remote)).size, expectedUnits.length);
      assert.ok(completed.every((row) => row.filename && row.hash));
      assert.equal(
        (
          await state.pool.query("select * from sources where asset=any($1::uuid[])", [
            completed.map((row) => row.id),
          ])
        ).rowCount,
        expectedUnits.length,
      );
      const sourceIds: string[] = (
        await state.pool.query("select hash from sources where asset=any($1::uuid[]) order by asset", [
          completed.map((row) => row.id),
        ])
      ).rows.map((row) => row.hash);
      assert.equal(new Set(sourceIds).size, expectedUnits.length);
      assert.equal(
        (await state.pool.query("select * from follows where title=$1 and enabled", [title.id]))
          .rowCount,
        0,
      );
      const fetched = fetchSnapshot().length;
      await engine.run(confirmed.request);
      assert.equal(fetchSnapshot().length, fetched);
      assert.equal(
        (await state.pool.query("select * from assets where title=$1", [title.id])).rowCount,
        expectedUnits.length,
      );
    }
    assert.equal(requestIds.length, 2);
  } finally {
    await pipeline?.close();
    await state?.close();
    if (schema) await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
