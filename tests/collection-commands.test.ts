import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { catalog, normalize, resolve, type Title } from "../packages/core/catalog";
import { collectionLimits, collectionUsage } from "../packages/core/collection-commands";
import { command, control } from "../packages/core/controls";
import { Requests, type Reply } from "../packages/core/requests";
import type { Hit } from "../packages/core/selection";
import type { State } from "../packages/core/state";

type RequestRow = { id: string; actor: string; title: string; season: number; units: number[] };
type FollowRow = {
  actor: string;
  title: string;
  season: number;
  requested: number[];
  downloaded: number[];
  watched: number[];
};
type SearchRow = { request: string; attempt: number; changed: number; phase: string };
type DiscoveryRow = {
  request: string;
  key: string;
  release: unknown;
  decision: { outcome?: string } | null;
  attempt: number;
  priority: number;
  rejected: boolean;
};
type AssetRow = {
  id: string;
  title: string;
  season: number;
  unit: number;
  state: string;
  bytes?: string | number | null;
  covered_by?: string | null;
};
type SourceRow = {
  asset: string;
  source_name: string;
  edition_id?: string | null;
  volume_number?: number | null;
};
type StepRow = { asset: string; request: string; state: string };
type PostTransferRow = { asset: string; request: string; state: string; error?: string | null };
type EditionRow = {
  title: string;
  id: string;
  format: string;
  language: string;
  quality: number;
  volume_number?: number | null;
  first_unit: number;
  last_unit: number;
  released: string;
};

const PRIVATE_SOURCE = "PRIVATE_SOURCE_TOKEN_9f3";
const PRIVATE_REF = "PRIVATE_REF_TOKEN_9f3";
const PRIVATE_HASH = "PRIVATE_HASH_TOKEN_9f3";

// In-memory PostgreSQL stand-in for collection command tests. Only synthetic
// rows are stored and no network, filesystem or live service is touched.
class MemoryState {
  readonly titles = new Map<string, Title>(catalog.map((entry) => [entry.id, structuredClone(entry)]));
  readonly conversations = new Map<string, Record<string, unknown>>();
  readonly messages = new Map<string, Reply>();
  readonly requests: RequestRow[] = [];
  readonly follows: FollowRow[] = [];
  readonly searches = new Map<string, SearchRow>();
  readonly discoveries: DiscoveryRow[] = [];
  readonly assets: AssetRow[] = [];
  readonly sources: SourceRow[] = [];
  readonly steps: StepRow[] = [];
  readonly postTransfers: PostTransferRow[] = [];
  readonly editions: EditionRow[] = [];
  readonly progress: { actor: string; title: string; season: number; unit: number; position: number; completed: boolean }[] = [];
  readonly readingOrder: { title: string; unit: number; edition: string }[] = [];
  readonly statements: { sql: string; params: unknown[] }[] = [];
  readonly pool = {
    query: (sql: string, params: unknown[] = []) => this.query(sql, params),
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

  domainSnapshot() {
    return JSON.stringify(
      structuredClone({
        titles: [...this.titles.entries()],
        requests: this.requests,
        follows: this.follows,
        searches: [...this.searches.entries()],
        discoveries: this.discoveries,
        assets: this.assets,
        sources: this.sources,
        steps: this.steps,
        postTransfers: this.postTransfers,
        editions: this.editions,
        progress: this.progress,
        readingOrder: this.readingOrder,
      }),
    );
  }

  domainStatements() {
    return this.statements.filter((entry) => !/conversations|messages/i.test(entry.sql));
  }

  addRequest(actor: string, title: string, season: number, units: number[]) {
    const id = crypto.randomUUID();
    this.requests.push({ id, actor, title, season, units });
    return id;
  }

  addFollow(
    actor: string,
    title: string,
    season: number,
    requested: number[],
    downloaded: number[] = [],
    watched: number[] = [],
  ) {
    this.follows.push({ actor, title, season, requested, downloaded, watched });
  }

  addSearch(request: string, attempt = 1, changed = 1) {
    const row = { request, attempt, changed, phase: "review" };
    this.searches.set(request, row);
    return row;
  }

  addDiscovery(
    request: string,
    key: string,
    release: unknown,
    decision: { outcome?: string } | null,
    priority = 0,
    extra: { attempt?: number; rejected?: boolean } = {},
  ) {
    this.discoveries.push({
      request,
      key,
      release,
      decision,
      attempt: extra.attempt ?? 1,
      priority,
      rejected: extra.rejected ?? false,
    });
  }

  addAsset(row: Omit<AssetRow, "id"> & { id?: string }) {
    const asset = { ...row, id: row.id ?? crypto.randomUUID() };
    this.assets.push(asset);
    return asset;
  }

  addSource(asset: string, source_name: string, edition_id?: string, volume_number?: number) {
    this.sources.push({
      asset,
      source_name,
      ...(edition_id ? { edition_id } : {}),
      ...(volume_number ? { volume_number } : {}),
    });
  }

  addStep(asset: string, request: string, state: string) {
    this.steps.push({ asset, request, state });
  }

  addPostTransfer(asset: string, request: string, state: string, error?: string) {
    this.postTransfers.push({ asset, request, state, ...(error ? { error } : {}) });
  }

  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }

  private async query(sqlText: string, params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const lower = sql.toLowerCase();
    const p = params;
    this.statements.push({ sql, params: [...p] });
    if (lower.startsWith("insert into conversations")) {
      const actor = String(p[0]);
      if (!this.conversations.has(actor)) this.conversations.set(actor, {});
      return this.ok([], 0);
    }
    if (lower.startsWith("select context from conversations")) {
      return this.ok([{ context: structuredClone(this.conversations.get(String(p[0])) ?? {}) }]);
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
    if (lower.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(p[0]));
      return title && !title.retired ? this.ok([{ data: title }]) : this.ok([], 0);
    }
    if (lower.startsWith("select t.data from titles t join")) {
      const needle = String(p[0]);
      const rows = [...this.titles.values()]
        .filter((title) => !title.retired)
        .flatMap((title) => {
          const names = [title.name, ...title.aliases].map(normalize);
          return names.includes(needle) ? [{ title }] : [];
        })
        .sort((a, b) => a.title.id.localeCompare(b.title.id))
        .slice(0, 20)
        .map(({ title }) => ({ data: title }));
      return this.ok(rows);
    }
    if (lower.startsWith("select a.unit,a.state,a.bytes,s.source_name,s.edition_id")) {
      const actor = String(p[0]);
      const title = String(p[1]);
      const season = Number(p[2]);
      const limit = Number(p[3]);
      const ownedRequest = (requestId: string) =>
        this.requests.some(
          (request) =>
            request.id === requestId &&
            request.actor === actor &&
            request.title === title &&
            request.season === season,
        );
      const parentOf = (asset: AssetRow) =>
        asset.covered_by
          ? this.assets.find(
              (entry) =>
                entry.id === asset.covered_by &&
                entry.title === asset.title &&
                entry.season === asset.season,
            )
          : undefined;
      const followed = (unit: number) =>
        this.follows.some(
          (follow) =>
            follow.actor === actor &&
            follow.title === title &&
            follow.season === season &&
            (follow.requested.includes(unit) ||
              follow.downloaded.includes(unit) ||
              follow.watched.includes(unit)),
        );
      const requested = (unit: number) =>
        this.requests.some(
          (request) =>
            request.actor === actor &&
            request.title === title &&
            request.season === season &&
            request.units.includes(unit),
        );
      const direct = (asset: AssetRow) => requested(asset.unit) || followed(asset.unit);
      const rows = this.assets
        .filter((asset) => {
          if (asset.title !== title || asset.season !== season) return false;
          const parent = parentOf(asset);
          return (
            direct(asset) ||
            (!!parent && (requested(parent.unit) || followed(parent.unit)))
          );
        })
        .sort((a, b) => a.unit - b.unit)
        .slice(0, limit)
        .map((asset) => {
          const parent = parentOf(asset);
          const source = this.sources.find(
            (entry) => entry.asset === (parent?.id ?? asset.id),
          );
          const step = this.steps.find(
            (entry) => entry.asset === asset.id && ownedRequest(entry.request),
          );
          const post = this.postTransfers.find(
            (entry) => entry.asset === asset.id && ownedRequest(entry.request),
          );
          return {
            unit: asset.unit,
            state: asset.state,
            bytes: asset.bytes ?? null,
            source_name: source?.source_name ?? null,
            edition_id: source?.edition_id ?? null,
            volume_number: source?.volume_number ?? null,
            covered_by: !!asset.covered_by,
            parent_state: parent?.state ?? null,
            step_state: step?.state ?? null,
            post_state: post?.state ?? null,
            post_error: post?.error ?? null,
            direct_owned: direct(asset),
          };
        });
      return this.ok(rows);
    }
    if (lower.startsWith("select d.release from discoveries d")) {
      const actor = String(p[0]);
      const title = String(p[1]);
      const season = Number(p[2]);
      const limit = Number(p[3]);
      const scoped = /r\.actor=\$1/.test(sql);
      const rows = this.discoveries
        .flatMap((discovery) => {
          const search = this.searches.get(discovery.request);
          const request = this.requests.find((entry) => entry.id === discovery.request);
          if (!search || !request) return [];
          if (scoped && request.actor !== actor) return [];
          if (request.title !== title || request.season !== season) return [];
          if (discovery.attempt !== search.attempt) return [];
          if (discovery.rejected) return [];
          if ((discovery.decision?.outcome ?? "") === "reject") return [];
          return [{ changed: search.changed, discovery }];
        })
        .sort(
          (a, b) =>
            b.changed - a.changed ||
            a.discovery.priority - b.discovery.priority ||
            a.discovery.key.localeCompare(b.discovery.key),
        )
        .slice(0, limit)
        .map(({ discovery }) => ({ release: discovery.release }));
      return this.ok(rows);
    }
    if (lower.startsWith("select id,format,language,quality,volume_number as volume")) {
      const title = String(p[0]);
      const limit = Number(p[1]);
      const rows = this.editions
        .filter((edition) => edition.title === title)
        .sort((a, b) => a.first_unit - b.first_unit || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((edition) => ({
          id: edition.id,
          format: edition.format,
          language: edition.language,
          quality: edition.quality,
          volume: edition.volume_number ?? null,
          start: edition.first_unit,
          finish: edition.last_unit,
          released: edition.released,
        }));
      return this.ok(rows);
    }
    throw Error("unexpected sql: " + sql);
  }
}

const hit = (name: string, ref: string, extra: Partial<Hit> = {}): Hit => ({
  provider: "prowlarr",
  origin: "1337x",
  ref: PRIVATE_REF + ":" + ref,
  name,
  seeds: 12,
  ...extra,
});

function seedTv(state: MemoryState, actor: string) {
  const request = state.addRequest(actor, "demo-tv", 2, [1]);
  state.addFollow(actor, "demo-tv", 2, [2]);
  state.addSearch(request, 1, 20);
  const available = state.addAsset({
    title: "demo-tv",
    season: 2,
    unit: 1,
    state: "available",
    bytes: "5000000000",
  });
  state.addSource(available.id, PRIVATE_SOURCE + "/Harbor Lights S02E01 720p WEB-DL.mkv");
  state.addAsset({
    title: "demo-tv",
    season: 2,
    unit: 2,
    state: "running",
    bytes: "1234567",
  });
  state.addDiscovery(
    request,
    "111111111111",
    hit("Harbor Lights S02E01 2160p HDR10 BluRay", "upgrade", {
      infoHash: PRIVATE_HASH + "a",
      bytes: 20 * 1024 ** 3,
      description: "Video Bitrate: 18 Mbps",
    }),
    { outcome: "review" },
    0,
  );
  state.addDiscovery(
    request,
    "333333333333",
    hit("Harbor Lights S02E03 1080p WEB-DL", "missing", {
      infoHash: PRIVATE_HASH + "b",
      bytes: 4 * 1024 ** 3,
    }),
    { outcome: "review" },
    1,
  );
  state.addDiscovery(
    request,
    "444444444444",
    hit("Harbor Lights S02E04 1080p WEB-DL", "rejected", {
      infoHash: PRIVATE_HASH + "c",
    }),
    { outcome: "review" },
    2,
    { rejected: true },
  );
}

test("local and Telegram collection commands are bounded, advisory and leak no private metadata", async () => {
  const state = new MemoryState();
  seedTv(state, "local");
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const local = await requests.handle(
    "local",
    "local-collection-1",
    "/collection Harbor Lights season 2",
  );
  assert.match(local.text, /Harbor Lights \(2026, tv\) · season 2 · advisory only/);
  assert.match(
    local.text,
    /Read-only advice only: no download, approval, replacement or deletion is started/,
  );
  assert.match(local.text, /Desired 1-4 · installed 1 · pending 2 · missing 3-4/);
  assert.match(
    local.text,
    /Upgrade unit 1: installed Harbor Lights S02E01 720p WEB-DL\.mkv · quality \d+ candidate Harbor Lights S02E01 2160p HDR10 BluRay · key [a-f0-9]{12} · review · quality \d+/,
  );
  assert.match(local.text, /no automatic replacement/);
  assert.match(local.text, /existing media and progress are preserved/);
  assert.match(local.text, /candidate Harbor Lights S02E03 1080p WEB-DL/);
  assert.match(local.text, /Verify permissions and authorization before acquisition/);
  assert.match(local.text, /Missing unit 4:/);
  assert.match(local.text, /no compatible candidate/);
  assert.match(local.text, /Reviewed 2 stored candidate\(s\): 2 rejected or incompatible/);
  assert.match(local.text, /Unit 2 is already pending; no duplicate recommendation/);
  assert.ok(!/Upgrade unit 2|Missing unit 2/.test(local.text));
  for (const marker of [PRIVATE_SOURCE, PRIVATE_REF, PRIVATE_HASH])
    assert.ok(!local.text.includes(marker), "private metadata must not appear in advice");
  assert.equal(state.domainSnapshot(), before, "local command must not mutate domain data");
  assert.ok(
    state.domainStatements().every((entry) => /^select /i.test(entry.sql)),
    "collection-related queries must be read-only SELECTs",
  );
  const ownedSql = state.statements.find((entry) => /from assets a/i.test(entry.sql))?.sql ?? "";
  assert.match(ownedSql, /r\.actor=\$1/);
  assert.match(ownedSql, /f\.actor=\$1/);
  assert.match(ownedSql, /a\.title=\$2 and a\.season=\$3/);
  assert.match(ownedSql, /limit \$4/);
  const discoverySql =
    state.statements.find((entry) => /from discoveries d/i.test(entry.sql))?.sql ?? "";
  assert.match(discoverySql, /r\.actor=\$1 and r\.title=\$2 and r\.season=\$3/);
  assert.match(discoverySql, /d\.attempt=s\.attempt/);
  assert.match(discoverySql, /not d\.rejected/);
  assert.match(discoverySql, /limit \$4/);

  // Telegram entry path uses the same read-only command with its own actor scope.
  const telegramState = new MemoryState();
  seedTv(telegramState, "telegram:42");
  const telegramBefore = telegramState.domainSnapshot();
  const telegram = new Requests(telegramState as unknown as State);
  const reply = await telegram.handle("telegram:42", "tg-collection-1", "/collection demo-tv season 2");
  assert.match(reply.text, /Upgrade unit 1:/);
  assert.match(reply.text, /Missing unit 3: candidate Harbor Lights S02E03 1080p WEB-DL/);
  assert.ok(!reply.text.includes(PRIVATE_SOURCE));
  assert.equal(telegramState.domainSnapshot(), telegramBefore);
  assert.ok(telegramState.domainStatements().every((entry) => /^select /i.test(entry.sql)));
  const replay = await telegram.handle("telegram:42", "tg-collection-1", "/collection demo-tv season 2");
  assert.deepEqual(replay, reply);
  assert.equal(telegramState.domainSnapshot(), telegramBefore);
});

test("collection commands isolate actors, follows and discoveries across local and Telegram", async () => {
  const state = new MemoryState();
  seedTv(state, "telegram:42");
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const otherTelegram = await requests.handle(
    "telegram:99",
    "tg-other-1",
    "/collection Harbor Lights season 2",
  );
  assert.match(otherTelegram.text, /Desired 1-4 · installed none · pending none · missing 1-4/);
  assert.ok(!otherTelegram.text.includes("Harbor Lights S02E03"));
  assert.ok(!/Upgrade unit/.test(otherTelegram.text));
  assert.ok(!/key [a-f0-9]{12}/.test(otherTelegram.text));
  for (const marker of [PRIVATE_SOURCE, PRIVATE_REF, PRIVATE_HASH])
    assert.ok(!otherTelegram.text.includes(marker));
  const ownedQuery = state.statements.findLast((entry) => /from assets a/i.test(entry.sql));
  assert.equal(ownedQuery?.params[0], "telegram:99");
  const discoveryQuery = state.statements.findLast((entry) => /from discoveries d/i.test(entry.sql));
  assert.equal(discoveryQuery?.params[0], "telegram:99");
  const otherLocal = await requests.handle("local", "local-other-1", "/collection demo-tv season 2");
  assert.match(otherLocal.text, /installed none · pending none · missing 1-4/);
  assert.ok(!otherLocal.text.includes("Harbor Lights S02E03"));
  assert.equal(state.domainSnapshot(), before);
});

test("edition advice distinguishes upgrade reasons and unknown installed evidence", async () => {
  const state = new MemoryState();
  const request = state.addRequest("local", "demo-manga", 1, [1, 3]);
  state.addSearch(request, 1, 10);
  const volume = state.addAsset({
    title: "demo-manga",
    season: 1,
    unit: 1,
    state: "available",
    bytes: "7000000",
  });
  state.addSource(volume.id, PRIVATE_SOURCE + "/Paper Comet v1.cbz", "v1");
  state.addAsset({
    title: "demo-manga",
    season: 1,
    unit: 3,
    state: "available",
    bytes: "7100000",
  });
  state.editions.push(
    {
      title: "demo-manga",
      id: "c1",
      format: "chapter",
      language: "en",
      quality: 65,
      volume_number: null,
      first_unit: 1,
      last_unit: 1,
      released: "2020-01-01",
    },
    {
      title: "demo-manga",
      id: "v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 3,
      released: "2021-01-01",
    },
    {
      title: "demo-manga",
      id: "v1-deluxe",
      format: "volume",
      language: "en",
      quality: 95,
      volume_number: 1,
      first_unit: 1,
      last_unit: 3,
      released: "2022-01-01",
    },
  );
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const reply = await requests.handle("local", "edition-1", "/collection demo-manga");
  assert.match(reply.text, /Paper Comet \(2026, manga\) · season 1 · advisory only/);
  assert.match(reply.text, /Edition upgrade unit 1: .*v1-deluxe.*quality 95.*installed quality 80/);
  assert.match(reply.text, /existing files and reading progress are preserved/);
  assert.match(reply.text, /Edition missing unit 2: eligible edition v1-deluxe \(quality 95\)/);
  assert.match(reply.text, /Edition review unit 3: Installed quality for unit 3 is unknown/);
  assert.match(reply.text, /Unit 3: installed quality metadata is missing; upgrade not recommended/);
  assert.ok(!reply.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
  const editionSql = state.statements.find((entry) => /from editions where title=\$1/i.test(entry.sql));
  assert.ok(editionSql);
  assert.deepEqual(editionSql?.params, ["demo-manga", collectionLimits.editions]);
});

test("collection advice reports evidence gaps and ignores unusable stored discoveries", async () => {
  const state = new MemoryState();
  const request = state.addRequest("local", "demo-tv", 2, [1]);
  state.addSearch(request, 1, 10);
  state.addAsset({
    title: "demo-tv",
    season: 2,
    unit: 1,
    state: "available",
    bytes: "4000000000",
  });
  state.addDiscovery(request, "000-malformed", null, { outcome: "review" }, -1);
  const candidate = hit("Harbor Lights S02E03 1080p WEB-DL", "valid", {
    infoHash: PRIVATE_HASH + "d",
    bytes: 4 * 1024 ** 3,
  });
  for (let index = 0; index < collectionLimits.discoveries; index++)
    state.addDiscovery(
      request,
      "candidate-" + String(index).padStart(4, "0"),
      candidate,
      { outcome: "review" },
      index,
    );
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const reply = await requests.handle("local", "gap-1", "/collection demo-tv season 2");
  assert.match(reply.text, /Unit 1: installed quality metadata is missing; upgrade not recommended/);
  assert.ok(!/Upgrade unit 1/.test(reply.text));
  assert.match(reply.text, /stored discovery candidate\(s\) had unusable metadata and were ignored/);
  assert.match(reply.text, /Candidate inspection was limited to the first 80 stored discoveries/);
  assert.match(reply.text, /Missing unit 3: candidate Harbor Lights S02E03 1080p WEB-DL/);
  assert.match(reply.text, /Missing unit 4:/);
  assert.ok(reply.text.length <= collectionLimits.outputChars);
  assert.equal(state.domainSnapshot(), before);
  const discoveryQuery = state.statements.findLast((entry) => /from discoveries d/i.test(entry.sql));
  assert.equal(discoveryQuery?.params[3], collectionLimits.discoveries);
});

test("collection input validation rejects malformed commands and ambiguous titles without writes", async () => {
  const state = new MemoryState();
  state.titles.set("retired-title", {
    id: "retired-title",
    name: "Retired Title",
    year: 2020,
    kind: "movie",
    aliases: [],
    retired: true,
  });
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  for (const input of [
    "/collection",
    "/collection   ",
    "/collection demo-tv season 0",
    "/collection demo-tv season 201",
    "/collection demo-tv season abc",
    "/collection demo-tv season 2 extra",
    "/collection demo-tv\nseason 2",
    "/collection " + "x".repeat(collectionLimits.titleQuery + 1),
  ]) {
    const reply = await requests.handle("local", crypto.randomUUID(), input);
    assert.equal(reply.text, collectionUsage, input);
  }
  assert.equal(
    await control(state.pool as unknown as PoolClient, "", "/collection demo-tv"),
    "Collection advice unavailable.",
  );
  assert.equal(
    await control(state.pool as unknown as PoolClient, "local", "/collection " + "x".repeat(600)),
    collectionUsage,
  );
  const missing = await requests.handle("local", "missing-1", "/collection does-not-exist");
  assert.match(missing.text, /No matching catalog title/);
  const retired = await requests.handle("local", "retired-1", "/collection retired-title");
  assert.match(retired.text, /No matching catalog title/);
  const season = await requests.handle("local", "season-1", "/collection demo-tv season 3");
  assert.match(
    season.text,
    /Season 3 is not listed for Harbor Lights \(2026, tv\)\. Available seasons: 1-2\./,
  );
  const ambiguous = await requests.handle("local", "ambiguous-1", "/collection Transformers");
  assert.match(ambiguous.text, /Multiple catalog titles match/);
  assert.match(ambiguous.text, /tmdb:1858/);
  assert.match(ambiguous.text, /tmdb:1857/);
  assert.ok(command.test("/collection Harbor Lights"));
  assert.ok(command.test("/collection"));
  assert.ok(!command.test("/collectionx Harbor Lights"));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
});

test("collection advice handles season words, empty seasons, held units and malformed edition dates", async () => {
  const state = new MemoryState();
  state.titles.set("season-title", {
    id: "season-title",
    name: "A Season to Remember",
    year: 2026,
    kind: "movie",
    aliases: [],
  });
  state.titles.set("empty-seasons", {
    id: "empty-seasons",
    name: "Empty Seasons",
    year: 2026,
    kind: "tv",
    aliases: [],
    seasons: [],
  });
  state.titles.set("held-show", {
    id: "held-show",
    name: "Held Show",
    year: 2026,
    kind: "tv",
    aliases: [],
    seasons: [{ released: 2 }],
  });
  const heldRequest = state.addRequest("local", "held-show", 1, [1]);
  state.addSearch(heldRequest, 1, 10);
  state.addAsset({
    title: "held-show",
    season: 1,
    unit: 1,
    state: "held",
    bytes: "1000",
  });
  const mangaRequest = state.addRequest("local", "demo-manga", 1, [1]);
  state.addSearch(mangaRequest, 1, 10);
  const mangaVolume = state.addAsset({
    title: "demo-manga",
    season: 1,
    unit: 1,
    state: "available",
    bytes: "7000000",
  });
  state.addSource(mangaVolume.id, "synthetic/Paper Comet v1.cbz", "v1");
  state.editions.push(
    {
      title: "demo-manga",
      id: "v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 1,
      released: "2021-01-01",
    },
    {
      title: "demo-manga",
      id: "bad-date",
      format: "volume",
      language: "en",
      quality: 99,
      volume_number: 2,
      first_unit: 2,
      last_unit: 2,
      released: "2020-13-99",
    },
  );
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const seasonal = await requests.handle("local", "season-word-1", "/collection A Season to Remember");
  assert.match(seasonal.text, /A Season to Remember \(2026, movie\) · season 1 · advisory only/);
  assert.match(seasonal.text, /Missing unit 1:/);
  const empty = await requests.handle("local", "empty-seasons-1", "/collection Empty Seasons");
  assert.match(empty.text, /Empty Seasons \(2026, tv\) has no listed seasons/);
  assert.ok(!/Available seasons: 1-0/.test(empty.text));
  const held = await requests.handle("local", "held-unit-1", "/collection Held Show");
  assert.match(
    held.text,
    /Desired 1-2 · installed none · pending 1 · missing 2/,
  );
  assert.match(
    held.text,
    /Unit 1 is already pending; no duplicate recommendation\. Current state: held\. Resolve the hold before retrying\./,
  );
  assert.match(held.text, /Missing unit 2:/);
  const dated = await requests.handle("local", "bad-date-1", "/collection Paper Comet");
  assert.match(dated.text, /1 stored edition row\(s\) had unusable metadata and were ignored/);
  assert.ok(!dated.text.includes("bad-date"));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
});

test("collection reports owner-scoped staged held movie state without marking it missing or leaking to another actor", async () => {
  const state = new MemoryState();
  const owner = "telegram:42";
  const other = "telegram:99";
  const ownerRequest = state.addRequest(owner, "tmdb:1858", 1, [1]);
  state.addSearch(ownerRequest, 1, 10);
  const otherRequest = state.addRequest(other, "tmdb:1858", 1, [1]);
  state.addSearch(otherRequest, 1, 10);
  const asset = state.addAsset({
    title: "tmdb:1858",
    season: 1,
    unit: 1,
    state: "needs_source",
    bytes: "0",
  });
  state.addStep(asset.id, ownerRequest, "prestaged");
  state.addPostTransfer(asset.id, ownerRequest, "held", "RIGHTS_REVIEW");
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const ownerReply = await requests.handle(owner, "held-movie-1", "/collection tmdb:1858");
  assert.match(ownerReply.text, /Transformers \(2007, movie\) · season 1 · advisory only/);
  assert.match(ownerReply.text, /Desired 1 · installed none · pending 1 · missing none/);
  assert.match(ownerReply.text, /No missing-unit or upgrade recommendations/);
  assert.ok(!/Missing unit 1/.test(ownerReply.text));
  assert.ok(!/no compatible candidate/.test(ownerReply.text));
  assert.match(ownerReply.text, /Unit 1 is already pending; no duplicate recommendation/);
  assert.match(
    ownerReply.text,
    /Transfer staged\/completed: acquisition step prestaged; post-transfer held/,
  );
  assert.match(ownerReply.text, /Hold reason: RIGHTS_REVIEW/);
  assert.match(ownerReply.text, /Not missing; resolve the hold before retrying/);
  const ownedSql = state.statements.find((entry) => /from assets a/i.test(entry.sql))?.sql ?? "";
  assert.match(
    ownedSql,
    /left join acquisition_steps st on st\.asset=a\.id and exists \(select 1 from searches se join requests sr on sr\.id=se\.request where se\.request=st\.request and sr\.actor=\$1 and sr\.title=a\.title and sr\.season=a\.season\)/,
  );
  assert.match(
    ownedSql,
    /left join post_transfers pt on pt\.asset=a\.id and exists \(select 1 from searches se join requests pr on pr\.id=se\.request where se\.request=pt\.request and pr\.actor=\$1 and pr\.title=a\.title and pr\.season=a\.season\)/,
  );
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));

  const otherReply = await requests.handle(other, "held-movie-other-1", "/collection tmdb:1858");
  assert.match(otherReply.text, /Desired 1 · installed none · pending none · missing 1/);
  assert.match(otherReply.text, /Missing unit 1:/);
  assert.ok(
    !/prestaged|RIGHTS_REVIEW|post-transfer held|Transfer staged|already pending/.test(otherReply.text),
  );
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
});

