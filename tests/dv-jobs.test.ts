import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  DvConversion,
  DvEngine,
  DvInspection,
  DvVerification,
  DvVerify,
} from "../packages/core/dv-jobs-adapters";
import { contained, type DvFs, type DvStat } from "../packages/core/dv-jobs-fs";
import {
  DV_APPROVAL_TTL_MS,
  DV_LEASE_TTL_MS,
  DvJobs,
  type DvJobsOptions,
  type DvTimers,
  dvCommand,
} from "../packages/core/dv-jobs";
import type { State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";

const ROOT = "D:\\MediaManager";
const SOURCE = join(ROOT, "Downloads", "Complete", "Synthetic.Profile7.mkv");
const SOURCE_BYTES = Buffer.from("synthetic-authorized-profile7-mel-source");
const TOOLS = { dovi_tool: "2.3.4", mkvmerge: "104.0" };
const LOSSES = [
  "Enhancement layer discarded; residual FEL mapping is not preserved",
  "Candidate is a new bitstream and is not equal to the original",
];

function enoent() {
  return Object.assign(Error("ENOENT"), { code: "ENOENT" });
}

class FakeFs implements DvFs {
  files = new Map<string, Buffer>();
  dirs = new Set<string>();
  mkdirs: string[] = [];

  addDir(path: string) {
    this.dirs.add(resolve(path));
  }
  addFile(path: string, bytes: Buffer) {
    this.files.set(resolve(path), Buffer.from(bytes));
  }
  statFor(path: string): DvStat | null {
    const clean = resolve(path);
    const file = this.files.get(clean);
    if (file)
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        nlink: 1,
        size: file.length,
      };
    if (this.dirs.has(clean))
      return {
        isFile: () => false,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        nlink: 1,
        size: 0,
      };
    return null;
  }
  async lstat(path: string) {
    const stat = this.statFor(path);
    if (!stat) throw enoent();
    return stat;
  }
  async realpath(path: string) {
    if (!this.statFor(path)) throw enoent();
    return resolve(path);
  }
  async mkdir(path: string) {
    const clean = resolve(path);
    if (this.statFor(clean)) throw Object.assign(Error("EEXIST"), { code: "EEXIST" });
    if (!this.dirs.has(resolve(dirname(clean)))) throw enoent();
    this.dirs.add(clean);
    this.mkdirs.push(clean);
  }
  async readdir(path: string) {
    const clean = resolve(path);
    if (!this.dirs.has(clean)) throw enoent();
    const names = new Set<string>();
    for (const file of this.files.keys()) {
      if (resolve(dirname(file)) === clean) names.add(file.slice(clean.length + 1));
    }
    for (const dir of this.dirs) {
      if (dir !== clean && resolve(dirname(dir)) === clean) names.add(dir.slice(clean.length + 1));
    }
    return [...names];
  }
  async hash(path: string) {
    const file = this.files.get(resolve(path));
    if (!file) throw enoent();
    return createHash("sha256").update(file).digest("hex");
  }
}

class FakeStorage {
  free = 1024 * 2 ** 30;
  constructor(private fs: FakeFs) {}
  async verify() {
    return { free: this.free, total: this.free * 2 };
  }
  async dir(parts: string[], create = false) {
    await this.verify();
    let path = ROOT;
    for (const part of parts) {
      if (!/^[A-Za-z0-9-]+$/.test(part)) throw Error("UNSAFE_PATH");
      path = join(path, part);
      if (create && !this.fs.statFor(path)) await this.fs.mkdir(path);
      const stat = this.fs.statFor(path);
      if (!stat?.isDirectory() || stat.isSymbolicLink()) throw Error("UNSAFE_PATH");
    }
    return path;
  }
}

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number | null };
type Query = (sql: string, params?: unknown[]) => Promise<QueryResult>;

class FakeState {
  jobs = new Map<string, Record<string, unknown>>();
  events: {
    id: number;
    job: string;
    attempt: number;
    state: string;
    detail: string;
    happened: string;
  }[] = [];
  private eventId = 0;
  private chain: Promise<void> = Promise.resolve();
  private nextId = 0;
  queryLog: { sql: string; params: unknown[] }[] = [];
  beforeQuery?: (sql: string, params: unknown[]) => Promise<void> | void;

  private id() {
    this.nextId += 1;
    const suffix = String(this.nextId).padStart(12, "0");
    return `00000000-0000-4000-8000-${suffix}`;
  }
  private copy(row: Record<string, unknown>) {
    return structuredClone(row);
  }
  private ok(rows: Record<string, unknown>[] = []) {
    return { rows: rows.map((row) => this.copy(row)), rowCount: rows.length };
  }
  private find(id: unknown) {
    return this.jobs.get(String(id));
  }

