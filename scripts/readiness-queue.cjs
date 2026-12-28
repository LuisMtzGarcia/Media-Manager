"use strict";
// Independent integration probe. Runs bundled Memurai in user mode with an
// ephemeral password, loopback port, profile and queue. Does not use infra.ps1.
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");
const { runDatabase } = require("./readiness-db.cjs");
const safe = (port) => Number.isInteger(port) && port >= 20000 && port <= 65535 && port !== 25601;

function readStartIdentity(pid, pwsh, env) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$item=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$env:CHECK_PROCESS) -ErrorAction SilentlyContinue",
    "if($null -eq $item -or -not ($item.CreationDate -is [DateTime])){''} else {$item.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)}",
  ].join(";");
  const r = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...env, CHECK_PROCESS: String(pid) },
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 12000,
  });
  return !r.error && r.status === 0 ? r.stdout.trim() : "";
}

function verifyProcessIdentity(pwsh, env, { pid, startIdentity, exe, port }) {
  if (!pid || !startIdentity) return false;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$item=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$env:CHECK_PROCESS) -ErrorAction SilentlyContinue",
    "if($null -eq $item -or -not ($item.CreationDate -is [DateTime])){exit 2}",
    "$created=$item.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)",
    "if($created -cne $env:CHECK_START){exit 5}",
    "$p=Get-Process -Id ([int]$env:CHECK_PROCESS)",
    "if($p.Path -ne $env:CHECK_BINARY){exit 2}",
    "$listeners=@(Get-NetTCPConnection -OwningProcess $p.Id -State Listen -ErrorAction SilentlyContinue)",
    "if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or $listeners[0].LocalPort -ne [int]$env:CHECK_PORT){exit 3}",
    "if (@(Get-NetTCPConnection -LocalPort ([int]$env:CHECK_PORT) -State Listen).Count -ne 1){exit 4}",
  ].join(";");
  const r = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: {
      ...env,
      CHECK_BINARY: exe,
      CHECK_PROCESS: String(pid),
      CHECK_PORT: String(port),
      CHECK_START: startIdentity,
    },
    windowsHide: true,
    stdio: "ignore",
    timeout: 12000,
  });
  return !r.error && r.status === 0;
}

function isolate() {
  const pg = Number(process.env.READINESS_PG_PORT),
    queue = Number(process.env.READINESS_QUEUE_PORT);
  if (
    !safe(pg) ||
    !safe(queue) ||
    pg === queue ||
    !/^[a-f0-9]{64}$/.test(process.env.REDIS_PASSWORD || "")
  )
    throw Error("READINESS_PORT_UNSAFE");
  const original = net.Socket.prototype.connect;
  const seen = new Set();
  net.Socket.prototype.connect = function (...args) {
    // pg calls socket.connect(port, host). ioredis uses the options form.
    const numeric = typeof args[0] === "number";
    const opts = numeric
      ? { port: args[0], host: args[1] }
      : Array.isArray(args[0])
        ? args[0][0]
        : args[0];
    if (!opts || typeof opts !== "object" || opts.host !== "127.0.0.1" || opts.path)
      throw Error("READINESS_NETWORK_BLOCKED");
    const port = Number(opts.port);
    // The public State and BullMQ constructors still receive application defaults.
    // Redirect at the last step before socket creation and reject other addresses.
    if (port === 15432) opts.port = pg;
    else if (port === 16379) opts.port = queue;
    if (Number(opts.port) !== pg && Number(opts.port) !== queue)
      throw Error("READINESS_NETWORK_BLOCKED");
    if (numeric) args[0] = opts.port;
    seen.add(Number(opts.port));
    return original.apply(this, args);
  };
  globalThis.fetch = async () => {
    throw Error("READINESS_NETWORK_BLOCKED");
  };
  return { seen, pg, queue };
}

