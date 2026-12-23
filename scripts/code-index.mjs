#!/usr/bin/env node
// Local, gitignored TypeScript code index for exact symbols, callers, reverse
// dependencies and static impact candidates. Stores metadata only (names,
// kinds, file paths, positions, hashes and edges), never source text.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";

const SCHEMA_VERSION = "mm-code-index-v1";
const TS_PATTERNS = ["*.ts", "*.tsx", "*.mts", "*.cts"];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const MAX_REASON_COUNT = 10;

function normalizeRelative(value) {
  return String(value).replaceAll("\\", "/").replace(/^\.\//, "");
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function git(root, args, allowFailure = false) {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(" ")} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function resolveRoot(rawRoot) {
  const requested = resolve(rawRoot ?? process.cwd());
  const top = git(requested, ["rev-parse", "--show-toplevel"], true);
  if (!top || !top.trim()) throw new Error("not a git worktree");
  const canonical = realpathSync.native(top.trim());
  const prefix = top.trim();
  if (prefix && relative(requested, prefix) !== "" && !existsSync(join(prefix, ".git"))) {
    throw new Error("not a git worktree");
  }
  return canonical;
}

function rootIdentity(root) {
  const normalized = realpathSync.native(root);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function dbPath(root) {
  return join(root, ".cache", "code-index.sqlite");
}

function gitState(root) {
  const head = (git(root, ["rev-parse", "HEAD"], true) ?? "").trim();
  let branch = (git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], true) ?? "").trim();
  if (!branch) branch = (git(root, ["rev-parse", "--abbrev-ref", "HEAD"], true) ?? "").trim();
  return { head, branch };
}

function trackedTsFiles(root) {
  const output = git(root, ["ls-files", "-z", "--", ...TS_PATTERNS]);
  const seen = new Set();
  const files = [];
  for (const raw of output.split("\0")) {
    const file = normalizeRelative(raw);
    if (!file) continue;
    const key = process.platform === "win32" ? file.toLowerCase() : file;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(file);
  }
  return files.sort();
}

function fileHash(root, relativePath) {
  try {
    const absolute = join(root, relativePath);
    return sha256(readFileSync(absolute));
  } catch {
    return "missing";
  }
}

function currentTrackedState(root) {
  const files = trackedTsFiles(root);
  const hashes = new Map();
  for (const file of files) hashes.set(file, fileHash(root, file));
  return {
    files,
    hashes,
    listHash: sha256(files.join("\n")),
    git: gitState(root),
  };
}

function readMeta(db) {
  const rows = db.prepare("SELECT key,value FROM meta").all();
  const meta = {};
  for (const row of rows) meta[String(row.key)] = String(row.value);
  return meta;
}

function inspectFreshness(root, databasePath) {
  if (!existsSync(databasePath)) {
    return { fresh: false, reasons: ["missing"], meta: null, changedFiles: [] };
  }
  let db;
  try {
    db = new DatabaseSync(databasePath);
    const meta = readMeta(db);
    const reasons = [];
    const changedFiles = [];
    if (meta.schema_version !== SCHEMA_VERSION) reasons.push("schema");
    if (meta.root_key !== rootIdentity(root)) reasons.push("root");
    const tracked = currentTrackedState(root);
    if ((meta.git_head ?? "") !== tracked.git.head || (meta.git_branch ?? "") !== tracked.git.branch) {
      reasons.push("git");
    }
    if ((meta.tracked_hash ?? "") !== tracked.listHash) reasons.push("files");
    const rows = db.prepare("SELECT path,content_hash FROM files ORDER BY path").all();
    for (const row of rows) {
      const path = String(row.path);
      const current = tracked.hashes.get(path) ?? fileHash(root, path);
      if (current !== String(row.content_hash)) {
        if (changedFiles.length < MAX_REASON_COUNT) changedFiles.push(path);
        if (!reasons.includes("dirty")) reasons.push("dirty");
      }
    }
    return { fresh: reasons.length === 0, reasons, meta, changedFiles };
  } catch {
    return { fresh: false, reasons: ["corrupt"], meta: null, changedFiles: [] };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function createSchema(db) {
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE files (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      content_hash TEXT NOT NULL,
      byte_size INTEGER NOT NULL
    );
    CREATE TABLE symbols (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      qualified_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      file_id INTEGER NOT NULL REFERENCES files(id),
      line INTEGER NOT NULL,
      column INTEGER NOT NULL,
      container TEXT NOT NULL,
      exported INTEGER NOT NULL,
      alias_target_id INTEGER NULL REFERENCES symbols(id),
      alias_target_name TEXT NULL
    );
    CREATE TABLE refs (
      id INTEGER PRIMARY KEY,
      source_file_id INTEGER NOT NULL REFERENCES files(id),
      target_symbol_id INTEGER NOT NULL REFERENCES symbols(id),
      reference_symbol_id INTEGER NULL REFERENCES symbols(id),
      reference_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      line INTEGER NOT NULL,
      column INTEGER NOT NULL,
      container TEXT NOT NULL
    );
    CREATE TABLE edges (
      id INTEGER PRIMARY KEY,
      from_file_id INTEGER NOT NULL REFERENCES files(id),
      to_file_id INTEGER NOT NULL REFERENCES files(id),
      kind TEXT NOT NULL,
      UNIQUE(from_file_id, to_file_id)
    );
    CREATE INDEX idx_symbols_name ON symbols(name);
    CREATE INDEX idx_symbols_qualified ON symbols(qualified_name);
    CREATE INDEX idx_symbols_file ON symbols(file_id);
    CREATE INDEX idx_refs_target ON refs(target_symbol_id);
    CREATE INDEX idx_refs_reference_name ON refs(reference_name);
    CREATE INDEX idx_refs_source ON refs(source_file_id);
    CREATE INDEX idx_edges_to ON edges(to_file_id);
  `);
}

function compilerOptions(root) {
  const defaults = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    noLib: true,
    skipLibCheck: true,
    types: [],
  };
  const configPath = join(root, "tsconfig.json");
  if (!existsSync(configPath)) return defaults;
  try {
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    if (configFile.error) return defaults;
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);
    return {
      ...parsed.options,
      noEmit: true,
      noLib: true,
      skipLibCheck: true,
      types: [],
    };
  } catch {
    return defaults;
  }
}

function positionOf(sourceFile, node) {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: pos.line + 1, column: pos.character + 1 };
}

function hasExportModifier(node) {
  let current = node;
  if (ts.isVariableDeclaration(current)) current = current.parent?.parent ?? current;
  if (!current || !ts.canHaveModifiers(current)) return false;
  const modifiers = ts.getModifiers(current);
  return Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword));
}

function variableName(node) {
  if (node && ts.isIdentifier(node)) return node.text;
  return null;
}

function resolveAlias(checker, symbol) {
  let current = symbol;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (!(current.flags & ts.SymbolFlags.Alias)) break;
    let next;
    try {
      next = checker.getAliasedSymbol(current);
    } catch {
      break;
    }
    if (!next || next === current) break;
    current = next;
  }
  return current ?? symbol;
}

function discoverSymbols(root, tracked, options) {
  const trackedAbs = new Map();
  for (const rel of tracked) trackedAbs.set(resolve(root, rel).toLowerCase(), rel);
  const rootNames = tracked.map((rel) => resolve(root, rel));
  const program = ts.createProgram({ rootNames, options });
  const sourceFiles = [];
  for (const sourceFile of program.getSourceFiles()) {
    const rel = trackedAbs.get(resolve(sourceFile.fileName).toLowerCase());
    if (rel) sourceFiles.push({ rel, absolute: resolve(root, rel), sourceFile });
  }
  sourceFiles.sort((a, b) => a.rel.localeCompare(b.rel));

  const defs = [];
  const definitionNameNodes = new WeakSet();
  const fileRels = new Map();

  const addDef = (checker, sourceFile, rel, nameNode, kind, container, alias = false) => {
    if (!nameNode || !ts.isIdentifier(nameNode)) return;
    const name = nameNode.text;
    if (!name) return;
    const pos = positionOf(sourceFile, nameNode);
    let symbol = null;
    try {
      symbol = checker.getSymbolAtLocation(nameNode) ?? null;
    } catch {
      symbol = null;
    }
    const qualified = container ? `${container}.${name}` : name;
    const definition = {
      name,
      qualified,
      kind: alias ? "alias" : kind,
      rel,
      line: pos.line,
      column: pos.column,
      container: container || "",
      exported: hasExportModifier(nameNode.parent ?? nameNode) || (!container && kind !== "alias"),
      symbol,
      node: nameNode,
      alias,
      aliasTargetId: null,
      aliasTargetName: null,
    };
    defs.push(definition);
    definitionNameNodes.add(nameNode);
  };

  for (const { rel, sourceFile } of sourceFiles) {
    const checker = program.getTypeChecker();
    fileRels.set(sourceFile, rel);
    const visit = (node, container) => {
      const currentContainer = container;
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (clause) {
          if (clause.name) addDef(checker, sourceFile, rel, clause.name, "alias", currentContainer, true);
          const bindings = clause.namedBindings;
          if (bindings) {
            if (ts.isNamespaceImport(bindings)) {
              addDef(checker, sourceFile, rel, bindings.name, "alias", currentContainer, true);
            } else if (ts.isNamedImports(bindings)) {
              for (const specifier of bindings.elements) {
                addDef(checker, sourceFile, rel, specifier.name, "alias", currentContainer, true);
              }
            }
          }
        }
        return;
      }
      if (ts.isExportDeclaration(node)) {
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const specifier of node.exportClause.elements) {
            addDef(checker, sourceFile, rel, specifier.name, "alias", currentContainer, true);
          }
        }
        return;
      }
      let nextContainer = currentContainer;
      let handledName = false;
      if (ts.isFunctionDeclaration(node) && node.name) {
        addDef(checker, sourceFile, rel, node.name, "function", currentContainer);
        nextContainer = node.name.text;
        handledName = true;
      } else if (ts.isClassDeclaration(node) && node.name) {
        addDef(checker, sourceFile, rel, node.name, "class", currentContainer);
        nextContainer = node.name.text;
        handledName = true;
      } else if (ts.isInterfaceDeclaration(node)) {
        addDef(checker, sourceFile, rel, node.name, "interface", currentContainer);
        nextContainer = node.name.text;
        handledName = true;
      } else if (ts.isTypeAliasDeclaration(node)) {
        addDef(checker, sourceFile, rel, node.name, "type", currentContainer);
        nextContainer = node.name.text;
        handledName = true;
      } else if (ts.isEnumDeclaration(node)) {
        addDef(checker, sourceFile, rel, node.name, "enum", currentContainer);
        nextContainer = node.name.text;
        handledName = true;
      } else if (ts.isEnumMember(node)) {
        addDef(checker, sourceFile, rel, node.name, "enum-member", currentContainer);
        handledName = true;
      } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
        addDef(checker, sourceFile, rel, node.name, "namespace", currentContainer);
        nextContainer = node.name.text;
        handledName = true;
      } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
        addDef(checker, sourceFile, rel, node.name, "method", currentContainer);
        nextContainer = currentContainer ? `${currentContainer}.${node.name.text}` : node.name.text;
        handledName = true;
      } else if ((ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) && ts.isIdentifier(node.name)) {
        addDef(checker, sourceFile, rel, node.name, "property", currentContainer);
        handledName = true;
      } else if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
        if (ts.isIdentifier(node.name)) addDef(checker, sourceFile, rel, node.name, "accessor", currentContainer);
        handledName = true;
      } else if (ts.isVariableDeclaration(node)) {
        const name = variableName(node.name);
        if (name && ts.isIdentifier(node.name)) {
          addDef(checker, sourceFile, rel, node.name, "variable", currentContainer);
          nextContainer = name;
          handledName = true;
        }
      } else if (ts.isImportSpecifier(node)) {
        addDef(checker, sourceFile, rel, node.name, "alias", currentContainer, true);
        handledName = true;
      } else if (ts.isImportClause(node) && node.name) {
        addDef(checker, sourceFile, rel, node.name, "alias", currentContainer, true);
        handledName = true;
      } else if (ts.isNamespaceImport(node)) {
        addDef(checker, sourceFile, rel, node.name, "alias", currentContainer, true);
        handledName = true;
      } else if (ts.isExportSpecifier(node) && node.name) {
        addDef(checker, sourceFile, rel, node.name, "alias", currentContainer, true);
        handledName = true;
      }
      if (handledName && node.name && ts.isIdentifier(node.name)) {
        // Still walk initializers/body children but avoid treating the name as a reference later.
      }
      ts.forEachChild(node, (child) => {
        if (handledName && child === node.name) return;
        visit(child, nextContainer);
      });
    };
    visit(sourceFile, "");
  }
  return { program, sourceFiles, defs, definitionNameNodes };
}

function resolveModule(root, trackedByAbs, options, fromRel, specifier) {
  if (!specifier) return null;
  const fromAbs = resolve(root, fromRel);
  try {
    const resolved = ts.resolveModuleName(specifier, fromAbs, options, ts.sys).resolvedModule;
    if (resolved?.resolvedFileName) {
      const mapped = trackedByAbs.get(resolve(resolved.resolvedFileName).toLowerCase());
      if (mapped) return mapped;
    }
  } catch {}
  if (specifier.startsWith(".")) {
    const base = resolve(dirname(fromAbs), specifier);
    const candidates = [base];
    if (/\.(m|c)?js$/i.test(base)) {
      candidates.push(base.replace(/\.js$/i, ".ts"));
      candidates.push(base.replace(/\.mjs$/i, ".mts"));
      candidates.push(base.replace(/\.cjs$/i, ".cts"));
      candidates.push(base.replace(/\.js$/i, ".tsx"));
    }
    candidates.push(`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`, join(base, "index.ts"), join(base, "index.tsx"));
    for (const candidate of candidates) {
      const mapped = trackedByAbs.get(resolve(candidate).toLowerCase());
      if (mapped) return mapped;
    }
  }
  return null;
}

function insertIndexData(db, root, tracked, discovered, options) {
  const { program, sourceFiles, defs, definitionNameNodes } = discovered;
  const trackedByAbs = new Map();
  for (const rel of tracked) trackedByAbs.set(resolve(root, rel).toLowerCase(), rel);

  const insertFile = db.prepare("INSERT INTO files(path,content_hash,byte_size) VALUES(?,?,?)");
  const fileIds = new Map();
  for (const rel of tracked) {
    let bytes = 0;
    try {
      bytes = statSync(join(root, rel)).size;
    } catch {}
    const result = insertFile.run(rel, fileHash(root, rel), bytes);
    fileIds.set(rel, Number(result.lastInsertRowid));
  }

  const insertSymbol = db.prepare(`
    INSERT INTO symbols(name,qualified_name,kind,file_id,line,column,container,exported,alias_target_id,alias_target_name)
    VALUES(?,?,?,?,?,?,?,?,NULL,NULL)
  `);
  const symbolToDef = new WeakMap();
  for (const def of defs) {
    const result = insertSymbol.run(
      def.name,
      def.qualified,
      def.kind,
      fileIds.get(def.rel),
      def.line,
      def.column,
      def.container,
      def.exported ? 1 : 0,
    );
    def.id = Number(result.lastInsertRowid);
    if (def.symbol) {
      if (!symbolToDef.has(def.symbol)) symbolToDef.set(def.symbol, def);
    }
  }
  const updateAlias = db.prepare("UPDATE symbols SET alias_target_id=?, alias_target_name=? WHERE id=?");
  const checker = program.getTypeChecker();
  for (const def of defs) {
    if (!def.alias || !def.symbol) continue;
    const targetSymbol = resolveAlias(checker, def.symbol);
    const targetDef = targetSymbol ? symbolToDef.get(targetSymbol) : null;
    if (targetDef) {
      def.aliasTargetId = targetDef.id;
      def.aliasTargetName = targetDef.name;
      updateAlias.run(targetDef.id, targetDef.name, def.id);
    }
  }

  const insertRef = db.prepare(`
    INSERT INTO refs(source_file_id,target_symbol_id,reference_symbol_id,reference_name,kind,line,column,container)
    VALUES(?,?,?,?,?,?,?,?)
  `);
  const insertEdge = db.prepare("INSERT OR IGNORE INTO edges(from_file_id,to_file_id,kind) VALUES(?,?,?)");

  const enclosingContainer = (node) => {
    let current = node.parent;
    while (current) {
      if (
        (ts.isFunctionDeclaration(current) ||
          ts.isClassDeclaration(current) ||
          ts.isInterfaceDeclaration(current) ||
          ts.isTypeAliasDeclaration(current) ||
          ts.isMethodDeclaration(current) ||
          ts.isModuleDeclaration(current) ||
          ts.isVariableDeclaration(current)) &&
        current.name &&
        ts.isIdentifier(current.name)
      ) {
        return current.name.text;
      }
      current = current.parent;
    }
    return "";
  };

  for (const { rel, sourceFile } of sourceFiles) {
    const sourceFileId = fileIds.get(rel);
    const edgesFromSpecifier = (specifier) => {
      const targetRel = resolveModule(root, trackedByAbs, options, rel, specifier);
      if (targetRel && targetRel !== rel) insertEdge.run(sourceFileId, fileIds.get(targetRel), "import");
    };
    const visit = (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
          edgesFromSpecifier(node.moduleSpecifier.text);
        }
        return;
      }
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteralLike(arg)) edgesFromSpecifier(arg.text);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments.length === 1) {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteralLike(arg)) edgesFromSpecifier(arg.text);
        }
      }
      if (ts.isIdentifier(node) && !definitionNameNodes.has(node)) {
        let rawSymbol = null;
        try {
          rawSymbol = checker.getSymbolAtLocation(node);
        } catch {
          rawSymbol = null;
        }
        if (rawSymbol) {
          const targetSymbol = resolveAlias(checker, rawSymbol);
          const targetDef = targetSymbol ? symbolToDef.get(targetSymbol) : null;
          if (targetDef) {
            const referenceDef = symbolToDef.get(rawSymbol) ?? null;
            let kind = "reference";
            const parent = node.parent;
            if (parent && ts.isCallExpression(parent)) {
              if (parent.expression === node || (ts.isPropertyAccessExpression(parent.expression) && parent.expression.name === node)) {
                kind = "call";
              }
            } else if (parent && ts.isNewExpression(parent) && parent.expression === node) {
              kind = "new";
            } else if (parent && (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isExpressionWithTypeArguments(parent))) {
              kind = "type";
            } else if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) {
              kind = "property";
            }
            const pos = positionOf(sourceFile, node);
            insertRef.run(
              sourceFileId,
              targetDef.id,
              referenceDef ? referenceDef.id : null,
              node.text,
              kind,
              pos.line,
              pos.column,
              enclosingContainer(node),
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
}

function buildIndex(root, options = {}) {
  const databasePath = dbPath(root);
  const freshness = inspectFreshness(root, databasePath);
  if (!options.force && freshness.fresh) {
    const counts = indexCounts(root, databasePath);
    return {
      command: "build",
      root,
      db: relative(root, databasePath).replaceAll("\\", "/"),
      rebuilt: false,
      reused: true,
      fresh: true,
      ...counts,
      dbBytes: statSync(databasePath).size,
    };
  }
  const started = Date.now();
  const tracked = trackedTsFiles(root);
  const trackedState = currentTrackedState(root);
  const compilerOpts = compilerOptions(root);
  const discovered = discoverSymbols(root, tracked, compilerOpts);
  mkdirSync(dirname(databasePath), { recursive: true });
  const tempPath = `${databasePath}.tmp-${process.pid}-${Date.now()}`;
  let db;
  try {
    db = new DatabaseSync(tempPath);
    createSchema(db);
    db.exec("BEGIN");
    const git = trackedState.git;
    const meta = {
      schema_version: SCHEMA_VERSION,
      root_key: rootIdentity(root),
      root_display: root,
      git_head: git.head,
      git_branch: git.branch,
      tracked_hash: trackedState.listHash,
      built_at_epoch_seconds: String(Math.floor(Date.now() / 1000)),
    };
    const insertMeta = db.prepare("INSERT INTO meta(key,value) VALUES(?,?)");
    for (const [key, value] of Object.entries(meta)) insertMeta.run(key, value);
    insertIndexData(db, root, tracked, discovered, compilerOpts);
    db.exec("COMMIT");
    db.close();
    db = null;
    renameSync(tempPath, databasePath);
  } catch (error) {
    try {
      db?.close();
    } catch {}
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {}
    throw error;
  }
  const counts = indexCounts(root, databasePath);
  return {
    command: "build",
    root,
    db: relative(root, databasePath).replaceAll("\\", "/"),
    rebuilt: true,
    reused: false,
    fresh: true,
    ...counts,
    dbBytes: statSync(databasePath).size,
    durationMs: Date.now() - started,
  };
}

function openIndex(root, options = {}) {
  const databasePath = dbPath(root);
  let refreshed = false;
  if (options.refresh !== false) {
    const freshness = inspectFreshness(root, databasePath);
    if (!freshness.fresh) {
      buildIndex(root, { force: true });
      refreshed = true;
    }
  }
  if (!existsSync(databasePath)) throw new Error("index missing; run build");
  return { db: new DatabaseSync(databasePath), refreshed };
}

function indexCounts(root, databasePath) {
  if (!existsSync(databasePath)) return { files: 0, symbols: 0, refs: 0, edges: 0 };
  let db;
  try {
    db = new DatabaseSync(databasePath);
    const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    return { files: count("files"), symbols: count("symbols"), refs: count("refs"), edges: count("edges") };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function clampLimit(raw) {
  const value = raw === undefined ? DEFAULT_LIMIT : Number.parseInt(String(raw), 10);
  if (!Number.isFinite(value) || value < 1) return DEFAULT_LIMIT;
  return Math.min(value, MAX_LIMIT);
}

function normalizeQueryPath(root, value) {
  const raw = String(value ?? "");
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  return normalizeRelative(relative(root, absolute));
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const options = {};
  const positional = [];
  while (args.length > 0) {
    const token = args.shift();
    if (token === "--") {
      positional.push(...args.splice(0));
      break;
    }
    if (token === "--root" || token === "--limit" || token === "--file") {
      const value = args.shift();
      if (value === undefined) throw new Error(`missing value for ${token}`);
      options[token.slice(2)] = value;
      continue;
    }
    if (token.startsWith("--root=") || token.startsWith("--limit=") || token.startsWith("--file=")) {
      const index = token.indexOf("=");
      options[token.slice(2, index)] = token.slice(index + 1);
      continue;
    }
    if (token === "--force" || token === "--transitive" || token === "--include-aliases" || token === "--no-refresh") {
      options[token.slice(2)] = true;
      continue;
    }
    if (token.startsWith("--")) throw new Error(`unknown option ${token}`);
    positional.push(token);
  }
  return { command, options, positional };
}

function queryDefinitions(root, options, positional) {
  const symbol = positional[0];
  if (!symbol) throw new Error("def requires an exact symbol name");
  const limit = clampLimit(options.limit);
  const { db, refreshed } = openIndex(root, { refresh: !options["no-refresh"] });
  try {
    const where = [];
    const params = [];
    where.push("(s.name = ? OR s.qualified_name = ?)");
    params.push(symbol, symbol);
    if (!options["include-aliases"]) where.push("s.kind <> 'alias'");
    if (options.file) {
      where.push("f.path = ?");
      params.push(normalizeQueryPath(root, options.file));
    }
    const clause = where.join(" AND ");
    const total = Number(
      db.prepare(`SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id=s.file_id WHERE ${clause}`).get(...params).n,
    );
    const rows = db
      .prepare(
        `SELECT s.name,s.qualified_name,s.kind,s.line,s.column,s.container,s.exported,f.path AS file,
                s.alias_target_id,s.alias_target_name
         FROM symbols s JOIN files f ON f.id=s.file_id
         WHERE ${clause}
         ORDER BY f.path,s.line,s.column,s.id LIMIT ?`,
      )
      .all(...params, limit + 1);
    const truncated = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => {
      const item = {
        name: String(row.name),
        qualified: String(row.qualified_name),
        kind: String(row.kind),
        file: String(row.file),
        line: Number(row.line),
        column: Number(row.column),
        exported: Number(row.exported) === 1,
      };
      if (row.container) item.container = String(row.container);
      if (row.alias_target_id) item.aliasTarget = { name: String(row.alias_target_name) };
      return item;
    });
    return { command: "def", query: symbol, root, refreshed, count: items.length, total, truncated, items };
  } finally {
    db.close();
  }
}

function queryCallers(root, options, positional) {
  const symbol = positional[0];
  if (!symbol) throw new Error("callers requires an exact symbol or alias name");
  const limit = clampLimit(options.limit);
  const { db, refreshed } = openIndex(root, { refresh: !options["no-refresh"] });
  try {
    const where = ["(t.name = ? OR r.reference_name = ?)"];
    const params = [symbol, symbol];
    if (options.file) {
      where.push("tf.path = ?");
      params.push(normalizeQueryPath(root, options.file));
    }
    const clause = where.join(" AND ");
    const total = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM refs r
           JOIN symbols t ON t.id=r.target_symbol_id
           JOIN files tf ON tf.id=t.file_id
           WHERE ${clause}`,
        )
        .get(...params).n,
    );
    const rows = db
      .prepare(
        `SELECT r.kind,r.line,r.column,r.container,r.reference_name,sf.path AS file,
                t.name AS target_name,t.kind AS target_kind,t.line AS target_line,t.column AS target_column,
                tf.path AS target_file
         FROM refs r
         JOIN symbols t ON t.id=r.target_symbol_id
         JOIN files tf ON tf.id=t.file_id
         JOIN files sf ON sf.id=r.source_file_id
         WHERE ${clause}
         ORDER BY tf.path,t.line,t.column,sf.path,r.line,r.column LIMIT ?`,
      )
      .all(...params, limit + 1);
    const truncated = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => {
      const item = {
        kind: String(row.kind),
        file: String(row.file),
        line: Number(row.line),
        column: Number(row.column),
        target: {
          name: String(row.target_name),
          kind: String(row.target_kind),
          file: String(row.target_file),
          line: Number(row.target_line),
          column: Number(row.target_column),
        },
      };
      if (row.container) item.container = String(row.container);
      if (String(row.reference_name) !== String(row.target_name)) item.via = String(row.reference_name);
      return item;
    });
    return { command: "callers", query: symbol, root, refreshed, count: items.length, total, truncated, items };
  } finally {
    db.close();
  }
}

