import test from "node:test";
import assert from "node:assert/strict";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import { Readable } from "node:stream";
import { join } from "node:path";
import { generateBook, inspectBook } from "../packages/core/books";
import { catalog, type Title } from "../packages/core/catalog";
import { digest, type State } from "../packages/core/state";
import { decide, type Hit, type Target } from "../packages/core/selection";
import {
  bookOffer,
  BookAcquisition,
  isBookPlan,
  type BookPlan,
} from "../packages/core/book-acquisition";
import { Discovery } from "../packages/core/discovery";
import { Searches, type Job, type Transport } from "../packages/core/search";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";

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
const nyAAHash = "b".repeat(40);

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
  try {
    await fn();
  } finally {
    restoreStream();
    restoreOpen();
    restoreLstat();
    restoreRead();
  }
}

function virtualStorage(files: Map<string, Buffer>) {
  const published: { parts: string[]; name: string; hash: string; bytes: number }[] = [];
  const quarantine: { name: string; hash: string; bytes: number }[] = [];
  const storage = {
    verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
    dir: async (parts: string[]) => join("virtual", ...parts),
    publish: async (parts: string[], name: string, bytes: Buffer) => {
      const hash = digest(bytes);
      const path = join("virtual", ...parts, name);
      const existing = files.get(path);
      if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
      files.set(path, Buffer.from(bytes));
      if (parts[0] === "Quarantine") quarantine.push({ name, hash, bytes: bytes.length });
      else published.push({ parts: [...parts], name, hash, bytes: bytes.length });
      return path;
    },
    intake: async (name: string) => {
      const path = join("virtual", "Downloads", "Complete", name);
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
  let managed: { state: string; files: TorrentFile[] } | null = null;
  const qb = {
    managed: async (_storage: Storage, hash: string) => {
      calls.push(["managed", hash]);
      if (!managed) throw Error("TORRENT_MISSING");
      return { t: { state: managed.state, hash }, files: structuredClone(managed.files) };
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
    set(next: { state: string; files: TorrentFile[] }) {
      managed = structuredClone(next);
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
  error: string | null;
  failures: number;
};

function fakeBookState(
  title: Title,
  release: Record<string, unknown>,
  options: { accepted?: boolean; trusted?: string; enabled?: boolean } = {},
) {
  const asset = {
    id: "00000000-0000-4000-8000-000000000001",
    title: title.id,
    season: 1,
    unit: 1,
    state: "needs_source",
  };
  const request = "11111111-1111-4111-8111-111111111111";
  const key = "abcdef0123456789abcdef01";
  const search = {
    request,
    actor: "local",
    title: title.id,
    season: 1,
    units: [1],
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
    decision: { outcome: "review" },
    priority: 0,
  };
  const step: BookStep = {
    asset: asset.id,
    request,
    key,
    revision: 1,
    state: "planned",
    progress: 0,
    progress_at: new Date(),
    error: null,
    failures: 0,
  };
  const sources: unknown[][] = [];
  const approvals: unknown[][] = [];
  const query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, " ").trim().toLowerCase();
    const ok = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });
    if (sql.startsWith("select data from titles where id=$1"))
      return title.id === params[0] ? ok([{ data: title }], 1) : ok([], 0);
    if (sql.startsWith("select pg_try_advisory_lock(772088) ok")) return ok([{ ok: true }], 1);
    if (sql.startsWith("select pg_advisory_xact_lock")) return ok([], 0);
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
        return ok([], 1);
      }
      return ok([], 0);
    }
    if (sql.startsWith("select a.id,t.data,a.season,a.unit from assets")) {
      if (asset.id !== params[0] || asset.state !== "needs_source") return ok([], 0);
      return ok([{ id: asset.id, data: title, season: 1, unit: 1 }], 1);
    }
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
            units: [1],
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
  return { state, asset, step, sources, approvals, request, key, search, discovery, title };
}

function bookJob(plan: BookPlan, fixture: ReturnType<typeof fakeBookState>): Job {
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
  };
}