  async query(sqlText: string, params: unknown[] = []): Promise<QueryResult> {
    const low = sqlText.replace(/\s+/g, " ").trim().toLowerCase();
    this.queryLog.push({ sql: low, params: structuredClone(params) });
    if (this.beforeQuery) await this.beforeQuery(low, params);
    if (low.startsWith("insert into dv_jobs(")) {
      if ([...this.jobs.values()].some((row) => row.dedup_key === params[0])) return this.ok();
      const row: Record<string, unknown> = {
        id: this.id(),
        dedup_key: params[0],
        source_path: params[1],
        source_hash: params[2],
        recipe_hash: params[3],
        recipe: params[4],
        state: "proposed",
        profile: params[5],
        layer: params[6],
        eligible: params[7],
        losses: params[8],
        tools: params[9],
        inspection: params[10],
        attempts: 0,
        work_dir: null,
        candidate_path: null,
        output_hash: null,
        verification: null,
        error: null,
        approval: null,
        approved_at: null,
        verified_at: null,
        lease_token: null,
        lease_expires: null,
        created: params[11],
        changed: params[11],
      };
      this.jobs.set(String(row.id), row);
      return this.ok([row]);
    }
    if (low === "select * from dv_jobs where dedup_key=$1") {
      const rows = [...this.jobs.values()].filter((row) => row.dedup_key === params[0]);
      return this.ok(rows.slice(0, 1));
    }
    if (
      low === "select * from dv_jobs where id=$1 for update" ||
      low === "select * from dv_jobs where id=$1"
    ) {
      const row = this.find(params[0]);
      return row ? this.ok([row]) : this.ok();
    }
    if (low.startsWith("select * from dv_jobs where dedup_key=$1 and state='verified' limit 1")) {
      const row = [...this.jobs.values()].find(
        (item) => item.dedup_key === params[0] && item.state === "verified",
      );
      return row ? this.ok([row]) : this.ok();
    }
    if (low.startsWith("insert into dv_job_events")) {
      this.eventId += 1;
      this.events.push({
        id: this.eventId,
        job: String(params[0]),
        attempt: Number(params[1]),
        state: String(params[2]),
        detail: String(params[3]),
        happened: String(params[4]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (low.startsWith("select attempt,state,detail,happened from dv_job_events")) {
      const rows = this.events
        .filter((event) => event.job === String(params[0]))
        .sort((left, right) => left.id - right.id)
        .slice(0, 100)
        .map((event) => ({
          attempt: event.attempt,
          state: event.state,
          detail: event.detail,
          happened: event.happened,
        }));
      return this.ok(rows);
    }
    if (low.startsWith("update dv_jobs set state='approved',approval=$2")) {
      const row = this.find(params[0]);
      if (!row) return this.ok();
      row.state = "approved";
      row.approval = params[1];
      row.approved_at = params[2];
      row.error = null;
      row.work_dir = null;
      row.candidate_path = null;
      row.output_hash = null;
      row.verification = null;
      row.verified_at = null;
      row.changed = params[2];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set state='running',attempts=attempts+1")) {
      const row = this.find(params[0]);
      if (row?.state !== "approved") return this.ok();
      row.state = "running";
      row.attempts = Number(row.attempts) + 1;
      row.lease_token = params[1];
      row.lease_expires = params[2];
      row.work_dir = null;
      row.candidate_path = null;
      row.output_hash = null;
      row.verification = null;
      row.verified_at = null;
      row.error = null;
      row.changed = params[3];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set lease_expires=$3,changed=$4")) {
      const row = this.find(params[0]);
      if (!row || row.state !== params[1] || row.lease_token !== params[4]) return this.ok();
      const expires = row.lease_expires ? Date.parse(String(row.lease_expires)) : NaN;
      const now = Date.parse(String(params[3]));
      if (!(Number.isFinite(expires) && expires > now)) return this.ok();
      row.lease_expires = params[2];
      row.changed = params[3];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set work_dir=$2")) {
      const row = this.find(params[0]);
      if (row?.state !== "running" || row.lease_token !== params[3]) return this.ok();
      row.work_dir = params[1];
      row.changed = params[2];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set state=$2,approval=$3")) {
      const row = this.find(params[0]);
      if (!row || row.state !== params[12] || row.lease_token !== params[13]) return this.ok();
      if (low.includes("lease_expires>$12")) {
        const expires = row.lease_expires ? Date.parse(String(row.lease_expires)) : NaN;
        const now = Date.parse(String(params[11]));
        if (!(Number.isFinite(expires) && expires > now)) return this.ok();
      }
      row.state = params[1];
      row.approval = params[2];
      row.error = params[3];
      row.work_dir = params[4];
      row.candidate_path = params[5];
      row.output_hash = params[6];
      row.verification = params[7];
      row.verified_at = params[8];
      row.lease_token = params[9];
      row.lease_expires = params[10];
      row.changed = params[11];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set state='quarantined',approval=null")) {
      const row = this.find(params[0]);
      if (!row) return this.ok();
      row.state = "quarantined";
      row.approval = null;
      row.error = params[1];
      row.lease_token = null;
      row.lease_expires = null;
      row.changed = params[2];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set state='verifying'")) {
      const row = this.find(params[0]);
      if (!row || row.state !== params[4]) return this.ok();
      row.state = "verifying";
      row.lease_token = params[1];
      row.lease_expires = params[2];
      row.changed = params[3];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set state='failed',approval=null")) {
      const row = this.find(params[0]);
      if (!row) return this.ok();
      row.state = "failed";
      row.approval = null;
      row.error = params[1];
      row.lease_token = null;
      row.lease_expires = null;
      row.changed = params[2];
      return this.ok([row]);
    }
    if (low.startsWith("update dv_jobs set state='approved',error=null")) {
      const row = this.find(params[0]);
      if (!row) return this.ok();
      row.state = "approved";
      row.error = null;
      row.work_dir = null;
      row.candidate_path = null;
      row.output_hash = null;
      row.verification = null;
      row.verified_at = null;
      row.lease_token = null;
      row.lease_expires = null;
      row.changed = params[1];
      return this.ok([row]);
    }
    throw Error(`FAKE_SQL: ${low}`);
  }

  pool = {
    query: async (sql: string, params: unknown[] = []) => this.query(sql, params),
  };

  async tx<T>(fn: (db: { query: Query }) => Promise<T>): Promise<T> {
    const previous = this.chain;
    let release = () => {};
    this.chain = new Promise<void>((done) => {
      release = done;
    });
    await previous;
    const jobs = new Map([...this.jobs].map(([key, value]) => [key, structuredClone(value)] as const));
    const events = structuredClone(this.events);
    const eventId = this.eventId;
    try {
      return await fn({ query: async (sql, params = []) => this.query(sql, params) });
    } catch (error) {
      this.jobs = jobs;
      this.events = events;
      this.eventId = eventId;
      throw error;
    } finally {
      release();
    }
  }
}

async function rejects(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, code);
    return true;
  });
}

function runtime() {
  const fs = new FakeFs();
  for (const dir of [ROOT, join(ROOT, "Downloads"), join(ROOT, "Downloads", "Complete")]) fs.addDir(dir);
  fs.addFile(SOURCE, SOURCE_BYTES);
  const storage = new FakeStorage(fs);
  const state = new FakeState();
  const clock = { now: Date.parse("2026-12-21T12:00:00.000Z") };
  const calls = {
    inspect: [] as string[],
    convert: [] as { source: string; workDir: string; expectedHash: string }[],
    verify: [] as { source: string; candidate: string; workDir: string }[],
  };
  let outputCounter = 0;
  const inspection = async (source: string): Promise<DvInspection> => ({
    profile: "7",
    layer: "MEL",
    sourceHash: await fs.hash(source),
    eligible: true,
    losses: [...LOSSES],
    tools: { ...TOOLS },
  });
  const empty = async (workDir: string) => {
    assert.equal((await fs.readdir(workDir)).length, 0, "work dir must start empty");
  };
  const defaultInspect = async (source: string, workDir: string) => {
    await empty(workDir);
    calls.inspect.push(resolve(workDir));
    return inspection(source);
  };
  const defaultConvert = async (
    source: string,
    workDir: string,
    expectedHash: string,
  ): Promise<DvConversion> => {
    await empty(workDir);
    calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    outputCounter += 1;
    const bytes = Buffer.from(`synthetic-converted-candidate-${outputCounter}`);
    const output = join(workDir, `candidate-${outputCounter}.mkv`);
    fs.addFile(output, bytes);
    return {
      output,
      outputHash: await fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  };
  const defaultVerify = async (
    source: string,
    candidate: string,
    workDir: string,
  ): Promise<DvVerification> => {
    await empty(workDir);
    calls.verify.push({ source, candidate: resolve(candidate), workDir: resolve(workDir) });
    return {
      verified: true,
      issues: [],
      sourceHash: await fs.hash(source),
      outputHash: await fs.hash(candidate),
    };
  };
  let inspectFn = defaultInspect;
  let convertFn = defaultConvert;
  let verifyFn = defaultVerify;
  const engine: DvEngine = {
    inspectDv: (source, workDir) => inspectFn(source, workDir),
    convertDv: (source, workDir, expectedHash) => convertFn(source, workDir, expectedHash),
  };
  const verifier: DvVerify = {
    verifyDv: (source, candidate, workDir) => verifyFn(source, candidate, workDir),
  };
  return {
    fs,
    storage,
    state,
    clock,
    calls,
    inspection,
    defaultInspect,
    defaultConvert,
    defaultVerify,
    setInspect: (fn: typeof defaultInspect) => {
      inspectFn = fn;
    },
    setConvert: (fn: typeof defaultConvert) => {
      convertFn = fn;
    },
    setVerify: (fn: typeof defaultVerify) => {
      verifyFn = fn;
    },
    newJobs: (options: DvJobsOptions = {}) =>
      new DvJobs(state as unknown as State, storage as unknown as Storage, {
        engine,
        verify: verifier,
        fs,
        now: () => clock.now,
        ...options,
      }),
  };
}

class FakeTimers {
  private nextId = 0;
  private active = new Map<number, { at: number; fn: () => void }>();
  readonly api: DvTimers;

  constructor(private readonly clock: { now: number }) {
    this.api = {
      setTimeout: (fn, ms) => {
        this.nextId += 1;
        this.active.set(this.nextId, { at: this.clock.now + ms, fn });
        return this.nextId;
      },
      clearTimeout: (handle) => {
        this.active.delete(handle as number);
      },
    };
  }

  get size() {
    return this.active.size;
  }

  async advance(ms: number) {
    const target = this.clock.now + ms;
    for (;;) {
      const ready = [...this.active.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at || left[0] - right[0]);
      const next = ready[0];
      if (!next) break;
      const [id, timer] = next;
      this.active.delete(id);
      this.clock.now = Math.max(this.clock.now, timer.at);
      timer.fn();
      await settle();
    }
    this.clock.now = Math.max(this.clock.now, target);
    await settle();
  }
}

async function settle() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

const RENEW_PREFIX = "update dv_jobs set lease_expires=$3,changed=$4";

async function prepared(rt: ReturnType<typeof runtime>, options: DvJobsOptions = {}) {
  const jobs = rt.newJobs(options);
  const proposed = await jobs.propose(SOURCE);
  const jobId = proposed.job.id;
  const approved = await jobs.approve(jobId, proposed.job.recipeHash);
  assert.equal(approved.state, "approved");
  return { jobs, jobId, recipeHash: proposed.job.recipeHash };
}

test("inspect preserves or holds ineligible sources and refuses managed source escapes", async () => {
  const rt = runtime();
  const jobs = rt.newJobs();
  rt.setInspect(async (source) => ({
    profile: "5",
    layer: "none",
    sourceHash: await rt.fs.hash(source),
    eligible: false,
    losses: [],
    tools: { ...TOOLS },
  }));
  const inspected = (await jobs.inspect(SOURCE)) as {
    action: string;
    convertible: boolean;
    recipe?: unknown;
  };
  assert.equal(inspected.action, "preserve");
  assert.equal(inspected.convertible, false);
  assert.equal(inspected.recipe, undefined);
  await rejects(jobs.propose(SOURCE), "DV_NOT_ELIGIBLE");
  assert.equal(rt.state.jobs.size, 0);
  assert.equal(rt.calls.convert.length, 0);

  rt.setInspect(async (source) => ({
    profile: "7",
    layer: "MEL",
    sourceHash: await rt.fs.hash(source),
    eligible: false,
    losses: [],
    tools: { ...TOOLS },
  }));
  const held = (await jobs.inspect(SOURCE)) as { action: string; convertible: boolean };
  assert.equal(held.action, "hold");
  assert.equal(held.convertible, false);

  const outside = "C:\\Temp\\Outside.mkv";
  rt.fs.addFile(outside, Buffer.from("outsider"));
  await rejects(jobs.inspect(outside), "DV_SOURCE_UNSAFE");
  const staged = join(ROOT, "Processing", "DV", "fake-source.mkv");
  rt.fs.addDir(join(ROOT, "Processing"));
  rt.fs.addDir(join(ROOT, "Processing", "DV"));
  rt.fs.addFile(staged, Buffer.from("staged"));
  await rejects(jobs.inspect(staged), "DV_SOURCE_UNSAFE");

  rt.setInspect(async (source) => {
    const good = await rt.inspection(source);
    return { ...good, sourceHash: "0".repeat(64), tools: { ...TOOLS } };
  });
  await rejects(jobs.inspect(SOURCE), "DV_SOURCE_HASH");
  assert.equal(rt.calls.convert.length, 0);
});

test("proposal deduplicates durably by source hash, recipe and tool versions", async () => {
  const rt = runtime();
  const jobs = rt.newJobs();
  const first = await jobs.propose(SOURCE);
  assert.equal(first.deduplicated, false);
  assert.equal(first.job.state, "proposed");
  assert.equal(first.job.attempts, 0);
  assert.deepEqual(first.job.losses, [...LOSSES].sort());
  assert.deepEqual(first.job.tools, TOOLS);
  assert.equal(first.job.recipe.operation, "profile7-rpu-convert-discard-el");
  assert.equal(first.job.recipe.destination, join(ROOT, "Processing", "DV"));

  const second = await rt.newJobs().propose(SOURCE);
  assert.equal(second.deduplicated, true);
  assert.equal(second.job.id, first.job.id);
  assert.equal(rt.state.jobs.size, 1);

  rt.setInspect(async (source) => ({
    ...(await rt.inspection(source)),
    tools: { dovi_tool: "2.3.5", mkvmerge: "104.0" },
  }));
  const changed = await rt.newJobs().propose(SOURCE);
  assert.equal(changed.deduplicated, false);
  assert.notEqual(changed.job.id, first.job.id);
  assert.notEqual(changed.job.recipeHash, first.job.recipeHash);
  assert.equal(rt.state.jobs.size, 2);

  rt.setInspect(rt.defaultInspect);
  const replay = await rt.newJobs().propose(SOURCE);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.job.id, first.job.id);
  assert.equal(rt.state.jobs.size, 2);
  assert.equal(rt.calls.convert.length, 0);
});

test("approval binds the exact recipe, losses, tools and expiry", async () => {
  const rt = runtime();
  const jobs = rt.newJobs();
  const proposed = await jobs.propose(SOURCE);
  const jobId = proposed.job.id;
  const recipeHash = proposed.job.recipeHash;
  await rejects(jobs.run(jobId), "DV_STATE");
  await rejects(jobs.approve(jobId, "f".repeat(64)), "DV_RECIPE_MISMATCH");
  let status = await jobs.status(jobId);
  assert.equal(status.state, "proposed");
  assert.equal(status.approval, null);
  assert.equal(status.approvalValid, false);

  await jobs.approve(jobId, recipeHash);
  status = await jobs.status(jobId);
  assert.equal(status.state, "approved");
  assert.equal(status.approval?.recipeHash, recipeHash);
  assert.equal(status.approval?.sourceHash, status.sourceHash);
  assert.deepEqual(status.approval?.losses, [...LOSSES].sort());
  assert.deepEqual(status.approval?.tools, TOOLS);
  assert.equal(status.approval?.destination, join(ROOT, "Processing", "DV"));
  assert.equal(status.approvalValid, true);

  rt.setInspect(async (source) => ({
    ...(await rt.inspection(source)),
    tools: { dovi_tool: "2.3.5", mkvmerge: "104.0" },
  }));
  await rejects(jobs.run(jobId), "DV_TOOL_CHANGED");
  assert.equal(rt.calls.convert.length, 0);
  let failed = await jobs.status(jobId);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "DV_TOOL_CHANGED");
  assert.equal(failed.approval, null);
  assert.equal(failed.approvalStatus, "DV_APPROVAL_REQUIRED");
  assert.equal(rt.calls.convert.length, 0);

  rt.setInspect(async (source) => ({
    ...(await rt.inspection(source)),
    losses: ["Only the enhancement layer is discarded"],
  }));
  const fresh = await jobs.propose(SOURCE);
  assert.notEqual(fresh.job.id, jobId);
  await jobs.approve(fresh.job.id, fresh.job.recipeHash);
  rt.setInspect(async (source) => ({
    ...(await rt.inspection(source)),
    losses: ["Loss disclosure changed after approval"],
  }));
  await rejects(jobs.run(fresh.job.id), "DV_LOSS_CHANGED");
  assert.equal(rt.calls.convert.length, 0);
  failed = await jobs.status(fresh.job.id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "DV_LOSS_CHANGED");
  assert.equal(failed.approval, null);
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  assert.equal(rt.calls.convert.length, 0);
});

