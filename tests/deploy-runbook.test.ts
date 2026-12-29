import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const deployPath = resolve(projectRoot, "docs/DEPLOY.md");

function extractCommands(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const commands: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) commands.push(trimmed);
      continue;
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const span = match[1].trim();
      if (/\.(?:ps1|mjs|cjs)\b/i.test(span) && /(?:scripts[\\/]|\.\\|mm\.ps1|\$Supervisor|\$Recovery)/i.test(span)) {
        commands.push(span);
      }
    }
  }
  return commands;
}

function getParamNames(scriptPath: string): Set<string> | null {
  const text = readFileSync(scriptPath, "utf8");
  const match = /(?:^|\r?\n)\s*(?:\[CmdletBinding\(\)\]\s*)?param\s*\(/m.exec(text);
  if (!match) return null;
  const firstFunction = /(?:^|\r?\n)\s*function\s+/m.exec(text);
  if (firstFunction && firstFunction.index < match.index) return null;
  const open = text.indexOf("(", match.index + match[0].length - 1);
  let depth = 0;
  let end = -1;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")") {
      depth--;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) return null;
  const block = text.slice(open + 1, end);
  const names = new Set<string>();
  for (const param of block.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = param[1];
    if (["true", "false", "null"].includes(name.toLowerCase())) continue;
    names.add(name);
  }
  return names;
}

const ignoredTokens = new Set([
  "NoLogo", "NoProfile", "NonInteractive", "ExecutionPolicy", "File", "Command",
  "and", "or", "not", "eq", "ne", "like", "match", "gt", "lt", "ge", "le",
  "contains", "in", "replace", "join", "f", "ErrorAction", "ErrorVariable",
  "OutVariable", "WarningAction", "Verbose", "Debug", "WhatIf", "Confirm",
]);

interface ScriptRef {
  path: string;
  index: number;
  end: number;
}

