import test from "node:test";
import assert from "node:assert/strict";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { strToU8, unzipSync, zipSync } from "fflate";
import type { PoolClient } from "pg";
import { normalizeBook } from "../packages/core/book-normalize";
import { packChapters } from "../packages/core/book-feed-match";
import { inspectComicContent } from "../packages/core/comic-content";
import { generateBook, inspectBook } from "../packages/core/books";
import { catalog, type Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { digest, type State } from "../packages/core/state";
import { decide, type Hit, type Target } from "../packages/core/selection";
import {
  bookDecision,
  bookOffer,
  BookAcquisition,
  isBookPlan,
  type BookPlan,
} from "../packages/core/book-acquisition";
import { Discovery } from "../packages/core/discovery";
import { Searches, type Job, type Transport } from "../packages/core/search";
import {
  lowSpace,
  MAX_BUFFERED_FILE_BYTES,
  readBoundedFile,
  Storage,
} from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";

function assertSqlParameters(sql: string, params: unknown[]) {
  const indexes = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  const max = Math.max(0, ...indexes);
  assert.equal(
    max,
    params.length,
    `SQL references $${max} placeholders but binds ${params.length} parameters: ${sql}`,
  );
  for (let index = 1; index <= max; index++)
    assert.ok(indexes.includes(index), `SQL skips bind parameter $${index}: ${sql}`);
}

const mangaTitle = (() => {
  const { generated: _generated, ...title } = catalog.find((entry) => entry.id === "demo-manga")!;
  return title;
})();
const comicTitle = (() => {
  const { generated: _generated, ...title } = catalog.find((entry) => entry.id === "demo")!;
  return title;
})();
const mangaTarget: Target = { data: mangaTitle, season: 1, units: [1] };
const comicTarget: Target = { data: comicTitle, season: 1, units: [1] };
const absoluteTitle = catalog.find((entry) => entry.id === "absolute")!;
const absoluteTarget: Target = { data: absoluteTitle, season: 1, units: [25] };
const nyAAHash = "b".repeat(40);
const publicResolver = async () => ["93.184.216.34"];
function newBookAcquisition(
  state: State,
  storage?: Storage,
  qb?: QBittorrent,
  http?: typeof fetch,
) {
  return new BookAcquisition(state, storage, qb, http, publicResolver);
}

async function jpeg(color: string) {
  return sharp({ create: { width: 24, height: 36, channels: 3, background: color } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function animatedGif(colors: string[], width = 24, height = 36) {
  const channels = 3;
  const raw = Buffer.alloc(width * height * colors.length * channels);
  colors.forEach((color, frame) => {
    const value = color.replace("#", "");
    const rgb = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
    for (let pixel = 0; pixel < width * height; pixel++) {
      const offset = (frame * width * height + pixel) * channels;
      raw[offset] = rgb[0]!;
      raw[offset + 1] = rgb[1]!;
      raw[offset + 2] = rgb[2]!;
    }
  });
  return sharp(raw, {
    raw: { width, height: height * colors.length, channels, pageHeight: height },
  })
    .gif({ loop: 0, delay: colors.map(() => 100) })
    .toBuffer();
}

function cbz(files: Record<string, Uint8Array>) {
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

function replacement(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

async function withVirtualFs(files: Map<string, Buffer>, fn: () => Promise<void>) {
  const restoreRead = replacement(fspModule, "readFile", async (path: unknown, options?: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const encoding =
      typeof options === "string" ? options : (options as { encoding?: BufferEncoding })?.encoding;
    return encoding ? data.toString(encoding as BufferEncoding) : Buffer.from(data);
  });
  const restoreLstat = replacement(fspModule, "lstat", async (path: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { isFile: () => true, isSymbolicLink: () => false, nlink: 1, size: data.length };
  });
  const restoreOpen = replacement(fspModule, "open", async (path: unknown, flags: unknown) => {
    const key = String(path);
    const create = typeof flags === "string" && /[wa+]/.test(flags);
    if (!files.has(key)) {
      if (!create) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      files.set(key, Buffer.alloc(0));
    }
    return {
      stat: async () => ({ size: (files.get(key) ?? Buffer.alloc(0)).length }),
      writeFile: async (data: Uint8Array) => {
        files.set(key, Buffer.concat([files.get(key) ?? Buffer.alloc(0), Buffer.from(data)]));
      },
      sync: async () => {},
      close: async () => {},
    };
  });
  const restoreStream = replacement(fsModule, "createReadStream", (path: unknown) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    return Readable.from([Buffer.from(data)]);
  });
  const restoreUnlink = replacement(fspModule, "unlink", async (path: unknown) => {
    if (!files.delete(String(path))) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
  });
  try {
    await fn();
  } finally {
    restoreUnlink();
    restoreStream();
    restoreOpen();
    restoreLstat();
    restoreRead();
  }
}

function virtualStorage(files: Map<string, Buffer>, root?: string) {
  const published: { parts: string[]; name: string; hash: string; bytes: number }[] = [];
  const quarantine: { name: string; hash: string; bytes: number }[] = [];
  const base = (parts: string[]) => (root ? join(root, ...parts) : join("virtual", ...parts));
  const storage = {
    verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
    dir: async (parts: string[]) => {
      const path = base(parts);
      if (root) await fspModule.mkdir(path, { recursive: true });
      return path;
    },
    publish: async (parts: string[], name: string, bytes: Buffer) => {
      const hash = digest(bytes);
      const path = join(base(parts), name);
      if (root) {
        await fspModule.mkdir(base(parts), { recursive: true });
        await fspModule.writeFile(path, bytes);
      }
      const existing = files.get(path);
      if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
      files.set(path, Buffer.from(bytes));
      if (parts[0] === "Quarantine") quarantine.push({ name, hash, bytes: bytes.length });
      else published.push({ parts: [...parts], name, hash, bytes: bytes.length });
      return path;
    },
    intake: async (name: string) => {
      const path = join(base(["Downloads", "Complete"]), name);
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
  };
  return { storage: storage as unknown as Storage, published, quarantine };
}

type TorrentFile = {
  name: string;
  index: number;
  size: number;
  priority: number;
  progress?: number;
};

function fakeQbit() {
  const calls: unknown[] = [];
  let managed: { state: string; files: TorrentFile[]; name?: string } | null = null;
  const qb = {
    managed: async (_storage: Storage, hash: string) => {
      calls.push(["managed", hash]);
      if (!managed) throw Error("TORRENT_MISSING");
      return {
        t: { state: managed.state, hash, ...(managed.name === undefined ? {} : { name: managed.name }) },
        files: structuredClone(managed.files),
      };
    },
    stage: async (_storage: Storage, input: string, metadata: boolean) => {
      calls.push(["stage", String(input), metadata]);
      managed = { state: "metaDL", files: [] };
    },
    start: async (_storage: Storage, hash: string, wanted: number[]) => {
      calls.push(["start", hash, wanted]);
      if (!managed) throw Error("TORRENT_MISSING");
      for (const file of managed.files) file.priority = wanted.includes(file.index) ? 1 : 0;
      managed.state = "downloading";
    },
    stop: async (_storage: Storage, hash: string) => {
      calls.push(["stop", hash]);
      if (!managed) throw Error("TORRENT_MISSING");
      managed.state = "stoppedUP";
    },
  } as unknown as QBittorrent;
  return {
    qb,
    calls,
    set(next: { state: string; files: TorrentFile[]; name?: string }) {
      managed = structuredClone(next);
    },
    peek() {
      return managed ? structuredClone(managed) : null;
    },
  };
}

type BookStep = {
  asset: string;
  request: string;
  key: string;
  revision: number;
  state: string;
  progress: number;
  progress_at: Date;
  changed: Date;
  error: string | null;
  failures: number;
};

function fakeBookState(
  title: Title,
  release: Record<string, unknown>,
  options: {
    accepted?: boolean;
    trusted?: string;
    enabled?: boolean;
    unit?: number;
    units?: number[];
    decision?: Record<string, unknown>;
    volume?: { edition: string; volume_number: number; first_unit: number; last_unit: number };
    cooldownSeconds?: number;
    budgetExhausted?: boolean;
    clockDelay?: number;
    busy?: boolean | (() => boolean);
  } = {},
) {
  const unit = options.unit ?? 1;
  const units = options.units ?? [unit];
  const asset = {
    id: "00000000-0000-4000-8000-000000000001",
    title: title.id,
    season: 1,
    unit,
    state: "needs_source",
  };
  const request = "11111111-1111-4111-8111-111111111111";
  const key = "abcdef0123456789abcdef01";
  const search = {
    request,
    actor: "local",
    title: title.id,
    season: 1,
    units,
    enabled: options.enabled ?? true,
    phase: "transferring",
    revision: 1,
    attempt: 1,
    expires: new Date(Date.now() + 86400000),
  };
  const discovery = {
    request,
    key,
    attempt: 1,
    rejected: false,
    accepted: options.accepted ?? true,
    pack: false,
    release,
    decision: { outcome: "review", ...(options.decision ?? {}) } as Record<string, unknown>,
    priority: 0,
  };
  if (!discovery.decision.planFiles) {
    const planned = bookOffer({ data: title, season: 1, units }, release as unknown as Hit, discovery.decision);
    if (planned?.plan.volume && planned.plan.coverage?.length) {
      const volume = planned.plan.volume;
      discovery.decision.planFiles = [
        {
          ...(planned.plan.file ? { file: planned.plan.file } : {}),
          kind: "volume",
          number: volume.number,
          coverage: planned.plan.coverage,
          quality: planned.plan.quality ?? 0,
          editionId: volume.edition,
          editionFirst: volume.first,
          editionLast: volume.last,
          editionQuality: planned.plan.quality ?? 0,
        },
      ];
    }
  }
  const step: BookStep = {
    asset: asset.id,
    request,
    key,
    revision: 1,
    state: "planned",
    progress: 0,
    progress_at: new Date(),
    changed: new Date(),
    error: null,
    failures: 0,
  };
  const sources: unknown[][] = [];
  const approvals: unknown[][] = [];
  const queries: string[] = [];
  const logs: { request: string; code: string; detail: string }[] = [];
  const contentRejections: Array<{
    request: string;
    title_id: string;
    season: number;
    provider: string;
    ref: string;
    release_name: string;
    info_hash: string;
    content_hash: string | null;
    code: string;
    reason: string;
  }> = [];
  const budgetRows = new Map<string, { bytes: number; expires_at: Date }>();
  const query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, " ").trim().toLowerCase();
    queries.push(sql);
    const ok = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });
    if (sql.includes("pg_advisory_xact_lock(887711)")) return ok([], 0);
    if (
      sql.includes("admitted_at") ||
      sql.includes("reserved_bytes") ||
      sql.includes("admission_bypasses")
    )
      return sql.startsWith("select") ? ok([], 0) : ok([], 1);
    if (sql.startsWith("delete from pixeldrain_budget where expires_at <= $1")) {
      const nowValue = params[0] as Date;
      let removed = 0;
      for (const [key, row] of budgetRows)
        if (row.expires_at.getTime() <= nowValue.getTime()) {
          budgetRows.delete(key);
          removed++;
        }
      return ok([], removed);
    }
    if (sql.startsWith("select bytes,expires_at from pixeldrain_budget where key=$1")) {
      const row = budgetRows.get(String(params[0]));
      return row ? ok([{ bytes: row.bytes, expires_at: row.expires_at }], 1) : ok([], 0);
    }
    if (sql.startsWith("select coalesce(sum(bytes),0)::bigint as total from pixeldrain_budget")) {
      let total = 0;
      for (const row of budgetRows.values()) total += row.bytes;
      return ok([{ total }], 1);
    }
    if (sql.startsWith("insert into pixeldrain_budget(key,bytes,expires_at")) {
      budgetRows.set(String(params[0]), {
        bytes: Number(params[1]),
        expires_at: params[2] as Date,
      });
      return ok([], 1);
    }
    if (sql.startsWith("update pixeldrain_budget set expires_at=$2,updated_at=$3 where key=$1")) {
      const row = budgetRows.get(String(params[0]));
      if (!row) return ok([], 0);
      const expires = params[1] as Date;
      if (expires.getTime() > row.expires_at.getTime()) row.expires_at = expires;
      return ok([], 1);
    }
    if (sql.startsWith("update pixeldrain_budget set bytes=$2,expires_at=greatest")) {
      const row = budgetRows.get(String(params[0]));
      if (!row) return ok([], 0);
      row.bytes = Number(params[1]);
      const expires = params[2] as Date;
      if (expires.getTime() > row.expires_at.getTime()) row.expires_at = expires;
      return ok([], 1);
    }
    if (sql.startsWith("select bytes from pixeldrain_budget where key=$1")) {
      const row = budgetRows.get(String(params[0]));
      return row ? ok([{ bytes: row.bytes }], 1) : ok([], 0);
    }
    if (sql.startsWith("delete from pixeldrain_budget where key=$1")) {
      return ok([], budgetRows.delete(String(params[0])) ? 1 : 0);
    }
    if (sql.startsWith("update pixeldrain_budget set bytes=$2,updated_at=$3 where key=$1")) {
      const row = budgetRows.get(String(params[0]));
      if (!row) return ok([], 0);
      row.bytes = Number(params[1]);
      return ok([], 1);
    }
    if (sql.startsWith("select data from titles where id=$1"))
      return title.id === params[0] ? ok([{ data: title }], 1) : ok([], 0);
    if (sql.startsWith("select pg_try_advisory_lock(772088) ok")) return ok([{ ok: true }], 1);
    if (sql.startsWith("select pg_advisory_xact_lock")) return ok([], 0);
    if (sql.startsWith("select 1 from acquisition_steps a join discoveries d")) {
      const busy = typeof options.busy === "function" ? options.busy() : !!options.busy;
      return busy ? ok([{ "?column?": 1 }], 1) : ok([], 0);
    }
    if (sql.startsWith("select failures,changed from acquisition_steps")) {
      return step.asset === params[0] &&
        step.request === params[1] &&
        step.key === params[2] &&
        step.revision === Number(params[3])
        ? ok([{ failures: step.failures, changed: step.changed }], 1)
        : ok([], 0);
    }
    if (sql.startsWith("select failures from acquisition_steps")) {
      return step.asset === params[0] &&
        step.request === params[1] &&
        step.key === params[2] &&
        step.revision === Number(params[3])
        ? ok([{ failures: step.failures }], 1)
        : ok([], 0);
    }
    if (sql.startsWith("select greatest(0, ceil(extract(epoch from (max(paused_until)-now()))))")) {
      return ok([{ seconds: options.cooldownSeconds ?? 0 }], 1);
    }
    if (sql.startsWith("insert into acquisition_budget"))
      return options.budgetExhausted ? ok([], 0) : ok([{ used: 1 }], 1);
    if (sql.startsWith("insert into discovery_clock"))
      return ok([{ delay: options.clockDelay ?? 0 }], 1);
    if (sql.startsWith("insert into discovery_health(provider,last_error")) {
      return ok([{ failures: 1 }], 1);
    }
    if (sql.startsWith("update discoveries set priority=priority+1000")) {
      if (discovery.request === params[0] && discovery.key === params[1]) {
        discovery.priority += 1000;
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set failures=$2,error=$3,changed=now()")) {
      if (
        step.asset === params[0] &&
        step.request === params[4] &&
        step.key === params[5] &&
        step.revision === Number(params[6])
      ) {
        step.failures = Number(params[1]);
        step.error = String(params[2]);
        step.changed = new Date(Date.now() + Number(params[3]) * 1000);
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("select a.state,exists(select 1 from acquisition_steps o")) {
      return ok([{ state: step.state, other: false }], 1);
    }
    if (sql.startsWith("update acquisition_steps set state='bound'")) {
      if (
        step.asset === params[0] &&
        step.request === params[1] &&
        step.key === params[2] &&
        step.revision === Number(params[3]) &&
        ["planned", "downloading", "checking", "staging"].includes(step.state)
      ) {
        step.state = "bound";
        step.error = null;
        step.failures = 0;
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set state=$2")) {
      if (
        step.asset === params[0] &&
        step.request === params[3] &&
        step.key === params[4] &&
        step.revision === Number(params[5]) &&
        !["stopped", "failed", "bound"].includes(step.state)
      ) {
        step.state = String(params[1]);
        if (Number(params[2]) > step.progress) step.progress_at = new Date();
        step.progress = Number(params[2]);
        step.changed = new Date();
        step.error = null;
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set progress=$2,progress_at=now(),changed=now(),error=null")) {
      assertSqlParameters(sql, params);
      if (
        step.asset === params[0] &&
        step.request === params[2] &&
        step.key === params[3] &&
        step.revision === Number(params[4]) &&
        !["stopped", "failed", "bound"].includes(step.state)
      ) {
        step.progress = Number(params[1]);
        step.progress_at = new Date();
        step.changed = new Date();
        step.error = null;
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set changed=now(),error=null")) {
      assertSqlParameters(sql, params);
      if (
        step.asset === params[0] &&
        step.request === params[1] &&
        step.key === params[2] &&
        step.revision === Number(params[3]) &&
        !["stopped", "failed", "bound"].includes(step.state)
      ) {
        step.changed = new Date();
        step.error = null;
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set error=$2,changed=now()")) {
      if (
        step.asset === params[0] &&
        step.request === params[2] &&
        step.key === params[3] &&
        step.revision === Number(params[4]) &&
        !["stopped", "failed", "bound"].includes(step.state)
      ) {
        step.error = String(params[1]);
        step.changed = new Date();
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set state='downloading',changed=now(),progress=$2,error=null,progress_at=now()")) {
      if (
        step.asset === params[0] &&
        step.request === params[2] &&
        step.key === params[3] &&
        step.revision === Number(params[4]) &&
        !["stopped", "failed", "bound"].includes(step.state)
      ) {
        step.state = "downloading";
        step.progress = Number(params[1]);
        step.progress_at = new Date();
        step.changed = new Date();
        step.error = null;
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("select a.id,t.data,a.season,a.unit from assets")) {
      if (asset.id !== params[0] || asset.state !== "needs_source") return ok([], 0);
      return ok([{ id: asset.id, data: title, season: 1, unit: asset.unit }], 1);
    }
    if (sql.startsWith("select decision from discoveries where request=$1 and key=$2")) {
      return discovery.request === params[0] && discovery.key === params[1]
        ? ok([{ decision: discovery.decision }], 1)
        : ok([], 0);
    }
    if (
      sql.startsWith(
        "select volume_number,first_unit,last_unit from editions where title=$1 and id=$2",
      )
    ) {
      const volume = options.volume;
      return volume &&
        title.id === params[0] &&
        volume.edition === params[1] &&
        Number(params[2]) >= volume.first_unit &&
        Number(params[2]) <= volume.last_unit
        ? ok(
            [
              {
                volume_number: volume.volume_number,
                first_unit: volume.first_unit,
                last_unit: volume.last_unit,
              },
            ],
            1,
          )
        : ok([], 0);
    }
    if (
      sql.startsWith(
        "select unit,state from assets where title=$1 and season=$2 and unit between $3 and $4",
      )
    ) {
      const volume = options.volume;
      if (!volume) {
        const first = Number(params[2]);
        const last = Number(params[3]);
        if (asset.unit < first || asset.unit > last) return ok([], 0);
        const rows = Array.from({ length: last - first + 1 }, (_, index) => ({
          unit: first + index,
          state: "needs_source",
        }));
        return ok(rows, rows.length);
      }
      const rows = Array.from(
        { length: volume.last_unit - volume.first_unit + 1 },
        (_, index) => ({
          unit: volume.first_unit + index,
          state: "needs_source",
        }),
      );
      return ok(rows, rows.length);
    }
    if (sql.startsWith("update assets set state='covered',covered_by=$1")) return ok([], 1);
    if (
      sql.startsWith(
        "select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt from searches s",
      )
    ) {
      approvals.push(params);
      const [req, revision, rowKey, actor, kind, identity, hash] = params;
      const trusted = !!identity && options.trusted === identity;
      if (
        search.request !== req ||
        search.revision !== Number(revision) ||
        discovery.key !== rowKey ||
        search.actor !== actor ||
        title.kind !== kind ||
        discovery.attempt !== search.attempt ||
        discovery.rejected ||
        !(search.enabled || discovery.accepted) ||
        ["cancelled", "expired", "complete", "processing"].includes(search.phase) ||
        search.expires.getTime() <= Date.now() ||
        !(discovery.accepted || trusted) ||
        (hash && release.infoHash !== hash)
      )
        return ok([], 0);
      return ok(
        [
          {
            title: title.id,
            season: 1,
            units: [...search.units],
            pack: false,
            release,
            attempt: 1,
          },
        ],
        1,
      );
    }
    if (sql.startsWith("update assets set state='queued'")) {
      if (asset.id !== params[0] || asset.state !== "needs_source") return ok([], 0);
      if (sources.some((source) => source[1] === params[1])) return ok([], 0);
      asset.state = "queued";
      return ok([], 1);
    }
    if (sql.startsWith("insert into sources(asset,hash")) {
      sources.push([...params]);
      return ok([], 1);
    }
    if (sql.startsWith("select l.provider,l.name,l.series,l.year,l.ref,l.kind,l.format,l.issue,l.issue_from,l.issue_to from comic_intake_listings"))
      return ok([], 0);
    if (sql.startsWith("insert into search_log")) {
      logs.push({ request: String(params[0]), code: String(params[1]), detail: String(params[2]) });
      return ok([], 1);
    }
    if (sql.startsWith("insert into content_rejections")) {
      contentRejections.push({
        request: String(params[0]),
        title_id: String(params[1]),
        season: Number(params[2]),
        provider: String(params[3] ?? ""),
        ref: String(params[4] ?? ""),
        release_name: String(params[5] ?? ""),
        info_hash: String(params[6] ?? ""),
        content_hash: typeof params[7] === "string" ? params[7] : null,
        code: String(params[8]),
        reason: String(params[9]),
      });
      return ok([], 1);
    }
    if (sql.startsWith("select request::text as request,code,reason,coalesce(content_hash,'') as content_hash from content_rejections")) {
      const request = String(params[0] ?? "");
      const titleId = String(params[1] ?? "");
      const season = Number(params[2] ?? 0);
      const infoHash = String(params[3] ?? "");
      const provider = String(params[4] ?? "");
      const hash = String(params[5] ?? "");
      const ref = String(params[6] ?? "");
      const releaseName = String(params[7] ?? "");
      const row = [...contentRejections].reverse().find((entry) => {
        const scoped =
          entry.request === request ||
          (entry.title_id === titleId &&
            entry.season === season &&
            ((hash !== "" && entry.content_hash === hash) ||
              (infoHash !== "" && entry.provider === provider && entry.info_hash === infoHash) ||
              (ref !== "" && entry.provider === provider && entry.ref === ref)));
        if (!scoped) return false;
        return (
          (hash !== "" && entry.content_hash === hash) ||
          (infoHash !== "" && entry.provider === provider && entry.info_hash === infoHash) ||
          (ref !== "" && entry.provider === provider && entry.ref === ref) ||
          (entry.request === request &&
            ref === "" &&
            infoHash === "" &&
            entry.provider === provider &&
            entry.release_name === releaseName &&
            releaseName !== "" &&
            entry.ref === "" &&
            entry.info_hash === "")
        );
      });
      return row
        ? ok([
            {
              request: row.request,
              code: row.code,
              reason: row.reason,
              content_hash: row.content_hash ?? "",
            },
          ])
        : ok([], 0);
    }
    throw Error("UNEXPECTED_SQL: " + sqlText);
  };
  const state = {
    pool: {
      query,
      connect: async () => ({ query, release: () => {} }),
    },
    tx: async <T>(fn: (db: { query: typeof query }) => Promise<T>) => {
      const snapshot = {
        state: asset.state,
        sources: structuredClone(sources),
      };
      try {
        return await fn({ query });
      } catch (error) {
        asset.state = snapshot.state;
        sources.splice(0, sources.length, ...snapshot.sources);
        throw error;
      }
    },
  } as unknown as State;
  return {
    state,
    asset,
    step,
    sources,
    approvals,
    queries,
    request,
    key,
    search,
    discovery,
    title,
    budgetRows,
    logs,
    contentRejections,
  };
}

function sharedBookState(title: Title, release: Record<string, unknown>, units: number[]) {
  type SharedAsset = {
    id: string;
    title: string;
    season: number;
    unit: number;
    state: string;
  };
  type SharedStep = BookStep & { error: string | null; failures: number };
  const assets = new Map<number, SharedAsset>();
  const requests = new Map<number, { id: string; request: string; units: number[] }>();
  const searches = new Map<string, Record<string, unknown>>();
  const discoveries = new Map<string, Record<string, unknown>>();
  const steps = new Map<string, SharedStep>();
  const sources: unknown[][] = [];
  const approvals: unknown[][] = [];
  const contentRejections: Array<Record<string, unknown>> = [];
  for (const unit of units) {
    const asset: SharedAsset = {
      id: `00000000-0000-4000-8000-0000000000${String(unit).padStart(2, "0")}`,
      title: title.id,
      season: 1,
      unit,
      state: "needs_source",
    };
    const request = `11111111-1111-4111-8111-11111111111${String(unit).padStart(2, "0")}`;
    const key = `abcdef0123456789abcde${String(unit).padStart(3, "0")}`;
    assets.set(unit, asset);
    requests.set(unit, { id: request, request, units: [unit] });
    searches.set(request, {
      request,
      actor: "local",
      title: title.id,
      season: 1,
      units: [unit],
      enabled: true,
      phase: "transferring",
      revision: 1,
      attempt: 1,
      expires: new Date(Date.now() + 86400000),
    });
    discoveries.set(`${request}|${key}`, {
      request,
      key,
      attempt: 1,
      rejected: false,
      accepted: true,
      pack: false,
      release,
      decision: { outcome: "review" },
      priority: 0,
    });
    steps.set(asset.id, {
      asset: asset.id,
      request,
      key,
      revision: 1,
      state: "planned",
      progress: 0,
      progress_at: new Date(),
      changed: new Date(),
      error: null,
      failures: 0,
    });
  }
  const hashOf = (step: SharedStep) => {
    const discovery = discoveries.get(`${step.request}|${step.key}`) as
      | { release?: Record<string, unknown> }
      | undefined;
    return discovery?.release?.infoHash;
  };
  const query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, " ").trim().toLowerCase();
    const ok = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });
    if (sql.includes("pg_advisory_xact_lock(887711)")) return ok([], 0);
    if (
      sql.includes("admitted_at") ||
      sql.includes("reserved_bytes") ||
      sql.includes("admission_bypasses")
    )
      return sql.startsWith("select") ? ok([], 0) : ok([], 1);
    if (sql.startsWith("select data from titles where id=$1"))
      return title.id === params[0] ? ok([{ data: title }], 1) : ok([], 0);
    if (sql.startsWith("select pg_try_advisory_lock(772088) ok")) return ok([{ ok: true }], 1);
    if (sql.startsWith("select pg_advisory_xact_lock")) return ok([], 0);
    if (sql.startsWith("select failures,changed from acquisition_steps")) {
      const step = steps.get(String(params[0]));
      return step &&
        step.request === params[1] &&
        step.key === params[2] &&
        step.revision === Number(params[3])
        ? ok([{ failures: step.failures, changed: step.changed }], 1)
        : ok([], 0);
    }
    if (sql.startsWith("select failures from acquisition_steps")) {
      const step = steps.get(String(params[0]));
      return step &&
        step.request === params[1] &&
        step.key === params[2] &&
        step.revision === Number(params[3])
        ? ok([{ failures: step.failures }], 1)
        : ok([], 0);
    }
    if (sql.startsWith("select greatest(0, ceil(extract(epoch from (max(paused_until)-now()))))")) {
      return ok([{ seconds: 0 }], 1);
    }
    if (sql.startsWith("insert into acquisition_budget")) return ok([{ used: 1 }], 1);
    if (sql.startsWith("insert into discovery_clock")) return ok([{ delay: 0 }], 1);
    if (sql.startsWith("insert into discovery_health(provider,last_error")) {
      return ok([{ failures: 1 }], 1);
    }
    if (sql.startsWith("update acquisition_steps set state='failed',failures=$2")) {
      const step = steps.get(String(params[0]));
      if (
        step &&
        step.request === params[4] &&
        step.key === params[5] &&
        step.revision === Number(params[6])
      ) {
        step.state = "failed";
        step.failures = Number(params[1]);
        step.error = String(params[2]);
        step.changed = new Date(Date.now() + Number(params[3]) * 1000);
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set failures=$2,error=$3,changed=now()")) {
      const step = steps.get(String(params[0]));
      if (
        step &&
        step.request === params[4] &&
        step.key === params[5] &&
        step.revision === Number(params[6])
      ) {
        step.failures = Number(params[1]);
        step.error = String(params[2]);
        step.changed = new Date(Date.now() + Number(params[3]) * 1000);
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (
      sql.startsWith(
        "select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.asset<>$1 and d.release->>'infohash'=$2 and (a.state in ('downloading','checking','staging','preparing','predownloading','prestaged','prestop') or (a.state='planned' and a.asset<$1 and a.changed>now()-interval '1 hour'))",
      )
    ) {
      const busy = [...steps.values()].some(
        (step) =>
          step.asset !== params[0] &&
          hashOf(step) === params[1] &&
          ([
            "downloading",
            "checking",
            "staging",
            "preparing",
            "predownloading",
            "prestaged",
            "prestop",
          ].includes(step.state) ||
            (step.state === "planned" &&
              step.asset < String(params[0]) &&
              Date.now() - step.changed.getTime() < 3600000)),
      );
      return ok(busy ? [{ "?column?": 1 }] : [], busy ? 1 : 0);
    }
    if (sql.startsWith("select a.state,exists(select 1 from acquisition_steps o")) {
      const step = steps.get(String(params[0]));
      const other =
        !!step &&
        [...steps.values()].some(
          (candidate) =>
            candidate.asset !== params[0] &&
            [
              "downloading",
              "checking",
              "staging",
              "preparing",
              "predownloading",
              "prestaged",
              "prestop",
            ].includes(candidate.state) &&
            hashOf(candidate) === params[3],
        );
      return step ? ok([{ state: step.state, other }], 1) : ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set state='bound'")) {
      const step = steps.get(String(params[0]));
      if (
        step &&
        step.request === params[1] &&
        step.key === params[2] &&
        step.revision === Number(params[3]) &&
        ["planned", "downloading", "checking", "staging"].includes(step.state)
      ) {
        step.state = "bound";
        step.error = null;
        step.failures = 0;
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("update acquisition_steps set state=$2")) {
      const step = steps.get(String(params[0]));
      if (
        step &&
        step.request === params[3] &&
        step.key === params[4] &&
        step.revision === Number(params[5]) &&
        !["stopped", "failed", "bound"].includes(step.state)
      ) {
        step.state = String(params[1]);
        if (Number(params[2]) > step.progress) step.progress_at = new Date();
        step.progress = Number(params[2]);
        step.changed = new Date();
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("select a.id,t.data,a.season,a.unit from assets")) {
      const asset = [...assets.values()].find((row) => row.id === params[0]);
      if (!asset || asset.state !== "needs_source") return ok([], 0);
      return ok([{ id: asset.id, data: title, season: 1, unit: asset.unit }], 1);
    }
    if (
      sql.startsWith(
        "select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt from searches s",
      )
    ) {
      approvals.push(params);
      const [req, revision, rowKey, actor, kind, , hash] = params;
      const search = searches.get(String(req));
      const discovery = discoveries.get(`${String(req)}|${String(rowKey)}`);
      if (
        !search ||
        search.revision !== Number(revision) ||
        !discovery ||
        discovery.key !== rowKey ||
        search.actor !== actor ||
        title.kind !== kind ||
        discovery.attempt !== search.attempt ||
        discovery.rejected ||
        !(search.enabled || discovery.accepted) ||
        !discovery.accepted ||
        (hash && release.infoHash !== hash)
      )
        return ok([], 0);
      return ok(
        [
          {
            title: title.id,
            season: 1,
            units: [...(search.units as number[])],
            pack: false,
            release,
            attempt: 1,
          },
        ],
        1,
      );
    }
    if (sql.startsWith("update assets set state='queued'")) {
      const asset = [...assets.values()].find((row) => row.id === params[0]);
      if (!asset || asset.state !== "needs_source") return ok([], 0);
      if (sources.some((source) => source[1] === params[1])) return ok([], 0);
      asset.state = "queued";
      return ok([], 1);
    }
    if (sql.startsWith("insert into sources(asset,hash")) {
      sources.push([...params]);
      return ok([], 1);
    }
    if (sql.startsWith("insert into content_rejections")) {
      contentRejections.push({
        request: String(params[0]),
        title_id: String(params[1]),
        season: Number(params[2]),
        provider: String(params[3] ?? ""),
        ref: String(params[4] ?? ""),
        release_name: String(params[5] ?? ""),
        info_hash: String(params[6] ?? ""),
        content_hash: typeof params[7] === "string" ? params[7] : null,
        code: String(params[8]),
        reason: String(params[9]),
      });
      return ok([], 1);
    }
    if (sql.startsWith("select request::text as request,code,reason,coalesce(content_hash,'') as content_hash from content_rejections")) {
      const request = String(params[0] ?? "");
      const titleId = String(params[1] ?? "");
      const season = Number(params[2] ?? 0);
      const infoHash = String(params[3] ?? "");
      const provider = String(params[4] ?? "");
      const hash = String(params[5] ?? "");
      const ref = String(params[6] ?? "");
      const releaseName = String(params[7] ?? "");
      const row = [...contentRejections].reverse().find((entry) => {
        const scoped =
          entry.request === request ||
          (entry.title_id === titleId &&
            entry.season === season &&
            ((hash !== "" && entry.content_hash === hash) ||
              (infoHash !== "" && entry.provider === provider && entry.info_hash === infoHash) ||
              (ref !== "" && entry.provider === provider && entry.ref === ref)));
        if (!scoped) return false;
        return (
          (hash !== "" && entry.content_hash === hash) ||
          (infoHash !== "" && entry.provider === provider && entry.info_hash === infoHash) ||
          (ref !== "" && entry.provider === provider && entry.ref === ref) ||
          (entry.request === request &&
            ref === "" &&
            infoHash === "" &&
            entry.provider === provider &&
            entry.release_name === releaseName &&
            releaseName !== "" &&
            entry.ref === "" &&
            entry.info_hash === "")
        );
      });
      return row
        ? ok([
            {
              request: row.request,
              code: row.code,
              reason: row.reason,
              content_hash: row.content_hash ?? "",
            },
          ])
        : ok([], 0);
    }
    throw Error("UNEXPECTED_SHARED_SQL: " + sqlText);
  };
  const state = {
    pool: {
      query,
      connect: async () => ({ query, release: () => {} }),
    },
    tx: async <T>(fn: (db: { query: typeof query }) => Promise<T>) => fn({ query }),
  } as unknown as State;
  const fixture = (unit: number) => {
    const asset = assets.get(unit) as SharedAsset;
    const request = requests.get(unit) as { id: string; units: number[] };
    const step = steps.get(asset.id) as SharedStep;
    const key = step.key;
    const search = searches.get(request.id);
    const discovery = discoveries.get(`${request.id}|${key}`);
    return {
      state,
      asset,
      step,
      sources,
      approvals,
      request: request.id,
      key,
      search,
      discovery,
      title,
    };
  };
  return { state, fixture, assets, steps, searches, discoveries, sources, approvals };
}

type BookFixture = {
  request: string;
  asset: { id: string };
  key: string;
  step: { progress_at: Date; progress: number; state: string; changed?: Date; error?: string | null };
};

function bookJob(plan: BookPlan, fixture: BookFixture): Job {
  return {
    request: fixture.request,
    actor: "local",
    asset: fixture.asset.id,
    revision: 1,
    key: fixture.key,
    rule: plan,
    started: fixture.step.progress_at,
    progress: fixture.step.progress,
    state: fixture.step.state,
    ...(fixture.step.changed ? { changed: fixture.step.changed } : {}),
    error: fixture.step.error ?? null,
  };
}

function refreshJob(job: Job, fixture: BookFixture): Job {
  return {
    ...job,
    started: fixture.step.progress_at,
    progress: fixture.step.progress,
    state: fixture.step.state,
    ...(fixture.step.changed ? { changed: fixture.step.changed } : {}),
    error: fixture.step.error ?? null,
  };
}

test("book offers require exact single authorized-compatible chapters and direct book sources", () => {
  const nyAA = (name: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "nyaa",
    ref: "/view/1",
    name,
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: 1024,
    ...extra,
  });
  const release = nyAA("Paper Comet c001 (2026) (Digital) (English)");
  const [verdict] = decide(mangaTarget, [release]);
  assert.equal(verdict.outcome, "review");
  const offer = bookOffer(mangaTarget, release, verdict);
  assert.ok(offer);
  assert.equal(offer.unit, 1);
  assert.equal(offer.plan.source, "nyaa");
  assert.equal(offer.plan.infoHash, nyAAHash);
  assert.equal(offer.plan.identity, "nyaa/uploader");
  assert.ok(!("sha256" in offer.plan));
  assert.ok(!("bytes" in offer.plan));
  assert.equal(isBookPlan(offer.plan), true);

  const rejected = [
    nyAA("Paper Comet c001-c003 (2026) (Digital)"),
    nyAA("Paper Comet c001 c002 (2026) (Digital)"),
    nyAA("Paper Comet c001 (2026) (Colored)"),
    nyAA("Paper Comet c001 (2026) (Digital)", { files: ["Paper Comet c001.cbz", "extra.cbz"] }),
    nyAA("Paper Comet c001 (2026) (Digital)", { files: ["Paper Comet c001.zip"] }),
    nyAA("Paper Comet c001 (2026) (Digital)", { language: "ja" }),
    nyAA("Paper Comet c001 (2026) [Japanese]"),
    nyAA("Paper Comet c001 (2026) (Digital)", { extra: true }),
    nyAA("Paper Comet c001 (2026) (Digital)", { seeds: 0 }),
    nyAA("Paper Comet c001 (2026) (Digital)", { grant: "granted" }),
  ];
  for (const hit of rejected) {
    const [decision] = decide(mangaTarget, [hit]);
    assert.equal(bookOffer(mangaTarget, hit, decision), undefined);
  }
  const [wrongDecision] = decide(mangaTarget, [nyAA("Paper Comet c002 (2026) (Digital) (English)")]);
  assert.equal(
    bookOffer(mangaTarget, nyAA("Paper Comet c002 (2026) (Digital) (English)"), wrongDecision),
    undefined,
  );
  assert.equal(bookOffer(mangaTarget, release, verdict, true), undefined);

  const comic = (name: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name,
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
    ...extra,
  });
  const comicHit = comic("Signal Harbor #1 (2026) (Digital)");
  const [comicVerdict] = decide(comicTarget, [comicHit]);
  const comicOffer = bookOffer(comicTarget, comicHit, comicVerdict);
  assert.ok(comicOffer);
  assert.equal(comicOffer.plan.source, "pixeldrain");
  assert.deepEqual(comicOffer.plan.ids, ["Abcd1234"]);
  assert.equal(comicOffer.plan.identity, "getcomics/getcomics-uploader");
  // A validated GetComics detail ref resolves mirrors at transfer time, so a
  // mirrorless single-issue offering still becomes a reviewable offer.
  const mirrorlessComic = comic("Signal Harbor #1 (2026) (Digital)", { mirrors: [] });
  const [mirrorlessVerdict] = decide(comicTarget, [mirrorlessComic]);
  const mirrorlessOffer = bookOffer(comicTarget, mirrorlessComic, mirrorlessVerdict);
  assert.ok(mirrorlessOffer);
  assert.equal(mirrorlessOffer.unit, 1);
  assert.equal(mirrorlessOffer.plan.source, "getcomics");
  assert.equal(mirrorlessOffer.plan.ref, "/comics/signal-harbor-1/");
  assert.equal(mirrorlessOffer.plan.mirrors, undefined);
  assert.equal(bookDecision(comicTarget, mirrorlessVerdict).outcome, "review");
  for (const hit of [
    comic("Signal Harbor #2 \u00e2\u20ac\u201c 3 (2026) (Digital)"),
    comic("Signal Harbor #1 (2026) (Digital)", { mirrors: [], ref: "/dls/not-detail/" }),
    comic("Signal Harbor #1 (2026) (Digital)", {
      mirrors: [],
      ref: "https://getcomics.org/comics/signal-harbor-1/",
    }),
    comic("Signal Harbor #2 (2026) (Digital)"),
  ]) {
    const [decision] = decide(comicTarget, [hit]);
    assert.equal(bookOffer(comicTarget, hit, decision), undefined);
  }

  const absolute = (name: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "getcomics",
    ref: "/comics/absolute-batman-25/",
    name,
    issuer: "Shan-Empire",
    mirrors: ["pixeldrain:Abs025"],
    bytes: 2048,
    ...extra,
  });
  const laterIssue = absolute("Absolute Batman 025 (2026) (Digital) (Shan-Empire).cbz");
  const [laterDecision] = decide(absoluteTarget, [laterIssue]);
  assert.equal(laterDecision.outcome, "review");
  assert.ok(!laterDecision.reasons.includes("spin-off or different title"));
  const laterOffer = bookOffer(absoluteTarget, laterIssue, laterDecision);
  assert.ok(laterOffer);
  assert.equal(laterOffer.unit, 25);
  assert.equal(laterOffer.plan.year, 2024);
  assert.equal(laterOffer.plan.source, "pixeldrain");
  assert.equal(bookDecision(absoluteTarget, laterDecision).outcome, "review");
  assert.deepEqual(bookDecision(absoluteTarget, laterDecision).units, [25]);
  for (const hit of [
    absolute("Absolute Batman 025 (2023) (Digital) (Shan-Empire).cbz"),
    absolute("Absolute Batman 025-026 (2026) (Digital) (Shan-Empire).cbz"),
    absolute("Absolute Batman Beyond 025 (2026) (Digital) (Shan-Empire).cbz"),
    absolute("Absolute Batman 026 (2026) (Digital) (Shan-Empire).cbz"),
    absolute("Absolute Batman 025 (2026) (Digital) (Shan-Empire).cbz", { extra: true }),
  ]) {
    const [decision] = decide(absoluteTarget, [hit]);
    assert.equal(bookOffer(absoluteTarget, hit, decision), undefined);
  }
  // A separately catalogued later run is not mistaken for the ongoing earlier series.
  const earlierRun = catalog.find((entry) => entry.id === "superior-2013")!;
  const earlierTarget: Target = { data: earlierRun, season: 1, units: [1] };
  const otherRun = comic("Superior Spider-Man #1 (2023) (Digital)");
  const [otherDecision] = decide(earlierTarget, [otherRun]);
  assert.equal(bookOffer(earlierTarget, otherRun, otherDecision), undefined);
  assert.equal(bookDecision(earlierTarget, otherDecision).outcome, "reject");
});

test("acquisition enforces the discovery finished?:boolean policy for later-year comic offers", () => {
  const series = (name: string, year: number): Title => ({
    id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name,
    year,
    kind: "comic",
    aliases: [],
  });
  const check = (title: Title, name: string, unit: number) => {
    const hit: Hit = {
      provider: "getcomics",
      ref: "/comics/policy/",
      name,
      issuer: "Shan-Empire",
      mirrors: ["pixeldrain:Abs025"],
      bytes: 2048,
    };
    const target: Target = { data: title, season: 1, units: [unit] };
    const [decision] = decide(target, [hit]);
    const offer = bookOffer(target, hit, decision);
    return { offer, decided: bookDecision(target, decision) };
  };
  const absolute = catalog.find((entry) => entry.id === "absolute")!;
  const continueName = "Absolute Batman 025 (2026) (Digital) (Shan-Empire).cbz";
  const finished = {
    ...absolute,
    finished: true,
    ongoing: true,
    status: "ongoing",
  } as Title;
  const blocked = check(finished, continueName, 25);
  assert.equal(blocked.offer, undefined);
  assert.equal(blocked.decided.outcome, "reject");
  // Same-year issues remain valid for an explicitly finished run.
  const sameYear = check(finished, "Absolute Batman 025 (2024) (Digital).cbz", 25);
  assert.ok(sameYear.offer);
  const ongoing = {
    ...absolute,
    finished: false,
    ongoing: false,
    status: "ended",
  } as Title;
  const allowed = check(ongoing, continueName, 25);
  assert.ok(allowed.offer);
  assert.equal(allowed.offer.unit, 25);
  assert.equal(allowed.decided.outcome, "review");
  assert.deepEqual(allowed.decided.units, [25]);
  // Built-in catalog runs without explicit status use the recent unique-run fallback.
  assert.ok(check(absolute, continueName, 25).offer);
  assert.equal(
    check(absolute, "Absolute Batman 025 (2027) (Digital) (Shan-Empire).cbz", 25).offer,
    undefined,
  );
  const explicitRemote = check(ongoing, "Absolute Batman 025 (2027) (Digital).cbz", 25);
  assert.ok(explicitRemote.offer);
  // Earlier years never qualify, regardless of ongoing evidence.
  assert.equal(
    check(ongoing, "Absolute Batman 025 (2023) (Digital) (Shan-Empire).cbz", 25).offer,
    undefined,
  );
  // Another catalog run is never matched by later-year issues.
  const superior = catalog.find((entry) => entry.id === "superior-2013")!;
  const multi = { ...superior, finished: false, ongoing: true } as Title;
  const otherRun = check(multi, "Superior Spider-Man #1 (2026) (Digital)", 1);
  assert.equal(otherRun.offer, undefined);
  assert.equal(otherRun.decided.outcome, "reject");
  // Unknown non-catalog later-year titles require explicit ongoing evidence.
  const unknown = series("Nightwing", 2024);
  const plainUnknown = check(unknown, "Nightwing 001 (2026) (Digital).cbz", 1);
  assert.equal(plainUnknown.offer, undefined);
  assert.equal(plainUnknown.decided.outcome, "reject");
  for (const evidence of [
    { finished: false },
    { ongoing: true },
    { status: "ongoing" },
    { status: "continuing" },
    { status: "running" },
    { status: "present" },
  ])
    assert.ok(
      check({ ...unknown, ...evidence } as Title, "Nightwing 001 (2026) (Digital).cbz", 1).offer,
    );
  assert.equal(
    check(
      { ...unknown, ongoing: true, status: "ongoing", finished: true } as Title,
      "Nightwing 001 (2026) (Digital).cbz",
      1,
    ).offer,
    undefined,
  );
  assert.equal(
    check({ ...unknown, status: "ended" } as Title, "Nightwing 001 (2026) (Digital).cbz", 1).offer,
    undefined,
  );
  const catalogCopy = { ...series("Absolute Batman", 2024), id: "copy-absolute" };
  assert.equal(check(catalogCopy, continueName, 25).offer, undefined);
  assert.ok(check({ ...catalogCopy, finished: false } as Title, continueName, 25).offer);
  // Spin-offs, loose volumes, collections and variants stay rejected even when ongoing.
  for (const name of [
    "Absolute Batman: Beyond Ark-M #1 (2026)",
    "Absolute Batman Beyond Ark-M #1 (2026)",
    "Absolute Batman Vol. 1 #1 (2026)",
    "Absolute Batman #1 (2026) Variant Cover",
    "Absolute Batman TPB #1 (2026)",
  ])
    assert.equal(check({ ...absolute, finished: false } as Title, name, 1).offer, undefined);
});

class SearchMemory {
  readonly titles = new Map<string, Title>();
  readonly requests: { id: string; actor: string; title: string; season: number; units: number[] }[] =
    [];
  readonly searches = new Map<
    string,
    {
      request: string;
      phase: string;
      due: Date;
      expires: Date;
      attempt: number;
      revision: number;
      changed: Date;
      summary: string;
      enabled: boolean;
    }
  >();
  readonly discoveries = new Map<
    string,
    {
      request: string;
      key: string;
      release: Hit;
      decision: {
        key: string;
        outcome: string;
        reasons: string[];
        units: number[];
        [key: string]: unknown;
      };
      priority: number;
      attempt: number;
      rejected: boolean;
      accepted: boolean;
      pack: boolean;
    }
  >();
  readonly assets = new Map<
    string,
    { id: string; title: string; season: number; unit: number; state: string }
  >();
  readonly editions: {
    title: string;
    id: string;
    format: string;
    language: string;
    quality: number;
    volume_number: number;
    first_unit: number;
    last_unit: number;
    released: string;
  }[] = [];
  readonly mangaIntents = new Map<string, string>();
  readonly steps = new Map<
    string,
    {
      asset: string;
      request: string;
      key: string;
      state: string;
      revision: number;
      progress: number;
      progress_at: Date;
      error: string | null;
      failures: number;
    }
  >();
  readonly trusted = new Set<string>();
  readonly logs: { request?: string; code: string; detail: string }[] = [];
  readonly alerts: string[] = [];
  readonly pool = {
    query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    connect: async () => ({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      release: () => {},
    }),
  };

  seed(title: Title, actor = "local", units = [1]) {
    this.titles.set(title.id, title);
    const request = crypto.randomUUID();
    this.requests.push({ id: request, actor, title: title.id, season: 1, units: [...units] });
    this.searches.set(request, {
      request,
      phase: "searching",
      due: new Date(0),
      expires: new Date(Date.now() + 86400000),
      attempt: 0,
      revision: 0,
      changed: new Date(),
      summary: "",
      enabled: false,
    });
    for (const unit of units)
      this.assets.set(`${title.id}|1|${unit}`, {
        id: crypto.randomUUID(),
        title: title.id,
        season: 1,
        unit,
        state: "needs_source",
      });
    return request;
  }

  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }

  private query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const lower = sql.toLowerCase();
    const p = params;
    if (lower.startsWith("select pg_try_advisory_lock")) return this.ok([{ ok: true }], 1);
    if (lower.startsWith("select pg_advisory_xact_lock")) return this.ok([], 0);
    if (lower.startsWith("select r.id from requests r join searches s on s.request=r.id join requests cur")) {
      const [actor, titleId, season, request, units] = [
        String(p[0]),
        String(p[1]),
        Number(p[2]),
        String(p[3]),
        Array.isArray(p[4]) ? p[4].map(Number) : [],
      ];
      const currentIndex = this.requests.findIndex((row) => row.id === request);
      if (currentIndex < 0) return this.ok([], 0);
      if (this.logs.some((row) => row.request === request && row.code === "RETRY"))
        return this.ok([], 0);
      const rows = this.requests.filter((row, index) => {
        if (index >= currentIndex || row.id === request) return false;
        if (row.actor !== actor || row.title !== titleId || row.season !== season) return false;
        if (!row.units.some((unit) => units.includes(unit))) return false;
        const sibling = this.searches.get(row.id);
        if (
          !sibling ||
          !["searching", "waiting"].includes(sibling.phase) ||
          sibling.due.getTime() > Date.now() ||
          sibling.expires.getTime() <= Date.now()
        )
          return false;
        if (this.logs.some((entry) => entry.request === row.id && entry.code === "ACQUISITION_DISABLED"))
          return false;
        return true;
      });
      return this.ok(rows.slice(0, 1).map((row) => ({ id: row.id })), rows.length ? 1 : 0);
    }
    if (lower.startsWith("update searches set due=greatest(due,now()+interval '15 seconds')")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.due = new Date(Math.max(search.due.getTime(), Date.now() + 15000));
      return this.ok([], 1);
    }
    if (lower.startsWith("select count(*)::int as n from discoveries where request=$1 and attempt=$2")) {
      const count = [...this.discoveries.values()].filter(
        (row) => row.request === String(p[0]) && row.attempt === Number(p[1]),
      ).length;
      return this.ok([{ n: count }], 1);
    }
    if (
      lower.startsWith(
        "select release->>'name' as name, decision->>'outcome' as outcome, decision->'reasons' as reasons from discoveries where request=$1 and attempt=$2",
      )
    ) {
      const rows = [...this.discoveries.values()]
        .filter((row) => row.request === String(p[0]) && row.attempt === Number(p[1]))
        .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
        .slice(0, 60)
        .map((row) => ({
          name: row.release.name,
          outcome: row.decision.outcome,
          reasons: row.decision.reasons,
        }));
      return this.ok(rows, rows.length);
    }
    if (lower.startsWith("select request from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      return search && search.revision === Number(p[1]) && search.phase !== "cancelled"
        ? this.ok([{ request: search.request }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(p[0]));
      return title ? this.ok([{ data: title }], 1) : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "select s.attempt from searches s join requests r on r.id=s.request where s.request=$1 and s.revision=$2 and s.phase<>'cancelled'",
      )
    ) {
      const request = String(p[0]);
      const revision = Number(p[1]);
      const key = String(p[2]);
      const search = this.searches.get(request);
      const enabled =
        !!search &&
        (search.enabled ||
          !this.logs.some(
            (row) => row.request === request && row.code === "ACQUISITION_DISABLED",
          ));
      const discovery = this.discoveries.get(`${request}|${key}`);
      return search &&
        enabled &&
        search.revision === revision &&
        search.phase !== "cancelled" &&
        search.expires.getTime() > Date.now() &&
        discovery &&
        !discovery.rejected &&
        discovery.decision.outcome !== "reject"
        ? this.ok([{ attempt: search.attempt }], 1)
        : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "select key,release,decision,pack from discoveries where request=$1 and attempt=$2 and not rejected",
      )
    ) {
      return this.ok(
        [...this.discoveries.values()]
          .filter(
            (row) =>
              row.request === String(p[0]) &&
              row.attempt === Number(p[1]) &&
              !row.rejected &&
              row.decision.outcome !== "reject",
          )
          .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
          .map((row) => ({
            key: row.key,
            release: row.release,
            decision: row.decision,
            pack: row.pack,
          })),
      );
    }
    if (
      lower.startsWith(
        "select release->>'name' as name from discoveries where request=$1 and attempt=$2",
      )
    ) {
      return this.ok(
        [...this.discoveries.values()]
          .filter(
            (row) =>
              row.request === String(p[0]) &&
              row.attempt === Number(p[1]) &&
              typeof row.release.name === "string",
          )
          .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
          .slice(0, 500)
          .map((row) => ({ name: row.release.name })),
      );
    }
    if (lower.startsWith("select data->>'year' as year from titles where data->>'kind'='comic'"))
      return this.ok([], 0);
    if (
      lower.startsWith(
        "select l.provider,l.name,l.series,l.year,l.ref,l.kind,l.format,l.issue,l.issue_from,l.issue_to from comic_intake_listings",
      )
    )
      return this.ok([], 0);
    if (
      lower.startsWith(
        "update searches set phase='transferring',due=now(),changed=now(),revision=revision+1",
      )
    ) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = "transferring";
      search.summary = String(p[1]);
      search.revision++;
      search.due = new Date();
      search.changed = new Date();
      return this.ok([], 1);
    }
    if (lower.startsWith("select scope from manga_intents where actor=$1")) {
      const scope = this.mangaIntents.get([String(p[0]), String(p[1]), String(p[2])].join("|"));
      return scope ? this.ok([{ scope }], 1) : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "select id,format,language,quality,volume_number as volume,first_unit as start,last_unit as finish",
      )
    ) {
      return this.ok(
        this.editions
          .filter((row) => row.title === String(p[0]))
          .sort(
            (a, b) =>
              a.volume_number - b.volume_number ||
              b.quality - a.quality ||
              a.id.localeCompare(b.id),
          )
          .slice(0, 500)
          .map((row) => ({
            id: row.id,
            format: row.format,
            language: row.language,
            quality: row.quality,
            volume: row.volume_number,
            start: row.first_unit,
            finish: row.last_unit,
            released: row.released,
          })),
      );
    }
    if (
      lower.startsWith(
        "select a.unit,a.state,(a.covered_by is not null) as covered_by,p.state as parent_state,s.edition_id,s.volume_number from assets a",
      )
    ) {
      return this.ok(
        [...this.assets.values()]
          .filter(
            (row) =>
              row.title === String(p[0]) &&
              row.season === Number(p[1]) &&
              (row.state === "available" || row.state === "covered"),
          )
          .sort((a, b) => a.unit - b.unit)
          .slice(0, 2000)
          .map((row) => ({
            unit: row.unit,
            state: row.state,
            covered_by: false,
            parent_state: null,
            edition_id: null,
            volume_number: null,
          })),
      );
    }
    if (lower.startsWith("select decision from discoveries where request=$1 and key=$2")) {
      const discovery = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      return discovery ? this.ok([{ decision: discovery.decision }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("select s.*,r.actor,r.season,r.title,r.units,")) {
      const [actor, like] = [String(p[0]), String(p[1])];
      const limit = Number.isFinite(Number(p[2])) ? Number(p[2]) : 15;
      const offset = Number.isFinite(Number(p[3])) ? Number(p[3]) : 0;
      const prefix = like.endsWith("%") ? like.slice(0, -1) : like;
      return this.ok(
        [...this.searches.values()]
          .flatMap((search) => {
            const request = this.requests.find((row) => row.id === search.request);
            const title = request ? this.titles.get(request.title) : undefined;
            if (!request || !title || request.actor !== actor || !search.request.startsWith(prefix))
              return [];
            return [
              {
                ...search,
                actor: request.actor,
                season: request.season,
                title: request.title,
                units: [...request.units],
                created: (request as { created?: Date }).created ?? search.changed,
                catalog_year: String(title.year),
                name: title.name,
                kind: title.kind,
                title_data: title,
                expired: search.expires.getTime() <= Date.now(),
              },
            ];
          })
          .sort(
            (a, b) =>
              Number(b.phase === "review") - Number(a.phase === "review") ||
              (a.phase === "review" && b.phase === "review"
                ? a.created.getTime() - b.created.getTime()
                : b.changed.getTime() - a.changed.getTime()) ||
              a.request.localeCompare(b.request),
          )
          .slice(offset, offset + limit),
      );
    }
    if (lower.startsWith("select * from discoveries where request=$1 and key like $2")) {
      const [request, key, attempt, anyAttempt] = [
        String(p[0]),
        String(p[1]).replace(/%$/, ""),
        Number(p[2]),
        Boolean(p[3]),
      ];
      return this.ok(
        [...this.discoveries.values()]
          .filter(
            (row) =>
              row.request === request &&
              row.key.startsWith(key) &&
              (row.attempt === attempt || anyAttempt),
          )
          .slice(0, 2),
      );
    }
    if (lower.startsWith("update searches set enabled=true where request=$1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.enabled = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set phase=$2,due=now(),changed=now(),revision=revision+1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = String(p[1]);
      search.summary = String(p[2]);
      if (p[3] === true) search.attempt = 0;
      search.revision++;
      search.changed = new Date();
      search.due = new Date();
      if (search.expires.getTime() <= Date.now())
        search.expires = new Date(Date.now() + 30 * 86400 * 1000);
      return this.ok([], 1);
    }
    if (lower.startsWith("update discoveries set accepted=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.accepted = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("update discoveries d set priority=greatest(0,d.priority-1000)")) {
      const request = String(p[0]);
      let count = 0;
      for (const row of this.discoveries.values()) {
        if (row.request !== request || row.priority < 1000) continue;
        if (
          [...this.steps.values()].some(
            (step) => step.request === request && step.key === row.key && step.failures > 0,
          )
        )
          continue;
        row.priority = Math.max(0, row.priority - 1000);
        count++;
      }
      return this.ok([], count);
    }
    if (lower.startsWith("update discoveries set priority=greatest(0,priority-1000)")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row || row.priority < 1000) return this.ok([], 0);
      row.priority = Math.max(0, row.priority - 1000);
      return this.ok([], 1);
    }
    if (lower.startsWith("select s.*,s.expires<=now() expired,r.actor,t.data")) {
      const search = this.searches.get(String(p[0]));
      if (!search || !["searching", "transferring", "review", "waiting"].includes(search.phase))
        return this.ok([], 0);
      const request = this.requests.find((row) => row.id === search.request);
      const title = request ? this.titles.get(request.title) : undefined;
      if (!request || !title) return this.ok([], 0);
      const units = [...this.assets.values()]
        .filter(
          (row) =>
            row.title === request.title &&
            row.season === request.season &&
            request.units.includes(row.unit) &&
            row.state === "needs_source",
        )
        .map((row) => row.unit)
        .sort((a, b) => a - b);
      return this.ok([
        {
          ...search,
          expired: false,
          actor: request.actor,
          data: title,
          season: request.season,
          requested: [...request.units],
          units,
        },
      ]);
    }
    if (lower.startsWith("select 1 from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      return search && search.revision === Number(p[1]) && search.phase !== "cancelled"
        ? this.ok([{ ok: 1 }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select key from discoveries where request=$1 and rejected")) {
      return this.ok(
        [...this.discoveries.values()]
          .filter((row) => row.request === String(p[0]) && row.rejected)
          .map((row) => ({ key: row.key })),
      );
    }
    if (lower.startsWith("insert into discoveries")) {
      const request = String(p[0]);
      const attempt = Number(p[1]);
      const payload = JSON.parse(String(p[2])) as {
        key: string;
        release: Hit;
        decision: { key: string; outcome: string; reasons: string[]; units: number[] };
        priority: number;
      }[];
      for (const row of payload) {
        const mapKey = `${request}|${row.key}`;
        const existing = this.discoveries.get(mapKey);
        if (existing) {
          if (existing.release.infoHash !== row.release.infoHash) existing.accepted = false;
          existing.attempt = attempt;
          existing.priority = row.priority;
          existing.release = row.release;
          existing.decision = row.decision;
        } else {
          this.discoveries.set(mapKey, {
            request,
            key: row.key,
            release: row.release,
            decision: row.decision,
            priority: row.priority,
            attempt,
            rejected: false,
            accepted: false,
            pack: false,
          });
        }
      }
      return this.ok([], payload.length);
    }
    if (lower.startsWith("select d.*,ts.actor is not null trusted from discoveries d")) {
      const [request, attempt, actor, kind] = [String(p[0]), Number(p[1]), String(p[2]), String(p[3])];
      return this.ok(
        [...this.discoveries.values()]
          .filter(
            (row) =>
              row.request === request &&
              row.attempt === attempt &&
              !row.rejected &&
              row.decision.outcome !== "reject",
          )
          .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
          .map((row) => {
            const identity = row.release.issuer ? `${row.release.provider}/${row.release.issuer}` : "";
            return {
              ...row,
              trusted: !!identity && this.trusted.has([actor, kind, identity].join("|")),
            };
          }),
      );
    }
    if (lower.startsWith("insert into search_log")) {
      this.logs.push({ request: String(p[0]), code: String(p[1]), detail: String(p[2]) });
      return this.ok([], 1);
    }
    if (lower.startsWith("select 1 from search_log where request=$1 and code='acquisition_disabled' limit 1")) {
      const rows = this.logs.some(
        (row) => row.request === String(p[0]) && row.code === "ACQUISITION_DISABLED",
      )
        ? [{ ok: 1 }]
        : [];
      return this.ok(rows, rows.length);
    }
    if (lower.startsWith("update discoveries set rejected=false,reject_source=null where request=$1")) {
      for (const row of this.discoveries.values())
        if (row.request === String(p[0])) row.rejected = false;
      return this.ok([], 1);
    }
    if (lower.startsWith("delete from content_rejections")) return this.ok([], 0);
    if (
      lower.startsWith(
        "update acquisition_steps set state='failed',error=null,failures=0,changed=now()",
      )
    )
      return this.ok([], 0);
    if (lower.startsWith("update assets set last_error=null where state='needs_source'"))
      return this.ok([], 0);
    if (lower.startsWith("update acquisition_steps set failures=0")) return this.ok([], 0);
    if (lower.startsWith("update acquisition_steps set error=$2")) return this.ok([], 0);
    if (lower.startsWith("insert into search_alerts")) {
      this.alerts.push(String(p[1]));
      return this.ok([], 1);
    }
    if (lower.startsWith("select detail from search_log where request=$1")) return this.ok([]);
    if (lower.startsWith("update searches set phase=$2,summary=$3,due=now()+$4")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = String(p[1]);
      search.summary = String(p[2]);
      search.due = new Date(Date.now() + Number(p[3]) * 1000);
      const extend = Number(p[4] ?? 0);
      if (Number.isFinite(extend) && extend > 0)
        search.expires = new Date(
          Math.max(search.expires.getTime(), Date.now() + extend * 1000),
        );
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set attempt=attempt+1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.attempt++;
      return this.ok([], 1);
    }
    if (lower.startsWith("select 1 from acquisition_steps where request=$1 and state in ("))
      return this.ok([], 0);
    if (
      lower.startsWith(
        "select state,error,request,key,revision from acquisition_steps where asset=$1 for update",
      )
    ) {
      const step = this.steps.get(String(p[0]));
      return step
        ? this.ok(
            [
              {
                state: step.state,
                error: step.error ?? null,
                request: step.request,
                key: step.key,
                revision: step.revision,
              },
            ],
            1,
          )
        : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "update acquisition_steps set revision=$4,changed=now() where asset=$1 and request=$2 and key=$3 and revision<$4",
      )
    ) {
      const step = this.steps.get(String(p[0]));
      if (
        !step ||
        step.request !== String(p[1]) ||
        step.key !== String(p[2]) ||
        step.revision >= Number(p[3])
      )
        return this.ok([], 0);
      step.revision = Number(p[3]);
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key",
      )
    )
      return this.ok([], 0);
    if (lower.startsWith("select a.id from assets a join searches s on s.request=$1")) {
      const [request, revision, title, season, unit] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        Number(p[3]),
        Number(p[4]),
      ];
      const search = this.searches.get(request);
      const enabled =
        !!search &&
        (search.enabled ||
          !this.logs.some(
            (row) => row.request === request && row.code === "ACQUISITION_DISABLED",
          ));
      if (!search || !enabled || search.revision !== revision) return this.ok([], 0);
      const asset = this.assets.get(`${title}|${season}|${unit}`);
      if (asset?.state !== "needs_source") return this.ok([], 0);
      return this.ok([{ id: asset.id }], 1);
    }
    if (lower.startsWith("insert into acquisition_steps(asset,request,key,state,revision)")) {
      const [asset, request, key, revision] = [String(p[0]), String(p[1]), String(p[2]), Number(p[3])];
      if (this.steps.has(asset)) return this.ok([], 0);
      this.steps.set(asset, {
        asset,
        request,
        key,
        state: "planned",
        revision,
        progress: 0,
        progress_at: new Date(),
        error: null,
        failures: 0,
      });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select * from acquisition_steps where asset=$1 and request=$2 and key=$3 and revision=$4",
      )
    ) {
      const step = this.steps.get(String(p[0]));
      return step &&
        step.request === String(p[1]) &&
        step.key === String(p[2]) &&
        step.revision === Number(p[3])
        ? this.ok([{ ...step }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select 1 from searches s join discoveries d on d.request=s.request")) {
      const [request, revision, key, actor, kind, identity] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        String(p[3]),
        String(p[4]),
        String(p[5]),
      ];
      const search = this.searches.get(request);
      if (!search || search.revision < revision || !search.enabled || search.phase === "cancelled")
        return this.ok([], 0);
      const discovery = this.discoveries.get(`${request}|${key}`);
      const trusted = !!identity && this.trusted.has([actor, kind, identity].join("|"));
      if (!discovery || discovery.rejected || !(discovery.accepted || trusted)) return this.ok([], 0);
      return this.ok([{ ok: 1 }], 1);
    }
    if (lower.startsWith("update acquisition_steps set state='bound'")) {
      const step = this.steps.get(String(p[0]));
      if (!step) return this.ok([], 0);
      step.state = "bound";
      step.error = null;
      step.failures = 0;
      return this.ok([], 1);
    }
    if (lower.startsWith("select l.provider,l.name,l.series,l.year,l.ref,l.kind,l.format,l.issue,l.issue_from,l.issue_to from comic_intake_listings"))
      return this.ok([], 0);
    if (
      lower.startsWith("update acquisition_steps a set state='failed',error='stalled'") ||
      lower.startsWith("select 1 from acquisition_steps a join searches s2") ||
      lower.startsWith("update discoveries d set rejected=true,reject_source='auto'")
    )
      return this.ok([], 0);
    if (lower.startsWith("select key from discoveries where request=$1 and rejected")) {
      const rows = [...this.discoveries.values()]
        .filter((row) => row.request === String(p[0]) && row.rejected)
        .map((row) => ({ key: row.key }));
      return this.ok(rows);
    }
    throw Error("UNEXPECTED_SEARCH_SQL: " + sqlText);
  };

  async tx<T>(fn: (db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<T>) {
    return fn({ query: this.query });
  }
  async event() {}
}

function searchFixture(title: Title, hit: Hit, options: { trusted?: boolean; units?: number[]; failure?: string | Error } = {}) {
  const state = new SearchMemory();
  const request = state.seed(title, "local", options.units);
  if (options.trusted) {
    const identity = hit.issuer ? hit.provider + "/" + hit.issuer : "";
    if (identity) state.trusted.add(["local", title.kind, identity].join("|"));
  }
  const discovery = new Discovery(state as unknown as State);
  discovery.collect = async () => ({ hits: [structuredClone(hit)], notes: [] });
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      if (options.failure) throw options.failure instanceof Error ? options.failure : Error(options.failure);
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
  return { state, request, transfers, searches };
}

test("Searches sends exact approved or trusted book discoveries to book acquisition without fabricating hashes", async () => {
  const hit: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: 1024,
  };
  const { state, request, transfers, searches } = searchFixture(mangaTitle, hit);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.match(state.searches.get(request)?.summary ?? "", /Approve once with \/approve/);
  assert.equal(transfers.length, 0);
  const discovery = [...state.discoveries.values()][0];
  assert.ok(discovery);
  const blockedTrust = await control(
    state.pool as unknown as PoolClient,
    "local",
    "/trust " + request + " " + discovery.key,
  );
  assert.match(blockedTrust, /Discovery only/);
  assert.equal(state.trusted.size, 0);
  assert.match(
    await control(
      state.pool as unknown as PoolClient,
      "local",
      "/approve " + request + " " + discovery.key,
    ),
    /^Approved /,
  );
  assert.equal(discovery.accepted, true);
  assert.equal(state.searches.get(request)?.enabled, true);
  assert.equal(state.trusted.size, 0);
  await searches.run(request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.source, "nyaa");
  assert.equal(plan.infoHash, nyAAHash);
  assert.equal(plan.unit, 1);
  assert.equal(plan.identity, "nyaa/uploader");
  assert.ok(!("sha256" in plan));
  assert.equal(state.searches.get(request)?.phase, "transferring");
  assert.match(state.searches.get(request)?.summary ?? "", /Verified unit 1 queued for publication/);

  // A follow-up request from the same actor uses standing trust without a new one-time approval.
  const follow = state.seed(mangaTitle);
  state.searches.get(follow)!.enabled = true;
  const identity = "nyaa/uploader";
  state.trusted.add(["local", "manga", identity].join("|"));
  await searches.run(follow);
  assert.equal(transfers.length, 2);
  const trustedPlan = transfers[1].rule;
  assert.ok(isBookPlan(trustedPlan));
  assert.equal(trustedPlan.identity, identity);
  assert.equal(trustedPlan.infoHash, nyAAHash);
  assert.equal(state.searches.get(follow)?.phase, "transferring");

  // Accepted exact book discovery still requires request acquisition to be enabled.
  const disabled = searchFixture(mangaTitle, hit);
  await disabled.searches.run(disabled.request);
  [...disabled.state.discoveries.values()][0].accepted = true;
  disabled.state.searches.get(disabled.request)!.enabled = false;
  await disabled.searches.run(disabled.request);
  assert.equal(disabled.transfers.length, 0);
  assert.match(disabled.state.searches.get(disabled.request)?.summary ?? "", /Discovery only/);
});

test("Searches runs synthetic Kagurabachi collection-first plan with scoped approval and exact file selection", async () => {
  const state = new SearchMemory();
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const units = Array.from({ length: 143 }, (_, index) => index + 1);
  const request = state.seed(title, "local", units);
  state.mangaIntents.set(`local|${title.id}|1`, "series");
  for (const unit of units) {
    if (unit === 120) {
      const asset = state.assets.get(`${title.id}|1|120`);
      if (asset) asset.state = "available";
    }
  }
  const ranges: [number, number, number][] = [
    [1, 1, 8],
    [2, 9, 18],
    [3, 19, 27],
    [4, 28, 37],
    [5, 38, 46],
    [6, 47, 56],
    [7, 57, 65],
    [8, 66, 74],
    [9, 75, 85],
  ];
  for (const [number, start, end] of ranges) {
    state.editions.push({
      title: title.id,
      id: "kagura-v" + number,
      format: "volume",
      language: "en",
      quality: 85,
      volume_number: number,
      first_unit: start,
      last_unit: end,
      released: "2024-01-01",
    });
  }
  const fixture = JSON.parse(
    fsModule.readFileSync("tests/fixtures/kagurabachi-quality.json", "utf8"),
  ) as {
    listings: {
      id: string;
      provider: string;
      title: string;
      submitter: string;
      groupClaim: string;
      infoHash: string;
      files: { name: string }[];
    }[];
  };
  const hits: Hit[] = fixture.listings.map((listing) => ({
    provider: listing.provider,
    ref: "/view/" + listing.id,
    name: listing.title,
    infoHash: listing.infoHash,
    seeds: 12,
    issuer: listing.groupClaim ?? listing.submitter,
    language: "en",
    files: listing.files.map((file) => file.name),
    bytes: listing.files.length * 3_000_000,
  }));
  const discovery = new Discovery(state as unknown as State);
  discovery.collect = async () => ({
    hits: hits.map((hit) => structuredClone(hit)),
    notes: [],
  });
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.match(state.searches.get(request)?.summary ?? "", /selected collection plan/);
  assert.equal(transfers.length, 0);
  const discoveries = [...state.discoveries.values()];
  assert.equal(discoveries.length, 3);
  assert.ok(discoveries.some((row) => row.release.ref === "/view/2106254"));
  assert.ok(discoveries.some((row) => row.release.ref === "/view/2071904"));
  assert.ok(discoveries.some((row) => row.release.ref === "/view/2188768"));
  type PlanFile = { file?: string; kind: string; number: number };
  const planFiles = discoveries.flatMap(
    (row) => (row.decision.planFiles as PlanFile[] | undefined) ?? [],
  );
  const volumeFiles = planFiles.filter((entry) => entry.kind === "volume");
  const chapterFiles = planFiles.filter((entry) => entry.kind === "chapter");
  assert.deepEqual(
    volumeFiles.map((entry) => entry.number).sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.ok(
    volumeFiles.some(
      (entry) => entry.number === 8 && /Rillant/.test(entry.file ?? ""),
    ),
  );
  assert.deepEqual(
    chapterFiles.map((entry) => entry.number).sort((a, b) => a - b),
    Array.from({ length: 34 }, (_, index) => 86 + index),
  );
  assert.ok(!planFiles.some((entry) => entry.kind === "chapter" && entry.number === 120));
  const owner = discoveries.find((row) =>
    ((row.decision.planFiles as PlanFile[] | undefined) ?? []).some(
      (entry) => entry.kind === "volume" && entry.number === 1,
    ),
  );
  assert.ok(owner);
  const ownerFiles = owner.decision.planFiles as PlanFile[];
  const unitOne = ownerFiles.find(
    (entry) => entry.kind === "volume" && entry.number === 1,
  );
  assert.equal(ownerFiles.filter((entry) => entry.kind === "volume").length > 0, true);
  assert.deepEqual(
    [...new Set(discoveries.flatMap((row) => row.decision.planMissing as number[]))],
    Array.from({ length: 23 }, (_, index) => index + 121),
  );
  assert.match(
    await control(
      state.pool as unknown as PoolClient,
      "local",
      `/approve ${request} ${owner.key}`,
    ),
    /^Approved /,
  );
  assert.equal(state.trusted.size, 0);
  assert.equal(state.discoveries.get(`${request}|${owner.key}`)?.accepted, true);
  assert.equal(state.searches.get(request)?.enabled, true);
  await searches.run(request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.file, unitOne?.file);
  assert.equal(plan.unit, 1);
  assert.deepEqual(plan.volume, { number: 1, first: 1, last: 8, edition: "kagura-v1" });
  assert.equal(plan.coverage?.includes(1), true);
  assert.equal(
    plan.infoHash,
    hits.find((hit) => hit.ref === owner.release.ref)?.infoHash,
  );
});

function kaguraGapSearch(hits: Hit[]) {
  const state = new SearchMemory();
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const units = Array.from({ length: 23 }, (_, index) => index + 121);
  const request = state.seed(title, "local", units);
  state.mangaIntents.set(`local|${title.id}|1`, "series");
  const discovery = new Discovery(state as unknown as State);
  discovery.collect = async () => ({
    hits: hits.map((hit) => structuredClone(hit)),
    notes: [],
  });
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
  return { state, request, transfers, searches, title };
}

function weeklyVizHit(week: number, chapter: number, hash: string): Hit {
  return {
    provider: "nyaa",
    ref: "/view/" + week,
    name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + week + " 2026",
    infoHash: hash,
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files: [
      "Kagurabachi " + chapter + " (2026) (Digital) (Rillant).cbz (7.1 MiB)",
      "Other Series " + chapter + ".cbz (7.0 MiB)",
    ],
    bytes: 1024,
  };
}

test("manga collection gaps auto-start weekly anthology chapters and advance after each is acquired", async () => {
  const { state, request, transfers, searches, title } = kaguraGapSearch([
    weeklyVizHit(47, 140, "1".repeat(40)),
    weeklyVizHit(49, 142, "2".repeat(40)),
  ]);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  assert.ok(state.logs.some((row) => row.request === request && row.code === "AUTO_APPROVED"));
  assert.equal(transfers.length, 0);
  await searches.run(request);
  assert.equal(transfers.length, 1);
  let plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 140);
  assert.equal(plan.file, "Kagurabachi 140 (2026) (Digital) (Rillant).cbz");
  assert.deepEqual(plan.coverage, [140]);
  assert.equal(plan.complete, true);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  // Once 140 is installed it leaves the missing set; the next later verified
  // chapter (142) is selected even though 121-139 remain missing.
  state.assets.get(`${title.id}|1|140`)!.state = "available";
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  await searches.run(request);
  assert.equal(transfers.length, 2);
  plan = transfers[1].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 142);
  assert.equal(plan.file, "Kagurabachi 142 (2026) (Digital) (Rillant).cbz");
});

test("unresolved manga volume mappings stay reviewable without creating offers, approvals or transfers", async () => {
  const run = async (
    title: Title,
    units: number[],
    editions: Array<[number, number, number] | [number, number, number, string]>,
    hits: Hit[],
  ) => {
    const state = new SearchMemory();
    const request = state.seed(title, "local", units);
    state.mangaIntents.set(`local|${title.id}|1`, "series");
    for (const [number, start, end, id] of editions) {
      state.editions.push({
        title: title.id,
        id: id ?? "edition-v" + number,
        format: "volume",
        language: "en",
        quality: 85,
        volume_number: number,
        first_unit: start,
        last_unit: end,
        released: "2024-01-01",
      });
    }
    const discovery = new Discovery(state as unknown as State);
    discovery.collect = async () => ({ hits: hits.map((hit) => structuredClone(hit)), notes: [] });
    const transfers: Job[] = [];
    const transport: Transport = {
      transfer: async (job) => {
        transfers.push(job);
        return "bound";
      },
      stop: async () => {},
    };
    const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
    await searches.run(request);
    const search = state.searches.get(request);
    assert.equal(search?.phase, "review");
    assert.equal(transfers.length, 0);
    assert.equal(state.steps.size, 0);
    assert.ok([...state.discoveries.values()].every((row) => !row.accepted && !row.rejected));
    assert.ok(!state.logs.some((row) => row.code === "AUTO_APPROVED"));
    return { state, request, summary: search?.summary ?? "" };
  };
  const nyaa = (name: string, hash: string, files?: string[]): Hit => ({
    provider: "nyaa",
    ref: "/view/" + hash,
    name,
    infoHash: hash.repeat(40),
    seeds: 20,
    language: "en",
    ...(files ? { files } : {}),
    bytes: 1024,
  });
  const dungeon = await run(
    {
      id: "mangabaka:6886",
      name: "Delicious in Dungeon",
      year: 2014,
      kind: "manga",
      aliases: ["Dungeon Meshi"],
      finished: true,
      released: 111,
      publication: { through: 111, finished: true, source: "mangabaka" },
    },
    Array.from({ length: 111 }, (_, index) => index + 1),
    [],
    [
      nyaa("Delicious in Dungeon v09 (Digital)", "a", [
        "Delicious in Dungeon v09 (Digital).cbz (100.0 MiB)",
      ]),
      nyaa("Delicious in Dungeon v01-05 (2017-2018) (Digital) (danke-Empire)", "b"),
    ],
  );
  assert.match(dungeon.summary, /uncovered chapters 1-111/);
  assert.match(dungeon.summary, /no verified English edition mapping/);
  assert.match(dungeon.summary, /volume 9/);
  assert.match(dungeon.summary, /Delicious in Dungeon v09/);
  assert.ok(dungeon.summary.includes("/retry " + dungeon.request.slice(0, 8)));

  const alita = await run(
    {
      id: "mangabaka:8221",
      name: "Battle Angel Alita",
      year: 1990,
      kind: "manga",
      aliases: ["GUNNM"],
      finished: true,
      released: 54,
      publication: { through: 54, finished: true, source: "mangabaka" },
    },
    [54],
    [
      [1, 1, 7],
      [2, 8, 12],
      [3, 13, 17],
      [4, 18, 22],
      [5, 23, 29],
      [6, 30, 35],
      [7, 36, 41],
      [8, 42, 47],
      [9, 48, 53],
    ],
    [
      nyaa(
        "Battle Angel Alita (v01-v09) (2017, New Translation Edition) (Digital) (Minutemen-Excelsior)",
        "c",
      ),
      nyaa("Battle Angel Alita - Mars Chronicle v01-11 (2018-2026) (Digital)", "d"),
    ],
  );
  assert.match(alita.summary, /uncovered chapters 54/);
  assert.match(alita.summary, /verified English edition mappings cover only 1-53/);
  assert.doesNotMatch(alita.summary, /Battle Angel Alita \(v01-v09\)/);
  assert.doesNotMatch(alita.summary, /Available Nyaa volume\/collection candidate/);
  assert.doesNotMatch(alita.summary, /Mars Chronicle/);
  assert.match(alita.summary, /\/retry /);

  const kagura = await run(
    {
      id: "mangabaka:708",
      name: "Kagurabachi",
      year: 2023,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    },
    [90, 100],
    [
      [1, 1, 8],
      [2, 9, 18],
      [3, 19, 27],
      [4, 28, 37],
      [5, 38, 46],
      [6, 47, 56],
      [7, 57, 65],
      [8, 66, 74],
      [9, 75, 85],
    ],
    [
      nyaa("Kagurabachi v08-09 (2026) (Digital) (Rillant)", "e"),
      nyaa("Kagurabachi v10-11 (2026) (Digital)", "f"),
    ],
  );
  assert.match(kagura.summary, /uncovered chapters 90,100/);
  assert.match(kagura.summary, /verified English edition mappings cover only 1-85/);
  assert.doesNotMatch(kagura.summary, /Kagurabachi v08-09/);
  assert.match(kagura.summary, /Kagurabachi v10-11/);
  assert.match(kagura.summary, /\/retry /);

  const ambiguous = await run(
    {
      id: "manga:ambiguous-ledger",
      name: "Ambiguous Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      finished: true,
      released: 30,
      publication: { through: 30, finished: true, source: "test" },
    },
    [30],
    [
      [5, 25, 29, "map-a"],
      [5, 25, 30, "map-b"],
    ],
    [nyaa("Ambiguous Ledger v05 (Digital)", "1")],
  );
  assert.match(ambiguous.summary, /uncovered chapters 30/);
  assert.match(ambiguous.summary, /ambiguous verified English edition mappings/i);
  assert.match(ambiguous.summary, /25-29/);
  assert.match(ambiguous.summary, /25-30/);
  assert.doesNotMatch(ambiguous.summary, /cover only/i);
  assert.match(ambiguous.summary, /\/retry /);

  const bounded = await run(
    {
      id: "manga:bounded-ledger",
      name: "Bounded Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      finished: true,
      released: 1000,
      publication: { through: 1000, finished: true, source: "test" },
    },
    [1000],
    Array.from({ length: 60 }, (_, index) => [
      index + 1,
      (index + 1) * 10,
      (index + 1) * 10,
      "bounded-v" + (index + 1),
    ] as [number, number, number, string]),
    [nyaa("Bounded Ledger v01-v02 (2020) (Digital)", "2")],
  );
  assert.match(bounded.summary, /uncovered chapters 1000/);
  assert.match(bounded.summary, /verified English edition mappings cover only 10,20,/);
  assert.match(bounded.summary, /…/);
  assert.match(bounded.summary, /Volume ranges are not inferred\./);
  assert.ok(bounded.summary.length <= 900, String(bounded.summary.length));
  assert.ok(bounded.summary.includes("/retry " + bounded.request.slice(0, 8)));
});

test("unresolved volume range listings do not block weekly anthology retry for ongoing manga", async () => {
  const otherPack: Hit = {
    provider: "nyaa",
    ref: "/view/2200001",
    name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
    infoHash: "1".repeat(40),
    seeds: 10,
    issuer: "Rillant",
    language: "en",
    files: ["Other Series 121.cbz (7.1 MiB)"],
    bytes: 1024,
  };
  const rangeListing: Hit = {
    provider: "nyaa",
    ref: "/view/2200002",
    name: "Kagurabachi v01-07 (2024) (Digital)",
    infoHash: "2".repeat(40),
    seeds: 10,
    language: "en",
    bytes: 1024,
  };
  const { state, request, transfers, searches } = kaguraGapSearch([otherPack, rangeListing]);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "searching");
  assert.match(state.searches.get(request)?.summary ?? "", /searching weekly anthology packs/);
  assert.doesNotMatch(state.searches.get(request)?.summary ?? "", /Review required/);
  assert.equal(transfers.length, 0);
});

test("manga collection gaps still prefer a candidate covering the earliest missing unit", async () => {
  const { state, request, transfers, searches } = kaguraGapSearch([
    weeklyVizHit(47, 140, "1".repeat(40)),
    weeklyVizHit(45, 121, "3".repeat(40)),
  ]);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  await searches.run(request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
});

test("weekly anthology exact English chapter auto-starts one unit without downloading the pack", async () => {
  const valid = weeklyVizHit(19, 121, "4".repeat(40));
  const { state, request, transfers, searches } = kaguraGapSearch([valid]);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  assert.ok(state.logs.some((row) => row.request === request && row.code === "AUTO_APPROVED"));
  assert.equal(transfers.length, 0);
  const accepted = [...state.discoveries.values()].filter((row) => row.accepted);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].decision.outcome, "review");
  await searches.run(request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
  assert.deepEqual(plan.coverage, [121]);
  assert.equal(plan.complete, true);
  assert.equal(plan.infoHash, valid.infoHash);
});

test("weekly anthology combined 126+127 pack starts one unit at a time and never duplicates a unit", async () => {
  const combined: Hit = {
    provider: "nyaa",
    ref: "/view/2109001",
    name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 30+31 2026",
    infoHash: "6".repeat(40),
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files: [
      "Kagurabachi 126 (2026) (Digital) (Rillant).cbz (7.1 MiB)",
      "Kagurabachi 127 (2026) (Digital) (Rillant).cbz (7.2 MiB)",
      "Other Series 126.cbz (7.0 MiB)",
    ],
    bytes: 2048,
  };
  const { state, request, transfers, searches, title } = kaguraGapSearch([combined]);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  assert.equal(transfers.length, 0);
  await searches.run(request);
  assert.equal(transfers.length, 1);
  let plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 126);
  assert.equal(plan.file, "Kagurabachi 126 (2026) (Digital) (Rillant).cbz");
  assert.equal(plan.infoHash, combined.infoHash);
  state.assets.get(`${title.id}|1|126`)!.state = "available";
  await searches.run(request);
  assert.equal(transfers.length, 2);
  plan = transfers[1].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 127);
  assert.equal(plan.file, "Kagurabachi 127 (2026) (Digital) (Rillant).cbz");
  assert.equal(plan.infoHash, combined.infoHash);
  assert.deepEqual(plan.coverage, [127]);
  state.assets.get(`${title.id}|1|127`)!.state = "available";
  await searches.run(request);
  assert.equal(transfers.length, 2);
  assert.equal(state.searches.get(request)?.phase, "searching");
  assert.match(state.searches.get(request)?.summary ?? "", /Uncovered chapters 121/);
});

test("weekly anthology offers reject wrong series, spin-offs, wrong year, RAW, missing and duplicate files", () => {
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const target: Target = { data: title, season: 1, units: [121, 135] };
  const pack = (
    files: string[],
    name = "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
  ): Hit => ({
    provider: "nyaa",
    ref: "/view/2108511",
    name,
    infoHash: "5".repeat(40),
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files,
    bytes: 1024,
  });
  const valid121 = pack([
    "Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)",
    "Other Series 121.cbz (7.0 MiB)",
  ]);
  const single121: Target = { ...target, units: [121] };
  const [d121] = decide(single121, [valid121]);
  const o121 = bookOffer(single121, valid121, d121);
  assert.ok(o121);
  assert.equal(o121.unit, 121);
  assert.equal(o121.plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
  assert.equal(o121.plan.complete, true);
  assert.deepEqual(o121.plan.coverage, [121]);

  const valid135 = pack(
    ["Kagurabachi 135 (2026) (Digital) (Rillant).cbz (7.1 MiB)"],
    "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 42 2026",
  );
  const single135: Target = { ...target, units: [135] };
  const [d135] = decide(single135, [valid135]);
  const o135 = bookOffer(single135, valid135, d135);
  assert.ok(o135);
  assert.equal(o135.unit, 135);
  assert.equal(o135.plan.file, "Kagurabachi 135 (2026) (Digital) (Rillant).cbz");
  assert.equal(o135.plan.complete, true);

  const combined = pack(
    [
      "Kagurabachi 126 (2026) (Digital) (Rillant).cbz",
      "Kagurabachi 127 (2026) (Digital) (Rillant).cbz",
    ],
    "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 30+31 2026",
  );
  const both: Target = { ...target, units: [126, 127] };
  const [dBoth] = decide(both, [combined]);
  const oBoth = bookOffer(both, combined, dBoth);
  assert.ok(oBoth);
  assert.equal(oBoth.unit, 126);
  assert.equal(oBoth.plan.file, "Kagurabachi 126 (2026) (Digital) (Rillant).cbz");
  const after126: Target = { ...both, availableUnits: [126] };
  const [dAfter] = decide(after126, [combined]);
  const oAfter = bookOffer(after126, combined, dAfter);
  assert.ok(oAfter);
  assert.equal(oAfter.unit, 127);
  assert.equal(oAfter.plan.file, "Kagurabachi 127 (2026) (Digital) (Rillant).cbz");
  const only127: Target = { ...target, units: [127] };
  const [d127] = decide(only127, [combined]);
  const o127 = bookOffer(only127, combined, d127);
  assert.ok(o127);
  assert.equal(o127.unit, 127);

  const unsafe = [
    pack(["Other Series 121.cbz", "Kagurabachi 122.cbz"]),
    pack(["Kagurabachi Gaiden 121.cbz"]),
    pack(["Kagurabachi (2024) 121.cbz"]),
    pack(["Kagurabachi 121 (2025) (Digital) (Rillant).cbz"]),
    pack(["Kagurabachi 121 (2026) [RAW].cbz"]),
    pack(["Kagurabachi 121 (2026) (JP).cbz"]),
    pack(["Kagurabachi 121 (2026) (JPN).cbz"]),
    pack(["Kagurabachi 121 (2026) JP.cbz"]),
    pack(["Kagurabachi_121_(2026)_JP_RAW.cbz"]),
    pack(["Kagurabachi 121 (2026) [JP_RAW].cbz"]),
    pack(["Kagurabachi 121 (2026) RAW.cbz"]),
    pack(["Kagurabachi 121 (2026) RAW Rillant.cbz"]),
    pack(["Kagurabachi 121 (2026) - RAW - Rillant.cbz"]),
    pack(["Kagurabachi 121 (2026) RAW 1080p.cbz"]),
    pack(["Kagurabachi 121 (2026) RAW v2.cbz"]),
    pack(["Kagurabachi 121 (2026) RAW Web.cbz"]),
    pack(["Kagurabachi.121.RAW.cbz"]),
    pack(["RAW Kagurabachi/Kagurabachi 121 (2026) (Digital).cbz"]),
    pack(["RAW/Kagurabachi 121 (2026) (Digital).cbz"]),
    pack(["PT/Kagurabachi 121 (2026) (Digital).cbz"]),
    pack(["PT-BR/Kagurabachi 121 (2026) (Digital).cbz"]),
    pack(["PT BR/Kagurabachi 121 (2026) (Digital).cbz"]),
    pack(["ES LATAM/Kagurabachi 121 (2026) (Digital).cbz"]),
    pack(["Kagurabachi 121 (2026) Master Edition ES.cbz"]),
    pack(["Kagurabachi 121 (2026) [JP Rillant].cbz"]),
    pack(["Kagurabachi 121 (2026) [JP-Rillant].cbz"]),
    pack(["Kagurabachi 121 (2026) [RAW Rillant].cbz"]),
    pack(["Kagurabachi 121 (2026) [Raw Rillant].cbz"]),
    pack(["Kagurabachi 121 (2026) [Jp Rillant].cbz"]),
    pack(["Kagurabachi 121 (2026) [RAW RILLANT].cbz"]),
    pack(["Kagurabachi 121 (2026) [Japan Rillant].cbz"]),
    pack(["Kagurabachi 121 (2026) Jp.cbz"]),
    pack(["Kagurabachi 121 (2026) Es.cbz"]),
    pack(["Kagurabachi 121 (2026) Pt.cbz"]),
    pack(["Kagurabachi 121 (2026) JP Rillant 121.cbz"]),
    pack(["Kagurabachi 121 (2026) [Viz Media JP].cbz"]),
    pack(["Kagurabachi 121 (2026) [Chainsaw Man 121 JP].cbz"]),
    pack(["Jp Rillant/Kagurabachi 121 (2026).cbz"]),
    pack(["raw manga/Kagurabachi 121 (2026).cbz"]),
    pack(["raw-rillant/Kagurabachi 121 (2026).cbz"]),
    pack(["es latam/Kagurabachi 121 (2026).cbz"]),
    pack(["pt-br/Kagurabachi 121 (2026).cbz"]),
    pack(["【RAW】 Kagurabachi 121 (2026).cbz"]),
    pack(["JP/Kagurabachi 121 (2026) (Digital).cbz"]),
    pack(["Kagurabachi JP 121.cbz"]),
    pack(["Kagurabachi 121 (2026) [JP].cbz"]),
    pack(["Kagurabachi 121 (2026) [Spanish].cbz"]),
    pack(["Kagurabachi 121 (Digital) (A).cbz", "Kagurabachi 121 (Digital) (B).cbz"]),
    pack(["Kagurabachi 121-122.cbz"]),
  ];
  for (const candidate of unsafe) {
    const [verdict] = decide(single121, [candidate]);
    assert.equal(
      bookOffer(single121, candidate, verdict),
      undefined,
      JSON.stringify(candidate.files),
    );
  }
  const noLanguage = { ...valid121 };
  delete noLanguage.language;
  const [dNoLanguage] = decide(single121, [noLanguage]);
  assert.equal(bookOffer(single121, noLanguage, dNoLanguage), undefined);
  const nonEnglish = { ...valid121, language: "ja" };
  const [dNonEnglish] = decide(single121, [nonEnglish]);
  assert.equal(bookOffer(single121, nonEnglish, dNonEnglish), undefined);
});

test("disabled and cancelled manga requests never auto-start anthology chapters", async () => {
  const disabled = kaguraGapSearch([weeklyVizHit(19, 121, "7".repeat(40))]);
  disabled.state.logs.push({
    request: disabled.request,
    code: "ACQUISITION_DISABLED",
    detail: "Acquisition disabled",
  });
  await disabled.searches.run(disabled.request);
  assert.equal(disabled.transfers.length, 0);
  assert.equal(disabled.state.searches.get(disabled.request)?.phase, "review");
  assert.ok(!disabled.state.logs.some((row) => row.code === "AUTO_APPROVED"));
  assert.ok([...disabled.state.discoveries.values()].every((row) => !row.accepted));

  const cancelled = kaguraGapSearch([weeklyVizHit(19, 121, "8".repeat(40))]);
  cancelled.state.searches.get(cancelled.request)!.phase = "cancelled";
  await cancelled.searches.run(cancelled.request);
  assert.equal(cancelled.transfers.length, 0);
  assert.equal(cancelled.state.searches.get(cancelled.request)?.phase, "cancelled");
  assert.ok(!cancelled.state.logs.some((row) => row.code === "AUTO_APPROVED"));
});

test("manga chapter gaps resume anthology discovery instead of parking for a day", async () => {
  const state = new SearchMemory();
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const units = [121, 140];
  const request = state.seed(title, "local", units);
  state.mangaIntents.set(`local|${title.id}|1`, "series");
  const discovery = new Discovery(state as unknown as State);
  const calls: Hit[][] = [[weeklyVizHit(47, 140, "1".repeat(40))], [weeklyVizHit(45, 121, "3".repeat(40))]];
  let collected = 0;
  discovery.collect = async () => {
    const hits = calls[Math.min(collected, calls.length - 1)];
    collected++;
    return { hits: hits.map((hit) => structuredClone(hit)), notes: [] };
  };
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
  await searches.run(request);
  assert.equal(collected, 1);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  await searches.run(request);
  assert.equal(transfers.length, 1);
  state.assets.get(`${title.id}|1|140`)!.state = "available";
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "searching");
  assert.match(state.searches.get(request)?.summary ?? "", /Uncovered chapters 121/);
  assert.doesNotMatch(state.searches.get(request)?.summary ?? "", /Retrying daily/);
  await searches.run(request);
  assert.equal(collected, 2);
  assert.equal(state.searches.get(request)?.phase, "transferring");
  await searches.run(request);
  assert.equal(transfers.length, 2);
  const plan = transfers[1].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
});

test("overlapping comic searches defer without provider work and an explicit retry forces one", async () => {
  const title: Title = {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: ["300 Frank Miller", "Frank Miller 300"],
    finished: true,
    released: 5,
  };
  const hit: Hit = {
    provider: "getcomics",
    ref: "/comics/300/",
    name: "300 #1 \u2013 5 (1998)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const state = new SearchMemory();
  const first = state.seed(title, "local", [1, 2, 3]);
  const second = state.seed(title, "local", [2, 3, 4]);
  const discovery = new Discovery(state as unknown as State);
  let calls = 0;
  discovery.collect = async () => {
    calls++;
    return { hits: [structuredClone(hit)], notes: [] };
  };
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
  await searches.run(second);
  assert.equal(calls, 0);
  assert.equal(state.searches.get(first)?.phase, "searching");
  assert.equal(state.searches.get(second)?.attempt, 0);
  assert.ok((state.searches.get(second)?.due.getTime() ?? 0) > Date.now());
  assert.equal([...state.discoveries.values()].filter((row) => row.request === second).length, 0);
  assert.equal(state.logs.filter((row) => row.request === second).length, 0);
  state.logs.push({ request: second, code: "RETRY", detail: "Search queued again." });
  await searches.run(second);
  assert.equal(calls, 1);
  assert.ok(
    [...state.discoveries.values()].some(
      (row) => row.request === second && row.decision.outcome === "review",
    ),
  );
});

test("overlap deferral treats only runnable older requests as blocking", async () => {
  const title: Title = {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: ["300 Frank Miller", "Frank Miller 300"],
    finished: true,
    released: 5,
  };
  const hit: Hit = {
    provider: "getcomics",
    ref: "/comics/300/",
    name: "300 #1 \u2013 5 (1998)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const engineFor = (state: SearchMemory, count: () => void) => {
    const discovery = new Discovery(state as unknown as State);
    discovery.collect = async () => {
      count();
      return { hits: [structuredClone(hit)], notes: [] };
    };
    return new Searches(
      state as unknown as State,
      { transfer: async () => "bound", stop: async () => {} },
      discovery,
      async () => [],
    );
  };
  // Older sibling waiting and due now blocks the newer overlapping search.
  {
    const state = new SearchMemory();
    const older = state.seed(title, "local", [1, 2]);
    const newer = state.seed(title, "local", [2, 3]);
    const olderSearch = state.searches.get(older)!;
    olderSearch.phase = "waiting";
    olderSearch.attempt = 1;
    olderSearch.due = new Date(Date.now() - 1000);
    let calls = 0;
    await engineFor(state, () => calls++).run(newer);
    assert.equal(calls, 0);
    assert.equal(state.searches.get(newer)?.attempt, 0);
    assert.equal([...state.discoveries.values()].length, 0);
    assert.ok((state.searches.get(newer)?.due.getTime() ?? 0) > Date.now());
  }
  // A searching sibling backed off into the future does not block the newer search.
  {
    const state = new SearchMemory();
    const older = state.seed(title, "local", [1, 2]);
    const newer = state.seed(title, "local", [2, 3]);
    const olderSearch = state.searches.get(older)!;
    olderSearch.phase = "searching";
    olderSearch.attempt = 1;
    olderSearch.due = new Date(Date.now() + 60_000);
    let calls = 0;
    await engineFor(state, () => calls++).run(newer);
    assert.equal(calls, 1);
    assert.ok(
      [...state.discoveries.values()].some(
        (row) => row.request === newer && row.decision.outcome === "review",
      ),
    );
  }
});

test("repeated empty comic discovery stops daily retries with a clear retry hint", async () => {
  const title: Title = {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: ["300 Frank Miller", "Frank Miller 300"],
    finished: true,
    released: 5,
  };
  const state = new SearchMemory();
  const request = state.seed(title, "local", [1]);
  const discovery = new Discovery(state as unknown as State);
  let calls = 0;
  discovery.collect = async () => {
    calls++;
    return { hits: [], notes: [] };
  };
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
  await searches.run(request);
  assert.equal(calls, 1);
  const first = state.searches.get(request);
  assert.ok(first);
  assert.equal(first.phase, "waiting");
  assert.match(first.summary, /first full search/i);
  first.due = new Date(0);
  await searches.run(request);
  assert.equal(calls, 2);
  const stopped = state.searches.get(request);
  assert.ok(stopped);
  assert.equal(stopped.phase, "waiting");
  assert.match(stopped.summary, /No GetComics listings found; automatic retries stopped/);
  assert.match(stopped.summary, /Use \/retry or add a year/);
  assert.ok(stopped.summary.includes("/history " + request.slice(0, 8)));
  assert.ok(stopped.due.getTime() > Date.now() + 6 * 86400 * 1000);
  // Cooldown expiry covers the stopped status instead of expiring earlier.
  assert.ok(stopped.expires.getTime() > Date.now() + 29 * 86400 * 1000);
  assert.ok(stopped.expires.getTime() + 1000 >= stopped.due.getTime());
  // Explicit /retry revives a stopped search even after it would have expired.
  stopped.expires = new Date(Date.now() - 1000);
  assert.match(
    await control(state.pool as unknown as PoolClient, "local", `/retry ${request.slice(0, 8)}`),
    /Search queued again/,
  );
  const revived = state.searches.get(request);
  assert.ok(revived);
  assert.equal(revived.phase, "searching");
  assert.equal(revived.attempt, 0);
  assert.ok(revived.expires.getTime() > Date.now() + 29 * 86400 * 1000);
  await searches.run(request);
  assert.equal(calls, 3);
  assert.doesNotMatch(
    state.searches.get(request)?.summary ?? "",
    /automatic retries stopped/,
  );
});

test("noisy comic runs cap persisted rejects while keeping real review candidates", async () => {
  const title: Title = {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: ["300 Frank Miller", "Frank Miller 300"],
    finished: true,
    released: 5,
  };
  const state = new SearchMemory();
  const request = state.seed(title, "local", [1, 2, 3, 4, 5]);
  const real: Hit = {
    provider: "getcomics",
    ref: "/comics/300/",
    name: "300 #1 \u2013 5 (1998)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const noise: Hit[] = Array.from({ length: 100 }, (_, index) => ({
    provider: "getcomics",
    ref: `/dc/noise-${index}/`,
    name: index % 2 ? `Udemy 300 Lesson ${index} (2024)` : `X-Men 300 Tales ${index} (2024)`,
    issuer: "getcomics-uploader",
    bytes: 1024,
  }));
  const discovery = new Discovery(state as unknown as State);
  discovery.collect = async () => ({
    hits: [structuredClone(real), ...noise.map((hit) => structuredClone(hit))],
    notes: [],
  });
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const searches = new Searches(state as unknown as State, transport, discovery, async () => []);
  await searches.run(request);
  const rows = [...state.discoveries.values()].filter((row) => row.request === request);
  assert.ok(rows.length <= 41, "persisted discoveries: " + rows.length);
  assert.ok(rows.filter((row) => row.decision.outcome === "reject").length <= 40);
  const kept = rows.find((row) => row.release.name === "300 #1 \u2013 5 (1998)");
  assert.ok(kept);
  assert.equal(kept.decision.outcome, "review");
  assert.equal(kept.rejected, false);
});

test("generated comic title gets a reviewable real TPB listing through search", async () => {
  const title: Title = {
    id: "getcomics:mister-miracle:2019",
    name: "Mister Miracle",
    year: 2019,
    kind: "comic",
    aliases: [],
  };
  const hit: Hit = {
    provider: "getcomics",
    ref: "/comics/mister-miracle-tpb/",
    name: "Mister Miracle (TPB) (2019)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const { state, request, searches } = searchFixture(title, hit, {
    units: Array.from({ length: 12 }, (_, index) => index + 1),
  });
  await searches.run(request);
  const rows = [...state.discoveries.values()].filter((row) => row.request === request);
  assert.ok(rows.length > 0);
  assert.equal(rows[0]?.decision.outcome, "review");
  const planFiles = (rows[0]?.decision as Record<string, unknown> | undefined)?.planFiles;
  assert.ok(Array.isArray(planFiles) && planFiles.length === 1);
  assert.match(state.searches.get(request)?.summary ?? "", /Review source/);
});

test("Searches preserves review for packs and forwards direct GetComics PixelDrain issues", async () => {
  const pack: Hit = {
    provider: "nyaa",
    ref: "/view/2",
    name: "Paper Comet c001-c003 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001-c003.cbz"],
    bytes: 1024,
  };
  const { state, request, transfers, searches } = searchFixture(mangaTitle, pack);
  await searches.run(request);
  const discovery = [...state.discoveries.values()][0];
  discovery.accepted = true;
  discovery.pack = true;
  state.trusted.add("local|manga|nyaa/uploader");
  state.searches.get(request)!.enabled = true;
  await searches.run(request);
  assert.equal(transfers.length, 0);
  assert.equal(state.searches.get(request)?.phase, "review");

  const issue: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const comic = searchFixture(comicTitle, issue);
  await comic.searches.run(comic.request);
  comic.state.searches.get(comic.request)!.enabled = true;
  [...comic.state.discoveries.values()][0].accepted = true;
  await comic.searches.run(comic.request);
  assert.equal(comic.transfers.length, 1);
  const plan = comic.transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.source, "pixeldrain");
  assert.deepEqual(plan.ids, ["Abcd1234"]);
  assert.equal(plan.identity, "getcomics/getcomics-uploader");
});