test("source changes and approval expiry refuse conversion until exact re-approval", async () => {
  const rt = runtime();
  const { jobs, jobId, recipeHash } = await prepared(rt);
  const before = await jobs.status(jobId);

  rt.fs.addFile(SOURCE, Buffer.from("tampered-source"));
  await rejects(jobs.run(jobId), "DV_SOURCE_CHANGED");
  assert.equal(rt.calls.convert.length, 0);
  const status = await jobs.status(jobId);
  assert.equal(status.state, "failed");
  assert.equal(status.error, "DV_SOURCE_CHANGED");
  assert.equal(status.approval, null);
  assert.equal(status.candidatePath, null);

  rt.fs.addFile(SOURCE, SOURCE_BYTES);
  const reapproved = await jobs.approve(jobId, recipeHash);
  assert.equal(reapproved.state, "approved");
  assert.equal(reapproved.approvalValid, true);
  rt.clock.now += DV_APPROVAL_TTL_MS + 1;
  assert.equal((await jobs.status(jobId)).approvalValid, false);
  await rejects(jobs.run(jobId), "DV_APPROVAL_EXPIRED");
  assert.equal(rt.calls.convert.length, 0);

  await jobs.approve(jobId, recipeHash);
  const converted = await jobs.run(jobId);
  assert.equal(converted.state, "converted");
  assert.equal(rt.calls.convert.length, 1);
  assert.equal(rt.calls.convert[0].expectedHash, before.sourceHash);
  assert.equal(rt.calls.convert[0].source, SOURCE);
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
});

