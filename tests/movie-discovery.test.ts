import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { catalog, resolve, type Title } from "../packages/core/catalog";
import { Discovery } from "../packages/core/discovery";
import type { Grant } from "../packages/core/grants";
import type { MetadataProvider } from "../packages/core/providers";
import { movieRequest, type Reply, Requests } from "../packages/core/requests";
import { Searches, type Transport } from "../packages/core/search";
import { fingerprint, type Hit, type Verdict } from "../packages/core/selection";
import type { State } from "../packages/core/state";

type RequestRow = { id: string; actor: string; title: string; season: number; units: number[]; created: Date };
type SearchRow = {
  request: string;
  phase: string;
  due: Date;
  expires: Date;
  attempt: number;
  revision: number;
  changed: Date;
  summary: string;
  enabled: boolean;
};
type DiscoveryRow = {
  request: string;
  key: string;
  release: Hit;
  decision: Omit<Verdict, "hit">;
  priority: number;
  attempt: number;
  rejected: boolean;
  accepted: boolean;
  pack: boolean;
};
type AssetRow = { id: string; title: string; season: number; unit: number; state: string };
type FollowRow = { requested: number[]; downloaded: number[]; enabled: boolean; checked?: Date };

// In-memory stand-in for the PostgreSQL surface used by Requests, controls and
// Searches.run. It stores only synthetic rows and never opens a connection.
class MemoryState {
  readonly titles = new Map<string, Title>(catalog.map((entry) => [entry.id, entry]));
  readonly conversations = new Map<string, Record<string, unknown>>();
  readonly messages = new Map<string, Reply>();
  readonly requests: RequestRow[] = [];
  readonly searches = new Map<string, SearchRow>();
  readonly discoveries = new Map<string, DiscoveryRow>();
  readonly follows = new Map<string, FollowRow>();
  readonly assets = new Map<string, AssetRow>();
  readonly events: { trace?: string; code: string }[] = [];
  readonly searchLog: { id: number; request: string; code: string; detail: string }[] = [];
  readonly searchAlerts: { request: string; body: string }[] = [];
  readonly acquisitionSteps: unknown[] = [];
  readonly trustedSources = new Set<string>();
  readonly sources: unknown[] = [];
  discoveryInserts = 0;
  discoveryUpdates = 0;
  private nextLog = 0;

  readonly pool = {
    query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    connect: async () => ({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      release: () => {},
    }),
  };