test("Searches holds PixelDrain budget and quota depletion as visible retry without rejecting discovery", async () => {
  for (const code of ["PIXELDRAIN_BUDGET", "PIXELDRAIN_QUOTA"]) {
    const issue: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors: ["pixeldrain:Abcd1234"],
      bytes: 2048,
    };
    const comic = searchFixture(comicTitle, issue, { failure: code });
    await comic.searches.run(comic.request);
    comic.state.searches.get(comic.request)!.enabled = true;
    [...comic.state.discoveries.values()][0].accepted = true;
    await comic.searches.run(comic.request);
    const search = comic.state.searches.get(comic.request);
    assert.equal(search?.phase, "transferring");
    assert.match(search?.summary ?? "", new RegExp(code + ".*retry pending"));
    assert.ok(search && search.due.getTime() > Date.now() + 3000 * 1000);
    assert.equal([...comic.state.discoveries.values()][0].rejected, false);
    assert.equal(comic.transfers.length, 0);
  }
});

test("Searches shows the missing space detail for LOW_SPACE retry", async () => {
  const issue: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const comic = searchFixture(comicTitle, issue, {
    failure: lowSpace(3 * 2 ** 30, 1 * 2 ** 30),
  });
  await comic.searches.run(comic.request);
  comic.state.searches.get(comic.request)!.enabled = true;
  [...comic.state.discoveries.values()][0].accepted = true;
  await comic.searches.run(comic.request);
  const search = comic.state.searches.get(comic.request);
  assert.equal(search?.phase, "transferring");
  assert.equal(search?.summary, "Not enough free space: need 3.0 GB, 1.0 GB free. · retry pending");
  assert.equal([...comic.state.discoveries.values()][0].rejected, false);
  assert.equal(comic.transfers.length, 0);
});