test("collection advice shows installed sparse issues with unknown counts and excludes future editions per actor", async () => {
  const state = new MemoryState();
  const owner = "telegram:42";
  const other = "telegram:99";
  const ownerRequest = state.addRequest(owner, "absolute", 1, [1]);
  const otherRequest = state.addRequest(other, "absolute", 1, [25]);
  state.addSearch(ownerRequest, 1, 10);
  state.addSearch(otherRequest, 1, 10);
  const installedOne = state.addAsset({
    title: "absolute",
    season: 1,
    unit: 1,
    state: "available",
    bytes: "45000000",
  });
  state.addSource(installedOne.id, PRIVATE_SOURCE + "/Absolute Batman 001.cbz", "abs-1");
  const otherInstalled = state.addAsset({
    title: "absolute",
    season: 1,
    unit: 25,
    state: "available",
    bytes: "46000000",
  });
  state.addSource(otherInstalled.id, PRIVATE_SOURCE + "/Absolute Batman 025.cbz", "abs-25");
  state.progress.push({
    actor: owner,
    title: "absolute",
    season: 1,
    unit: 1,
    position: 3,
    completed: false,
  });
  state.readingOrder.push({ title: "absolute", unit: 1, edition: "abs-1" });
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);

  const missingMetadata = await requests.handle(owner, "absolute-no-editions-1", "/collection Absolute Batman");
  assert.match(missingMetadata.text, /Absolute Batman \(2024, comic\) · season 1 · advisory only/);
  assert.match(
    missingMetadata.text,
    /Desired none · installed 1 · pending none · missing none/,
  );
  assert.match(missingMetadata.text, /Release coverage has an unknown total/);
  assert.match(missingMetadata.text, /installed issues are not counted as validated releases/);
  assert.ok(!/No released units are listed/.test(missingMetadata.text));
  assert.ok(!/Missing unit/.test(missingMetadata.text));
  assert.ok(!missingMetadata.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
  const ownedQuery = state.statements.find((entry) => /from assets a/i.test(entry.sql));
  assert.equal(ownedQuery?.params[0], owner);
  assert.equal(ownedQuery?.params[3], collectionLimits.owned);

  state.editions.push(
    {
      title: "absolute",
      id: "abs-1",
      format: "issue",
      language: "en",
      quality: 80,
      volume_number: null,
      first_unit: 1,
      last_unit: 1,
      released: "2024-10-09",
    },
    {
      title: "absolute",
      id: "abs-25",
      format: "issue",
      language: "en",
      quality: 80,
      volume_number: null,
      first_unit: 25,
      last_unit: 25,
      released: "2025-01-01",
    },
    {
      title: "absolute",
      id: "abs-2-future",
      format: "issue",
      language: "en",
      quality: 99,
      volume_number: null,
      first_unit: 2,
      last_unit: 2,
      released: "2999-01-01",
    },
    {
      title: "absolute",
      id: "abs-24-annual",
      format: "annual",
      language: "en",
      quality: 99,
      volume_number: null,
      first_unit: 24,
      last_unit: 24,
      released: "2025-01-01",
    },
  );
  const beforeEditions = state.domainSnapshot();
  const sparse = await requests.handle(owner, "absolute-sparse-1", "/collection Absolute Batman");
  assert.match(sparse.text, /Desired 1,25 · installed 1 · pending none · missing 25/);
  assert.match(sparse.text, /Edition missing unit 25: eligible edition abs-25 \(quality 80\).*units 25 for review/);
  assert.match(sparse.text, /Release coverage has an unknown total/);
  assert.ok(!/missing 2\b|missing 2-24|2-24/.test(sparse.text));
  assert.ok(!/Missing unit 2(?:-|:|\b)/.test(sparse.text));
  assert.ok(!sparse.text.includes("abs-2-future"));
  assert.ok(!sparse.text.includes("abs-24-annual"));
  assert.ok(!sparse.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), beforeEditions);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
  const editionQuery = state.statements.findLast((entry) =>
    /from editions where title=\$1/i.test(entry.sql),
  );
  assert.deepEqual(editionQuery?.params, ["absolute", collectionLimits.editions]);

  const isolated = await requests.handle(other, "absolute-other-1", "/collection Absolute Batman");
  assert.match(isolated.text, /Desired 1,25 · installed 25 · pending none · missing 1/);
  assert.match(isolated.text, /Edition missing unit 1: eligible edition abs-1 \(quality 80\)/);
  assert.ok(!/Missing unit 2(?:-|:|\b)|2-24/.test(isolated.text));
  assert.ok(!isolated.text.includes("abs-2-future"));
  assert.ok(!isolated.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), beforeEditions);
  const latestOwnedQuery = state.statements.findLast((entry) => /from assets a/i.test(entry.sql));
  assert.equal(latestOwnedQuery?.params[0], other);
});