  async tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    return fn({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    } as unknown as PoolClient);
  }
  async search(_db: PoolClient, text: string) {
    return resolve(
      text,
      [...this.titles.values()].filter((entry) => !entry.retired),
    );
  }
  async put(_db: PoolClient, title: Title) {
    this.titles.set(title.id, title);
  }
  async event(code: string, trace?: string, _provider?: string) {
    this.events.push({ code, trace });
  }
  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }
  private async query(sqlText: string, params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const lower = sql.toLowerCase();
    const p = params;
    if (lower.startsWith("select 1 from owner_channels")) {
      const actor = String(p[0]);
      const allowed = /^telegram:[0-9]+$/.test(actor) || actor === "web:owner";
      return this.ok(allowed ? [{ ok: 1 }] : [], allowed ? 1 : 0);
    }
    if (lower.startsWith("insert into conversations")) {
      const actor = String(p[0]);
      if (!this.conversations.has(actor)) this.conversations.set(actor, {});
      return this.ok([], 0);
    }
    if (lower.startsWith("select context from conversations")) {
      const context = this.conversations.get(String(p[0])) ?? {};
      return this.ok([{ context: structuredClone(context) }]);
    }
    if (lower.startsWith("update conversations set context")) {
      this.conversations.set(String(p[1]), structuredClone(p[0] as Record<string, unknown>));
      return this.ok([], 1);
    }
    if (lower.startsWith("select reply from messages")) {
      const key = `${String(p[0])}|${String(p[1])}`;
      const reply = this.messages.get(key);
      return reply ? this.ok([{ reply: structuredClone(reply) }]) : this.ok([], 0);
    }
    if (lower.startsWith("insert into messages values")) {
      this.messages.set(`${String(p[0])}|${String(p[1])}`, structuredClone(p[2] as Reply));
      return this.ok([], 1);
    }
    if (lower.startsWith("select intake_id from comic_intake_questions")) return this.ok([], 0);
    if (lower.startsWith("delete from comic_intake_questions")) return this.ok([], 0);
    if (lower.startsWith("select state,sent_at from telegram_outbox")) return this.ok([], 0);
    if (lower.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(p[0]));
      return title ? this.ok([{ data: title }]) : this.ok([], 0);
    }
    if (lower.startsWith("insert into follows")) {
      const key = [p[0], p[1], p[2]].join("|");
      if (!this.follows.has(key))
        this.follows.set(key, { requested: [], downloaded: [], enabled: false });
      return this.ok([], 0);
    }
    if (lower.startsWith("select requested from follows")) {
      const key = [p[0], p[1], p[2]].join("|");
      return this.ok([{ requested: this.follows.get(key)?.requested ?? [] }]);
    }
    if (lower.startsWith("update follows set requested")) {
      const key = [p[0], p[1], p[2]].join("|");
      const row = this.follows.get(key) ?? { requested: [], downloaded: [], enabled: false };
      row.requested = [...row.requested, ...(p[3] as number[])];
      row.enabled = row.enabled || Boolean(p[4]);
      row.checked = new Date();
      this.follows.set(key, row);
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into requests")) {
      const id = crypto.randomUUID();
      this.requests.push({
        id,
        actor: String(p[0]),
        title: String(p[1]),
        season: Number(p[2]),
        units: [...(p[3] as number[])],
        created: new Date(),
      });
      return this.ok([{ id }], 1);
    }
    if (lower.startsWith("insert into assets")) {
      const [title, season, units, state] = [String(p[0]), Number(p[1]), p[2] as number[], String(p[3])];
      for (const unit of units) {
        const key = [title, season, unit].join("|");
        if (!this.assets.has(key))
          this.assets.set(key, {
            id: crypto.randomUUID(),
            title,
            season,
            unit,
            state,
          });
      }
      return this.ok([], 1);
    }
    if (lower.startsWith("select unit,state") && lower.includes("from assets")) {
      const [title, season, units] = [String(p[0]), Number(p[1]), p[2] as number[]];
      const rows = [...this.assets.values()]
        .filter(
          (row) =>
            row.title === title && row.season === season && units.includes(row.unit),
        )
        .map(({ unit, state }) => ({ unit, state, last_error: null }));
      return this.ok(rows);
    }
    if (lower.startsWith("update follows set downloaded")) {
      const key = [p[0], p[1], p[2]].join("|");
      const row = this.follows.get(key);
      if (row)
        row.downloaded = [
          ...new Set([...row.downloaded, ...(p[3] as number[])]),
        ];
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into searches(request)")) {
      const request = String(p[0]);
      if (this.searches.has(request)) throw Error("DUPLICATE_SEARCH");
      this.searches.set(request, {
        request,
        phase: "searching",
        due: new Date(0),
        expires: new Date(Date.now() + 30 * 86400 * 1000),
        attempt: 0,
        revision: 0,
        changed: new Date(),
        summary: "",
        enabled: false,
      });
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into events(trace,code)")) {
      this.events.push({ trace: String(p[0]), code: "CONFIRMED" });
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into events(code,trace,provider,duration)")) {
      this.events.push({ code: String(p[0]), trace: String(p[1]) });
      return this.ok([], 1);
    }
    if (lower.startsWith("select pg_try_advisory_lock")) return this.ok([{ ok: true }]);
    if (lower.startsWith("select s.*,s.expires<=now() expired,r.actor,t.data")) {
      const now = Date.now();
      const search = this.searches.get(String(p[0]));
      const phases = ["searching", "transferring", "review", "waiting"];
      if (
        !search ||
        !phases.includes(search.phase) ||
        !(search.due.getTime() <= now || search.expires.getTime() <= now)
      )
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
          expired: search.expires.getTime() <= now,
          actor: request.actor,
          data: title,
          season: request.season,
          requested: [...request.units],
          units,
        },
      ]);
    }
    if (lower.startsWith("select 1 from acquisition_steps where request=$1 and state in (")) {
      const match = lower.match(/state in \(([^)]+)\)/);
      const states = match ? [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]) : [];
      const rows = this.acquisitionSteps
        .filter((step) => {
          const row = step as { request?: string; state?: string };
          return row.request === String(p[0]) && states.includes(row.state ?? "");
        })
        .map(() => ({ "?column?": 1 }));
      return this.ok(rows);
    }
    if (
      lower.startsWith("select 1 from searches where request=$1 and revision=$2") ||
      lower.startsWith("select request from searches where request=$1 and revision=$2")
    ) {
      const search = this.searches.get(String(p[0]));
      const matches =
        !!search && search.revision === Number(p[1]) && search.phase !== "cancelled";
      if (!matches) return this.ok([], 0);
      return lower.startsWith("select 1")
        ? this.ok([{ "?column?": 1 }], 1)
        : this.ok([{ request: search.request }], 1);
    }
    if (lower.startsWith("update searches set attempt=attempt+1")) {
      const search = this.searches.get(String(p[0]));
      if (search) {
        search.attempt++;
        search.changed = new Date();
      }
      return this.ok([], search ? 1 : 0);
    }
    if (lower.startsWith("select key from discoveries where request=$1 and rejected")) {
      const rows = [...this.discoveries.values()]
        .filter((row) => row.request === String(p[0]) && row.rejected)
        .map((row) => ({ key: row.key }));
      return this.ok(rows);
    }
    if (lower.startsWith("insert into discoveries")) {
      const request = String(p[0]);
      const attempt = Number(p[1]);
      const payload = JSON.parse(String(p[2])) as {
        key: string;
        release: Hit;
        decision: Omit<Verdict, "hit">;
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
          this.discoveryUpdates++;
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
          this.discoveryInserts++;
        }
      }
      return this.ok([], payload.length);
    }
    if (lower.startsWith("insert into search_log")) {
      this.searchLog.push({
        id: ++this.nextLog,
        request: String(p[0]),
        code: String(p[1]),
        detail: String(p[2]),
      });
      return this.ok([], 1);
    }
    if (lower.startsWith("select detail from search_log")) {
      const rows = this.searchLog
        .filter((row) => row.request === String(p[0]) && row.code === "QUERY")
        .sort((a, b) => b.id - a.id)
        .slice(0, 500)
        .map((row) => ({ detail: row.detail }));
      return this.ok(rows);
    }
    if (lower.startsWith("insert into search_alerts")) {
      this.searchAlerts.push({ request: String(p[0]), body: String(p[1]) });
      return this.ok([], 1);
    }
    if (lower.startsWith("select d.*,ts.actor is not null trusted from discoveries d")) {
      const [request, attempt, actor, kind] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        String(p[3]),
      ];
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === request &&
            row.attempt === attempt &&
            !row.rejected &&
            row.decision.outcome !== "reject",
        )
        .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
        .map((row) => {
          const identity = row.release.issuer
            ? `${row.release.provider}/${row.release.issuer}`
            : undefined;
          const trusted =
            !!identity && this.trustedSources.has([actor, kind, identity].join("|"));
          return { ...row, trusted };
        });
      return this.ok(rows);
    }
    if (lower.startsWith("update requests set auto_approve=false where id=$1")) return this.ok([], 1);
    if (lower.startsWith("update searches set phase=$2,summary=$3")) {
      const search = this.searches.get(String(p[0]));
      if (search) {
        search.phase = String(p[1]);
        search.summary = String(p[2]);
        search.due = new Date(Date.now() + Number(p[3]) * 1000);
        search.changed = new Date();
      }
      return this.ok([], search ? 1 : 0);
    }
    if (lower.startsWith("select s.*,r.actor,r.season,r.title,r.units")) {
      const [actor, like, limit, offset] = [
        String(p[0]),
        String(p[1]),
        Number(p[2] ?? 100),
        Number(p[3] ?? 0),
      ];
      const matches = (value: string) =>
        like === "%"
          ? true
          : like.endsWith("%")
            ? value.startsWith(like.slice(0, -1))
            : value === like;
      const rows = [...this.searches.values()]
        .flatMap((search) => {
          const request = this.requests.find((row) => row.id === search.request);
          const title = request ? this.titles.get(request.title) : undefined;
          if (!request || !title || request.actor !== actor || !matches(search.request))
            return [];
          const discovery = [...this.discoveries.values()]
            .filter((row) => row.request === search.request && row.attempt === search.attempt)
            .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))[0];
          return [
            {
              ...search,
              created: request.created,
              actor: request.actor,
              season: request.season,
              title: request.title,
              units: [...request.units],
              catalog_year: String(title.year),
              name: title.name,
              kind: title.kind,
              expired: search.expires.getTime() <= Date.now(),
              disabled: this.searchLog.some(
                (entry) => entry.request === search.request && entry.code === "ACQUISITION_DISABLED",
              ),
              top_key: discovery?.key ?? null,
              top_accepted: discovery?.accepted ?? null,
              top_pack: discovery?.pack ?? null,
              top_rejected: discovery?.rejected ?? null,
              top_outcome: discovery?.decision.outcome ?? null,
              top_reasons: discovery?.decision.reasons ?? [],
            },
          ];
        })
        .sort((a, b) => {
          const review = Number(a.phase !== "review") - Number(b.phase !== "review");
          if (review) return review;
          if (a.phase === "review" && b.phase === "review") {
            const created = a.created.getTime() - b.created.getTime();
            if (created) return created;
          }
          return (
            b.changed.getTime() - a.changed.getTime() || a.request.localeCompare(b.request)
          );
        });
      return this.ok(rows.slice(offset, offset + limit));
    }
    if (
      lower.startsWith("update discoveries d set priority=greatest(0,d.priority-1000)") ||
      lower.startsWith("update discoveries set priority=greatest(0,priority-1000)")
    )
      return this.ok([], 0);
    throw Error(`unexpected sql: ${sql}`);
  }
}