test("book approvals reject packs, extras and unsafe sources while other media keep manifest permission", async () => {
  function seed(title: Title, release: Hit, decision?: Record<string, unknown>) {
    const state = new SearchMemory();
    const request = state.seed(title);
    state.searches.get(request)!.attempt = 1;
    const key = "abcdef0123456789abcdef01";
    state.discoveries.set(`${request}|${key}`, {
      request,
      key,
      release,
      decision: { key, outcome: "review", reasons: [], units: [1], ...decision },
      priority: 0,
      attempt: 1,
      rejected: false,
      accepted: false,
      pack: false,
    });
    return { state, request, key };
  }
  const base: Hit = {
    provider: "nyaa",
    ref: "/view/2",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: 1024,
  };
  for (const hit of [
    {
      ...base,
      name: "Paper Comet c001-c003 (2026) (Digital) (English)",
      files: ["Paper Comet c001-c003.cbz"],
    },
    { ...base, extra: true },
    { ...base, files: ["Paper Comet c001.cbz", "extra.cbz"] },
    { ...base, files: ["Paper Comet c001.zip"] },
    { ...base, seeds: 0 },
  ]) {
    const { state, request, key } = seed(mangaTitle, hit);
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/approve ${request} ${key}`),
      /Discovery only/,
    );
    assert.equal(state.searches.get(request)?.enabled, false);
    assert.equal(state.discoveries.get(`${request}|${key}`)?.accepted, false);
  }
  const unsafe: Hit = {
    provider: "getcomics",
    ref: "/dls/unsafe-source/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: [],
    bytes: 2048,
  };
  const denied = seed(comicTitle, unsafe);
  assert.match(
    await control(
      denied.state.pool as unknown as PoolClient,
      "local",
      `/approve ${denied.request} ${denied.key}`,
    ),
    /Discovery only/,
  );
  assert.equal(denied.state.searches.get(denied.request)?.enabled, false);

  const exact = seed(mangaTitle, base);
  assert.match(
    await control(
      exact.state.pool as unknown as PoolClient,
      "local",
      `/pack ${exact.request} ${exact.key}`,
    ),
    /Discovery only/,
  );
  assert.equal(exact.state.discoveries.get(`${exact.request}|${exact.key}`)?.pack, false);

  const movie = catalog.find((entry) => entry.id === "tmdb:1858")!;
  const other: Hit = {
    provider: "prowlarr",
    ref: "1:abc",
    name: "Transformers 2007 1080p WEB-DL",
    infoHash: "c".repeat(40),
    seeds: 5,
    issuer: "Example",
    bytes: 1024,
  };
  const movieState = seed(movie, other);
  assert.match(
    await control(
      movieState.state.pool as unknown as PoolClient,
      "local",
      `/approve ${movieState.request} ${movieState.key}`,
    ),
    /Discovery only\. Verify permissions/,
  );
  assert.equal(movieState.state.searches.get(movieState.request)?.enabled, false);
  assert.equal(
    movieState.state.discoveries.get(`${movieState.request}|${movieState.key}`)?.accepted,
    false,
  );
});

test("Nyaa book acquisition normalizes CBZ, binds normalized hash and bytes and preserves original", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const normalized = await normalizeBook(book, mangaTitle, 1, true);
  const hash = digest(normalized);
  const originalHash = digest(book);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(mangaTarget, [release]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz"), book],
  ]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const qb = {
    ...(qbit.qb as unknown as Record<string, unknown>),
    forget: async () => {
      throw Error("TORRENT_MISSING");
    },
  } as unknown as QBittorrent;
  const acquisition = newBookAcquisition(fixture.state, storage, qb);
  const job = bookJob(offer.plan, fixture);
  const file = {
    name: "Paper Comet c001.cbz",
    index: 3,
    size: book.length,
    priority: 0,
    progress: 0,
  };

  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(qbit.calls, [
      ["managed", nyAAHash],
      ["stage", "magnet:?xt=urn:btih:" + nyAAHash, true],
    ]);
    assert.equal(fixture.step.state, "staging");
    assert.equal(fixture.sources.length, 0);
    assert.equal(published.length, 0);

    qbit.set({ state: "metaDL", files: [] });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "pending");
    assert.equal(fixture.step.state, "staging");

    qbit.set({ state: "stoppedDL", files: [file] });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "pending");
    assert.deepEqual(qbit.calls.at(-1), ["start", nyAAHash, [3]]);
    assert.equal(fixture.step.state, "downloading");

    qbit.set({ state: "downloading", files: [{ ...file, priority: 1, progress: 0.5 }] });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "pending");
    assert.equal(fixture.step.progress, Math.floor(book.length * 0.5));
    assert.equal(fixture.sources.length, 0);

    qbit.set({ state: "downloading", files: [{ ...file, priority: 1, progress: 1 }] });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.deepEqual(qbit.calls.at(-1), ["managed", nyAAHash]);
    assert.equal(fixture.step.state, "bound");
    assert.equal(fixture.asset.state, "queued");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][0], fixture.asset.id);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][2], hash + ".cbz");
    assert.equal(fixture.sources[0][3], normalized.length);
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.notEqual(hash, originalHash);
    assert.equal(
      files.get(join("virtual", "Downloads", "Complete", hash + ".cbz"))!.equals(normalized),
      true,
    );
    assert.equal(
      files.has(join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz")),
      false,
      "the imported source is moved, not copied",
    );
    assert.equal(quarantine.length, 0);
    assert.deepEqual(fixture.approvals, [
      [fixture.request, 1, fixture.key, "local", "manga", "nyaa/uploader", nyAAHash],
    ]);
    const info = await inspectBook(normalized);
    assert.equal(info.info.Series, "Paper Comet");
    assert.equal(info.info.Number, 1);
    assert.equal(info.info.Year, 2026);
    assert.equal(info.info.LanguageISO, "en");
  });
});

test("book torrent checking uses the shared six-hour progress-based USB stall rule", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(mangaTarget, [release]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz"), book],
  ]);
  const { storage } = virtualStorage(files);
  const qbit = fakeQbit();
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  const file = {
    name: "Paper Comet c001.cbz",
    index: 0,
    size: book.length,
    priority: 1,
    progress: 0,
  };
  await withVirtualFs(files, async () => {
    qbit.set({ state: "checkingDL", files: [file] });
    fixture.step.state = "downloading";
    fixture.step.progress = 0;
    fixture.step.progress_at = new Date(Date.now() - 31 * 60 * 1000);
    fixture.step.changed = new Date(Date.now() - 31 * 60 * 1000);
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "pending");

    qbit.set({ state: "checkingDL", files: [{ ...file, progress: 0.5 }] });
    fixture.step.progress = 0;
    fixture.step.progress_at = new Date(Date.now() - 31 * 60 * 1000);
    fixture.step.changed = new Date(Date.now() - 31 * 60 * 1000);
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "pending");
    assert.equal(fixture.step.progress, Math.floor(book.length * 0.5));

    qbit.set({ state: "checkingDL", files: [file] });
    fixture.step.progress = 0;
    fixture.step.progress_at = new Date(Date.now() - 7 * 60 * 60 * 1000);
    fixture.step.changed = new Date(Date.now() - 7 * 60 * 60 * 1000);
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "pending");

    fixture.step.progress = 0;
    fixture.step.progress_at = new Date(Date.now() - 7 * 60 * 60 * 1000);
    fixture.step.changed = new Date();
    await assert.rejects(
      acquisition.transfer(refreshJob(job, fixture), async () => true),
      /CHECKING_TIMEOUT/,
    );
  });
});

test("book torrents keep owner pause and app-stopped restart behavior", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(mangaTarget, [release]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz"), book],
  ]);
  const { storage } = virtualStorage(files);
  const qbit = fakeQbit();
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  const file = {
    name: "Paper Comet c001.cbz",
    index: 0,
    size: book.length,
    priority: 1,
    progress: 0.5,
  };
  await withVirtualFs(files, async () => {
    fixture.step.state = "downloading";
    fixture.step.progress = Math.floor(book.length * 0.5);
    fixture.step.error = null;
    qbit.set({ state: "stoppedDL", files: [file] });
    qbit.calls.length = 0;
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "pending");
    assert.deepEqual(qbit.calls, [["managed", nyAAHash]]);
    assert.equal(fixture.step.error, "OWNER_PAUSED");

    qbit.calls.length = 0;
    assert.equal(
      await acquisition.transfer(
        { ...refreshJob(job, fixture), error: "OWNER_PAUSED" },
        async () => true,
      ),
      "pending",
    );
    assert.deepEqual(qbit.calls, [["managed", nyAAHash]]);

    qbit.set({ state: "downloading", files: [file] });
    qbit.calls.length = 0;
    assert.equal(
      await acquisition.transfer(
        { ...refreshJob(job, fixture), error: "OWNER_PAUSED" },
        async () => true,
      ),
      "pending",
    );
    assert.deepEqual(qbit.calls, [["managed", nyAAHash]]);
    assert.equal(fixture.step.error, null);

    qbit.set({ state: "stoppedDL", files: [file] });
    qbit.calls.length = 0;
    assert.equal(
      await acquisition.transfer(
        { ...refreshJob(job, fixture), error: "APP_STOPPED" },
        async () => true,
      ),
      "pending",
    );
    assert.deepEqual(qbit.calls, [
      ["managed", nyAAHash],
      ["start", nyAAHash, [0]],
    ]);
  });
});

test("legacy qBittorrent paused state names keep book torrents owner-paused", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const offer = bookOffer(mangaTarget, release, decide(mangaTarget, [release])[0]);
  assert.ok(offer);
  const file = {
    name: "Paper Comet c001.cbz",
    index: 0,
    size: book.length,
    priority: 1,
    progress: 0.5,
  };
  for (const torrentState of ["pausedDL", "pausedUP"]) {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    fixture.step.state = "downloading";
    fixture.step.progress = Math.floor(book.length * 0.5);
    fixture.step.error = null;
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    const qbit = fakeQbit();
    qbit.set({ state: torrentState, files: [file] });
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await withVirtualFs(files, async () => {
      assert.equal(
        await acquisition.transfer(job, async () => true),
        "pending",
        torrentState,
      );
    });
    assert.deepEqual(qbit.calls, [["managed", nyAAHash]], torrentState);
    assert.equal(fixture.step.error, "OWNER_PAUSED", torrentState);
  }
});

test("old book running and waiting steps tolerate app downtime after upgrade", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const offer = bookOffer(mangaTarget, release, decide(mangaTarget, [release])[0]);
  assert.ok(offer);
  const old = new Date(Date.now() - 2 * 86400000);
  const file = {
    name: "Paper Comet c001.cbz",
    index: 0,
    size: book.length,
    priority: 1,
    progress: 0.5,
  };
  for (const [torrentState, stepState] of [
    ["downloading", "downloading"],
    ["metaDL", "staging"],
    ["metaDL", "planned"],
  ] as const) {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    fixture.step.state = stepState;
    fixture.step.progress = torrentState === "metaDL" ? 0 : Math.floor(book.length * 0.5);
    fixture.step.progress_at = old;
    fixture.step.changed = old;
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    const qbit = fakeQbit();
    qbit.set({ state: torrentState, files: torrentState === "metaDL" ? [] : [file] });
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await withVirtualFs(files, async () => {
      assert.equal(
        await acquisition.transfer(job, async () => true),
        "pending",
        torrentState + " " + stepState,
      );
    });
    assert.ok(
      fixture.step.progress_at.getTime() > old.getTime() + 86400000,
      torrentState + " " + stepState + " must reset its old clock once",
    );
  }
});

test("Nyaa single-file and pack paths share hash lock 56 and wait on busy without network calls", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const single: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const singleOffer = bookOffer(mangaTarget, single, decide(mangaTarget, [single])[0]);
  assert.ok(singleOffer);
  assert.equal(singleOffer.plan.file, undefined);
  const pack: Hit = {
    provider: "nyaa",
    ref: "/view/2",
    name: "Paper Comet v01,001-003 (2026) (Digital) (Group)",
    infoHash: "c".repeat(40),
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: [
      "Paper Comet v01.cbz (101.2 MiB)",
      "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
    ],
    bytes: 1024,
  };
  const packOffer = bookOffer(mangaTarget, pack, decide(mangaTarget, [pack])[0]);
  assert.ok(packOffer);
  assert.ok(packOffer.plan.file);
  for (const [label, release, offer] of [
    ["single", single, singleOffer],
    ["pack", pack, packOffer],
  ] as const) {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
      busy: true,
    });
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    const qbit = fakeQbit();
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    await withVirtualFs(files, async () => {
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "pending",
        label,
      );
    });
    assert.deepEqual(qbit.calls, [], label + " must not touch qBittorrent while busy");
    assert.ok(
      fixture.queries.some((sql) => sql.includes("pg_advisory_xact_lock(hashtextextended($1,56))")),
      label + " must take hash lock 56",
    );
    assert.ok(
      !fixture.queries.some((sql) => sql.includes("hashtextextended($1,57)")),
      label + " must not take lock 57",
    );
  }
});

test("single-file Nyaa request waits for the active owner and later continues", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const offer = bookOffer(mangaTarget, release, decide(mangaTarget, [release])[0]);
  assert.ok(offer);
  const firstFixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const secondFixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
    busy: () => ["staging", "downloading", "checking"].includes(firstFixture.step.state),
  });
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz"), book],
  ]);
  const { storage } = virtualStorage(files);
  const qbit = fakeQbit();
  const first = newBookAcquisition(firstFixture.state, storage, qbit.qb);
  const second = newBookAcquisition(secondFixture.state, storage, qbit.qb);
  const firstJob = bookJob(offer.plan, firstFixture);
  const secondJob = bookJob(offer.plan, secondFixture);
  await withVirtualFs(files, async () => {
    assert.equal(await first.transfer(firstJob, async () => true), "pending");
    assert.equal(firstFixture.step.state, "staging");
    const calls = qbit.calls.length;
    assert.equal(await second.transfer(secondJob, async () => true), "pending");
    assert.equal(qbit.calls.length, calls, "waiting request must not touch qBittorrent");
    assert.equal(secondFixture.step.state, "planned");
    await second.stop(secondJob);
    assert.equal(qbit.calls.length, calls, "cancelling the waiting request must not stop the owner");
    qbit.set({
      state: "downloading",
      files: [
        {
          name: "Paper Comet c001.cbz",
          index: 0,
          size: book.length,
          priority: 1,
          progress: 1,
        },
      ],
    });
    assert.equal(await first.transfer(refreshJob(firstJob, firstFixture), async () => true), "bound");
    assert.equal(firstFixture.step.state, "bound");
    const startsBefore = qbit.calls.filter(
      (call) => Array.isArray(call) && call[0] === "start",
    ).length;
    await assert.rejects(
      second.transfer(refreshJob(secondJob, secondFixture), async () => true),
      /ENOENT/,
    );
    assert.equal(
      qbit.calls.filter((call) => Array.isArray(call) && call[0] === "start").length,
      startsBefore,
      "the moved source is not re-downloaded",
    );
  });
});

test("single-file Nyaa cleanup refuses a hard-linked source", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(mangaTarget, [release]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-hardlink-")));
  try {
    for (const dir of [
      "Processing",
      "Quarantine",
      join("Downloads", "Incomplete"),
      join("Downloads", "Complete"),
    ])
      await fspModule.mkdir(join(root, dir), { recursive: true });
    const storage = new Storage(root);
    storage.verify = async () => ({ free: 2 ** 40, total: 2 ** 41 });
    (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move = async (
      source,
      target,
    ) => {
      await fspModule.rename(source, target);
    };
    const source = join(root, "Downloads", "Incomplete", "Paper Comet c001.cbz");
    const outside = join(root, "outside.cbz");
    await fspModule.writeFile(source, book);
    const originalPublish = storage.publish.bind(storage);
    let linked = false;
    storage.publish = async (parts: string[], name: string, bytes: Buffer) => {
      if (!linked && parts[0] === "Downloads" && parts[1] === "Complete") {
        linked = true;
        await fspModule.link(source, outside);
      }
      return originalPublish(parts, name, bytes);
    };
    const qbit = fakeQbit();
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await acquisition.transfer(job, async () => true);
    qbit.set({
      state: "downloading",
      files: [{ name: "Paper Comet c001.cbz", index: 0, size: book.length, priority: 1, progress: 1 }],
    });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.equal((await fspModule.lstat(source)).nlink, 2);
    assert.equal((await fspModule.readFile(source)).equals(book), true);
    assert.equal((await fspModule.readFile(outside)).equals(book), true);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("Nyaa book acquisition rejects multi-file packs and quarantines wrong chapter or corrupt archives", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(mangaTarget, [release]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);

  // A multi-file torrent revealed by qBittorrent metadata stays unselected.
  {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    const qbit = fakeQbit();
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await withVirtualFs(files, async () => {
      await acquisition.transfer(job, async () => true);
      qbit.set({
        state: "stoppedDL",
        files: [
          { name: "Paper Comet c001.cbz", index: 0, size: book.length, priority: 0, progress: 0 },
          { name: "Paper Comet c002.cbz", index: 1, size: book.length, priority: 0, progress: 0 },
        ],
      });
      await assert.rejects(
        acquisition.transfer(refreshJob(job, fixture), async () => true),
        /UNSUPPORTED_PACK/,
      );
      assert.equal(
        qbit.calls.some((call) => Array.isArray(call) && call[0] === "start"),
        false,
      );
      assert.equal(fixture.sources.length, 0);
    });
  }

  // Valid CBZ for another chapter is quarantined and never bound.
  {
    const wrong = await generateBook(generated, 2);
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    const path = join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz");
    const files = new Map<string, Buffer>([[path, wrong]]);
    const { storage, published, quarantine } = virtualStorage(files);
    const qbit = fakeQbit();
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await withVirtualFs(files, async () => {
      await acquisition.transfer(job, async () => true);
      qbit.set({
        state: "downloading",
        files: [
          { name: "Paper Comet c001.cbz", index: 0, size: wrong.length, priority: 1, progress: 1 },
        ],
      });
      await assert.rejects(
        acquisition.transfer(refreshJob(job, fixture), async () => true),
        /BAD_METADATA/,
      );
      assert.deepEqual(
        quarantine.map((item) => item.name),
        [digest(wrong) + ".blocked"],
      );
      assert.equal(published.length, 0);
      assert.equal(fixture.sources.length, 0);
      assert.equal(fixture.asset.state, "needs_source");
    });
  }

  // Corrupt archive bytes are quarantined instead of binding a fabricated hash.
  {
    const corrupt = Buffer.from("not a zip archive");
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    const path = join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz");
    const files = new Map<string, Buffer>([[path, corrupt]]);
    const { storage, published, quarantine } = virtualStorage(files);
    const qbit = fakeQbit();
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await withVirtualFs(files, async () => {
      await acquisition.transfer(job, async () => true);
      qbit.set({
        state: "downloading",
        files: [
          { name: "Paper Comet c001.cbz", index: 0, size: corrupt.length, priority: 1, progress: 1 },
        ],
      });
      await assert.rejects(
        acquisition.transfer(refreshJob(job, fixture), async () => true),
        /QUARANTINED/,
      );
      assert.deepEqual(
        quarantine.map((item) => item.name),
        [digest(corrupt) + ".blocked"],
      );
      assert.equal(published.length, 0);
      assert.equal(fixture.sources.length, 0);
    });
  }
});

test("mixed Nyaa pack offers select one exact chapter file and keep ambiguous or missing files in review", () => {
  const packHash = "c".repeat(40);
  const hit = (files: string[]): Hit => ({
    provider: "nyaa",
    ref: "/view/77",
    name: "Paper Comet v01,001-003 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    files,
    // Real mixed pack total is far above the 128 MiB single-chapter cap.
    bytes: 1932735283,
  });
  const files = [
    "Paper Comet v01.cbz (101.2 MiB)",
    "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
    "Paper Comet c002 (2026) (Digital) (Group).cbz (3.2 MiB)",
    "Other Series c001.cbz (3.3 MiB)",
  ];
  const release = hit(files);
  const [decision] = decide(mangaTarget, [release]);
  assert.equal(decision.outcome, "review");
  assert.deepEqual(decision.units, [1]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  assert.equal(offer.unit, 1);
  assert.equal(offer.plan.source, "nyaa");
  assert.equal(offer.plan.infoHash, packHash);
  assert.equal(offer.plan.file, "Paper Comet c001 (2026) (Digital) (Group).cbz");
  assert.equal(offer.plan.identity, "nyaa/Group");
  assert.equal(bookOffer(mangaTarget, hit(files), decision, true), undefined);
  assert.equal(
    bookOffer(mangaTarget, { ...release, bytes: 0 }, decision),
    undefined,
    "malformed sizes remain rejected",
  );
  assert.ok(
    bookOffer(mangaTarget, { ...release, bytes: 64 * 1024 ** 3 + 1 }, decision),
    "no pack size ceiling",
  );
  const standalone: Hit = {
    provider: "nyaa",
    ref: "/view/78",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: ["Paper Comet c001.cbz"],
    bytes: 128 * 1024 ** 2 + 1,
  };
  const [standaloneDecision] = decide(mangaTarget, [standalone]);
  assert.ok(
    bookOffer(mangaTarget, standalone, standaloneDecision),
    "standalone single-chapter size ceiling is removed",
  );
  // Missing exact chapter file, duplicate chapter files, volume-only files,
  // unknown files and malformed names never produce an inferred offer.
  const invalid = [
    files.filter((file) => !file.includes("c001 (2026)")),
    [...files, "Paper Comet c001 (2026) (Digital) (Other).cbz (3.9 MiB)"],
    ["Paper Comet v01.cbz (101.2 MiB)", "Paper Comet v02.cbz (102.2 MiB)"],
    ["Paper Comet v01.cbz", "Paper Comet c001-002.cbz"],
    ["Paper Comet c002.cbz", "Other Series c001.cbz"],
  ];
  for (const candidate of invalid) {
    const item = hit(candidate);
    const [verdict] = decide(mangaTarget, [item]);
    assert.equal(bookOffer(mangaTarget, item, verdict), undefined);
    assert.equal(bookDecision(mangaTarget, verdict).outcome, "review");
  }
});

test("anthology Nyaa pack offers accept only exact chapter files covering requested units", () => {
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const target: Target = { data: title, season: 1, units: [121] };
  const hash = "a".repeat(40);
  const anthology = (
    files: string[],
    name = "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 51 2026",
  ): Hit => ({
    provider: "nyaa",
    ref: "/view/9101",
    name,
    infoHash: hash,
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files,
    bytes: 1024,
  });
  const release = anthology([
    "Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)",
    "Kagurabachi 122.cbz (7.2 MiB)",
    "Other Series 121.cbz (7.3 MiB)",
  ]);
  const [decision] = decide(target, [release]);
  // inspect still rejects the title mismatch before reading files; the offer
  // recovers only when explicit detail files cover requested unit 121.
  assert.equal(decision.outcome, "reject");
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.equal(offer.unit, 121);
  assert.equal(offer.plan.source, "nyaa");
  assert.equal(offer.plan.infoHash, hash);
  assert.equal(offer.plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
  const promoted = bookDecision(target, decision);
  assert.equal(promoted.outcome, "review");
  assert.deepEqual(promoted.units, [121]);
  assert.ok(!promoted.reasons.includes("different title"));
  assert.ok(!promoted.reasons.includes("possible spin-off"));

  // Title variant omitting MangaPlus is matched by the same anthology rule.
  const omitted = anthology(
    ["Kagurabachi 121.cbz (7.1 MiB)"],
    "Weekly Viz, ShonenJump and Chapter Updates - Week 51 2026",
  );
  const [omittedDecision] = decide(target, [omitted]);
  const omittedOffer = bookOffer(target, omitted, omittedDecision);
  assert.ok(omittedOffer);
  assert.equal(omittedOffer.unit, 121);
  assert.equal(omittedOffer.plan.file, "Kagurabachi 121.cbz");

  // Wrong chapter, range, duplicate chapter and unlisted series files never
  // become offers for the requested unit.
  const rejected = [
    anthology(["Kagurabachi 120.cbz", "Kagurabachi 122.cbz", "Other Series 121.cbz"]),
    anthology(["Kagurabachi 121-122.cbz"]),
    anthology(["Kagurabachi 121 (Digital) (A).cbz", "Kagurabachi 121 (Digital) (B).cbz"]),
    anthology(["Kagurabachi 121.cbz"], "Weekly Something Pack v01 c001-003 (2026)"),
  ];
  for (const candidate of rejected) {
    const [candidateDecision] = decide(target, [candidate]);
    assert.equal(bookOffer(target, candidate, candidateDecision), undefined);
    assert.equal(bookDecision(target, candidateDecision).outcome, "reject");
  }

  // The manga collection plan path accepts the same exact file evidence.
  const collectionTarget: Target = { data: title, season: 1, units: [121], mangaCollection: true };
  const [collectionDecision] = decide(collectionTarget, [release]);
  const collectionOffer = bookOffer(collectionTarget, release, collectionDecision);
  assert.ok(collectionOffer);
  assert.equal(collectionOffer.unit, 121);
  assert.equal(collectionOffer.plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
  assert.deepEqual(collectionOffer.plan.coverage, [121]);
});

test("bare-number Nyaa manga chapters offer while ranges, packs, years and wrong titles stay rejected", () => {
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const single: Target = { data: title, season: 1, units: [121] };
  const collection: Target = {
    data: title,
    season: 1,
    units: Array.from({ length: 23 }, (_, index) => 121 + index),
    mangaCollection: true,
  };
  const hash = "f".repeat(40);
  const hit = (name: string, files?: string[]): Hit => ({
    provider: "nyaa",
    ref: "/view/9201",
    name,
    infoHash: hash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    ...(files ? { files } : {}),
    bytes: 1024,
  });
  const accepted = [
    "Kagurabachi 121",
    "Kagurabachi - 121",
    "Kagurabachi #121",
    "Kagurabachi # 121",
    "[Group] Kagurabachi 121 [English]",
    "Kagurabachi 121 (2026) (Digital)",
    "Kagurabachi (2023) 121",
  ];
  for (const name of accepted) {
    const release = hit(name);
    for (const target of [single, collection]) {
      const [decision] = decide(target, [release]);
      const offer = bookOffer(target, release, decision);
      assert.ok(offer, name);
      assert.equal(offer.unit, 121, name);
      if (target.mangaCollection) assert.deepEqual(offer.plan.coverage, [121], name);
      const promoted = bookDecision(target, decision);
      assert.equal(promoted.outcome, "review", name);
      assert.deepEqual(promoted.units, [121], name);
    }
  }
  for (const [name, file] of [
    ["Kagurabachi 121", "Kagurabachi 121.cbz"],
    ["Kagurabachi - 121", "Kagurabachi - 121.cbz"],
  ] as const) {
    const release = hit(name, [file]);
    for (const target of [single, collection]) {
      const [decision] = decide(target, [release]);
      const offer = bookOffer(target, release, decision);
      assert.ok(offer, name);
      assert.equal(offer.unit, 121, name);
    }
  }
  for (const name of [
    "Kagurabachi 121-122",
    "Kagurabachi 121 + 122",
    "Kagurabachi 121 & 122",
    "Kagurabachi 121, 122",
    "Kagurabachi 121 and 122",
    "Kagurabachi 121 122",
    "Kagurabachi 121.5",
    "Kagurabachi 2026",
    "Kagurabachi v01",
    "Kagurabachi vol 1",
    "Kagurabachi vol. 8-9",
    "Kagurabachi Complete 121",
    "Kagurabachi 121 Complete",
    "Kagurabachi Batch 121",
    "Kagurabachi 121 batch",
    "Kagurabachi Gaiden 121",
    "Other Manga 121",
    "Kagurabachi 121 [Spanish]",
  ]) {
    const release = hit(name);
    for (const target of [single, collection]) {
      const [decision] = decide(target, [release]);
      assert.equal(bookOffer(target, release, decision), undefined, name);
    }
  }
  const wrongUnit = hit("Kagurabachi 122");
  const [wrongUnitDecision] = decide(single, [wrongUnit]);
  assert.equal(bookOffer(single, wrongUnit, wrongUnitDecision), undefined);
});

test("Searches approves one exact chapter from a mixed Nyaa pack without pack rights or trust", async () => {
  const packHash = "d".repeat(40);
  const pack: Hit = {
    provider: "nyaa",
    ref: "/view/78",
    name: "Paper Comet v01,001-003 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: [
      "Paper Comet v01.cbz (101.2 MiB)",
      "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
      "Paper Comet c002 (2026) (Digital) (Group).cbz (3.2 MiB)",
    ],
    bytes: 1024,
  };
  const { state, request, transfers, searches } = searchFixture(mangaTitle, pack);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.equal(transfers.length, 0);
  const discovery = [...state.discoveries.values()][0];
  assert.ok(discovery);
  assert.equal(discovery.pack, false);
  assert.equal(state.trusted.size, 0);
  assert.match(
    await control(
      state.pool as unknown as PoolClient,
      "local",
      `/approve ${request} ${discovery.key}`,
    ),
    /^Approved /,
  );
  assert.equal(discovery.accepted, true);
  assert.equal(discovery.pack, false);
  assert.equal(state.trusted.size, 0);
  await searches.run(request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.source, "nyaa");
  assert.equal(plan.infoHash, packHash);
  assert.equal(plan.unit, 1);
  assert.equal(plan.file, "Paper Comet c001 (2026) (Digital) (Group).cbz");
  assert.equal(plan.identity, "nyaa/Group");
  assert.equal(state.searches.get(request)?.phase, "transferring");
});

test("Nyaa mixed pack acquisition selects only the exact managed file and preserves prior completed files", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const normalized = await normalizeBook(book, mangaTitle, 1, true);
  const hash = digest(normalized);
  const originalHash = digest(book);
  const packHash = "e".repeat(40);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/79",
    name: "Paper Comet v01,001-003 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: [
      "Paper Comet v01.cbz (101.2 MiB)",
      "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
      "Paper Comet c002 (2026) (Digital) (Group).cbz (3.2 MiB)",
      "Other Series c001.cbz (3.3 MiB)",
    ],
    bytes: 1024,
  };
  const [decision] = decide(mangaTarget, [release]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.file, "Paper Comet c001 (2026) (Digital) (Group).cbz");
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const selectedName = "Paper Comet c001 (2026) (Digital) (Group).cbz";
  const priorName = "Paper Comet c002 (2026) (Digital) (Group).cbz";
  const priorBytes = Buffer.from("already completed unrelated chapter file");
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", selectedName), book],
    [join("virtual", "Downloads", "Incomplete", priorName), priorBytes],
  ]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  const baseFiles: TorrentFile[] = [
    { name: "Paper Comet v01.cbz", index: 0, size: 900, priority: 0, progress: 0 },
    { name: selectedName, index: 1, size: book.length, priority: 0, progress: 0 },
    { name: priorName, index: 2, size: priorBytes.length, priority: 0, progress: 1 },
    { name: "Other Series c001.cbz", index: 3, size: 800, priority: 0, progress: 0 },
  ];
  await withVirtualFs(files, async () => {
    qbit.set({ state: "stoppedDL", files: baseFiles });
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(qbit.calls, [
      ["managed", packHash],
      ["start", packHash, [1]],
    ]);
    assert.equal(fixture.step.state, "downloading");
    const afterStart = qbit.peek();
    assert.ok(afterStart);
    assert.deepEqual(
      afterStart.files.map((file) => [file.index, file.priority, file.progress]),
      [
        [0, 0, 0],
        [1, 1, 0],
        [2, 0, 1],
        [3, 0, 0],
      ],
    );
    assert.equal(afterStart.files[2].progress, 1, "prior completed file progress is preserved");

    // qBittorrent still reports the previous completed file as priority 0/progress 1.
    qbit.set({
      state: "downloading",
      files: baseFiles.map((file) =>
        file.index === 1 ? { ...file, priority: 1, progress: 1 } : { ...file, priority: 0 },
      ),
    });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.deepEqual(qbit.calls.at(-1), ["managed", packHash]);
    assert.equal(fixture.step.state, "bound");
    assert.equal(fixture.asset.state, "queued");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][3], normalized.length);
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.notEqual(hash, originalHash);
    assert.equal(quarantine.length, 0);
    assert.equal(files.has(join("virtual", "Downloads", "Incomplete", selectedName)), false);
    assert.equal(
      files.get(join("virtual", "Downloads", "Incomplete", priorName))!.equals(priorBytes),
      true,
      "previously completed pack file remains untouched",
    );
    assert.deepEqual(fixture.approvals, [
      [fixture.request, 1, fixture.key, "local", "manga", "nyaa/Group", packHash],
    ]);
  });
});

test("real-shape rooted mixed pack uses verified qBittorrent t.name distinct from RSS, index 56 stoppedUP and preserves prior files", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 120);
  const normalized = await normalizeBook(book, mangaTitle, 120, true);
  const hash = digest(normalized);
  const packHash = "b".repeat(40);
  const listingName = "Paper Comet v01-07,066-120 (2024-2026) (Digital) (LuCaZ) RSS";
  const root = "LuCaZ Archive Root 120 (2026)";
  const selectedLeaf = "Paper Comet 120 (2026) (Digital) (LuCaZ).cbz";
  const priorLeaf = "Paper Comet 119.cbz";
  const leaves = [
    ...Array.from({ length: 7 }, (_, i) => `Paper Comet v0${i + 1}.cbz`),
    ...Array.from({ length: 49 }, (_, i) => `Paper Comet ${66 + i}.cbz`),
    selectedLeaf,
    ...Array.from({ length: 5 }, (_, i) =>
      i === 0 ? priorLeaf : `Paper Comet ${114 + i}.cbz`,
    ),
    "Paper Comet v08.cbz",
    "Other Series 001.cbz",
  ];
  assert.equal(leaves.length, 64);
  assert.equal(leaves[56], selectedLeaf);
  assert.equal(leaves[57], priorLeaf);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/82",
    name: listingName,
    infoHash: packHash,
    seeds: 5,
    issuer: "LuCaZ",
    language: "en",
    bytes: 1932735283,
    files: leaves.map((leaf, index) => `${leaf} (${index === 56 ? "7.3 MiB" : "7.1 MiB"})`),
  };
  const target: Target = { data: mangaTitle, season: 1, units: [120] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.equal(offer.unit, 120);
  assert.equal(offer.plan.file, selectedLeaf);
  assert.equal(offer.plan.infoHash, packHash);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
    unit: 120,
  });
  const priorBytes = Buffer.from("prior completed chapter 119 bytes");
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", root, selectedLeaf), book],
    [join("virtual", "Downloads", "Incomplete", root, priorLeaf), priorBytes],
  ]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const qbitFiles: TorrentFile[] = leaves.map((leaf, index) => ({
    name: `${root}/${leaf}`,
    index,
    size: index === 56 ? book.length : index === 57 ? priorBytes.length : 1000 + index,
    priority: 0,
    progress: index === 57 ? 1 : 0,
  }));
  assert.notEqual(root, release.name);
  assert.equal(offer.plan.name, listingName);
  qbit.set({ state: "stoppedUP", files: qbitFiles, name: root });
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(qbit.calls, [
      ["managed", packHash],
      ["start", packHash, [56]],
    ]);
    assert.equal(fixture.step.state, "downloading");
    const afterStart = qbit.peek();
    assert.ok(afterStart);
    assert.equal(afterStart.files[56].priority, 1);
    assert.equal(afterStart.files[57].priority, 0);
    assert.equal(afterStart.files[57].progress, 1, "prior completed file is preserved");
    assert.equal(afterStart.files.every((file, index) => index === 56 || file.priority === 0), true);
    qbit.set({
      state: "downloading",
      name: root,
      files: qbitFiles.map((file) =>
        file.index === 56 ? { ...file, priority: 1, progress: 1 } : { ...file, priority: 0 },
      ),
    });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.deepEqual(qbit.calls.at(-1), ["managed", packHash]);
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][3], normalized.length);
    assert.deepEqual(published.map((item) => item.name), [hash + ".cbz"]);
    assert.equal(quarantine.length, 0);
    assert.equal(
      files.has(join("virtual", "Downloads", "Incomplete", root, selectedLeaf)),
      false,
    );
    assert.equal(
      files.get(join("virtual", "Downloads", "Incomplete", root, priorLeaf))!.equals(priorBytes),
      true,
    );
    const info = await inspectBook(normalized);
    assert.equal(info.info.Number, 120);
  });
});

test("rooted title-bearing pack selects the leaf path and binds the verified rooted file", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 44);
  const normalized = await normalizeBook(book, mangaTitle, 44, true);
  const hash = digest(normalized);
  const packHash = "d".repeat(40);
  const root = "Paper Comet Pack";
  const selectedLeaf = "Paper Comet c044.cbz";
  const otherLeaf = "Paper Comet c045.cbz";
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/84",
    name: "Paper Comet v01,044 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    bytes: 1024,
    files: [
      `${root}/${selectedLeaf} (1.1 MiB)`,
      `${root}/${otherLeaf} (1.1 MiB)`,
    ],
  };
  assert.deepEqual(
    packChapters(mangaTitle, release.files ?? []).get(44),
    [selectedLeaf],
  );
  const target: Target = { data: mangaTitle, season: 1, units: [44] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.equal(offer.unit, 44);
  assert.equal(offer.plan.file, selectedLeaf);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
    unit: 44,
  });
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", root, selectedLeaf), book],
  ]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const qbitFiles: TorrentFile[] = [
    { name: `${root}/${selectedLeaf}`, index: 0, size: book.length, priority: 0, progress: 0 },
    { name: `${root}/${otherLeaf}`, index: 1, size: 1000, priority: 0, progress: 0 },
  ];
  qbit.set({ state: "stoppedUP", files: qbitFiles, name: root });
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(qbit.calls, [
      ["managed", packHash],
      ["start", packHash, [0]],
    ]);
    qbit.set({
      state: "downloading",
      name: root,
      files: qbitFiles.map((file) =>
        file.index === 0
          ? { ...file, priority: 1, progress: 1 }
          : { ...file, priority: 0 },
      ),
    });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(quarantine.length, 0);
    assert.deepEqual(published.map((item) => item.name), [hash + ".cbz"]);
  });
});

test("manga pack unsupported GIF page keeps rule and entry metadata on the thrown error", async () => {
  const page = await jpeg("#102030");
  const badBook = cbz({
    "Chapter 044/001.jpg": page,
    "Chapter 044/002.jpg": page,
    "Chapter 044/003.jpg": page,
    "Chapter 044/004.gif": Buffer.from("GIF89a"),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Paper Comet</Series><Number>44</Number><Year>2026</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
    ),
  });
  const packHash = "e".repeat(40);
  const root = "Paper Comet Pack";
  const selectedLeaf = "Paper Comet c044.cbz";
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/86",
    name: "Paper Comet v01,044 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    bytes: 1024,
    files: [
      `${root}/${selectedLeaf} (1.1 MiB)`,
      `${root}/Paper Comet c045.cbz (1.1 MiB)`,
    ],
  };
  const target: Target = { data: mangaTitle, season: 1, units: [44] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.file, selectedLeaf);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
    unit: 44,
  });
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", root, selectedLeaf), badBook],
  ]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const qbitFiles: TorrentFile[] = [
    { name: `${root}/${selectedLeaf}`, index: 0, size: badBook.length, priority: 0, progress: 0 },
    { name: `${root}/Paper Comet c045.cbz`, index: 1, size: 1000, priority: 0, progress: 0 },
  ];
  qbit.set({ state: "stoppedUP", files: qbitFiles, name: root });
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    qbit.set({
      state: "downloading",
      name: root,
      files: qbitFiles.map((file) =>
        file.index === 0
          ? { ...file, priority: 1, progress: 1 }
          : { ...file, priority: 0 },
      ),
    });
    await assert.rejects(
      acquisition.transfer(refreshJob(job, fixture), async () => true),
      (error: unknown) => {
        const failure = error as Error & {
          rule?: string;
          entry?: string;
          contentReason?: string;
          contentHash?: string;
          file?: string;
          unit?: number;
        };
        assert.equal(failure.message, "UNSAFE_ARCHIVE");
        assert.equal(failure.rule, "unsupported-image-page");
        assert.match(failure.entry ?? "", /004\.gif$/);
        assert.match(failure.contentReason ?? "", /unsupported-image-page/);
        assert.match(failure.contentHash ?? "", /^[a-f0-9]{64}$/);
        assert.equal(failure.file, selectedLeaf);
        assert.equal(failure.unit, 44);
        return true;
      },
    );
  });
  assert.equal(published.length, 0);
  assert.equal(fixture.sources.length, 0);
  assert.equal(quarantine.length, 1);
  const logged = fixture.logs.find((entry) => entry.code === "UNSAFE_ARCHIVE");
  assert.ok(logged);
  assert.match(logged.detail, /rule=unsupported-image-page/);
  assert.match(logged.detail, /entry=.*004\.gif/);
});

test("manga pack with a valid animated GIF page publishes all frames as static pages", async () => {
  const page = await jpeg("#102030");
  const goodBook = cbz({
    "Chapter 044/001.jpg": page,
    "Chapter 044/002.jpg": page,
    "Chapter 044/003.jpg": page,
    "Chapter 044/004.gif": await animatedGif([
      "#ff0000",
      "#00ff00",
      "#0000ff",
      "#ffff00",
    ]),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Paper Comet</Series><Number>44</Number><Year>2026</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
    ),
  });
  const packHash = "f".repeat(40);
  const root = "Paper Comet Pack";
  const selectedLeaf = "Paper Comet c044.cbz";
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/87",
    name: "Paper Comet v01,044 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    bytes: 1024,
    files: [
      `${root}/${selectedLeaf} (1.1 MiB)`,
      `${root}/Paper Comet c045.cbz (1.1 MiB)`,
    ],
  };
  const target: Target = { data: mangaTitle, season: 1, units: [44] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.file, selectedLeaf);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
    unit: 44,
  });
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", root, selectedLeaf), goodBook],
  ]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const qbitFiles: TorrentFile[] = [
    { name: `${root}/${selectedLeaf}`, index: 0, size: goodBook.length, priority: 0, progress: 0 },
    { name: `${root}/Paper Comet c045.cbz`, index: 1, size: 1000, priority: 0, progress: 0 },
  ];
  qbit.set({ state: "stoppedUP", files: qbitFiles, name: root });
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    qbit.set({
      state: "downloading",
      name: root,
      files: qbitFiles.map((file) =>
        file.index === 0
          ? { ...file, priority: 1, progress: 1 }
          : { ...file, priority: 0 },
      ),
    });
    assert.equal(
      await acquisition.transfer(refreshJob(job, fixture), async () => true),
      "bound",
    );
  });
  assert.equal(quarantine.length, 0);
  assert.equal(published.length, 1);
  assert.equal(fixture.sources.length, 1);
  const normalized = files.get(
    join("virtual", "Downloads", "Complete", published[0]!.name),
  )!;
  const outFiles = unzipSync(normalized);
  assert.deepEqual(
    Object.keys(outFiles).sort(),
    [
      "0001.jpg",
      "0002.jpg",
      "0003.jpg",
      "0004.png",
      "0005.png",
      "0006.png",
      "0007.png",
      "ComicInfo.xml",
    ],
  );
  assert.match(
    Buffer.from(outFiles["ComicInfo.xml"]!).toString(),
    /<PageCount>7<\/PageCount>/,
  );
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.pages, 7);
  assert.equal(inspected.info.Number, 44);
});

test("real-shape nested anthology pack stages the exact depth-3 CBZ from a verified torrent root", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const title: Title = {
    id: "demo-manga",
    name: "Kagurabachi",
    year: 2026,
    kind: "manga",
    aliases: [],
  };
  const book = await generateBook({ ...generated, name: "Kagurabachi", year: 2026 }, 133);
  const normalized = await normalizeBook(book, title, 133, true);
  const hash = digest(normalized);
  const packHash = "c".repeat(40);
  const listingName =
    "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 40 2026 (Digital) (Rillant)";
  const torrentRoot =
    "Weekly Viz, ShonenJump and MangaPlus Chapter Updates (Digital) (Rillant)";
  const selectedLeaf = "Kagurabachi 133 (2026) (Digital) (Rillant).cbz";
  const priorLeaf = "Other Series 133.cbz";
  const otherLeaf = "Another Series 133.cbz";
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/2169764",
    name: listingName,
    infoHash: packHash,
    seeds: 6,
    issuer: "Rillant",
    language: "en",
    files: [
      `${selectedLeaf} (2.8 MiB)`,
      `${priorLeaf} (7.0 MiB)`,
      `${otherLeaf} (7.1 MiB)`,
    ],
    bytes: 866752922,
  };
  const target: Target = { data: title, season: 1, units: [133] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.file, selectedLeaf);
  assert.equal(offer.plan.infoHash, packHash);
  const fixture = fakeBookState(title, release as unknown as Record<string, unknown>, {
    unit: 133,
  });
  const priorBytes = Buffer.from("prior completed nested pack file");
  const selectedPath = join(
    "virtual",
    "Downloads",
    "Incomplete",
    torrentRoot,
    "Kagurabachi",
    selectedLeaf,
  );
  const priorPath = join(
    "virtual",
    "Downloads",
    "Incomplete",
    torrentRoot,
    "Other Series",
    priorLeaf,
  );
  const files = new Map<string, Buffer>([
    [selectedPath, book],
    [priorPath, priorBytes],
  ]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const qbitFiles: TorrentFile[] = [
    {
      name: `${torrentRoot}/Other Series/${priorLeaf}`,
      index: 0,
      size: priorBytes.length,
      priority: 0,
      progress: 1,
    },
    {
      name: `${torrentRoot}/Kagurabachi/${selectedLeaf}`,
      index: 1,
      size: book.length,
      priority: 0,
      progress: 0,
    },
    {
      name: `${torrentRoot}/Another Series/${otherLeaf}`,
      index: 2,
      size: 1000,
      priority: 0,
      progress: 0,
    },
  ];
  qbit.set({ state: "stoppedDL", files: qbitFiles, name: torrentRoot });
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(qbit.calls, [
      ["managed", packHash],
      ["start", packHash, [1]],
    ]);
    assert.equal(fixture.step.state, "downloading");
    const afterStart = qbit.peek();
    assert.ok(afterStart);
    assert.equal(afterStart.files[1].priority, 1);
    assert.equal(afterStart.files[0].priority, 0);
    assert.equal(afterStart.files[0].progress, 1, "prior nested file progress is preserved");
    qbit.set({
      state: "downloading",
      name: torrentRoot,
      files: qbitFiles.map((file) =>
        file.index === 1 ? { ...file, priority: 1, progress: 1 } : file,
      ),
    });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.deepEqual(qbit.calls.at(-1), ["managed", packHash]);
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][3], normalized.length);
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.equal(quarantine.length, 0);
    assert.equal(files.has(selectedPath), false);
    assert.equal(files.get(priorPath)!.equals(priorBytes), true);
    const info = await inspectBook(normalized);
    assert.equal(info.info.Number, 133);
  });
});

test("real-shape 64-file pack validates distinct qBittorrent root and 7642180-byte selected file at index 56 stoppedUP without mutation", async () => {
  const packHash = "7".repeat(40);
  const listingName = "Paper Comet v01-07,066-120 (2024-2026) (Digital) (LuCaZ) Listing";
  const torrentName = "Paper Comet Root From qBittorrent";
  const selectedLeaf = "Paper Comet 120 (2026) (Digital) (LuCaZ).cbz";
  const priorLeaf = "Paper Comet 119.cbz";
  const leaves = [
    ...Array.from({ length: 7 }, (_, i) => `Paper Comet v0${i + 1}.cbz`),
    ...Array.from({ length: 49 }, (_, i) => `Paper Comet ${66 + i}.cbz`),
    selectedLeaf,
    ...Array.from({ length: 5 }, (_, i) =>
      i === 0 ? priorLeaf : `Paper Comet ${114 + i}.cbz`,
    ),
    "Paper Comet v08.cbz",
    "Other Series 001.cbz",
  ];
  assert.equal(leaves.length, 64);
  assert.equal(leaves[56], selectedLeaf);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/84",
    name: listingName,
    infoHash: packHash,
    seeds: 5,
    issuer: "LuCaZ",
    language: "en",
    bytes: 1932735283,
    files: leaves.map((leaf, index) =>
      `${leaf} (${index === 56 ? "7.3 MiB" : index === 57 ? "7.0 MiB" : "6.9 MiB"})`,
    ),
  };
  const target: Target = { data: mangaTitle, season: 1, units: [120] };
  const offer = bookOffer(target, release, decide(target, [release])[0]);
  assert.ok(offer);
  assert.equal(offer.plan.file, selectedLeaf);
  assert.equal(offer.plan.name, listingName);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
    unit: 120,
  });
  const metadata = leaves.map((leaf, index) => ({
    name: `${torrentName}/${leaf}`,
    index,
    size: index === 56 ? 7642180 : index === 57 ? 7340032 : 6000000 + index,
    priority: 0,
    progress: index === 57 ? 1 : 0,
  }));
  assert.notEqual(
    metadata.reduce((sum, file) => sum + file.size, 0),
    release.bytes,
    "listing total may differ from metadata sum",
  );
  const { storage } = virtualStorage(new Map());
  const qbit = fakeQbit();
  qbit.set({ state: "stoppedUP", files: metadata, name: torrentName });
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  assert.equal(await acquisition.transfer(job, async () => true), "pending");
  assert.deepEqual(qbit.calls, [
    ["managed", packHash],
    ["start", packHash, [56]],
  ]);
  assert.equal(fixture.step.state, "downloading");
  const after = qbit.peek();
  assert.ok(after);
  assert.equal(after.name, torrentName);
  assert.deepEqual(after.files.map((file) => file.name), metadata.map((file) => file.name));
  assert.equal(after.files[56].priority, 1);
  assert.equal(after.files[57].priority, 0);
  assert.equal(after.files[57].progress, 1);
  assert.equal(after.files.every((file, index) => index === 56 || file.priority === 0), true);
  assert.equal(qbit.calls.some((call) => Array.isArray(call) && call[0] === "stage"), false);
});

test("collection volume acquisition selects the exact managed volume file and binds its verified edition mapping", async () => {
  const title: Title = {
    id: "demo-manga",
    name: "Kagurabachi",
    year: 2026,
    kind: "manga",
    aliases: [],
  };
  const volumePage = await jpeg("#102030");
  const volumeEntries: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 40; page++)
    volumeEntries[`${String(page).padStart(4, "0")}.jpg`] = volumePage;
  volumeEntries["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Kagurabachi</Series><Number>1</Number><Year>2026</Year><PageCount>40</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
  );
  const volumeBook = cbz(volumeEntries);
  const packHash = "8".repeat(40);
  const edition = {
    id: "kagura-v1",
    format: "volume" as const,
    language: "en",
    quality: 85,
    start: 1,
    end: 9,
    released: "2026-01-01",
    volume: 1,
  };
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/7085",
    name: "Kagurabachi v01-09 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 6,
    issuer: "Group",
    language: "en",
    files: ["Kagurabachi v01.cbz", "Kagurabachi v02.cbz", "Kagurabachi 10.cbz"],
    bytes: 3_000_000,
  };
  const target: Target = {
    data: title,
    season: 1,
    units: Array.from({ length: 9 }, (_, index) => index + 1),
    mangaCollection: true,
    editions: [edition],
  };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.file, "Kagurabachi v01.cbz");
  assert.deepEqual(offer.plan.volume, { number: 1, first: 1, last: 9, edition: "kagura-v1" });
  assert.equal(offer.plan.coverage?.includes(1), true);
  const fixture = fakeBookState(title, release as unknown as Record<string, unknown>, {
    unit: 1,
    units: Array.from({ length: 9 }, (_, index) => index + 1),
    volume: { edition: "kagura-v1", volume_number: 1, first_unit: 1, last_unit: 9 },
    decision: {
      planFiles: [
        {
          file: "Kagurabachi v01.cbz",
          kind: "volume",
          number: 1,
          coverage: Array.from({ length: 9 }, (_, index) => index + 1),
          quality: 60,
          editionId: "kagura-v1",
          editionFirst: 1,
          editionLast: 9,
          editionQuality: 85,
        },
      ],
    },
  });
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", "Kagurabachi v01.cbz"), volumeBook],
  ]);
  const { storage, published } = virtualStorage(files);
  const qbit = fakeQbit();
  const managedFiles = release.files!.map((name, index) => ({
    name,
    index,
    size: index === 0 ? volumeBook.length : 1000 + index,
    priority: 0,
    progress: 0,
  }));
  qbit.set({ state: "stoppedUP", files: managedFiles });
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(offer.plan, fixture);
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(qbit.calls.at(-1), ["start", packHash, [0]]);
    qbit.set({
      state: "downloading",
      files: managedFiles.map((file) =>
        file.index === 0
          ? { ...file, priority: 1, progress: 1 }
          : { ...file, priority: 0 },
      ),
    });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][5], 1);
    assert.equal(fixture.sources[0][6], "kagura-v1");
    assert.equal(fixture.asset.state, "queued");
    assert.equal(published.length, 1);
    const inspected = await inspectBook(
      files.get(join("virtual", "Downloads", "Complete", published[0].name))!,
    );
    assert.equal(inspected.info.Series, "Kagurabachi");
    assert.equal(inspected.info.Number, 1);
  });
});

test("Nyaa mixed pack acquisition rejects bad managed metadata and unconfirmed priorities", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const packHash = "f".repeat(40);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/80",
    name: "Paper Comet v01,001-003 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: [
      "Paper Comet v01.cbz (101.2 MiB)",
      "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
      "Paper Comet c002 (2026) (Digital) (Group).cbz (3.2 MiB)",
    ],
    bytes: 1024,
  };
  const [decision] = decide(mangaTarget, [release]);
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  const selectedName = "Paper Comet c001 (2026) (Digital) (Group).cbz";
  const base = (): TorrentFile[] => [
    { name: "Paper Comet v01.cbz", index: 0, size: 900, priority: 0, progress: 0 },
    { name: selectedName, index: 1, size: book.length, priority: 0, progress: 0 },
    { name: "Paper Comet c002 (2026) (Digital) (Group).cbz", index: 2, size: 800, priority: 0, progress: 0 },
  ];
  const root = release.name;
  const rooted = base().map((file) => ({ ...file, name: `${root}/${file.name}` }));
  const nested = base().map((file) => ({
    ...file,
    name: `${root}/Series/${file.name}`,
  }));
  const cases: { name: string; files: TorrentFile[]; torrentName?: string }[] = [
    {
      name: "missing exact path",
      files: base().map((file) =>
        file.index === 1 ? { ...file, name: "Paper Comet c003.cbz" } : file,
      ),
    },
    {
      name: "duplicate index",
      files: base().map((file) => (file.index === 2 ? { ...file, index: 1 } : file)),
    },
    {
      name: "duplicate path",
      files: base().map((file) => (file.index === 2 ? { ...file, name: selectedName } : file)),
    },
    {
      name: "unsafe path",
      files: base().map((file) =>
        file.index === 1 ? { ...file, name: "../evil.cbz" } : file,
      ),
    },
    {
      name: "zero size",
      files: base().map((file) => (file.index === 1 ? { ...file, size: 0 } : file)),
    },
    {
      name: "oversized selected file metadata",
      files: base().map((file) =>
        file.index === 1 ? { ...file, size: 64 * 1024 ** 3 + 1 } : file,
      ),
    },
    {
      name: "oversized unrelated pack metadata",
      files: base().map((file) =>
        file.index === 0 ? { ...file, size: 64 * 1024 ** 3 + 1 } : file,
      ),
    },
    {
      name: "rooted root mismatch",
      files: rooted.map((file) => ({ ...file, name: file.name.replace(root, "Wrong Root") })),
    },
    {
      name: "rooted listing title is not qBittorrent torrent name",
      files: rooted,
      torrentName: "Different qBittorrent Torrent Name",
    },
    {
      name: "mixed flat and rooted metadata",
      files: rooted.map((file) => (file.index === 1 ? { ...file, name: selectedName } : file)),
    },
    {
      name: "nested under arbitrary extra root",
      files: rooted.map((file) => ({ ...file, name: "prefix/" + file.name })),
    },
    {
      name: "arbitrary suffix path",
      files: base().map((file) =>
        file.index === 1 ? { ...file, name: "prefix - " + selectedName } : file,
      ),
    },
    {
      name: "duplicate leaf",
      files: rooted.map((file) =>
        file.index === 2 ? { ...file, name: `${root}/${selectedName}` } : file,
      ),
    },
    {
      name: "traversal inside verified root",
      files: rooted.map((file) =>
        file.index === 2 ? { ...file, name: `${root}/../evil.cbz` } : file,
      ),
    },
    {
      name: "nested wrong leaf",
      files: nested.map((file) =>
        file.index === 1 ? { ...file, name: `${root}/Series/Paper Comet c003.cbz` } : file,
      ),
      torrentName: root,
    },
    {
      name: "nested root mismatch",
      files: nested.map((file) => ({ ...file, name: file.name.replace(root, "Wrong Root") })),
      torrentName: root,
    },
    {
      name: "nested under arbitrary extra depth",
      files: nested.map((file) => ({ ...file, name: `prefix/${file.name}` })),
      torrentName: root,
    },
    {
      name: "nested traversal inside verified root",
      files: nested.map((file) =>
        file.index === 2 ? { ...file, name: `${root}/Series/../evil.cbz` } : file,
      ),
      torrentName: root,
    },
    {
      name: "nested dot component",
      files: nested.map((file) =>
        file.index === 2 ? { ...file, name: `${root}/./${selectedName}` } : file,
      ),
      torrentName: root,
    },
    {
      name: "nested empty component",
      files: nested.map((file) =>
        file.index === 2 ? { ...file, name: `${root}//${selectedName}` } : file,
      ),
      torrentName: root,
    },
    {
      name: "nested absolute path",
      files: nested.map((file) =>
        file.index === 1 ? { ...file, name: `/Series/${selectedName}` } : file,
      ),
      torrentName: root,
    },
    {
      name: "nested depth four",
      files: nested.map((file) =>
        file.index === 1 ? { ...file, name: `${root}/Series/Sub/${selectedName}` } : file,
      ),
      torrentName: root,
    },
    {
      name: "nested duplicate leaf in another directory",
      files: nested.map((file) =>
        file.index === 2 ? { ...file, name: `${root}/Other/${selectedName}` } : file,
      ),
      torrentName: root,
    },
    {
      name: "nested duplicate path",
      files: nested.map((file) =>
        file.index === 2 ? { ...file, name: `${root}/Series/${selectedName}` } : file,
      ),
      torrentName: root,
    },
  ];
  for (const item of cases) {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    const key = join("virtual", "Downloads", "Incomplete", selectedName);
    const map = new Map<string, Buffer>([[key, book]]);
    const { storage, published } = virtualStorage(map);
    const qbit = fakeQbit();
    qbit.set({
      state: "stoppedDL",
      files: item.files,
      ...(item.torrentName === undefined ? {} : { name: item.torrentName }),
    });
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    await withVirtualFs(map, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /BAD_MANIFEST/,
        item.name,
      );
      assert.equal(
        qbit.calls.some((call) => Array.isArray(call) && call[0] === "start"),
        false,
        item.name + " must not start download",
      );
      assert.equal(published.length, 0, item.name + " must not publish");
    });
  }

  // Metadata hash must equal the approved hash.
  {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    const map = new Map<string, Buffer>();
    const { storage } = virtualStorage(map);
    const wrongHashQb = {
      managed: async () => ({
        t: { state: "stoppedDL", hash: "0".repeat(40) },
        files: base(),
      }),
      stage: async () => {},
      start: async () => {
        throw Error("MUST_NOT_START");
      },
      stop: async () => {},
    } as unknown as QBittorrent;
    const acquisition = newBookAcquisition(fixture.state, storage, wrongHashQb);
    await withVirtualFs(map, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /BAD_MANIFEST/,
      );
    });
  }

  // Downloading state with wrong priorities must never be accepted as confirmed.
  {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    const key = join("virtual", "Downloads", "Incomplete", selectedName);
    const map = new Map<string, Buffer>([[key, book]]);
    const { storage, published } = virtualStorage(map);
    const qbit = fakeQbit();
    qbit.set({ state: "stoppedDL", files: base() });
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await withVirtualFs(map, async () => {
      assert.equal(await acquisition.transfer(job, async () => true), "pending");
      qbit.set({
        state: "downloading",
        files: base().map((file) =>
          file.index === 1
            ? { ...file, priority: 0, progress: 0.5 }
            : { ...file, priority: 1, progress: 0.1 },
        ),
      });
      await assert.rejects(
        acquisition.transfer(refreshJob(job, fixture), async () => true),
        /SELECTION_NOT_CONFIRMED/,
      );
      assert.equal(published.length, 0);
    });
  }
});

