import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  cleanupProcessesByMarker,
  findProcessesByMarker,
  getProcessStartIdentity,
  killRecordedProcesses,
  registerExitCleanup,
  type RecordedProcess,
} from "./process-cleanup";

const projectRoot =
  typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const detachedPath = resolve(projectRoot, "scripts/detached-launch.ps1");
const recoveryPath = resolve(projectRoot, "scripts/service-recovery.ps1");
const isWindows = process.platform === "win32";

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function findPowerShell(): string {
  const candidates = [
    process.env.SERVICE_SUPERVISION_SHELL,
    process.env.SERVICE_RECOVERY_SHELL,
    process.env.MM_SUPERVISION_PWSH,
    "powershell.exe",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
      encoding: "utf8",
    });
    if (!result.error && result.status === 0) return candidate;
  }
  throw new Error("PowerShell is required for detached launch tests");
}

function findPwsh7(): string {
  const tools = process.env.MM_SUPERVISION_TOOLS?.trim();
  const candidates = [
    process.env.SERVICE_SUPERVISION_SHELL,
    process.env.SERVICE_RECOVERY_SHELL,
    process.env.MM_SUPERVISION_PWSH,
    tools ? join(tools, "pwsh", "pwsh.exe") : undefined,
    join(projectRoot, ".tools", "pwsh", "pwsh.exe"),
    "pwsh.exe",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const result = spawnSync(
      candidate,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "if($PSVersionTable.PSVersion.Major -ge 7){exit 0}else{exit 1}",
      ],
      { encoding: "utf8" },
    );
    if (!result.error && result.status === 0) return candidate;
  }
  throw new Error("PowerShell 7 (pwsh.exe) is required for detached launch tests");
}