function refreshJob(job: Job, fixture: ReturnType<typeof fakeBookState>): Job {
  return {
    ...job,
    started: fixture.step.progress_at,
    progress: fixture.step.progress,
    state: fixture.step.state,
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
  for (const hit of [
    comic("Signal Harbor #1 – 3 (2026) (Digital)"),
    comic("Signal Harbor #1 (2026) (Digital)", { mirrors: ["intermediate page"] }),
    comic("Signal Harbor #1 (2026) (Digital)", { mirrors: [] }),
    comic("Signal Harbor #2 (2026) (Digital)"),
  ]) {
    const [decision] = decide(comicTarget, [hit]);
    assert.equal(bookOffer(comicTarget, hit, decision), undefined);
  }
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
      decision: { key: string; outcome: string; reasons: string[]; units: number[] };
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
  readonly logs: { code: string; detail: string }[] = [];
  readonly alerts: string[] = [];
  readonly pool = {
    query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    connect: async () => ({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      release: () => {},
    }),
  };

  seed(title: Title, actor = "local") {
    this.titles.set(title.id, title);
    const request = crypto.randomUUID();
    this.requests.push({ id: request, actor, title: title.id, season: 1, units: [1] });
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
    this.assets.set(`${title.id}|1|1`, {
      id: crypto.randomUUID(),
      title: title.id,
      season: 1,
      unit: 1,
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
    if (lower.startsWith("select request from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      return search && search.revision === Number(p[1]) && search.phase !== "cancelled"
        ? this.ok([{ request: search.request }], 1)
        : this.ok([], 0);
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
      this.logs.push({ code: String(p[1]), detail: String(p[2]) });
      return this.ok([], 1);
    }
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
    if (lower.startsWith("select state from acquisition_steps where asset=$1 for update")) {
      const step = this.steps.get(String(p[0]));
      return step ? this.ok([{ state: step.state }], 1) : this.ok([], 0);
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
      if (!search || search.revision !== revision || !search.enabled) return this.ok([], 0);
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
      if (!search || search.revision !== revision || !search.enabled || search.phase === "cancelled")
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
      return this.ok([], 1);
    }
    throw Error("UNEXPECTED_SEARCH_SQL: " + sqlText);
  };

  async tx<T>(fn: (db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<T>) {
    return fn({ query: this.query });
  }
  async event() {}
}

function searchFixture(title: Title, hit: Hit, options: { trusted?: boolean } = {}) {
  const state = new SearchMemory();
  const request = state.seed(title);
  if (options.trusted) {
    const identity = hit.issuer ? hit.provider + "/" + hit.issuer : "";
    if (identity) state.trusted.add(["local", title.kind, identity].join("|"));
  }
  const discovery = new Discovery(state as unknown as State);
  discovery.collect = async () => ({ hits: [structuredClone(hit)], notes: [] });
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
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
  assert.match(state.searches.get(request)?.summary ?? "", /Review source and permissions/);
  assert.equal(transfers.length, 0);
  const discovery = [...state.discoveries.values()][0];
  assert.ok(discovery);
  discovery.accepted = true;
  state.searches.get(request)!.enabled = true;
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

test("Nyaa book acquisition uses managed metadata, selective download, actual SHA-256 and normal bind approval", async () => {
  const generated = catalog.find((entry) => entry.id === "demo-manga")!;
  const book = await generateBook(generated, 1);
  const hash = digest(book);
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
  const acquisition = new BookAcquisition(fixture.state, storage, qbit.qb);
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
    assert.deepEqual(qbit.calls.at(-1), ["stop", nyAAHash]);
    assert.equal(fixture.step.state, "checking");
    assert.equal(fixture.asset.state, "queued");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][0], fixture.asset.id);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][2], hash + ".cbz");
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.equal(quarantine.length, 0);
    assert.deepEqual(fixture.approvals, [
      [fixture.request, 1, fixture.key, "local", "manga", "nyaa/uploader", nyAAHash],
    ]);
    const info = await inspectBook(book);
    assert.equal(info.info.Series, "Paper Comet");
    assert.equal(info.info.Number, 1);
  });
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
    const acquisition = new BookAcquisition(fixture.state, storage, qbit.qb);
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
    const acquisition = new BookAcquisition(fixture.state, storage, qbit.qb);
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
    const acquisition = new BookAcquisition(fixture.state, storage, qbit.qb);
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

test("GetComics direct PixelDrain uses verified metadata, actual SHA-256 and normal bind", async () => {
  const generated = catalog.find((entry) => entry.id === "demo")!;
  const book = await generateBook(generated, 1);
  const hash = digest(book);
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
      });
    if (url === "https://pixeldrain.com/api/file/Abcd1234")
      return new Response(book, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    throw Error("UNEXPECTED_URL: " + url);
  };
  const acquisition = new BookAcquisition(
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
    assert.equal(fixture.step.state, "checking");
    assert.equal(fixture.asset.state, "queued");
    assert.equal(fixture.sources.length, 1);
    assert.equal(fixture.sources[0][1], hash);
    assert.equal(fixture.sources[0][2], hash + ".cbz");
    assert.deepEqual(
      published.map((item) => item.name),
      [hash + ".cbz"],
    );
    assert.equal(quarantine.length, 0);
    assert.deepEqual(fixture.approvals, [
      [fixture.request, 1, fixture.key, "local", "comic", "getcomics/getcomics-uploader", null],
    ]);
  });
});

test("GetComics PixelDrain rejects unsupported metadata before downloading and quarantines wrong identity", async () => {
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
      return Response.json({ id: "Abcd1234", name: "notes.txt", size: book.length });
    };
    const acquisition = new BookAcquisition(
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
        return Response.json({ id: "Abcd1234", name: "Signal Harbor 001.cbz", size: wrong.length });
      return new Response(wrong, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    };
    const acquisition = new BookAcquisition(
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
});