test("concurrent mixed pack jobs for one hash never race file priorities", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const packHash = "a".repeat(40);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/81",
    name: "Paper Comet v01,001-003 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: [
      "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
      "Paper Comet c002 (2026) (Digital) (Group).cbz (3.2 MiB)",
    ],
    bytes: 1024,
  };
  const firstPlan = bookOffer(
    mangaTarget,
    release,
    decide(mangaTarget, [release])[0],
  )?.plan;
  const target2: Target = { data: mangaTitle, season: 1, units: [2] };
  const secondPlan = bookOffer(
    target2,
    release,
    decide(target2, [release])[0],
  )?.plan;
  assert.ok(firstPlan && secondPlan);
  assert.equal(firstPlan.file, "Paper Comet c001 (2026) (Digital) (Group).cbz");
  assert.equal(secondPlan.file, "Paper Comet c002 (2026) (Digital) (Group).cbz");
  let active = 0;
  let maxActive = 0;
  const starts: number[][] = [];
  let state = "stoppedDL";
  const files: TorrentFile[] = [
    { name: firstPlan.file!, index: 0, size: book.length, priority: 0, progress: 0 },
    { name: secondPlan.file!, index: 1, size: book.length, priority: 0, progress: 0 },
  ];
  const qb = {
    managed: async (_storage: Storage, hash: string) => ({
      t: { state, hash },
      files: structuredClone(files),
    }),
    stage: async () => {},
    start: async (_storage: Storage, _hash: string, wanted: number[]) => {
      active++;
      maxActive = Math.max(maxActive, active);
      starts.push([...wanted]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      for (const file of files) file.priority = wanted.includes(file.index) ? 1 : 0;
      state = "downloading";
      active--;
    },
    stop: async () => {
      state = "stoppedUP";
    },
  } as unknown as QBittorrent;
  const firstFixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const secondFixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>, {
    unit: 2,
  });
  const map = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", firstPlan.file!), book],
    [join("virtual", "Downloads", "Incomplete", secondPlan.file!), book],
  ]);
  const { storage } = virtualStorage(map);
  const first = newBookAcquisition(firstFixture.state, storage, qb);
  const second = newBookAcquisition(secondFixture.state, storage, qb);
  await withVirtualFs(map, async () => {
    const results = await Promise.allSettled([
      first.transfer(bookJob(firstPlan, firstFixture), async () => true),
      second.transfer(bookJob(secondPlan, secondFixture), async () => true),
    ]);
    assert.equal(maxActive, 1, "only one priority mutation/start runs at a time");
    assert.deepEqual(starts, [[0]], "second job must not change priorities while first downloads");
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "rejected");
    if (results[1].status === "rejected") {
      assert.match(String(results[1].reason), /SELECTION_NOT_CONFIRMED/);
    }
  });
});