test("run and verify use unique empty work dirs and preserve original without publishing", async () => {
  const rt = runtime();
  const { jobs, jobId } = await prepared(rt);
  const converted = await jobs.run(jobId);
  assert.equal(converted.state, "converted");
  assert.equal(converted.attempts, 1);
  assert.equal(rt.calls.inspect.length, 2); // proposal inspection plus pre-conversion inspection
  assert.equal(rt.calls.convert.length, 1);
  assert.equal(rt.calls.verify.length, 0);
  const inspectDir = rt.calls.inspect[1];
  const convertDir = rt.calls.convert[0].workDir;
  assert.notEqual(inspectDir, convertDir);
  assert.ok(contained(join(ROOT, "Processing", "DV", jobId), inspectDir));
  assert.ok(contained(join(ROOT, "Processing", "DV", jobId), convertDir));
  const candidatePath = converted.candidatePath;
  assert.ok(candidatePath && contained(convertDir, candidatePath));
  assert.equal(converted.workDir, convertDir);
  assert.equal(converted.outputHash, await rt.fs.hash(candidatePath));
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);

  const verified = await jobs.verify(jobId);
  assert.equal(verified.state, "verified");
  assert.equal(verified.verification?.verified, true);
  assert.deepEqual(verified.verification?.issues, []);
  assert.equal(verified.verification?.sourceHash, converted.sourceHash);
  assert.equal(verified.verification?.outputHash, converted.outputHash);
  assert.equal(rt.calls.verify.length, 1);
  const verifyDir = rt.calls.verify[0].workDir;
  assert.notEqual(verifyDir, inspectDir);
  assert.notEqual(verifyDir, convertDir);
  assert.ok(contained(join(ROOT, "Processing", "DV", jobId), verifyDir));
  const allDirs = [
    ...rt.calls.inspect,
    ...rt.calls.convert.map((call) => call.workDir),
    ...rt.calls.verify.map((call) => call.workDir),
  ];
  assert.equal(new Set(allDirs).size, allDirs.length);
  for (const dir of allDirs) {
    if (dir !== rt.calls.inspect[0]) assert.ok(contained(join(ROOT, "Processing", "DV", jobId), dir));
    assert.ok(rt.fs.mkdirs.includes(dir));
  }
  assert.equal(rt.calls.verify[0].candidate, converted.candidatePath);
  assert.equal(verified.candidatePath, converted.candidatePath);
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  assert.ok(rt.fs.files.has(candidatePath));

  const duplicate = await rt.newJobs().run(jobId);
  assert.equal(duplicate.state, "verified");
  assert.equal(duplicate.candidatePath, converted.candidatePath);
  assert.equal(rt.calls.convert.length, 1);

  const events = (await jobs.status(jobId)).events.map((event) => event.state);
  assert.deepEqual(events, ["proposed", "approved", "running", "converted", "verifying", "verified"]);

  const candidate = candidatePath;
  const originalStored = rt.fs.files.get(candidate);
  assert.ok(originalStored);
  const originalCandidate = Buffer.from(originalStored);
  rt.fs.addFile(candidate, Buffer.from("tampered-candidate"));
  await rejects(jobs.verify(jobId), "DV_OUTPUT_HASH");
  const quarantined = await jobs.status(jobId);
  assert.equal(quarantined.state, "quarantined");
  assert.equal(quarantined.error, "DV_OUTPUT_HASH");
  assert.equal(quarantined.approval, null);
  assert.equal(quarantined.verification?.verified, false);
  assert.ok(rt.fs.files.has(candidate));
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  assert.notDeepEqual(rt.fs.files.get(candidate), originalCandidate);
});

