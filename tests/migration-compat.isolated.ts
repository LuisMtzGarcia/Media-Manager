// Opt-in compatibility test on a disposable private PostgreSQL cluster.
// Never connects to the workspace cluster (port 15432).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { digest, State } from "../packages/core/state";

const repoRoot = process.cwd();
const baseCommit = "27c75683b8eb847b2b689cda689b4f731f3b7821";
const legacyCommit = "d355bb6d104a034865be18adeea9e943556445ce";
const combinedCommit = "ce80eed86f3cb49c3b976d8d2d39b31dbb693ffc";
const liveHashes = {
  "0105_manga_intents.sql": "49155390c6febd01d91eb14174bf61cc84d0495334e73438f0b161b39bd2c8e1",
  "0106_publication_floor.sql": "fd389a6f8c1220dde5699ac1b584a19d0e6b837c310a45dd6b74858d851be49d",
  "0107_movie_preferences.sql": "47583312e7dc4178b50e88591bee9b4e3550e961c34e61ddd79dd4bea2ea6016",
};

type Fixtures = {
  root: string;
  base: string;
  combined: string;
  ce80eed: string;
  legacySql: string;
  movieSql: string;
};

function pgTool(name: string) {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return path.join(repoRoot, ".tools", "pgsql", "bin", name + suffix);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(Error("NO_PRIVATE_PORT"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function exportTracked(rev: string, dest: string) {
  mkdirSync(dest, { recursive: true });
  const archive = path.join(dest, "migrations.tar");
  execFileSync("git", ["archive", "--format=tar", "--output", archive, rev, "migrations"], {
    cwd: repoRoot,
    stdio: "pipe",
  });
  execFileSync("tar", ["-xf", archive, "-C", dest], { cwd: repoRoot, stdio: "pipe" });
  rmSync(archive, { force: true });
}

function makeFixtures(): Fixtures {
  const root = mkdtempSync(path.join(tmpdir(), "mm-migration-fixtures-"));
  try {
    const base = path.join(root, "base");
    const combined = path.join(root, "combined");
    const ce80eed = path.join(root, "ce80eed");
    exportTracked(baseCommit, base);
    exportTracked("HEAD", combined);
    exportTracked(combinedCommit, ce80eed);
    cpSync(path.join(ce80eed, "migrations"), path.join(combined, "migrations"), {
      recursive: true,
      force: true,
    });
    for (const fixture of [base, combined, ce80eed]) {
      cpSync(path.join(repoRoot, "data"), path.join(fixture, "data"), {
        recursive: true,
        force: true,
      });
    }
    const legacySql = execFileSync(
      "git",
      ["show", `${legacyCommit}:migrations/0107_movie_preferences.sql`],
      { cwd: repoRoot, encoding: "utf8" },
    );
    return {
      root,
      base,
      combined,
      ce80eed,
      legacySql,
      movieSql: path.join(combined, "migrations", "0108_movie_preferences.sql"),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function normalizedDigest(sql: string) {
  return digest(sql.replaceAll("\r\n", "\n"));
}

function sqlText(file: string) {
  return readFileSync(file, "utf8");
}

async function withMigrations<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(directory);
  try {
    return await run();
  } finally {
    process.chdir(previous);
  }
}

async function ledger(state: State) {
  const rows = (await state.pool.query("select name, hash from migrations order by name")).rows as {
    name: string;
    hash: string;
  }[];
  return new Map(rows.map((row) => [row.name, row.hash]));
}

async function tableColumns(state: State, schema: string, table: string) {
  const rows = (
    await state.pool.query(
      "select column_name from information_schema.columns where table_schema=$1 and table_name=$2",
      [schema, table],
    )
  ).rows as { column_name: string }[];
  return new Set(rows.map((row) => row.column_name));
}

async function hasTable(state: State, schema: string, table: string) {
  const result = await state.pool.query(
    "select 1 from information_schema.tables where table_schema=$1 and table_name=$2",
    [schema, table],
  );
  return result.rowCount === 1;
}

async function insertRequest(
  state: State,
  actor: string,
  audio: string | null,
  subtitle: string | null,
) {
  const result = (await state.pool.query(
    "insert into requests(actor,season,units,audio_preference,subtitle_preference) values($1,1,'{}',$2,$3) returning id",
    [actor, audio, subtitle],
  )) as { rows: { id: string }[] };
  return result.rows[0]?.id;
}

async function preferences(state: State, id: string) {
  const rows = (
    await state.pool.query(
      "select audio_preference,subtitle_preference from requests where id=$1",
      [id],
    )
  ).rows as { audio_preference: string | null; subtitle_preference: string | null }[];
  return rows[0];
}

async function applySeed(
  state: State,
  entries: { name: string; sql?: string; file?: string }[],
) {
  await state.tx(async (db) => {
    for (const entry of entries) {
      const sql = entry.sql ?? sqlText(entry.file as string);
      await db.query(sql);
      await db.query("insert into migrations values($1,$2)", [entry.name, normalizedDigest(sql)]);
    }
  });
}

async function startPrivateCluster() {
  const root = mkdtempSync(path.join(tmpdir(), "mm-migration-pg-"));
  const dataDir = path.join(root, "data");
  const log = path.join(root, "postgres.log");
  let port = await freePort();
  while (port === 15432 || port === 16379) port = await freePort();
  assert.notEqual(port, 15432);
  try {
    execFileSync(
      pgTool("initdb"),
      ["-D", dataDir, "-U", "manager", "--auth=trust", "-E", "UTF8", "--locale=C", "--no-sync"],
      { stdio: "pipe" },
    );
    appendFileSync(
      path.join(dataDir, "postgresql.conf"),
      `\nlisten_addresses='127.0.0.1'\nport=${port}\n`,
    );
    execFileSync(pgTool("pg_ctl"), ["-D", dataDir, "-l", log, "-w", "start"], { stdio: "ignore" });
  } catch (error) {
    try {
      execFileSync(pgTool("pg_ctl"), ["-D", dataDir, "-m", "immediate", "-w", "stop"], {
        stdio: "ignore",
      });
    } catch {}
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    port,
    stop() {
      try {
        execFileSync(pgTool("pg_ctl"), ["-D", dataDir, "-m", "fast", "-w", "stop"], {
          stdio: "ignore",
        });
      } catch {}
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("movie preference migration compatibility on disposable PostgreSQL", async (t) => {
  const cluster = await startPrivateCluster();
  const fixtures = makeFixtures();
  const admin = new State(undefined, cluster.port);
  try {
    await admin.pool.query("create extension if not exists pg_trgm with schema public");
    await t.test("fixture hashes match recorded live migrations", () => {
      const movieSql = sqlText(fixtures.movieSql);
      assert.equal(normalizedDigest(fixtures.legacySql), normalizedDigest(movieSql));
      assert.equal(normalizedDigest(movieSql), liveHashes["0107_movie_preferences.sql"]);
      assert.equal(
        normalizedDigest(sqlText(path.join(fixtures.combined, "migrations", "0105_manga_intents.sql"))),
        liveHashes["0105_manga_intents.sql"],
      );
      assert.equal(
        normalizedDigest(
          sqlText(path.join(fixtures.combined, "migrations", "0106_publication_floor.sql")),
        ),
        liveHashes["0106_publication_floor.sql"],
      );
    });

    const open = async () => {
      const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
      await admin.pool.query("create schema " + schema);
      const state = new State(schema, cluster.port);
      await withMigrations(fixtures.base, () => state.migrate());
      return { schema, state };
    };
    const combined = (state: State) => withMigrations(fixtures.combined, () => state.migrate());
    const seedLegacy = async (state: State) =>
      applySeed(state, [
        {
          name: "0105_manga_intents.sql",
          file: path.join(fixtures.ce80eed, "migrations", "0105_manga_intents.sql"),
        },
        {
          name: "0106_publication_floor.sql",
          file: path.join(fixtures.ce80eed, "migrations", "0106_publication_floor.sql"),
        },
      ]);
    const canonical = (state: State) =>
      applySeed(state, [{ name: "0108_movie_preferences.sql", file: fixtures.movieSql }]);
    const legacyMovie = (state: State) =>
      applySeed(state, [{ name: "0107_movie_preferences.sql", sql: fixtures.legacySql }]);

    await t.test("fresh combined migrations apply 0108 once and preserve preferences", async () => {
      const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
      await admin.pool.query("create schema " + schema);
      const state = new State(schema, cluster.port);
      try {
        await combined(state);
        const id = await insertRequest(state, "fresh", "Spanish", "English");
        const first = await ledger(state);
        assert.equal(first.get("0108_movie_preferences.sql"), liveHashes["0107_movie_preferences.sql"]);
        assert.equal(first.has("0107_movie_preferences.sql"), false);
        assert.ok(first.has("0107_verified_editions.sql"));
        assert.ok(first.has("0109_manga_quality_profiles.sql"));
        await combined(state);
        assert.deepEqual(Object.fromEntries(await ledger(state)), Object.fromEntries(first));
        assert.deepEqual(await preferences(state, id), {
          audio_preference: "Spanish",
          subtitle_preference: "English",
        });
        const columns = await tableColumns(state, schema, "requests");
        assert.ok(columns.has("audio_preference") && columns.has("subtitle_preference"));
        assert.ok(await hasTable(state, schema, "verified_edition_provenance"));
        assert.ok(await hasTable(state, schema, "manga_quality_profiles"));
      } finally {
        await state.close();
      }
    });

    await t.test("0104 state upgrades through 0105-0109 twice and preserves preferences", async () => {
      const { schema, state } = await open();
      try {
        const existing = (
          await state.pool.query(
            "insert into requests(actor,season,units) values('pre-0108',1,'{}') returning id",
          )
        ).rows[0] as { id: string };
        assert.equal((await ledger(state)).has("0105_manga_intents.sql"), false);
        await combined(state);
        await state.pool.query(
          "update requests set audio_preference=$1,subtitle_preference=$2 where id=$3",
          ["Spanish", "English", existing.id],
        );
        const afterFirst = await ledger(state);
        assert.equal(afterFirst.get("0108_movie_preferences.sql"), liveHashes["0107_movie_preferences.sql"]);
        assert.equal(afterFirst.get("0105_manga_intents.sql"), liveHashes["0105_manga_intents.sql"]);
        assert.equal(
          afterFirst.get("0106_publication_floor.sql"),
          liveHashes["0106_publication_floor.sql"],
        );
        assert.ok(afterFirst.has("0107_verified_editions.sql"));
        assert.ok(afterFirst.has("0109_manga_quality_profiles.sql"));
        await combined(state);
        assert.deepEqual(Object.fromEntries(await ledger(state)), Object.fromEntries(afterFirst));
        assert.deepEqual(await preferences(state, existing.id), {
          audio_preference: "Spanish",
          subtitle_preference: "English",
        });
        const columns = await tableColumns(state, schema, "requests");
        assert.ok(columns.has("audio_preference") && columns.has("subtitle_preference"));
      } finally {
        await state.close();
      }
    });

    await t.test("legacy 0105/0106 + 0107 movie ledger aliases 0108 and preserves parity", async () => {
      const { schema, state } = await open();
      try {
        await seedLegacy(state);
        await legacyMovie(state);
        const before = await ledger(state);
        assert.equal(before.get("0105_manga_intents.sql"), liveHashes["0105_manga_intents.sql"]);
        assert.equal(
          before.get("0106_publication_floor.sql"),
          liveHashes["0106_publication_floor.sql"],
        );
        assert.equal(
          before.get("0107_movie_preferences.sql"),
          liveHashes["0107_movie_preferences.sql"],
        );
        const id = await insertRequest(state, "legacy", "Spanish", "English");
        await combined(state);
        const after = await ledger(state);
        for (const [name, hash] of before) assert.equal(after.get(name), hash);
        assert.equal(after.get("0107_movie_preferences.sql"), liveHashes["0107_movie_preferences.sql"]);
        assert.equal(after.has("0108_movie_preferences.sql"), false);
        assert.equal(after.get("0107_verified_editions.sql"), normalizedDigest(sqlText(
          path.join(fixtures.combined, "migrations", "0107_verified_editions.sql"),
        )));
        assert.equal(after.get("0109_manga_quality_profiles.sql"), normalizedDigest(sqlText(
          path.join(fixtures.combined, "migrations", "0109_manga_quality_profiles.sql"),
        )));
        await combined(state);
        assert.deepEqual(Object.fromEntries(await ledger(state)), Object.fromEntries(after));
        assert.deepEqual(await preferences(state, id), {
          audio_preference: "Spanish",
          subtitle_preference: "English",
        });
        assert.ok(await hasTable(state, schema, "verified_edition_provenance"));
        assert.ok(await hasTable(state, schema, "manga_quality_profiles"));
      } finally {
        await state.close();
      }
    });

    await t.test("current 0108 ledger applies only new 0107 editions and 0109 twice", async () => {
      const { state } = await open();
      try {
        await seedLegacy(state);
        await canonical(state);
        const id = await insertRequest(state, "current", "Spanish", "English");
        const before = await ledger(state);
        assert.equal(before.get("0108_movie_preferences.sql"), liveHashes["0107_movie_preferences.sql"]);
        await combined(state);
        const after = await ledger(state);
        for (const [name, hash] of before) assert.equal(after.get(name), hash);
        assert.equal(after.has("0107_movie_preferences.sql"), false);
        assert.ok(after.has("0107_verified_editions.sql"));
        assert.ok(after.has("0109_manga_quality_profiles.sql"));
        await combined(state);
        assert.deepEqual(Object.fromEntries(await ledger(state)), Object.fromEntries(after));
        assert.deepEqual(await preferences(state, id), {
          audio_preference: "Spanish",
          subtitle_preference: "English",
        });
      } finally {
        await state.close();
      }
    });

    await t.test("legacy checksum drift rejects without changing ledger or schema", async () => {
      const { schema, state } = await open();
      try {
        await seedLegacy(state);
        await applySeed(state, [{ name: "0107_movie_preferences.sql", sql: fixtures.legacySql }]);
        await state.pool.query(
          "update migrations set hash=$1 where name='0107_movie_preferences.sql'",
          ["0".repeat(64)],
        );
        const id = await insertRequest(state, "drift", "Spanish", "English");
        await assert.rejects(combined(state), /MIGRATION_DRIFT/);
        const after = await ledger(state);
        assert.equal(after.get("0107_movie_preferences.sql"), "0".repeat(64));
        assert.equal(after.has("0107_verified_editions.sql"), false);
        assert.equal(after.has("0108_movie_preferences.sql"), false);
        assert.equal(after.has("0109_manga_quality_profiles.sql"), false);
        assert.deepEqual(await preferences(state, id), {
          audio_preference: "Spanish",
          subtitle_preference: "English",
        });
        assert.equal(await hasTable(state, schema, "verified_edition_provenance"), false);
        assert.equal(await hasTable(state, schema, "manga_quality_profiles"), false);
      } finally {
        await state.close();
      }
    });

    for (const [label, partial] of [
      ["both columns missing", null],
      ["one expected column missing", "alter table requests add column audio_preference text"],
    ] as const) {
      await t.test(`matching legacy checksum with ${label} rejects`, async () => {
        const { schema, state } = await open();
        try {
          await seedLegacy(state);
          await state.tx(async (db) => {
            if (partial) await db.query(partial);
            await db.query("insert into migrations values($1,$2)", [
              "0107_movie_preferences.sql",
              normalizedDigest(fixtures.legacySql),
            ]);
          });
          const before = await ledger(state);
          await assert.rejects(combined(state), /MIGRATION_DRIFT/);
          const after = await ledger(state);
          assert.deepEqual(Object.fromEntries(after), Object.fromEntries(before));
          assert.equal(after.has("0108_movie_preferences.sql"), false);
          assert.equal(after.has("0107_verified_editions.sql"), false);
          assert.equal(after.has("0109_manga_quality_profiles.sql"), false);
          const columns = await tableColumns(state, schema, "requests");
          assert.equal(columns.has("audio_preference"), partial !== null);
          assert.equal(columns.has("subtitle_preference"), false);
          assert.equal(await hasTable(state, schema, "verified_edition_provenance"), false);
          assert.equal(await hasTable(state, schema, "manga_quality_profiles"), false);
        } finally {
          await state.close();
        }
      });
    }
  } finally {
    await admin.close();
    rmSync(fixtures.root, { recursive: true, force: true });
    cluster.stop();
  }
});