test("durable pack serialization waits across sessions and ticks, survives waiting cancellation and restart, and preserves completed files", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book1 = await generateBook(generated, 1);
  const book2 = await generateBook(generated, 2);
  const normalized1 = await normalizeBook(book1, mangaTitle, 1, true);
  const normalized2 = await normalizeBook(book2, mangaTitle, 2, true);
  const hash1 = digest(normalized1);
  const hash2 = digest(normalized2);
  const packHash = "9".repeat(40);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/83",
    name: "Paper Comet v01,001-003 (2026) (Digital) (Group)",
    infoHash: packHash,
    seeds: 5,
    issuer: "Group",
    language: "en",
    bytes: 1932735283,
    files: [
      "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
      "Paper Comet c002 (2026) (Digital) (Group).cbz (3.2 MiB)",
      "Paper Comet c003.cbz (3.3 MiB)",
    ],
  };
  const plan1 = bookOffer(mangaTarget, release, decide(mangaTarget, [release])[0])?.plan;
  const target2: Target = { data: mangaTitle, season: 1, units: [2] };
  const plan2 = bookOffer(target2, release, decide(target2, [release])[0])?.plan;
  assert.ok(plan1 && plan2);
  const file1 = "Paper Comet c001 (2026) (Digital) (Group).cbz";
  const file2 = "Paper Comet c002 (2026) (Digital) (Group).cbz";
  const priorFile = "Paper Comet c003.cbz";
  assert.equal(plan1.file, file1);
  assert.equal(plan2.file, file2);
  const shared = sharedBookState(mangaTitle, release as unknown as Record<string, unknown>, [1, 2]);
  const first = shared.fixture(1);
  const second = shared.fixture(2);
  const priorBytes = Buffer.from("prior completed chapter three bytes");
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Incomplete", file1), book1],
    [join("virtual", "Downloads", "Incomplete", file2), book2],
    [join("virtual", "Downloads", "Incomplete", priorFile), priorBytes],
  ]);
  const { storage, published } = virtualStorage(files);
  const qbit = fakeQbit();
  const baseFiles: TorrentFile[] = [
    { name: file1, index: 0, size: book1.length, priority: 0, progress: 0 },
    { name: file2, index: 1, size: book2.length, priority: 0, progress: 0 },
    { name: priorFile, index: 2, size: priorBytes.length, priority: 0, progress: 1 },
  ];
  const job1 = bookJob(plan1, first);
  const job2 = bookJob(plan2, second);
  await withVirtualFs(files, async () => {
    qbit.set({ state: "stoppedUP", files: baseFiles });
    const sessionA = newBookAcquisition(shared.state, storage, qbit.qb);
    const sessionB = newBookAcquisition(shared.state, storage, qbit.qb);
    assert.equal(await sessionA.transfer(job1, async () => true), "pending");
    assert.deepEqual(qbit.calls, [
      ["managed", packHash],
      ["start", packHash, [0]],
    ]);
    assert.equal(first.step.state, "downloading");
    assert.equal(qbit.peek()!.files[0].priority, 1);
    assert.equal(qbit.peek()!.files[2].progress, 1);

    // A second request in another session/tick waits without touching qBittorrent.
    assert.equal(await sessionB.transfer(job2, async () => true), "pending");
    assert.equal(first.step.state, "downloading");
    assert.equal(second.step.state, "planned");
    assert.equal(qbit.calls.length, 2);
    assert.equal(qbit.peek()!.files[1].priority, 0);
    assert.equal(await sessionB.transfer(job2, async () => true), "pending");
    assert.equal(qbit.calls.length, 2);

    // Cancelling the waiting request must not stop the active owner.
    await sessionB.stop(job2);
    assert.equal(qbit.calls.length, 2);
    assert.equal(first.step.state, "downloading");
    assert.equal(qbit.peek()!.files[0].priority, 1);

    // The active owner completes across ticks; its step remains durable until bound.
    qbit.set({
      state: "downloading",
      files: baseFiles.map((file) =>
        file.index === 0 ? { ...file, priority: 1, progress: 0.5 } : file,
      ),
    });
    assert.equal(await sessionA.transfer(refreshJob(job1, first), async () => true), "pending");
    qbit.set({
      state: "downloading",
      files: baseFiles.map((file) =>
        file.index === 0 ? { ...file, priority: 1, progress: 1 } : file,
      ),
    });
    assert.equal(await sessionA.transfer(refreshJob(job1, first), async () => true), "bound");
    assert.equal(files.get(join("virtual", "Downloads", "Complete", hash1 + ".cbz"))!.equals(normalized1), true);
    assert.equal(shared.steps.get(first.asset.id)!.state, "bound");
    assert.equal(files.get(join("virtual", "Downloads", "Incomplete", priorFile))!.equals(priorBytes), true);

    // Restart the second worker/session. Once the first is bound, the waiting
    // request acquires ownership, preserves completed files and finishes.
    const restarted = newBookAcquisition(shared.state, storage, qbit.qb);
    const restartJob2 = bookJob(plan2, second);
    assert.equal(await restarted.transfer(restartJob2, async () => true), "pending");
    assert.deepEqual(qbit.calls.at(-1), ["start", packHash, [1]]);
    assert.equal(second.step.state, "downloading");
    const afterSecondStart = qbit.peek();
    assert.ok(afterSecondStart);
    assert.equal(afterSecondStart.files[0].progress, 1);
    assert.equal(afterSecondStart.files[0].priority, 0);
    assert.equal(afterSecondStart.files[1].priority, 1);
    assert.equal(afterSecondStart.files[2].progress, 1);
    qbit.set({
      state: "downloading",
      files: baseFiles.map((file) =>
        file.index === 1 ? { ...file, priority: 1, progress: 1 } : { ...file, priority: 0 },
      ),
    });
    assert.equal(await restarted.transfer(refreshJob(restartJob2, second), async () => true), "bound");
    assert.equal(files.get(join("virtual", "Downloads", "Complete", hash2 + ".cbz"))!.equals(normalized2), true);
    assert.equal(files.has(join("virtual", "Downloads", "Incomplete", file1)), false);
    assert.equal(files.has(join("virtual", "Downloads", "Incomplete", file2)), false);
    assert.equal(files.get(join("virtual", "Downloads", "Incomplete", priorFile))!.equals(priorBytes), true);
    assert.ok(published.some((item) => item.name === hash1 + ".cbz"));
    assert.ok(published.some((item) => item.name === hash2 + ".cbz"));
  });

  // Cancelling the active owner itself is allowed to stop its managed hash.
  {
    const active = sharedBookState(mangaTitle, release as unknown as Record<string, unknown>, [1]);
    const owner = active.fixture(1);
    const map = new Map<string, Buffer>([[join("virtual", "Downloads", "Incomplete", file1), book1]]);
    const { storage: store } = virtualStorage(map);
    const qb = fakeQbit();
    qb.set({ state: "stoppedUP", files: [baseFiles[0], baseFiles[1]] });
    const run = newBookAcquisition(active.state, store, qb.qb);
    await withVirtualFs(map, async () => {
      assert.equal(await run.transfer(bookJob(plan1, owner), async () => true), "pending");
      const before = qb.calls.length;
      await run.stop(bookJob(plan1, owner));
      assert.equal(qb.calls.length, before + 1);
      assert.deepEqual(qb.calls.at(-1), ["stop", packHash]);
    });
  }
});

test("GetComics direct PixelDrain verifies /info hash_sha256 before normalization and binds normalized bytes", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const normalized = await normalizeBook(book, comicTitle, 1, true);
  const hash = digest(normalized);
  const originalHash = digest(book);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, published, quarantine } = virtualStorage(files);
  const requests: string[] = [];
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url === "https://pixeldrain.com/api/file/Abcd1234/info")
      return Response.json({
        id: "Abcd1234",
        name: "Signal Harbor 001.cbz",
        size: book.length,
        hash_sha256: originalHash,
      });
    if (url === "https://pixeldrain.com/api/file/Abcd1234")
      return new Response(book, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  const job = bookJob(offer.plan, fixture);
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "bound");
    assert.deepEqual(requests, [
      "https://pixeldrain.com/api/file/Abcd1234/info",
      "https://pixeldrain.com/api/file/Abcd1234",
    ]);
    assert.equal(fixture.step.state, "bound");
    assert.equal(fixture.asset.state, "queued");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][2], hash + ".cbz");
    assert.equal(fixture.sources[0][3], normalized.length);
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.notEqual(hash, originalHash);
    assert.equal(
      files.get(join("virtual", "Downloads", "Complete", hash + ".cbz"))!.equals(normalized),
      true,
    );
    assert.equal(
      [...files.keys()].some((path) => path.includes("Incomplete")),
      false,
      "the imported source is moved, not copied",
    );
    assert.equal(quarantine.length, 0);
    assert.deepEqual(fixture.approvals, [
      [fixture.request, 1, fixture.key, "local", "comic", "getcomics/getcomics-uploader", null],
    ]);
  });
});

test("GetComics PixelDrain requires /info hash_sha256, checks original checksum and quarantines wrong identity", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);

  {
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage, published } = virtualStorage(files);
    const requests: string[] = [];
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      return Response.json({
        id: "Abcd1234",
        name: "notes.txt",
        size: book.length,
        hash_sha256: digest(book),
      });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /BAD_MANIFEST/,
      );
      assert.deepEqual(requests, ["https://pixeldrain.com/api/file/Abcd1234/info"]);
      assert.equal(published.length, 0);
      assert.equal(fixture.sources.length, 0);
      assert.equal(fixture.asset.state, "needs_source");
    });
  }

  {
    const wrong = await generateBook(generated, 2);
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/info"))
        return Response.json({
          id: "Abcd1234",
          name: "Signal Harbor 001.cbz",
          size: wrong.length,
          hash_sha256: digest(wrong),
        });
      return new Response(wrong, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /BAD_METADATA/,
      );
      assert.deepEqual(
        quarantine.map((item) => item.name),
        [digest(wrong) + ".blocked"],
      );
      assert.equal(published.length, 0);
      assert.equal(fixture.sources.length, 0);
      assert.equal(fixture.asset.state, "needs_source");
    });
  }

  {
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage, published } = virtualStorage(files);
    const requests: string[] = [];
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      return Response.json({
        id: "Abcd1234",
        name: "Signal Harbor 001.cbz",
        size: book.length,
      });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /BAD_MANIFEST/,
      );
      assert.deepEqual(requests, ["https://pixeldrain.com/api/file/Abcd1234/info"]);
      assert.equal(published.length, 0);
      assert.equal(fixture.sources.length, 0);
    });
  }

  {
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const requests: string[] = [];
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/info"))
        return Response.json({
          id: "Abcd1234",
          name: "Signal Harbor 001.cbz",
          size: book.length,
          hash_sha256: "0".repeat(64),
        });
      return new Response(book, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /CHECKSUM/,
      );
      assert.deepEqual(requests, [
        "https://pixeldrain.com/api/file/Abcd1234/info",
        "https://pixeldrain.com/api/file/Abcd1234",
      ]);
      assert.deepEqual(
        quarantine.map((item) => item.name),
        [digest(book) + ".blocked"],
      );
      assert.equal(published.length, 0);
      assert.equal(fixture.sources.length, 0);
      assert.equal(fixture.asset.state, "needs_source");
    });
  }
});

test("PixelDrain book transfer quarantines a complete corrupt partial and redownloads on retry", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const root = await fspModule.mkdtemp(join(tmpdir(), "mm-pd-corrupt-part-"));
  try {
    const corrupt = Buffer.from(book);
    corrupt[corrupt.length - 1] ^= 0xff;
    const key = digest(
      ["book-pixeldrain", "Abcd1234", "Signal Harbor 001.cbz", String(book.length)].join("/"),
    ).slice(0, 40);
    const dir = join(root, "Downloads", "Incomplete");
    await fspModule.mkdir(dir, { recursive: true });
    await fspModule.writeFile(join(dir, key + ".part"), corrupt);
    const first = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const firstStorage = virtualStorage(new Map(), root);
    let fileRequests = 0;
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/info"))
        return Response.json({
          id: "Abcd1234",
          name: "Signal Harbor 001.cbz",
          size: book.length,
          hash_sha256: digest(book),
        });
      fileRequests++;
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    };
    const firstAcquisition = newBookAcquisition(
      first.state,
      firstStorage.storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await assert.rejects(
      firstAcquisition.transfer(bookJob(offer.plan, first), async () => true),
      /CHECKSUM/,
    );
    assert.equal(fileRequests, 0);
    assert.deepEqual(await fspModule.readdir(dir), []);
    assert.deepEqual(
      firstStorage.quarantine.map((item) => item.name),
      [digest(corrupt) + ".blocked"],
    );
    const second = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const secondStorage = virtualStorage(new Map(), root);
    const secondAcquisition = newBookAcquisition(
      second.state,
      secondStorage.storage,
      undefined,
      http as unknown as typeof fetch,
    );
    assert.equal(
      await secondAcquisition.transfer(bookJob(offer.plan, second), async () => true),
      "bound",
    );
    assert.equal(fileRequests, 1);
    assert.equal(secondStorage.published.length, 1);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("PixelDrain book transfer refuses a hard-linked partial and leaves the library file untouched", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const root = await fspModule.mkdtemp(join(tmpdir(), "mm-pd-link-part-"));
  try {
    const key = digest(
      ["book-pixeldrain", "Abcd1234", "Signal Harbor 001.cbz", String(book.length)].join("/"),
    ).slice(0, 40);
    const dir = join(root, "Downloads", "Incomplete");
    const library = join(root, "Library");
    await fspModule.mkdir(dir, { recursive: true });
    await fspModule.mkdir(library, { recursive: true });
    const libraryFile = join(library, "book.cbz");
    await fspModule.writeFile(libraryFile, "library bytes");
    const part = join(dir, key + ".part");
    let hardLinked = false;
    try {
      await fspModule.link(libraryFile, part);
      hardLinked = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EPERM", "EISDIR", "ENOTSUP", "EXDEV", "ENOSYS"].includes(String(code))) throw error;
      await fspModule.mkdir(part);
    }
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const { storage } = virtualStorage(new Map(), root);
    let fileRequests = 0;
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/info"))
        return Response.json({
          id: "Abcd1234",
          name: "Signal Harbor 001.cbz",
          size: book.length,
          hash_sha256: digest(book),
        });
      fileRequests++;
      return new Response(book as unknown as BodyInit, { status: 200 });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await assert.rejects(
      acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      /UNSAFE_PATH/,
    );
    assert.equal(fileRequests, 0);
    assert.equal(await fspModule.readFile(libraryFile, "utf8"), "library bytes");
    if (hardLinked) assert.equal(await fspModule.readFile(part, "utf8"), "library bytes");
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("PixelDrain 5xx responses stay pending with durable Retry-After backoff", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage } = virtualStorage(files);
  let calls = 0;
  const http = async () => {
    calls++;
    return new Response("down", {
      status: 503,
      headers: { "content-type": "text/plain", "content-length": "4", "retry-after": "3600" },
    });
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "pending",
    );
  });
  assert.equal(calls, 1);
  assert.equal(fixture.step.error, "PROVIDER_HTTP_5XX");
  const delay = (fixture.step.changed.getTime() - Date.now()) / 1000;
  assert.ok(delay >= 3590 && delay <= 3601, String(delay));
});

test("direct Absolute Batman 025 (2026) on the 2024 ongoing run normalizes real-style CBZ without ComicInfo", async () => {
  const pages = [await jpeg("#102030"), await jpeg("#405060")];
  const base = "Absolute Batman 025 (2026) (Digital) (Shan-Empire)";
  const raw = cbz({
    [`${base}/`]: new Uint8Array(0),
    [`${base}/${base}-001.jpg`]: pages[0],
    [`${base}/${base}-002.jpg`]: pages[1],
  });
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/absolute-batman-25/",
    name: base + ".cbz",
    issuer: "Shan-Empire",
    mirrors: ["pixeldrain:Abs025"],
    bytes: raw.length,
  };
  const [decision] = decide(absoluteTarget, [release]);
  assert.equal(decision.outcome, "review");
  assert.ok(!decision.reasons.includes("spin-off or different title"));
  const offer = bookOffer(absoluteTarget, release, decision);
  assert.ok(offer);
  assert.equal(offer.unit, 25);
  assert.equal(offer.plan.year, 2024);
  const searched = searchFixture(absoluteTitle, release, { units: [25] });
  await searched.searches.run(searched.request);
  assert.equal(searched.state.searches.get(searched.request)?.phase, "transferring");
  assert.equal(searched.state.searches.get(searched.request)?.enabled, true);
  assert.match(
    searched.state.searches.get(searched.request)?.summary ?? "",
    /once automatically for this exact comic request/,
  );
  const found = [...searched.state.discoveries.values()][0];
  assert.ok(found);
  assert.equal(found.accepted, true);
  assert.equal(found.decision.outcome, "review");
  assert.deepEqual(found.decision.units, [25]);
  await searched.searches.run(searched.request);
  assert.equal(searched.transfers.length, 1);
  const approvedPlan = searched.transfers[0].rule;
  assert.ok(isBookPlan(approvedPlan));
  assert.equal(approvedPlan.unit, 25);
  assert.equal(approvedPlan.year, 2024);
  const expected = await normalizeBook(raw, absoluteTitle, 25, true);
  const hash = digest(expected);
  const fixture = fakeBookState(absoluteTitle, release as unknown as Record<string, unknown>, {
    unit: 25,
    units: [25],
  });
  const files = new Map<string, Buffer>();
  const { storage, published, quarantine } = virtualStorage(files);
  const requests: string[] = [];
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url === "https://pixeldrain.com/api/file/Abs025/info")
      return Response.json({
        id: "Abs025",
        name: base + ".cbz",
        size: raw.length,
        hash_sha256: digest(raw),
      });
    if (url === "https://pixeldrain.com/api/file/Abs025")
      return new Response(raw, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(await acquisition.transfer(bookJob(offer.plan, fixture), async () => true), "bound");
    assert.deepEqual(requests, [
      "https://pixeldrain.com/api/file/Abs025/info",
      "https://pixeldrain.com/api/file/Abs025",
    ]);
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][2], hash + ".cbz");
    assert.equal(fixture.sources[0][3], expected.length);
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.equal(
      files.get(join("virtual", "Downloads", "Complete", hash + ".cbz"))!.equals(expected),
      true,
    );
    assert.equal(
      [...files.keys()].some((path) => path.includes("Incomplete")),
      false,
      "the imported source is moved, not copied",
    );
    assert.equal(quarantine.length, 0);
    assert.deepEqual(fixture.approvals, [
      [fixture.request, 1, fixture.key, "local", "comic", "getcomics/Shan-Empire", null],
    ]);
    const inspected = await inspectBook(expected);
    assert.equal(inspected.info.Series, "Absolute Batman");
    assert.equal(inspected.info.Number, 25);
    assert.equal(inspected.info.Year, 2024);
    assert.equal(inspected.info.LanguageISO, "en");
    assert.deepEqual(Object.keys(unzipSync(expected)).sort(), ["0001.jpg", "0002.jpg", "ComicInfo.xml"]);
  });
});