async function main(tools) {
  if (
    !tools ||
    !path.isAbsolute(tools) ||
    fs.existsSync(".env") ||
    fs.existsSync(".runtime/volume.json")
  )
    throw Error("READINESS_ARGUMENTS");
  const exe = fs.realpathSync(path.join(tools, "redis", "Memurai", "memurai.exe"));
  const pwsh = fs.realpathSync(path.join(tools, "pwsh", "pwsh.exe"));
  const cli = fs.realpathSync(path.join(path.dirname(exe), "memurai-cli.exe"));
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  if (!safe(port)) throw Error("READINESS_PORT_UNSAFE");
  const password = randomBytes(32).toString("hex");
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "readiness-queue-"));
  const config = path.join(root, "local.conf");
  const env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    COMSPEC: process.env.COMSPEC,
    PATH: path.join(process.env.SystemRoot, "System32"),
    TEMP: root,
    TMP: root,
  };
  let server;
  let startIdentity = "";
  const verifyProcess = () => {
    if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return false;
    return verifyProcessIdentity(pwsh, env, {
      pid: server.pid,
      startIdentity,
      exe,
      port,
    });
  };
  const redis = (...args) =>
    spawnSync(cli, ["-h", "127.0.0.1", "-p", String(port), "--raw", ...args], {
      env: { ...env, REDISCLI_AUTH: password },
      encoding: "utf8",
      timeout: 6000,
      windowsHide: true,
      cwd: root,
    });
  try {
    fs.writeFileSync(
      config,
      [
        "bind 127.0.0.1",
        "port " + port,
        "protected-mode yes",
        "appendonly yes",
        "maxmemory-policy noeviction",
        "requirepass " + password,
        "logfile memurai.log",
        "",
      ].join("\r\n"),
      { flag: "wx" },
    );
    server = spawn(exe, ["local.conf"], { windowsHide: true, stdio: "ignore", env, cwd: root });
    let failed = false;
    server.once("error", () => {
      failed = true;
    });
    for (let i = 0; i < 10 && !startIdentity; i++) {
      if (failed || server.exitCode !== null) break;
      startIdentity = readStartIdentity(server.pid, pwsh, env);
      if (!startIdentity) await wait(200);
    }
    if (!startIdentity) throw Error("READINESS_QUEUE_START");
    let ready = false;
    for (let i = 0; i < 5; i++) {
      await wait(500);
      if (failed || server.exitCode !== null) break;
      if (!verifyProcess()) continue;
      const pong = redis("ping");
      if (pong.status === 0 && pong.stdout.trim() === "PONG") {
        ready = true;
        break;
      }
    }
    if (!ready) throw Error("READINESS_QUEUE_START");
    const size = redis("dbsize");
    if (size.status !== 0 || size.stdout.trim() !== "0") throw Error("READINESS_QUEUE_NONEMPTY");
    console.log("QUEUE_READY ephemeral=true loopback=true empty=true");
    await runDatabase({ tools, tests: ["tests/readiness-restart.test.cjs"], queue: { port, password } });
    if (!verifyProcess()) throw Error("READINESS_QUEUE_CHANGED");
  } finally {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      if (verifyProcess()) redis("shutdown", "nosave");
      for (let i = 0; i < 25 && server.exitCode === null && server.signalCode === null; i++)
        await wait(200);
      // Use only this child's process handle on an unsuccessful graceful stop.
      if (server.exitCode === null && server.signalCode === null) {
        server.kill();
        for (let i = 0; i < 25 && server.exitCode === null && server.signalCode === null; i++)
          await wait(200);
      }
      if (server.exitCode === null && server.signalCode === null)
        throw Error("READINESS_QUEUE_STOP_UNPROVEN");
    }
    const real = fs.realpathSync(root);
    if (
      real !== root ||
      path.dirname(real) !== temp ||
      !/^readiness-queue-[a-zA-Z0-9]{6}$/.test(path.basename(real)) ||
      fs.lstatSync(root).isSymbolicLink() ||
      fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .some((entry) => entry.isSymbolicLink())
    ) {
      throw Error("READINESS_QUEUE_CLEANUP_UNPROVEN");
    }
    fs.rmSync(real, { recursive: true, force: true });
    console.log("QUEUE_CLEANUP stopped=true removed=true");
  }
}
if (require.main === module)
  main(process.argv[2]).catch((e) => {
    console.error(
      /^READINESS_[A-Z_]+$/.test(e.message) ? e.message : e.code || "READINESS_QUEUE_FAILED",
    );
    process.exitCode = 1;
  });
module.exports = { isolate, readStartIdentity, verifyProcessIdentity };
