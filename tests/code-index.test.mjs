import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(testDir, "..");
const scriptPath = resolve(projectRoot, "scripts/code-index.mjs");

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function write(root, relativePath, content) {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function runCli(root, args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args, "--root", root], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `code-index ${args.join(" ")} failed: ${result.stderr}`);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `expected one compact JSON line, got ${lines.length}`);
  return { data: JSON.parse(lines[0]), bytes: Buffer.byteLength(result.stdout) };
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "mm code index "));
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "Code Index Test"]);
  git(root, ["config", "user.email", "code-index@example.test"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  write(root, ".gitignore", ".cache/\nignored/\n");
  write(
    root,
    "src/a.ts",
    `// RAW_SOURCE_SENTINEL_DO_NOT_STORE
export function shared(value: number) {
  const marker = "RAW_SOURCE_SENTINEL_DO_NOT_STORE";
  return value + 1 + marker.length * 0;
}
export type Alias = { value: number };
`,
  );
  write(
    root,
    "src/b.ts",
    `export function shared(value: number) {
  return value * 2;
}
export class Box {
  run() {
    return shared(3);
  }
}
`,
  );
  write(
    root,
    "src/use.ts",
    `import { shared as leftShared, type Alias as LeftAlias } from "./a";
import { shared as rightShared, Box } from "./b";
export type UsesAlias = LeftAlias;
export function useBoth() {
  return leftShared(1) + rightShared(2) + new Box().run();
}
`,
  );
  write(root, "src/root.ts", "export function rootSymbol() {\n  return 1;\n}\n");
  write(
    root,
    "src/mid.ts",
    `import { rootSymbol } from "./root";
export function mid() {
  return rootSymbol();
}
`,
  );
  write(
    root,
    "src/leaf.ts",
    `import { mid } from "./mid";
export function leaf() {
  return mid();
}
`,
  );
  write(
    root,
    "src/many.ts",
    `import { rootSymbol } from "./root";
export function many() {
  return [${Array.from({ length: 70 }, () => "rootSymbol()").join(", ")}];
}
`,
  );
  write(
    root,
    "tests/root.test.ts",
    `import { rootSymbol } from "../src/root";
export function rootTest() {
  return rootSymbol();
}
`,
  );
  write(
    root,
    "tests/leaf.test.ts",
    `import { leaf } from "../src/leaf";
export function leafTest() {
  return leaf();
}
`,
  );
  write(root, "src/untracked.ts", "export function untrackedOnly() { return 1; }\n");
  write(root, "ignored/ignored.ts", "export function ignoredOnly() { return 1; }\n");
  write(root, "src/plain.js", "export function jsOnly() { return 1; }\n");
  git(root, ["add", ".gitignore", "src/a.ts", "src/b.ts", "src/use.ts", "src/root.ts", "src/mid.ts", "src/leaf.ts", "src/many.ts", "tests/root.test.ts", "tests/leaf.test.ts"]);
  git(root, ["commit", "-q", "-m", "fixture"]);
  return root;
}

test("local index resolves same-name symbols and import/type aliases with exact callers", () => {
  const root = createFixture();
  try {
    const built = runCli(root, ["build"]);
    assert.equal(built.data.rebuilt, true);
    assert.equal(built.data.files, 9);
    assert.equal(existsSync(join(root, ".cache", "code-index.sqlite")), true);
    const porcelain = git(root, ["status", "--porcelain"]);
    assert.equal(porcelain.includes(".cache"), false);
    assert.equal(porcelain.includes("?? src/plain.js"), true);
    assert.equal(porcelain.includes("?? src/untracked.ts"), true);

    const dbBytes = readFileSync(join(root, ".cache", "code-index.sqlite"));
    assert.equal(dbBytes.includes(Buffer.from("RAW_SOURCE_SENTINEL_DO_NOT_STORE")), false);

    const sharedDefs = runCli(root, ["def", "shared"]).data;
    assert.equal(sharedDefs.count, 2);
    assert.equal(sharedDefs.truncated, false);
    assert.deepEqual(
      sharedDefs.items.map((item) => `${item.file}:${item.kind}`).sort(),
      ["src/a.ts:function", "src/b.ts:function"],
    );

    const sharedCallers = runCli(root, ["callers", "shared", "--limit", "50"]).data;
    assert.equal(sharedCallers.count >= 3, true);
    assert.ok(sharedCallers.items.some((item) => item.file === "src/b.ts" && item.kind === "call"));
    assert.ok(sharedCallers.items.some((item) => item.file === "src/use.ts" && item.via === "leftShared"));
    assert.ok(sharedCallers.items.some((item) => item.file === "src/use.ts" && item.via === "rightShared"));
    assert.deepEqual(
      [...new Set(sharedCallers.items.map((item) => item.target.file))].sort(),
      ["src/a.ts", "src/b.ts"],
    );

    const aliasCallers = runCli(root, ["callers", "leftShared", "--limit", "20"]).data;
    assert.ok(aliasCallers.items.some((item) => item.file === "src/use.ts" && item.via === "leftShared"));

    const aliasDefs = runCli(root, ["def", "LeftAlias", "--include-aliases"]).data;
    assert.equal(aliasDefs.count, 1);
    assert.equal(aliasDefs.items[0].kind, "alias");
    assert.equal(aliasDefs.items[0].aliasTarget.name, "Alias");
    const typeDefs = runCli(root, ["def", "Alias"]).data;
    assert.equal(typeDefs.items[0].kind, "type");
    const typeCallers = runCli(root, ["callers", "Alias"]).data;
    assert.ok(typeCallers.items.some((item) => item.file === "src/use.ts" && item.via === "LeftAlias"));

    for (const excluded of ["untrackedOnly", "ignoredOnly", "jsOnly"]) {
      assert.equal(runCli(root, ["def", excluded]).data.count, 0);
    }
    assert.equal(existsSync(join(root, ".cache", "code-index.sqlite.tmp")), false);
    assert.deepEqual(
      readdirSync(join(root, ".cache")).filter((name) => name.includes(".tmp-")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("reverse dependencies, impact candidates and bounded stale refresh track dirty files and branch changes", () => {
  const root = createFixture();
  try {
    runCli(root, ["build"]);
    const direct = runCli(root, ["rdeps", "src/root.ts", "--limit", "50"]).data;
    assert.equal(direct.found, true);
    assert.deepEqual(direct.dependents, ["src/many.ts", "src/mid.ts", "tests/root.test.ts"]);
    const transitive = runCli(root, ["rdeps", "src/root.ts", "--transitive", "--limit", "50"]).data;
    assert.deepEqual(transitive.dependents, [
      "src/leaf.ts",
      "src/many.ts",
      "src/mid.ts",
      "tests/leaf.test.ts",
      "tests/root.test.ts",
    ]);

    const impact = runCli(root, ["impact", "src/root.ts", "--limit", "50"]).data;
    assert.equal(impact.coverageClaim, false);
    assert.match(impact.note, /not coverage/i);
    assert.deepEqual(impact.changed, ["src/root.ts"]);
    assert.deepEqual(impact.sourceCandidates, ["src/leaf.ts", "src/many.ts", "src/mid.ts"]);
    assert.deepEqual(impact.testCandidates, ["tests/leaf.test.ts", "tests/root.test.ts"]);

    const bounded = runCli(root, ["callers", "rootSymbol", "--limit", "3"]);
    assert.equal(bounded.data.count, 3);
    assert.equal(bounded.data.truncated, true);
    assert.ok(bounded.data.total >= 70);
    assert.ok(bounded.bytes < 4096);
    const defaultBounded = runCli(root, ["callers", "rootSymbol"]);
    assert.ok(defaultBounded.data.count <= 20);
    assert.equal(defaultBounded.data.truncated, true);
    assert.ok(defaultBounded.bytes < 8192);

    const reused = runCli(root, ["build"]).data;
    assert.equal(reused.reused, true);
    assert.equal(reused.rebuilt, false);
    const forced = runCli(root, ["build", "--force"]).data;
    assert.equal(forced.rebuilt, true);

    writeFileSync(
      join(root, "src/root.ts"),
      "export function rootSymbol() {\n  return 1;\n}\nexport function freshSymbol() {\n  return 2;\n}\n",
    );
    const stale = runCli(root, ["status"]).data;
    assert.equal(stale.fresh, false);
    assert.ok(stale.reasons.includes("dirty"));
    assert.deepEqual(stale.changedFiles, ["src/root.ts"]);
    const refreshed = runCli(root, ["def", "freshSymbol"]).data;
    assert.equal(refreshed.refreshed, true);
    assert.equal(refreshed.count, 1);
    assert.equal(refreshed.items[0].file, "src/root.ts");
    assert.equal(runCli(root, ["status"]).data.fresh, true);

    git(root, ["checkout", "-q", "-b", "feature"]);
    const branchStale = runCli(root, ["status"]).data;
    assert.equal(branchStale.fresh, false);
    assert.ok(branchStale.reasons.includes("git"));
    const branchRefreshed = runCli(root, ["rdeps", "src/root.ts", "--limit", "50"]).data;
    assert.equal(branchRefreshed.refreshed, true);
    assert.equal(runCli(root, ["status"]).data.fresh, true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("real project smoke stays bounded and reports compact output sizes", () => {
  const config = runCli(projectRoot, ["build", "--force"]).data;
  assert.ok(config.files > 100);
  assert.ok(config.symbols > 1000);
  assert.ok(config.refs > 1000);
  assert.equal(existsSync(join(projectRoot, ".cache", "code-index.sqlite")), true);
  const status = runCli(projectRoot, ["status"]).data;
  assert.equal(status.files, config.files);
  assert.ok(status.dbBytes > 0);
  const definition = runCli(projectRoot, ["def", "Pipeline", "--limit", "5"]);
  assert.equal(definition.data.count, 1);
  assert.ok(definition.bytes < 2048);
  const callers = runCli(projectRoot, ["callers", "Pipeline", "--limit", "3"]);
  assert.equal(callers.data.count, 3);
  assert.equal(callers.data.truncated, true);
  assert.ok(callers.bytes < 4096);
  const impact = runCli(projectRoot, ["impact", "packages/core/storage.ts", "--limit", "5"]);
  assert.equal(impact.data.coverageClaim, false);
  assert.ok(impact.data.sourceCount > 5);
  assert.ok(impact.data.testCount > 5);
  assert.ok(impact.bytes < 4096);
  const reused = runCli(projectRoot, ["build"]).data;
  assert.equal(reused.reused, true);
  assert.ok(statSync(join(projectRoot, ".cache", "code-index.sqlite")).size > 0);
});