test("manga CBZ lacking ComicInfo requires explicit external English evidence such as RSS 3_1", async () => {
  const pages = [await jpeg("#aabbcc"), await jpeg("#ccbbaa")];
  const rawEntries: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 40; page++)
    rawEntries[`Paper Comet c001/Paper Comet c001-${String(page).padStart(3, "0")}.jpg`] =
      pages[page % pages.length];
  const raw = cbz(rawEntries);
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1",
    name: "Paper Comet c001 (2026) (Digital) (English)",
    infoHash: nyAAHash,
    seeds: 5,
    issuer: "uploader",
    files: ["Paper Comet c001.cbz"],
    bytes: raw.length,
  };
  const [decision] = decide(mangaTarget, [release]);
  assert.equal(decision.outcome, "review");
  const offer = bookOffer(mangaTarget, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.english, undefined);

  {
    const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
    const path = join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz");
    const files = new Map<string, Buffer>([[path, raw]]);
    const { storage, published, quarantine } = virtualStorage(files);
    const qbit = fakeQbit();
    const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
    const job = bookJob(offer.plan, fixture);
    await withVirtualFs(files, async () => {
      await acquisition.transfer(job, async () => true);
      qbit.set({
        state: "downloading",
        files: [{ name: "Paper Comet c001.cbz", index: 0, size: raw.length, priority: 1, progress: 1 }],
      });
      await assert.rejects(
        acquisition.transfer(refreshJob(job, fixture), async () => true),
        /BAD_METADATA/,
      );
      assert.deepEqual(
        quarantine.map((item) => item.name),
        [digest(raw) + ".blocked"],
      );
      assert.equal(published.length, 0);
      assert.equal(fixture.sources.length, 0);
      assert.equal(files.get(path)!.equals(raw), true);
    });
  }

  const evidenced: Hit = { ...release, language: "en" };
  const [evidencedDecision] = decide(mangaTarget, [evidenced]);
  assert.equal(evidencedDecision.outcome, "review");
  const evidencedOffer = bookOffer(mangaTarget, evidenced, evidencedDecision);
  assert.ok(evidencedOffer);
  assert.equal(evidencedOffer.plan.english, true);
  const explicit = bookOffer(mangaTarget, { ...release, english: true } as Hit, decision);
  assert.ok(explicit);
  assert.equal(explicit.plan.english, true);

  const expected = await normalizeBook(raw, mangaTitle, 1, true);
  const hash = digest(expected);
  const fixture = fakeBookState(mangaTitle, evidenced as unknown as Record<string, unknown>);
  const path = join("virtual", "Downloads", "Incomplete", "Paper Comet c001.cbz");
  const files = new Map<string, Buffer>([[path, raw]]);
  const { storage, published, quarantine } = virtualStorage(files);
  const qbit = fakeQbit();
  const acquisition = newBookAcquisition(fixture.state, storage, qbit.qb);
  const job = bookJob(evidencedOffer.plan, fixture);
  await withVirtualFs(files, async () => {
    await acquisition.transfer(job, async () => true);
    qbit.set({
      state: "downloading",
      files: [{ name: "Paper Comet c001.cbz", index: 0, size: raw.length, priority: 1, progress: 1 }],
    });
    assert.equal(await acquisition.transfer(refreshJob(job, fixture), async () => true), "bound");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][2], hash + ".cbz");
    assert.equal(fixture.sources[0][3], expected.length);
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.equal(
      files.get(join("virtual", "Downloads", "Complete", hash + ".cbz"))!.equals(expected),
      true,
    );
    assert.equal(files.has(path), false, "the imported source is moved, not copied");
    assert.equal(quarantine.length, 0);
    const inspected = await inspectBook(expected);
    assert.equal(inspected.info.Series, "Paper Comet");
    assert.equal(inspected.info.Number, 1);
    assert.equal(inspected.info.Year, 2026);
    assert.equal(inspected.info.LanguageISO, "en");
  });
});

test("GetComics PixelDrain sends optional local bearer auth and fails closed on auth or redirect", async () => {
  const previous = process.env.PIXELDRAIN_API_KEY;
  const key = "synthetic-pd-book-key";
  try {
    process.env.PIXELDRAIN_API_KEY = key;
    const generated = catalog.find((entry) => entry.id === "demo")!;
    const book = await generateBook(generated, 1);
    const normalized = await normalizeBook(book, comicTitle, 1, true);
    const release: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors: ["pixeldrain:Abcd1234"],
      bytes: 2048,
    };
    const [decision] = decide(comicTarget, [release]);
    const offer = bookOffer(comicTarget, release, decision);
    assert.ok(offer);
    const seen: { url: string; authorization: string | null; redirect?: RequestRedirect }[] = [];
    const http = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization");
      assert.equal(authorization, "Bearer " + key);
      seen.push({ url, authorization, redirect: init?.redirect });
      if (url.endsWith("/info"))
        return Response.json({
          id: "Abcd1234",
          name: "Signal Harbor 001.cbz",
          size: book.length,
          hash_sha256: digest(book),
        });
      return new Response(book, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    };
    {
      const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
      const files = new Map<string, Buffer>();
      const { storage, published } = virtualStorage(files);
      const acquisition = newBookAcquisition(
        fixture.state,
        storage,
        undefined,
        http as unknown as typeof fetch,
      );
      await withVirtualFs(files, async () => {
        assert.equal(
          await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
          "bound",
        );
      });
      assert.deepEqual(
        seen.map((call) => [call.url, call.redirect]),
        [
          ["https://pixeldrain.com/api/file/Abcd1234/info", "error"],
          ["https://pixeldrain.com/api/file/Abcd1234", "error"],
        ],
      );
      assert.deepEqual(
        published.map((item) => item.name),
        [digest(normalized) + ".cbz"],
      );
    }
    for (const mode of ["auth", "redirect"] as const) {
      let calls = 0;
      const failing = async (_input: string | URL | Request, init?: RequestInit) => {
        calls++;
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + key);
        if (mode === "auth") return new Response("denied", { status: 401 });
        return new Response("", { status: 302, headers: { location: "https://evil.example/x" } });
      };
      const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
      const files = new Map<string, Buffer>();
      const { storage, published, quarantine } = virtualStorage(files);
      const acquisition = newBookAcquisition(
        fixture.state,
        storage,
        undefined,
        failing as unknown as typeof fetch,
      );
      await withVirtualFs(files, async () => {
        await assert.rejects(
          acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
          (error: Error) => {
            assert.match(
              error.message,
              mode === "auth" ? /PIXELDRAIN_AUTH/ : /PIXELDRAIN_REDIRECT/,
            );
            assert.ok(!error.message.includes(key));
            return true;
          },
        );
      });
      assert.equal(calls, 1);
      assert.equal(published.length, 0);
      assert.equal(quarantine.length, 0);
      assert.equal(fixture.sources.length, 0);
      assert.equal(fixture.asset.state, "needs_source");
    }
  } finally {
    if (previous === undefined) delete process.env.PIXELDRAIN_API_KEY;
    else process.env.PIXELDRAIN_API_KEY = previous;
  }
});

test("PixelDrain book transfer enforces durable rolling budget, exact resume offset and checksum", async () => {
  const previous = process.env.PIXELDRAIN_BUDGET_BYTES;
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const normalized = await normalizeBook(book, comicTitle, 1, true);
  const originalHash = digest(book);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  try {
    process.env.PIXELDRAIN_BUDGET_BYTES = String(book.length - 1);
    {
      const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
      const files = new Map<string, Buffer>();
      const { storage, published } = virtualStorage(files);
      const requests: string[] = [];
      const http = async (input: string | URL | Request) => {
        const url = String(input);
        requests.push(url);
        if (url.endsWith("/info"))
          return Response.json({
            id: "Abcd1234",
            name: "Signal Harbor 001.cbz",
            size: book.length,
            hash_sha256: originalHash,
          });
        throw Error("UNEXPECTED_FILE_REQUEST");
      };
      const acquisition = newBookAcquisition(
        fixture.state,
        storage,
        undefined,
        http as unknown as typeof fetch,
      );
      await withVirtualFs(files, async () => {
        await assert.rejects(
          acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
          /PIXELDRAIN_BUDGET/,
        );
      });
      assert.deepEqual(requests, ["https://pixeldrain.com/api/file/Abcd1234/info"]);
      assert.equal(fixture.budgetRows.size, 0);
      assert.equal(fixture.sources.length, 0);
      assert.equal(published.length, 0);
      assert.equal(fixture.asset.state, "needs_source");
    }

    delete process.env.PIXELDRAIN_BUDGET_BYTES;
    const leaf = "Signal Harbor 001.cbz";
    const total = book.length;
    const key = digest(["book-pixeldrain", "Abcd1234", leaf, String(total)].join("/")).slice(0, 40);
    const partPath = join("virtual", "Downloads", "Incomplete", key + ".part");
    const prefix = book.subarray(0, 20);
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>([[partPath, Buffer.from(prefix)]]);
    const { storage, published, quarantine } = virtualStorage(files);
    const requests: { url: string; range?: string }[] = [];
    const http = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({ url, range: headers.get("range") ?? undefined });
      if (url.endsWith("/info"))
        return Response.json({
          id: "Abcd1234",
          name: leaf,
          size: total,
          hash_sha256: originalHash,
        });
      if (url === "https://pixeldrain.com/api/file/Abcd1234") {
        assert.equal(headers.get("range"), "bytes=20-");
        return new Response(book.subarray(20), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": `bytes 20-${total - 1}/${total}`,
          },
        });
      }
      throw Error("UNEXPECTED_URL: " + url);
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "bound",
      );
    });
    assert.deepEqual(requests, [
      { url: "https://pixeldrain.com/api/file/Abcd1234/info", range: undefined },
      { url: "https://pixeldrain.com/api/file/Abcd1234", range: "bytes=20-" },
    ]);
    assert.equal(files.has(partPath), false, "the imported source is moved, not copied");
    assert.equal(quarantine.length, 0);
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], digest(normalized));
    assert.equal(fixture.sources[0][2], digest(normalized) + ".cbz");
    assert.equal(fixture.sources[0][3], normalized.length);
    assert.deepEqual(
      published.map((item) => item.name),
      [digest(normalized) + ".cbz"],
    );
    const budget = fixture.budgetRows.get("pixeldrain:book:" + key);
    assert.equal(budget?.bytes, total);
    assert.ok(budget && budget.expires_at.getTime() > Date.now() + 23 * 60 * 60 * 1000);
  } finally {
    if (previous === undefined) delete process.env.PIXELDRAIN_BUDGET_BYTES;
    else process.env.PIXELDRAIN_BUDGET_BYTES = previous;
  }
});

function rar4(
  files: Record<string, Uint8Array>,
  options: { encrypted?: boolean; unpacked?: Record<string, number> } = {},
) {
  function header(type: number, flags: number, length: number) {
    const b = Buffer.alloc(length);
    b[2] = type;
    b.writeUInt16LE(flags, 3);
    b.writeUInt16LE(length, 5);
    return b;
  }
  function checksum(b: Buffer) {
    b.writeUInt16LE(crc32(b.subarray(2)) & 65535, 0);
    return b;
  }
  const parts = [Buffer.from("526172211a0700", "hex"), checksum(header(0x73, 0, 13))];
  for (const [path, bytes] of Object.entries(files)) {
    const name = Buffer.from(path);
    const h = header(0x74, 0x8000 | (options.encrypted ? 0x0004 : 0), 32 + name.length);
    h.writeUInt32LE(bytes.length, 7);
    h.writeUInt32LE(options.unpacked?.[path] ?? bytes.length, 11);
    h[15] = 2;
    h.writeUInt32LE(crc32(bytes) >>> 0, 16);
    h[24] = 20;
    h[25] = 0x30;
    h.writeUInt16LE(name.length, 26);
    h[28] = 32;
    name.copy(h, 32);
    parts.push(checksum(h), Buffer.from(bytes));
  }
  parts.push(checksum(header(0x7b, 0, 7)));
  return Buffer.concat(parts);
}

function rar5(files: Record<string, Uint8Array>) {
  const vint = (value: number) => {
    const bytes: number[] = [];
    let n = value;
    do {
      let b = n & 0x7f;
      n = Math.floor(n / 128);
      if (n) b |= 0x80;
      bytes.push(b);
    } while (n);
    return Buffer.from(bytes);
  };
  const block = (body: Buffer) => {
    const data = Buffer.concat([vint(body.length), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32LE(crc32(data) >>> 0, 0);
    return Buffer.concat([crc, data]);
  };
  const parts = [
    Buffer.from("526172211a070100", "hex"),
    block(Buffer.concat([vint(1), vint(0), vint(0)])),
  ];
  for (const [path, bytes] of Object.entries(files)) {
    const name = Buffer.from(path);
    const crc = Buffer.alloc(4);
    crc.writeUInt32LE(crc32(bytes) >>> 0, 0);
    const body = Buffer.concat([
      vint(2),
      vint(0x0002),
      vint(bytes.length),
      vint(0x0004),
      vint(bytes.length),
      vint(0x20),
      crc,
      vint(0),
      vint(0),
      vint(name.length),
      name,
    ]);
    parts.push(block(body), Buffer.from(bytes));
  }
  parts.push(block(Buffer.concat([vint(5), vint(0), vint(0)])));
  return Buffer.concat(parts);
}

test("GetComics PixelDrain CBR converts real RAR4 and RAR5 fixtures to normalized CBZ and preserves originals", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const source = unzipSync(book);
  const pages: Record<string, Uint8Array> = {};
  for (const [name, bytes] of Object.entries(source)) {
    if (/\.(?:jpe?g|png|webp)$/i.test(name)) pages[name] = bytes;
  }
  const fixtures = [rar4(pages), rar5(pages)];
  let expected: Buffer | undefined;
  for (const fixture of fixtures) {
    const release: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors: ["pixeldrain:Abcd1234"],
      bytes: 2048,
    };
    const [decision] = decide(comicTarget, [release]);
    const offer = bookOffer(comicTarget, release, decision);
    assert.ok(offer);
    const fixtureState = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-cbr-")));
    try {
      const { storage, published, quarantine } = virtualStorage(files, root);
      const requests: string[] = [];
      const originalHash = digest(fixture);
      const http = async (input: string | URL | Request) => {
        const url = String(input);
        requests.push(url);
        if (url === "https://pixeldrain.com/api/file/Abcd1234/info")
          return Response.json({
            id: "Abcd1234",
            name: "Signal Harbor 001.cbr",
            size: fixture.length,
            hash_sha256: originalHash,
          });
        if (url === "https://pixeldrain.com/api/file/Abcd1234")
          return new Response(fixture, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        throw Error("UNEXPECTED_URL: " + url);
      };
      const acquisition = newBookAcquisition(
        fixtureState.state,
        storage,
        undefined,
        http as unknown as typeof fetch,
      );
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixtureState), async () => true),
        "bound",
      );
      assert.deepEqual(requests, [
        "https://pixeldrain.com/api/file/Abcd1234/info",
        "https://pixeldrain.com/api/file/Abcd1234",
      ]);
      const key = digest(
        ["book-pixeldrain", "Abcd1234", "Signal Harbor 001.cbr", String(fixture.length)].join("/"),
      ).slice(0, 40);
      const part = join(root, "Downloads", "Incomplete", key + ".part");
      await assert.rejects(fspModule.readFile(part), /ENOENT/);
      assert.equal(quarantine.length, 0);
      assert.equal(fixtureState.sources.length, 1);
      assert.equal(published.length, 1);
      const normalized = files.get(join(root, "Downloads", "Complete", published[0].name))!;
      assert.ok(normalized);
      assert.equal(published[0].name, digest(normalized) + ".cbz");
      assert.equal(fixtureState.sources[0][1], digest(normalized));
      assert.equal(fixtureState.sources[0][2], digest(normalized) + ".cbz");
      assert.equal(fixtureState.sources[0][3], normalized.length);
      assert.equal(fixtureState.budgetRows.get("pixeldrain:book:" + key)?.bytes, fixture.length);
      assert.deepEqual(fixtureState.approvals, [
        [
          fixtureState.request,
          1,
          fixtureState.key,
          "local",
          "comic",
          "getcomics/getcomics-uploader",
          null,
        ],
      ]);
      const inspected = await inspectBook(normalized);
      assert.equal(inspected.info.Series, "Signal Harbor");
      assert.equal(inspected.info.Number, 1);
      assert.equal(inspected.info.Year, 2026);
      assert.equal(inspected.info.LanguageISO, "en");
      assert.deepEqual(Object.keys(unzipSync(normalized)).sort(), [
        "0001.jpg",
        "0002.jpg",
        "0003.jpg",
        "ComicInfo.xml",
      ]);
      const entries = await fspModule.readdir(root, { recursive: true });
      assert.equal(
        entries.some((entry) => /\.(?:jpg|jpeg|png|webp|xml)$/i.test(String(entry))),
        false,
      );
      if (!expected) expected = normalized;
      else assert.equal(normalized.equals(expected), true);
    } finally {
      await fspModule.rm(root, { recursive: true, force: true });
    }
  }
});

test("GetComics PixelDrain CBR rejects malformed, traversal, oversize, encrypted and non-RAR payloads", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const page = unzipSync(book)["001.jpg"];
  assert.ok(page);
  const cases: [string, Buffer, RegExp][] = [
    ["malformed", Buffer.concat([Buffer.from("526172211a0700", "hex"), Buffer.from("broken")]), /UNSAFE_ARCHIVE/],
    ["non-RAR", Buffer.from("PK\u0003\u0004not-rar"), /UNSAFE_ARCHIVE/],
    ["traversal", rar4({ "../escape.jpg": page }), /UNSAFE_PATH/],
    ["encrypted", rar4({ "001.jpg": page }, { encrypted: true }), /UNSAFE_ARCHIVE/],
    [
      "oversize",
      rar4({ "001.jpg": page }, { unpacked: { "001.jpg": 16 * 1024 * 1024 + 1 } }),
      /UNSAFE_ARCHIVE/,
    ],
  ];
  for (const [label, payload, pattern] of cases) {
    const release: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors: ["pixeldrain:Abcd1234"],
      bytes: 2048,
    };
    const [decision] = decide(comicTarget, [release]);
    const offer = bookOffer(comicTarget, release, decision);
    assert.ok(offer);
    const fixtureState = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-cbr-bad-")));
    try {
      const { storage, published, quarantine } = virtualStorage(files, root);
      const originalHash = digest(payload);
      const http = async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://pixeldrain.com/api/file/Abcd1234/info")
          return Response.json({
            id: "Abcd1234",
            name: "Signal Harbor 001.cbr",
            size: payload.length,
            hash_sha256: originalHash,
          });
        if (url === "https://pixeldrain.com/api/file/Abcd1234")
          return new Response(payload as unknown as BodyInit, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        throw Error("UNEXPECTED_URL: " + url);
      };
      const acquisition = newBookAcquisition(
        fixtureState.state,
        storage,
        undefined,
        http as unknown as typeof fetch,
      );
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixtureState), async () => true),
        (error: Error) => {
          assert.match(error.message, pattern, label);
          return true;
        },
      );
      assert.equal(quarantine.length, 1, label);
      assert.equal(quarantine[0].bytes, payload.length, label);
      assert.equal(published.length, 0, label);
      assert.equal(fixtureState.sources.length, 0, label);
      assert.equal(fixtureState.asset.state, "needs_source", label);
      const key = digest(
        ["book-pixeldrain", "Abcd1234", "Signal Harbor 001.cbr", String(payload.length)].join("/"),
      ).slice(0, 40);
      const part = join(root, "Downloads", "Incomplete", key + ".part");
      assert.equal((await fspModule.readFile(part)).equals(payload), true, label);
    } finally {
      await fspModule.rm(root, { recursive: true, force: true });
    }
  }
});

test("GetComics PixelDrain CBR extension gate rejects .rar and manga CBR before download", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const page = unzipSync(book)["001.jpg"];
  assert.ok(page);
  const payload = rar4({ "001.jpg": page });
  const cases: { title: Title; target: Target; release: Hit; leaf: string }[] = [
    {
      title: comicTitle,
      target: comicTarget,
      release: {
        provider: "getcomics",
        ref: "/comics/signal-harbor-1/",
        name: "Signal Harbor #1 (2026) (Digital)",
        issuer: "getcomics-uploader",
        mirrors: ["pixeldrain:Abcd1234"],
        bytes: 2048,
      },
      leaf: "Signal Harbor 001.rar",
    },
    {
      title: mangaTitle,
      target: mangaTarget,
      release: {
        provider: "getcomics",
        ref: "/comics/paper-comet-c001/",
        name: "Paper Comet c001 (2026) (Digital)",
        issuer: "getcomics-uploader",
        mirrors: ["pixeldrain:Abcd1234"],
        bytes: 2048,
      },
      leaf: "Paper Comet c001.cbr",
    },
  ];
  for (const entry of cases) {
    const [decision] = decide(entry.target, [entry.release]);
    const offer = bookOffer(entry.target, entry.release, decision);
    assert.ok(offer);
    const fixture = fakeBookState(entry.title, entry.release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const requests: string[] = [];
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://pixeldrain.com/api/file/Abcd1234/info")
        return Response.json({
          id: "Abcd1234",
          name: entry.leaf,
          size: payload.length,
          hash_sha256: digest(payload),
        });
      throw Error("UNEXPECTED_URL: " + url);
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /BAD_MANIFEST/,
      );
    });
    assert.deepEqual(requests, ["https://pixeldrain.com/api/file/Abcd1234/info"]);
    assert.equal(published.length, 0);
    assert.equal(quarantine.length, 0);
    assert.equal(fixture.sources.length, 0);
    assert.equal(fixture.asset.state, "needs_source");
  }
});

test("GetComics non-PixelDrain direct links download, normalize and bind with integrity checks", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/signal-harbor-1.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.source, "getcomics");
  assert.equal(offer.plan.ref, "/comics/signal-harbor-1/");
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, published } = virtualStorage(files);
  const requests: string[] = [];
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url === "https://files.example.test/signal-harbor-1.cbz")
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(book.length),
        },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
  });
  assert.deepEqual(requests, ["https://files.example.test/signal-harbor-1.cbz"]);
  assert.equal(published.length, 1);
  assert.equal(published[0]?.parts[1], "Complete");
  assert.equal(fixture.sources.length, 1);
  assert.equal(fixture.asset.state, "queued");
});

test("offline storage during normalization is retryable and never quarantines the download", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/signal-harbor-1.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, quarantine } = virtualStorage(files);
  const offline = {
    ...storage,
    dir: async (parts: string[]) => {
      if (parts[0] === "Processing") throw Error("VOLUME_OFFLINE");
      return storage.dir(parts);
    },
  } as unknown as Storage;
  const http = async () =>
    new Response(book as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "application/zip", "content-length": String(book.length) },
    });
  const acquisition = newBookAcquisition(
    fixture.state,
    offline,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    await assert.rejects(
      acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      /VOLUME_OFFLINE/,
    );
  });
  assert.equal(quarantine.length, 0);
});

test("GetComics article page fallback resolves other providers and rejects unsafe redirects", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["intermediate page"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  assert.equal(offer.plan.source, "getcomics");
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, published } = virtualStorage(files);
  const requests: string[] = [];
  const page =
    '<html><body><a href="https://getcomics.org/dls/token-1234">MIRROR</a></body></html>';
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url === "https://getcomics.org/comics/signal-harbor-1/")
      return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
    if (url === "https://getcomics.org/dls/token-1234")
      return new Response(null, {
        status: 302,
        headers: { location: "https://files.example.test/alt/book.cbz" },
      });
    if (url === "https://files.example.test/alt/book.cbz")
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(book.length),
        },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
  });
  assert.deepEqual(requests, [
    "https://getcomics.org/comics/signal-harbor-1/",
    "https://getcomics.org/dls/token-1234",
    "https://files.example.test/alt/book.cbz",
  ]);
  assert.equal(published.length, 1);
  assert.equal(fixture.asset.state, "queued");

  const unsafeRelease: Hit = {
    ...release,
    mirrors: ["direct:https://files.example.test/redirect.cbz"],
  };
  const [unsafeDecision] = decide(comicTarget, [unsafeRelease]);
  const unsafeOffer = bookOffer(comicTarget, unsafeRelease, unsafeDecision);
  assert.ok(unsafeOffer);
  const unsafeFixture = fakeBookState(comicTitle, unsafeRelease as unknown as Record<string, unknown>);
  const unsafeFiles = new Map<string, Buffer>();
  const unsafeStorage = virtualStorage(unsafeFiles);
  const unsafeHttp = async () =>
    new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } });
  const unsafeAcquisition = newBookAcquisition(
    unsafeFixture.state,
    unsafeStorage.storage,
    undefined,
    unsafeHttp as unknown as typeof fetch,
  );
  await withVirtualFs(unsafeFiles, async () => {
    await assert.rejects(
      unsafeAcquisition.transfer(bookJob(unsafeOffer.plan, unsafeFixture), async () => true),
      /UNSAFE_REDIRECT/,
    );
  });
  assert.equal(unsafeStorage.published.length, 0);
});

function comicCollectionFixtureOptions(
  edition: string,
  first: number,
  last: number,
  coverage: number[],
) {
  return {
    unit: coverage[0] as number,
    units: coverage,
    volume: { edition, volume_number: 1, first_unit: first, last_unit: last },
    decision: {
      planFiles: [
        {
          kind: "volume",
          number: 1,
          coverage,
          quality: 85,
          editionId: edition,
          editionFirst: first,
          editionLast: last,
          editionQuality: 85,
        },
      ],
    },
  };
}

test("GetComics one-shot graphic novel CBR with benign extras normalizes as its volume edition", async () => {
  const title: Title = {
    id: "comic:batman-digital-justice",
    name: "Batman: Digital Justice",
    year: 1990,
    kind: "comic",
    aliases: ["Batman Digital Justice", "Digital Justice"],
    finished: true,
  };
  const target: Target = { data: title, season: 1, units: [1] };
  const pages = [await jpeg("#102030"), await jpeg("#405060")];
  const source = rar4({
    "Batman Digital Justice 000.jpg": pages[0],
    "Batman Digital Justice 001.jpg": pages[1],
    "Batman Digital Justice.sfv": Buffer.from("000.jpg 00000000"),
  });
  const release: Hit = {
    provider: "getcomics",
    ref: "/dc/batman-digital-justice-1990/",
    name: "Batman \u00e2\u20ac\u201c Digital Justice (1990)",
    issuer: "The Comic Guy",
    mirrors: ["direct:https://files.example.test/batman-digital-justice.cbr"],
    bytes: source.length,
  };
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  assert.equal(offer.plan.source, "getcomics");
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 1,
    edition: "batman-digital-justice-hardcover-v01",
  });
  const fixture = fakeBookState(
    title,
    release as unknown as Record<string, unknown>,
    comicCollectionFixtureOptions("batman-digital-justice-hardcover-v01", 1, 1, [1]),
  );
  const files = new Map<string, Buffer>();
  const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-digital-justice-")));
  try {
    const { storage, published, quarantine } = virtualStorage(files, root);
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://files.example.test/batman-digital-justice.cbr")
        return new Response(source as unknown as BodyInit, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(source.length),
          },
        });
      throw Error("UNEXPECTED_URL: " + url);
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
    assert.equal(quarantine.length, 0);
    assert.equal(published.length, 1);
    const normalized = files.get(join(root, "Downloads", "Complete", published[0]!.name))!;
    const inspected = await inspectBook(normalized);
    assert.equal(inspected.info.Series, "Batman: Digital Justice");
    assert.equal(inspected.info.Number, 1);
    assert.equal(inspected.info.Year, 1990);
    assert.equal(inspected.pages, 2);
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0]![6], "batman-digital-justice-hardcover-v01");
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("GetComics one-shot graphic novel CBZ without ComicInfo allows page-numbered scans", async () => {
  const title: Title = {
    id: "comic:iron-man-crash",
    name: "Iron Man: Crash",
    year: 1988,
    kind: "comic",
    aliases: ["Iron Man Crash", "Marvel Iron Man: Crash"],
    finished: true,
  };
  const target: Target = { data: title, season: 1, units: [1] };
  const pages = [await jpeg("#223344"), await jpeg("#556677")];
  const raw = cbz({
    "Iron_Man-Crash_000.jpg": pages[0],
    "Iron_Man-Crash_001.jpg": pages[1],
  });
  const release: Hit = {
    provider: "getcomics",
    ref: "/marvel/iron-man-crash-1988-2019-gn/",
    name: "Iron Man \u00e2\u20ac\u201c Crash (1988, 2019) (GN)",
    issuer: "The Comic Guy",
    mirrors: ["pixeldrain:IronMan1"],
    bytes: raw.length,
  };
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 1,
    edition: "iron-man-crash-collection-v01",
  });
  const fixture = fakeBookState(
    title,
    release as unknown as Record<string, unknown>,
    comicCollectionFixtureOptions("iron-man-crash-collection-v01", 1, 1, [1]),
  );
  const files = new Map<string, Buffer>();
  const { storage, published, quarantine } = virtualStorage(files);
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://pixeldrain.com/api/file/IronMan1/info")
      return Response.json({
        id: "IronMan1",
        name: "Iron Man Crash (1988) (GN).cbz",
        size: raw.length,
        hash_sha256: digest(raw),
      });
    if (url === "https://pixeldrain.com/api/file/IronMan1")
      return new Response(raw as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
  });
  assert.equal(quarantine.length, 0);
  assert.equal(published.length, 1);
  const normalized = files.get(join("virtual", "Downloads", "Complete", published[0]!.name))!;
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Iron Man: Crash");
  assert.equal(inspected.info.Number, 1);
  assert.equal(inspected.info.Year, 1988);
  assert.equal(inspected.pages, 2);
  assert.equal(fixture.sources[0]![6], "iron-man-crash-collection-v01");
});

test("GetComics one-shot CBZ with unusable ComicInfo number rebuilds metadata from the plan", async () => {
  const title: Title = {
    id: "comic:iron-man-crash",
    name: "Iron Man: Crash",
    year: 1988,
    kind: "comic",
    aliases: ["Iron Man Crash", "Marvel Iron Man: Crash"],
    finished: true,
  };
  const target: Target = { data: title, season: 1, units: [1] };
  const pages = [await jpeg("#223344"), await jpeg("#556677")];
  const raw = cbz({
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Iron Man: Crash</Series><Number>[nn]</Number><Year>1988</Year><PageCount>2</PageCount></ComicInfo>",
    ),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  const release: Hit = {
    provider: "getcomics",
    ref: "/marvel/iron-man-crash-1988-2019-gn/",
    name: "Iron Man \u00e2\u20ac\u201c Crash (1988, 2019) (GN)",
    issuer: "The Comic Guy",
    mirrors: ["pixeldrain:IronMan1"],
    bytes: raw.length,
  };
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  const fixture = fakeBookState(
    title,
    release as unknown as Record<string, unknown>,
    comicCollectionFixtureOptions("iron-man-crash-collection-v01", 1, 1, [1]),
  );
  const files = new Map<string, Buffer>();
  const { storage, published, quarantine } = virtualStorage(files);
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://pixeldrain.com/api/file/IronMan1/info")
      return Response.json({
        id: "IronMan1",
        name: "Iron Man Crash 001.cbz",
        size: raw.length,
        hash_sha256: digest(raw),
      });
    if (url === "https://pixeldrain.com/api/file/IronMan1")
      return new Response(raw as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
  });
  assert.equal(quarantine.length, 0);
  assert.equal(published.length, 1);
  const normalized = files.get(join("virtual", "Downloads", "Complete", published[0]!.name))!;
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Iron Man: Crash");
  assert.equal(inspected.info.Number, 1);
  assert.equal(inspected.info.Year, 1988);
  assert.equal(inspected.pages, 2);
});

test("mirrorless GetComics single-issue offer resolves its validated detail article at transfer time", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    bytes: book.length,
  };
  const [verdict] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, verdict);
  assert.ok(offer);
  assert.equal(offer.plan.source, "getcomics");
  assert.equal(offer.plan.ref, release.ref);
  assert.equal(offer.plan.mirrors, undefined);
  assert.equal(bookDecision(comicTarget, verdict).outcome, "review");
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, published, quarantine } = virtualStorage(files);
  const page =
    '<html><body><a href="https://getcomics.org/dls/token-1234">MIRROR</a></body></html>';
  const requests: string[] = [];
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url === "https://getcomics.org/comics/signal-harbor-1/")
      return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
    if (url === "https://getcomics.org/dls/token-1234")
      return new Response(null, {
        status: 302,
        headers: { location: "https://files.example.test/alt/book.cbz" },
      });
    if (url === "https://files.example.test/alt/book.cbz")
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(book.length),
        },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
  });
  assert.deepEqual(requests, [
    "https://getcomics.org/comics/signal-harbor-1/",
    "https://getcomics.org/dls/token-1234",
    "https://files.example.test/alt/book.cbz",
  ]);
  assert.equal(quarantine.length, 0);
  assert.equal(published.length, 1);
  assert.equal(fixture.sources.length, 1);
  assert.equal(fixture.asset.state, "queued");
});

test("mirrorless GetComics TPB resolves provider auth failures and pixeldrain redirects", async () => {
  const title: Title = {
    id: "comic:daredevil-born-again",
    name: "Daredevil: Born Again",
    year: 1986,
    kind: "comic",
    aliases: ["Daredevil Born Again", "Daredevil"],
    finished: true,
  };
  const units = Array.from({ length: 7 }, (_, index) => 227 + index);
  const target: Target = { data: title, season: 1, units };
  const pages = await Promise.all(
    Array.from({ length: 105 }, (_, index) => jpeg(["#445566", "#778899", "#aabbcc"][index % 3]!)),
  );
  const folder = "Daredevil Born Again TPB (1987) comicsall.net";
  const source = rar4({
    ...Object.fromEntries(pages.map((bytes, index) => [`${folder}/dd-${String(index).padStart(3, "0")}.jpg`, bytes])),
    [`${folder}/Daredevil Born Again.sfv`]: Buffer.from("dd-000.jpg 00000000"),
    [`${folder}/.DS_Store`]: Buffer.from("junk"),
    [`${folder}/Thumbs.db`]: Buffer.from("junk"),
    "__MACOSX/._dd-000.jpg": Buffer.from("junk"),
  });
  const release: Hit = {
    provider: "getcomics",
    ref: "/marvel/daredevil-born-again-tpb-1987/",
    name: "Daredevil \u00e2\u20ac\u201c Born Again (TPB) (1987)",
    issuer: "The Comic Guy",
    bytes: source.length,
  };
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  assert.equal(offer.plan.source, "getcomics");
  assert.equal(offer.plan.ref, release.ref);
  assert.equal(offer.plan.mirrors, undefined);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 227,
    last: 233,
    edition: "daredevil-born-again-tpb-v01",
  });
  const fixture = fakeBookState(
    title,
    release as unknown as Record<string, unknown>,
    comicCollectionFixtureOptions("daredevil-born-again-tpb-v01", 227, 233, units),
  );
  const files = new Map<string, Buffer>();
  const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-born-again-")));
  try {
    const { storage, published, quarantine } = virtualStorage(files, root);
    const page =
      '<html><body><a href="https://getcomics.org/dls/blocked-link">DOWNLOAD</a>' +
      '<a href="https://getcomics.org/dls/pixeldrain-link">MIRROR</a></body></html>';
    const requests: string[] = [];
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://getcomics.org/marvel/daredevil-born-again-tpb-1987/")
        return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
      if (url === "https://getcomics.org/dls/blocked-link")
        return new Response(null, { status: 403 });
      if (url === "https://getcomics.org/dls/pixeldrain-link")
        return new Response(null, {
          status: 302,
          headers: { location: "https://pixeldrain.com/u/BornAgain1" },
        });
      if (url === "https://pixeldrain.com/api/file/BornAgain1/info")
        return Response.json({
          id: "BornAgain1",
          name: "Daredevil Born Again TPB (1987).cbr",
          size: source.length,
          hash_sha256: digest(source),
        });
      if (url === "https://pixeldrain.com/api/file/BornAgain1")
        return new Response(source as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      throw Error("UNEXPECTED_URL: " + url);
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
    assert.deepEqual(requests, [
      "https://getcomics.org/marvel/daredevil-born-again-tpb-1987/",
      "https://getcomics.org/dls/blocked-link",
      "https://getcomics.org/dls/blocked-link",
      "https://getcomics.org/dls/pixeldrain-link",
      "https://pixeldrain.com/api/file/BornAgain1/info",
      "https://pixeldrain.com/api/file/BornAgain1",
    ]);
    assert.equal(quarantine.length, 0);
    assert.equal(published.length, 1);
    const normalized = files.get(join(root, "Downloads", "Complete", published[0]!.name))!;
    const inspected = await inspectBook(normalized);
    assert.equal(inspected.info.Series, "Daredevil: Born Again");
    assert.equal(inspected.info.Number, 1);
    assert.equal(inspected.info.Year, 1986);
    assert.equal(inspected.pages, 105);
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0]![5], 1);
    assert.equal(fixture.sources[0]![6], "daredevil-born-again-tpb-v01");
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("GetComics mirror fallback skips HTML, invalid length and non-archive mirrors", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: [
      "direct:https://files.example.test/html.cbz",
      "direct:https://files.example.test/nolength.cbz",
      "direct:https://files.example.test/wrong.cbz",
      "direct:https://files.example.test/good.cbz",
    ],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, published } = virtualStorage(files);
  const requests: string[] = [];
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url === "https://files.example.test/html.cbz")
      return new Response("<html><body>wait</body></html>", {
        status: 200,
        headers: { "content-type": "text/html", "content-length": "31" },
      });
    if (url === "https://files.example.test/nolength.cbz")
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": "abc" },
      });
    if (url === "https://files.example.test/wrong.cbz")
      return new Response("not an archive", {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": "14" },
      });
    if (url === "https://files.example.test/good.cbz")
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(book.length),
        },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
  });
  assert.deepEqual(requests, [
    "https://files.example.test/html.cbz",
    "https://files.example.test/nolength.cbz",
    "https://files.example.test/wrong.cbz",
    "https://files.example.test/good.cbz",
  ]);
  assert.equal(published.length, 1);
});