test("collection reports verified owner volume coverage, deduplicates advice and isolates actors", async () => {
  const state = new MemoryState();
  const owner = "telegram:42";
  const other = "telegram:99";
  const peer = "telegram:77";
  state.titles.set("spirit-ledger", {
    id: "spirit-ledger",
    name: "Spirit Ledger",
    year: 1990,
    kind: "manga",
    aliases: [],
    units: [1, 2, 3, 4, 5, 6, 7, 8],
    released: 8,
    volumesOnly: true,
    firstVolume: [1, 2, 3, 4, 5, 6, 7, 8],
  });
  const ownerRequest = state.addRequest(owner, "spirit-ledger", 1, [1, 2, 3]);
  state.addFollow(owner, "spirit-ledger", 1, [1, 2, 3], [1, 2, 3]);
  state.addSearch(ownerRequest, 1, 10);
  const peerRequest = state.addRequest(peer, "spirit-ledger", 1, [5]);
  state.addSearch(peerRequest, 1, 10);
  const parent = state.addAsset({
    title: "spirit-ledger",
    season: 1,
    unit: 1,
    state: "available",
    bytes: "50000000",
  });
  for (let unit = 2; unit <= 8; unit++)
    state.addAsset({
      title: "spirit-ledger",
      season: 1,
      unit,
      state: "available",
      bytes: "50000000",
      covered_by: parent.id,
    });
  state.addSource(parent.id, PRIVATE_SOURCE + "/Spirit Ledger v01.cbz", "viz-en-v01");
  state.editions.push(
    {
      title: "spirit-ledger",
      id: "viz-en-v01",
      format: "volume",
      language: "en",
      quality: 85,
      volume_number: 1,
      first_unit: 1,
      last_unit: 8,
      released: "2010-01-01",
    },
    {
      title: "spirit-ledger",
      id: "viz-en-v02",
      format: "volume",
      language: "en",
      quality: 95,
      volume_number: 2,
      first_unit: 9,
      last_unit: 16,
      released: "2012-01-01",
    },
  );
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);

  const ownerReply = await requests.handle(owner, "volume-owner-1", "/collection spirit-ledger");
  assert.match(ownerReply.text, /Spirit Ledger \(1990, manga\) · season 1 · advisory only/);
  assert.match(ownerReply.text, /Desired 1-8 · installed 1-8 · pending none · missing none/);
  assert.match(
    ownerReply.text,
    /Requested 1-3 · accessible volume coverage 1-8 \(adds 4-8\)\./,
  );
  assert.match(ownerReply.text, /No missing-unit or upgrade recommendations\./);
  assert.match(ownerReply.text, /Editions: missing 0 · upgrades 0 · review 0 · unchanged 8/);
  assert.ok(!/Missing unit|Edition missing|Edition upgrade/.test(ownerReply.text));
  assert.ok(!ownerReply.text.includes("viz-en-v02"));
  assert.ok(!ownerReply.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
  const ownedSql = state.statements.find((entry) => /from assets a/i.test(entry.sql))?.sql ?? "";
  assert.match(
    ownedSql,
    /left join assets p on p\.id=a\.covered_by and p\.title=a\.title and p\.season=a\.season/,
  );
  assert.match(ownedSql, /left join sources s on s\.asset=coalesce\(p\.id,a\.id\)/);
  assert.match(ownedSql, /p\.id is not null and p\.unit=any\(r\.units\)/);
  assert.match(ownedSql, /p\.id is not null and \(p\.unit=any\(f\.requested\)/);

  const otherReply = await requests.handle(other, "volume-other-1", "/collection spirit-ledger");
  assert.match(otherReply.text, /Desired 1-8 · installed none · pending none · missing 1-8/);
  assert.ok(!/Requested |accessible volume coverage/.test(otherReply.text));
  assert.ok(!otherReply.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), before);

  const peerReply = await requests.handle(peer, "volume-peer-1", "/collection spirit-ledger");
  assert.match(peerReply.text, /Desired 1-8 · installed 5 · pending none · missing 1-4,6-8/);
  assert.ok(!/Requested |accessible volume coverage/.test(peerReply.text));
  assert.ok(!peerReply.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
});

test("collection keeps sparse volume chapters sparse and never infers coverage from filenames or unrelated editions", async () => {
  const state = new MemoryState();
  const owner = "telegram:42";
  const sparseRequest = state.addRequest(owner, "sparse-manga", 1, [1]);
  state.addSearch(sparseRequest, 1, 10);
  state.titles.set("sparse-manga", {
    id: "sparse-manga",
    name: "Sparse Manga",
    year: 2020,
    kind: "manga",
    aliases: [],
    units: [1, 3],
    released: 2,
    volumesOnly: true,
  });
  const sparseParent = state.addAsset({
    title: "sparse-manga",
    season: 1,
    unit: 1,
    state: "available",
    bytes: "50000000",
  });
  state.addAsset({
    title: "sparse-manga",
    season: 1,
    unit: 3,
    state: "available",
    bytes: "50000000",
    covered_by: sparseParent.id,
  });
  state.addSource(sparseParent.id, PRIVATE_SOURCE + "/Sparse Manga v01.cbz", "sparse-v1");
  state.editions.push({
    title: "sparse-manga",
    id: "sparse-v1",
    format: "volume",
    language: "en",
    quality: 80,
    volume_number: 1,
    first_unit: 1,
    last_unit: 3,
    released: "2020-01-01",
  });

  const filenameRequest = state.addRequest(owner, "filename-manga", 1, [1, 2]);
  state.addSearch(filenameRequest, 1, 10);
  state.titles.set("filename-manga", {
    id: "filename-manga",
    name: "Filename Manga",
    year: 2020,
    kind: "manga",
    aliases: [],
    units: [1, 2, 3, 4],
    released: 4,
  });
  const filenameOne = state.addAsset({
    title: "filename-manga",
    season: 1,
    unit: 1,
    state: "available",
    bytes: "50000000",
  });
  state.addAsset({
    title: "filename-manga",
    season: 1,
    unit: 2,
    state: "available",
    bytes: "50000000",
  });
  state.addAsset({
    title: "filename-manga",
    season: 1,
    unit: 3,
    state: "available",
    bytes: "50000000",
  });
  state.addAsset({
    title: "filename-manga",
    season: 1,
    unit: 4,
    state: "available",
    bytes: "50000000",
  });
  state.addSource(filenameOne.id, PRIVATE_SOURCE + "/Filename Manga v01 1-4.cbz", "filename-v1");
  state.editions.push({
    title: "filename-manga",
    id: "filename-v1",
    format: "volume",
    language: "en",
    quality: 80,
    volume_number: 1,
    first_unit: 1,
    last_unit: 4,
    released: "2020-01-01",
  });

  const unrelatedRequest = state.addRequest(owner, "unrelated-manga", 1, [1]);
  state.addSearch(unrelatedRequest, 1, 10);
  state.titles.set("unrelated-manga", {
    id: "unrelated-manga",
    name: "Unrelated Manga",
    year: 2020,
    kind: "manga",
    aliases: [],
    units: [1, 2],
    released: 2,
  });
  const unrelatedParent = state.addAsset({
    title: "unrelated-manga",
    season: 1,
    unit: 1,
    state: "available",
    bytes: "50000000",
  });
  state.addAsset({
    title: "unrelated-manga",
    season: 1,
    unit: 2,
    state: "available",
    bytes: "50000000",
    covered_by: unrelatedParent.id,
  });
  state.addSource(unrelatedParent.id, PRIVATE_SOURCE + "/Unrelated Manga.cbz", "unrelated-v2");
  state.editions.push(
    {
      title: "unrelated-manga",
      id: "unrelated-v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 2,
      released: "2020-01-01",
    },
    {
      title: "unrelated-manga",
      id: "unrelated-v2",
      format: "volume",
      language: "en",
      quality: 99,
      volume_number: 2,
      first_unit: 3,
      last_unit: 4,
      released: "2021-01-01",
    },
  );
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);

  const sparse = await requests.handle(owner, "sparse-volume-1", "/collection sparse-manga");
  assert.match(sparse.text, /Desired 1,3 · installed 1,3 · pending none · missing none/);
  assert.match(
    sparse.text,
    /Requested 1 · accessible volume coverage 1,3 \(adds 3\)\./,
  );
  assert.match(sparse.text, /Editions: missing 0 · upgrades 0 · review 0 · unchanged 2/);
  assert.ok(!/Missing unit 2|Edition missing unit 2|Missing unit 3|Edition missing unit 3/.test(sparse.text));
  assert.ok(!sparse.text.includes(PRIVATE_SOURCE));

  const filename = await requests.handle(
    owner,
    "filename-volume-1",
    "/collection filename-manga",
  );
  assert.match(filename.text, /Desired 1-4 · installed 1-2 · pending none · missing 3-4/);
  assert.ok(!/accessible volume coverage|Requested /.test(filename.text));
  assert.match(filename.text, /Missing unit 3:/);
  assert.ok(!filename.text.includes(PRIVATE_SOURCE));

  const unrelated = await requests.handle(
    owner,
    "unrelated-volume-1",
    "/collection unrelated-manga",
  );
  assert.match(unrelated.text, /Desired 1-2 · installed 1-2 · pending none · missing none/);
  assert.match(
    unrelated.text,
    /Requested 1 · accessible volume coverage 1-2 \(adds 2\)\./,
  );
  assert.match(unrelated.text, /Editions: missing 0 · upgrades 0 · review 2 · unchanged 0/);
  assert.match(unrelated.text, /Edition review unit 1: Installed quality for unit 1 is unknown/);
  assert.match(unrelated.text, /Edition review unit 2: Installed quality for unit 2 is unknown/);
  assert.ok(!/Edition missing|Edition upgrade/.test(unrelated.text));
  assert.ok(!unrelated.text.includes("unrelated-v2"));
  assert.ok(!unrelated.text.includes(PRIVATE_SOURCE));

  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
});

