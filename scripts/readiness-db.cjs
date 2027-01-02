// Node orchestrator for isolated PostgreSQL acceptance. Child-only env, loopback
// only, high ephemeral port, bounded spawnSync timeouts, pg identity check
// before migrations. No .env, no psql, no unix socket, no secrets in output.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const standard = [
  "search.live",
  "telegram.persistence.isolated",
  "request.live",
  "comic-intake.isolated",
  "comic-intake-auto.isolated",
  "comic-intake-auto-2.isolated",
  "web-chat.isolated",
  "media-choice.isolated",
  "import-move.isolated",
  "readiness-video.isolated",
  "readiness-film-transfer.isolated",
  "opm-webcomic.isolated",
  "publication-42p18.isolated",
  "movie-discovery.isolated",
  "collection-commands.isolated",
  "quality-first.isolated",
  "staging.isolated",
  "book-acquisition.isolated",
  "book-monitor.isolated",
  "post-transfer.isolated",
  "pipeline-manga-anime.isolated",
  "comic-series-acquisition.isolated",
  "discovery-alerts.isolated",
  "discovery.isolated",
  "intake-collection-extras.isolated",
  "movie-request.isolated",
  "placeholders.isolated",
  "retry.isolated",
  "book-discovery.isolated",
  "book-catalog.isolated",
  "acquire.isolated",
  "controls.isolated",
  "dv-jobs.isolated",
  "scheduling.isolated",
  "seeder-gate.isolated",
];
const extended = [
  "acquisition-undo.isolated",
  "movie-preferences.isolated",
  "pixeldrain-budget.isolated",
  "reject-source.isolated",
  "post-transfer.live",
  "collection-commands.live",
  "hunt.live",
  "book-monitor.live",
  "manga-collection.live",
];
const asFiles = (group) => group.map((name) => "dist/tests/" + name + ".js");
const suites = {
  Releases: { kind: "komga", test: "releases.live" },
  Offers: { kind: "komga", test: "offers.live" },
  Comics: { kind: "komga", test: "readiness-comic-flow.isolated" },
  Compendiums: { kind: "komga", test: "readiness-compendium-flow.isolated" },
  Video: { kind: "jellyfin", test: "readiness-video-flow.isolated" },
  Manga: { kind: "komga", test: "readiness-manga-flow.isolated" },
  MangaPacks: { kind: "komga", test: "readiness-manga-flow-packs.isolated" },
  MangaComic: { kind: "komga", test: "readiness-manga-flow-comic.isolated" },
};