test("verification refusal quarantines the candidate and restart converts in a fresh path", async () => {
  const rt = runtime();
  const { jobs, jobId } = await prepared(rt);
  const first = await jobs.run(jobId);
  const firstCandidate = first.candidatePath;
  assert.ok(firstCandidate);
  const firstStored = rt.fs.files.get(firstCandidate);
  assert.ok(firstStored);
  const firstBytes = Buffer.from(firstStored);
  rt.setVerify(async (source, candidate, workDir) => {
    assert.equal((await rt.fs.readdir(workDir)).length, 0);
    rt.calls.verify.push({ source, candidate, workDir });
    return {
      verified: false,
      issues: ["video timestamps differ"],
      sourceHash: await rt.fs.hash(source),
      outputHash: await rt.fs.hash(candidate),
    };
  });
  await rejects(jobs.verify(jobId), "DV_VERIFY_FAILED");
  const quarantined = await jobs.status(jobId);
  assert.equal(quarantined.state, "quarantined");
  assert.equal(quarantined.error, "DV_VERIFY_FAILED");
  assert.equal(quarantined.approvalValid, true);
  assert.equal(quarantined.verification?.verified, false);
  assert.deepEqual(quarantined.verification?.issues, ["video timestamps differ"]);
  assert.ok(rt.fs.files.get(firstCandidate)?.equals(firstBytes));

  rt.setVerify(rt.defaultVerify);
  const restarted = await jobs.restart(jobId);
  assert.equal(restarted.state, "approved");
  assert.equal(restarted.candidatePath, null);
  const second = await jobs.run(jobId);
  assert.equal(second.state, "converted");
  assert.equal(second.attempts, 2);
  assert.notEqual(second.candidatePath, firstCandidate);
  assert.notEqual(second.workDir, first.workDir);
  assert.equal(rt.calls.convert.length, 2);
  assert.notEqual(rt.calls.convert[0].workDir, rt.calls.convert[1].workDir);
  assert.ok(rt.fs.files.get(firstCandidate)?.equals(firstBytes));
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  const verified = await jobs.verify(jobId);
  assert.equal(verified.state, "verified");
  assert.equal(verified.candidatePath, second.candidatePath);
});

test("conversion failures retain partial staging output and restart retries empty", async () => {
  const rt = runtime();
  const { jobs, jobId } = await prepared(rt);
  let partial = "";
  rt.setConvert(async (source, workDir, expectedHash) => {
    assert.equal((await rt.fs.readdir(workDir)).length, 0);
    rt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    partial = join(workDir, "partial.mkv");
    rt.fs.addFile(partial, Buffer.from("partial-output"));
    throw Error("synthetic conversion failure");
  });
  await rejects(jobs.run(jobId), "DV_CONVERT_FAILED");
  const failed = await jobs.status(jobId);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "DV_CONVERT_FAILED");
  assert.equal(failed.approvalValid, true);
  assert.ok(rt.fs.files.get(partial)?.equals(Buffer.from("partial-output")));
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);

  rt.setConvert(rt.defaultConvert);
  const restarted = await jobs.restart(jobId);
  assert.equal(restarted.state, "approved");
  const second = await jobs.run(jobId);
  assert.equal(second.state, "converted");
  assert.equal(second.attempts, 2);
  assert.notEqual(rt.calls.convert[0].workDir, rt.calls.convert[1].workDir);
  assert.equal(rt.fs.files.get(partial)?.equals(Buffer.from("partial-output")), true);
  const secondCandidate = second.candidatePath;
  assert.ok(secondCandidate);
  assert.ok(rt.fs.files.has(secondCandidate));
  const verified = await jobs.verify(jobId);
  assert.equal(verified.state, "verified");
});