function reverseDependencies(db, root, pathValue, transitive, limit) {
  const file = db.prepare("SELECT id FROM files WHERE path=?").get(pathValue);
  if (!file) return { found: false, dependents: [], total: 0, truncated: false };
  let rows;
  if (transitive) {
    rows = db
      .prepare(
        `WITH RECURSIVE rev(id) AS (
           SELECT e.from_file_id FROM edges e WHERE e.to_file_id=?
           UNION
           SELECT e.from_file_id FROM edges e JOIN rev ON e.to_file_id=rev.id
         )
         SELECT f.path FROM files f JOIN rev ON rev.id=f.id ORDER BY f.path`,
      )
      .all(Number(file.id));
  } else {
    rows = db
      .prepare(
        `SELECT DISTINCT f.path FROM edges e JOIN files f ON f.id=e.from_file_id
         WHERE e.to_file_id=? ORDER BY f.path`,
      )
      .all(Number(file.id));
  }
  const total = rows.length;
  const truncated = total > limit;
  const dependents = rows.slice(0, limit).map((row) => String(row.path));
  return { found: true, dependents, total, truncated };
}

function queryReverseDeps(root, options, positional) {
  const input = positional[0];
  if (!input) throw new Error("rdeps requires a tracked TypeScript path");
  const limit = clampLimit(options.limit);
  const path = normalizeQueryPath(root, input);
  const { db, refreshed } = openIndex(root, { refresh: !options["no-refresh"] });
  try {
    const result = reverseDependencies(db, root, path, Boolean(options.transitive), limit);
    return {
      command: "rdeps",
      path,
      root,
      refreshed,
      transitive: Boolean(options.transitive),
      found: result.found,
      count: result.dependents.length,
      total: result.total,
      truncated: result.truncated,
      dependents: result.dependents,
    };
  } finally {
    db.close();
  }
}

