# Local TypeScript code index

`scripts/code-index.mjs` is a local, gitignored code index for this worktree. It uses the repository's existing TypeScript compiler API (`typescript` dependency) and Node 24's built-in `node:sqlite` (`DatabaseSync`). It never connects to the application PostgreSQL/Redis services, starts a daemon, calls the network, or writes outside the worktree's ignored `.cache/` directory.

## Storage and scope

- Per-worktree snapshot database: `.cache/code-index.sqlite` (`.cache/` is already ignored by `.gitignore`). A separate linked worktree has its own `.cache` snapshot.
- Only tracked TypeScript files from `git ls-files` (`*.ts`, `*.tsx`, `*.mts`, `*.cts`) are indexed. Untracked files, ignored files, generated `dist` output and non-TypeScript files are excluded. Duplicate unmerged index stages are deduplicated to one working-tree path.
- **No raw code is stored.** The SQLite database stores only snapshot metadata (schema version, worktree identity, git HEAD/branch, tracked-list hash, timestamp), relative file paths + content hashes/sizes, symbol identifiers/qualified names/kinds/positions/containers/export flags, alias targets, reference positions/kinds and module-file edges. Source text, comments, string literal values, diagnostic text and code snippets are never persisted.
- Freshness metadata covers dirty tracked file content hashes, the tracked file-list hash, git HEAD and current branch. `status` is read-only; query commands (`def`, `callers`, `rdeps`, `impact`) automatically rebuild a stale snapshot unless `--no-refresh` is passed.
- Rebuilds write a unique temporary database in `.cache/`, close it, then atomically rename it over `.cache/code-index.sqlite`; a fresh `build` reuses the existing database without rebuilding (`--force` rebuilds).

## Commands

Run from any directory with `--root <worktree>` (defaults to the current git worktree):

```powershell
node scripts/code-index.mjs build [--root <worktree>] [--force]
node scripts/code-index.mjs status [--root <worktree>]

node scripts/code-index.mjs def <exact-name-or-qualified> [--file <path>] [--limit N] [--include-aliases] [--root <worktree>]
node scripts/code-index.mjs callers <name-or-alias> [--file <target-path>] [--limit N] [--root <worktree>]
node scripts/code-index.mjs rdeps <tracked-ts-path> [--transitive] [--limit N] [--root <worktree>]
node scripts/code-index.mjs impact <tracked-ts-path>... [--limit N] [--root <worktree>]
```

- `def` returns exact symbol definitions (`name` or `qualified` exact match), with file, 1-based line/column, kind, container and export flag. Import/export aliases are stored with kind `alias` and are omitted by default; use `--include-aliases` to inspect them and their `aliasTarget`. Re-export/import aliases resolve through the TypeScript checker to the canonical project symbol.
- `callers` returns identifier references resolved by the TypeScript checker (kinds `call`, `new`, `type`, `property`, `reference`) to the exact target symbol, including calls made through local aliases (`via` shows the alias name). `total` and `truncated` report the bounded result.
- `rdeps` returns files directly importing the path, or the full reverse-import closure with `--transitive`.
- `impact` returns transitive reverse-import **source and test candidates** split into `sourceCandidates` and `testCandidates` (test paths are files under `tests/`/`test/`/`__tests__/` or matching `*.test.*`/`*.spec.*`). It explicitly sets `coverageClaim: false` and a note that these are static candidates, not coverage or runtime proof.
- Every response is one compact JSON line. Array limits default to 20 and cap at 200 (`--limit`); results include `count`, `total` and `truncated` where applicable. Unresolved/external modules are not stored, and no response includes source text.

## Verification evidence

`tests/code-index.test.mjs` uses a temporary disposable git worktree with tracked/untracked/ignored files and covers:

- same-name functions in different files and separate caller targets;
- import aliases and type aliases (`shared as leftShared`, `Alias as LeftAlias`), alias callers and alias definition metadata;
- exact `rdeps` direct/transitive chains and split `impact` source/test candidates with `coverageClaim: false`;
- stale refresh for dirty tracked content, branch change and automatic refresh on query, plus `build` reuse and `--force` atomic rebuild;
- untracked, ignored and JavaScript-only excludes; absence of a unique raw-source sentinel in the SQLite bytes; bounded large-caller response size.

Real project smoke on the current checkout (2026-12-22, 180 unique tracked TS files): `build --force` produced 19,537 symbols, 59,223 refs and 675 module edges in 9.4 s; the SQLite snapshot is 7,589,888 bytes and `status` returned fresh. Compact output-size evidence (UTF-8 bytes):

| Query | Limit | Bytes | Result |
| --- | --- | ---: | --- |
| `status` | n/a | 395 | fresh snapshot metadata |
| `def Pipeline --limit 5` | 5 | 300 | 1 exact definition |
| `callers Pipeline --limit 3` | 3 | 734 | 3 shown, total 14, truncated |
| `callers Pipeline --limit 100` | 100 | 2,877 | 14 shown |
| `impact packages/core/storage.ts --limit 5` | 5 | 655 | 58 source / 65 test candidates, lists capped at 5 |
| `impact packages/core/storage.ts --limit 100` | 100 | 3,825 | same counts, lists capped at 100 |

Run the tests with Node 24 directly (no build output):

```powershell
node --test tests/code-index.test.mjs
```

## Limitations

- Static analysis only: dynamic/computed imports, runtime `require` resolution beyond string-literal edges, conditional/reflection dispatch and external package internals are not indexed.
- Caller resolution is identifier-based via the TypeScript checker; shorthand/property names can appear depending on symbol resolution, and generated/untracked code is intentionally excluded.
- `impact` is a reverse-import candidate set, not proof that a test executes or covers the changed code; it does not run tests or claim coverage.
- The cache is local to each worktree and ignored; it does not share a daemon or database across worktrees and may contain stale state only until the next freshness check/auto-refresh. Unmerged conflict markers are indexed as working-tree text until the conflict is resolved; the snapshot is rebuilt on subsequent query.
- Index size scales with symbol/reference counts; use `--limit` for bounded output. No application database, runtime state, media, credentials or network service is accessed.