test("concurrent runs are refused and a stale lease cannot overwrite newer output", async () => {
  const rt = runtime();
  const { jobs, jobId } = await prepared(rt);
  const other = rt.newJobs();
  let startedResolve!: () => void;
  const started = new Promise<void>((done) => {
    startedResolve = done;
  });
  let releaseResolve!: () => void;
  const release = new Promise<void>((done) => {
    releaseResolve = done;
  });
  let oldWorkDir = "";
  rt.setConvert(async (source, workDir, expectedHash) => {
    oldWorkDir = resolve(workDir);
    rt.calls.convert.push({ source, workDir: oldWorkDir, expectedHash });
    startedResolve();
    await release;
    const output = join(workDir, "old-candidate.mkv");
    rt.fs.addFile(output, Buffer.from("old-candidate-bytes"));
    return {
      output,
      outputHash: await rt.fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  });
  const firstRun = jobs.run(jobId).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await started;
  assert.equal((await jobs.status(jobId)).state, "running");
  await rejects(other.run(jobId), "DV_BUSY");
  await rejects(other.restart(jobId), "DV_ACTIVE");

  rt.clock.now += DV_LEASE_TTL_MS + 1000;
  const recovered = await other.restart(jobId);
  assert.equal(recovered.state, "approved");
  assert.equal(recovered.candidatePath, null);
  rt.setConvert(rt.defaultConvert);
  const second = await other.run(jobId);
  assert.equal(second.state, "converted");
  assert.equal(second.attempts, 2);
  const secondCandidate = second.candidatePath;
  assert.ok(secondCandidate);
  const secondStored = rt.fs.files.get(secondCandidate);
  assert.ok(secondStored);
  const secondBytes = Buffer.from(secondStored);

  releaseResolve();
  const first = await firstRun;
  assert.equal(first.ok, false);
  assert.ok(!first.ok && first.error instanceof Error);
  assert.equal(!first.ok && first.error.message, "DV_LEASE_LOST");
  const final = await other.status(jobId);
  assert.equal(final.state, "converted");
  assert.equal(final.candidatePath, secondCandidate);
  assert.equal(final.outputHash, second.outputHash);
  assert.ok(rt.fs.files.get(secondCandidate)?.equals(secondBytes));
  const oldCandidate = join(oldWorkDir, "old-candidate.mkv");
  assert.notEqual(oldCandidate, secondCandidate);
  assert.ok(rt.fs.files.has(oldCandidate));
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  assert.equal((await other.verify(jobId)).state, "verified");
});

test("expired approval invalidates a verified decision during verify", async () => {
  const rt = runtime();
  const { jobs, jobId, recipeHash } = await prepared(rt);
  await jobs.run(jobId);
  assert.equal((await jobs.verify(jobId)).state, "verified");
  rt.clock.now += DV_APPROVAL_TTL_MS + 1;
  await rejects(jobs.verify(jobId), "DV_APPROVAL_EXPIRED");
  const status = await jobs.status(jobId);
  assert.equal(status.state, "quarantined");
  assert.equal(status.error, "DV_APPROVAL_EXPIRED");
  assert.equal(status.approval, null);
  assert.equal(status.approvalStatus, "DV_APPROVAL_REQUIRED");
  const candidatePath = status.candidatePath;
  assert.ok(candidatePath);
  assert.ok(rt.fs.files.has(candidatePath));
  assert.equal((await jobs.approve(jobId, recipeHash)).state, "approved");
});

test("lease renews across long run and verify, blocks stale takeover and clears timers", async () => {
  const rt = runtime();
  const timers = new FakeTimers(rt.clock);
  const { jobs, jobId } = await prepared(rt, { timers: timers.api });
  const other = rt.newJobs({ timers: timers.api });
  let convertStartedResolve!: () => void;
  const convertStarted = new Promise<void>((done) => {
    convertStartedResolve = done;
  });
  let releaseConvert!: () => void;
  const releaseConvertPromise = new Promise<void>((done) => {
    releaseConvert = done;
  });
  rt.setConvert(async (source, workDir, expectedHash) => {
    assert.equal((await rt.fs.readdir(workDir)).length, 0);
    rt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    convertStartedResolve();
    await releaseConvertPromise;
    const output = join(workDir, "long-run-candidate.mkv");
    rt.fs.addFile(output, Buffer.from("long-run-candidate"));
    return {
      output,
      outputHash: await rt.fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  });
  const running = jobs.run(jobId);
  await convertStarted;
  const start = rt.clock.now;
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, new Date(start + DV_LEASE_TTL_MS).toISOString());
  await timers.advance(DV_LEASE_TTL_MS);
  const renewalsDuringRun = rt.state.queryLog.filter((entry) =>
    entry.sql.startsWith(RENEW_PREFIX),
  ).length;
  assert.equal(renewalsDuringRun, 3);
  assert.equal(
    rt.state.jobs.get(jobId)?.lease_expires,
    new Date(start + DV_LEASE_TTL_MS * 2).toISOString(),
  );
  assert.equal((await jobs.status(jobId)).state, "running");
  await rejects(other.run(jobId), "DV_BUSY");
  await rejects(other.restart(jobId), "DV_ACTIVE");
  releaseConvert();
  const converted = await running;
  assert.equal(converted.state, "converted");
  assert.equal(rt.state.jobs.get(jobId)?.lease_token, null);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, null);
  assert.equal(timers.size, 0);
  assert.equal(rt.calls.convert.length, 1);

  let verifyStartedResolve!: () => void;
  const verifyStarted = new Promise<void>((done) => {
    verifyStartedResolve = done;
  });
  let releaseVerify!: () => void;
  const releaseVerifyPromise = new Promise<void>((done) => {
    releaseVerify = done;
  });
  rt.setVerify(async (source, candidate, workDir) => {
    verifyStartedResolve();
    await releaseVerifyPromise;
    return rt.defaultVerify(source, candidate, workDir);
  });
  const verifying = jobs.verify(jobId);
  await verifyStarted;
  const verifyStart = rt.clock.now;
  await timers.advance(DV_LEASE_TTL_MS);
  const renewalsDuringVerify =
    rt.state.queryLog.filter((entry) => entry.sql.startsWith(RENEW_PREFIX)).length - renewalsDuringRun;
  assert.equal(renewalsDuringVerify, 3);
  assert.equal(
    rt.state.jobs.get(jobId)?.lease_expires,
    new Date(verifyStart + DV_LEASE_TTL_MS * 2).toISOString(),
  );
  assert.equal((await jobs.status(jobId)).state, "verifying");
  await rejects(other.verify(jobId), "DV_BUSY");
  await rejects(other.restart(jobId), "DV_ACTIVE");
  releaseVerify();
  const verified = await verifying;
  assert.equal(verified.state, "verified");
  assert.equal(rt.state.jobs.get(jobId)?.lease_token, null);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, null);
  assert.equal(timers.size, 0);
  assert.equal(rt.calls.verify.length, 1);
});

test("lease renewal never overlaps and stops scheduling while a renewal is in flight", async () => {
  const rt = runtime();
  const timers = new FakeTimers(rt.clock);
  const { jobs, jobId } = await prepared(rt, { timers: timers.api });
  let convertStartedResolve!: () => void;
  const convertStarted = new Promise<void>((done) => {
    convertStartedResolve = done;
  });
  let releaseConvert!: () => void;
  const releaseConvertPromise = new Promise<void>((done) => {
    releaseConvert = done;
  });
  rt.setConvert(async (source, workDir, expectedHash) => {
    rt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    convertStartedResolve();
    await releaseConvertPromise;
    const output = join(workDir, "overlap-candidate.mkv");
    rt.fs.addFile(output, Buffer.from("overlap-candidate"));
    return {
      output,
      outputHash: await rt.fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  });
  let renewalEnteredResolve!: () => void;
  const renewalEntered = new Promise<void>((done) => {
    renewalEnteredResolve = done;
  });
  let releaseRenewal!: () => void;
  const renewalGate = new Promise<void>((done) => {
    releaseRenewal = done;
  });
  let entered = 0;
  rt.state.beforeQuery = async (sql) => {
    if (!sql.startsWith(RENEW_PREFIX)) return;
    entered += 1;
    if (entered === 1) {
      renewalEnteredResolve();
      await renewalGate;
    }
  };
  const running = jobs.run(jobId);
  await convertStarted;
  const advancing = timers.advance(DV_LEASE_TTL_MS / 3);
  await renewalEntered;
  assert.equal(entered, 1);
  assert.equal(timers.size, 0);
  assert.equal(rt.state.queryLog.filter((entry) => entry.sql.startsWith(RENEW_PREFIX)).length, 1);
  releaseRenewal();
  await advancing;
  assert.equal(entered, 1);
  assert.equal(timers.size, 1);
  await timers.advance(DV_LEASE_TTL_MS / 3);
  assert.equal(entered, 2);
  assert.equal(timers.size, 1);
  releaseConvert();
  const converted = await running;
  assert.equal(converted.state, "converted");
  assert.equal(timers.size, 0);
});

test("expired lease cannot renew or resurrect and settles late run failure", async () => {
  const rt = runtime();
  const timers = new FakeTimers(rt.clock);
  const { jobs, jobId } = await prepared(rt, { timers: timers.api });
  let convertStartedResolve!: () => void;
  const convertStarted = new Promise<void>((done) => {
    convertStartedResolve = done;
  });
  let releaseConvert!: () => void;
  const releaseConvertPromise = new Promise<void>((done) => {
    releaseConvert = done;
  });
  rt.setConvert(async (source, workDir, expectedHash) => {
    rt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    convertStartedResolve();
    await releaseConvertPromise;
    const output = join(workDir, "expired-candidate.mkv");
    rt.fs.addFile(output, Buffer.from("expired-candidate"));
    return {
      output,
      outputHash: await rt.fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  });
  const running = jobs.run(jobId);
  await convertStarted;
  const initialExpires = rt.state.jobs.get(jobId)?.lease_expires;
  assert.ok(initialExpires);
  rt.clock.now += DV_LEASE_TTL_MS + 1000;
  await timers.advance(0);
  assert.equal(rt.state.queryLog.filter((entry) => entry.sql.startsWith(RENEW_PREFIX)).length, 0);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, initialExpires);
  assert.equal(timers.size, 0);
  releaseConvert();
  await rejects(running, "DV_LEASE_LOST");
  const settled = await jobs.status(jobId);
  assert.equal(settled.state, "failed");
  assert.equal(settled.error, "DV_LEASE_LOST");
  assert.equal(settled.approvalValid, true);
  assert.equal(rt.state.jobs.get(jobId)?.lease_token, null);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, null);
  assert.equal(rt.state.jobs.get(jobId)?.candidate_path, null);
  assert.equal(timers.size, 0);
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  const restarted = await jobs.restart(jobId);
  assert.equal(restarted.state, "approved");
});