function isTestPath(path) {
  const lower = path.toLowerCase();
  return (
    /(^|\/)(tests?|__tests__)\//.test(lower) ||
    /\.(test|spec)\.(ts|tsx|mts|cts)$/.test(lower)
  );
}

function queryImpact(root, options, positional) {
  if (positional.length === 0) throw new Error("impact requires one or more tracked TypeScript paths");
  const limit = clampLimit(options.limit);
  const { db, refreshed } = openIndex(root, { refresh: !options["no-refresh"] });
  try {
    const changed = [];
    const missing = [];
    for (const input of positional) {
      const path = normalizeQueryPath(root, input);
      const row = db.prepare("SELECT id FROM files WHERE path=?").get(path);
      if (row) changed.push(path);
      else missing.push(path);
    }
    const changedSet = new Set(changed);
    const reverseMap = new Map();
    for (const row of db.prepare("SELECT from_file_id,to_file_id FROM edges").all()) {
      const from = Number(row.from_file_id);
      const to = Number(row.to_file_id);
      if (!reverseMap.has(to)) reverseMap.set(to, []);
      reverseMap.get(to).push(from);
    }
    const idToPath = new Map();
    for (const row of db.prepare("SELECT id,path FROM files").all()) idToPath.set(Number(row.id), String(row.path));
    const changedIds = [];
    for (const path of changed) {
      const row = db.prepare("SELECT id FROM files WHERE path=?").get(path);
      if (row) changedIds.push(Number(row.id));
    }
    const seen = new Set();
    const queue = [...changedIds];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const dependent of reverseMap.get(current) ?? []) {
        if (seen.has(dependent)) continue;
        seen.add(dependent);
        queue.push(dependent);
      }
    }
    const impacted = [...seen]
      .map((id) => idToPath.get(id))
      .filter((path) => path && !changedSet.has(path))
      .sort();
    const source = impacted.filter((path) => !isTestPath(path));
    const tests = impacted.filter((path) => isTestPath(path));
    const sourceTruncated = source.length > limit;
    const testTruncated = tests.length > limit;
    return {
      command: "impact",
      root,
      refreshed,
      changed,
      missing,
      directOnly: false,
      coverageClaim: false,
      note: "static import/dependency candidates only; not coverage or runtime proof",
      sourceCount: source.length,
      sourceTruncated,
      sourceCandidates: source.slice(0, limit),
      testCount: tests.length,
      testTruncated,
      testCandidates: tests.slice(0, limit),
    };
  } finally {
    db.close();
  }
}

