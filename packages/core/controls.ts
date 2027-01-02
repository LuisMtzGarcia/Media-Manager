import type { PoolClient } from "pg";
import { bookOffer } from "./book-acquisition";
import { collectionCommand } from "./collection-commands";
import { parseListingName, type ComicListingFitContext } from "./comic-intake";
import { type Title } from "./catalog";
import {
  decide,
  hasConfirmedSeeders,
  identity,
  type Hit,
  type Verdict,
} from "./selection";
import type { State } from "./state";
import { movieSubtitleRule } from "./intake";
import { isStagingState, STAGING, stagingUsage } from "./staging";
import { APP_STOPPED, OWNER_PAUSED } from "./transfer";
import { deliverReplies } from "./telegram";
import { hasApprovalRights } from "./owner-channels";
import { dropCancelledRequestMessages } from "./request-messages";

export const instructions =
  "Use /lookup movie, /lookup manga or /lookup anime followed by a title. Use /searches, /results ID [page], /history ID, /why ID KEY, /template ID KEY UNIT, /approve ID KEY, /trust ID KEY, /revoke ID KEY, /pack ID KEY, /reject ID KEY, /retry ID, /cancel ID, /acquire ID, /unacquire ID REVISION, /stage ID KEY CONFIRM or /providers. Use /collection TITLE [season N] for read-only collection advice. Use the request ID or its first 8 characters.";
export const command =
  /^\/(searches|results|history|why|template|approve|trust|revoke|pack|reject|retry|cancel|acquire|unacquire|stage|providers|collection)(?:\s|$)/i;

function stepError(error: string | null | undefined) {
  return error === OWNER_PAUSED
    ? "Paused in qBittorrent. Resume it there or use /retry."
    : error;
}
function stagingProgress(row: { state: string; progress: unknown; error?: string | null }) {
  const bytes = Number(row.progress);
  const error = stepError(row.error);
  return (
    "Progress: " +
    row.state +
    " · " +
    (Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0) +
    " bytes" +
    (error ? " · " + error : "")
  );
}
const stagingNotice =
  "One-time authorization applies only to this exact movie release or season-pack episode selection for managed staging, normal verification, binding and publication. No standing trust, other source, pack, subtitle, checksum, identity or quality bypass is created.";