test("temporary GetComics server errors stay pending and permanent errors carry status class", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/book.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const url = "https://files.example.test/book.cbz";
  {
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage, published } = virtualStorage(files);
    let calls = 0;
    const http = async (input: string | URL | Request) => {
      assert.equal(String(input), url);
      calls++;
      if (calls === 1)
        return new Response("down", {
          status: 503,
          headers: { "content-type": "text/plain", "content-length": "4" },
        });
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(book.length),
        },
      });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "pending",
      );
      assert.equal(published.length, 0);
      assert.equal(fixture.asset.state, "needs_source");
      assert.equal(fixture.step.failures, 1);
      assert.equal(fixture.step.error, "PROVIDER_HTTP_5XX");
      assert.ok(fixture.step.changed.getTime() > Date.now());
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "pending",
      );
      assert.equal(calls, 1);
      fixture.step.changed = new Date(Date.now() - 1000);
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "bound",
      );
      assert.equal(fixture.step.state, "bound");
      assert.equal(fixture.step.error, null);
      assert.equal(fixture.step.failures, 0);
    });
    assert.equal(calls, 2);
    assert.equal(published.length, 1);
  }
  {
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    const http = async (input: string | URL | Request) => {
      assert.equal(String(input), url);
      return new Response("missing", {
        status: 404,
        headers: { "content-type": "text/plain", "content-length": "7" },
      });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /PROVIDER_HTTP_4XX/,
      );
    });
  }
});

test("temporary provider failures use durable growing backoff and stop after the retry limit", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/book.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage } = virtualStorage(files);
  let calls = 0;
  const http = async () => {
    calls++;
    return new Response("down", {
      status: 503,
      headers: { "content-type": "text/plain", "content-length": "4" },
    });
  };
  const acquisition = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  const expected = [300, 600, 1200, 2400, 4800, 9600, 14400];
  await withVirtualFs(files, async () => {
    for (let attempt = 1; attempt <= expected.length; attempt++) {
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "pending",
      );
      assert.equal(fixture.step.failures, attempt);
      assert.equal(fixture.step.error, "PROVIDER_HTTP_5XX");
      const delay = (fixture.step.changed.getTime() - Date.now()) / 1000;
      assert.ok(delay > expected[attempt - 1] - 5 && delay <= expected[attempt - 1] + 1, String(delay));
      fixture.step.changed = new Date(Date.now() - 1000);
    }
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "pending",
    );
    assert.equal(fixture.step.failures, 8);
    assert.equal(fixture.step.error, "PROVIDER_TEMPORARY");
    assert.ok((fixture.step.changed.getTime() - Date.now()) / 1000 > 14000);
    assert.equal(fixture.discovery.priority, 1000);
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "pending",
    );
    assert.equal(calls, 8);
  });
  assert.equal(calls, 8);
  assert.ok(!fixture.queries.some((sql) => sql.includes("pg_try_advisory_lock")));
});

test("retry gate prevents a request storm and survives restart without blocking another download", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/book.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage } = virtualStorage(files);
  let calls = 0;
  const http = async () => {
    calls++;
    return new Response("down", {
      status: 503,
      headers: { "content-type": "text/plain", "content-length": "4" },
    });
  };
  const first = newBookAcquisition(
    fixture.state,
    storage,
    undefined,
    http as unknown as typeof fetch,
  );
  await withVirtualFs(files, async () => {
    assert.equal(await first.transfer(bookJob(offer.plan, fixture), async () => true), "pending");
    assert.equal(calls, 1);
    const restarted = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    for (let i = 0; i < 360; i++)
      assert.equal(
        await restarted.transfer(bookJob(offer.plan, fixture), async () => true),
        "pending",
      );
    assert.equal(calls, 1);
    for (let i = 0; i < 8640 - 360; i++)
      assert.equal(
        await restarted.transfer(bookJob(offer.plan, fixture), async () => true),
        "pending",
      );
    assert.equal(calls, 1);
    assert.equal(fixture.step.failures, 1);
    const other = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const otherFiles = new Map<string, Buffer>();
    const { storage: otherStorage, published } = virtualStorage(otherFiles);
    const good = newBookAcquisition(
      other.state,
      otherStorage,
      undefined,
      (async () =>
        new Response(book as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(book.length) },
        })) as unknown as typeof fetch,
    );
    await withVirtualFs(otherFiles, async () => {
      assert.equal(
        await good.transfer(bookJob(offer.plan, other), async () => true),
        "bound",
      );
    });
    assert.equal(published.length, 1);
  });
});

test("Retry-After and 408/429 stay retryable while 401/403/404 are final for a mirror", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const setup = (
    mirrors: string[],
    respond: (url: string) => Response,
    options: { cooldownSeconds?: number; budgetExhausted?: boolean; clockDelay?: number } = {},
  ) => {
    const release: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors,
      bytes: book.length,
    };
    const [decision] = decide(comicTarget, [release]);
    const offer = bookOffer(comicTarget, release, decision);
    assert.ok(offer);
    const fixture = fakeBookState(
      comicTitle,
      release as unknown as Record<string, unknown>,
      options,
    );
    const files = new Map<string, Buffer>();
    const { storage, published } = virtualStorage(files);
    const requests: string[] = [];
    const http = async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      return respond(url);
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    return { offer, fixture, files, published, requests, acquisition };
  };
  const good = () =>
    new Response(book as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "application/zip", "content-length": String(book.length) },
    });
  const error = (status: number, retryAfter?: string) =>
    new Response("error", {
      status,
      headers: {
        "content-type": "text/plain",
        "content-length": "5",
        ...(retryAfter ? { "retry-after": retryAfter } : {}),
      },
    });
  for (const status of [404, 401, 403, 408, 429]) {
    const run = setup(
      ["direct:https://first.example.test/book.cbz", "direct:https://second.example.test/book.cbz"],
      (url) => (url.includes("first") ? error(status) : good()),
    );
    await withVirtualFs(run.files, async () => {
      assert.equal(
        await run.acquisition.transfer(bookJob(run.offer.plan, run.fixture), async () => true),
        "bound",
        String(status),
      );
    });
    assert.deepEqual(run.requests, [
      "https://first.example.test/book.cbz",
      "https://second.example.test/book.cbz",
    ]);
    assert.equal(run.published.length, 1);
  }
  for (const [status, code] of [
    [404, "PROVIDER_HTTP_4XX"],
    [401, "PROVIDER_AUTH"],
    [403, "PROVIDER_AUTH"],
  ] as const) {
    const run = setup(["direct:https://first.example.test/book.cbz"], () => error(status));
    await withVirtualFs(run.files, async () => {
      await assert.rejects(
        run.acquisition.transfer(bookJob(run.offer.plan, run.fixture), async () => true),
        new RegExp(code),
      );
    });
  }
  for (const [status, code, retryAfter, minimum] of [
    [408, "PROVIDER_TIMEOUT", "1800", 1790],
    [429, "RATE_LIMIT", "5400", 5390],
    [503, "PROVIDER_HTTP_5XX", "7200", 7190],
  ] as const) {
    const run = setup(["direct:https://first.example.test/book.cbz"], () =>
      error(status, retryAfter),
    );
    await withVirtualFs(run.files, async () => {
      assert.equal(
        await run.acquisition.transfer(bookJob(run.offer.plan, run.fixture), async () => true),
        "pending",
        String(status),
      );
    });
    assert.equal(run.fixture.step.error, code);
    const delay = (run.fixture.step.changed.getTime() - Date.now()) / 1000;
    assert.ok(delay >= minimum && delay <= Number(retryAfter) + 1, String(delay));
  }
});

test("shared provider cooldown, budget and spacing are respected before mirror requests", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const run = async (
    options: { cooldownSeconds?: number; budgetExhausted?: boolean; clockDelay?: number },
  ) => {
    const release: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors: ["direct:https://files.example.test/book.cbz"],
      bytes: book.length,
    };
    const [decision] = decide(comicTarget, [release]);
    const offer = bookOffer(comicTarget, release, decision);
    assert.ok(offer);
    const fixture = fakeBookState(
      comicTitle,
      release as unknown as Record<string, unknown>,
      options,
    );
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    let calls = 0;
    const http = async () => {
      calls++;
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(book.length) },
      });
    };
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    const started = Date.now();
    let result: string | undefined;
    await withVirtualFs(files, async () => {
      result = await acquisition.transfer(bookJob(offer.plan, fixture), async () => true);
    });
    return { result, calls, elapsed: Date.now() - started, fixture };
  };
  const cooldown = await run({ cooldownSeconds: 1800 });
  assert.equal(cooldown.result, "pending");
  assert.equal(cooldown.calls, 0);
  assert.equal(cooldown.fixture.step.error, "COOLDOWN");
  assert.ok((cooldown.fixture.step.changed.getTime() - Date.now()) / 1000 >= 1790);
  const budget = await run({ budgetExhausted: true });
  assert.equal(budget.result, "pending");
  assert.equal(budget.calls, 0);
  assert.equal(budget.fixture.step.error, "BUDGET");
  assert.ok(budget.fixture.step.changed.getTime() > Date.now());
  const spaced = await run({ clockDelay: 25 });
  assert.equal(spaced.result, "bound");
  assert.equal(spaced.calls, 1);
  assert.ok(spaced.elapsed >= 20);
});

test("GetComics mirror fallback skips unconfigured MEGA and succeeds via another mirror", async () => {
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = join(tmpdir(), "mm-no-mega-" + Date.now());
  try {
    const generated = catalog.find((entry) => entry.id === "demo")!;
    const book = await generateBook(generated, 1);
    const release: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors: ["mega:https://mega.nz/file/AbCdEf#key"],
      bytes: book.length,
    };
    const [decision] = decide(comicTarget, [release]);
    const offer = bookOffer(comicTarget, release, decision);
    assert.ok(offer);
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const root = await fspModule.mkdtemp(join(tmpdir(), "mm-mega-fallback-"));
    try {
      const { storage, published } = virtualStorage(new Map(), root);
      const page =
        '<html><body><a href="https://mega.nz/file/AbCdEf#key">MEGA</a>' +
        '<a href="https://getcomics.org/dls/token-1234">MIRROR</a></body></html>';
      const requests: string[] = [];
      const http = async (input: string | URL | Request) => {
        const url = String(input);
        requests.push(url);
        if (url === "https://getcomics.org/comics/signal-harbor-1/")
          return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
        if (url === "https://getcomics.org/dls/token-1234")
          return new Response(null, {
            status: 302,
            headers: { location: "https://files.example.test/alt/book.cbz" },
          });
        if (url === "https://files.example.test/alt/book.cbz")
          return new Response(book as unknown as BodyInit, {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": String(book.length) },
          });
        throw Error("UNEXPECTED_URL: " + url);
      };
      const acquisition = newBookAcquisition(
        fixture.state,
        storage,
        undefined,
        http as unknown as typeof fetch,
      );
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "bound",
      );
      assert.deepEqual(requests, [
        "https://getcomics.org/comics/signal-harbor-1/",
        "https://getcomics.org/dls/token-1234",
        "https://files.example.test/alt/book.cbz",
      ]);
      assert.equal(published.length, 1);
      assert.equal(fixture.asset.state, "queued");
    } finally {
      await fspModule.rm(root, { recursive: true, force: true });
    }
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
});

test("GetComics MEGA-only mirror still reports MEGA_CONFIG when unconfigured", async () => {
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = join(tmpdir(), "mm-no-mega-" + Date.now());
  try {
    const generated = catalog.find((entry) => entry.id === "demo")!;
    const book = await generateBook(generated, 1);
    const release: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-1/",
      name: "Signal Harbor #1 (2026) (Digital)",
      issuer: "getcomics-uploader",
      mirrors: ["mega:https://mega.nz/file/AbCdEf#key"],
      bytes: book.length,
    };
    const [decision] = decide(comicTarget, [release]);
    const offer = bookOffer(comicTarget, release, decision);
    assert.ok(offer);
    const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const root = await fspModule.mkdtemp(join(tmpdir(), "mm-mega-only-"));
    try {
      const { storage, published } = virtualStorage(new Map(), root);
      const requests: string[] = [];
      const http = async (input: string | URL | Request) => {
        const url = String(input);
        requests.push(url);
        if (url === "https://getcomics.org/comics/signal-harbor-1/")
          return new Response(
            '<html><body><a href="https://mega.nz/file/AbCdEf#key">MEGA</a></body></html>',
            { status: 200, headers: { "content-type": "text/html" } },
          );
        throw Error("UNEXPECTED_URL: " + url);
      };
      const acquisition = newBookAcquisition(
        fixture.state,
        storage,
        undefined,
        http as unknown as typeof fetch,
      );
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /MEGA_CONFIG/,
      );
      assert.deepEqual(requests, ["https://getcomics.org/comics/signal-harbor-1/"]);
      assert.equal(published.length, 0);
    } finally {
      await fspModule.rm(root, { recursive: true, force: true });
    }
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
});

test("GetComics direct mirror resumes a matching partial and finalizes without appending", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/signal-harbor-1.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const url = "https://files.example.test/signal-harbor-1.cbz";
  const root = await fspModule.mkdtemp(join(tmpdir(), "mm-resume-"));
  try {
    const first = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const firstStorage = virtualStorage(new Map(), root);
    let sent = false;
    const brokenHttp = async (input: string | URL | Request) => {
      assert.equal(String(input), url);
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(Uint8Array.from(book.subarray(0, 20)));
            } else controller.error(Error("DROP"));
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-length": String(book.length),
            etag: '"v1"',
          },
        },
      );
    };
    const firstAcquisition = newBookAcquisition(
      first.state,
      firstStorage.storage,
      undefined,
      brokenHttp as unknown as typeof fetch,
    );
    await assert.rejects(
      firstAcquisition.transfer(bookJob(offer.plan, first), async () => true),
      /DROP/,
    );
    const dir = join(root, "Downloads", "Incomplete");
    const parts = await fspModule.readdir(dir);
    assert.equal(parts.length, 1);
    assert.equal((await fspModule.lstat(join(dir, parts[0]!))).size, 20);

    const second = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const secondStorage = virtualStorage(new Map(), root);
    const requests: { url: string; range: string | null; ifRange: string | null }[] = [];
    const http = async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      const headers = new Headers(init?.headers);
      requests.push({
        url: target,
        range: headers.get("range"),
        ifRange: headers.get("if-range"),
      });
      assert.equal(target, url);
      assert.equal(headers.get("range"), "bytes=20-");
      return new Response(book.subarray(20) as unknown as BodyInit, {
        status: 206,
        headers: {
          "content-type": "application/zip",
          "content-range": `bytes 20-${book.length - 1}/${book.length}`,
          "content-length": String(book.length - 20),
          etag: '"v1"',
        },
      });
    };
    const secondAcquisition = newBookAcquisition(
      second.state,
      secondStorage.storage,
      undefined,
      http as unknown as typeof fetch,
    );
    assert.equal(
      await secondAcquisition.transfer(bookJob(offer.plan, second), async () => true),
      "bound",
    );
    assert.deepEqual(requests, [{ url, range: "bytes=20-", ifRange: '"v1"' }]);
    assert.equal(secondStorage.published.length, 1);
    assert.equal(secondStorage.quarantine.length, 0);
    assert.deepEqual(await fspModule.readdir(dir), []);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("GetComics direct mirror does not append a changed partial and reuses complete legacy partials", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/signal-harbor-1.cbz"],
    bytes: book.length,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const url = "https://files.example.test/signal-harbor-1.cbz";
  const root = await fspModule.mkdtemp(join(tmpdir(), "mm-resume-changed-"));
  try {
    const first = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const firstStorage = virtualStorage(new Map(), root);
    let sent = false;
    const brokenHttp = async (input: string | URL | Request) => {
      assert.equal(String(input), url);
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(Uint8Array.from(book.subarray(0, 20)));
            } else controller.error(Error("DROP"));
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-length": String(book.length),
            etag: '"v1"',
          },
        },
      );
    };
    const firstAcquisition = newBookAcquisition(
      first.state,
      firstStorage.storage,
      undefined,
      brokenHttp as unknown as typeof fetch,
    );
    await assert.rejects(
      firstAcquisition.transfer(bookJob(offer.plan, first), async () => true),
      /DROP/,
    );
    const dir = join(root, "Downloads", "Incomplete");
    assert.equal((await fspModule.readdir(dir)).length, 1);

    const second = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const secondStorage = virtualStorage(new Map(), root);
    const requests: { range: string | null; ifRange: string | null }[] = [];
    const http = async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(input), url);
      const headers = new Headers(init?.headers);
      requests.push({ range: headers.get("range"), ifRange: headers.get("if-range") });
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(book.length),
          etag: '"v2"',
        },
      });
    };
    const secondAcquisition = newBookAcquisition(
      second.state,
      secondStorage.storage,
      undefined,
      http as unknown as typeof fetch,
    );
    assert.equal(
      await secondAcquisition.transfer(bookJob(offer.plan, second), async () => true),
      "bound",
    );
    assert.deepEqual(requests, [{ range: "bytes=20-", ifRange: '"v1"' }]);
    assert.equal(secondStorage.published.length, 1);
    assert.deepEqual(await fspModule.readdir(dir), []);

    const third = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const thirdStorage = virtualStorage(new Map(), root);
    await fspModule.mkdir(dir, { recursive: true });
    const legacyName = "0d48c0bd-3250-45ee-9899-8d9f24118ee8.part";
    await fspModule.writeFile(join(dir, legacyName), book);
    let thirdCalls = 0;
    const thirdHttp = async (input: string | URL | Request) => {
      assert.equal(String(input), url);
      thirdCalls++;
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(book.length),
          etag: '"v3"',
        },
      });
    };
    const thirdAcquisition = newBookAcquisition(
      third.state,
      thirdStorage.storage,
      undefined,
      thirdHttp as unknown as typeof fetch,
    );
    assert.equal(
      await thirdAcquisition.transfer(bookJob(offer.plan, third), async () => true),
      "bound",
    );
    assert.equal(thirdCalls, 1);
    assert.equal(thirdStorage.published.length, 1);
    assert.deepEqual(await fspModule.readdir(dir), [legacyName]);

    const fourth = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
    const fourthStorage = virtualStorage(new Map(), root);
    let fourthCalls = 0;
    const fourthHttp = async (input: string | URL | Request) => {
      assert.equal(String(input), url);
      fourthCalls++;
      return new Response(book as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(book.length),
          etag: '"v4"',
        },
      });
    };
    const fourthAcquisition = newBookAcquisition(
      fourth.state,
      fourthStorage.storage,
      undefined,
      fourthHttp as unknown as typeof fetch,
    );
    assert.equal(
      await fourthAcquisition.transfer(
        bookJob({ ...offer.plan, sha256: digest(book) }, fourth),
        async () => true,
      ),
      "bound",
    );
    assert.equal(fourthCalls, 1);
    assert.equal(fourthStorage.published.length, 1);
    assert.deepEqual(await fspModule.readdir(dir), []);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("pending qBittorrent start leaves a book step unmarked while checking", async () => {
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/90",
    name: "Paper Comet c001 (2026) (Digital) (Group)",
    infoHash: "7".repeat(40),
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: ["Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)"],
    bytes: 1024,
  };
  const offer = bookOffer(mangaTarget, release, decide(mangaTarget, [release])[0]);
  assert.ok(offer);
  const fixture = fakeBookState(mangaTitle, release as unknown as Record<string, unknown>);
  const files: TorrentFile[] = [
    {
      name: "Paper Comet c001 (2026) (Digital) (Group).cbz",
      index: 0,
      size: 100,
      priority: 0,
      progress: 0,
    },
  ];
  const calls: string[] = [];
  const qb = {
    managed: async () => ({ t: { state: "stoppedDL", hash: release.infoHash }, files }),
    start: async () => {
      calls.push("start");
      return "pending";
    },
    stop: async () => {
      calls.push("stop");
    },
  } as unknown as QBittorrent;
  const { storage } = virtualStorage(new Map());
  const acquisition = new BookAcquisition(fixture.state, storage, qb);
  assert.equal(await acquisition.transfer(bookJob(offer.plan, fixture), async () => true), "pending");
  assert.deepEqual(calls, ["start"]);
  assert.equal(fixture.step.state, "planned");
});

test("book hash busy checks include active staging states", async () => {
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/91",
    name: "Paper Comet v01,001-002 (2026) (Digital) (Group)",
    infoHash: "8".repeat(40),
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: [
      "Paper Comet c001 (2026) (Digital) (Group).cbz (3.1 MiB)",
      "Paper Comet c002 (2026) (Digital) (Group).cbz (3.2 MiB)",
    ],
    bytes: 1024,
  };
  const target2: Target = { data: mangaTitle, season: 1, units: [2] };
  const secondPlan = bookOffer(target2, release, decide(target2, [release])[0])?.plan;
  assert.ok(secondPlan);
  const shared = sharedBookState(mangaTitle, release as unknown as Record<string, unknown>, [1, 2]);
  const asset1 = shared.assets.get(1)!;
  const asset2 = shared.assets.get(2)!;
  shared.steps.get(asset1.id)!.state = "preparing";
  const step2 = shared.steps.get(asset2.id)!;
  const files: TorrentFile[] = [
    { name: secondPlan.file!, index: 0, size: 100, priority: 0, progress: 0 },
    { name: "Paper Comet c001 (2026) (Digital) (Group).cbz", index: 1, size: 100, priority: 0, progress: 0 },
  ];
  const calls: string[] = [];
  const qb = {
    managed: async () => ({ t: { state: "stoppedDL", hash: release.infoHash }, files }),
    start: async () => {
      calls.push("start");
      return "started";
    },
    stop: async () => {
      calls.push("stop");
    },
  } as unknown as QBittorrent;
  const { storage } = virtualStorage(new Map());
  const acquisition = new BookAcquisition(shared.state, storage, qb);
  const job: Job = {
    request: step2.request,
    actor: "local",
    asset: asset2.id,
    revision: 1,
    key: step2.key,
    rule: secondPlan,
    started: step2.progress_at,
    progress: step2.progress,
    state: step2.state,
  };
  assert.equal(await acquisition.transfer(job, async () => true), "pending");
  assert.deepEqual(calls, []);
  assert.equal(step2.state, "planned");
});

test("comic run pack content check imports only wanted issues and rejects a missing issue", async () => {
  const title: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const pageA = await jpeg("#102030");
  const pageB = await jpeg("#405060");
  const inner = (number: number) =>
    cbz({
      "001.jpg": pageA,
      "002.jpg": pageB,
      "003.jpg": pageA,
      "004.jpg": pageB,
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>Y: The Last Man</Series><Number>${number}</Number><Year>2002</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
      ),
    });
  const release: Hit = {
    provider: "getcomics",
    ref: "/dc/y-the-last-man-1-3/",
    name: "Y: The Last Man #1-3 (2002) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/y-1-3.cbz"],
    bytes: 2048,
  };
  const target: Target = { data: title, season: 1, units: [1, 2, 3] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  assert.deepEqual(offer.plan.volume, { number: 1, first: 1, last: 3, edition: "listing-collection-1-3" });
  {
    const archive = cbz({
      "Y #1-3/Y #1.cbz": inner(1),
      "Y #1-3/Y #2.cbz": inner(2),
      "Y #1-3/Y #3.cbz": inner(3),
      "Y #1-3/TPB Vol 1.cbz": inner(1),
      "Y #1-3/Extras/Extra.cbz": inner(99),
    });
    const fixture = fakeBookState(
      title,
      release as unknown as Record<string, unknown>,
      { unit: 1, units: [1, 2, 3] },
    );
    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const http = async () =>
      new Response(archive, { status: 200, headers: { "content-type": "application/zip", "content-length": String(archive.length) } });
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
    await withVirtualFs(files, async () => {
      assert.equal(await acquisition.transfer(bookJob(offer.plan, fixture), async () => true), "bound");
    });
    assert.equal(quarantine.length, 0);
    assert.equal(published.length, 1);
    const normalized = files.get(join("virtual", "Downloads", "Complete", published[0]!.name))!;
    const inspected = await inspectBook(normalized);
    assert.equal(inspected.pages, 12);
    assert.equal(fixture.sources.length, 1);
  }
  {
    const archive = cbz({
      "Y #1-3/Y #1.cbz": inner(1),
      "Y #1-3/Y #3.cbz": inner(3),
    });
    const fixture = fakeBookState(
      title,
      release as unknown as Record<string, unknown>,
      { unit: 1, units: [1, 2, 3] },
    );
    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const http = async () =>
      new Response(archive, { status: 200, headers: { "content-type": "application/zip", "content-length": String(archive.length) } });
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /CONTENT_INCOMPLETE/,
      );
    });
    assert.equal(quarantine.length, 0);
    assert.equal(published.length, 0);
    assert.equal(fixture.sources.length, 0);
    assert.equal(fixture.asset.state, "needs_source");
    const logged = fixture.logs.find((entry) => entry.code === "CONTENT_INCOMPLETE");
    assert.ok(logged);
    assert.match(logged.detail, new RegExp(digest(archive)));
    assert.ok(logged.detail.includes("size=" + archive.length));
    assert.ok(logged.detail.includes(release.name.slice(0, 40)));
    assert.match(logged.detail, /missing issues 2/);
    assert.equal(
      [...files.keys()].some((key) => key.includes("Incomplete")),
      false,
    );
  }
});

test("mixed CBR and CBZ issue pack imports through the bounded RAR reader and ignores side files", async () => {
  const title: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const pageA = await jpeg("#102030");
  const pageB = await jpeg("#405060");
  const innerCbz = (number: number) =>
    cbz({
      "001.jpg": pageA,
      "002.jpg": pageB,
      "003.jpg": pageA,
      "004.jpg": pageB,
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>Y: The Last Man</Series><Number>${number}</Number><Year>2002</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
      ),
    });
  const innerCbr = rar4({
    "001.jpg": pageA,
    "002.jpg": pageB,
    "003.jpg": pageA,
    "004.jpg": pageB,
    "whobutdrew.gif": Buffer.from("GIF89a"),
    "notes.db": Buffer.from("db"),
    ".DS_Store": Buffer.from("mac"),
    "Extras/Deep Folder/read me.txt": strToU8("notes"),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Y: The Last Man</Series><Number>1</Number><Year>2002</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
    ),
  });
  const release: Hit = {
    provider: "getcomics",
    ref: "/dc/y-the-last-man-1-3/",
    name: "Y: The Last Man #1-3 (2002) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/y-1-3-cbr.cbz"],
    bytes: 2048,
  };
  const target: Target = { data: title, season: 1, units: [1, 2, 3] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  const archive = cbz({
    "Y #1.cbr": innerCbr,
    "Y #2.cbz": innerCbz(2),
    "Y #3.cbz": innerCbz(3),
    "readme.txt": strToU8("read me"),
    "info.nfo": strToU8("nfo"),
    "link.url": strToU8("[InternetShortcut]"),
    "Thumbs.db": strToU8("thumbs"),
    "release.xml": strToU8("<release/>"),
  });
  const fixture = fakeBookState(
    title,
    release as unknown as Record<string, unknown>,
    { unit: 1, units: [1, 2, 3] },
  );
  const files = new Map<string, Buffer>();
  const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-cbr-pack-")));
  try {
    const { storage, published, quarantine } = virtualStorage(files, root);
    const http = async () =>
      new Response(archive, { status: 200, headers: { "content-type": "application/zip", "content-length": String(archive.length) } });
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
    assert.equal(await acquisition.transfer(bookJob(offer.plan, fixture), async () => true), "bound");
    assert.equal(quarantine.length, 0);
    assert.equal(published.length, 1);
    const normalized = files.get(join(root, "Downloads", "Complete", published[0]!.name))!;
    const inspected = await inspectBook(normalized);
    assert.equal(inspected.pages, 12);
    assert.equal(fixture.sources.length, 1);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("comic pack with an executable is refused as unsafe and quarantined", async () => {
  const title: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const pageA = await jpeg("#102030");
  const pageB = await jpeg("#405060");
  const inner = cbz({
    "001.jpg": pageA,
    "002.jpg": pageB,
    "003.jpg": pageA,
    "004.jpg": pageB,
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Y: The Last Man</Series><Number>1</Number><Year>2002</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
    ),
  });
  const archive = cbz({ "Y #1.cbz": inner, "tool.exe": Buffer.from("MZ") });
  const release: Hit = {
    provider: "getcomics",
    ref: "/dc/y-the-last-man-1/",
    name: "Y: The Last Man #1 (2002) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/y-1-exe.cbz"],
    bytes: 2048,
  };
  const target: Target = { data: title, season: 1, units: [1] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(title, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, published, quarantine } = virtualStorage(files);
  const http = async () =>
    new Response(archive, { status: 200, headers: { "content-type": "application/zip", "content-length": String(archive.length) } });
  const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
  await withVirtualFs(files, async () => {
    await assert.rejects(
      acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      /UNSAFE_ARCHIVE|CONTENT_MISMATCH/,
    );
  });
  assert.equal(published.length, 0);
  assert.equal(fixture.sources.length, 0);
  assert.equal(quarantine.length, 1);
  const logged = fixture.logs.find((entry) => entry.code === "UNSAFE_ARCHIVE");
  assert.ok(logged);
  assert.match(logged.detail, /rule=zip-program/);
  assert.match(logged.detail, /entry=tool\.exe/);
});

test("comic pack with an unsupported image page is refused with rule and entry in the log", async () => {
  const title: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const pageA = await jpeg("#102030");
  const pageB = await jpeg("#405060");
  const innerCbr = rar4({
    "001.jpg": pageA,
    "002.jpg": pageB,
    "003.jpg": pageA,
    "004.jpg": pageB,
    "005.gif": Buffer.from("GIF89a"),
    "006.bmp": Buffer.from("BM"),
  });
  const archive = cbz({ "Y #1.cbr": innerCbr });
  const release: Hit = {
    provider: "getcomics",
    ref: "/dc/y-the-last-man-1-gif/",
    name: "Y: The Last Man #1 (2002) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/y-1-gif.cbz"],
    bytes: 2048,
  };
  const target: Target = { data: title, season: 1, units: [1] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(title, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-cbr-gif-")));
  try {
    const { storage, published, quarantine } = virtualStorage(files, root);
    const http = async () =>
      new Response(archive, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(archive.length) },
      });
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await assert.rejects(
      acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      /CONTENT_MISMATCH/,
    );
    assert.equal(published.length, 0);
    assert.equal(quarantine.length, 0);
    const logged = fixture.logs.find((entry) => entry.code === "CONTENT_MISMATCH");
    assert.ok(logged);
    assert.match(logged.detail, /rule=unsupported-image-page/);
    assert.match(logged.detail, /entry=.*005\.gif/);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("nested CBR wrong series with matching year loses to exact series", async () => {
  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const pageA = await jpeg("#102030");
  const pageB = await jpeg("#405060");
  const makeCbr = (count: number) =>
    rar4(
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `${String(index + 1).padStart(3, "0")}.jpg`,
          index % 2 ? pageB : pageA,
        ]),
      ),
    );
  const archive = cbz({
    "Marvel Zombies Destroy! #005 (2005).cbr": makeCbr(30),
    "Marvel Zombies 005.cbr": makeCbr(4),
  });
  const dir = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-cbr-series-")));
  try {
    const report = await inspectComicContent(archive, zombie, {
      units: [5],
      processingDir: dir,
    });
    assert.equal(report.ok, true, report.reason);
    assert.equal(report.candidates[0]!.path, "Marvel Zombies 005.cbr");
  } finally {
    await fspModule.rm(dir, { recursive: true, force: true });
  }
});

test("refusal logs strip control characters and bound rule and entry names", async () => {
  const title: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const pageA = await jpeg("#102030");
  const pageB = await jpeg("#405060");
  const longName = "bad\u0007" + "x".repeat(300) + ".jpg";
  const innerCbr = rar4({
    "001.jpg": pageA,
    "002.jpg": pageB,
    "003.jpg": pageA,
    "004.jpg": pageB,
    [longName]: Buffer.from("x"),
  });
  const archive = cbz({ "Y #1.cbr": innerCbr });
  const release: Hit = {
    provider: "getcomics",
    ref: "/dc/y-the-last-man-1-control/",
    name: "Y: The Last Man #1 (2002) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/y-1-control.cbz"],
    bytes: 2048,
  };
  const target: Target = { data: title, season: 1, units: [1] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(title, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-cbr-control-")));
  try {
    const { storage, quarantine } = virtualStorage(files, root);
    const http = async () =>
      new Response(archive, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(archive.length) },
      });
    const acquisition = newBookAcquisition(
      fixture.state,
      storage,
      undefined,
      http as unknown as typeof fetch,
    );
    await assert.rejects(
      acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      /UNSAFE_ARCHIVE/,
    );
    assert.equal(quarantine.length, 1);
    const logged = fixture.logs.find((entry) => entry.code === "UNSAFE_ARCHIVE");
    assert.ok(logged);
    assert.equal(/[\p{Cc}\p{Cf}]/u.test(logged.detail), false);
    assert.match(logged.detail, /rule=rar-name/);
    const entry = logged.detail.match(/entry=(.*)$/)?.[1];
    assert.ok(entry);
    assert.ok(entry.length <= 240);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
});

test("comic content matrix: 30 realistic layouts through check, normalize and bind", async () => {
  const yTitle: Title = {
    id: "comic:y-matrix",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const monsters: Title = { id: "comic:monsters-matrix", name: "Monsters", year: 2020, kind: "comic", aliases: [], finished: true };
  const hawkeye: Title = { id: "comic:hawkeye-matrix", name: "Hawkeye", year: 2012, kind: "comic", aliases: [], finished: true };
  const jpg = await jpeg("#123456");
  const infoXml = (series: string, number: number, year: number, pages: number, extra = "") =>
    strToU8(`<ComicInfo><Series>${series}</Series><Number>${number}</Number><Year>${year}</Year>${extra}<PageCount>${pages}</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`);
  const inner = (number: number, pages = 4, series = "Y: The Last Man", year = 2002, extra = "") =>
    cbz({
      ...Object.fromEntries(Array.from({ length: pages }, (_, i) => [`${String(i + 1).padStart(3, "0")}.jpg`, jpg])),
      "ComicInfo.xml": infoXml(series, number, year, pages, extra),
    });
  const flat = (pages: number, xml?: Uint8Array, names?: string[]) =>
    cbz({
      ...Object.fromEntries(Array.from({ length: pages }, (_, i) => [names?.[i] ?? `${String(i + 1).padStart(3, "0")}.jpg`, jpg])),
      ...(xml ? { "ComicInfo.xml": xml } : {}),
    });
  const singleRelease = (title: Title, n: number) => ({
    provider: "getcomics" as const,
    ref: `/dc/matrix-${title.year}-${n}/`,
    name: `${title.name} #${n} (${title.year}) (Digital)`,
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/matrix.cbz"],
    bytes: 2048,
  });
  const runRelease = {
    provider: "getcomics" as const,
    ref: "/dc/matrix-y-run/",
    name: "Y: The Last Man #1-3 (2002) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/matrix-run.cbz"],
    bytes: 2048,
  };
  const cases: Array<{ name: string; title: Title; units: number[]; release: Hit; archive: Buffer; ok: boolean }> = [
    { name: "flat single with ComicInfo", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: flat(4, infoXml("Y: The Last Man", 1, 2002, 4)), ok: true },
    { name: "flat single no ComicInfo odd page names", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: flat(4, undefined, ["Y The Last Man 001 - 01.jpg", "Y The Last Man 001 - 02.jpg", "Y The Last Man 001 - 03.jpg", "Y The Last Man 001 - 04.jpg"]), ok: true },
    { name: "flat omnibus edition year", title: yTitle, units: [1, 2, 3], release: runRelease, archive: flat(45, infoXml("Y: The Last Man", 1, 2019, 45)), ok: true },
    { name: "flat omnibus series with bracketed year", title: yTitle, units: [1, 2, 3], release: runRelease, archive: flat(45, infoXml("Y: The Last Man (2002)", 1, 2002, 45)), ok: true },
    { name: "flat omnibus no ComicInfo issue-named pages", title: yTitle, units: [1, 2, 3], release: runRelease, archive: flat(45, undefined, Array.from({ length: 45 }, (_, i) => `Y The Last Man ${String(1 + Math.floor(i / 15)).padStart(3, "0")} - ${String((i % 15) + 1).padStart(2, "0")}.jpg`)), ok: true },
    { name: "nested cbz run with TPB and docs", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1.cbz": inner(1), "Y #2.cbz": inner(2), "Y #3.cbz": inner(3), "Y TPB Vol 1.cbz": inner(1, 20), "Extras/notes.pdf": strToU8("%PDF") }), ok: true },
    { name: "nested zip run", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1.zip": inner(1), "Y #2.zip": inner(2), "Y #3.zip": inner(3) }), ok: true },
    { name: "per-issue folders", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1/001.jpg": jpg, "Y #1/002.jpg": jpg, "Y #1/003.jpg": jpg, "Y #1/004.jpg": jpg, "Y #2/001.jpg": jpg, "Y #2/002.jpg": jpg, "Y #2/003.jpg": jpg, "Y #2/004.jpg": jpg, "Y #3/001.jpg": jpg, "Y #3/002.jpg": jpg, "Y #3/003.jpg": jpg, "Y #3/004.jpg": jpg }), ok: true },
    { name: "Scans folder single", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: cbz({ "Scans/001.jpg": jpg, "Scans/002.jpg": jpg, "Scans/003.jpg": jpg, "Scans/004.jpg": jpg }), ok: true },
    { name: "Scans filename single", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: cbz({ "Y The Last Man 001 (2002) (Scans).cbz": inner(1) }), ok: true },
    { name: "main folder with Pinup and Sketchbook", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: cbz({ "Y #1/001.jpg": jpg, "Y #1/002.jpg": jpg, "Y #1/003.jpg": jpg, "Y #1/004.jpg": jpg, "Pinup/001.jpg": jpg, "Sketchbook/001.jpg": jpg }), ok: true },
    { name: "range folder good", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz(Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`Y - The Last Man #1-3 (2002-2003)/${String(i + 1).padStart(4, "0")}.jpg`, jpg]))), ok: true },
    { name: "odd unknown names exact count", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "a.cbz": flat(4), "b.cbz": flat(4), "c.cbz": flat(4) }), ok: true },
    { name: "one short special in run", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1.cbz": inner(1, 4), "Y #2.cbz": inner(2, 4), "Y #3.cbz": inner(3, 2) }), ok: true },
    { name: "real issue one beats collected copy", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1.cbz": inner(1, 4), "Y #2.cbz": inner(2, 4), "Y #3.cbz": inner(3, 4), "Y The Last Man (2019).cbz": inner(1, 300) }), ok: true },
    { name: "ComicInfo Volume equals run year", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: flat(4, infoXml("Y: The Last Man", 1, 2002, 4, "<Volume>2002</Volume>")), ok: true },
    { name: "series edition words removed", title: yTitle, units: [1, 2, 3], release: runRelease, archive: flat(45, infoXml("Y: The Last Man Omnibus (2019)", 1, 2019, 45)), ok: true },
    { name: "later issue own year", title: hawkeye, units: [2], release: singleRelease(hawkeye, 2), archive: flat(4, infoXml("Hawkeye", 2, 2016, 4)), ok: false },
    { name: "Monsters vs Monsters Unleashed", title: monsters, units: [1], release: singleRelease(monsters, 1), archive: flat(4, infoXml("Monsters Unleashed", 1, 2020, 4)), ok: false },
    { name: "Hawkeye 2016 for 2012 issue one", title: hawkeye, units: [1], release: singleRelease(hawkeye, 1), archive: flat(4, infoXml("Hawkeye", 1, 2016, 4)), ok: false },
    { name: "Hawkeye Volume 2016 another run", title: hawkeye, units: [2], release: singleRelease(hawkeye, 2), archive: flat(4, infoXml("Hawkeye", 2, 2013, 4, "<Volume>2016</Volume>")), ok: false },
    { name: "missing issue in run", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1.cbz": inner(1), "Y #3.cbz": inner(3) }), ok: false },
    { name: "tiny single page", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: flat(1, infoXml("Y: The Last Man", 1, 2002, 1)), ok: false },
    { name: "preview pack 2 pages each", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1.cbz": inner(1, 2), "Y #2.cbz": inner(2, 2), "Y #3.cbz": inner(3, 2) }), ok: false },
    { name: "range folder too short", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz(Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`Y - The Last Man #1-2 (2002)/${String(i + 1).padStart(4, "0")}.jpg`, jpg]))), ok: false },
    { name: "wrong work nested", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "Y #1.cbz": inner(1, 4, "Batman"), "Y #2.cbz": inner(2), "Y #3.cbz": inner(3) }), ok: false },
    { name: "unknown names extra member", title: yTitle, units: [1, 2, 3], release: runRelease, archive: cbz({ "a.cbz": flat(4), "b.cbz": flat(4), "c.cbz": flat(4), "d.cbz": flat(4) }), ok: false },
    { name: "tiny omnibus", title: yTitle, units: [1, 2, 3], release: runRelease, archive: flat(10, infoXml("Y: The Last Man", 1, 2002, 10)), ok: false },
    { name: "executable side file", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: cbz({ "Y #1.cbz": inner(1), "Extras/run.exe": strToU8("MZ") }), ok: false },
    { name: "hostile path", title: yTitle, units: [1], release: singleRelease(yTitle, 1), archive: cbz({ "../evil.jpg": jpg, "Y #1.cbz": inner(1) }), ok: false },
  ];
  assert.equal(cases.length, 30);
  for (const item of cases) {
    const target: Target = { data: item.title, season: 1, units: item.units };
    const [decision] = decide(target, [item.release]);
    const offer = bookOffer(target, item.release, decision);
    assert.ok(offer, item.name + ": offer");
    const fixture = fakeBookState(
      item.title,
      item.release as unknown as Record<string, unknown>,
      { unit: item.units[0]!, units: item.units },
    );
    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const http = async () =>
      new Response(item.archive as unknown as BodyInit, { status: 200, headers: { "content-type": "application/zip", "content-length": String(item.archive.length) } });
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
    await withVirtualFs(files, async () => {
      if (item.ok) {
        assert.equal(
          await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
          "bound",
          item.name,
        );
        assert.equal(published.length, 1, item.name);
        assert.equal(fixture.sources.length, 1, item.name);
        assert.equal(quarantine.length, 0, item.name);
      } else {
        await assert.rejects(
          acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
          item.name,
        );
        assert.equal(published.length, 0, item.name);
        assert.equal(fixture.sources.length, 0, item.name);
      }
    });
  }
});