test("stale lease token fails the fenced renewal without extending or overwriting", async () => {
  const rt = runtime();
  const timers = new FakeTimers(rt.clock);
  const { jobs, jobId } = await prepared(rt, { timers: timers.api });
  let convertStartedResolve!: () => void;
  const convertStarted = new Promise<void>((done) => {
    convertStartedResolve = done;
  });
  let releaseConvert!: () => void;
  const releaseConvertPromise = new Promise<void>((done) => {
    releaseConvert = done;
  });
  rt.setConvert(async (source, workDir, expectedHash) => {
    rt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    convertStartedResolve();
    await releaseConvertPromise;
    const output = join(workDir, "stale-candidate.mkv");
    rt.fs.addFile(output, Buffer.from("stale-candidate"));
    return {
      output,
      outputHash: await rt.fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  });
  const running = jobs.run(jobId);
  await convertStarted;
  const row = rt.state.jobs.get(jobId);
  assert.ok(row);
  const initialExpires = row.lease_expires;
  let swapped = false;
  rt.state.beforeQuery = (sql) => {
    if (!sql.startsWith(RENEW_PREFIX) || swapped) return;
    swapped = true;
    row.lease_token = "11111111-1111-4111-8111-111111111111";
  };
  await timers.advance(DV_LEASE_TTL_MS / 3);
  assert.equal(swapped, true);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, initialExpires);
  assert.equal(timers.size, 0);
  releaseConvert();
  await rejects(running, "DV_LEASE_LOST");
  assert.equal(rt.state.jobs.get(jobId)?.lease_token, "11111111-1111-4111-8111-111111111111");
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, initialExpires);
  assert.equal(rt.state.jobs.get(jobId)?.state, "running");
  assert.equal(timers.size, 0);
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
});

test("approval expiry during run renewal or commit fails closed and clears approval", async () => {
  const rt = runtime();
  const timers = new FakeTimers(rt.clock);
  const { jobs, jobId, recipeHash } = await prepared(rt, {
    timers: timers.api,
    approvalTtlMs: 150_000,
  });
  let convertStartedResolve!: () => void;
  const convertStarted = new Promise<void>((done) => {
    convertStartedResolve = done;
  });
  let releaseConvert!: () => void;
  const releaseConvertPromise = new Promise<void>((done) => {
    releaseConvert = done;
  });
  rt.setConvert(async (source, workDir, expectedHash) => {
    rt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    convertStartedResolve();
    await releaseConvertPromise;
    const output = join(workDir, "approval-expired-candidate.mkv");
    rt.fs.addFile(output, Buffer.from("approval-expired-candidate"));
    return {
      output,
      outputHash: await rt.fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  });
  const running = jobs.run(jobId);
  await convertStarted;
  const initialExpires = rt.state.jobs.get(jobId)?.lease_expires;
  await timers.advance(DV_LEASE_TTL_MS / 3);
  assert.equal(rt.state.queryLog.filter((entry) => entry.sql.startsWith(RENEW_PREFIX)).length, 0);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, initialExpires);
  assert.equal(timers.size, 0);
  releaseConvert();
  await rejects(running, "DV_APPROVAL_EXPIRED");
  const failed = await jobs.status(jobId);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "DV_APPROVAL_EXPIRED");
  assert.equal(failed.approval, null);
  assert.equal(failed.approvalValid, false);
  assert.equal(failed.approvalStatus, "DV_APPROVAL_REQUIRED");
  assert.equal(rt.state.jobs.get(jobId)?.lease_token, null);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, null);
  assert.equal(rt.state.jobs.get(jobId)?.candidate_path, null);
  assert.equal(timers.size, 0);
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  assert.equal((await jobs.approve(jobId, recipeHash)).state, "approved");

  const boundaryRt = runtime();
  const boundaryTimers = new FakeTimers(boundaryRt.clock);
  const boundary = await prepared(boundaryRt, {
    timers: boundaryTimers.api,
    approvalTtlMs: 150_000,
  });
  boundaryRt.setConvert(async (source, workDir, expectedHash) => {
    boundaryRt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    boundaryRt.clock.now += 150_001;
    const output = join(workDir, "boundary-candidate.mkv");
    boundaryRt.fs.addFile(output, Buffer.from("boundary-candidate"));
    return {
      output,
      outputHash: await boundaryRt.fs.hash(output),
      inspection: {
        profile: "8.1",
        layer: "none",
        sourceHash: expectedHash,
        eligible: false,
        losses: [],
        tools: { ...TOOLS },
      },
    };
  });
  await rejects(boundary.jobs.run(boundary.jobId), "DV_APPROVAL_EXPIRED");
  const boundaryFailed = await boundary.jobs.status(boundary.jobId);
  assert.equal(boundaryFailed.state, "failed");
  assert.equal(boundaryFailed.error, "DV_APPROVAL_EXPIRED");
  assert.equal(boundaryFailed.approval, null);
  assert.equal(boundaryFailed.verifiedAt, null);
  assert.equal(boundaryRt.state.jobs.get(boundary.jobId)?.lease_token, null);
  assert.equal(boundaryRt.state.jobs.get(boundary.jobId)?.lease_expires, null);
  assert.equal(boundaryTimers.size, 0);
  assert.equal(boundaryRt.calls.convert.length, 1);
  assert.equal(boundaryRt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
});