type StageSearch = {
  request: string;
  actor: string;
  title: string;
  season: number;
  units: number[];
  kind: string;
  title_data?: unknown;
  phase: string;
  attempt: number;
  revision: number;
  expired?: boolean;
};
type StageStep = {
  request: string;
  key: string;
  state: string;
  progress: unknown;
  error: string | null;
  revision: number | string;
};
async function stageVideo(db: PoolClient, s: StageSearch, id: string, key: string): Promise<string> {
  if (!["movie", "animeMovie", "tv", "anime"].includes(s.kind))
    return "Pre-verification staging is limited to movie, TV and anime torrent discoveries.";
  if (
    (s.kind === "movie" || s.kind === "animeMovie") &&
    (!Array.isArray(s.units) || s.units.length !== 1)
  )
    return "Pre-verification staging requires one movie unit.";
  if (!Array.isArray(s.units) || !s.units.length)
    return "Pre-verification staging requires a requested video unit.";
  if (s.phase === "cancelled" || s.phase === "expired" || s.expired)
    return "Search is closed for staging. Use /retry " + id + " before authorizing new work.";
  if (s.phase === "complete" || s.phase === "processing")
    return "Search is already closed. Use /results " + id + " for progress.";
  const found = await db.query(
    "select * from discoveries where request=$1 and key like $2 and attempt=$3 order by key limit 2",
    [s.request, key + "%", s.attempt],
  );
  if (found.rowCount !== 1) return "Result unavailable. Refresh /results before selecting.";
  const row = found.rows[0];
  if (row.rejected || row.decision?.outcome === "reject")
    return "Rejected or incompatible discovery cannot be staged.";
  if (!hasConfirmedSeeders(row.release as Hit))
    return "Discovery only. No confirmed seeder; cannot stage a zero/unknown-seeder torrent.";
  const hash = row.release?.infoHash;
  if (typeof hash !== "string" || !/^[a-f0-9]{40}$/.test(hash))
    return "Only a stored torrent discovery with an exact info hash can be staged.";
  const episodic = s.kind === "tv" || s.kind === "anime";
  if (await hasApprovalRights(db, s.actor)) {
    if (
      !row.release?.grant &&
      !telegramVideoEligible(
        { kind: s.kind, season: Number(s.season), units: s.units, title_data: s.title_data },
        row,
      )
    )
      return telegramAuthorizationNotice;
  } else if (episodic) {
    return localStagingNotice;
  }
  let asset: { id: string; state: string } | undefined;
  for (const unit of [...s.units].map(Number)) {
    if (!Number.isSafeInteger(unit) || unit < 1) continue;
    const candidate = (
      await db.query("select id,state from assets where title=$1 and season=$2 and unit=$3 for update", [
        s.title,
        s.season,
        unit,
      ])
    ).rows[0] as { id: string; state: string } | undefined;
    if (candidate?.state === "needs_source") {
      asset = candidate;
      break;
    }
  }
  if (!asset)
    return episodic ? "Request has no pending episode unit." : "Request has no pending movie unit.";
  if (asset.state !== "needs_source")
    return episodic ? "Episode unit is not awaiting a source." : "Movie unit is not awaiting a source.";
  const existing = (
    await db.query(
      "select request,key,state,progress,error,revision from acquisition_steps where asset=$1 for update",
      [asset.id],
    )
  ).rows[0] as StageStep | undefined;
  const label = row.key.slice(0, 12);
  const authorize = async (detail: string) => {
    await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
      s.request,
      row.key,
    ]);
    await journal(db, s.request, "STAGING_AUTHORIZED", detail);
  };
  if (existing) {
    if (!isStagingState(existing.state)) return "Another transfer step already exists for this unit.";
    if (existing.request !== s.request || existing.key !== row.key)
      return "Another discovery is already attached to pre-verification staging for this unit.";
    if (existing.state === STAGING.stopping)
      return (
        "Pre-verification staging is stopping for " +
        label +
        ".\n" +
        stagingProgress(existing) +
        "\n" +
        stagingNotice
      );
    if (existing.state === STAGING.preparing || existing.state === STAGING.downloading) {
      if (row.accepted)
        return (
          "Pre-verification staging already authorized for " +
          label +
          ".\n" +
          stagingProgress(existing) +
          "\n" +
          stagingNotice
        );
      await authorize(row.key + " authorized existing staging");
      return (
        "Pre-verification staging authorized once for " +
        label +
        ".\n" +
        stagingNotice +
        "\n" +
        stagingProgress(existing) +
        "\nUse /results " +
        id +
        " for updates; /cancel " +
        id +
        " or /revoke " +
        id +
        " " +
        key +
        " stops managed staging."
      );
    }
    if (existing.state === STAGING.staged) {
      const post = (
        await db.query(
          "select state,error,request,key,revision,evidence from post_transfers where asset=$1 for update",
          [asset.id],
        )
      ).rows[0];
      if (post) {
        if (post.request !== s.request || post.key !== row.key)
          return "Another discovery is attached to post-transfer for this unit.";
        const recorded = post.evidence?.selection?.infoHash;
        if (typeof recorded === "string" && recorded !== hash)
          return (
            "Staged evidence belongs to another release and cannot be authorized for " + label + "."
          );
        if (post.state === "handed")
          return "This exact movie selection is already handed off for library import.";
        if (post.state === "stopped")
          return "Post-transfer for this selection is stopped. Start a new authorization or search before retrying.";
      }
      const revisionStale = Number(existing.revision) !== Number(s.revision);
      const postStale = !!post && Number(post.revision) !== Number(s.revision);
      if (!row.accepted || revisionStale || postStale) {
        await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
          s.request,
          row.key,
        ]);
        if (revisionStale)
          await db.query(
            "update acquisition_steps set revision=$2,changed=now() where asset=$1 and state='prestaged'",
            [asset.id, s.revision],
          );
        if (post && postStale)
          await db.query("update post_transfers set revision=$2,changed=now() where asset=$1", [
            asset.id,
            s.revision,
          ]);
        await journal(db, s.request, "STAGING_AUTHORIZED", row.key + " confirmed for prestaged handoff");
        return (
          "Pre-verification staging authorized once for " +
          label +
          ".\n" +
          stagingNotice +
          "\n" +
          stagingProgress(existing) +
          "\nUse /results " +
          id +
          " for updates; /cancel " +
          id +
          " or /revoke " +
          id +
          " " +
          key +
          " stops managed staging."
        );
      }
      return (
        "Pre-verification staging already authorized for " +
        label +
        ".\n" +
        stagingProgress(existing) +
        "\n" +
        stagingNotice
      );
    }
    if (existing.state !== STAGING.stopped && existing.state !== STAGING.failed)
      return "Another transfer step already exists for this unit.";
    await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
      s.request,
      row.key,
    ]);
    await db.query(
      "update acquisition_steps set state='preparing',revision=$4,progress=0,error=null,changed=now(),progress_at=now() where asset=$1 and request=$2 and key=$3",
      [asset.id, s.request, row.key, s.revision],
    );
    await journal(db, s.request, "STAGING_AUTHORIZED", row.key + " restarted after " + existing.state);
    return (
      "Pre-verification staging re-authorized once for " +
      label +
      ".\n" +
      stagingNotice +
      "\nProgress: preparing · 0 bytes. Use /results " +
      id +
      " for updates."
    );
  }
  await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
    s.request,
    row.key,
  ]);
  await db.query(
    "insert into acquisition_steps(asset,request,key,state,revision,progress,error,changed,progress_at) values($1,$2,$3,'preparing',$4,0,null,now(),now())",
    [asset.id, s.request, row.key, s.revision],
  );
  await journal(db, s.request, "STAGING_AUTHORIZED", row.key);
  return (
    "Pre-verification staging authorized once for " +
    label +
    ".\n" +
    stagingNotice +
    "\nProgress: preparing · 0 bytes. Use /results " +
    id +
    " for updates; /cancel " +
    id +
    " or /revoke " +
    id +
    " " +
    key +
    " stops managed staging."
  );
}
const noConfirmedSeeder =
  "Discovery only. No confirmed seeder; cannot approve a zero/unknown-seeder torrent.";
