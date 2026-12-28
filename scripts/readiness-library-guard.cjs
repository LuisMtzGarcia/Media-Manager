"use strict";
// This is a test-only adapter. The launcher verifies the disk and owns the new process.
// Every storage operation still runs the application's normal volume and path checks.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const child = require("node:child_process");
const net = require("node:net");
const { promisify } = require("node:util");

function validate(env, kind) {
  const { AUDIT_ROOT: root, AUDIT_BOOT: marker, AUDIT_BUNDLE: bundle } = env;
  const port = Number(env.AUDIT_PORT);
  const server = Number(env.AUDIT_SERVER);
  if (
    !["komga", "jellyfin"].includes(kind) ||
    !root ||
    !bundle ||
    !path.win32.isAbsolute(bundle) ||
    !/^[0-9a-f]{32}$/.test(marker || "") ||
    !Number.isSafeInteger(server) ||
    server <= 0 ||
    !Number.isInteger(port) ||
    port < 20000 ||
    port > 65535 ||
    port === Number(env.READINESS_PG_PORT) ||
    [25601, 18096, 15432, 16379, 8080, 9696].includes(port) ||
    !/^D:\\MediaManager\\Processing\\readiness-(?:komga|jellyfin)-[0-9a-f]{32}$/.test(root) ||
    !path.win32.basename(root).startsWith("readiness-" + kind + "-")
  ) {
    throw Error("READINESS_LIBRARY_REQUIRED");
  }
  return { root, marker, bundle, port, server };
}

function guard(kind) {
  const { root, marker, bundle, port, server } = validate(process.env, kind);
  if (
    process.platform !== "win32" ||
    path.resolve(__dirname, "..") !== process.cwd() ||
    path.resolve(bundle).toLowerCase() === process.cwd().toLowerCase() ||
    fs.existsSync(".env") ||
    fs.existsSync(".runtime/volume.json")
  )
    throw Error("ISOLATED_CHECKOUT_REQUIRED");
  const markerPath = path.join(root, ".test-owned");
  const checkRoot = () => {
    for (const p of ["D:\\MediaManager", path.dirname(root), root]) {
      const st = fs.lstatSync(p);
      if (
        !st.isDirectory() ||
        st.isSymbolicLink() ||
        fs.realpathSync(p).toLowerCase() !== p.toLowerCase()
      )
        throw Error("UNSAFE_SANDBOX");
    }
    const st = fs.lstatSync(markerPath);
    if (
      !st.isFile() ||
      st.isSymbolicLink() ||
      st.size !== 32 ||
      fs.readFileSync(markerPath, "utf8") !== marker
    )
      throw Error("SANDBOX_MISMATCH");
    try {
      process.kill(server, 0);
    } catch {
      throw Error("SANDBOX_STOPPED");
    }
  };
  checkRoot();
  const tools = path.join(bundle, ".tools");
  const inside = (p) =>
    typeof p === "string" &&
    path
      .resolve(p)
      .toLowerCase()
      .startsWith(root.toLowerCase() + path.sep);
  if (
    (process.env.TEMP !== root && !inside(process.env.TEMP)) ||
    (process.env.TMP !== root && !inside(process.env.TMP))
  )
    throw Error("UNSAFE_TEMP");
  const allowed = new Set([port]);
  if (process.env.READINESS_PG_PORT) {
    require("./readiness-isolation.cjs");
    assert.equal(globalThis.__READINESS_ISOLATION_ACTIVE__, true);
    assert.equal(globalThis.__READINESS_PG_PORT__, Number(process.env.READINESS_PG_PORT));
    allowed.add(globalThis.__READINESS_PG_PORT__);
  }
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof opts === "object" ? opts.host : args[1];
    const p = Number(typeof opts === "object" ? opts.port : opts);
    if (host !== "127.0.0.1" || !allowed.has(p)) throw Error("READINESS_NETWORK_BLOCKED");
    checkRoot();
    return connect.apply(this, args);
  };
  const read = fsp.readFile;
  fsp.readFile = function (file, ...args) {
    if (file === ".runtime/volume.json")
      return read(path.join(bundle, ".runtime", "volume.json"), ...args);
    return read(file, ...args);
  };
  const binaries = new Map(
    [
      "jellyfin/ffprobe.exe",
      "jellyfin/ffmpeg.exe",
      "mkv/mkvtoolnix/mkvmerge.exe",
      "mi/MediaInfo.exe",
      "archives/Files/7-Zip/7z.exe",
    ].map((name) => [path.resolve(".tools", name), path.join(tools, name)]),
  );
  // The clean checkout does not contain deployment state or tools. Only redirect exact
  // verified executables and the read-only enrollment check. Never pass -Enroll.
  const exec = child.execFile,
    asyncExec = promisify(exec);
  const route = (file, args, opts, ...rest) => {
    checkRoot();
    if (binaries.has(file)) return [binaries.get(file), args, opts, ...rest];
    if (
      file === "pwsh.exe" &&
      JSON.stringify(args) ===
        JSON.stringify(["-NoProfile", "-NonInteractive", "-File", "scripts/volume.ps1"])
    ) {
      return [
        path.join(tools, "pwsh", "pwsh.exe"),
        [...args.slice(0, -1), path.join(bundle, "scripts", "volume.ps1")],
        opts,
        ...rest,
      ];
    }
    if (
      file === "pwsh.exe" &&
      args?.[3] === "[IO.File]::Move($env:MM_SRC,$env:MM_DEST)" &&
      inside(opts?.env?.MM_SRC) &&
      inside(opts?.env?.MM_DEST)
    )
      return [path.join(tools, "pwsh", "pwsh.exe"), args, opts, ...rest];
    throw Error("READINESS_COMMAND_BLOCKED");
  };
  child.execFile = (...args) => exec(...route(...args));
  child.execFile[promisify.custom] = (...args) => asyncExec(...route(...args));
  const { Storage, root: drive } = require("../dist/packages/core/storage.js");
  assert.equal(drive, "D:\\MediaManager");
  const dir = Storage.prototype.dir;
  Storage.prototype.dir = async function (parts, create = false) {
    checkRoot();
    const result = await dir.call(this, ["Processing", path.basename(root), ...parts], create);
    if (result !== root && !inside(result)) throw Error("PATH_ESCAPED");
    return result;
  };
  return { root, port, storage: new Storage(), checkRoot };
}
module.exports = { validate, guard };