// Entry points validate their own exact suites. Keep enrollment, library credentials
// and queue settings out of the ordinary database and migration processes.
async function runDatabase({ tools, tests, keep = false, library = null, queue = null }) {
  const restart = "tests/readiness-restart.test.cjs";
  if (
    !tools ||
    !path.isAbsolute(tools) ||
    !tests?.length ||
    tests.some(
      (t) => t !== restart && !/^dist\/tests\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(live|isolated)\.js$/.test(t),
    ) ||
    tests.length !== new Set(tests).size
  )
    throw Error("READINESS_ARGUMENTS");
  if (queue) {
    if (
      library ||
      tests.length !== 1 ||
      tests[0] !== restart ||
      !Number.isInteger(queue.port) ||
      queue.port < 20000 ||
      queue.port > 65535 ||
      queue.port === 25601 ||
      !/^[a-f0-9]{64}$/.test(queue.password)
    )
      throw Error("READINESS_QUEUE_ARGUMENTS");
  } else if (library) {
    const suite = suites[library.AUDIT_SUITE];
    if (
      !suite ||
      suite.kind !== library.AUDIT_LIBRARY ||
      tests.length !== 1 ||
      tests[0] !== asFiles([suite.test])[0]
    )
      throw Error("READINESS_LIBRARY_SUITE");
    require("./readiness-library-guard.cjs").validate(library, suite.kind);
  } else if (tests.some((t) => !asFiles([...standard, ...extended]).includes(t)))
    throw Error("READINESS_TEST_NOT_ALLOWLISTED");
  if (
    fs.existsSync(path.join(root, ".env")) ||
    fs.existsSync(path.join(root, ".runtime", "volume.json"))
  )
    throw Error("ISOLATED_CHECKOUT_REQUIRED");
  for (const f of ["initdb.exe", "pg_ctl.exe"])
    if (!fs.existsSync(path.join(tools, "pgsql", "bin", f))) throw Error("READINESS_TOOLS_MISSING");
  const bin = path.join(tools, "pgsql", "bin");
  const childEnv = {
    PATH: [
      path.join(tools, "node-v24.24.0-win-x64"),
      path.join(tools, "node_modules", ".bin"),
      bin,
      process.env.PATH || "",
    ].join(path.delimiter),
    SYSTEMROOT: process.env.SYSTEMROOT || "",
    WINDIR: process.env.WINDIR || "",
    COMSPEC: process.env.COMSPEC || "",
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
  };
  function run(cmd, a, timeout, extraEnv = {}) {
    const r = spawnSync(cmd, a, {
      stdio: "ignore",
      timeout,
      env: { ...childEnv, ...extraEnv },
      windowsHide: true,
    });
    if (r.error || r.status !== 0) throw Error(`READINESS_CMD_FAILED ${path.basename(cmd)}`);
    return r;
  }
  function freePort() {
    return new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
  }
  const norm = (p) => path.resolve(p).replaceAll("\\", "/").toLowerCase();
  const port = await freePort();
  if (
    [8080, 15432, 16379, 25601, Number(library?.AUDIT_PORT), queue?.port].includes(port) ||
    port < 20000
  )
    throw Error("READINESS_PORT_UNSAFE");
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-pg-"));
  const data = path.join(state, "data"),
    log = path.join(state, "pg.log");
  let failed = false,
    launchAttempted = false,
    stopProven = false;
  try {
    launchAttempted = true;
    run(
      path.join(bin, "initdb.exe"),
      ["-D", data, "-U", "manager", "--auth=trust", "--encoding=UTF8"],
      30000,
    );
    run(
      path.join(bin, "pg_ctl.exe"),
      ["-D", data, "-l", log, "-o", `-p ${port} -h 127.0.0.1`, "-w", "-t", "20", "start"],
      30000,
    );
    // Identity before migrations: exact data_directory, role, port (pg, bounded).
    const { Client } = require(require.resolve("pg", { paths: [root] }));
    const c = new Client({
      host: "127.0.0.1",
      port,
      user: "manager",
      database: "postgres",
      connectionTimeoutMillis: 3000,
      query_timeout: 3000,
    });
    try {
      await c.connect();
      const { rows } = await c.query(
        "select current_user as u, current_setting('port')::int as p, current_setting('data_directory') as d",
      );
      if (rows[0].u !== "manager" || rows[0].p !== port || norm(rows[0].d) !== norm(data))
        throw Error("READINESS_IDENTITY_MISMATCH");
    } finally {
      await c.end();
    }
    const env = { READINESS_PG_PORT: String(port) };
    const migrate = spawnSync(
      process.execPath,
      [
        "--import=./scripts/readiness-isolation.cjs",
        "-e",
        "import('./dist/packages/core/state.js').then(async m=>{const s=new m.State();await s.migrate();await s.migrate();await s.close();console.log('migrate x2 ok')})",
      ],
      { stdio: "inherit", timeout: 60000, cwd: root, env: { ...childEnv, ...env }, windowsHide: true },
    );
    if (migrate.error || migrate.status !== 0) throw Error("READINESS_MIGRATE_FAILED");
    const results = [];
    for (const t of tests) {
      const testEnv = { ...childEnv, ...env };
      let preload = "./scripts/readiness-isolation.cjs";
      let timeout = 180000;
      if (t === "dist/tests/manga-collection.live.js") timeout = 600000;
      if (t === "dist/tests/collection-commands.live.js") testEnv.COLLECTION_LIVE = "1";
      if (queue) {
        testEnv.READINESS_QUEUE_PORT = String(queue.port);
        testEnv.REDIS_PASSWORD = queue.password;
      }
      if (library) {
        preload = "./scripts/readiness-storage.cjs";
        for (const key of [
          "AUDIT_ROOT",
          "AUDIT_BOOT",
          "AUDIT_SERVER",
          "AUDIT_PORT",
          "AUDIT_BUNDLE",
          "AUDIT_LIBRARY",
          "KOMGA_PASSWORD",
          "JELLY_KEY",
        ]) {
          if (library[key]) testEnv[key] = library[key];
        }
        testEnv.TEMP = testEnv.TMP = path.join(library.AUDIT_ROOT, "Processing");
        timeout = 420000;
      }
      const r = spawnSync(
        process.execPath,
        ["--import=" + preload, "--test", "--test-reporter=tap", t],
        {
          stdio: ["ignore", "pipe", "pipe"],
          timeout,
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
          cwd: root,
          env: testEnv,
          windowsHide: true,
        },
      );
      const tap = r.stdout ?? "";
      const count = (label) =>
        Number(tap.match(new RegExp("^# " + label + " (\\d+)\\s*$", "m"))?.[1] ?? NaN);
      const ok =
        !r.error &&
        r.status === 0 &&
        count("tests") > 0 &&
        count("pass") === count("tests") &&
        ["fail", "cancelled", "skipped", "todo"].every((label) => count(label) === 0);
      let output = tap + (r.stderr ?? "");
      for (const key of ["KOMGA_PASSWORD", "JELLY_KEY", "AUDIT_BOOT", "REDIS_PASSWORD"]) {
        if (testEnv[key]) output = output.replaceAll(testEnv[key], "[redacted]");
      }
      process.stdout.write(output);
      if (r.error) console.error("READINESS_CHILD_ERROR", t, r.error.code);
      results.push(t + (ok ? ": PASS" : ": FAIL"));
      if (!ok) failed = true;
    }
    console.log("READINESS_RESULTS " + results.join(" "));
    if (failed) throw Error("READINESS_TEST_FAILED");
  } finally {
    if (launchAttempted) {
      try {
        run(
          path.join(bin, "pg_ctl.exe"),
          ["-D", data, "-m", "immediate", "-w", "-t", "20", "stop"],
          30000,
        );
      } catch {}
      const st = spawnSync(path.join(bin, "pg_ctl.exe"), ["-D", data, "status"], {
        stdio: "ignore",
        timeout: 10000,
        env: childEnv,
      });
      // pg_ctl status: 3 = no server running. 0 (or any other) is ambiguous.
      stopProven = !st.error && st.status === 3 && !fs.existsSync(path.join(data, "postmaster.pid"));
      if (!stopProven) {
        failed = true;
        console.log("READINESS_STOP_UNPROVEN");
      }
    }
    const safeToRemove =
      !keep &&
      launchAttempted &&
      stopProven &&
      (() => {
        try {
          if (fs.lstatSync(state).isSymbolicLink()) return false;
          const realState = fs.realpathSync(state);
          return (
            path.dirname(realState) === fs.realpathSync(os.tmpdir()) &&
            path.basename(realState).startsWith("readiness-pg-") &&
            !fs.existsSync(path.join(data, "postmaster.pid"))
          );
        } catch {
          return false;
        }
      })();
    if (safeToRemove) fs.rmSync(state, { recursive: true, force: true });
    if (!keep && (!safeToRemove || fs.existsSync(state))) throw Error("READINESS_CLEANUP_UNPROVEN");
    if (!stopProven) throw Error("READINESS_STOP_UNPROVEN");
  }
  console.log(
    "READINESS OK port=" + port + " tests=" + tests.length + " cleanup=" + (keep ? "kept" : "removed"),
  );
}
module.exports = { runDatabase, standard: asFiles(standard), extended: asFiles(extended), suites };
