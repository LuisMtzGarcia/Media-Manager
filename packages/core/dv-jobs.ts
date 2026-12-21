import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { capacity, root as managedRoot, type Storage } from "./storage";
import type { State } from "./state";
import {
  loadDvEngine,
  loadDvVerify,
  type DvConversion,
  type DvEngine,
  type DvInspection,
  type DvVerification,
  type DvVerify,
} from "./dv-jobs-adapters";
import { contained, nodeDvFs, samePath, type DvFs, type DvStat } from "./dv-jobs-fs";
import {
  buildRecipe,
  canonicalJson,
  convertible,
  dedupKey,
  recipeHash,
  validateInspection,
  validateRecipe,
  validateVerification,
  type DvRecipe,
} from "./dv-jobs-recipe";

export const DV_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const DV_LEASE_TTL_MS = 10 * 60 * 1000;

export type DvState =
  | "proposed"
  | "approved"
  | "running"
  | "converted"
  | "verifying"
  | "verified"
  | "quarantined"
  | "failed"
  | "interrupted";

export type DvApproval = {
  recipeHash: string;
  sourceHash: string;
  losses: string[];
  tools: Record<string, string>;
  destination: string;
  approvedAt: string;
  expiresAt: string;
};

export type DvVerificationRecord = DvVerification & {
  checkedAt: string;
  recipeHash: string;
  tools: Record<string, string>;
  losses: string[];
  candidatePath: string | null;
  workDir: string | null;
  verifyWorkDir: string | null;
};

export type DvJob = {
  id: string;
  dedupKey: string;
  sourcePath: string;
  sourceHash: string;
  recipeHash: string;
  recipe: DvRecipe;
  state: DvState;
  profile: string;
  layer: string;
  eligible: boolean;
  losses: string[];
  tools: Record<string, string>;
  inspection: DvInspection;
  attempts: number;
  workDir: string | null;
  candidatePath: string | null;
  outputHash: string | null;
  verification: DvVerificationRecord | null;
  error: string | null;
  approval: DvApproval | null;
  approvedAt: string | null;
  verifiedAt: string | null;
  leaseToken: string | null;
  leaseExpires: string | null;
  created: string;
  changed: string;
};

type JobRow = {
  id: string;
  dedup_key: string;
  source_path: string;
  source_hash: string;
  recipe_hash: string;
  recipe: unknown;
  state: DvState;
  inspection: unknown;
  attempts: number | string;
  work_dir: string | null;
  candidate_path: string | null;
  output_hash: string | null;
  verification: unknown;
  error: string | null;
  approval: unknown;
  approved_at: unknown;
  verified_at: unknown;
  lease_token: string | null;
  lease_expires: unknown;
  created: unknown;
  changed: unknown;
};

type EventRow = {
  attempt: number | string;
  state: string;
  detail: unknown;
  happened: unknown;
};

type EventDetail = Record<string, unknown>;
type DvStorage = Pick<Storage, "verify" | "dir">;

export type DvJobsOptions = {
  engine?: DvEngine;
  verify?: DvVerify;
  fs?: DvFs;
  now?: () => number;
  root?: string;
  destination?: string;
  leaseTtlMs?: number;
  approvalTtlMs?: number;
  timers?: DvTimers;
};

