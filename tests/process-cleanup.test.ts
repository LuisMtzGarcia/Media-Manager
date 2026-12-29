import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cleanupProcessesByMarker,
  findProcessesByMarker,
  killRecordedProcesses,
} from "./process-cleanup";

const isWindows = process.platform === "win32";

function waitForFile(path: string, timeoutMs = 5000): void {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}

function waitForNoProcesses(marker: string, timeoutMs = 5000): void {
  const deadline = Date.now() + timeoutMs;
  while (findProcessesByMarker(marker).length > 0) {
    if (Date.now() > deadline) throw new Error(`Processes still alive for ${marker}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

test("process cleanup removes only recorded pid plus start identity and honors bounded lifetime", { skip: !isWindows }, () => {
  const base = mkdtempSync(join(tmpdir(), "mm-cleanup-"));
  const marker = base;
  const script = join(base, "child.cjs");
  const pidFile = join(base, "child.pid");
  writeFileSync(
    script,
    `const fs=require("node:fs");fs.writeFileSync(process.argv[2],String(process.pid));const deadline=Date.now()+60000;setInterval(()=>{if(Date.now()>=deadline)process.exit(0);},100);\n`,
  );
  try {
    const child = spawn(process.execPath, [script, pidFile], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    waitForFile(pidFile);
    const recorded = findProcessesByMarker(marker);
    assert.ok(recorded.length >= 1);
    const wrong = recorded.map((item) => ({ ...item, startIdentity: "not-the-real-start-time" }));
    assert.deepEqual(killRecordedProcesses(wrong), []);
    assert.ok(findProcessesByMarker(marker).length >= 1);
    assert.deepEqual(cleanupProcessesByMarker(marker, recorded), []);
    assert.deepEqual(findProcessesByMarker(marker), []);
  } finally {
    cleanupProcessesByMarker(marker);
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("process cleanup runs on pass, failure, timeout and interruption", { skip: !isWindows }, async () => {
  const base = mkdtempSync(join(tmpdir(), "mm-cleanup-exits-"));
  const spawnChild = (name: string, lifetimeMs = 60000): { marker: string; pidFile: string } => {
    const marker = join(base, name);
    const pidFile = join(base, `${name}.pid`);
    const childScript = join(base, `${name}.cjs`);
    writeFileSync(
      childScript,
      `const fs=require("node:fs");fs.writeFileSync(process.argv[2],String(process.pid));const deadline=Date.now()+${lifetimeMs};setInterval(()=>{if(Date.now()>=deadline)process.exit(0);},100);\n`,
    );
    const child = spawn(process.execPath, [childScript, pidFile], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    waitForFile(pidFile);
    return { marker, pidFile };
  };
  try {
    const passCase = spawnChild("pass");
    assert.deepEqual(cleanupProcessesByMarker(passCase.marker), []);

    const failureCase = spawnChild("failure");
    try {
      throw new Error("simulated failure");
    } catch {
    } finally {
      assert.deepEqual(cleanupProcessesByMarker(failureCase.marker), []);
    }

    const timeoutMarker = join(base, "timeout");
    const timeoutScript = join(base, "timeout.cjs");
    const timeoutPid = join(base, "timeout.pid");
    writeFileSync(
      timeoutScript,
      `const fs=require("node:fs");fs.writeFileSync(process.argv[2],String(process.pid));const deadline=Date.now()+60000;setInterval(()=>{if(Date.now()>=deadline)process.exit(0);},100);\n`,
    );
    const launcher = `const {spawn}=require("node:child_process");const child=spawn(process.execPath,[process.argv[1],process.argv[2]],{detached:true,stdio:"ignore",windowsHide:true});child.unref();setTimeout(()=>{},5000);`;
    const launcherProcess = spawn(process.execPath, ["-e", launcher, timeoutScript, timeoutPid], {
      stdio: "ignore",
      windowsHide: true,
    });
    let launcherExited = false;
    const launcherExit = new Promise<void>((resolve) => {
      launcherProcess.once("exit", () => {
        launcherExited = true;
        resolve();
      });
    });
    waitForFile(timeoutPid);
    assert.equal(launcherExited, false, "launcher should still be running before the timeout");
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      launcherProcess.kill();
    }, 200);
    await launcherExit;
    clearTimeout(timeoutTimer);
    assert.equal(timedOut, true, "launcher should be stopped by the timeout");
    assert.ok(findProcessesByMarker(timeoutMarker).length >= 1);
    assert.deepEqual(cleanupProcessesByMarker(timeoutMarker), []);

    const interruptMarker = join(base, "interrupt");
    const interruptScript = join(base, "interrupt.cjs");
    const interruptPid = join(base, "interrupt.pid");
    writeFileSync(
      interruptScript,
      `const fs=require("node:fs");fs.writeFileSync(process.argv[2],String(process.pid));const deadline=Date.now()+1500;setInterval(()=>{if(Date.now()>=deadline)process.exit(0);},100);\n`,
    );
    const runner = `const {spawn}=require("node:child_process");const child=spawn(process.execPath,[process.argv[1],process.argv[2]],{detached:true,stdio:"ignore",windowsHide:true});child.unref();setTimeout(()=>{},30000);`;
    const runnerChild = spawn(process.execPath, ["-e", runner, interruptScript, interruptPid], { stdio: "ignore", windowsHide: true });
    waitForFile(interruptPid);
    assert.ok(findProcessesByMarker(interruptMarker).length >= 1);
    process.kill(runnerChild.pid ?? 0);
    waitForNoProcesses(interruptMarker, 6000);
    assert.deepEqual(findProcessesByMarker(interruptMarker), []);

    const exitMarker = join(base, "exit-token");
    const exitScript = join(base, "exit.cjs");
    const exitPid = join(base, "exit.pid");
    writeFileSync(
      exitScript,
      `const fs=require("node:fs");fs.writeFileSync(process.argv[2],String(process.pid));const deadline=Date.now()+60000;setInterval(()=>{if(Date.now()>=deadline)process.exit(0);},100);\n`,
    );
    const exitRunner = `const {spawn}=require("node:child_process");const helper=require(${JSON.stringify(join(__dirname, "process-cleanup.js"))});const marker=process.env.MM_EXIT_MARKER;const child=spawn(process.execPath,[process.argv[1],process.argv[2],marker],{detached:true,stdio:"ignore",windowsHide:true});child.unref();helper.registerExitCleanup(()=>helper.cleanupProcessesByMarker(marker));setTimeout(()=>process.exit(0),300);`;
    spawnSync(process.execPath, ["-e", exitRunner, exitScript, exitPid], {
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, MM_EXIT_MARKER: exitMarker },
    });
    assert.deepEqual(findProcessesByMarker(exitMarker), []);
  } finally {
    for (const name of ["pass", "failure", "timeout", "interrupt", "exit"]) {
      cleanupProcessesByMarker(join(base, name));
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