const fixtureTitles: Title[] = [
  { id: "wikidata:Q126722991", name: "Ray Gunn", year: 2026, kind: "movie", aliases: [] },
  { id: "wikidata:Q65032373", name: "Ray Gun Virus", year: 1966, kind: "movie", aliases: [] },
];
const providerFor = (queries: string[]): ((name: string) => MetadataProvider) => (name) => {
  assert.equal(name, "movie");
  return {
    search: async (query) => {
      queries.push(query);
      return structuredClone(fixtureTitles);
    },
  };
};

const hash = (char: string) => char.repeat(40);
const candidate = (
  name: string,
  infoHash: string,
  seeds: number,
  bytes: number,
  ref: string,
  provider = "prowlarr",
  origin = "1337x",
): Hit => ({ provider, origin, ref, name, infoHash, seeds, bytes });

function syntheticHits(): Hit[] {
  return [
    candidate("Ray Gunn 2026 2160p HDR10", hash("a"), 12, 20 * 1024 ** 3, "7:top"),
    candidate("Ray Gunn 2026 1080p WEB-DL", hash("b"), 40, 8 * 1024 ** 3, "7:web-dl"),
    // Same info hash from a weaker listing must not become a second candidate.
    candidate("Ray Gunn 2026 1080p WEB-DL", hash("b"), 99, 4 * 1024 ** 3, "/view/9", "nyaa", "nyaa"),
    candidate("Ray Gunn 2026 2160p SDR", hash("c"), 80, 30 * 1024 ** 3, "7:sdr"),
    candidate("Ray Gunn 2026 720p", hash("d"), 99, 2 * 1024 ** 3, "7:720p"),
    candidate("Ray Gunn 1952 1080p", hash("e"), 10, 5 * 1024 ** 3, "7:wrong-year"),
    candidate("Ray Gun Virus 1966 1080p", hash("f"), 10, 5 * 1024 ** 3, "7:wrong-title"),
    candidate("Ray Gunn 2026 trailer 2160p HDR10", hash("1"), 10, 1024 ** 3, "7:trailer"),
    candidate("Ray Gunn 2026 1080p CAMRip", hash("2"), 10, 1024 ** 3, "7:camrip"),
  ];
}