function queryStatus(root, options) {
  const databasePath = dbPath(root);
  const freshness = inspectFreshness(root, databasePath);
  const currentGit = gitState(root);
  const indexedGit = freshness.meta
    ? { head: freshness.meta.git_head ?? "", branch: freshness.meta.git_branch ?? "" }
    : null;
  const counts = existsSync(databasePath) ? indexCounts(root, databasePath) : { files: 0, symbols: 0, refs: 0, edges: 0 };
  return {
    command: "status",
    root,
    db: relative(root, databasePath).replaceAll("\\", "/"),
    fresh: freshness.fresh,
    reasons: freshness.reasons,
    changedFiles: freshness.changedFiles,
    git: currentGit,
    indexedGit,
    ...counts,
    dbBytes: existsSync(databasePath) ? statSync(databasePath).size : 0,
  };
}

function main(argv) {
  const { command, options, positional } = parseArgs(argv);
  if (!command) throw new Error("usage: code-index.mjs <build|status|def|callers|rdeps|impact> [options]");
  const root = resolveRoot(options.root);
  if (command === "build") return buildIndex(root, { force: Boolean(options.force) });
  if (command === "status") return queryStatus(root, options);
  if (command === "def" || command === "definition") return queryDefinitions(root, options, positional);
  if (command === "callers") return queryCallers(root, options, positional);
  if (command === "rdeps" || command === "reverse-deps") return queryReverseDeps(root, options, positional);
  if (command === "impact") return queryImpact(root, options, positional);
  throw new Error(`unknown command: ${command}`);
}

try {
  const result = main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ error: message })}\n`);
  process.exitCode = 1;
}