function findScriptRefs(line: string): ScriptRef[] {
  const refs: ScriptRef[] = [];
  for (const match of line.matchAll(/(?:\.\\)?scripts[\\/]([A-Za-z0-9_.-]+\.(?:ps1|mjs|cjs))/gi)) {
    refs.push({ path: `scripts/${match[1]}`, index: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  for (const match of line.matchAll(/(?:^|\s)(?:\.\\)?mm\.ps1\b/gi)) {
    const index = (match.index ?? 0) + match[0].indexOf("mm.ps1");
    refs.push({ path: "mm.ps1", index, end: index + "mm.ps1".length });
  }
  for (const match of line.matchAll(/\$(Supervisor|Recovery)\b(?!\s*=)/g)) {
    const name = match[1];
    const path = name === "Supervisor" ? "scripts/service-supervisor.ps1" : "scripts/service-recovery.ps1";
    refs.push({ path, index: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  return refs;
}

test("every script command in docs/DEPLOY.md resolves to an existing script and real parameters", () => {
  const markdown = readFileSync(deployPath, "utf8");
  const commands = extractCommands(markdown);
  assert.ok(commands.length > 20, `expected many runbook commands, found ${commands.length}`);
  const checked: string[] = [];
  for (const command of commands) {
    const refs = findScriptRefs(command);
    for (const ref of refs) {
      const scriptPath = resolve(projectRoot, ref.path);
      assert.ok(existsSync(scriptPath), `DEPLOY.md references missing script ${ref.path}: ${command}`);
      if (ref.path === "mm.ps1") continue;
      const params = getParamNames(scriptPath);
      const tail = command.slice(ref.end).split(/[|;]|&&|\|\|/)[0];
      for (const token of tail.matchAll(/(?:^|\s)(-[A-Za-z][A-Za-z0-9]*)\b/g)) {
        const name = token[1].slice(1);
        if (ignoredTokens.has(name)) continue;
        assert.ok(params, `DEPLOY.md passes -${name} to ${ref.path}, which has no top-level param block: ${command}`);
        assert.ok(params.has(name), `DEPLOY.md passes unknown parameter -${name} to ${ref.path}: ${command}`);
        checked.push(`${ref.path} -${name}`);
      }
    }
    if (command.includes("Resolve-RecoveryPinnedSnapshotRoot")) {
      const recovery = readFileSync(resolve(projectRoot, "scripts/service-recovery.ps1"), "utf8");
      assert.match(recovery, /function\s+Resolve-RecoveryPinnedSnapshotRoot\b/);
      checked.push("Resolve-RecoveryPinnedSnapshotRoot");
    }
  }
  assert.ok(checked.includes("scripts/service-supervisor.ps1 -StopManaged"), "runbook StopManaged command was not verified");
  assert.ok(checked.includes("scripts/service-supervisor.ps1 -Pause"));
  assert.ok(checked.includes("scripts/service-supervisor.ps1 -Run"));
  assert.ok(checked.includes("scripts/backup.ps1 -Action"));
  assert.ok(checked.includes("scripts/infra.ps1 -Stop"));
});

function findPowerShell(): string {
  const candidates = [
    process.env.SERVICE_SUPERVISION_SHELL,
    process.env.SERVICE_RECOVERY_SHELL,
    "pwsh",
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { encoding: "utf8" });
    if (!result.error && result.status === 0) return candidate;
  }
  throw new Error("PowerShell is required for deploy runbook tests");
}

test("rollback runbook neutralizes new pause markers and processing searches before old code starts", () => {
  const markdown = readFileSync(deployPath, "utf8");
  assert.match(markdown, /OWNER_PAUSED/);
  assert.match(markdown, /APP_STOPPED/);
  assert.match(markdown, /UPDATE searches SET phase='searching'/);
  assert.match(markdown, /WHERE phase='processing' AND enabled/);
});

test("rollback runbook stops web chat with the new supervisor before pinning the old deployment and checks port 3220", () => {
  const markdown = readFileSync(deployPath, "utf8");
  const rollback = markdown.slice(markdown.indexOf("### 7.1 Code rollback"));
  assert.match(rollback, /old `2f1b209` scripts[\s\S]{0,120}cannot stop a web-chat/i);
  assert.match(rollback, /NEW snapshot's `\$Supervisor -StopManaged`/);
  const stopManaged = rollback.indexOf("-StopManaged -DeploymentRoot $NewDeploy");
  const pinOld = rollback.indexOf("-PinDeployment -DeploymentRoot $OldDeploy");
  const portCheck = rollback.indexOf("$oursOn3220");
  assert.ok(stopManaged >= 0, "rollback must stop the new deployment with -StopManaged");
  assert.ok(portCheck > stopManaged, "rollback must check port 3220 after -StopManaged");
  assert.ok(pinOld > portCheck, "rollback must check port 3220 before pinning the old deployment");
  assert.match(rollback, /web-chat\\s\+start/);
});

test("runbook start section states web chat unconfigured and failed Run output and exit codes", () => {
  const markdown = readFileSync(deployPath, "utf8");
  const startSection = markdown.slice(
    markdown.indexOf("### 5.5 Resume and start"),
    markdown.indexOf("### 5.6 Optional"),
  );
  assert.match(startSection, /not configured/);
  assert.match(startSection, /returns exit code `0`/);
  assert.match(startSection, /Degraded/);
  assert.match(startSection, /exits 1/);
  assert.match(startSection, /API and\s+worker still start and run/i);
  assert.match(startSection, /web-chat=Failed/);
});

test("runbook scripts reject unknown arguments and conflicting actions with nonzero exits", () => {
  const shell = findPowerShell();
  const scripts = [
    "service-supervisor.ps1", "start.ps1", "backup.ps1", "infra.ps1", "volume.ps1",
    "unattended-startup.ps1", "readiness.ps1", "readiness-offline.ps1", "komga-relay.ps1",
  ];
  for (const name of scripts) {
    const result = spawnSync(shell, ["-NoLogo", "-NoProfile", "-File", resolve(projectRoot, "scripts", name), "-DefinitelyUnknownParameter"], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.notEqual(result.status, 0, `${name} silently accepted an unknown parameter`);
  }
  const conflict = spawnSync(shell, ["-NoLogo", "-NoProfile", "-File", resolve(projectRoot, "scripts/service-supervisor.ps1"), "-Pause", "-Resume", "-DeploymentRoot", resolve(projectRoot)], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.notEqual(conflict.status, 0);
  assert.match(`${conflict.stdout}\n${conflict.stderr}`, /Choose only one/);
  const stopMissing = spawnSync(shell, ["-NoLogo", "-NoProfile", "-File", resolve(projectRoot, "scripts/service-supervisor.ps1"), "-StopManaged", "-DeploymentRoot", join(projectRoot, "__missing_deployment_root__")], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.notEqual(stopMissing.status, 0);
  assert.match(`${stopMissing.stdout}\n${stopMissing.stderr}`, /Deployment root unavailable/);
});