test("natural Telegram movie request reaches review via real Searches.run without transfer, publishing or duplicates", async () => {
  const state = new MemoryState();
  const providerQueries: string[] = [];
  const requests = new Requests(state as unknown as State, providerFor(providerQueries));
  const natural = "download the raygun movie with Spanish subs";
  assert.deepEqual(movieRequest(natural), {
    query: "raygun",
    local: "raygun movie",
    subtitles: "Spanish subtitles requested; movie imports first, subtitles sought later",
  });

  const offer = await requests.handle("telegram:42", "tg-offer", natural);
  assert.match(
    offer.text,
    /Ray Gunn \(2026, movie\) #1 · search for sources · Spanish subtitles requested; movie imports first, subtitles sought later/,
  );
  assert.match(offer.text, /Reply yes to confirm, or cancel\./);
  assert.ok(!offer.text.includes("Ray Gun Virus"));
  assert.equal(offer.request, undefined);
  assert.deepEqual(providerQueries, ["raygun"]);
  assert.equal(state.requests.length, 0);
  assert.equal(state.searches.size, 0);

  // Replaying the same Telegram update returns the cached offer and does not lookup again.
  const offerReplay = await requests.handle("telegram:42", "tg-offer", natural);
  assert.deepEqual(offerReplay, offer);
  assert.deepEqual(providerQueries, ["raygun"]);
  assert.equal(state.requests.length, 0);

  // Another actor has no pending choice and cannot borrow this actor's message ID.
  const uninvitedYes = await requests.handle("telegram:99", "tg-yes-99", "yes");
  assert.match(uninvitedYes.text, /Choose a listed number or start a new search\./);
  assert.equal(state.requests.length, 0);
  assert.equal(state.searches.size, 0);

  const confirmed = await requests.handle("telegram:42", "tg-yes", "yes");
  assert.ok(confirmed.request);
  assert.match(confirmed.text, /Ray Gunn \(2026, movie\) · 1 · searching/);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].actor, "telegram:42");
  assert.equal(state.requests[0].title, "wikidata:Q126722991");
  assert.deepEqual(state.requests[0].units, [1]);
  assert.equal(state.searches.size, 1);
  assert.deepEqual(
    [...state.assets.values()].map((row) => row.state),
    ["needs_source"],
  );

  // Same update ID from another actor is isolated by (actor, mid).
  const foreignReplay = await requests.handle("telegram:99", "tg-yes", "yes");
  assert.match(foreignReplay.text, /Choose a listed number or start a new search\./);
  assert.equal(state.requests.length, 1);
  assert.equal(state.searches.size, 1);

  // Replaying the confirmation returns the stored reply without a second request or search.
  const confirmReplay = await requests.handle("telegram:42", "tg-yes", "yes");
  assert.deepEqual(confirmReplay, confirmed);
  assert.equal(state.requests.length, 1);
  assert.equal(state.searches.size, 1);
  assert.equal(state.assets.size, 1);
  assert.equal(state.events.length, 1);
  assert.deepEqual(providerQueries, ["raygun"]);

  const requestId = confirmed.request;
  const hits = syntheticHits();
  const discovery = new Discovery(state as unknown as State);
  let collectCalls = 0;
  discovery.collect = async (request, target, stillActive) => {
    collectCalls++;
    assert.equal(request, requestId);
    assert.equal(target.data.id, "wikidata:Q126722991");
    assert.equal(target.data.kind, "movie");
    assert.deepEqual(target.units, [1]);
    assert.equal(await stillActive(), true);
    return {
      hits: structuredClone(hits),
      notes: ["prowlarr · Ray Gunn 2026 · 9 listings", "archive · Ray Gunn 2026 · 0 listings"],
    };
  };
  const transportCalls: string[] = [];
  const transport: Transport = {
    transfer: async (_job, _active) => {
      transportCalls.push("transfer");
      throw Error("UNEXPECTED_TRANSFER");
    },
    stop: async (_job) => {
      transportCalls.push("stop");
      throw Error("UNEXPECTED_STOP");
    },
  };
  let loadCalls = 0;
  // No local offers and no rights grant for this request.
  const load = async (_request: string, _title: string): Promise<Grant[]> => {
    loadCalls++;
    return [];
  };
  const searches = new Searches(state as unknown as State, transport, discovery, load);
  await searches.run(requestId);

  assert.equal(collectCalls, 1);
  assert.equal(loadCalls, 1);
  const search = state.searches.get(requestId);
  assert.ok(search);
  assert.equal(search.phase, "review");
  assert.equal(search.enabled, false);
  assert.equal(search.attempt, 1);
  const topHit = hits[0];
  const topKey = fingerprint(topHit);
  const summaryPattern =
    /^Ray Gunn 2026 2160p HDR10 · Review source and permissions with \/why [0-9a-f]{8} [0-9a-f]{12}/;
  assert.match(search.summary, summaryPattern);
  assert.match(
    search.summary,
    new RegExp(`/template ${requestId.slice(0, 8)} ${topKey.slice(0, 12)} 1$`),
  );

  const rows = [...state.discoveries.values()];
  assert.equal(rows.length, 8);
  assert.equal(state.discoveryInserts, 8);
  assert.equal(state.discoveryUpdates, 0);
  const top = rows.find((row) => row.key === topKey);
  assert.ok(top);
  assert.equal(top.priority, 0);
  assert.equal(top.attempt, 1);
  assert.equal(top.release.name, "Ray Gunn 2026 2160p HDR10");
  assert.equal(top.release.origin, "1337x");
  assert.equal(top.release.infoHash, hash("a"));
  assert.equal(top.decision.outcome, "review");
  assert.ok(top.decision.reasons.includes("needs authorized file manifest"));
  assert.ok(top.decision.reasons.includes("verify audio, video and both subtitles"));
  assert.equal(top.release.grant, undefined);

  // Stronger competing listings rank below the top HDR candidate, duplicate hashes collapse,
  // and wrong year, wrong title, trailer and CAM listings are stored as rejected.
  const reviews = rows
    .filter((row) => !row.rejected && row.decision.outcome === "review")
    .sort((a, b) => a.priority - b.priority);
  assert.deepEqual(
    reviews.map((row) => row.release.name),
    [
      "Ray Gunn 2026 2160p HDR10",
      "Ray Gunn 2026 2160p SDR",
      "Ray Gunn 2026 1080p WEB-DL",
      "Ray Gunn 2026 720p",
    ],
  );
  assert.equal(rows.filter((row) => row.release.infoHash === hash("b")).length, 1);
  assert.equal(
    rows.find((row) => row.release.infoHash === hash("b"))?.release.ref,
    "7:web-dl",
  );
  for (const name of [
    "Ray Gunn 1952 1080p",
    "Ray Gun Virus 1966 1080p",
    "Ray Gunn 2026 trailer 2160p HDR10",
    "Ray Gunn 2026 1080p CAMRip",
  ]) {
    const rejected = rows.find((row) => row.release.name === name);
    assert.ok(rejected);
    assert.equal(rejected.decision.outcome, "reject");
    assert.ok(rejected.priority > top.priority);
  }
  assert.ok(rows.every((row) => row.release.grant === undefined));
  assert.ok(rows.every((row) => row.decision.outcome !== "eligible"));

  // Discovery only: no auto-transfer, manifest, publication or actor mix-up.
  assert.deepEqual(transportCalls, []);
  assert.equal(state.acquisitionSteps.length, 0);
  assert.equal(state.sources.length, 0);
  assert.deepEqual(
    [...state.assets.values()].map((row) => row.state),
    ["needs_source"],
  );
  assert.equal(state.searchLog.filter((row) => row.code === "QUERY").length, 2);
  assert.equal(state.searchLog.filter((row) => row.code === "REVIEW").length, 1);
  assert.equal(state.searchAlerts.length, 1);
  assert.match(state.searchAlerts[0].body, /Ray Gunn 2026 2160p HDR10/);

  const actorList = await requests.handle("telegram:42", "tg-searches-42", "/searches");
  assert.match(actorList.text, /Ray Gunn · review · .*old · Ray Gunn 2026 2160p HDR10/);
  assert.match(actorList.text, /\/reject [0-9a-f]{8} [0-9a-f]{12}/);
  assert.match(actorList.text, /\/results [0-9a-f]{8}/);
  const otherList = await requests.handle("telegram:99", "tg-searches-99", "/searches");
  assert.equal(otherList.text, "No searches yet.");
  const otherCancel = await requests.handle(
    "telegram:99",
    "tg-cancel-99",
    `/cancel ${requestId}`,
  );
  assert.equal(otherCancel.text, "Use a unique request ID from /searches.");
  assert.equal(state.searches.get(requestId)?.phase, "review");

  // Force redelivery of the same search: every discovery upsert is idempotent.
  search.due = new Date(Date.now() - 1000);
  await searches.run(requestId);
  assert.equal(collectCalls, 2);
  assert.equal(state.discoveries.size, 8);
  assert.equal(state.discoveryInserts, 8);
  assert.equal(state.discoveryUpdates, 8);
  assert.equal(state.searches.get(requestId)?.phase, "review");
  assert.equal(state.searches.get(requestId)?.attempt, 2);
  assert.equal(state.searches.get(requestId)?.enabled, false);
  assert.equal(state.discoveries.get(`${requestId}|${topKey}`)?.priority, 0);
  assert.equal(state.searchAlerts.length, 1);
  assert.equal(state.searchLog.filter((row) => row.code === "REVIEW").length, 1);
  assert.equal(state.searchLog.filter((row) => row.code === "QUERY").length, 2);
  assert.deepEqual(transportCalls, []);
  assert.equal(state.acquisitionSteps.length, 0);
  assert.equal(state.sources.length, 0);
  assert.equal(state.requests.length, 1);
  assert.equal(state.searches.size, 1);
  assert.equal(state.assets.size, 1);

  const replayAfterRun = await requests.handle("telegram:42", "tg-yes", "yes");
  assert.deepEqual(replayAfterRun, confirmed);
  assert.equal(state.requests.length, 1);
  assert.equal(state.searches.size, 1);
  assert.equal(state.assets.size, 1);
  assert.deepEqual(providerQueries, ["raygun"]);
});