test("collection reports only installed chapter 120 as missing 1-119 with unresolved latest", async () => {
  const state = new MemoryState();
  state.titles.set("only-120", {
    id: "only-120",
    name: "Only Latest",
    year: 2025,
    kind: "manga",
    aliases: [],
  });
  const request = state.addRequest("local", "only-120", 1, [120]);
  state.addSearch(request, 1, 10);
  const asset = state.addAsset({
    title: "only-120",
    season: 1,
    unit: 120,
    state: "available",
    bytes: "50000000",
  });
  state.addSource(asset.id, PRIVATE_SOURCE + "/Only Latest c120.cbz");
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const reply = await requests.handle("local", "only-120-1", "/collection only-120");
  assert.match(reply.text, /Desired 1-120 · installed 120 · pending none · missing 1-119/);
  assert.match(reply.text, /Latest published chapter is unresolved/);
  assert.match(reply.text, /not confirmed complete/);
  assert.ok(!/collection complete/i.test(reply.text));
  assert.ok(!/Missing unit 12[1-9]|Missing unit 1[3-9][0-9]/.test(reply.text));
  assert.ok(!reply.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
});

test("collection plans verified volumes 1-65 plus files 66-120 against published 143 without duplicate 120", async () => {
  const state = new MemoryState();
  const title = "volume-publication";
  state.titles.set(title, {
    id: title,
    name: "Verified Volumes",
    year: 2024,
    kind: "manga",
    aliases: [],
    publication: { through: 143, finished: false, source: "mangabaka" },
  });
  const units = Array.from({ length: 120 }, (_, index) => index + 1);
  const request = state.addRequest("local", title, 1, units);
  state.addSearch(request, 1, 10);
  for (let number = 1; number <= 64; number++) {
    state.editions.push({
      title,
      id: "v" + number,
      format: "volume",
      language: "en",
      quality: 85,
      volume_number: number,
      first_unit: number,
      last_unit: number,
      released: "2020-01-01",
    });
  }
  state.editions.push({
    title,
    id: "v65",
    format: "volume",
    language: "en",
    quality: 85,
    volume_number: 65,
    first_unit: 65,
    last_unit: 120,
    released: "2020-01-01",
  });
  for (let number = 1; number <= 65; number++) {
    const asset = state.addAsset({
      title,
      season: 1,
      unit: number,
      state: "available",
      bytes: "50000000",
    });
    state.addSource(asset.id, PRIVATE_SOURCE + "/Verified Volumes v" + number + ".cbz", "v" + number, number);
  }
  for (let unit = 66; unit <= 120; unit++) {
    const asset = state.addAsset({
      title,
      season: 1,
      unit,
      state: "available",
      bytes: "5000000",
    });
    state.addSource(asset.id, PRIVATE_SOURCE + "/Verified Volumes c" + unit + ".cbz");
  }
  const before = state.domainSnapshot();
  const requests = new Requests(state as unknown as State);
  const reply = await requests.handle("local", "volume-publication-1", "/collection " + title);
  assert.match(
    reply.text,
    /Desired 1-143 · installed 1-120 · pending none · missing 121-143/,
  );
  assert.match(
    reply.text,
    /Publication independently verified through 143 \(ongoing via mangabaka\) · 23 published chapter\(s\) missing; coverage incomplete\./,
  );
  assert.ok(!/collection complete/i.test(reply.text));
  assert.ok(!/Missing unit 120\b/.test(reply.text));
  assert.match(reply.text, /Missing unit 121:/);
  assert.ok(!reply.text.includes(PRIVATE_SOURCE));
  assert.equal(state.domainSnapshot(), before);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
  const ownedSql = state.statements.find((entry) => /from assets a/i.test(entry.sql))?.sql ?? "";
  assert.match(ownedSql, /s\.volume_number/);
  assert.match(ownedSql, /a\.covered_by is not null/);
});

test("collection reports book status distinctions without conflating cancelled, hiatus or unknown", async () => {
  const state = new MemoryState();
  const cases = [
    ["status-finished", "finished", /Status: finished \(completed\)\./],
    ["status-cancelled", "cancelled", /Status: cancelled \(not complete; monitoring stops\)\./],
    ["status-hiatus", "hiatus", /Status: hiatus \(not finished; monitoring continues without declaring completion\)\./],
    ["status-ongoing", "ongoing", /Status: ongoing\./],
    ["status-unknown", "unknown", /Status: unknown \(completion is not assumed\)\./],
  ] as const;
  for (const [id, status] of cases) {
    state.titles.set(id, {
      id,
      name: "Status Book " + status,
      year: 2024,
      kind: "comic",
      aliases: [],
      released: 2,
      status,
    });
  }
  const requests = new Requests(state as unknown as State);
  for (const [id, , expected] of cases) {
    const reply = await requests.handle("local", "status-" + id, "/collection " + id);
    assert.match(reply.text, expected, id);
    assert.ok(!/collection complete/i.test(reply.text), id);
  }
});

test("collection limits cap desired units, queries and output for oversized titles", async () => {
  const state = new MemoryState();
  state.titles.set("huge-run", {
    id: "huge-run",
    name: "Huge Run",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 100000,
  });
  const before = state.domainSnapshot();
  const reply = await control(state.pool as unknown as PoolClient, "local", "/collection huge-run");
  assert.match(reply, /Desired 1-500 · installed none · pending none · missing 1-500/);
  assert.match(reply, /more recommendation\(s\) not shown/);
  assert.match(reply, /Desired units were limited to the first 500 released units/);
  assert.ok(reply.length <= collectionLimits.outputChars);
  assert.ok(reply.split("\n").length < 30);
  assert.equal(state.domainSnapshot(), before);
  const ownedQuery = state.statements.find((entry) => /from assets a/i.test(entry.sql));
  assert.equal(ownedQuery?.params[3], collectionLimits.owned);
  const discoveryQuery = state.statements.find((entry) => /from discoveries d/i.test(entry.sql));
  assert.equal(discoveryQuery?.params[3], collectionLimits.discoveries);
  const editionQuery = state.statements.find((entry) =>
    /from editions where title=\$1/i.test(entry.sql),
  );
  assert.equal(editionQuery?.params[1], collectionLimits.editions);
  assert.ok(state.domainStatements().every((entry) => /^select /i.test(entry.sql)));
});