export type DvTimers = {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CODE = /^[A-Z_]{3,40}$/;
const SETTLE_JOB = `update dv_jobs set state=$2,approval=$3,error=$4,work_dir=$5,candidate_path=$6,
  output_hash=$7,verification=$8,verified_at=$9,lease_token=$10,lease_expires=$11,changed=$12
  where id=$1 and state=$13 and lease_token=$14 returning *`;
const FINALIZE_JOB = `update dv_jobs set state=$2,approval=$3,error=$4,work_dir=$5,candidate_path=$6,
  output_hash=$7,verification=$8,verified_at=$9,lease_token=$10,lease_expires=$11,changed=$12
  where id=$1 and state=$13 and lease_token=$14 and lease_expires>$12 returning *`;
const RENEW_LEASE = `update dv_jobs set lease_expires=$3,changed=$4
  where id=$1 and state=$2 and lease_token=$5 and lease_expires>$4 returning *`;
const nodeTimers: DvTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
const INVALIDATING = new Set([
  "DV_APPROVAL_EXPIRED",
  "DV_APPROVAL_REQUIRED",
  "DV_APPROVAL_STALE",
  "DV_INSPECTION_INVALID",
  "DV_INSPECT_FAILED",
  "DV_LOSS_CHANGED",
  "DV_RECIPE_MISMATCH",
  "DV_SOURCE_CHANGED",
  "DV_SOURCE_HASH",
  "DV_SOURCE_UNSAFE",
  "DV_TOOL_CHANGED",
]);
const INVALIDATING_VERIFY = new Set([...INVALIDATING, "DV_OUTPUT_HASH", "DV_OUTPUT_UNSAFE"]);

function jsonValue<T>(value: unknown): T {
  if (typeof value === "string") return JSON.parse(value) as T;
  return structuredClone(value) as T;
}

function jsonOrNull<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  return jsonValue<T>(value);
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function parseApproval(value: unknown): DvApproval | null {
  if (value === null || value === undefined) return null;
  let raw: Record<string, unknown>;
  try {
    raw = jsonValue<Record<string, unknown>>(value);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (
    typeof raw.recipeHash !== "string" ||
    typeof raw.sourceHash !== "string" ||
    typeof raw.destination !== "string" ||
    typeof raw.approvedAt !== "string" ||
    typeof raw.expiresAt !== "string" ||
    !Array.isArray(raw.losses) ||
    !raw.losses.every((item) => typeof item === "string") ||
    !raw.tools ||
    typeof raw.tools !== "object" ||
    Array.isArray(raw.tools) ||
    !Object.values(raw.tools as Record<string, unknown>).every((item) => typeof item === "string")
  )
    return null;
  return {
    recipeHash: raw.recipeHash,
    sourceHash: raw.sourceHash,
    losses: [...(raw.losses as string[])],
    tools: { ...(raw.tools as Record<string, string>) },
    destination: raw.destination,
    approvedAt: raw.approvedAt,
    expiresAt: raw.expiresAt,
  };
}

function mapJob(row: JobRow): DvJob {
  const recipe = validateRecipe(jsonValue<unknown>(row.recipe));
  const inspection = validateInspection(jsonValue<unknown>(row.inspection));
  const attempts = Number(row.attempts ?? 0);
  return {
    id: String(row.id),
    dedupKey: String(row.dedup_key),
    sourcePath: String(row.source_path),
    sourceHash: String(row.source_hash),
    recipeHash: String(row.recipe_hash),
    recipe,
    state: row.state,
    profile: inspection.profile,
    layer: inspection.layer,
    eligible: inspection.eligible,
    losses: recipe.losses,
    tools: recipe.tools,
    inspection,
    attempts,
    workDir: row.work_dir ?? null,
    candidatePath: row.candidate_path ?? null,
    outputHash: row.output_hash ?? null,
    verification: jsonOrNull<DvVerificationRecord>(row.verification),
    error: row.error ?? null,
    approval: parseApproval(row.approval),
    approvedAt: isoOrNull(row.approved_at),
    verifiedAt: isoOrNull(row.verified_at),
    leaseToken: row.lease_token ?? null,
    leaseExpires: isoOrNull(row.lease_expires),
    created: isoOrNull(row.created) ?? "",
    changed: isoOrNull(row.changed) ?? "",
  };
}

function safeCode(error: unknown, fallback: string) {
  if (error instanceof Error && /^DV_/.test(error.message) && SAFE_CODE.test(error.message))
    return error.message;
  if (error instanceof Error && SAFE_CODE.test(error.message) && !/^DV_/.test(error.message)) {
    // Keep existing storage/space codes, never arbitrary adapter text.
    if (
      ["LOW_SPACE", "VOLUME_OFFLINE", "CHECKSUM", "UNSAFE_PATH", "UNSAFE_FILE"].includes(error.message)
    )
      return error.message;
  }
  return fallback;
}

type LeaseRenewal =
  | { status: "renewed"; leaseExpires: string }
  | { status: "lost" }
  | { status: "invalid"; problem: string };

class LeaseHeartbeat {
  private stopped = false;
  private timer: unknown = null;
  private inFlight: Promise<void> | null = null;
  private loss: string | null = null;
  private confirmedExpires: number;

  constructor(
    private readonly options: {
      intervalMs: number;
      leaseExpires: string | null;
      now: () => number;
      timers: DvTimers;
      renew: () => Promise<LeaseRenewal>;
    },
  ) {
    const parsed = options.leaseExpires ? Date.parse(options.leaseExpires) : NaN;
    this.confirmedExpires = Number.isFinite(parsed) ? parsed : -Infinity;
  }

  get lossCode() {
    return this.loss;
  }

  start() {
    this.schedule();
  }

  assertHeld() {
    const loss = this.loss;
    if (loss) throw Error(loss);
  }

  async stop() {
    this.stopped = true;
    if (this.timer !== null) {
      this.options.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) await this.inFlight;
  }

  private schedule() {
    if (this.stopped || this.timer !== null || this.inFlight) return;
    this.timer = this.options.timers.setTimeout(() => {
      this.timer = null;
      this.tick();
    }, this.options.intervalMs);
  }

  private tick() {
    if (this.stopped || this.inFlight) return;
    let run: Promise<void>;
    run = this.renewOnce()
      .catch(() => {})
      .finally(() => {
        if (this.inFlight === run) this.inFlight = null;
        if (!this.stopped) this.schedule();
      });
    this.inFlight = run;
  }

  private async renewOnce() {
    if (this.stopped) return;
    if (this.options.now() >= this.confirmedExpires) {
      this.lose("DV_LEASE_LOST");
      return;
    }
    try {
      const result = await this.options.renew();
      if (this.stopped) return;
      if (result.status === "lost") {
        this.lose("DV_LEASE_LOST");
        return;
      }
      if (result.status === "invalid") {
        this.lose(result.problem);
        return;
      }
      const next = Date.parse(result.leaseExpires);
      if (!Number.isFinite(next)) {
        this.lose("DV_LEASE_LOST");
        return;
      }
      this.confirmedExpires = next;
    } catch {
      if (!this.stopped && this.options.now() >= this.confirmedExpires) this.lose("DV_LEASE_LOST");
    }
  }

  private lose(code: string) {
    if (!this.stopped && !this.loss) this.loss = code;
    this.stopped = true;
    if (this.timer !== null) {
      this.options.timers.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export class DvJobs {
  private engine?: DvEngine;
  private verifier?: DvVerify;
  private readonly fs: DvFs;
  private readonly nowFn: () => number;
  private readonly root: string;
  private readonly destination: string;
  private readonly leaseTtlMs: number;
  private readonly approvalTtlMs: number;
  private readonly timers: DvTimers;
  private readonly leaseRenewMs: number;

  constructor(
    private readonly state: State,
    private readonly storage: DvStorage,
    options: DvJobsOptions = {},
  ) {
    this.engine = options.engine;
    this.verifier = options.verify;
    this.fs = options.fs ?? nodeDvFs;
    this.nowFn = options.now ?? Date.now;
    this.root = options.root ?? managedRoot;
    this.destination = options.destination ?? join(options.root ?? managedRoot, "Processing", "DV");
    this.leaseTtlMs = options.leaseTtlMs ?? DV_LEASE_TTL_MS;
    this.approvalTtlMs = options.approvalTtlMs ?? DV_APPROVAL_TTL_MS;
    this.timers = options.timers ?? nodeTimers;
    this.leaseRenewMs = Math.max(1, Math.floor(this.leaseTtlMs / 3));
  }

  private startLeaseHeartbeat(job: DvJob, state: "running" | "verifying", leaseToken: string) {
    const heartbeat = new LeaseHeartbeat({
      intervalMs: this.leaseRenewMs,
      leaseExpires: job.leaseExpires,
      now: this.nowFn,
      timers: this.timers,
      renew: () => this.renewLease(job, state, leaseToken),
    });
    heartbeat.start();
    return heartbeat;
  }

  private async renewLease(
    job: DvJob,
    state: "running" | "verifying",
    leaseToken: string,
  ): Promise<LeaseRenewal> {
    const nowMs = this.nowFn();
    const now = new Date(nowMs).toISOString();
    const leaseExpires = new Date(nowMs + this.leaseTtlMs).toISOString();
    return this.state.tx(async (db): Promise<LeaseRenewal> => {
      const current = await this.lockJob(db, job.id);
      if (!current) return { status: "lost" };
      const row = mapJob(current);
      if (row.state !== state || row.leaseToken !== leaseToken) return { status: "lost" };
      const expires = row.leaseExpires ? Date.parse(row.leaseExpires) : NaN;
      if (!Number.isFinite(expires) || expires <= nowMs) return { status: "lost" };
      const problem = this.approvalProblem(row);
      if (problem) return { status: "invalid", problem };
      const updated = await db.query(RENEW_LEASE, [row.id, state, leaseExpires, now, leaseToken]);
      if (!updated.rowCount) return { status: "lost" };
      const next = mapJob(updated.rows[0] as unknown as JobRow);
      return { status: "renewed", leaseExpires: next.leaseExpires ?? leaseExpires };
    });
  }

  private nowIso() {
    return new Date(this.nowFn()).toISOString();
  }

  private async engineAdapter() {
    if (!this.engine) this.engine = await loadDvEngine();
    return this.engine;
  }

  private async verifyAdapter() {
    if (!this.verifier) this.verifier = await loadDvVerify();
    return this.verifier;
  }

  private isManagedSource(path: string) {
    if (!contained(this.root, path)) return false;
    if (samePath(this.destination, path) || contained(this.destination, path)) return false;
    return true;
  }

  private async sourceInfo(source: string) {
    if (typeof source !== "string" || !source.trim()) throw Error("DV_SOURCE_UNSAFE");
    const path = resolve(source);
    const usage = await this.storage.verify();
    if (!this.isManagedSource(path)) throw Error("DV_SOURCE_UNSAFE");
    let stat: DvStat;
    try {
      stat = await this.fs.lstat(path);
    } catch {
      throw Error("DV_SOURCE_UNSAFE");
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0)
      throw Error("DV_SOURCE_UNSAFE");
    let real: string;
    try {
      real = await this.fs.realpath(path);
    } catch {
      throw Error("DV_SOURCE_UNSAFE");
    }
    if (!samePath(path, real) || !this.isManagedSource(real)) throw Error("DV_SOURCE_UNSAFE");
    capacity(usage.free, stat.size * 2);
    const hash = await this.fs.hash(path);
    if (!HASH.test(hash)) throw Error("DV_SOURCE_HASH");
    return { path, bytes: stat.size, hash };
  }

  private async newWorkDir(scope: string, sourceBytes: number) {
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(scope)) throw Error("DV_WORKDIR_FAILED");
    const usage = await this.storage.verify();
    capacity(usage.free, sourceBytes * 2);
    const base = await this.storage.dir(["Processing", "DV", scope], true);
    if (!contained(this.destination, base) && !samePath(this.destination, base))
      throw Error("DV_WORKDIR_FAILED");
    for (let tries = 0; tries < 5; tries++) {
      const dir = join(base, randomUUID());
      try {
        await this.fs.mkdir(dir);
      } catch (error) {
        if ((error as { code?: string }).code === "EEXIST") continue;
        throw Error("DV_WORKDIR_FAILED");
      }
      const stat = await this.fs.lstat(dir).catch(() => null);
      const real = await this.fs.realpath(dir).catch(() => "");
      const entries = await this.fs.readdir(dir).catch(() => null);
      if (
        !stat?.isDirectory() ||
        stat.isSymbolicLink() ||
        !samePath(dir, real) ||
        !contained(base, dir) ||
        !entries ||
        entries.length !== 0
      )
        throw Error("DV_WORKDIR_FAILED");
      await this.storage.verify();
      return dir;
    }
    throw Error("DV_WORKDIR_FAILED");
  }

  private async inspectWith(
    engine: DvEngine,
    sourcePath: string,
    expectedHash: string,
    workDir: string,
  ) {
    let raw: unknown;
    try {
      raw = await engine.inspectDv(sourcePath, workDir);
    } catch (error) {
      throw Error(safeCode(error, "DV_INSPECT_FAILED"));
    }
    return validateInspection(raw, expectedHash);
  }

  private async inspectSource(source: string, scope: string) {
    const info = await this.sourceInfo(source);
    const engine = await this.engineAdapter();
    const workDir = await this.newWorkDir(scope, info.bytes);
    const inspection = await this.inspectWith(engine, info.path, info.hash, workDir);
    const after = await this.sourceInfo(info.path);
    if (after.hash !== info.hash) throw Error("DV_SOURCE_CHANGED");
    return { info, inspection, convertible: convertible(inspection), workDir };
  }

  async inspect(source: string) {
    const { inspection, convertible: canConvert, workDir } = await this.inspectSource(source, "inspect");
    if (!canConvert) {
      const preserve = ["none", "5", "8.1"].includes(inspection.profile);
      return {
        action: preserve ? "preserve" : "hold",
        convertible: false,
        reason: "DV_NOT_ELIGIBLE",
        inspection,
        workDir,
      };
    }
    const recipe = buildRecipe(inspection, this.destination);
    return {
      action: "propose-conversion",
      convertible: true,
      inspection,
      recipe,
      recipeHash: recipeHash(recipe),
      dedupKey: dedupKey(recipe),
      workDir,
    };
  }

  async propose(source: string) {
    const { info, inspection, convertible: canConvert } = await this.inspectSource(source, "propose");
    if (!canConvert) throw Error("DV_NOT_ELIGIBLE");
    const recipe = buildRecipe(inspection, this.destination);
    const hash = recipeHash(recipe);
    const dedup = dedupKey(recipe);
    const now = this.nowIso();
    const result = await this.state.tx(async (db) => {
      const inserted = await db.query(
        `insert into dv_jobs(dedup_key,source_path,source_hash,recipe_hash,recipe,state,profile,layer,
          eligible,losses,tools,inspection,created,changed)
         values($1,$2,$3,$4,$5,'proposed',$6,$7,$8,$9,$10,$11,$12,$12)
         on conflict(dedup_key) do nothing returning *`,
        [
          dedup,
          info.path,
          info.hash,
          hash,
          JSON.stringify(recipe),
          inspection.profile,
          inspection.layer,
          inspection.eligible,
          JSON.stringify(recipe.losses),
          JSON.stringify(recipe.tools),
          JSON.stringify(inspection),
          now,
        ],
      );
      let row = inserted.rows[0] as unknown as JobRow | undefined;
      let deduplicated = false;
      if (!row) {
        const existing = await db.query("select * from dv_jobs where dedup_key=$1", [dedup]);
        row = existing.rows[0] as unknown as JobRow | undefined;
        deduplicated = true;
      }
      if (!row) throw Error("DV_STATE");
      if (!deduplicated)
        await this.addEvent(db, String(row.id), 0, "proposed", {
          recipeHash: hash,
          dedupKey: dedup,
          sourceHash: info.hash,
          losses: recipe.losses,
          tools: recipe.tools,
          destination: recipe.destination,
        });
      return { deduplicated, job: mapJob(row) };
    });
    return { deduplicated: result.deduplicated, job: this.view(result.job) };
  }

  private approvalProblem(job: DvJob): string | null {
    const approval = job.approval;
    if (!approval) return "DV_APPROVAL_REQUIRED";
    let recipe: DvRecipe;
    try {
      recipe = validateRecipe(job.recipe);
    } catch {
      return "DV_RECIPE_MISMATCH";
    }
    if (
      recipeHash(recipe) !== job.recipeHash ||
      approval.recipeHash !== job.recipeHash ||
      recipe.sourceHash !== job.sourceHash ||
      approval.sourceHash !== job.sourceHash
    )
      return "DV_RECIPE_MISMATCH";
    if (
      canonicalJson(approval.losses) !== canonicalJson(recipe.losses) ||
      canonicalJson(approval.tools) !== canonicalJson(recipe.tools) ||
      approval.destination !== recipe.destination
    )
      return "DV_APPROVAL_STALE";
    if (recipe.destination !== this.destination) return "DV_APPROVAL_STALE";
    const approved = Date.parse(approval.approvedAt);
    const expires = Date.parse(approval.expiresAt);
    if (!Number.isFinite(approved) || !Number.isFinite(expires) || expires <= approved)
      return "DV_APPROVAL_EXPIRED";
    if (this.nowFn() >= expires) return "DV_APPROVAL_EXPIRED";
    return null;
  }

  async approve(jobId: string, exactRecipeHash: string) {
    if (!UUID.test(jobId)) throw Error("DV_NOT_FOUND");
    const initial = await this.readJob(jobId);
    const allowed = ["proposed", "approved", "failed", "interrupted", "quarantined"];
    if (!allowed.includes(initial.state))
      throw Error(["running", "verifying"].includes(initial.state) ? "DV_BUSY" : "DV_STATE");
    let stored: DvRecipe;
    try {
      stored = validateRecipe(initial.recipe);
    } catch {
      throw Error("DV_RECIPE_MISMATCH");
    }
    if (
      recipeHash(stored) !== initial.recipeHash ||
      initial.recipeHash !== exactRecipeHash ||
      stored.sourceHash !== initial.sourceHash ||
      stored.destination !== this.destination
    )
      throw Error("DV_RECIPE_MISMATCH");
    const info = await this.sourceInfo(initial.sourcePath);
    if (info.hash !== initial.sourceHash) throw Error("DV_SOURCE_CHANGED");
    const now = this.nowIso();
    const approval: DvApproval = {
      recipeHash: initial.recipeHash,
      sourceHash: initial.sourceHash,
      losses: stored.losses,
      tools: stored.tools,
      destination: stored.destination,
      approvedAt: now,
      expiresAt: new Date(this.nowFn() + this.approvalTtlMs).toISOString(),
    };
    return this.state.tx(async (db) => {
      const current = await this.lockJob(db, jobId);
      if (!current) throw Error("DV_NOT_FOUND");
      const job = mapJob(current);
      if (!allowed.includes(job.state))
        throw Error(["running", "verifying"].includes(job.state) ? "DV_BUSY" : "DV_STATE");
      if (
        job.recipeHash !== initial.recipeHash ||
        job.sourceHash !== initial.sourceHash ||
        recipeHash(validateRecipe(job.recipe)) !== job.recipeHash ||
        exactRecipeHash !== job.recipeHash
      )
        throw Error("DV_RECIPE_MISMATCH");
      const updated = await db.query(
        `update dv_jobs set state='approved',approval=$2,approved_at=$3,error=null,work_dir=null,
          candidate_path=null,output_hash=null,verification=null,verified_at=null,changed=$3
         where id=$1 returning *`,
        [job.id, JSON.stringify(approval), now],
      );
      if (!updated.rowCount) throw Error("DV_STATE");
      const approved = mapJob(updated.rows[0] as unknown as JobRow);
      await this.addEvent(db, job.id, job.attempts, "approved", {
        recipeHash: approval.recipeHash,
        sourceHash: approval.sourceHash,
        losses: approval.losses,
        tools: approval.tools,
        destination: approval.destination,
        approvedAt: approval.approvedAt,
        expiresAt: approval.expiresAt,
      });
      return this.view(approved);
    });
  }

  async run(jobId: string) {
    if (!UUID.test(jobId)) throw Error("DV_NOT_FOUND");
    const engine = await this.engineAdapter();
    const claim = await this.state.tx(async (db): Promise<{ job: DvJob; duplicate: boolean }> => {
      const current = await this.lockJob(db, jobId);
      if (!current) throw Error("DV_NOT_FOUND");
      const job = mapJob(current);
      if (job.state === "verified") {
        const problem = this.approvalProblem(job);
        if (problem) throw Error(problem);
        return { job, duplicate: true };
      }
      if (job.state === "running" || job.state === "verifying") {
        const active = job.leaseExpires ? Date.parse(job.leaseExpires) > this.nowFn() : false;
        throw Error(active ? "DV_BUSY" : "DV_STALE_RUN");
      }
      if (job.state !== "approved") throw Error("DV_STATE");
      const problem = this.approvalProblem(job);
      if (problem) throw Error(problem);
      const verified = await db.query(
        "select * from dv_jobs where dedup_key=$1 and state='verified' limit 1",
        [job.dedupKey],
      );
      const existing = verified.rows[0] as unknown as JobRow | undefined;
      if (existing && String(existing.id) !== job.id) {
        const found = mapJob(existing);
        const duplicateProblem = this.approvalProblem(found);
        if (duplicateProblem) throw Error(duplicateProblem);
        return { job: found, duplicate: true };
      }
      const leaseToken = randomUUID();
      const leaseExpires = new Date(this.nowFn() + this.leaseTtlMs).toISOString();
      const changed = this.nowIso();
      const updated = await db.query(
        `update dv_jobs set state='running',attempts=attempts+1,lease_token=$2,lease_expires=$3,
          work_dir=null,candidate_path=null,output_hash=null,verification=null,verified_at=null,
          error=null,changed=$4 where id=$1 and state='approved' returning *`,
        [job.id, leaseToken, leaseExpires, changed],
      );
      if (!updated.rowCount) throw Error("DV_BUSY");
      const claimed = mapJob(updated.rows[0] as unknown as JobRow);
      await this.addEvent(db, claimed.id, claimed.attempts, "running", {
        priorState: job.state,
        leaseExpires,
        approvalRecipeHash: job.approval?.recipeHash ?? null,
      });
      return { job: claimed, duplicate: false };
    });
    if (claim.duplicate) {
      await this.assertVerifiedCandidate(claim.job);
      return this.view(claim.job);
    }
    const claimed = claim.job;
    const leaseToken = claimed.leaseToken ?? "";
    const heartbeat = this.startLeaseHeartbeat(claimed, "running", leaseToken);
    let candidatePath: string | null = null;
    let candidateHash: string | null = null;
    let lastWorkDir: string | null = null;
    try {
      heartbeat.assertHeld();
      const info = await this.sourceInfo(claimed.sourcePath);
      heartbeat.assertHeld();
      if (info.hash !== claimed.sourceHash) throw Error("DV_SOURCE_CHANGED");
      const inspectDir = await this.newWorkDir(claimed.id, info.bytes);
      heartbeat.assertHeld();
      lastWorkDir = inspectDir;
      await this.setWorkDir(claimed, leaseToken, inspectDir);
      heartbeat.assertHeld();
      const inspection = await this.inspectWith(
        engine,
        claimed.sourcePath,
        claimed.sourceHash,
        inspectDir,
      );
      heartbeat.assertHeld();
      this.compareFresh(claimed, buildRecipe(inspection, this.destination));
      const afterInspect = await this.sourceInfo(claimed.sourcePath);
      heartbeat.assertHeld();
      if (afterInspect.hash !== claimed.sourceHash) throw Error("DV_SOURCE_CHANGED");
      const convertDir = await this.newWorkDir(claimed.id, info.bytes);
      heartbeat.assertHeld();
      lastWorkDir = convertDir;
      await this.setWorkDir(claimed, leaseToken, convertDir);
      heartbeat.assertHeld();
      let result: DvConversion;
      try {
        result = await engine.convertDv(claimed.sourcePath, convertDir, claimed.sourceHash);
      } catch (error) {
        throw Error(safeCode(error, "DV_CONVERT_FAILED"));
      }
      heartbeat.assertHeld();
      if (!result || typeof result !== "object" || typeof result.output !== "string")
        throw Error("DV_OUTPUT_UNSAFE");
      if (typeof result.outputHash !== "string" || !HASH.test(result.outputHash))
        throw Error("DV_OUTPUT_HASH");
      const candidate = resolve(result.output);
      if (!contained(convertDir, candidate) || !contained(this.root, candidate))
        throw Error("DV_OUTPUT_UNSAFE");
      let stat: DvStat;
      try {
        stat = await this.fs.lstat(candidate);
      } catch {
        throw Error("DV_OUTPUT_UNSAFE");
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0)
        throw Error("DV_OUTPUT_UNSAFE");
      const real = await this.fs.realpath(candidate).catch(() => "");
      if (!samePath(candidate, real) || !contained(convertDir, real)) throw Error("DV_OUTPUT_UNSAFE");
      const outputHash = await this.fs.hash(candidate);
      heartbeat.assertHeld();
      if (outputHash !== result.outputHash || outputHash === claimed.sourceHash)
        throw Error("DV_OUTPUT_HASH");
      const candidateInspection = validateInspection(result.inspection);
      if (
        candidateInspection.sourceHash !== claimed.sourceHash &&
        candidateInspection.sourceHash !== outputHash
      )
        throw Error("DV_OUTPUT_HASH");
      candidatePath = candidate;
      candidateHash = outputHash;
      const afterConvert = await this.sourceInfo(claimed.sourcePath);
      heartbeat.assertHeld();
      if (afterConvert.hash !== claimed.sourceHash) throw Error("DV_SOURCE_CHANGED");
      await heartbeat.stop();
      heartbeat.assertHeld();
      const converted = await this.state.tx(async (db) => {
        const nowMs = this.nowFn();
        const now = new Date(nowMs).toISOString();
        const current = await this.lockJob(db, claimed.id);
        if (!current) throw Error("DV_LEASE_LOST");
        const job = mapJob(current);
        if (job.state !== "running" || job.leaseToken !== leaseToken) throw Error("DV_LEASE_LOST");
        const expires = job.leaseExpires ? Date.parse(job.leaseExpires) : NaN;
        if (!Number.isFinite(expires) || expires <= nowMs) throw Error("DV_LEASE_LOST");
        const problem = this.approvalProblem(job);
        if (problem) throw Error(problem);
        const updated = await db.query(FINALIZE_JOB, [
          claimed.id,
          "converted",
          job.approval ? JSON.stringify(job.approval) : null,
          null,
          convertDir,
          candidate,
          outputHash,
          null,
          null,
          null,
          null,
          now,
          "running",
          leaseToken,
        ]);
        if (!updated.rowCount) throw Error("DV_LEASE_LOST");
        const row = mapJob(updated.rows[0] as unknown as JobRow);
        await this.addEvent(db, claimed.id, claimed.attempts, "converted", {
          attempt: claimed.attempts,
          candidatePath: candidate,
          outputHash,
          sourceHash: claimed.sourceHash,
          workDir: convertDir,
          candidateProfile: candidateInspection.profile,
          candidateLayer: candidateInspection.layer,
        });
        return row;
      });
      return this.view(converted);
    } catch (error) {
      const approvalIssue = this.approvalProblem(claimed);
      const code = heartbeat.lossCode ?? approvalIssue ?? safeCode(error, "DV_RUN_FAILED");
      await heartbeat.stop();
      const clearApproval = INVALIDATING.has(code) || approvalIssue !== null;
      await this.failClaim(claimed, leaseToken, code, clearApproval, {
        candidatePath,
        candidateHash,
        workDir: lastWorkDir,
      });
      throw Error(code);
    } finally {
      await heartbeat.stop();
    }
  }

  async verify(jobId: string) {
    if (!UUID.test(jobId)) throw Error("DV_NOT_FOUND");
    const engine = await this.engineAdapter();
    const verifier = await this.verifyAdapter();
    const claim = await this.state.tx(async (db): Promise<{ job: DvJob } | { invalid: string }> => {
      const current = await this.lockJob(db, jobId);
      if (!current) throw Error("DV_NOT_FOUND");
      const job = mapJob(current);
      if (job.state === "verifying") {
        const active = job.leaseExpires ? Date.parse(job.leaseExpires) > this.nowFn() : false;
        throw Error(active ? "DV_BUSY" : "DV_STALE_RUN");
      }
      if (job.state !== "converted" && job.state !== "verified") throw Error("DV_STATE");
      const problem = this.approvalProblem(job);
      if (problem) {
        const now = this.nowIso();
        await db.query(
          `update dv_jobs set state='quarantined',approval=null,error=$2,lease_token=null,
            lease_expires=null,changed=$3 where id=$1 returning *`,
          [job.id, problem, now],
        );
        await this.addEvent(db, job.id, job.attempts, "quarantined", {
          code: problem,
          priorState: job.state,
          attempt: job.attempts,
          invalidated: true,
        });
        return { invalid: problem };
      }
      const leaseToken = randomUUID();
      const leaseExpires = new Date(this.nowFn() + this.leaseTtlMs).toISOString();
      const now = this.nowIso();
      const updated = await db.query(
        `update dv_jobs set state='verifying',lease_token=$2,lease_expires=$3,changed=$4
         where id=$1 and state=$5 returning *`,
        [job.id, leaseToken, leaseExpires, now, job.state],
      );
      if (!updated.rowCount) throw Error("DV_BUSY");
      const claimed = mapJob(updated.rows[0] as unknown as JobRow);
      await this.addEvent(db, claimed.id, claimed.attempts, "verifying", {
        attempt: claimed.attempts,
        approvalRecipeHash: claimed.approval?.recipeHash ?? null,
        leaseExpires,
      });
      return { job: claimed };
    });
    if ("invalid" in claim) throw Error(claim.invalid);
    const claimed = claim.job;
    const leaseToken = claimed.leaseToken ?? "";
    const convertWorkDir = claimed.workDir;
    const heartbeat = this.startLeaseHeartbeat(claimed, "verifying", leaseToken);
    let verifyWorkDir: string | null = null;
    let outcome:
      | { state: "verified"; record: DvVerificationRecord }
      | { state: "quarantined"; record: DvVerificationRecord; code: string; clear: boolean };
    try {
      heartbeat.assertHeld();
      if (!claimed.candidatePath || !claimed.outputHash || !convertWorkDir)
        throw Error("DV_OUTPUT_UNSAFE");
      const info = await this.sourceInfo(claimed.sourcePath);
      heartbeat.assertHeld();
      if (info.hash !== claimed.sourceHash) throw Error("DV_SOURCE_CHANGED");
      const storedRecipe = validateRecipe(claimed.recipe);
      if (
        recipeHash(storedRecipe) !== claimed.recipeHash ||
        storedRecipe.destination !== this.destination
      )
        throw Error("DV_RECIPE_MISMATCH");
      const inspectDir = await this.newWorkDir(claimed.id, info.bytes);
      heartbeat.assertHeld();
      const freshInspection = await this.inspectWith(
        engine,
        claimed.sourcePath,
        claimed.sourceHash,
        inspectDir,
      );
      heartbeat.assertHeld();
      this.compareFresh(claimed, buildRecipe(freshInspection, this.destination));
      const afterInspect = await this.sourceInfo(claimed.sourcePath);
      heartbeat.assertHeld();
      if (afterInspect.hash !== claimed.sourceHash) throw Error("DV_SOURCE_CHANGED");
      const candidate = resolve(claimed.candidatePath);
      if (!contained(convertWorkDir, candidate) || !contained(this.root, candidate))
        throw Error("DV_OUTPUT_UNSAFE");
      let stat: DvStat;
      try {
        stat = await this.fs.lstat(candidate);
      } catch {
        throw Error("DV_OUTPUT_UNSAFE");
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0)
        throw Error("DV_OUTPUT_UNSAFE");
      const real = await this.fs.realpath(candidate).catch(() => "");
      if (!samePath(candidate, real) || !contained(convertWorkDir, real))
        throw Error("DV_OUTPUT_UNSAFE");
      const beforeHash = await this.fs.hash(candidate);
      heartbeat.assertHeld();
      if (beforeHash !== claimed.outputHash) throw Error("DV_OUTPUT_HASH");
      verifyWorkDir = await this.newWorkDir(claimed.id, info.bytes);
      heartbeat.assertHeld();
      let rawResult: unknown;
      try {
        rawResult = await verifier.verifyDv(claimed.sourcePath, candidate, verifyWorkDir);
      } catch (error) {
        throw Error(safeCode(error, "DV_VERIFY_ERROR"));
      }
      heartbeat.assertHeld();
      const result = validateVerification(rawResult);
      const afterSource = await this.sourceInfo(claimed.sourcePath);
      heartbeat.assertHeld();
      if (afterSource.hash !== claimed.sourceHash) throw Error("DV_SOURCE_CHANGED");
      const afterCandidate = await this.fs.hash(candidate);
      heartbeat.assertHeld();
      if (afterCandidate !== claimed.outputHash) throw Error("DV_OUTPUT_HASH");
      const issues = [...result.issues];
      if (result.sourceHash !== claimed.sourceHash) issues.push("SOURCE_HASH_MISMATCH");
      if (result.outputHash !== claimed.outputHash) issues.push("OUTPUT_HASH_MISMATCH");
      const passed =
        result.verified === true &&
        issues.length === 0 &&
        result.sourceHash === claimed.sourceHash &&
        result.outputHash === claimed.outputHash;
      const checkedAt = this.nowIso();
      const record: DvVerificationRecord = {
        verified: passed,
        issues,
        sourceHash: claimed.sourceHash,
        outputHash: claimed.outputHash,
        checkedAt,
        recipeHash: claimed.recipeHash,
        tools: storedRecipe.tools,
        losses: storedRecipe.losses,
        candidatePath: candidate,
        workDir: convertWorkDir,
        verifyWorkDir,
      };
      outcome = passed
        ? { state: "verified", record }
        : { state: "quarantined", record, code: "DV_VERIFY_FAILED", clear: false };
    } catch (error) {
      const code = heartbeat.lossCode ?? safeCode(error, "DV_VERIFY_ERROR");
      const clear = INVALIDATING_VERIFY.has(code);
      const record: DvVerificationRecord = {
        verified: false,
        issues: [code],
        sourceHash: claimed.sourceHash,
        outputHash: claimed.outputHash ?? "",
        checkedAt: this.nowIso(),
        recipeHash: claimed.recipeHash,
        tools: claimed.tools,
        losses: claimed.losses,
        candidatePath: claimed.candidatePath,
        workDir: convertWorkDir,
        verifyWorkDir,
      };
      outcome = { state: "quarantined", record, code, clear };
    } finally {
      await heartbeat.stop();
    }
    const finalized = await this.state.tx(async (db) => {
      const nowMs = this.nowFn();
      const now = new Date(nowMs).toISOString();
      const current = await this.lockJob(db, claimed.id);
      if (!current) throw Error("DV_LEASE_LOST");
      const job = mapJob(current);
      if (job.state !== "verifying" || job.leaseToken !== leaseToken) throw Error("DV_LEASE_LOST");
      const expires = job.leaseExpires ? Date.parse(job.leaseExpires) : NaN;
      const leaseActive = Number.isFinite(expires) && expires > nowMs;
      let finalOutcome = outcome;
      const problem = this.approvalProblem(job);
      if (problem) {
        const record: DvVerificationRecord = {
          ...finalOutcome.record,
          verified: false,
          issues: finalOutcome.record.issues.includes(problem)
            ? finalOutcome.record.issues
            : [...finalOutcome.record.issues, problem],
          checkedAt: now,
        };
        finalOutcome = { state: "quarantined", record, code: problem, clear: true };
      }
      if (finalOutcome.state === "verified" && !leaseActive) throw Error("DV_LEASE_LOST");
      const state = finalOutcome.state;
      const record = finalOutcome.record;
      const error = state === "quarantined" ? finalOutcome.code : null;
      const approval = state === "quarantined" && finalOutcome.clear ? null : job.approval;
      const updated = await db.query(state === "verified" ? FINALIZE_JOB : SETTLE_JOB, [
        claimed.id,
        state,
        approval ? JSON.stringify(approval) : null,
        error,
        convertWorkDir,
        claimed.candidatePath,
        claimed.outputHash,
        JSON.stringify(record),
        state === "verified" ? now : null,
        null,
        null,
        now,
        "verifying",
        leaseToken,
      ]);
      if (!updated.rowCount) throw Error("DV_LEASE_LOST");
      const row = mapJob(updated.rows[0] as unknown as JobRow);
      await this.addEvent(db, claimed.id, claimed.attempts, state, {
        attempt: claimed.attempts,
        sourceHash: claimed.sourceHash,
        outputHash: claimed.outputHash,
        issues: record.issues,
        verifyWorkDir,
        code: error,
        clearApproval: state === "quarantined" ? finalOutcome.clear : false,
      });
      return { row, outcome: finalOutcome };
    });
    if (finalized.outcome.state === "quarantined") throw Error(finalized.outcome.code);
    return this.view(finalized.row);
  }

  async status(jobId: string) {
    if (!UUID.test(jobId)) throw Error("DV_NOT_FOUND");
    const job = await this.readJob(jobId);
    const events = await this.state.pool.query(
      "select attempt,state,detail,happened from dv_job_events where job=$1 order by id asc limit 100",
      [job.id],
    );
    return {
      ...this.view(job),
      events: (events.rows as unknown as EventRow[]).map((event) => ({
        attempt: Number(event.attempt ?? 0),
        state: String(event.state),
        detail: jsonOrNull<EventDetail>(event.detail),
        at: isoOrNull(event.happened),
      })),
    };
  }

  async restart(jobId: string) {
    if (!UUID.test(jobId)) throw Error("DV_NOT_FOUND");
    const result = await this.state.tx(async (db): Promise<{ job?: DvJob; error?: string }> => {
      const current = await this.lockJob(db, jobId);
      if (!current) throw Error("DV_NOT_FOUND");
      const job = mapJob(current);
      const now = this.nowIso();
      const prior = {
        priorState: job.state,
        priorError: job.error,
        priorWorkDir: job.workDir,
        priorCandidate: job.candidatePath,
        priorOutputHash: job.outputHash,
      };
      if (job.state === "running" || job.state === "verifying") {
        const active = job.leaseExpires ? Date.parse(job.leaseExpires) > this.nowFn() : false;
        if (active) return { error: "DV_ACTIVE" };
        const problem = this.approvalProblem(job);
        if (problem) {
          await db.query(
            `update dv_jobs set state='failed',approval=null,error=$2,lease_token=null,
              lease_expires=null,changed=$3 where id=$1 returning *`,
            [job.id, problem, now],
          );
          await this.addEvent(db, job.id, job.attempts, "failed", {
            ...prior,
            code: problem,
            recovered: true,
            leaseExpired: true,
          });
          return { error: problem };
        }
        await db.query(
          `update dv_jobs set state='approved',error=null,work_dir=null,candidate_path=null,
            output_hash=null,verification=null,verified_at=null,lease_token=null,lease_expires=null,
            changed=$2 where id=$1 returning *`,
          [job.id, now],
        );
        await this.addEvent(db, job.id, job.attempts, "interrupted", {
          ...prior,
          leaseExpired: true,
          recovered: true,
        });
        await this.addEvent(db, job.id, job.attempts, "approved", {
          restartedFrom: job.state,
          approvalRecipeHash: job.approval?.recipeHash ?? null,
        });
        const updated = await db.query("select * from dv_jobs where id=$1", [job.id]);
        return { job: mapJob(updated.rows[0] as unknown as JobRow) };
      }
      if (!["failed", "interrupted", "quarantined"].includes(job.state)) return { error: "DV_STATE" };
      const problem = this.approvalProblem(job);
      if (problem) return { error: problem };
      await db.query(
        `update dv_jobs set state='approved',error=null,work_dir=null,candidate_path=null,
          output_hash=null,verification=null,verified_at=null,lease_token=null,lease_expires=null,
          changed=$2 where id=$1 returning *`,
        [job.id, now],
      );
      await this.addEvent(db, job.id, job.attempts, "restarted", {
        ...prior,
        target: "approved",
        approvalRecipeHash: job.approval?.recipeHash ?? null,
      });
      const updated = await db.query("select * from dv_jobs where id=$1", [job.id]);
      return { job: mapJob(updated.rows[0] as unknown as JobRow) };
    });
    if (result.error) throw Error(result.error);
    if (!result.job) throw Error("DV_STATE");
    return this.view(result.job);
  }

  private view(job: DvJob) {
    const approvalStatus = this.approvalProblem(job);
    return {
      id: job.id,
      state: job.state,
      dedupKey: job.dedupKey,
      sourcePath: job.sourcePath,
      sourceHash: job.sourceHash,
      recipeHash: job.recipeHash,
      recipe: job.recipe,
      profile: job.profile,
      layer: job.layer,
      eligible: job.eligible,
      losses: job.losses,
      tools: job.tools,
      inspection: job.inspection,
      attempts: job.attempts,
      workDir: job.workDir,
      candidatePath: job.candidatePath,
      outputHash: job.outputHash,
      verification: job.verification,
      error: job.error,
      approval: job.approval,
      approvalValid: approvalStatus === null,
      approvalStatus: approvalStatus ?? "valid",
      approvedAt: job.approvedAt,
      verifiedAt: job.verifiedAt,
      created: job.created,
      changed: job.changed,
    };
  }

  private compareFresh(job: DvJob, fresh: DvRecipe) {
    let stored: DvRecipe;
    try {
      stored = validateRecipe(job.recipe);
    } catch {
      throw Error("DV_RECIPE_MISMATCH");
    }
    if (recipeHash(stored) !== job.recipeHash) throw Error("DV_RECIPE_MISMATCH");
    if (canonicalJson(stored) === canonicalJson(fresh)) return;
    if (stored.sourceHash !== fresh.sourceHash) throw Error("DV_SOURCE_CHANGED");
    if (canonicalJson(stored.tools) !== canonicalJson(fresh.tools)) throw Error("DV_TOOL_CHANGED");
    if (canonicalJson(stored.losses) !== canonicalJson(fresh.losses)) throw Error("DV_LOSS_CHANGED");
    throw Error("DV_APPROVAL_STALE");
  }

  private async assertVerifiedCandidate(job: DvJob) {
    if (!job.candidatePath || !job.outputHash || !job.workDir) throw Error("DV_OUTPUT_UNSAFE");
    const info = await this.sourceInfo(job.sourcePath);
    if (info.hash !== job.sourceHash) throw Error("DV_SOURCE_CHANGED");
    const candidate = resolve(job.candidatePath);
    if (!contained(job.workDir, candidate) || !contained(this.root, candidate))
      throw Error("DV_OUTPUT_UNSAFE");
    const stat = await this.fs.lstat(candidate).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0)
      throw Error("DV_OUTPUT_UNSAFE");
    const real = await this.fs.realpath(candidate).catch(() => "");
    if (!samePath(candidate, real) || !contained(job.workDir, real)) throw Error("DV_OUTPUT_UNSAFE");
    const hash = await this.fs.hash(candidate);
    if (hash !== job.outputHash) throw Error("DV_OUTPUT_HASH");
  }

  private async readJob(jobId: string) {
    const result = await this.state.pool.query("select * from dv_jobs where id=$1", [jobId]);
    const row = result.rows[0] as unknown as JobRow | undefined;
    if (!row) throw Error("DV_NOT_FOUND");
    return mapJob(row);
  }

  private async lockJob(db: { query: State["pool"]["query"] }, jobId: string) {
    const result = await db.query("select * from dv_jobs where id=$1 for update", [jobId]);
    return (result.rows[0] as unknown as JobRow | undefined) ?? null;
  }

  private async addEvent(
    db: { query: State["pool"]["query"] },
    job: string,
    attempt: number,
    state: string,
    detail: EventDetail,
  ) {
    await db.query(
      "insert into dv_job_events(job,attempt,state,detail,happened) values($1,$2,$3,$4,$5)",
      [job, attempt, state, JSON.stringify(detail), this.nowIso()],
    );
  }

  private async setWorkDir(job: DvJob, leaseToken: string, workDir: string) {
    const changed = this.nowIso();
    const updated = await this.state.tx((db) =>
      db.query(
        `update dv_jobs set work_dir=$2,changed=$3
         where id=$1 and state='running' and lease_token=$4 returning *`,
        [job.id, workDir, changed, leaseToken],
      ),
    );
    if (!updated.rowCount) throw Error("DV_LEASE_LOST");
  }

  private async failClaim(
    job: DvJob,
    leaseToken: string,
    code: string,
    clearApproval: boolean,
    detail: { candidatePath: string | null; candidateHash: string | null; workDir: string | null },
  ) {
    const recorded = await this.state.tx(async (db) => {
      const now = this.nowIso();
      const updated = await db.query(SETTLE_JOB, [
        job.id,
        "failed",
        clearApproval ? null : job.approval ? JSON.stringify(job.approval) : null,
        code,
        detail.workDir,
        detail.candidatePath,
        detail.candidateHash,
        null,
        null,
        null,
        null,
        now,
        "running",
        leaseToken,
      ]);
      if (!updated.rowCount) return false;
      await this.addEvent(db, job.id, job.attempts, "failed", {
        attempt: job.attempts,
        code,
        candidatePath: detail.candidatePath,
        outputHash: detail.candidateHash,
        workDir: detail.workDir,
        clearApproval,
      });
      return true;
    });
    if (!recorded) throw Error("DV_LEASE_LOST");
  }
}

export async function dvCommand(jobs: DvJobs, args: string[]): Promise<unknown> {
  const [action, ...rest] = args;
  if (action === "inspect" && rest.length === 1) return jobs.inspect(rest[0]);
  if (action === "propose" && rest.length === 1) return jobs.propose(rest[0]);
  if (action === "approve" && rest.length === 2) return jobs.approve(rest[0], rest[1]);
  if (action === "run" && rest.length === 1) return jobs.run(rest[0]);
  if (action === "status" && rest.length === 1) return jobs.status(rest[0]);
  if (action === "verify" && rest.length === 1) return jobs.verify(rest[0]);
  if (action === "restart" && rest.length === 1) return jobs.restart(rest[0]);
  throw Error("DV_USAGE");
}