const unconfirmedTorrent = (h: Hit) => !hasConfirmedSeeders(h);
const torrentProviders = new Set(["nyaa", "prowlarr"]);
const videoKinds = new Set(["movie", "tv", "anime", "animeMovie"]);
const telegramAuthorizationNotice =
  "Discovery only. One-time Telegram authorization requires a matching, supported Nyaa or Prowlarr torrent discovery with an exact lowercase 40-character info hash, at least one seeder, no unapproved extras and an exact title, year, season and unit match. No manifest draft or standing trust is created.";
const localStagingNotice =
  "Local pre-verification staging allows only movie and animeMovie torrent discoveries with a confirmed seeder and exact info hash. TV and anime staging requires Telegram authorization.";
export type TelegramSearch = {
  kind: string;
  season: number;
  units: number[];
  title_data?: unknown;
};
export function telegramVideoEligible(s: TelegramSearch, row: { release?: unknown; pack?: unknown }) {
  if (!videoKinds.has(s.kind)) return false;
  const h = row.release as Partial<Hit> | undefined;
  if (!h || typeof h !== "object") return false;
  if (typeof h.provider !== "string" || !torrentProviders.has(h.provider)) return false;
  if (typeof h.ref !== "string" || !h.ref.trim() || /^https?:\/\//i.test(h.ref)) return false;
  if (typeof h.infoHash !== "string" || !/^[a-f0-9]{40}$/.test(h.infoHash)) return false;
  if (typeof h.name !== "string" || !h.name.trim()) return false;
  if (h.bytes !== undefined && (!Number.isSafeInteger(h.bytes) || h.bytes <= 0)) return false;
  if (!hasConfirmedSeeders({ provider: h.provider, seeds: h.seeds })) return false;
  if (h.extra && !row.pack) return false;
  if (h.grant) return false;
  const data = s.title_data as Partial<Title> | undefined;
  if (
    !data ||
    typeof data !== "object" ||
    typeof data.id !== "string" ||
    typeof data.name !== "string" ||
    !Number.isSafeInteger(data.year) ||
    data.kind !== s.kind ||
    data.generated ||
    data.retired
  )
    return false;
  const units = Array.isArray(s.units)
    ? s.units.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0)
    : [];
  const season = Number(s.season);
  if (!units.length || !Number.isSafeInteger(season) || season < 1) return false;
  try {
    const title: Title = {
      ...(data as Title),
      aliases: Array.isArray(data.aliases)
        ? data.aliases.filter((alias): alias is string => typeof alias === "string")
        : [],
    };
    const [verdict] = decide({ data: title, season, units }, [h as Hit]);
    if (!verdict || verdict.outcome === "reject") return false;
    if (!verdict.units.some((unit) => units.includes(unit))) return false;
  } catch {
    return false;
  }
  return true;
}
export async function journal(db: PoolClient, id: string, code: string, detail: string, alert = false) {
  await db.query("insert into search_log(request,code,detail) values($1,$2,$3)", [
    id,
    code,
    detail.slice(0, 600),
  ]);
  if (alert)
    await db.query("insert into search_alerts(request,body) values($1,$2)", [
      id,
      id.slice(0, 8) + " · " + detail.slice(0, 950),
    ]);
}
export function describe(
  row: {
    release: Hit;
    decision: Omit<Verdict, "hit">;
    rejected: boolean;
    accepted: boolean;
    pack: boolean;
  },
  long = false,
) {
  const h = row.release,
    d = row.decision;
  return [
    d.key.slice(0, 12),
    row.rejected ? "rejected" : d.outcome,
    h.name.slice(0, long ? 200 : 80),
    identity(h) ?? h.origin ?? h.provider,
    h.bytes ? h.bytes + " bytes" : "size unknown",
    h.volume ? "volume " + h.volume.number + " · chapters " + h.volume.first + "–" + h.volume.last : "",
    h.extra ? (row.pack ? "pack allowed" : "extras need /pack") : "",
    row.accepted ? "approved once" : "",
    ...d.reasons.slice(0, long ? 8 : 2),
    ...(long
      ? [
          "units " + d.units.slice(0, 20).join(","),
          "quality " + d.quality,
          h.seeds !== undefined ? h.seeds + " seeders" : "",
          h.infoHash ? "hash " + h.infoHash : "",
          h.ref.slice(0, 180),
          ...(h.mirrors ?? []),
          ...(h.files ?? []).slice(0, 8),
        ]
      : []),
  ]
    .filter(Boolean)
    .join(" · ")
    .slice(0, long ? 2900 : 380);
}
const searchPageSize = 15;
type SearchListRow = {
  request: string;
  phase: string;
  summary: string;
  enabled?: boolean;
  created?: unknown;
  units?: number[];
  name?: string;
  expired?: boolean;
  disabled?: boolean;
  top_key?: string | null;
  top_rejected?: boolean | null;
  top_reasons?: unknown;
};
// Kept in sync with the search/selection summaries this file renders. Review
// rows are shown oldest first and keep their full summary so action commands
// are never truncated away by /searches.
function cleanLine(value: unknown, max = Infinity) {
  let single = "";
  for (const char of String(value ?? "")) {
    const code = char.charCodeAt(0);
    single += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : char;
  }
  const text = single.replace(/\s+/g, " ").trim();
  if (!Number.isFinite(max) || text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + "…";
}
function ageLabel(created: unknown, now = Date.now()) {
  let ms = NaN;
  if (created instanceof Date) ms = created.getTime();
  else if (typeof created === "number") ms = created;
  else if (typeof created === "string" && created.trim()) ms = Date.parse(created);
  if (!Number.isFinite(ms)) return "age unknown";
  const minutes = Math.floor(Math.max(0, now - ms) / 60000);
  if (minutes < 1) return "<1m old";
  if (minutes < 60) return minutes + "m old";
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return hours + "h old";
  return Math.floor(hours / 24) + "d old";
}
function reasonList(value: unknown) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(value) as unknown;
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];
  return list.map((item) => cleanLine(item)).filter(Boolean);
}
function escapePattern(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function hasCommand(summary: string, op: string, id: string) {
  const id8 = id.slice(0, 8);
  return new RegExp(
    escapePattern(op) + "\\s+(?:" + escapePattern(id) + "|" + escapePattern(id8) + ")(?![0-9a-fA-F-])",
    "i",
  ).test(summary);
}
function searchListLine(row: SearchListRow, now = Date.now()) {
  const id = String(row.request ?? "");
  const id8 = id.slice(0, 8);
  const title = cleanLine(row.name, 120) || "Untitled";
  const phase = cleanLine(row.phase) || "unknown";
  const summary = cleanLine(row.summary);
  if (phase !== "review") {
    const flags = [
      row.expired && phase !== "expired" ? "expired" : "",
      row.disabled ? "acquisition disabled" : "",
    ].filter(Boolean);
    return [id8, title, phase, ...flags, summary.slice(0, 100)].filter(Boolean).join(" · ");
  }
  const key =
    typeof row.top_key === "string" && /^[0-9a-f]{12,64}$/i.test(row.top_key)
      ? row.top_key.slice(0, 12).toLowerCase()
      : "";
  const reasons = reasonList(row.top_reasons).join(" ").toLowerCase();
  const expired = Boolean(row.expired);
  const disabled = Boolean(row.disabled);
  const choice = /waiting for your numbered choice/i.test(summary);
  const shown = (op: string) => hasCommand(summary, op, id);
  const parts = [id8, title, "review"];
  if (expired) parts.push("expired");
  if (disabled) parts.push("acquisition disabled");
  parts.push(ageLabel(row.created, now));
  if (summary) parts.push(summary);
  const actionInSummary =
    /\/(?:why|approve|template|pack|trust|acquire|retry|results|cancel|reject)\b/i.test(summary);
  const held = /\bheld\b/i.test(summary);
  const actions: string[] = [];
  const add = (text: string) => {
    if (text && !actions.includes(text)) actions.push(text);
  };
  if (choice) {
    add("answer the numbered prompt in chat");
    if (!shown("/cancel")) add("/cancel " + id8);
    if (!shown("/results")) add("/results " + id8);
    return [...parts, ...actions].join(" · ");
  }
  const manifest =
    /\/template\b/i.test(summary) ||
    /needs authorized file manifest/i.test(summary) ||
    (!summary && reasons.includes("needs authorized file manifest"));
  const units = (Array.isArray(row.units) ? row.units : []).map(Number);
  const unit = units.find((value) => Number.isSafeInteger(value) && value > 0);
  if (manifest) {
    add(
      key && unit !== undefined
        ? "file manifest: /template " +
            id8 +
            " " +
            key +
            " " +
            unit +
            ", verify .runtime/sources.json, then /retry " +
            id8
        : "file manifest: draft with /template, verify .runtime/sources.json, then /retry " + id8,
    );
  } else if (expired || disabled || held || shown("/retry")) {
    add("/retry " + id8);
  }
  if (key) {
    if (!shown("/why")) add("/why " + id8 + " " + key);
    if (!row.top_rejected && !shown("/reject")) add("/reject " + id8 + " " + key);
  }
  if (!shown("/results")) add("/results " + id8);
  if (!actionInSummary && !manifest && !expired && !disabled && !held) add("/cancel " + id8);
  return [...parts, ...actions].join(" · ");
}

export async function control(db: PoolClient, actor: string, input: string): Promise<string> {
  if (/^\/collection(?:\s|$)/i.test(input.trim())) return collectionCommand(db, actor, input);
  const tokens = input.trim().toLowerCase().split(/\s+/);
  const [op, id = "", key = ""] = tokens;
  if (op === "/unacquire") {
    if (!/^[a-f0-9-]{8,36}$/.test(id) || tokens.length !== 3 || !/^\d{1,9}$/.test(tokens[2]))
      return "Use /unacquire ID REVISION from a fresh /results audit. No changes made.";
    const expected = Number(tokens[2]);
    const found = await db.query(
      "select s.request,s.revision,s.enabled,s.phase,exists(select 1 from search_log l where l.request=s.request and l.code='ACQUISITION_DISABLED') disabled from searches s join requests r on r.id=s.request where r.actor=$1 and s.request::text like $2 order by s.request limit 2 for update of s",
      [actor, id + "%"],
    );
    const matches = found.rowCount ?? 0;
    if (matches !== 1)
      return matches > 1
        ? "Request ID is ambiguous. Use a longer request ID. No changes made."
        : "No matching request. No changes made.";
    const row = found.rows[0];
    if (row.disabled)
      return "Acquisition is already disabled and discovery is stopped for this request. No changes made.";
    if (Number(row.revision) !== expected)
      return "Search revision changed. Refresh /results and audit again. No changes made.";
    const permission = await db.query(
      "select 1 from discoveries where request=$1 and (accepted or pack) union all select 1 from acquisition_steps where request=$1 union all select 1 from post_transfers where request=$1 limit 1",
      [row.request],
    );
    if (permission.rowCount)
      return "Approval, pack or transfer evidence exists. Acquisition permission left unchanged.";
    const closed = ["cancelled", "complete", "expired"].includes(row.phase);
    const notice = closed
      ? "Acquisition disabled for this closed search; discovery is stopped and follows are unchanged."
      : "Acquisition disabled and discovery stopped for this request only; follows are unchanged. Use /retry " +
        String(row.request).slice(0, 8) +
        " to search again.";
    const updated = await db.query(
      "update searches set enabled=false,phase=case when phase in ('cancelled','complete','expired') then phase else 'cancelled' end,summary=case when phase in ('cancelled','complete','expired') then summary else $3 end,revision=revision+1,changed=now() where request=$1 and revision=$2 and not exists(select 1 from search_log l where l.request=searches.request and l.code='ACQUISITION_DISABLED')",
      [row.request, expected, notice],
    );
    if (updated.rowCount !== 1) return "Search changed before update. No changes made.";
    await journal(db, row.request, "ACQUISITION_DISABLED", notice);
    return notice;
  }
  if (op === "/stage") {
    if (!/^[a-f0-9-]{8,36}$/.test(id)) return stagingUsage;
    if (tokens.length === 2) return stagingUsage;
    if (!/^[0-9a-f]{12,24}$/.test(key)) return stagingUsage;
    if (tokens.length > 4 || (tokens.length === 4 && tokens[3] !== "confirm")) return stagingUsage;
  }
  if (op === "/providers") {
    const rows = await db.query(
      "select provider,last_success,last_error,paused_until from discovery_health order by provider",
    );
    return (
      rows.rows
        .map(
          (x) =>
            x.provider +
            " · " +
            (x.last_error ?? "ok") +
            " · " +
            (x.paused_until ?? x.last_success ?? ""),
        )
        .join("\n") || "No provider checks yet."
    );
  }
  const list = op === "/searches";
  const pageArg = list && tokens.length > 1 ? tokens[1] : "1";
  if (list && (tokens.length > 2 || !/^\d{1,4}$/.test(pageArg) || Number(pageArg) < 1))
    return "Use /searches [page] with a page number of 1 or more.";
  if (!list && !/^[a-f0-9-]{8,36}$/.test(id)) return instructions;
  const page = list ? Number(pageArg) : 1;
  const searches = await db.query(
    "select s.*,r.actor,r.season,r.title,r.units,r.created,t.data->>'year' as catalog_year,t.data->>'name' name,t.data->>'kind' kind,t.data as title_data,s.expires<=now() as expired,exists(select 1 from search_log l where l.request=s.request and l.code='ACQUISITION_DISABLED') disabled,d.key top_key,d.accepted top_accepted,d.pack top_pack,d.rejected top_rejected,d.decision->>'outcome' top_outcome,d.decision->'reasons' top_reasons from searches s join requests r on r.id=s.request join titles t on t.id=r.title left join lateral (select key,accepted,pack,rejected,decision from discoveries where request=s.request and attempt=s.attempt order by priority,key limit 1) d on true where r.actor=$1 and s.request::text like $2 order by (s.phase='review') desc,case when s.phase='review' then r.created end asc,s.changed desc,s.request asc limit $3 offset $4 for update of s",
    [actor, list ? "%" : id + "%", list ? searchPageSize + 1 : 2, list ? (page - 1) * searchPageSize : 0],
  );
  if (list) {
    const hasMore = searches.rows.length > searchPageSize;
    const shown = hasMore ? searches.rows.slice(0, searchPageSize) : searches.rows;
    if (!shown.length)
      return page === 1 ? "No searches yet." : "No searches on page " + page + ".";
    const body = shown.map((row) => searchListLine(row as SearchListRow)).join("\n");
    return hasMore ? body + "\nMore: /searches " + (page + 1) : body;
  }
  if (searches.rowCount !== 1) return "Use a unique request ID from /searches.";
  const s = searches.rows[0],
    request = s.request;
  if (op === "/stage") {
    if (tokens.length === 3) {
      const progress = await db.query(
        "select a.key,a.state,a.progress,a.error from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.request=$1 and a.key like $2 and d.attempt=$3 and a.state in ('preparing','predownloading','prestaged','prestop','prestopped','prefailed') order by a.key limit 2",
        [request, key + "%", s.attempt],
      );
      return stagingUsage + (progress.rowCount === 1 ? "\n" + stagingProgress(progress.rows[0]) : "");
    }
    return stageVideo(db, s as StageSearch, id, key);
  }
  if (op === "/history" || op === "/results") {
    const offset = /^\d{1,4}$/.test(key) ? Math.max(0, Number(key) - 1) * 6 : 0;
    if (op === "/history") {
      const events = await db.query(
        "select code,detail from search_log where request=$1 order by id desc limit 6 offset $2",
        [request, offset],
      );
      return (
        events.rows.map((e) => e.code + " · " + e.detail.slice(0, 450)).join("\n") ||
        "No events on this page."
      );
    }
    const result = await db.query(
      "select * from discoveries where request=$1 and attempt=$2 order by priority,key limit 6 offset $3",
      [request, s.attempt, offset],
    );
    const steps = await db.query(
      "select state,progress,error from acquisition_steps where request=$1 order by (error is null), asset limit 6",
      [request],
    );
    return [
      s.name +
        " · " +
        s.phase +
        (s.enabled
          ? " · acquisition enabled"
          : s.disabled
            ? " · acquisition disabled · discovery stopped"
            : " · discovery only") +
        " · revision " +
        s.revision,
      s.summary,
      ...steps.rows.map((a) =>
        [a.state, a.progress + " bytes", stepError(a.error)].filter(Boolean).join(" · "),
      ),
      ...result.rows.map((r) => describe(r)),
    ].join("\n");
  }
  const terminal = ["cancelled", "complete", "processing", "expired"].includes(s.phase);
  if (op === "/cancel") {
    if (terminal) return "Search is already closed.";
    await db.query(
      "update searches set phase='cancelled',summary='Search cancelled',revision=revision+1,changed=now() where request=$1",
      [request],
    );
    await db.query(
      "update acquisition_steps set state='prestop',error='CANCELLED',changed=now() where request=$1 and state in ('preparing','predownloading','prestaged')",
      [request],
    );
    await db.query("update discoveries set accepted=false where request=$1", [request]);
    await db.query("update requests set auto_approve=false where id=$1", [request]);
    await db.query("update search_alerts set sent=now() where request=$1 and sent is null", [request]);
    await dropCancelledRequestMessages(db, request);
    await journal(db, request, "CANCELLED", "Search cancelled. Existing files remain intact.");
    return "Search cancelled. Active managed transfers will stop. Already imported files remain.";
  }
  const refresh = async (message: string, scan = false, resetAttempt = false) => {
    await db.query(
      "update searches set phase=$2,due=now(),changed=now(),revision=revision+1,summary=$3,expires=case when expires<=now() then now()+interval '30 days' else expires end,attempt=case when $4::boolean then 0 else attempt end where request=$1",
      [request, scan ? "searching" : "transferring", message, resetAttempt],
    );
    await journal(db, request, "REVIEW", message);
    return message;
  };
  if (op === "/retry") {
    if (s.phase === "complete")
      return "Search is already complete. Use /results " + id + " for progress.";
    const disabledByUser = await db.query(
      "select 1 from search_log where request=$1 and code='ACQUISITION_DISABLED' limit 1",
      [request],
    );
    if (disabledByUser.rowCount)
      await db.query("update searches set enabled=true where request=$1", [request]);
    await db.query(
      "update discoveries set rejected=false,reject_source=null where request=$1 and reject_source='auto'",
      [request],
    );
    await db.query(
      "delete from content_rejections where request=$1 or (title_id=(select title from requests where id=$1) and season=(select season from requests where id=$1))",
      [request],
    );
    await db.query(
      "update acquisition_steps set state='failed',error=null,failures=0,changed=now() where request=$1 and error='UNSUPPORTED_IMAGE_PAGE'",
      [request],
    );
    await db.query(
      "update assets set last_error=null where state='needs_source' and last_error='UNSUPPORTED_IMAGE_PAGE' and title=(select title from requests where id=$1) and season=(select season from requests where id=$1)",
      [request],
    );
    await db.query("update acquisition_steps set failures=0 where request=$1", [request]);
    await db.query(
      "update acquisition_steps set error=$2,changed=now() where request=$1 and error=$3",
      [request, APP_STOPPED, OWNER_PAUSED],
    );
    const message = await refresh("Search queued again.", true, true);
    await journal(db, request, "RETRY", message);
    return message;
  }
  if (op === "/acquire") {
    if (terminal)
      return s.phase === "complete"
        ? "Search is already complete. Use /results " + id + " for progress."
        : "Search is closed. Use /retry " + id + " before changing acquisition.";
    await db.query("update searches set enabled=true where request=$1", [request]);
    return refresh(
      "Acquisition enabled for this request only. Source and pack approvals still apply.",
      !s.attempt,
    );
  }
  if (!/^[0-9a-f]{12,24}$/.test(key)) return instructions;
  const options = await db.query(
    "select * from discoveries where request=$1 and key like $2 and (attempt=$3 or $4) limit 2",
    [request, key + "%", s.attempt, op === "/revoke"],
  );
  if (options.rowCount !== 1) return "Result unavailable. Refresh /results before selecting.";
  const row = options.rows[0],
    source = identity(row.release);
  if (op === "/why") return describe(row, true);
  if (op === "/template") {
    const unit = Number(input.split(/\s+/)[3]);
    if (!s.units.includes(unit))
      return "Choose one requested unit from " + s.units.slice(0, 20).join(", ") + ".";
    if (row.rejected || row.decision.outcome === "reject" || row.release.grant)
      return "Choose an unbound, compatible search result.";
    if ((await hasApprovalRights(db, actor)) && telegramVideoEligible(s, row))
      return (
        "Eligible for one-time Telegram authorization. Use /approve " +
        id +
        " " +
        key +
        " for this exact release. No manual manifest, standing trust or pack bypass is created."
      );
    const h: Hit = row.release;
    const pixel = h.mirrors?.find((m) => m.startsWith("pixeldrain:"))?.split(":")[1];
    const book = ["comic", "manga"].includes(s.kind);
    let torrentPath = "";
    let seasonPackNote = "";
    if (h.infoHash && !book && (s.kind === "tv" || s.kind === "anime")) {
      const files = Array.isArray(h.files) ? h.files : [];
      if (files.length) {
        const season = Number(s.season);
        const matches = files.filter((file) => {
          if (typeof file !== "string" || file.length > 480) return false;
          if (/\b(?:sample|trailer|teaser|featurette|recap|bonus|extras?|ncop|nced)\b/i.test(file))
            return false;
          const leaf = file.split(/[\\/]/).pop() ?? file;
          if (!/\.(?:mkv|mp4)$/i.test(leaf)) return false;
          if (/\bS\d{1,3}E\d{1,4}\s*[-~]\s*E?\d/i.test(leaf)) return false;
          const tokens = [...leaf.matchAll(/\bS(\d{1,3})E(\d{1,4})\b/gi)];
          if (tokens.length !== 1) return false;
          return Number(tokens[0][1]) === season && Number(tokens[0][2]) === unit;
        });
        if (matches.length !== 1)
          return (
            "Season-pack video grants are generated per requested episode. Verify one exact S" +
            String(season).padStart(2, "0") +
            "E" +
            String(unit).padStart(2, "0") +
            " file from the torrent metadata before drafting."
          );
        torrentPath = matches[0];
        seasonPackNote =
          " Season-pack grants are one entry per requested episode: keep the same hash, select only this episode file index and path, and let later approved episodes accumulate on that hash.";
      }
    }
    const via = h.infoHash
      ? { type: "torrent", hash: h.infoHash, index: null, path: torrentPath }
      : pixel && book
        ? { type: "pixeldrain", ids: [pixel] }
        : { type: "local", file: "" };
    return (
      "Unverified draft only. Verify rights, title, unit, issuer, exact bytes and SHA-256 before adding to .runtime/sources.json and running /retry " +
      id +
      (book
        ? ""
        : movieSubtitleRule(s.kind)
          ? ". Movie and anime movie drafts import without subtitles; an optional sidecar may name a .json file with measured English + Spanish subtitle evidence, and unverified sidecars are skipped"
          : ". Video drafts require the sidecar to name the .json file holding measured English + Spanish subtitle evidence") +
      "." +
      seasonPackNote +
      "\n" +
      JSON.stringify(
        {
          title: s.title,
          year: Number(s.catalog_year),
          kind: s.kind,
          season: s.season,
          unit,
          name: h.name.slice(0, 120),
          authorized: false,
          bytes: null,
          sha256: "",
          via,
          ...(book || movieSubtitleRule(s.kind) ? {} : { sidecar: "subtitle-proof.json" }),
        },
        null,
        2,
      )
    );
  }
  if (op === "/revoke") {
    await db.query(
      "update acquisition_steps set state='prestop',error='REVOKED',changed=now() where request=$1 and key=$2 and state in ('preparing','predownloading','prestaged')",
      [request, row.key],
    );
    await db.query("update discoveries set accepted=false where request=$1 and key=$2", [
      request,
      row.key,
    ]);
    await db.query("update requests set auto_approve=false,auto_approve_basis=null where id=$1", [
      request,
    ]);
    if (source) {
      const removed = await db.query(
        "delete from trusted_sources where actor=$1 and kind=$2 and identity=$3",
        [actor, s.kind, source],
      );
      if (removed.rowCount) {
        await journal(db, request, "REVOKED", source);
        return "Revoked " + source + " for " + s.kind + ".";
      }
    }
    await journal(db, request, "REVOKED", row.key);
    return "Revoked pre-verification staging for " + key.slice(0, 12) + ".";
  }
  if (terminal) return "Search closed. Retry before changing a selection.";
  if (op === "/reject") {
    await db.query(
      "update discoveries set rejected=true,reject_source='user',accepted=false,pack=false where request=$1 and key=$2",
      [request, row.key],
    );
    await db.query(
      "update acquisition_steps set state='prestop',error='REJECTED',changed=now() where request=$1 and key=$2 and state in ('preparing','predownloading','prestaged')",
      [request, row.key],
    );
    await db.query("update requests set auto_approve=false,auto_approve_basis=null where id=$1", [
      request,
    ]);
    return refresh("Rejected " + key + ".");
  }
  if (row.rejected || row.decision.outcome === "reject") {
    if (op === "/approve" && !row.release.grant && unconfirmedTorrent(row.release))
      return noConfirmedSeeder;
    return "Incompatible or rejected release.";
  }
  if (op === "/approve" && !row.release.grant && unconfirmedTorrent(row.release))
    return noConfirmedSeeder;
  if (op === "/approve" && !row.release.grant) {
    if (s.kind !== "comic" && s.kind !== "manga") {
      if (!(await hasApprovalRights(db, actor)))
        return "Discovery only. Verify permissions and add this release to the local sources manifest before selection.";
      if (!telegramVideoEligible(s, row)) return telegramAuthorizationNotice;
      await db.query("update searches set enabled=true where request=$1", [request]);
      await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
        request,
        row.key,
      ]);
      return refresh(
        "Approved " +
          key +
          " once for this exact release by Telegram. No standing trust, manifest, pack or bypass is created.",
      );
    }
    const data = (s.title_data ?? {
      id: s.title,
      name: s.name,
      year: Number(s.catalog_year),
      kind: s.kind,
      aliases: [],
    }) as Title;
    const target = {
      data,
      season: Number(s.season),
      units: Array.isArray(s.units) ? s.units.map(Number) : [],
    };
    const parsedListing = parseListingName({
      provider: row.release.provider,
      ref: row.release.ref,
      name: row.release.name,
    });
    let fitContext: ComicListingFitContext | undefined;
    if (
      data.kind === "comic" &&
      parsedListing?.kind === "edition" &&
      parsedListing.format === "single book" &&
      !parsedListing.collected &&
      !parsedListing.extras &&
      parsedListing.volume === undefined &&
      parsedListing.seriesVolume === undefined
    ) {
      try {
        const evidenceRows = (
          await db.query(
            "select release->>'name' as name from discoveries where request=$1 and release->>'name' is not null order by priority,key limit 500",
            [request],
          )
        ).rows as { name?: unknown }[];
        const names = [
          ...new Set(
            [data.name, ...(Array.isArray(data.aliases) ? data.aliases : [])]
              .filter((value): value is string => typeof value === "string" && !!value.trim())
              .map((value) => value.toLowerCase()),
          ),
        ];
        const titleRows = (
          await db.query(
            `select data->>'year' as year from titles
             where data->>'kind'='comic' and data->>'retired' is null and data->>'id'<>$2
               and (lower(data->>'name') = any($1::text[])
                 or exists(
                   select 1 from jsonb_array_elements_text(coalesce(data->'aliases','[]'::jsonb)) a
                   where lower(a) = any($1::text[])
                 )
                 or exists(
                   select 1 from jsonb_array_elements_text($3::jsonb) t
                   where lower(t) = lower(data->>'name')
                      or exists(
                        select 1 from jsonb_array_elements_text(coalesce(data->'aliases','[]'::jsonb)) a
                        where lower(a) = lower(t)
                      )
                 ))
             limit 100`,
            [names, data.id, JSON.stringify(names)],
          )
        ).rows as { year?: unknown }[];
        fitContext = {
          otherListings: evidenceRows
            .map((row) => (typeof row.name === "string" ? row.name : ""))
            .filter(Boolean),
          otherRunYears: titleRows
            .map((row) => Number(row.year))
            .filter((year) => Number.isSafeInteger(year) && year > 0),
        };
      } catch {
        fitContext = undefined;
      }
    }
    const offer = bookOffer(
      target,
      row.release,
      row.decision,
      !!row.pack,
      undefined,
      fitContext,
    );
    if (!offer)
      return "Discovery only. Only an exact supported single book discovery without extras can be approved once.";
    await db.query("update searches set enabled=true where request=$1", [request]);
    await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
      request,
      row.key,
    ]);
    return refresh("Approved " + key + " once and enabled acquisition for this exact book discovery.");
  }
  if (!row.release.grant)
    return "Discovery only. Verify permissions and add this release to the local sources manifest before selection.";
  if (op === "/trust" && !source)
    return "Unknown issuer. Only one-time approval is available with /approve " + id + " " + key + ".";
  if (op === "/trust" && source) {
    await db.query("insert into trusted_sources values($1,$2,$3) on conflict do nothing", [
      actor,
      s.kind,
      source,
    ]);
    return refresh("Trusted " + source + " for " + s.kind + ".");
  }
  if (op === "/pack" && row.release.extra && row.release.bytes) {
    await db.query("update discoveries set pack=true where request=$1 and key=$2", [request, row.key]);
    return refresh("Allowed the entire " + row.release.bytes + " byte archive for this request.");
  }
  if (op === "/approve") {
    await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
      request,
      row.key,
    ]);
    return refresh("Approved " + key + " once.");
  }
  return instructions;
}
export async function deliverAlerts(
  state: State,
  send: (actor: string, body: string, id: string) => Promise<void>,
) {
  const rows = await state.pool.query(
    "select a.id from search_alerts a join requests r on r.id=a.request where r.actor like 'telegram:%' and sent is null and due<=now() order by a.id limit 10",
  );
  for (const { id } of rows.rows)
    await state.tx(async (db) => {
      const row = (
        await db.query(
          "select a.id,a.request,a.body,r.actor from search_alerts a join requests r on r.id=a.request where a.id=$1 and sent is null and due<=now() for update of a skip locked",
          [id],
        )
      ).rows[0];
      if (!row) return;
      await db.query(
        "insert into telegram_outbox(actor,mid,update_id,body,request,next_attempt) values($1,$2,0,$3,$4,date_trunc('milliseconds',now())) on conflict(actor,mid) do nothing",
        [row.actor, "alert:" + row.id, row.body, row.request],
      );
      await db.query("update search_alerts set sent=now() where id=$1", [row.id]);
    });
  await deliverReplies(state, {
    send: (actor, body, request) => send(actor, body, request ?? ""),
  });
}