function waitFor(check: () => boolean, timeoutMs = 10000): Promise<void> {
  const started = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      if (check()) return resolveWait();
      if (Date.now() - started > timeoutMs) {
        return rejectWait(new Error(`Timed out after ${timeoutMs}ms`));
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

test(
  "disposable child launched through the durable WMI/CIM broker survives launcher tree teardown with explicit environment, cwd, logs and no command-line secret",
  { skip: !isWindows },
  async () => {
    const shell = findPowerShell();
    const base = mkdtempSync(join(tmpdir(), "mm detached launch "));
    const work = join(base, "work dir");
    const childScript = join(base, "child.cjs");
    const childOutput = join(work, "child.json");
    const logPath = join(work, "child.log");
    const errorPath = join(work, "child-error.log");
    const launcherPath = join(base, "launcher.ps1");
    const launcherReady = join(work, "launcher.pid");
    const secret = "do-not-log-this-secret";
    let launcherPid: number | null = null;
    let childPid: number | null = null;
    const recorded = new Map<number, RecordedProcess>();
    const recordProcesses = () => {
      for (const item of findProcessesByMarker(childScript)) recorded.set(item.pid, item);
    };
    let failure: unknown = null;
    const unregisterExitCleanup = registerExitCleanup(() => {
      cleanupProcessesByMarker(childScript, [...recorded.values()]);
    });
    try {
      spawnSync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `New-Item -ItemType Directory -Force -Path ${psQuote(work)} | Out-Null`,
      ]);
      writeFileSync(
        childScript,
        `const fs=require("node:fs");console.log("child-started");fs.writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,cwd:process.cwd(),marker:process.env.MM_DETACH_MARK||"",secretLoaded:process.env.MM_DETACH_SECRET===${JSON.stringify(secret)}}));const deadline=Date.now()+90000;setInterval(()=>{if(Date.now()>=deadline)process.exit(0);},500);\n`,
      );
      writeFileSync(
        launcherPath,
        `param([string]$Detached,[string]$Node,[string]$Child,[string]$Out,[string]$Log,[string]$Err,[string]$Ready)
$ErrorActionPreference='Stop'
. ${psQuote(detachedPath)}
$p=Start-RecoveryDetachedProcess -FilePath $Node -Arguments ('"'+$Child+'" "'+$Out+'"') -WorkingDirectory (Split-Path -Parent $Out) -Environment @{MM_DETACH_MARK='explicit-marker';MM_DETACH_SECRET=${psQuote(secret)}} -StandardOutputPath $Log -StandardErrorPath $Err
[IO.File]::WriteAllText($Ready,[string]$p.Id)
Start-Sleep -Seconds 60
`,
      );
      const launcherLog = join(base, "launcher.log");
      const launcherFd = openSync(launcherLog, "w");
      const launcher = spawn(
        shell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          launcherPath,
          "-Detached",
          detachedPath,
          "-Node",
          process.execPath,
          "-Child",
          childScript,
          "-Out",
          childOutput,
          "-Log",
          logPath,
          "-Err",
          errorPath,
          "-Ready",
          launcherReady,
        ],
        { windowsHide: true, stdio: ["ignore", launcherFd, launcherFd] },
      );
      closeSync(launcherFd);
      launcherPid = launcher.pid ?? null;
      try {
        await waitFor(() => existsSync(childOutput) && existsSync(launcherReady));
      } catch (error) {
        throw new Error(
          `${String(error)} launcherLog=${existsSync(launcherLog) ? readFileSync(launcherLog, "utf8") : ""}`,
        );
      }
      recordProcesses();
      const record = JSON.parse(readFileSync(childOutput, "utf8")) as {
        pid: number;
        cwd: string;
        marker: string;
        secretLoaded: boolean;
      };
      childPid = record.pid;
      assert.equal(record.marker, "explicit-marker");
      assert.equal(record.secretLoaded, true);
      assert.equal(record.cwd.toLowerCase(), realpathSync.native(work).toLowerCase());
      assert.ok(process.kill(childPid, 0));
      await waitFor(() => existsSync(logPath) && readFileSync(logPath, "utf8").includes("child-started"));
      const commandLineResult = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${childPid}").CommandLine`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(commandLineResult.status, 0, commandLineResult.stderr);
      assert.equal(commandLineResult.stdout.includes(secret), false);
      assert.equal(readFileSync(logPath, "utf8").includes(secret), false);
      assert.equal(existsSync(errorPath), true);

      if (launcherPid) {
        const launcherStart = getProcessStartIdentity(launcherPid);
        if (launcherStart)
          killRecordedProcesses([{ pid: launcherPid, startIdentity: launcherStart }]);
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
      assert.ok(process.kill(childPid, 0), "detached child should survive launcher tree teardown");
    } catch (error) {
      failure = error;
    }
    let survivors: RecordedProcess[] = [];
    try {
      recordProcesses();
      survivors = cleanupProcessesByMarker(childScript, [...recorded.values()]);
    } finally {
      if (launcherPid) {
        try {
          const launcherStart = getProcessStartIdentity(launcherPid);
          if (launcherStart)
            killRecordedProcesses([{ pid: launcherPid, startIdentity: launcherStart }]);
        } catch {}
      }
      unregisterExitCleanup();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {}
    }
    assert.deepEqual(survivors, [], `test processes survived cleanup: ${JSON.stringify(survivors)}`);
    if (failure) throw failure;
  },
);

