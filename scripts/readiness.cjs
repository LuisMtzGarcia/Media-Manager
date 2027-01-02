// Node orchestrator for isolated PostgreSQL acceptance. Child-only env, loopback
// only, high ephemeral port, bounded spawnSync timeouts, pg identity check
// before migrations. No .env, no psql, no unix socket, no secrets in output.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const args = process.argv.slice(2);
const opt = (n, d = "") => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] ?? d : d; };
const root = path.resolve(__dirname, "..");
const tools = path.resolve(opt("--tools"));
const keep = args.includes("--keep");
const tests = (opt("--tests") ? opt("--tests").split(",") : [
  "dist/tests/search.live.js", "dist/tests/telegram.persistence.isolated.js", "dist/tests/request.live.js", "dist/tests/comic-intake.isolated.js", "dist/tests/comic-intake-auto.isolated.js", "dist/tests/comic-intake-auto-2.isolated.js", "dist/tests/web-chat.isolated.js", "dist/tests/media-choice.isolated.js",
]).filter(Boolean);
const allowed = new Set(["dist/tests/search.live.js", "dist/tests/telegram.persistence.isolated.js", "dist/tests/request.live.js", "dist/tests/comic-intake.isolated.js", "dist/tests/comic-intake-auto.isolated.js", "dist/tests/comic-intake-auto-2.isolated.js", "dist/tests/comic-share-proof.isolated.js", "dist/tests/web-chat.isolated.js", "dist/tests/media-choice.isolated.js", "dist/tests/import-move.isolated.js", "dist/tests/manga-edition-flow.isolated.js", "dist/tests/request-messages.isolated.js", "dist/tests/request-messages-fixes.isolated.js", "dist/tests/comic-annual-flow.isolated.js", "dist/tests/opm-webcomic.isolated.js", "dist/tests/publication-42p18.isolated.js", "dist/tests/movie-discovery.isolated.js", "dist/tests/collection-commands.isolated.js", "dist/tests/quality-first.isolated.js", "dist/tests/staging.isolated.js", "dist/tests/book-acquisition.isolated.js", "dist/tests/book-monitor.isolated.js", "dist/tests/post-transfer.isolated.js", "dist/tests/pipeline-manga-anime.isolated.js", "dist/tests/comic-series-acquisition.isolated.js", "dist/tests/discovery-alerts.isolated.js", "dist/tests/discovery.isolated.js", "dist/tests/intake-collection-extras.isolated.js", "dist/tests/movie-request.isolated.js", "dist/tests/placeholders.isolated.js", "dist/tests/retry.isolated.js", "dist/tests/book-discovery.isolated.js", "dist/tests/book-catalog.isolated.js", "dist/tests/acquire.isolated.js", "dist/tests/controls.isolated.js", "dist/tests/dv-jobs.isolated.js", "dist/tests/scheduling.isolated.js", "dist/tests/seeder-gate.isolated.js"]);
for (const t of tests) if (!allowed.has(t)) throw Error("READINESS_TEST_NOT_ALLOWLISTED");
for (const f of ["initdb.exe", "pg_ctl.exe"]) if (!fs.existsSync(path.join(tools, "pgsql", "bin", f))) throw Error("READINESS_TOOLS_MISSING");
const bin = path.join(tools, "pgsql", "bin");
const childEnv = { PATH: [path.join(tools, "node-v24.24.0-win-x64"), path.join(tools, "node_modules", ".bin"), bin, process.env.PATH || ""].join(path.delimiter), SYSTEMROOT: process.env.SYSTEMROOT || "", WINDIR: process.env.WINDIR || "", COMSPEC: process.env.COMSPEC || "", TEMP: os.tmpdir(), TMP: os.tmpdir() };
function run(cmd, a, timeout, extraEnv = {}) {
  const r = spawnSync(cmd, a, { stdio: "ignore", timeout, env: { ...childEnv, ...extraEnv }, windowsHide: true });
  if (r.error || r.status !== 0) throw Error(`READINESS_CMD_FAILED ${path.basename(cmd)}`);
  return r;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port; s.close(() => resolve(p));
    });
  });
}
const norm = (p) => path.resolve(p).replaceAll("\\", "/").toLowerCase();
(async () => {
  let port = await freePort();
  if ([8080, 15432, 16379].includes(port) || port < 20000) throw Error("READINESS_PORT_UNSAFE");
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-pg-"));
  const data = path.join(state, "data"), log = path.join(state, "pg.log");
  let started = false, failed = false, launchAttempted = false, stopProven = false;
  try {
    launchAttempted = true;
    run(path.join(bin, "initdb.exe"), ["-D", data, "-U", "manager", "--auth=trust", "--encoding=UTF8"], 30000);
    run(path.join(bin, "pg_ctl.exe"), ["-D", data, "-l", log, "-o", `-p ${port} -h 127.0.0.1`, "-w", "-t", "20", "start"], 30000);
    started = true;
    // Identity before migrations: exact data_directory, role, port (pg, bounded).
    const { Client } = require(require.resolve("pg", { paths: [root] }));
    const c = new Client({ host: "127.0.0.1", port, user: "manager", database: "postgres", connectionTimeoutMillis: 3000, query_timeout: 3000 });
    await c.connect();
    const { rows } = await c.query("select current_user as u, current_setting('port')::int as p, current_setting('data_directory') as d");
    await c.end();
    if (rows[0].u !== "manager" || rows[0].p !== port || norm(rows[0].d) !== norm(data)) throw Error("READINESS_IDENTITY_MISMATCH");
    const env = { READINESS_PG_PORT: String(port) };
    const migrate = spawnSync(process.execPath, ["--import=./scripts/readiness-isolation.cjs", "-e", "import('./dist/packages/core/state.js').then(async m=>{const s=new m.State();await s.migrate();await s.migrate();await s.close();console.log('migrate x2 ok')})"], { stdio: "inherit", timeout: 60000, cwd: root, env: { ...childEnv, ...env }, windowsHide: true });
    if (migrate.error || migrate.status !== 0) throw Error("READINESS_MIGRATE_FAILED");
    const results = [];
    for (const t of tests) {
      const r = spawnSync(process.execPath, ["--import=./scripts/readiness-isolation.cjs", "--test", t], { stdio: "inherit", timeout: 180000, cwd: root, env: { ...childEnv, ...env }, windowsHide: true });
      results.push(`${t}: ${!r.error && r.status === 0 ? "PASS" : "FAIL"}`);
      if (r.error || r.status !== 0) failed = true;
    }
    console.log("READINESS_RESULTS " + results.join(" "));
    if (failed) throw Error("READINESS_TEST_FAILED");
    console.log(`READINESS OK port=${port} tests=${tests.length}`);
  } finally {
    if (launchAttempted) {
      try { run(path.join(bin, "pg_ctl.exe"), ["-D", data, "-m", "immediate", "-w", "-t", "20", "stop"], 30000); } catch {}
      const st = spawnSync(path.join(bin, "pg_ctl.exe"), ["-D", data, "status"], { stdio: "ignore", timeout: 10000, env: childEnv });
      // pg_ctl status: 3 = no server running. 0 (or any other) is ambiguous.
      stopProven = !st.error && st.status === 3 && !fs.existsSync(path.join(data, "postmaster.pid"));
      if (!stopProven) { failed = true; console.log("READINESS_STOP_UNPROVEN"); }
    }
    const safeToRemove = !keep && launchAttempted && stopProven && (() => {
      try {
        if (fs.lstatSync(state).isSymbolicLink()) return false;
        const realState = fs.realpathSync(state);
        return path.dirname(realState) === fs.realpathSync(os.tmpdir()) && path.basename(realState).startsWith("readiness-pg-") && !fs.existsSync(path.join(data, "postmaster.pid"));
      } catch { return false; }
    })();
    if (safeToRemove) fs.rmSync(state, { recursive: true, force: true });
    if (failed && !process.exitCode) process.exitCode = 1;
  }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