test("approval expiry during long verify renewal quarantines and clears approval", async () => {
  const rt = runtime();
  const timers = new FakeTimers(rt.clock);
  const { jobs, jobId } = await prepared(rt, {
    timers: timers.api,
    approvalTtlMs: 300_000,
  });
  const converted = await jobs.run(jobId);
  assert.equal(converted.state, "converted");
  assert.equal(timers.size, 0);
  const candidate = converted.candidatePath;
  assert.ok(candidate);
  const candidateBytes = Buffer.from(rt.fs.files.get(candidate) ?? []);
  let verifyStartedResolve!: () => void;
  const verifyStarted = new Promise<void>((done) => {
    verifyStartedResolve = done;
  });
  let releaseVerify!: () => void;
  const releaseVerifyPromise = new Promise<void>((done) => {
    releaseVerify = done;
  });
  rt.setVerify(async (source, candidatePath, workDir) => {
    verifyStartedResolve();
    await releaseVerifyPromise;
    return rt.defaultVerify(source, candidatePath, workDir);
  });
  const verifying = jobs.verify(jobId);
  await verifyStarted;
  const start = rt.clock.now;
  await timers.advance(DV_LEASE_TTL_MS / 3);
  assert.equal(rt.state.queryLog.filter((entry) => entry.sql.startsWith(RENEW_PREFIX)).length, 1);
  assert.equal(
    rt.state.jobs.get(jobId)?.lease_expires,
    new Date(start + DV_LEASE_TTL_MS + DV_LEASE_TTL_MS / 3).toISOString(),
  );
  await timers.advance(DV_LEASE_TTL_MS / 3);
  assert.equal(rt.state.queryLog.filter((entry) => entry.sql.startsWith(RENEW_PREFIX)).length, 1);
  assert.equal(
    rt.state.jobs.get(jobId)?.lease_expires,
    new Date(start + DV_LEASE_TTL_MS + DV_LEASE_TTL_MS / 3).toISOString(),
  );
  assert.equal(timers.size, 0);
  releaseVerify();
  await rejects(verifying, "DV_APPROVAL_EXPIRED");
  const quarantined = await jobs.status(jobId);
  assert.equal(quarantined.state, "quarantined");
  assert.equal(quarantined.error, "DV_APPROVAL_EXPIRED");
  assert.equal(quarantined.approval, null);
  assert.equal(quarantined.approvalValid, false);
  assert.equal(quarantined.approvalStatus, "DV_APPROVAL_REQUIRED");
  assert.equal(quarantined.verification?.verified, false);
  assert.ok(quarantined.verification?.issues.includes("DV_APPROVAL_EXPIRED"));
  assert.equal(rt.state.jobs.get(jobId)?.lease_token, null);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, null);
  assert.ok(rt.fs.files.get(candidate)?.equals(candidateBytes));
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
  assert.equal(timers.size, 0);
});

test("transient renewal failure retries, then conversion failure settles and clears timer", async () => {
  const rt = runtime();
  const timers = new FakeTimers(rt.clock);
  const { jobs, jobId } = await prepared(rt, { timers: timers.api });
  let convertStartedResolve!: () => void;
  const convertStarted = new Promise<void>((done) => {
    convertStartedResolve = done;
  });
  let failConvert!: () => void;
  const failConvertPromise = new Promise<void>((_, reject) => {
    failConvert = () => reject(Error("synthetic conversion failure"));
  });
  rt.setConvert(async (source, workDir, expectedHash) => {
    rt.calls.convert.push({ source, workDir: resolve(workDir), expectedHash });
    convertStartedResolve();
    await failConvertPromise;
    throw Error("unreachable");
  });
  const running = jobs.run(jobId);
  await convertStarted;
  const initialExpires = rt.state.jobs.get(jobId)?.lease_expires;
  let failedOnce = false;
  rt.state.beforeQuery = (sql) => {
    if (!sql.startsWith(RENEW_PREFIX) || failedOnce) return;
    failedOnce = true;
    throw Error("synthetic transient renewal failure");
  };
  await timers.advance(DV_LEASE_TTL_MS / 3);
  assert.equal(failedOnce, true);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, initialExpires);
  assert.equal(timers.size, 1);
  await timers.advance(DV_LEASE_TTL_MS / 3);
  assert.equal(
    rt.state.jobs.get(jobId)?.lease_expires,
    new Date(rt.clock.now + DV_LEASE_TTL_MS).toISOString(),
  );
  assert.equal(timers.size, 1);
  failConvert();
  await rejects(running, "DV_CONVERT_FAILED");
  const failed = await jobs.status(jobId);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "DV_CONVERT_FAILED");
  assert.equal(failed.approvalValid, true);
  assert.equal(rt.state.jobs.get(jobId)?.lease_token, null);
  assert.equal(rt.state.jobs.get(jobId)?.lease_expires, null);
  assert.equal(timers.size, 0);
  assert.equal(rt.fs.files.get(SOURCE)?.equals(SOURCE_BYTES), true);
});

test("manual CLI dispatch exposes inspect propose approve run status verify restart", async () => {
  const rt = runtime();
  const jobs = rt.newJobs();
  await rejects(dvCommand(jobs, ["approve", "only-one"]), "DV_USAGE");
  await rejects(dvCommand(jobs, ["unknown"]), "DV_USAGE");
  const inspected = (await dvCommand(jobs, ["inspect", SOURCE])) as {
    action: string;
    recipeHash: string;
  };
  assert.equal(inspected.action, "propose-conversion");
  const proposed = (await dvCommand(jobs, ["propose", SOURCE])) as {
    job: { id: string; recipeHash: string };
  };
  assert.equal(proposed.job.recipeHash, inspected.recipeHash);
  const approved = (await dvCommand(jobs, ["approve", proposed.job.id, proposed.job.recipeHash])) as {
    state: string;
  };
  assert.equal(approved.state, "approved");
  assert.equal(
    ((await dvCommand(jobs, ["run", proposed.job.id])) as { state: string }).state,
    "converted",
  );
  assert.equal(
    ((await dvCommand(jobs, ["verify", proposed.job.id])) as { state: string }).state,
    "verified",
  );
  const status = (await dvCommand(jobs, ["status", proposed.job.id])) as { events: unknown[] };
  assert.ok(status.events.length >= 6);
  await rejects(dvCommand(jobs, ["restart", proposed.job.id]) as Promise<unknown>, "DV_STATE");
});

test("migration defines durable dv jobs, unique dedup key and events", async () => {
  const sql = (await readFile("migrations/0102_dv_jobs.sql", "utf8")).toLowerCase();
  assert.match(sql, /create table dv_jobs\(/);
  assert.match(sql, /dedup_key text not null unique/);
  assert.match(sql, /lease_token uuid/);
  assert.match(sql, /approval jsonb/);
  assert.match(sql, /create table dv_job_events\(/);
  for (const state of [
    "proposed",
    "approved",
    "running",
    "converted",
    "verifying",
    "verified",
    "quarantined",
    "failed",
    "interrupted",
  ])
    assert.ok(sql.includes(`'${state}'`));
});