test("whole-run omnibus split into chapter folders imports in natural order with exact page count", async () => {
  const title: Title = {
    id: "comic:y-whole-run",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const ch1 = await jpeg("#111111");
  const ch2 = await jpeg("#222222");
  const ch10 = await jpeg("#333333");
  const files: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 15; page++) {
    files[`Chapter 1/${String(page).padStart(3, "0")}.jpg`] = ch1;
    files[`Chapter 2/${String(page).padStart(3, "0")}.jpg`] = ch2;
    files[`Chapter 10/${String(page).padStart(3, "0")}.jpg`] = ch10;
  }
  const archive = cbz(files);
  const release: Hit = {
    provider: "getcomics",
    ref: "/dc/y-omnibus-chapters/",
    name: "Y: The Last Man #1-3 Omnibus (Fan Made) (2002)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/y-omnibus.cbz"],
    bytes: archive.length,
  };
  const target: Target = { data: title, season: 1, units: [1, 2, 3] };
  const [decision] = decide(target, [release]);
  const offer = bookOffer(target, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(title, release as unknown as Record<string, unknown>, {
    unit: 1,
    units: [1, 2, 3],
  });
  const stored = new Map<string, Buffer>();
  const { storage, published } = virtualStorage(stored);
  const http = async () =>
    new Response(archive as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "application/zip", "content-length": String(archive.length) },
    });
  const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
  await withVirtualFs(stored, async () => {
    assert.equal(
      await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      "bound",
    );
  });
  assert.equal(published.length, 1);
  const normalized = stored.get(join("virtual", "Downloads", "Complete", published[0]!.name))!;
  const entries = unzipSync(normalized);
  const pageNames = Object.keys(entries)
    .filter((name) => /\.jpg$/i.test(name))
    .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
  assert.equal(pageNames.length, 45);
  const expected = [...Array(15).fill(ch1), ...Array(15).fill(ch2), ...Array(15).fill(ch10)];
  assert.deepEqual(
    pageNames.map((name) => Buffer.from(entries[name]!).equals(Buffer.from(expected[pageNames.indexOf(name)]!))),
    Array(45).fill(true),
  );
  for (let index = 0; index < 45; index++)
    assert.equal(Buffer.from(entries[pageNames[index]!]!).equals(Buffer.from(expected[index]!)), true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.pages, 45);
});

test("one real comic book with extras imports through check, normalize and bind keeping exact pages", async () => {
  const title: Title = {
    id: "comic:y-with-extras",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const a = await jpeg("#111111");
  const b = await jpeg("#222222");
  const c = await jpeg("#333333");
  const extra = await jpeg("#abcdef");
  const expected = [...Array(15).fill(a), ...Array(15).fill(b), ...Array(15).fill(c)];
  const infoBytes = strToU8(
    "<ComicInfo><Series>Y: The Last Man</Series><Number>1</Number><Year>2002</Year><PageCount>45</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
  );
  const flatFiles: Record<string, Uint8Array> = {};
  for (let index = 0; index < 45; index++)
    flatFiles[String(index + 1).padStart(4, "0") + ".jpg"] = expected[index]!;
  flatFiles["ComicInfo.xml"] = infoBytes;
  flatFiles["Extras/001.jpg"] = extra;
  flatFiles["Extras/002.jpg"] = extra;
  const nestedInner = cbz({
    ...Object.fromEntries(
      expected.map((page, index) => [String(index + 1).padStart(4, "0") + ".jpg", page]),
    ),
    "ComicInfo.xml": infoBytes,
  });
  const cases: Array<{ name: string; archive: Buffer }> = [
    { name: "flat root plus Extras folder", archive: cbz(flatFiles) },
    {
      name: "nested omnibus plus Extras and Covers",
      archive: cbz({
        "Y The Last Man.cbz": nestedInner,
        "Extras/001.jpg": extra,
        "Covers/001.jpg": extra,
      }),
    },
  ];
  for (const item of cases) {
    const release: Hit = {
      provider: "getcomics",
      ref: "/dc/y-omnibus-extras/",
      name: "Y: The Last Man #1-3 Omnibus (2002)",
      issuer: "getcomics-uploader",
      mirrors: ["direct:https://files.example.test/y-extras.cbz"],
      bytes: item.archive.length,
    };
    const target: Target = { data: title, season: 1, units: [1, 2, 3] };
    const [decision] = decide(target, [release]);
    const offer = bookOffer(target, release, decision);
    assert.ok(offer, item.name);
    const fixture = fakeBookState(title, release as unknown as Record<string, unknown>, {
      unit: 1,
      units: [1, 2, 3],
    });
    const stored = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(stored);
    const http = async () =>
      new Response(item.archive as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(item.archive.length) },
      });
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
    await withVirtualFs(stored, async () => {
      assert.equal(
        await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        "bound",
        item.name,
      );
    });
    assert.equal(quarantine.length, 0, item.name);
    assert.equal(published.length, 1, item.name);
    const normalized = stored.get(join("virtual", "Downloads", "Complete", published[0]!.name))!;
    const entries = unzipSync(normalized);
    const pageNames = Object.keys(entries)
      .filter((name) => /\.jpg$/i.test(name))
      .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
    assert.equal(pageNames.length, 45, item.name);
    for (let index = 0; index < 45; index++)
      assert.equal(
        Buffer.from(entries[pageNames[index]!]!).equals(Buffer.from(expected[index]!)),
        true,
        `${item.name} page ${index + 1}`,
      );
  }
});

test("wrapper folder and nested TPB/collection editions import through check, normalize and bind", async () => {
  const page = await jpeg("#445566");
  const shapes: Array<{ name: string; title: Title; units: number[]; releaseName: string; wrapper: string; pages: number }> = [
    { name: "Mister Miracle TPB", title: { id: "comic:mm-wrap", name: "Mister Miracle", year: 2017, kind: "comic", aliases: [], finished: true, released: 12 }, units: Array.from({ length: 12 }, (_, i) => i + 1), releaseName: "Mister Miracle (TPB) (2017) #1-12", wrapper: "Mister Miracle (TPB) (2019)", pages: 320 },
    { name: "Young Avengers Ultimate Collection", title: { id: "comic:ya-wrap", name: "Young Avengers", year: 2005, kind: "comic", aliases: ["Young Avengers Ultimate"], finished: true, released: 12 }, units: Array.from({ length: 12 }, (_, i) => i + 1), releaseName: "Young Avengers Ultimate Collection #1-12 (2005)", wrapper: "Young Avengers Ultimate Collection", pages: 350 },
    { name: "30 Days of Night", title: { id: "comic:30-wrap", name: "30 Days of Night", year: 2002, kind: "comic", aliases: [], finished: true, released: 3 }, units: [1, 2, 3], releaseName: "30 Days of Night #1-3 (2002)", wrapper: "30 Days of Night", pages: 100 },
    { name: "Hawkeye Saga Edition", title: { id: "comic:hawk-wrap", name: "Hawkeye", year: 2012, kind: "comic", aliases: [], finished: true, released: 22 }, units: Array.from({ length: 22 }, (_, i) => i + 1), releaseName: "Hawkeye #1-22 (2012)", wrapper: "Hawkeye Saga Edition", pages: 500 },
  ];
  const pageFiles = (prefix: string, count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${String(index + 1).padStart(4, "0")}.jpg`, page])) as Record<string, Uint8Array>;
  for (const shape of shapes) {
    for (const kind of ["wrapper", "nested"] as const) {
      const archive =
        kind === "wrapper"
          ? cbz(pageFiles(shape.wrapper + "/", shape.pages))
          : cbz({ [shape.wrapper + ".cbz"]: cbz(pageFiles("", shape.pages)) });
      const release: Hit = {
        provider: "getcomics",
        ref: `/dc/wrap-${shape.title.id.split(":")[1]}/`,
        name: shape.releaseName,
        issuer: "getcomics-uploader",
        mirrors: ["direct:https://files.example.test/wrap.cbz"],
        bytes: archive.length,
      };
      const target: Target = { data: shape.title, season: 1, units: shape.units };
      const [decision] = decide(target, [release]);
      const offer = bookOffer(target, release, decision);
      assert.ok(offer, `${shape.name} ${kind} offer`);
      const fixture = fakeBookState(shape.title, release as unknown as Record<string, unknown>, {
        unit: shape.units[0]!,
        units: shape.units,
      });
      const stored = new Map<string, Buffer>();
      const { storage, published, quarantine } = virtualStorage(stored);
      const http = async () =>
        new Response(archive as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(archive.length) },
        });
      const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
      await withVirtualFs(stored, async () => {
        assert.equal(
          await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
          "bound",
          `${shape.name} ${kind}`,
        );
      });
      assert.equal(quarantine.length, 0, `${shape.name} ${kind}`);
      assert.equal(published.length, 1, `${shape.name} ${kind}`);
      const normalized = stored.get(join("virtual", "Downloads", "Complete", published[0]!.name))!;
      const inspected = await inspectBook(normalized);
      assert.equal(inspected.pages, shape.pages, `${shape.name} ${kind}`);
    }
  }
  const uff: Title = { id: "comic:uff-wrap", name: "Ultimate Fantastic Four", year: 2004, kind: "comic", aliases: [], finished: true, released: 60 };
  const uffUnits = Array.from({ length: 60 }, (_, i) => i + 1);
  const volumeMembers = (skip?: number) => {
    const members: Record<string, Buffer> = {};
    for (let volume = 1; volume <= 11; volume++) {
      if (volume === skip) continue;
      members[`Ultimate Fantastic Four Vol. ${volume}.cbz`] = cbz(pageFiles("", 140));
    }
    return cbz(members);
  };
  const runUff = async (archive: Buffer, ok: boolean) => {
    const release: Hit = {
      provider: "getcomics",
      ref: "/dc/uff-wrap/",
      name: "Ultimate Fantastic Four Vol. 1-11 (2004)",
      issuer: "getcomics-uploader",
      mirrors: ["direct:https://files.example.test/uff.cbz"],
      bytes: archive.length,
    };
    const target: Target = { data: uff, season: 1, units: uffUnits };
    const [decision] = decide(target, [release]);
    const offer = bookOffer(target, release, decision);
    assert.ok(offer);
    const fixture = fakeBookState(uff, release as unknown as Record<string, unknown>, {
      unit: 1,
      units: uffUnits,
      volume: { edition: "listing-edition-vol-1-11", volume_number: 1, first_unit: 1, last_unit: 60 },
    });
    const stored = new Map<string, Buffer>();
    const { storage, published } = virtualStorage(stored);
    const http = async () =>
      new Response(archive as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(archive.length) },
      });
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
    await withVirtualFs(stored, async () => {
      if (ok) {
        assert.equal(await acquisition.transfer(bookJob(offer.plan, fixture), async () => true), "bound");
      } else {
        await assert.rejects(
          acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
          /CONTENT_INCOMPLETE/,
        );
      }
    });
    if (ok) {
      const normalized = stored.get(join("virtual", "Downloads", "Complete", published[0]!.name))!;
      assert.equal((await inspectBook(normalized)).pages, 1540);
    } else {
      assert.equal(published.length, 0);
    }
  };
  await runUff(volumeMembers(), true);
  await runUff(volumeMembers(5), false);
});

test("top-level CBR files RAR4 and RAR5 handle complete runs, extras, wrong series and missing issues", async () => {
  const title: Title = {
    id: "comic:y-top-cbr",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const page = await jpeg("#102030");
  const extra = await jpeg("#abcdef");
  const inner = (number: number, series = "Y: The Last Man") =>
    cbz({
      "001.jpg": page,
      "002.jpg": page,
      "003.jpg": page,
      "004.jpg": page,
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>${series}</Series><Number>${number}</Number><Year>2002</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
      ),
    });
  const build = (kind: "rar4" | "rar5", files: Record<string, Uint8Array>) =>
    kind === "rar4" ? rar4(files) : rar5(files);
  const cases: Array<{
    name: string;
    files: Record<string, Uint8Array>;
    ok: boolean;
    pattern?: RegExp;
  }> = [
    {
      name: "complete run",
      files: { "Y #1.cbz": inner(1), "Y #2.cbz": inner(2), "Y #3.cbz": inner(3) },
      ok: true,
    },
    {
      name: "extras folder",
      files: {
        "Y #1.cbz": inner(1),
        "Y #2.cbz": inner(2),
        "Y #3.cbz": inner(3),
        "Extras/001.jpg": extra,
        "Extras/notes.pdf": strToU8("%PDF-1.4"),
      },
      ok: true,
    },
    {
      name: "wrong series",
      files: { "Y #1.cbz": inner(1, "Batman"), "Y #2.cbz": inner(2), "Y #3.cbz": inner(3) },
      ok: false,
      pattern: /CONTENT_WRONG_WORK|BAD_METADATA/,
    },
    {
      name: "missing issue",
      files: { "Y #1.cbz": inner(1), "Y #3.cbz": inner(3) },
      ok: false,
      pattern: /CONTENT_INCOMPLETE/,
    },
  ];
  for (const kind of ["rar4", "rar5"] as const) {
    for (const item of cases) {
      const archive = build(kind, item.files);
      const release: Hit = {
        provider: "getcomics",
        ref: `/dc/top-cbr-${kind}/`,
        name: "Y: The Last Man #1-3 (2002) (Digital)",
        issuer: "getcomics-uploader",
        mirrors: ["direct:https://files.example.test/y-top.cbr"],
        bytes: archive.length,
      };
      const target: Target = { data: title, season: 1, units: [1, 2, 3] };
      const [decision] = decide(target, [release]);
      const offer = bookOffer(target, release, decision);
      assert.ok(offer, `${kind} ${item.name} offer`);
      const fixture = fakeBookState(title, release as unknown as Record<string, unknown>, {
        unit: 1,
        units: [1, 2, 3],
      });
      const files = new Map<string, Buffer>();
      const root = await fspModule.realpath(
        await fspModule.mkdtemp(join(tmpdir(), "mm-top-cbr-")),
      );
      try {
        const { storage, published, quarantine } = virtualStorage(files, root);
        const http = async () =>
          new Response(archive as unknown as BodyInit, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(archive.length),
            },
          });
        const acquisition = newBookAcquisition(
          fixture.state,
          storage,
          undefined,
          http as unknown as typeof fetch,
        );
        if (item.ok) {
          assert.equal(
            await acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
            "bound",
            `${kind} ${item.name}`,
          );
          assert.equal(quarantine.length, 0, `${kind} ${item.name}`);
          assert.equal(published.length, 1, `${kind} ${item.name}`);
          const normalized = files.get(join(root, "Downloads", "Complete", published[0]!.name))!;
          assert.equal((await inspectBook(normalized)).pages, 12, `${kind} ${item.name}`);
          assert.equal(fixture.sources.length, 1, `${kind} ${item.name}`);
        } else {
          await assert.rejects(
            acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
            item.pattern!,
            `${kind} ${item.name}`,
          );
          assert.equal(published.length, 0, `${kind} ${item.name}`);
          assert.equal(fixture.sources.length, 0, `${kind} ${item.name}`);
          assert.equal(quarantine.length, 0, `${kind} ${item.name}`);
        }
      } finally {
        await fspModule.rm(root, { recursive: true, force: true });
      }
    }
  }
});

test("live collected-edition titles import as one stored book across forms", async () => {
  const page = await jpeg("#445566");
  const colors = ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666", "#777777", "#888888", "#999999", "#aaaaaa", "#bbbbbb", "#cccccc"];
  const colorPages = await Promise.all(colors.map((color) => jpeg(color)));
  const shapes: Array<{
    id: string;
    name: string;
    year: number;
    series: string;
    seriesYear: number;
    volumeYear: number;
    pages: number;
    issues: number;
    isUff?: boolean;
  }> = [
    { id: "uff-live", name: "Ultimate Fantastic Four Vol. 1 \u2013 11 (TPB)", year: 2005, series: "Ultimate Fantastic Four", seriesYear: 2005, volumeYear: 2005, pages: 1540, issues: 11, isUff: true },
    { id: "30-live", name: "30 Days of Night (TPB)", year: 2002, series: "30 Days of Night", seriesYear: 2002, volumeYear: 2002, pages: 100, issues: 3 },
    { id: "ya-live", name: "Young Avengers Ultimate Collection (TPB)", year: 2010, series: "Young Avengers", seriesYear: 2005, volumeYear: 2005, pages: 350, issues: 12 },
    { id: "hawk-live", name: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB)", year: 2021, series: "Hawkeye", seriesYear: 2012, volumeYear: 2012, pages: 500, issues: 22 },
    { id: "mm-live", name: "Mister Miracle (TPB)", year: 2019, series: "Mister Miracle", seriesYear: 2017, volumeYear: 2017, pages: 320, issues: 12 },
  ];
  const pageMap = (prefix: string, count: number, bytes: Buffer = page) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `${prefix}${String(index + 1).padStart(4, "0")}.jpg`,
        bytes,
      ]),
    ) as Record<string, Uint8Array>;
  const infoFor = (shape: (typeof shapes)[number], pages = shape.pages) =>
    strToU8(
      `<ComicInfo><Series>${shape.series}</Series><Number>1</Number><Year>${shape.seriesYear}</Year><Volume>${shape.volumeYear}</Volume><PageCount>${pages}</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
    );
  const distribute = (total: number, parts: number) =>
    Array.from({ length: parts }, (_, index) =>
      Math.floor(total / parts) + (index < total % parts ? 1 : 0),
    );
  const run = async (
    shape: (typeof shapes)[number],
    label: string,
    archive: Buffer,
    ok: boolean,
    expectedPages = shape.pages,
    expectedOrder?: Buffer[],
  ) => {
    const title: Title = {
      id: `comic:${shape.id}`,
      name: shape.name,
      year: shape.year,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 60,
    };
    const release: Hit = {
      provider: "getcomics",
      ref: `/dc/${shape.id}/`,
      name: `${shape.name} (${shape.year})`,
      issuer: "getcomics-uploader",
      mirrors: ["direct:https://files.example.test/live.cbz"],
      bytes: archive.length,
    };
    const plan: BookPlan = {
      book: true,
      title: title.id,
      year: title.year,
      kind: "comic",
      season: 1,
      unit: 1,
      name: release.name,
      issuer: "getcomics-uploader",
      quality: 0,
      source: "getcomics",
      provider: "getcomics",
      identity: "getcomics/getcomics-uploader",
      ref: release.ref,
      mirrors: release.mirrors,
      english: true,
      coverage: [1],
      complete: true,
    };
    const fixture = fakeBookState(title, release as unknown as Record<string, unknown>, {
      unit: 1,
      units: [1],
    });
    const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-live-")));
    try {
      const files = new Map<string, Buffer>();
      const { storage, published, quarantine } = virtualStorage(files, root);
      const http = async () =>
        new Response(archive as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "application/octet-stream", "content-length": String(archive.length) },
        });
      const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
      const job = { ...bookJob(plan, fixture), rule: plan };
      if (ok) {
        assert.equal(await acquisition.transfer(job, async () => true), "bound", `${shape.id} ${label}`);
        assert.equal(quarantine.length, 0, `${shape.id} ${label}`);
        assert.equal(published.length, 1, `${shape.id} ${label}`);
        const normalized = files.get(join(root, "Downloads", "Complete", published[0]!.name))!;
        const entries = unzipSync(normalized);
        const names = Object.keys(entries)
          .filter((name) => /\.jpg$/i.test(name))
          .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
        assert.equal(names.length, expectedPages, `${shape.id} ${label}`);
        if (expectedOrder) {
          for (let index = 0; index < expectedOrder.length; index++)
            assert.equal(
              Buffer.from(entries[names[index]!]!).equals(expectedOrder[index]!),
              true,
              `${shape.id} ${label} page ${index + 1}`,
            );
        }
        assert.equal((await inspectBook(normalized)).pages, expectedPages);
      } else {
        await assert.rejects(acquisition.transfer(job, async () => true), `${shape.id} ${label}`);
        assert.equal(published.length, 0, `${shape.id} ${label}`);
        assert.equal(fixture.sources.length, 0, `${shape.id} ${label}`);
      }
    } finally {
      await fspModule.rm(root, { recursive: true, force: true });
    }
  };
  for (const shape of shapes) {
    const flat = cbz(pageMap("", shape.pages));
    const seriesInfo = cbz({ ...pageMap("", shape.pages), "ComicInfo.xml": infoFor(shape) });
    const wrapper = cbz(pageMap(`${shape.name}/`, shape.pages));
    await run(shape, "flat no ComicInfo", flat, true);
    await run(shape, "flat series ComicInfo", seriesInfo, true);
    await run(shape, "wrapper folder", wrapper, true);
    if (shape.isUff) {
      const members: Record<string, Uint8Array> = {};
      const order: Buffer[] = [];
      const perVolume = 140;
      for (let volume = 1; volume <= 11; volume++) {
        const bytes = colorPages[(volume - 1) % colorPages.length]!;
        members[`Ultimate Fantastic Four Vol. ${volume}.cbz`] = cbz(pageMap("", perVolume, bytes));
        for (let pageIndex = 0; pageIndex < perVolume; pageIndex++) order.push(bytes);
      }
      await run(shape, "11 volume files", cbz(members), true, 1540, order);
      const { ["Ultimate Fantastic Four Vol. 5.cbz"]: _missing, ...rest } = members;
      const missingArchive = cbz(rest);
      await run(shape, "missing volume 5", missingArchive, false);
    } else {
      const counts = distribute(shape.pages, shape.issues);
      const members: Record<string, Uint8Array> = {};
      const order: Buffer[] = [];
      for (let issue = 1; issue <= shape.issues; issue++) {
        const bytes = colorPages[(issue - 1) % colorPages.length]!;
        members[`#${issue}.cbz`] = cbz(pageMap("", counts[issue - 1]!, bytes));
        for (let pageIndex = 0; pageIndex < counts[issue - 1]!; pageIndex++) order.push(bytes);
      }
      await run(shape, "folders per issue", cbz(members), true, shape.pages, order);
    }
    const cbrArchive = rar4({ ...pageMap("", shape.pages), "ComicInfo.xml": infoFor(shape) });
    await run(shape, "top-level CBR", cbrArchive, true);
    const wrongSeries = cbz({
      ...pageMap("", 60),
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>Avengers</Series><Number>1</Number><Year>${shape.seriesYear}</Year><Volume>${shape.volumeYear}</Volume><PageCount>60</PageCount></ComicInfo>`,
      ),
    });
    await run(shape, "wrong series", wrongSeries, false);
    const tiny = cbz(pageMap("", 24));
    await run(shape, "24 pages", tiny, false);
  }
});

test("rejected comic content keeps its reason, quarantines once, and skips the same release/hash on retry", async () => {
  const comic: Title = {
    id: "getcomics:signal-harbor:2026",
    name: "Signal Harbor",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 5,
  };
  const target: Target = { data: comic, season: 1, units: [1] };
  const wrong = cbz({
    "001.jpg": strToU8("a"),
    "002.jpg": strToU8("b"),
    "003.jpg": strToU8("c"),
    "004.jpg": strToU8("d"),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2026</Year><PageCount>4</PageCount></ComicInfo>",
    ),
  });
  const directRelease: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/signal-harbor.cbz"],
    bytes: wrong.length,
  };
  const [directDecision] = decide(target, [directRelease]);
  const directOffer = bookOffer(target, directRelease, directDecision);
  assert.ok(directOffer);
  let directDownloads = 0;
  const directHttp = (async () => {
    directDownloads++;
    return new Response(new Uint8Array(wrong), {
      status: 200,
      headers: { "content-type": "application/zip", "content-length": String(wrong.length) },
    });
  }) as unknown as typeof fetch;
  {
    const fixture = fakeBookState(comic, directRelease as unknown as Record<string, unknown>);
    {
      const files = new Map<string, Buffer>();
      const { storage, published, quarantine } = virtualStorage(files);
      const acquisition = newBookAcquisition(fixture.state, storage, undefined, directHttp);
      await withVirtualFs(files, async () => {
        const error = await acquisition
          .transfer(bookJob(directOffer.plan, fixture), async () => true)
          .then(
            () => undefined,
            (caught: unknown) => caught,
          );
        assert.match(String((error as Error)?.message), /BAD_METADATA/);
        assert.equal((error as { contentReason?: string })?.contentReason, "different work");
      });
      assert.equal(directDownloads, 1);
      assert.deepEqual(
        quarantine.map((item) => item.name),
        [digest(wrong) + ".blocked"],
      );
      assert.equal(published.length, 0);
      const logged = fixture.logs.find((entry) => entry.code === "BAD_METADATA");
      assert.ok(logged);
      assert.match(logged.detail, new RegExp("sha256=" + digest(wrong)));
      assert.match(logged.detail, /reason=different work/);
      assert.equal(fixture.contentRejections.length, 1);
      assert.equal(fixture.contentRejections[0]!.content_hash, digest(wrong));
    }
    {
      // A new attempt for the same request/release is stopped before any HTTP.
      const files = new Map<string, Buffer>();
      const { storage, quarantine } = virtualStorage(files);
      const acquisition = newBookAcquisition(fixture.state, storage, undefined, directHttp);
      await withVirtualFs(files, async () => {
        await assert.rejects(
          acquisition.transfer(bookJob(directOffer.plan, fixture), async () => true),
          (error: Error & { contentRejected?: boolean; contentReason?: string }) =>
            error.message === "BAD_METADATA" &&
            error.contentRejected === true &&
            error.contentReason === "different work",
        );
      });
      assert.equal(directDownloads, 1);
      assert.equal(quarantine.length, 0);
    }
    {
      // Same display name at a different ref is a different release identity
      // and must not be blocked by the old post's rejection.
      const alternateRelease: Hit = {
        ...directRelease,
        ref: "/comics/signal-harbor-1-alt/",
      };
      const [alternateDecision] = decide(target, [alternateRelease]);
      const alternateOffer = bookOffer(target, alternateRelease, alternateDecision);
      assert.ok(alternateOffer);
      const wrongAlt = cbz({
        "001.jpg": strToU8("a"),
        "002.jpg": strToU8("b"),
        "003.jpg": strToU8("c"),
        "004.jpg": strToU8("d"),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2026</Year><Notes>alternate post</Notes><PageCount>4</PageCount></ComicInfo>",
        ),
      });
      assert.notEqual(digest(wrongAlt), digest(wrong));
      let alternateDownloads = 0;
      const alternateHttp = (async () => {
        alternateDownloads++;
        return new Response(new Uint8Array(wrongAlt), {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(wrongAlt.length) },
        });
      }) as unknown as typeof fetch;
      const files = new Map<string, Buffer>();
      const { storage, quarantine } = virtualStorage(files);
      const acquisition = newBookAcquisition(fixture.state, storage, undefined, alternateHttp);
      await withVirtualFs(files, async () => {
        await assert.rejects(
          acquisition.transfer(bookJob(alternateOffer.plan, fixture), async () => true),
          /BAD_METADATA/,
        );
      });
      assert.equal(directDownloads, 1);
      assert.equal(alternateDownloads, 1);
      assert.equal(quarantine.length, 1);
    }
  }

  // PixelDrain /info hash is checked before the file GET even when a new
  // release identity points at the same rejected bytes.
  const pixelRelease = (suffix: string): Hit => ({
    provider: "getcomics",
    ref: "/comics/signal-harbor-" + suffix + "/",
    name: "Signal Harbor #1 (2026) (Digital) " + suffix,
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: wrong.length,
  });
  const pixelRequests: string[] = [];
  const pixelHttp = (async (input: string | URL | Request) => {
    const url = String(input);
    pixelRequests.push(url);
    if (url.endsWith("/info"))
      return Response.json({
        id: "Abcd1234",
        name: "Signal Harbor 001.cbz",
        size: wrong.length,
        hash_sha256: digest(wrong),
      });
    return new Response(new Uint8Array(wrong), {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
  }) as unknown as typeof fetch;
  const pixelFixture = fakeBookState(
    comic,
    pixelRelease("first") as unknown as Record<string, unknown>,
  );
  for (const suffix of ["first", "second"]) {
    const release = pixelRelease(suffix);
    const [decision] = decide(target, [release]);
    const offer = bookOffer(target, release, decision);
    assert.ok(offer, suffix);
    const fixture = pixelFixture;
    const files = new Map<string, Buffer>();
    const { storage, quarantine } = virtualStorage(files);
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, pixelHttp);
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
        /BAD_METADATA/,
      );
    });
    assert.equal(quarantine.length, suffix === "first" ? 1 : 0, suffix);
  }
  assert.equal(
    pixelRequests.filter((url) => url.endsWith("/info")).length,
    2,
  );
  assert.equal(
    pixelRequests.filter((url) => !url.endsWith("/info")).length,
    1,
  );
  // Known release sha256 blocks before any PixelDrain request, even for a new
  // display name/ref pointing at the already rejected bytes.
  {
    const knownHashRelease: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-harbor-sha/",
      name: "Signal Harbor #1 (2026) (Digital) SHA",
      issuer: "getcomics-uploader",
      mirrors: ["pixeldrain:Abcd1234"],
      sha256: digest(wrong),
      bytes: wrong.length,
    };
    const [decision] = decide(target, [knownHashRelease]);
    const offer = bookOffer(target, knownHashRelease, decision);
    assert.ok(offer);
    assert.equal(offer.plan.sha256, digest(wrong));
    const before = pixelRequests.length;
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    const acquisition = newBookAcquisition(pixelFixture.state, storage, undefined, pixelHttp);
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(offer.plan, pixelFixture), async () => true),
        /BAD_METADATA/,
      );
    });
    assert.equal(pixelRequests.length, before);
  }
});

test("direct link with a new ref and same unknown rejected hash records once then skips", async () => {
  const comic: Title = {
    id: "getcomics:signal-harbor:2026",
    name: "Signal Harbor",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 5,
  };
  const target: Target = { data: comic, season: 1, units: [1] };
  const wrong = cbz({
    "001.jpg": strToU8("a"),
    "002.jpg": strToU8("b"),
    "003.jpg": strToU8("c"),
    "004.jpg": strToU8("d"),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2026</Year><PageCount>4</PageCount></ComicInfo>",
    ),
  });
  const release = (suffix: string): Hit => ({
    provider: "getcomics",
    ref: "/comics/signal-harbor-" + suffix + "/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["direct:https://files.example.test/" + suffix + ".cbz"],
    bytes: wrong.length,
  });
  const fixture = fakeBookState(
    comic,
    release("a") as unknown as Record<string, unknown>,
  );
  let downloads = 0;
  const http = (async () => {
    downloads++;
    return new Response(new Uint8Array(wrong), {
      status: 200,
      headers: { "content-type": "application/zip", "content-length": String(wrong.length) },
    });
  }) as unknown as typeof fetch;
  const offerFor = (hit: Hit) => {
    const [decision] = decide(target, [hit]);
    const offer = bookOffer(target, hit, decision);
    assert.ok(offer);
    return offer;
  };
  const firstOffer = offerFor(release("a"));
  const secondOffer = offerFor(release("b"));
  {
    const files = new Map<string, Buffer>();
    const { storage } = virtualStorage(files);
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http);
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(firstOffer.plan, fixture), async () => true),
        /BAD_METADATA/,
      );
    });
    assert.equal(downloads, 1);
  }
  {
    // New ref, same unknown bytes, no known release sha256: the post-download
    // hash check throws before normalize and records this new release identity.
    const files = new Map<string, Buffer>();
    const { storage, quarantine } = virtualStorage(files);
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http);
    await withVirtualFs(files, async () => {
      const error = await acquisition
        .transfer(bookJob(secondOffer.plan, fixture), async () => true)
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );
      assert.equal((error as Error)?.message, "BAD_METADATA");
      assert.equal((error as { contentReason?: string })?.contentReason, "different work");
    });
    assert.equal(downloads, 2);
    assert.equal(quarantine.length, 0);
    assert.equal(fixture.contentRejections.length, 2);
    assert.equal(fixture.contentRejections[1]!.ref, "/comics/signal-harbor-b/");
    assert.equal(fixture.contentRejections[1]!.content_hash, digest(wrong));
  }
  {
    const files = new Map<string, Buffer>();
    const { storage, quarantine } = virtualStorage(files);
    const acquisition = newBookAcquisition(fixture.state, storage, undefined, http);
    await withVirtualFs(files, async () => {
      await assert.rejects(
        acquisition.transfer(bookJob(secondOffer.plan, fixture), async () => true),
        /BAD_METADATA/,
      );
    });
    assert.equal(downloads, 2);
    assert.equal(quarantine.length, 0);
    assert.equal(fixture.contentRejections.length, 2);
  }
});

test("bounded reader refuses files over 4 GiB and PixelDrain refuses known oversize before download", async () => {
  const root = await fspModule.realpath(await fspModule.mkdtemp(join(tmpdir(), "mm-bounded-")));
  try {
    const big = join(root, "oversize.cbz");
    const handle = await fspModule.open(big, "w");
    try {
      await handle.truncate(MAX_BUFFERED_FILE_BYTES + 1);
    } finally {
      await handle.close();
    }
    await assert.rejects(readBoundedFile(big), /SIZE_LIMIT/);
  } finally {
    await fspModule.rm(root, { recursive: true, force: true });
  }
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const release: Hit = {
    provider: "getcomics",
    ref: "/comics/signal-harbor-1/",
    name: "Signal Harbor #1 (2026) (Digital)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: MAX_BUFFERED_FILE_BYTES + 1,
  };
  const [decision] = decide(comicTarget, [release]);
  const offer = bookOffer(comicTarget, release, decision);
  assert.ok(offer);
  const fixture = fakeBookState(comicTitle, release as unknown as Record<string, unknown>);
  const files = new Map<string, Buffer>();
  const { storage, published } = virtualStorage(files);
  const requests: string[] = [];
  const http = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/info"))
      return Response.json({
        id: "Abcd1234",
        name: "Signal Harbor 001.cbz",
        size: MAX_BUFFERED_FILE_BYTES + 1,
        hash_sha256: digest(book),
      });
    throw Error("UNEXPECTED_FILE_REQUEST");
  };
  const acquisition = newBookAcquisition(fixture.state, storage, undefined, http as unknown as typeof fetch);
  await withVirtualFs(files, async () => {
    await assert.rejects(
      acquisition.transfer(bookJob(offer.plan, fixture), async () => true),
      /SIZE_LIMIT/,
    );
  });
  assert.deepEqual(requests, ["https://pixeldrain.com/api/file/Abcd1234/info"]);
  assert.equal(published.length, 0);
  assert.equal(fixture.sources.length, 0);
});