test(
  "detached launch resolves its broker path when nested, standalone and inside a GetNewClosure scriptblock under both shells",
  { skip: !isWindows },
  async (t) => {
    const whoami = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
    assert.equal(existsSync(whoami), true, `whoami.exe missing: ${whoami}`);
    const shells = [
      { name: "Windows PowerShell 5.1", path: "powershell.exe" },
      { name: "bundled PowerShell 7", path: findPwsh7() },
    ];
    const modes = ["standalone", "nested", "closure"] as const;
    for (const shell of shells) {
      for (const mode of modes) {
        await t.test(`${shell.name} ${mode}`, async () => {
          const base = mkdtempSync(join(tmpdir(), `mm-detached-${mode}-`));
          const outPath = join(base, "whoami.out");
          const errPath = join(base, "whoami.err");
          const pidPath = join(base, "child.pid");
          const scriptPath = join(base, "entry.ps1");
          const innerPath = join(base, "inner.ps1");
          const launchBody = `$p=Start-RecoveryDetachedProcess -FilePath ${psQuote(whoami)} -WorkingDirectory ${psQuote(base)} -StandardOutputPath ${psQuote(outPath)} -StandardErrorPath ${psQuote(errPath)}
[IO.File]::WriteAllText(${psQuote(pidPath)},[string]$p.Id)`;
          try {
            if (mode === "standalone") {
              writeFileSync(
                scriptPath,
                `$ErrorActionPreference='Stop'
. ${psQuote(recoveryPath)}
${launchBody}
`,
              );
            } else if (mode === "nested") {
              writeFileSync(
                innerPath,
                `param([string]$PidPath)
$ErrorActionPreference='Stop'
. ${psQuote(recoveryPath)}
[IO.File]::WriteAllText($PidPath,[string](Start-RecoveryDetachedProcess -FilePath ${psQuote(whoami)} -WorkingDirectory ${psQuote(base)} -StandardOutputPath ${psQuote(outPath)} -StandardErrorPath ${psQuote(errPath)}).Id)
`,
              );
              writeFileSync(
                scriptPath,
                `$ErrorActionPreference='Stop'
. ${psQuote(recoveryPath)}
& ${psQuote(innerPath)} -PidPath ${psQuote(pidPath)}
`,
              );
            } else {
              writeFileSync(
                scriptPath,
                `$ErrorActionPreference='Stop'
. ${psQuote(recoveryPath)}
$start={ Start-RecoveryDetachedProcess -FilePath ${psQuote(whoami)} -WorkingDirectory ${psQuote(base)} -StandardOutputPath ${psQuote(outPath)} -StandardErrorPath ${psQuote(errPath)} }.GetNewClosure()
$p=& $start
[IO.File]::WriteAllText(${psQuote(pidPath)},[string]$p.Id)
`,
              );
            }
            const result = spawnSync(
              shell.path,
              [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptPath,
              ],
              { encoding: "utf8", timeout: 30000, windowsHide: true },
            );
            assert.equal(result.error, undefined, String(result.error));
            assert.equal(
              result.status,
              0,
              `${mode} failed under ${shell.name}: stdout=${result.stdout} stderr=${result.stderr}`,
            );
            await waitFor(
              () =>
                existsSync(pidPath) &&
                existsSync(outPath) &&
                readFileSync(outPath, "utf8").trim().length > 0,
              10000,
            );
            const childPid = Number(readFileSync(pidPath, "utf8").trim());
            assert.ok(Number.isInteger(childPid) && childPid > 0, `invalid pid ${childPid}`);
            const output = readFileSync(outPath, "utf8").trim();
            assert.match(output, /\\/);
          } finally {
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
            rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          }
        });
      }
    }
  },
);

test("detached launch and changed service scripts parse cleanly under both shells", () => {
  const scripts = [
    detachedPath,
    recoveryPath,
    resolve(projectRoot, "scripts/infra.ps1"),
    resolve(projectRoot, "scripts/start.ps1"),
    resolve(projectRoot, "scripts/komga.ps1"),
    resolve(projectRoot, "scripts/qbittorrent.ps1"),
    resolve(projectRoot, "scripts/prowlarr.ps1"),
    resolve(projectRoot, "scripts/flaresolverr.ps1"),
    resolve(projectRoot, "scripts/komga-relay.ps1"),
  ];
  const script = `$failed=@()
foreach($file in @(${scripts.map(psQuote).join(",")})){
  $tokens=$null
  $errors=$null
  [void][System.Management.Automation.Language.Parser]::ParseFile($file,[ref]$tokens,[ref]$errors)
  if($errors.Count -gt 0){ $failed += @($errors | ForEach-Object { [IO.Path]::GetFileName($file)+': '+$_.Message }) }
}
Write-Output (ConvertTo-Json @{ failed=@($failed) } -Compress)`;
  for (const shell of ["powershell.exe", findPowerShell()]) {
    const result = spawnSync(
      shell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split(/\r?\n/);
    const parsed = JSON.parse(lines[lines.length - 1]) as { failed: string[] | string };
    assert.deepEqual(Array.isArray(parsed.failed) ? parsed.failed : [parsed.failed], []);
  }
});
