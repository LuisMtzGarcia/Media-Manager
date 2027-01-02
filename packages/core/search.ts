import type { PoolClient } from "pg";
import { type State, digest } from "./state";
import {
  Discovery,
  discoveryDailyBudget,
  failure,
  isMangaAnthology,
  mangaAnthologyGapEligible,
} from "./discovery";
import {
  collectMangaEvidence,
  type Hit,
  type Target,
  decide,
  fingerprint,
  hasConfirmedSeeders,
  identity,
} from "./selection";
import {
  eligibleMangaEditions,
  formatMangaUnits,
  mangaPublication,
  planMangaCoverage,
  selectMangaCollection,
  verifiedMangaCoverageText,
  verifiedMangaVolume,
  type MangaCollectionPlan,
  type MangaEditionMapping,
  type MangaCollectionNeed,
} from "./manga";
import { grants, authorizedHits, type Grant } from "./grants";
import { localEntries } from "./local-offers";
import { journal, telegramVideoEligible } from "./controls";
import { hasApprovalRights } from "./owner-channels";
import { dropPendingProgressMessages } from "./request-messages";
import { ACTIVE_TRANSFER_SQL, isActiveStagingState } from "./staging";
import { parseStoredMoviePreferences } from "./movie-preferences";
import {
  BOOK_RETRY_LIMIT,
  bookDecision,
  bookOffer,
  isBookPlan,
  providerRetryDelaySeconds,
  type BookOffer,
  type BookPlan,
} from "./book-acquisition";
import { storedMangaQualityByHash } from "./manga-quality-store";
import { normalize } from "./catalog";
import {
  askSearchListingChoice,
  comicListingFit,
  listingUnits,
  parseListingName,
  type ComicListingFitContext,
} from "./comic-intake";
import { queueHeldNotice } from "./item-notices";

type Search = Target & {
  request: string;
  actor: string;
  attempt: number;
  phase: string;
  enabled: boolean;
  disabled?: boolean;
  revision: number;
  summary: string;
  expired: boolean;
  mangaPlan?: MangaCollectionPlan;
  mangaIntent?: string;
  auto_approve?: boolean;
  revoked?: boolean;
  has_cover_parent?: boolean;
};
export type Job = {
  request: string;
  actor: string;
  asset: string;
  revision: number;
  key: string;
  rule: Grant | BookPlan;
  started: Date;
  progress: number;
  state: string;
  changed?: Date | string;
  error?: string | null;
};
// Previously stored discoveries may predate rejection of zero/unknown-seeded
// torrents. Keep them out of selection unless a verified grant authorizes them.
function storedSeedsConfirmed(release: unknown) {
  if (!release || typeof release !== "object") return false;
  const h = release as Partial<Hit>;
  if (typeof h.provider !== "string") return !!h.grant;
  return hasConfirmedSeeders({ provider: h.provider, seeds: h.seeds, grant: h.grant });
}
function sortedUnits(units: number[]) {
  return [...new Set(units.map(Number))]
    .filter((n) => Number.isSafeInteger(n) && n > 0)
    .sort((a, b) => a - b);
}
const ANTHOLOGY_RETRY_LIMIT = 12;
const MAX_PERSISTED_COMIC_REJECTS = 40;
const COMIC_NO_RESULT_COOLDOWN_SECONDS = 30 * 86400;
const CURRENT_LIMIT_DETAILS_SQL =
  "select detail from search_log where request=$1 and code='QUERY' and happened>=date_trunc('day',now()) and detail ~ '(BUDGET(?:_SHARE)?|COOLDOWN|RATE_LIMIT|ACCESS_REQUIRED|LAYOUT_CHANGED|CONFIG|INDEXERS|REQUIRED|CONTROL|PROVIDER_[A-Z_]+)$' order by id desc limit 100";
const BENIGN_DISCOVERY_LIMITS = new Set([
  "PROWLARR_CONFIG",
  "WEB_CONFIG",
  "NO_ADDITIONAL_INDEXERS",
]);
function discoveryLimitCodes(details: string[]) {
  const limits = details
    .map((detail) => detail.split(" \u00b7 ").at(-1))
    .filter(
      (code): code is string =>
        typeof code === "string" &&
        /CONFIG|INDEXERS|REQUIRED|LAYOUT|COOLDOWN|RATE_LIMIT|BUDGET|CONTROL|PROVIDER_HTTP|PROVIDER_TEMPORARY|PROVIDER_AUTH|PROVIDER_TIMEOUT|PROVIDER_DNS/.test(
          code,
        ),
    );
  return [...new Set(limits)];
}
function budgetProviderName(label: string) {
  const lower = label.toLowerCase();
  if (lower.startsWith("getcomics")) return "GetComics";
  if (lower.startsWith("nyaa")) return "Nyaa";
  if (lower.startsWith("prowlarr")) return "Prowlarr";
  if (lower.startsWith("archive")) return "Archive";
  if (lower.startsWith("web")) return "Web search";
  return "search";
}
function budgetHost(label: string) {
  const lower = label.trim().toLowerCase();
  if (!lower) return "search";
  if (lower.startsWith("nyaa")) return "nyaa";
  if (lower.startsWith("getcomics")) return "getcomics";
  if (lower.startsWith("prowlarr")) return "prowlarr";
  if (lower.startsWith("archive")) return "archive";
  if (lower.startsWith("web")) return "web";
  return lower.split("-")[0] || "search";
}
function budgetEntries(details: string[]) {
  const entries: Array<{ provider: string; host: string; code: "BUDGET" | "BUDGET_SHARE" }> = [];
  for (const detail of details) {
    const match = detail.match(/(?:^| · )(BUDGET(?:_SHARE)?)$/);
    if (!match) continue;
    const label = detail.split(" · ")[0] ?? "";
    entries.push({
      provider: budgetProviderName(label),
      host: budgetHost(label),
      code: match[1] as "BUDGET" | "BUDGET_SHARE",
    });
  }
  return entries;
}
function sameUnits(a: number[], b: number[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
function sharedReleaseParams(rule: BookPlan) {
  return [
    rule.provider ?? "",
    rule.ref ?? "",
    rule.name ?? "",
    rule.infoHash ?? "",
    rule.sha256 ?? "",
    JSON.stringify(rule.mirrors ?? []),
  ];
}
// A shared release is identified by the provider article/file and its hashes,
// never by release name alone. The caller adds the title and season so two
// different works with similar names never block or reject each other.
function sharedReleaseSql(alias: string, base: number) {
  return (
    `coalesce(${alias}.release->>'provider','')=$${base} and ` +
    `coalesce(${alias}.release->>'ref','')=$${base + 1} and ` +
    `coalesce(${alias}.release->>'name','')=$${base + 2} and ` +
    `coalesce(${alias}.release->>'infoHash','')=$${base + 3} and ` +
    `coalesce(${alias}.release->>'sha256','')=$${base + 4} and ` +
    `(case when jsonb_typeof(${alias}.release->'mirrors')='array' then ${alias}.release->'mirrors' else '[]'::jsonb end)=$${base + 5}::jsonb`
  );
}
// A live shared step can be quiet while checking a large archive or importing
// it, and a planned retry stores its future due time in changed. Only a step
// quiet for 30 minutes is treated as dead; cancelled or expired requests still
// free the next request immediately.
const SHARED_WAIT_STALE_SQL = "a.changed <= now() - interval '30 minutes'";
function fitCoverage(fit: ReturnType<typeof comicListingFit>, requested: number[]) {
  if (fit.range)
    return Array.from({ length: fit.range[1] - fit.range[0] + 1 }, (_, i) => fit.range![0] + i);
  if (fit.single !== undefined) return [fit.single];
  if (fit.full) return requested.slice();
  return fit.covered.slice();
}
function exactComicAutoApproval(
  s: Search,
  release: Hit,
  decision: Parameters<typeof bookOffer>[2],
  pack: boolean,
  fitContext?: ComicListingFitContext,
) {
  if (s.data.kind !== "comic" || release.grant || release.extra || pack) return false;
  const offer = bookOffer(s, release, decision, pack, undefined, fitContext);
  if (!offer) return false;
  const requested = sortedUnits(s.requested ?? s.units);
  const remaining = sortedUnits(s.units);
  const fit = comicListingFit(s.data, release, requested, fitContext);
  const planCoverage = sortedUnits(offer.plan.coverage ?? [offer.unit]);
  return (
    fit.workMatch &&
    fit.yearOk &&
    fit.full &&
    sameUnits(fitCoverage(fit, requested), requested) &&
    sameUnits(planCoverage, remaining) &&
    offer.plan.title === s.data.id &&
    offer.plan.year === s.data.year
  );
}
type ChosenListingRow = {
  provider: string;
  name: string;
  series: string;
  year: number;
  ref: string;
  kind: string;
  format: string | null;
  issue: number | null;
  issue_from: number | null;
  issue_to: number | null;
};
function chosenListingMatches(release: Hit, chosen: ChosenListingRow) {
  if (release.provider !== chosen.provider || release.ref !== chosen.ref) return false;
  if ((release.name ?? "").trim() !== chosen.name.trim()) return false;
  const hitYear = (release as Hit & { year?: unknown }).year;
  const parsed = parseListingName({
    provider: release.provider,
    ref: release.ref,
    name: release.name,
    ...(typeof hitYear === "number" && Number.isSafeInteger(hitYear) ? { year: hitYear } : {}),
  });
  if (!parsed || parsed.kind === "invalid") return false;
  if (normalize(parsed.series) !== normalize(chosen.series)) return false;
  if (parsed.year !== chosen.year) return false;
  if (chosen.format && (parsed.format ?? "issues").trim().toLowerCase() !== chosen.format.trim().toLowerCase())
    return false;
  if (chosen.kind === "range")
    return (
      parsed.kind === "range" &&
      parsed.issueFrom === chosen.issue_from &&
      parsed.issueTo === chosen.issue_to
    );
  if (chosen.kind === "single") return parsed.kind === "single" && parsed.issue === chosen.issue;
  if (chosen.kind === "edition") return parsed.kind === "edition";
  return false;
}
function anthologyChapterOffer(s: Search, release: Hit, offer: BookOffer) {
  if (s.data.kind !== "manga" || !offer.plan.complete || offer.plan.wholeEdition) return false;
  if (!isMangaAnthology(release.name) || !isMangaAnthology(offer.plan.name)) return false;
  if (offer.plan.source !== "nyaa" || offer.plan.provider !== "nyaa") return false;
  if (typeof offer.plan.infoHash !== "string" || !/^[a-f0-9]{40}$/i.test(offer.plan.infoHash))
    return false;
  if (typeof offer.plan.file !== "string" || !offer.plan.file) return false;
  if (offer.plan.title !== s.data.id || offer.plan.year !== s.data.year) return false;
  const coverage = sortedUnits(offer.plan.coverage ?? [offer.unit]);
  if (!coverage.length || !sameUnits(coverage, [offer.unit])) return false;
  return sortedUnits(s.units).includes(offer.unit);
}
function bookOfferForUnits(
  s: Search,
  release: Hit,
  decision: Parameters<typeof bookOffer>[2],
  pack: boolean,
  fitContext?: ComicListingFitContext,
) {
  const direct = bookOffer(s, release, decision, pack, undefined, fitContext);
  if (direct) return direct;
  if (s.data.kind !== "comic" || release.grant || release.extra || pack) return;
  const parsed = parseListingName({
    provider: release.provider,
    ref: release.ref,
    name: release.name,
  });
  if (!parsed || parsed.kind === "invalid") return;
  const coverage = listingUnits(parsed).filter((unit) => s.units.includes(unit));
  if (!coverage.length) return;
  const offer = bookOffer({ ...s, units: coverage }, release, decision, pack, undefined, fitContext);
  if (!offer) return;
  const planCoverage = offer.plan.coverage ?? [offer.unit];
  if (planCoverage.some((unit) => !coverage.includes(unit))) return;
  return offer;
}
function chosenPlan(s: Search, release: Hit): BookOffer | undefined {
  if (s.data.kind !== "comic" || release.provider !== "getcomics" || release.grant || release.extra)
    return;
  const parsed = parseListingName({
    provider: release.provider,
    ref: release.ref,
    name: release.name,
  });
  if (!parsed || parsed.kind === "invalid") return;
  const coverage = listingUnits(parsed).filter((unit) => s.units.includes(unit));
  if (!coverage.length) return;
  const unit = coverage[0]!;
  const mirrors = Array.isArray(release.mirrors) ? release.mirrors : [];
  const pix = mirrors
    .find((mirror) => /^pixeldrain:[a-z0-9_-]{4,32}$/i.test(mirror))
    ?.slice("pixeldrain:".length);
  const plan: BookPlan = {
    book: true,
    title: s.data.id,
    year: s.data.year,
    kind: "comic",
    season: s.season,
    unit,
    name: release.name,
    ...(release.quality !== undefined ? { quality: release.quality } : {}),
    source: pix ? "pixeldrain" : "getcomics",
    provider: "getcomics",
    ...(pix ? { ids: [pix] } : {}),
    ref: release.ref,
    ...(mirrors.length ? { mirrors } : {}),
    english: true,
    coverage,
    ...(parsed.kind === "range" && parsed.issueFrom && parsed.issueTo
      ? {
          volume: {
            number: 1,
            first: parsed.issueFrom,
            last: parsed.issueTo,
            edition: "listing-collection-" + parsed.issueFrom + "-" + parsed.issueTo,
          },
        }
      : {}),
  };
  return { plan, unit };
}
export interface Transport {
  transfer(job: Job, active: () => Promise<boolean>): Promise<"pending" | "bound">;
  stop(job: Job): Promise<void>;
}
export type TransferFailureClass = "retry" | "temporary" | "final" | "review";
const REVIEW_TRANSFER_CODES = new Set(["CHECKING_TIMEOUT"]);
const RETRY_TRANSFER_CODES = new Set([
  "LOW_SPACE",
  "VOLUME_OFFLINE",
  "RATE_LIMIT",
  "COOLDOWN",
  "BUDGET",
  "PIXELDRAIN_BUDGET",
  "PIXELDRAIN_QUOTA",
  "TRANSFER_BUSY",
  "QBIT_CONFIG",
  "MEGA_CONFIG",
]);
const TEMPORARY_TRANSFER_CODES = new Set([
  "TRANSFER_INTERRUPTED",
  "INTERRUPTED",
  "PROVIDER_HTTP",
  "PROVIDER_HTTP_5XX",
  "BAD_MAGIC_HTML",
  "TIMEOUT",
  "ETIMEDOUT",
  "PROVIDER_TIMEOUT",
  "PROVIDER_DNS",
  "PROVIDER_TEMPORARY",
  "TRANSFER_TIMEOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "ENOSPC",
  "EBUSY",
  "EPERM",
  "EACCES",
  "EIO",
  "EMFILE",
  "ENFILE",
  "EAGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ESTALE",
  "QBIT_AUTH",
  "PIXELDRAIN_AUTH",
  "PROVIDER_AUTH",
  "TORRENT_MISSING",
  "STOP_REQUIRED",
  "STALLED",
]);
const FINAL_TRANSFER_CODES = new Set([
  "PROVIDER_HTTP_4XX",
  "BAD_MAGIC_NO_LENGTH",
  "BAD_MAGIC_WRONG_TYPE",
]);
export function classifyTransferFailure(code: string): TransferFailureClass {
  if (REVIEW_TRANSFER_CODES.has(code)) return "review";
  if (RETRY_TRANSFER_CODES.has(code)) return "retry";
  if (TEMPORARY_TRANSFER_CODES.has(code) || code.startsWith("UND_ERR_")) return "temporary";
  if (FINAL_TRANSFER_CODES.has(code)) return "final";
  return "final";
}
function transferFailureCode(error: unknown) {
  if (error instanceof Error && /^[A-Z0-9_]{3,40}$/.test(error.message)) return error.message;
  const direct = (error as { code?: unknown } | null)?.code;
  if (typeof direct === "string" && /^[A-Z0-9_]{3,40}$/.test(direct)) return direct;
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause && typeof cause === "object") {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{3,40}$/.test(code)) return code;
  }
  return failure(error);
}
// A requested unit is verified only by its own available hash and matching
// source row, or (for collection-covered children) by an available parent with
// a non-null hash and matching source row. Never copy the parent hash.
export const VERIFIED_UNIT_SQL = `exists(
  select 1 from assets a
  where a.title=r.title and a.season=r.season and a.unit=u
    and a.state='available'
    and (
      (a.hash is not null and exists(select 1 from sources src where src.asset=a.id and src.hash=a.hash))
      or (a.covered_by is not null and exists(
            select 1 from assets p join sources ps on ps.asset=p.id and ps.hash=p.hash
            where p.id=a.covered_by and p.title=a.title and p.season=a.season
              and p.state='available' and p.hash is not null
          ))
    )
)`;
// Only searches the user explicitly disabled with /unacquire are skipped.
// Never-enabled searches (the default for ordinary confirmed requests) still
// run discovery without acquiring anything.
const userDisabledSql = (alias: string) =>
  `exists(select 1 from search_log l where l.request=${alias}.request and l.code='ACQUISITION_DISABLED')`;
// One shared rule for acquisition paths: a search is usable when it is enabled
// or was never enabled by the user (ordinary confirmed requests default to
// enabled=false). Only an explicit user disable blocks it.
const enabledSql = (alias: string) => `(${alias}.enabled or not ${userDisabledSql(alias)})`;
const searchActive = (s: { enabled: boolean; disabled?: boolean }) => s.enabled || !s.disabled;
export function shouldReplacePlannedStep(
  step:
    | { request: string; key: string; state: string; revision: number | string }
    | undefined,
  request: string,
  key: string,
  revision: number,
): boolean {
  return (
    !!step &&
    step.state === "planned" &&
    step.request === request &&
    (step.key !== key || Number(step.revision) !== revision)
  );
}

export class Searches {
  constructor(
    readonly state: State,
    private transport: Transport,
    private discovery = new Discovery(state),
    private load: (request: string, title: string) => Promise<Grant[]> = async (request, title) => [
      ...(await localEntries(state, request, title)),
      ...(await grants()),
    ],
  ) {}
  async due() {
    return (
      await this.state.pool.query(
        `select request from searches where phase in ('waiting','searching','transferring','review','processing') and ${enabledSql("searches")} and (due<=now() or expires<=now()) and not exists(select 1 from acquisition_steps a where a.request=searches.request and a.state in ('preparing','predownloading','prestaged','prestop')) order by due limit 20`,
      )
    ).rows as { request: string }[];
  }
  // Stale `processing` searches are excluded from due()/current(), so without
  // this they never reach `complete`. Fulfillment is positive, not the absence
  // of `needs_source`: every distinct requested unit must have a verified-ready
  // asset (state='available' with a hash-matching `sources` row, directly or
  // via an available `covered_by` parent), the search must still be enabled
  // and unexpired, and no acquisition/post-transfer step may be active.
  // `bound` is terminal success (verified asset queued for publication or
  // post-transfer handed off), so it does not block; active steps and active
  // post_transfers still do, and asset evidence still gates completion.
  // Assets are locked (by id) before searches so concurrent runs and
  // post-transfer publication cannot interleave; SKIP LOCKED on searches
  // keeps concurrent runs from double-counting or requeueing.
  async reconcile() {
    return this.state.tx(async (db) => {
      await db.query(
        "select a.id from assets a join searches s on s.phase='processing' and s.due<=now() join requests r on r.id=s.request and a.title=r.title and a.season=r.season and a.unit=any(r.units) order by a.id for update of a",
      );
      const rows = (
        await db.query(
          `select s.request from searches s join requests r on r.id=s.request
           where s.phase='processing' and ${enabledSql("s")} and s.due<=now() and s.expires>now()
             and cardinality(array(select distinct u from unnest(r.units) u))>0
             and not exists(
               select 1 from unnest(r.units) u
               where not (${VERIFIED_UNIT_SQL})
             )
             and not exists(select 1 from acquisition_steps a where a.request=s.request
               and a.state in ('preparing','predownloading','prestaged','prestop','planned','downloading','checking','staging'))
             and not exists(select 1 from post_transfers pt where pt.request=s.request
               and pt.state in ('pending','working','held'))
           order by s.due limit 50 for update of s skip locked`,
        )
      ).rows as { request: string }[];
      let count = 0;
      for (const { request } of rows) {
        const done = await db.query(
          `update searches set phase='complete',summary='Library verified',due=now(),changed=now() where request=$1 and phase='processing' and ${enabledSql("searches")}`,
          [request],
        );
        if (done.rowCount) {
          count++;
          await dropPendingProgressMessages(db, request);
          await journal(db, request, "COMPLETE", "Library verified", false);
        }
      }
      return count;
    });
  }
  private async current(id: string): Promise<Search | undefined> {
    const row = (
      await this.state.pool.query<Search & { audio_preference?: unknown; subtitle_preference?: unknown }>(
        `select s.*,s.expires<=now() expired,r.actor,t.data,r.season,r.units as requested,array(select unit from assets a where a.title=r.title and a.season=r.season and a.unit=any(r.units) and a.state='needs_source' order by unit) units,r.audio_preference,r.subtitle_preference,r.auto_approve,${userDisabledSql("s")} as disabled,exists(select 1 from search_log l where l.request=s.request and l.code='REVOKED') as revoked,exists(select 1 from assets pa join sources ps on ps.asset=pa.id and ps.volume_number is not null where pa.title=r.title and pa.season=r.season and pa.state in ('queued','published','available') and (ps.hash=pa.hash or pa.state in ('queued','published'))) as has_cover_parent from searches s join requests r on r.id=s.request join titles t on t.id=r.title where s.request=$1 and s.phase in ('searching','transferring','review','waiting','processing') and (s.due<=now() or s.expires<=now())`,
        [id],
      )
    ).rows[0];
    if (!row) return;
    const preferences = parseStoredMoviePreferences(row.audio_preference, row.subtitle_preference);
    return { ...row, ...(preferences ? { preferences } : {}) };
  }
  // A stored collection release covers its whole stated run. Newly created
  // request rows (or rows created after the original bind) are linked to that
  // existing stored copy instead of downloading the same release again. Only
  // the same title/season and a source row with the matching edition can cover.
  private async linkCoveredComic(id: string) {
    const search = (
      await this.state.pool.query(
        `select s.request,r.actor,s.revision,s.attempt,r.title,r.season,r.units,t.data
         from searches s join requests r on r.id=s.request join titles t on t.id=r.title
         where s.request=$1 and ${enabledSql("s")} and s.phase not in ('cancelled','expired','complete') and s.expires>now()`,
        [id],
      )
    ).rows[0] as
      | {
          request: string;
          actor: string;
          revision: number;
          attempt: number;
          title: string;
          season: number;
          units: number[];
          data: Search["data"];
        }
      | undefined;
    if (!search || search.data?.kind !== "comic") return;
    await this.state.tx(async (db) => {
      const parentAssets = (
        await db.query(
          `select a.id,a.state,a.filename
           from assets a
           where a.title=$1 and a.season=$2
             and a.state in ('queued','published','available')
             and exists(
               select 1 from sources s
               where s.asset=a.id and s.volume_number is not null
                 and (s.hash=a.hash or a.state in ('queued','published'))
             )
           order by a.id
           for update of a`,
          [search.title, search.season],
        )
      ).rows as { id: string; state: string; filename: string | null }[];
      if (!parentAssets.length) return;
      const parents: Array<{
        id: string;
        state: string;
        filename: string | null;
        volume_number: number;
        edition_id: string | null;
        release: Hit | null;
        decision: Parameters<typeof bookOffer>[2];
        pack: boolean;
      }> = [];
      for (const asset of parentAssets) {
        const row = (
          await db.query(
            `select s.volume_number,s.edition_id,st.request as step_request,st.key as step_key,d.release,d.decision,d.pack
             from sources s
             left join acquisition_steps st on st.asset=s.asset
             left join discoveries d on d.request=st.request and d.key=st.key
             where s.asset=$1
               and (s.hash=(select hash from assets where id=$1)
                 or (select state from assets where id=$1) in ('queued','published'))
             order by s.edition_id nulls last limit 1`,
            [asset.id],
          )
        ).rows[0] as
          | {
              volume_number: unknown;
              edition_id: string | null;
              release: Hit | null;
              decision: Parameters<typeof bookOffer>[2];
              pack: boolean;
            }
          | undefined;
        if (!row || !row.release || !Number.isSafeInteger(Number(row.volume_number))) continue;
        parents.push({
          id: asset.id,
          state: asset.state,
          filename: asset.filename,
          volume_number: Number(row.volume_number),
          edition_id: row.edition_id,
          release: row.release,
          decision: row.decision,
          pack: !!row.pack,
        });
      }
      if (!parents.length) return;
      const missing = (
        await db.query(
          `select id,unit from assets
           where title=$1 and season=$2 and unit=any($3::int[]) and state='needs_source'
           order by unit for update`,
          [search.title, search.season, search.units],
        )
      ).rows as { id: string; unit: number }[];
      for (const child of missing) {
        const unit = Number(child.unit);
        const probe = {
          request: search.request,
          actor: search.actor,
          revision: search.revision,
          attempt: search.attempt,
          data: search.data,
          season: search.season,
          units: [unit],
          requested: [unit],
        } as unknown as Search;
        for (const parent of parents) {
          const offer =
            bookOfferForUnits(probe, parent.release as Hit, parent.decision, parent.pack) ??
            chosenPlan(probe, parent.release as Hit);
          const volume = offer?.plan.volume;
          if (!offer || !volume) continue;
          if (offer.plan.title !== search.title || offer.plan.season !== search.season) continue;
          if (parent.edition_id && parent.edition_id !== volume.edition) continue;
          if (parent.volume_number !== volume.number) continue;
          if (unit < volume.first || unit > volume.last) continue;
          if (offer.plan.coverage?.length && !offer.plan.coverage.includes(unit)) continue;
          if (parent.state === "available") {
            await db.query(
              "update assets set state='available',covered_by=$2,filename=$3,report=jsonb_build_object('volume',$4::int,'shared',true),changed=now() where id=$1 and state='needs_source'",
              [child.id, parent.id, parent.filename, volume.number],
            );
          } else {
            await db.query(
              "update assets set state='covered',covered_by=$2,changed=now() where id=$1 and state='needs_source'",
              [child.id, parent.id],
            );
          }
          break;
        }
      }
    });
  }
  private async comicTitleYears(
    title: Search["data"],
    queryable: Pick<PoolClient, "query"> = this.state.pool,
  ) {
    if (title.kind !== "comic") return [];
    const names = [
      ...new Set(
        [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])]
          .filter((value): value is string => typeof value === "string" && !!value.trim())
          .map((value) => value.toLowerCase()),
      ),
    ];
    if (!names.length) return [];
    try {
      const rows = (
        await queryable.query(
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
          [names, title.id, JSON.stringify(names)],
        )
      ).rows as { year?: unknown }[];
      return rows
        .map((row) => Number(row.year))
        .filter((year) => Number.isSafeInteger(year) && year > 0);
    } catch {
      return [];
    }
  }
  private async otherComicRunYears(title: Search["data"]) {
    return this.comicTitleYears(title);
  }
  private async change(s: Search, callback: (db: PoolClient) => Promise<void>) {
    return this.state.tx(async (db) => {
      const found = await db.query(
        "select request from searches where request=$1 and revision=$2 and phase<>'cancelled' for update",
        [s.request, s.revision],
      );
      if (!found.rowCount) return false;
      await callback(db);
      return true;
    });
  }
  private async set(
    s: Search,
    phase: string,
    summary: string,
    delay: number,
    alert = true,
    extendExpiresSeconds = 0,
  ) {
    await this.change(s, async (db) => {
      await db.query(
        "update searches set phase=$2,summary=$3,due=now()+$4*interval '1 second',changed=now(),expires=case when $5::int > 0 then greatest(expires,now()+$5::int * interval '1 second') else expires end where request=$1",
        [s.request, phase, summary, delay, extendExpiresSeconds],
      );
      if (s.summary !== summary || s.phase !== phase)
        await journal(db, s.request, phase.toUpperCase(), summary, alert && s.summary !== summary);
    });
  }
  private async exhaustedTemporary(s: Search, job: Job, key: string, delay?: number) {
    const others = await this.state.pool.query(
      "select release from discoveries where request=$1 and attempt=$2 and key<>$3 and not rejected and decision->>'outcome'<>'reject' limit 50",
      [s.request, s.attempt, key],
    );
    if (others.rows.some((row) => storedSeedsConfirmed(row.release))) {
      await this.transport.stop(job).catch(() => undefined);
      await this.state.pool.query(
        "update acquisition_steps set state='failed',error='PROVIDER_TEMPORARY',changed=now() where asset=$1 and state in ('planned','downloading','checking','staging')",
        [job.asset],
      );
      return this.set(
        s,
        "transferring",
        "Evaluating alternatives after PROVIDER_TEMPORARY",
        1,
        false,
      );
    }
    let wait = delay;
    if (wait === undefined) {
      const step = (
        await this.state.pool.query("select changed from acquisition_steps where asset=$1", [
          job.asset,
        ])
      ).rows[0] as { changed?: Date | string } | undefined;
      const changed =
        step?.changed instanceof Date
          ? step.changed.getTime()
          : Date.parse(String(step?.changed ?? ""));
      wait =
        Number.isFinite(changed) && changed > Date.now()
          ? Math.max(1, Math.ceil((changed - Date.now()) / 1000))
          : 86400;
    }
    return this.set(
      s,
      "transferring",
      "Source temporarily unavailable after retries. Retrying slowly.",
      wait,
      true,
    );
  }
  private async chosenListings(request: string, db?: PoolClient): Promise<ChosenListingRow[]> {
    const query =
      "select l.provider,l.name,l.series,l.year,l.ref,l.kind,l.format,l.issue,l.issue_from,l.issue_to from comic_intake_listings l join comic_intakes i on i.id=l.intake_id where i.request=$1 and l.chosen order by l.idx";
    const result = db
      ? await db.query(query, [request])
      : await this.state.pool.query(query, [request]);
    return result.rows as ChosenListingRow[];
  }
  private async save(
    s: Search,
    hits: Hit[],
    notes: string[],
    options: { countAttempt?: boolean; logNotes?: boolean } = {},
  ) {
    const increment = options.countAttempt === false ? 0 : 1;
    const logNotes = options.logNotes !== false;
    let fitContext: ComicListingFitContext | undefined;
    if (s.data.kind === "comic") {
      fitContext = {
        otherListings: hits
          .map((hit) => hit.name)
          .filter((name): name is string => typeof name === "string" && !!name.trim()),
        otherRunYears: await this.comicTitleYears(s.data),
      };
    }
    let rows = decide(s, hits, undefined, fitContext)
      .map((verdict) => bookDecision(s, verdict, undefined, fitContext));
    if (s.data.kind === "comic") {
      const chosen = await this.chosenListings(s.request);
      if (chosen.length)
        rows = rows.map((row) => {
          if (row.outcome !== "reject") return row;
          const requested = sortedUnits(s.requested ?? s.units);
          const fit = comicListingFit(s.data, row.hit, requested, fitContext);
          if (fit.rejected || !fit.workMatch || !fit.yearOk) return row;
          return {
            ...row,
            outcome: "review",
            units: sortedUnits(fitCoverage(fit, requested)),
            reasons: row.reasons.filter(
              (reason) => !["spin-off or different title", "collection instead of issues", "alternate edition"].includes(reason),
            ),
          };
        });
      // Broad comic searches can return many unrelated rejects. Keep every
      // review/candidate row and bound the noisy reject tail persisted.
      const nonRejects = rows.filter((row) => row.outcome !== "reject");
      const rejects = rows
        .filter((row) => row.outcome === "reject")
        .slice(0, MAX_PERSISTED_COMIC_REJECTS);
      rows = [...nonRejects, ...rejects].slice(0, 300);
    } else rows = rows.slice(0, 300);
    if (s.data.kind === "comic") {
      for (const row of rows) {
        const offer = bookOffer(s, row.hit, row, false, undefined, fitContext);
        if (!offer?.plan.volume || !offer.plan.coverage?.length) continue;
        const volume = offer.plan.volume;
        const target = row as unknown as Record<string, unknown>;
        target.planFiles = [
          {
            ...(offer.plan.file ? { file: offer.plan.file } : {}),
            kind: "volume",
            number: volume.number,
            coverage: offer.plan.coverage,
            quality: offer.plan.quality ?? 0,
            editionId: volume.edition,
            editionFirst: volume.first,
            editionLast: volume.last,
            ...(offer.plan.quality !== undefined ? { editionQuality: offer.plan.quality } : {}),
          },
        ];
      }
    }
    if (s.mangaCollection && s.mangaPlan) {
      const planFiles = new Map<string, Record<string, unknown>[]>();
      for (const selected of s.mangaPlan.selected) {
        const list = planFiles.get(selected.hitKey) ?? [];
        if (list.length >= 200) continue;
        list.push({
          ...(selected.file ? { file: selected.file } : {}),
          kind: selected.kind,
          number: selected.number,
          coverage: selected.coverage,
          adds: selected.adds,
          quality: selected.quality,
          ...(selected.editionId ? { editionId: selected.editionId } : {}),
          ...(selected.editionFirst ? { editionFirst: selected.editionFirst } : {}),
          ...(selected.editionLast ? { editionLast: selected.editionLast } : {}),
          ...(selected.editionQuality !== undefined
            ? { editionQuality: selected.editionQuality }
            : {}),
        });
        planFiles.set(selected.hitKey, list);
      }
      for (const row of rows) {
        const files = planFiles.get(row.key);
        const target = row as unknown as Record<string, unknown>;
        if (files) target.planFiles = files;
        if (row.wholeEdition) {
          target.planMissing = [];
          target.planNeeds = [row.wholeEdition.note];
          notes = [...notes, "PLAN · " + row.wholeEdition.note];
        } else {
          target.planMissing = s.mangaPlan.missingUnits;
          target.planNeeds = s.mangaPlan.needs;
        }
      }
      for (const need of s.mangaPlan.needs) notes = [...notes, "PLAN · " + need];
    }
    const payload = rows.map(({ hit, ...decision }, priority) => ({
      key: decision.key,
      release: hit,
      decision,
      priority,
    }));
    const done = await this.state.tx(async (db) => {
      const found = await db.query(
        "select request from searches where request=$1 and revision=$2 and phase<>'cancelled' and phase not in ('complete','expired') for update",
        [s.request, s.revision],
      );
      if (!found.rowCount) return false;
      const staged = await db.query(
        "select 1 from acquisition_steps where request=$1 and state in ('preparing','predownloading','prestaged','prestop') limit 1",
        [s.request],
      );
      if (staged.rowCount) return false;
      if (increment)
        await db.query("update searches set attempt=attempt+1,changed=now() where request=$1", [
          s.request,
        ]);
      await db.query(
        "insert into discoveries(request,key,release,decision,priority,attempt) select $1,key,release,decision,priority,$2 from jsonb_to_recordset($3) as r(key text,release jsonb,decision jsonb,priority integer) on conflict(request,key) do update set attempt=$2,priority=excluded.priority,release=excluded.release,decision=excluded.decision,accepted=case when (discoveries.release->>'infoHash') is distinct from (excluded.release->>'infoHash') then false else discoveries.accepted end",
        [s.request, s.attempt + increment, JSON.stringify(payload)],
      );
      if (logNotes) {
        const uniqueNotes = [...new Set(notes)];
        if (uniqueNotes.length) {
          const known = new Set(
            (
              await db.query(
                "select detail from search_log where request=$1 and code='QUERY' and happened>=date_trunc('day',now()) order by id desc limit 500",
                [s.request],
              )
            ).rows.map((row: { detail?: unknown }) => String(row.detail ?? "")),
          );
          for (const n of uniqueNotes) if (!known.has(n)) await journal(db, s.request, "QUERY", n);
        }
      }
      return true;
    });
    if (done && increment) s.attempt++;
    return done;
  }
  private async blockedPackUnits(request: string, db?: Pick<PoolClient, "query">) {
    let rows: Array<{ key?: unknown; unit?: unknown }>;
    try {
      const result = db
        ? await db.query(
            "select st.key,a.unit from acquisition_steps st join assets a on a.id=st.asset where st.request=$1 and st.error='UNSUPPORTED_IMAGE_PAGE'",
            [request],
          )
        : await this.state.pool.query(
            "select st.key,a.unit from acquisition_steps st join assets a on a.id=st.asset where st.request=$1 and st.error='UNSUPPORTED_IMAGE_PAGE'",
            [request],
          );
      rows = result.rows as Array<{ key?: unknown; unit?: unknown }>;
    } catch {
      rows = [];
    }
    const blocked = new Map<string, Set<number>>();
    for (const row of rows) {
      const key = typeof row.key === "string" ? row.key : "";
      const unit = Number(row.unit);
      if (!key || !Number.isSafeInteger(unit) || unit < 1) continue;
      const set = blocked.get(key) ?? new Set<number>();
      set.add(unit);
      blocked.set(key, set);
    }
    return blocked;
  }
  private offerTarget(s: Search, key: string, blocked: Map<string, Set<number>>): Search {
    const blockedUnits = blocked.get(key);
    if (!blockedUnits?.size) return s;
    const units = s.units.filter((unit) => !blockedUnits.has(unit));
    return units.length === s.units.length ? s : { ...s, units };
  }
  private async autoApprove(
    s: Search,
    discoveryKey: string,
    fitContext?: ComicListingFitContext,
  ) {
    return this.state.tx(async (db) => {
      const found = await db.query(
        `select s.attempt from searches s join requests r on r.id=s.request where s.request=$1 and s.revision=$2 and s.phase<>'cancelled' and s.phase not in ('complete','expired','processing') and ${enabledSql("s")} and s.expires>now() and (r.auto_approve or exists(select 1 from discoveries d where d.request=s.request and d.key=$3 and not d.rejected and d.decision->>'outcome'<>'reject')) for update of s`,
        [s.request, s.revision, discoveryKey],
      );
      if (!found.rowCount) return false;
      const attempt = Number(found.rows[0].attempt);
      const rows = (
        await db.query(
          "select key,release,decision,pack from discoveries where request=$1 and attempt=$2 and not rejected and decision->>'outcome'<>'reject' order by priority,key for update",
          [s.request, attempt],
        )
      ).rows as Array<{
        key: string;
        release: Hit;
        decision: Parameters<typeof bookOffer>[2];
        pack: boolean;
      }>;
      const current = rows.find((row) => row.key === discoveryKey);
      if (!current) return false;
      const blockedPackUnits = await this.blockedPackUnits(s.request, db);
      const requested = sortedUnits(s.requested ?? s.units);
      const remaining = sortedUnits(s.units);
      let evidenceNames: string[] = [];
      try {
        const evidenceRows = (
          await db.query(
            `select release->>'name' as name from discoveries
             where request=$1 and attempt=$2 and release->>'name' is not null
             order by priority,key limit 500`,
            [s.request, attempt],
          )
        ).rows as { name?: unknown }[];
        evidenceNames = evidenceRows
          .map((row) => (typeof row.name === "string" ? row.name : ""))
          .filter(Boolean);
      } catch {
        evidenceNames = [];
      }
      const evidenceTitleYears = await this.comicTitleYears(s.data, db);
      const effectiveContext: ComicListingFitContext = {
        otherListings: evidenceNames.length
          ? evidenceNames
          : (fitContext?.otherListings ?? []),
        otherRunYears: evidenceTitleYears.length
          ? evidenceTitleYears
          : (fitContext?.otherRunYears ?? []),
      };
      const chosen = await this.chosenListings(s.request, db);
      let activeChosen = chosen;
      let approvalScope: "comic" | "mangaEdition" | "mangaChapter" = "comic";
      if (chosen.length) {
        const failedRows = (
          await db.query(
            "select release from discoveries where request=$1 and rejected and (reject_source='auto' or reject_source is null)",
            [s.request],
          )
        ).rows as { release: Hit }[];
        if (failedRows.length)
          activeChosen = chosen.filter(
            (entry) => !failedRows.some((row) => chosenListingMatches(row.release, entry)),
          );
      }
      const chosenFailed = chosen.length > 0 && activeChosen.length === 0;
      let approvedKeys: string[] = [];
      if (activeChosen.length) {
        const matched: Array<{
          key: string;
          listingCoverage: number[];
          planCoverage: number[];
        }> = [];
        for (const entry of activeChosen) {
          const row = rows.find((candidate) => chosenListingMatches(candidate.release, entry));
          if (!row) return false;
          const offer =
            chosenPlan(s, row.release) ??
            bookOfferForUnits(
              this.offerTarget(s, row.key, blockedPackUnits),
              row.release,
              row.decision,
              !!row.pack,
              effectiveContext,
            );
          if (!offer) return false;
          const fit = comicListingFit(s.data, row.release, requested, effectiveContext);
          let listingCoverage = sortedUnits(fitCoverage(fit, requested));
          if (!listingCoverage.length) {
            const parsedListing = parseListingName({
              provider: row.release.provider,
              ref: row.release.ref,
              name: row.release.name,
            });
            listingCoverage = parsedListing ? sortedUnits(listingUnits(parsedListing)) : [];
          }
          if (
            !listingCoverage.length ||
            (!listingCoverage.every((unit) => requested.includes(unit)) &&
              !requested.every((unit) => listingCoverage.includes(unit)))
          )
            return false;
          const planCoverage = sortedUnits(offer.plan.coverage ?? [offer.unit]);
          if (!planCoverage.length || !planCoverage.every((unit) => remaining.includes(unit)))
            return false;
          if (offer.plan.title !== s.data.id || offer.plan.year !== s.data.year) return false;
          matched.push({ key: row.key, listingCoverage, planCoverage });
        }
        const coveredListings: number[] = [];
        const coveredPlan: number[] = [];
        for (const entry of matched) {
          if (entry.listingCoverage.some((unit) => coveredListings.includes(unit))) return false;
          if (entry.planCoverage.some((unit) => coveredPlan.includes(unit))) return false;
          coveredListings.push(...entry.listingCoverage);
          coveredPlan.push(...entry.planCoverage);
        }
        if (!requested.every((unit) => coveredListings.includes(unit))) return false;
        if (!sameUnits(sortedUnits(coveredPlan), remaining)) return false;
        approvedKeys = [...new Set(matched.map((entry) => entry.key))];
      } else if (s.data.kind === "manga") {
        const offer = bookOffer(
          this.offerTarget(s, current.key, blockedPackUnits),
          current.release,
          current.decision,
          !!current.pack,
          undefined,
          effectiveContext,
        );
        if (!offer?.plan.complete) return false;
        if (offer.plan.title !== s.data.id || offer.plan.year !== s.data.year) return false;
        const requested = sortedUnits(s.requested ?? s.units);
        const coverage = sortedUnits(offer.plan.coverage ?? [offer.unit]);
        if (offer.plan.wholeEdition) {
          if (!requested.length || !requested.every((unit) => coverage.includes(unit))) return false;
          approvalScope = "mangaEdition";
        } else if (anthologyChapterOffer(s, current.release, offer)) {
          if (!coverage.length || !coverage.every((unit) => s.units.includes(unit))) return false;
          approvalScope = "mangaChapter";
        } else return false;
        approvedKeys = [discoveryKey];
      } else {
        const candidate = (row: (typeof rows)[number]) => {
          if (s.data.kind !== "comic" || row.release.grant || row.release.extra || row.pack) return;
          const offer = bookOfferForUnits(
            this.offerTarget(s, row.key, blockedPackUnits),
            row.release,
            row.decision,
            !!row.pack,
            effectiveContext,
          );
          if (!offer) return;
          const fit = comicListingFit(s.data, row.release, requested, effectiveContext);
          if (!fit.workMatch || !fit.yearOk || !fit.autoSafe) return;
          if (offer.plan.title !== s.data.id || offer.plan.year !== s.data.year) return;
          const coverage = sortedUnits(offer.plan.coverage ?? [offer.unit]);
          if (!coverage.length || !coverage.every((unit) => requested.includes(unit))) return;
          const listingCoverage = sortedUnits(fitCoverage(fit, requested));
          if (!offer.plan.complete && !sameUnits(listingCoverage, coverage)) return;
          if (offer.plan.complete && !requested.every((unit) => listingCoverage.includes(unit)))
            return;
          return { row, offer, coverage };
        };
        const completeOffer = bookOfferForUnits(
          this.offerTarget(s, current.key, blockedPackUnits),
          current.release,
          current.decision,
          !!current.pack,
          effectiveContext,
        );
        const single = exactComicAutoApproval(
          s,
          current.release,
          current.decision,
          !!current.pack,
          effectiveContext,
        );
        if (completeOffer?.plan.complete) {
          const fit = comicListingFit(s.data, current.release, requested, effectiveContext);
          if (!fit.workMatch || !fit.yearOk || !fit.full) return false;
          if (!fit.autoSafe) return false;
          if (completeOffer.plan.title !== s.data.id || completeOffer.plan.year !== s.data.year)
            return false;
          approvedKeys = [discoveryKey];
        } else if (single) {
          const currentFit = comicListingFit(s.data, current.release, requested, effectiveContext);
          if (!currentFit.workMatch || !currentFit.yearOk || !currentFit.autoSafe) return false;
          for (const other of rows) {
            if (other.key === discoveryKey) continue;
            if (!storedSeedsConfirmed(other.release)) continue;
            const otherOffer = bookOfferForUnits(
              this.offerTarget(s, other.key, blockedPackUnits),
              other.release,
              other.decision,
              !!other.pack,
              effectiveContext,
            );
            if (!otherOffer) continue;
            const fit = comicListingFit(s.data, other.release, requested, effectiveContext);
            if (
              !fit.workMatch ||
              !fit.yearOk ||
              !sameUnits(sortedUnits(fitCoverage(fit, requested)), requested)
            )
              return false;
          }
          approvedKeys = [discoveryKey];
        } else {
          const exact = rows
            .map((row) => candidate(row))
            .filter((entry): entry is NonNullable<typeof entry> => !!entry);
          if (!exact.some((entry) => entry.row.key === discoveryKey)) return false;
          const unique = new Map<string, (typeof exact)[number]>();
          for (const entry of exact) {
            const key = entry.coverage.join(",");
            if (!unique.has(key)) unique.set(key, entry);
          }
          const picked = [...unique.values()].sort(
            (a, b) => a.coverage[0]! - b.coverage[0]! || b.coverage.length - a.coverage.length,
          );
          const covered: number[] = [];
          const selected: typeof exact = [];
          for (const entry of picked) {
            if (entry.coverage.some((unit) => covered.includes(unit))) continue;
            covered.push(...entry.coverage);
            selected.push(entry);
          }
          if (selected.length < 2 || !sameUnits(sortedUnits(covered), requested)) return false;
          if (!selected.some((entry) => entry.row.key === discoveryKey)) return false;
          const pickedKeys = new Set(selected.map((entry) => entry.row.key));
          for (const row of rows) {
            if (pickedKeys.has(row.key)) continue;
            if (!storedSeedsConfirmed(row.release)) continue;
            const offer = bookOfferForUnits(
              this.offerTarget(s, row.key, blockedPackUnits),
              row.release,
              row.decision,
              !!row.pack,
              effectiveContext,
            );
            if (!offer) continue;
            const fit = comicListingFit(s.data, row.release, requested, effectiveContext);
            if (
              !fit.workMatch ||
              !fit.yearOk ||
              fitCoverage(fit, requested).some((unit) => requested.includes(unit))
            )
              return false;
          }
          approvedKeys = selected.map((entry) => entry.row.key);
        }
      }
      await db.query("update searches set enabled=true where request=$1", [s.request]);
      for (const key of approvedKeys)
        await db.query(
          "update discoveries set accepted=true where request=$1 and key=$2",
          [s.request, key],
        );
      const summary =
        "Approved " +
        s.request.slice(0, 8) +
        " " +
        discoveryKey.slice(0, 12) +
        (approvedKeys.length > 1 ? " and " + (approvedKeys.length - 1) + " more" : "") +
        (chosen.length && !chosenFailed
          ? " once automatically for the chosen comic listing. No standing trust, pack or bypass is created."
          : approvalScope === "mangaEdition"
            ? " once automatically for this complete manga edition. No standing trust, pack or bypass is created."
            : approvalScope === "mangaChapter"
              ? " once automatically for this verified chapter file. No standing trust, pack or bypass is created."
              : " once automatically for this exact comic request. No standing trust, pack or bypass is created.");
      await db.query(
        "update searches set phase='transferring',due=now(),changed=now(),revision=revision+1,summary=$2,expires=case when expires<=now() then now()+interval '30 days' else expires end where request=$1",
        [s.request, summary],
      );
      await journal(db, s.request, "AUTO_APPROVED", summary);
      return true;
    });
  }
  private async firstSearchReport(
    s: Search,
    recentNotes: string[] = [],
  ): Promise<string | undefined> {
    try {
      const logs = (
        await this.state.pool.query(
          "select detail from search_log where request=$1 and code='QUERY' and happened>=date_trunc('day',now()) order by id desc limit 80",
          [s.request],
        )
      ).rows as { detail: string }[];
      // A provider/budget stop is not a completed full search; keep the
      // existing limited-search wording for that case.
      if (
        [...logs, ...recentNotes.map((detail) => ({ detail }))].some((row) =>
          /\b(?:BUDGET(?:_SHARE)?|COOLDOWN|RATE_LIMIT|ACCESS_REQUIRED|LAYOUT_CHANGED|SEARCH_CHANGED|PROVIDER_[A-Z_]+)\b/.test(
            String(row.detail),
          ),
        )
      )
        return undefined;
      const discoveries = (
        await this.state.pool.query(
          "select release->>'name' as name, decision->>'outcome' as outcome, decision->'reasons' as reasons from discoveries where request=$1 and attempt=$2 order by priority,key limit 60",
          [s.request, s.attempt],
        )
      ).rows as { name?: string; outcome?: string; reasons?: unknown }[];
      const searched = [
        ...new Set(
          logs.map((row) => {
            const parts = String(row.detail).split(" \u00b7 ");
            const label = (parts[0] ?? "").trim();
            const query = (parts[1] ?? "").trim();
            return query ? label + ": " + query : label;
          }),
        ),
      ].filter(Boolean);
      const shown = searched.slice(0, 6).map((item) => item.slice(0, 90));
      const moreQueries = Math.max(0, searched.length - shown.length);
      const seen = discoveries
        .filter((row) => typeof row.name === "string" && row.name.trim())
        .map((row) => {
          const reasons = Array.isArray(row.reasons)
            ? row.reasons
                .map(String)
                .filter(
                  (reason) =>
                    reason &&
                    !reason.startsWith("ranking:") &&
                    reason !== "needs authorized file manifest",
                )
            : [];
          return (
            '"' +
            String(row.name).slice(0, 70) +
            '"' +
            (reasons.length ? " (" + reasons.slice(0, 2).join(", ") + ")" : "")
          );
        });
      const uniqueSeen = [...new Set(seen)];
      const counts = new Map<string, number>();
      for (const row of discoveries) {
        const reasons = Array.isArray(row.reasons) ? row.reasons.map(String) : [];
        for (const reason of reasons)
          if (
            reason &&
            !reason.startsWith("ranking:") &&
            reason !== "needs authorized file manifest"
          )
            counts.set(reason, (counts.get(reason) ?? 0) + 1);
      }
      const topReasons = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([reason, count]) => reason + " x" + count);
      const seenText = uniqueSeen.length
        ? uniqueSeen.slice(0, 4).join("; ") +
          (uniqueSeen.length > 4 ? " (+" + (uniqueSeen.length - 4) + " more)" : "")
        : "no listings returned";
      return (
        "No viable match on first full search. Searched " +
        searched.length +
        ": " +
        (shown.join("; ") || "none") +
        (moreQueries ? " (+" + moreQueries + " more)" : "") +
        ". Seen: " +
        seenText +
        ". Refused: " +
        (topReasons.join("; ") || "none") +
        ". Retrying daily for up to 30 days. See /history " +
        s.request.slice(0, 8) +
        "."
      );
    } catch {
      return undefined;
    }
  }
  private mangaUnresolvedNeedIsRelevant(
    need: MangaCollectionNeed,
    editions: Map<number, MangaEditionMapping[]>,
    missing: readonly number[],
  ) {
    const overlaps = (mapping: MangaEditionMapping) =>
      missing.some((unit) => unit >= mapping.start && unit <= mapping.end);
    if (need.kind === "volume" && Number.isSafeInteger(need.number) && (need.number as number) > 0) {
      const resolved = verifiedMangaVolume(editions, need.number as number);
      if (resolved.ambiguous?.length) return resolved.ambiguous.some(overlaps);
      if (resolved.mapping) return overlaps(resolved.mapping);
      return true;
    }
    if (need.kind !== "range" && need.kind !== "release") return false;
    const text = [need.release, need.file, need.reason].filter(Boolean).join(" ");
    const range = text.match(/\bv(?:ol(?:ume)?)?\.?\s*(\d{1,4})\s*[-~]\s*v?(\d{1,4})\b/i);
    const volumes: number[] = [];
    if (range) {
      const first = Math.max(1, Number(range[1]));
      const last = Math.min(Math.max(first, Number(range[2])), first + 500);
      for (let volume = first; volume <= last; volume++) volumes.push(volume);
    } else {
      const single = text.match(/\b(?:vol(?:ume)?|v)\.?\s*(\d{1,4})\b/i);
      if (single) volumes.push(Number(single[1]));
    }
    if (!volumes.length) return true;
    for (const volume of volumes) {
      const resolved = verifiedMangaVolume(editions, volume);
      if (resolved.ambiguous?.length) {
        if (resolved.ambiguous.some(overlaps)) return true;
        continue;
      }
      if (resolved.mapping) {
        if (overlaps(resolved.mapping)) return true;
        continue;
      }
      // An unmapped volume has unknown chapter coverage, so it may still
      // address the missing chapters until a verified mapping is supplied.
      return true;
    }
    return false;
  }
  private mangaMappingReview(s: Search) {
    if (!s.mangaCollection || !s.units.length) return undefined;
    const unresolved = s.mangaPlan?.unresolved ?? [];
    if (!unresolved.length) return undefined;
    const editions = eligibleMangaEditions(s.editions);
    const missing = formatMangaUnits(s.units);
    const relevant = unresolved.filter((need) =>
      this.mangaUnresolvedNeedIsRelevant(need, editions, s.units),
    );
    const ambiguous = unresolved.filter(
      (need) => need.kind === "volume" && /ambiguous verified English edition mappings/i.test(need.reason),
    );
    const conflicts = unresolved.filter(
      (need) => need.kind === "volume" && /conflicting edition tag/i.test(need.reason),
    );
    const coverage = verifiedMangaCoverageText(s.editions);
    const reasons: string[] = [];
    for (const list of [ambiguous, conflicts]) {
      if (!list.length) continue;
      const unique = [...new Set(list.map((need) => need.reason.replace(/\s+/g, " ").trim()))];
      reasons.push(unique.slice(0, 2).join(" "));
    }
    if (coverage) reasons.push("verified English edition mappings cover only " + coverage);
    else if (!ambiguous.length && !conflicts.length) reasons.push("no verified English edition mapping");
    const volumes = [
      ...new Set(
        relevant
          .filter(
            (need) =>
              need.kind === "volume" &&
              Number.isSafeInteger(need.number) &&
              (need.number as number) > 0,
          )
          .map((need) => need.number as number),
      ),
    ].sort((a, b) => a - b);
    const listings = [
      ...new Set(
        relevant
          .map((need) => (need.release || need.file || "").replace(/\s+/g, " ").trim())
          .filter(Boolean),
      ),
    ].sort((a, b) => a.localeCompare(b));
    const candidates: string[] = [];
    if (volumes.length)
      candidates.push(
        (volumes.length === 1 ? "volume " : "volumes ") + formatMangaUnits(volumes),
      );
    if (listings.length) {
      const shown = listings.slice(0, 3).map((listing) => listing.slice(0, 90));
      candidates.push(
        shown.join("; ") +
          (listings.length > shown.length ? "; +" + (listings.length - shown.length) + " more" : ""),
      );
    }
    const reasonText = reasons
      .map((reason) => (/[.!]$/.test(reason) ? reason : reason + "."))
      .join(" ");
    const cappedReason = reasonText.slice(0, 360) + (reasonText.length > 360 ? " …" : "");
    const opening =
      "Review required for uncovered chapters " + missing + ": " + cappedReason;
    const note = " Volume ranges are not inferred.";
    const action =
      " Import verified English edition mappings or add exact chapter files, then /retry " +
      s.request.slice(0, 8) +
      ".";
    let evidence = "";
    if (candidates.length) {
      const raw =
        "Available Nyaa volume/collection candidate(s): " + candidates.join("; ") + ".";
      const budget = Math.max(0, 900 - opening.length - note.length - action.length);
      evidence =
        raw.length <= budget
          ? raw
          : budget > 20
            ? raw.slice(0, budget - 2).trimEnd() + "…"
            : "";
    }
    return opening + (evidence ? " " + evidence : "") + note + action;
  }
  private anthologyRetryable(s: Search) {
    return !!s.mangaCollection && mangaAnthologyGapEligible(s);
  }
  private async anthologyRetriesToday(s: Search) {
    try {
      const result = await this.state.pool.query(
        "select count(*)::int as n from search_log where request=$1 and code='ANTHOLOGY_RETRY' and happened>=date_trunc('day',now())",
        [s.request],
      );
      const count = Number(result.rows[0]?.n ?? 0);
      return Number.isFinite(count) && count >= 0 ? count : 0;
    } catch {
      return s.attempt;
    }
  }
  private async recordAnthologyRetry(s: Search) {
    try {
      await this.state.pool.query(
        "insert into search_log(request,code,detail) values($1,'ANTHOLOGY_RETRY',$2)",
        [s.request, this.anthologyRetrySummary(s)],
      );
    } catch {
      // Bounded retry bookkeeping must not fail the search.
    }
  }
  private anthologyRetrySummary(s: Search) {
    const needs = s.mangaPlan?.needs ?? [];
    return (
      "Uncovered chapters " +
      formatMangaUnits(s.units) +
      ": searching weekly anthology packs for missing chapters." +
      (needs.length ? " " + needs.slice(0, 2).join(" ") : "") +
      " See /history " +
      s.request.slice(0, 8) +
      "."
    );
  }
  private async budgetSummary(s: Search, details: string[]) {
    const entries = budgetEntries(details);
    if (!entries.length) return undefined;
    const groups = new Map<string, { provider: string; host: string; budget: boolean; share: boolean }>();
    for (const entry of entries) {
      const group = groups.get(entry.provider) ?? {
        provider: entry.provider,
        host: entry.host,
        budget: false,
        share: false,
      };
      if (entry.code === "BUDGET") group.budget = true;
      else group.share = true;
      groups.set(entry.provider, group);
    }
    const dailyHosts = [
      ...new Set(
        [...groups.values()].filter((group) => group.budget).map((group) => group.host),
      ),
    ];
    const sharedUsed = new Map<string, number>();
    if (dailyHosts.length) {
      try {
        const rows = (
          await this.state.pool.query(
            "select provider,used from discovery_shared_budget where day=current_date and provider = any($1::text[])",
            [dailyHosts],
          )
        ).rows as { provider?: unknown; used?: unknown }[];
        for (const row of rows) {
          if (typeof row.provider !== "string") continue;
          const used = Number(row.used);
          if (Number.isFinite(used)) sharedUsed.set(row.provider, used);
        }
      } catch {
        // Fall back to recorded detail codes when shared usage cannot be read.
      }
    }
    const dailyProviders: string[] = [];
    const shareProviders: string[] = [];
    for (const group of groups.values()) {
      const used = sharedUsed.get(group.host);
      // A per-request quota can be recorded as BUDGET when the request hits its
      // hard cap before the provider total does. Shared usage below the daily
      // budget proves the provider limit was not reached.
      const providerWide =
        group.budget && (used === undefined || used >= discoveryDailyBudget(group.host));
      if (providerWide) dailyProviders.push(group.provider);
      else if (group.share || group.budget) shareProviders.push(group.provider);
    }
    if (!dailyProviders.length && shareProviders.length) {
      return {
        text:
          "Limited search: this request's daily share of " +
          shareProviders.join(" and ") +
          " searches is reserved for other work. Will try again shortly. See /history " +
          s.request.slice(0, 8) +
          ".",
        delay: 60,
      };
    }
    if (!dailyProviders.length) return undefined;
    const reset = (
      await this.state.pool.query(
        "select to_char(date_trunc('day', now()) + interval '1 day', 'YYYY-MM-DD HH24:MI TZ') as at, extract(epoch from (date_trunc('day', now()) + interval '1 day' - now())) as seconds",
      )
    ).rows[0] as { at?: string; seconds?: number } | undefined;
    const at = reset?.at ?? "00:00";
    const delay = Math.max(1, Math.ceil(Number(reset?.seconds ?? 3600)));
    const shareText = shareProviders.length
      ? " This request's daily share of " +
        shareProviders.join(" and ") +
        " searches is reserved for other work."
      : "";
    return {
      text:
        "Limited search: daily " +
        dailyProviders.join(" and ") +
        " search limit reached." +
        shareText +
        " Will try again at " +
        at +
        " when the limit resets. See /history " +
        s.request.slice(0, 8) +
        ".",
      delay,
    };
  }
  private async choose(s: Search, entries: Grant[], recentNotes: string[] = []) {
    let choices = (
      await this.state.pool.query(
        "select d.*,ts.actor is not null trusted from discoveries d left join trusted_sources ts on ts.actor=$3 and ts.kind=$4 and ts.identity=(d.release->>'provider')||'/'||(d.release->>'issuer') where request=$1 and attempt=$2 and not rejected and decision->>'outcome'<>'reject' order by priority,key",
        [s.request, s.attempt, s.actor, s.data.kind],
      )
    ).rows.filter((row) => storedSeedsConfirmed(row.release));
    const blockedPackUnits = await this.blockedPackUnits(s.request);
    const oneTime = new Map<string, { unit: number }>();
    if (await hasApprovalRights(this.state.pool, s.actor)) {
      for (const row of choices) {
        if (!row.accepted || row.release?.grant) continue;
        const target = {
          kind: s.data.kind,
          season: s.season,
          units: s.units,
          title_data: s.data,
        };
        if (!telegramVideoEligible(target, row)) continue;
        const [verdict] = decide(s, [row.release as Hit]);
        if (!verdict || verdict.outcome === "reject" || verdict.key !== row.key) continue;
        const unit = [...verdict.units]
          .filter((n) => s.units.includes(n))
          .sort((a, b) => a - b)[0];
        if (unit !== undefined) oneTime.set(row.key, { unit });
      }
    }
    const oneTimeOption = choices.find((row) => oneTime.has(row.key));
    const top = choices.find(
      (r) => !r.release.grant || r.release.coverage.some((n: number) => s.units.includes(n)),
    );
    if (!top) {
      if (s.phase === "transferring") {
        let contentFailed = false;
        try {
          const dropped = await this.state.pool.query(
            "select 1 from search_log where request=$1 and (code like 'CONTENT_%' or (code='BAD_METADATA' and detail like '%content did not match%')) order by id desc limit 1",
            [s.request],
          );
          contentFailed = !!dropped.rowCount;
        } catch {
          contentFailed = false;
        }
        if (contentFailed)
          return this.set(
            s,
            "waiting",
            `Nothing downloaded for "${s.data.name}": no available file passed the content check. Will look again in 24 hours.`,
            86400,
            true,
          );
        return this.set(
          s,
          "searching",
          "No remaining approved candidates. Checking other sources.",
          1,
          false,
        );
      }
      if (s.attempt <= 1 && !this.anthologyRetryable(s)) {
        const report = await this.firstSearchReport(s, recentNotes);
        if (report) return this.set(s, "waiting", report, 86400);
      }
      const result = await this.state.pool.query(CURRENT_LIMIT_DETAILS_SQL, [s.request]);
      const details = [...result.rows.map((row) => String(row.detail)), ...recentNotes];
      const uniqueLimits = discoveryLimitCodes(details);
      const effectiveLimits = uniqueLimits.filter((code) => !BENIGN_DISCOVERY_LIMITS.has(code));
      if (uniqueLimits.includes("BUDGET") || uniqueLimits.includes("BUDGET_SHARE")) {
        const budget = await this.budgetSummary(s, details);
        if (budget) return this.set(s, "waiting", budget.text, budget.delay);
      }
      const limitProviders = [
        ...new Set(
          details
            .filter((detail) =>
              / · (?:COOLDOWN|RATE_LIMIT|ACCESS_REQUIRED|LAYOUT_CHANGED)$/.test(detail),
            )
            .map((detail) => budgetProviderName(detail.split(" · ")[0] ?? "")),
        ),
      ];
      const limitProvider = limitProviders[0] ?? "search";
      const reason = effectiveLimits.includes("COOLDOWN") || effectiveLimits.includes("RATE_LIMIT")
        ? limitProvider + " asked us to wait before more requests. "
        : effectiveLimits.includes("ACCESS_REQUIRED")
          ? limitProvider + " blocked access temporarily. "
          : effectiveLimits.includes("LAYOUT_CHANGED")
            ? limitProvider + " page format changed and the provider is paused. "
            : effectiveLimits.length
              ? "Limited search (" + effectiveLimits.join(", ") + "). "
              : "No viable match. ";
      if (
        this.anthologyRetryable(s) &&
        !effectiveLimits.length &&
        (await this.anthologyRetriesToday(s)) < ANTHOLOGY_RETRY_LIMIT
      ) {
        await this.recordAnthologyRetry(s);
        return this.set(s, "searching", this.anthologyRetrySummary(s), 60);
      }
      if (s.data.kind === "comic" && !effectiveLimits.length && s.attempt > 1) {
        const total = (
          await this.state.pool.query(
            "select count(*)::int as n from discoveries where request=$1 and attempt=$2",
            [s.request, s.attempt],
          )
        ).rows[0] as { n?: number } | undefined;
        if (Number(total?.n ?? 0) === 0)
          return this.set(
            s,
            "waiting",
            "No GetComics listings found; automatic retries stopped. Use /retry or add a year. See /history " +
              s.request.slice(0, 8) +
              ".",
            COMIC_NO_RESULT_COOLDOWN_SECONDS,
            true,
            COMIC_NO_RESULT_COOLDOWN_SECONDS,
          );
      }
      return this.set(
        s,
        "waiting",
        reason +
          "Retrying daily for up to 30 days. See /history " +
          s.request.slice(0, 8) +
          ".",
        86400,
      );
    }
    const eligible = choices.filter(
      (r) => r.release.grant && r.release.coverage.some((n: number) => s.units.includes(n)),
    );
    const chosenListings =
      s.data.kind === "comic" ? await this.chosenListings(s.request) : [];
    const fitRequestUnits = sortedUnits(s.requested ?? s.units);
    let allDiscoveryNames: string[] = [];
    if (s.data.kind === "comic") {
      try {
        const evidenceRows = (
          await this.state.pool.query(
            `select release->>'name' as name from discoveries
             where request=$1 and attempt=$2 and release->>'name' is not null
             order by priority,key limit 500`,
            [s.request, s.attempt],
          )
        ).rows as { name?: unknown }[];
        allDiscoveryNames = evidenceRows
          .map((row) => (typeof row.name === "string" ? row.name : ""))
          .filter(Boolean);
      } catch {
        allDiscoveryNames = [];
      }
    }
    const fitContext: ComicListingFitContext | undefined =
      s.data.kind === "comic"
        ? {
            otherListings: allDiscoveryNames.length
              ? allDiscoveryNames
              : choices.map((r) => ({ name: r.release.name })),
            otherRunYears: await this.otherComicRunYears(s.data),
          }
        : undefined;
    const offers = new Map<string, BookOffer>();
    if (s.data.kind === "comic" || s.data.kind === "manga") {
      for (const r of choices) {
        const target = this.offerTarget(s, r.key, blockedPackUnits);
        let offer =
          s.data.kind === "comic"
            ? bookOfferForUnits(target, r.release, r.decision, !!r.pack, fitContext)
            : bookOffer(target, r.release, r.decision, !!r.pack, undefined, fitContext);
        if (!offer && chosenListings.length) {
          const match = chosenListings.find((entry) => chosenListingMatches(r.release, entry));
          if (match) offer = chosenPlan(s, r.release);
        }
        if (offer) offers.set(r.key, offer);
      }
    }
    if (s.data.kind === "manga" && s.units.length && offers.size === 0) {
      const blockedUnits = new Set<number>();
      for (const units of blockedPackUnits.values()) {
        for (const unit of units) blockedUnits.add(unit);
      }
      const blockedMissing = s.units
        .filter((unit) => blockedUnits.has(unit))
        .sort((a, b) => a - b);
      if (blockedMissing.length === s.units.length) {
        return this.set(
          s,
          "review",
          "Unsupported image page in the available pack for unit" +
            (blockedMissing.length === 1 ? " #" : "s #") +
            formatMangaUnits(blockedMissing) +
            "; remaining pack files continue. Use /retry " +
            s.request.slice(0, 8) +
            " to reattempt.",
          86400,
          false,
        );
      }
    }
    if (s.data.kind === "comic") {
      const requested = [...new Set(s.units)].filter((unit) => unit > 0);
      const collections = choices.filter((r) => {
        const offer = offers.get(r.key);
        return (
          !!offer?.plan.volume &&
          requested.length > 0 &&
          requested.some((unit) => offer.plan.coverage?.includes(unit))
        );
      });
      const full = collections.filter((r) => {
        const offer = offers.get(r.key);
        return requested.every((unit) => offer?.plan.coverage?.includes(unit));
      });
      // Once an available collection covers the requested units, stop
      // selecting individual issues for those units (including older
      // discoveries or grants persisted before the collection appeared).
      // A partial collection suppresses only single issues for its covered
      // units; uncovered requested units remain independently selectable.
      if (full.length) choices = full;
      else if (collections.length) {
        const covered = new Set(
          collections.flatMap((r) => offers.get(r.key)?.plan.coverage ?? []),
        );
        choices = choices.filter((r) => {
          const offer = offers.get(r.key);
          if (!offer || offer.plan.volume) return true;
          const units = (offer.plan.coverage?.length ? offer.plan.coverage : [offer.unit])
            .filter((unit) => requested.includes(unit));
          return !units.length || !units.every((unit) => covered.has(unit));
        });
      }
    }
    const bookEligible = choices.filter((r) => offers.has(r.key));
    if (s.data.kind === "comic" && fitContext) {
      const safe = new Map(
        bookEligible.map((r) => [
          r.key,
          comicListingFit(s.data, r.release as Hit, fitRequestUnits, fitContext).autoSafe,
        ]),
      );
      bookEligible.sort((a, b) => Number(!!safe.get(b.key)) - Number(!!safe.get(a.key)));
    }
    const grantOption =
      eligible.find(
        (r) =>
          (r.accepted || r.trusted) &&
          (!r.release.extra || r.pack) &&
          storedSeedsConfirmed(r.release),
      ) ??
      eligible.find((r) => (r.accepted || r.trusted) && storedSeedsConfirmed(r.release)) ??
      eligible.find((r) => storedSeedsConfirmed(r.release));
    const bookOption =
      bookEligible.find(
        (r) => (r.accepted || r.trusted) && storedSeedsConfirmed(r.release),
      ) ??
      bookEligible.find((r) => (r.accepted || r.trusted) && storedSeedsConfirmed(r.release)) ??
      bookEligible.find((r) => storedSeedsConfirmed(r.release));
    // Movie selection follows quality order even when a lower-ranked release already has a grant.
    let option = s.data.kind === "movie" ? top : (grantOption ?? bookOption ?? top);
    if (s.mangaCollection) {
      // Verified local grants (manifest or request-scoped local offers) already
      // carry their authorized chapter coverage. Keep them on the grant/approval/
      // intake path and prefer them over overlapping remote book plans.
      const localCoverage = new Map<string, number[]>();
      for (const r of eligible) {
        if (Array.isArray(r.release.coverage))
          localCoverage.set(r.key, r.release.coverage.map(Number));
      }
      const planned = choices.flatMap((row) => {
        const offer = offers.get(row.key);
        if (!offer && !localCoverage.has(row.key)) return [];
        const coverage = offer?.plan.coverage?.length
          ? offer.plan.coverage
          : (localCoverage.get(row.key) ?? (offer ? [offer.unit] : []));
        const missingCoverage = coverage.filter((unit) => s.units.includes(unit));
        // Candidates that cover no still-missing unit cannot advance this
        // request. Among useful candidates prefer the earliest missing unit so
        // one long gap (e.g. 121) never starves approved later chapters.
        if (!missingCoverage.length) return [];
        const local = !offer;
        return [
          {
            row,
            local,
            blockedExtra: local && !!row.release.extra && !row.pack,
            ready:
              !!(row.accepted || row.trusted) &&
              (!row.release.extra || !!row.pack) &&
              storedSeedsConfirmed(row.release),
            quality: offer ? (offer.plan.quality ?? 0) : Number(row.release.quality ?? 0),
            coverage: coverage.length,
            earliestMissing: Math.min(...missingCoverage),
          },
        ];
      });
      if (!planned.length) {
        const needs = s.mangaPlan?.needs ?? [];
        const missing = formatMangaUnits(s.units);
        const recent = (
          await this.state.pool.query(CURRENT_LIMIT_DETAILS_SQL, [s.request])
        ).rows.map((row: { detail?: unknown }) => String(row.detail ?? ""));
        const recentDetails = [...recent, ...recentNotes];
        const limitCodes = discoveryLimitCodes(recentDetails).filter(
          (code) => !BENIGN_DISCOVERY_LIMITS.has(code),
        );
        if (limitCodes.includes("BUDGET") || limitCodes.includes("BUDGET_SHARE")) {
          const budget = await this.budgetSummary(s, recentDetails);
          if (budget) return this.set(s, "waiting", budget.text, budget.delay);
        }
        if (limitCodes.length) {
          return this.set(
            s,
            "waiting",
            "Limited search (" +
              limitCodes.join(", ") +
              "). Retrying daily for up to 30 days. See /history " +
              s.request.slice(0, 8) +
              ".",
            86400,
          );
        }
        if (
          this.anthologyRetryable(s) &&
          (await this.anthologyRetriesToday(s)) < ANTHOLOGY_RETRY_LIMIT
        ) {
          await this.recordAnthologyRetry(s);
          return this.set(s, "searching", this.anthologyRetrySummary(s), 60);
        }
        const mappingReview = this.mangaMappingReview(s);
        if (mappingReview) return this.set(s, "review", mappingReview, 86400);
        return this.set(
          s,
          "waiting",
          "Uncovered chapters " +
            missing +
            ": no verified collection or file candidate." +
            (needs.length ? " " + needs.slice(0, 2).join(" ") : "") +
            " Retrying daily for up to 30 days. See /history " +
            s.request.slice(0, 8) +
            ".",
          86400,
        );
      }
      planned.sort(
        (a, b) =>
          a.earliestMissing - b.earliestMissing ||
          Number(b.local) - Number(a.local) ||
          Number(a.blockedExtra) - Number(b.blockedExtra) ||
          (a.local ? Number(b.ready) - Number(a.ready) : 0) ||
          b.quality - a.quality ||
          (b.row.release.seeds ?? 0) - (a.row.release.seeds ?? 0) ||
          b.coverage - a.coverage ||
          a.row.key.localeCompare(b.row.key),
      );
      option = planned[0].row;
    }
    if (!offers.has(option.key) && !option.release.grant && oneTimeOption && oneTimeOption.key !== option.key)
      option = oneTimeOption;
    const offer = offers.get(option.key);
    const h: Hit = option.release;
    const key = s.request.slice(0, 8) + " " + option.key.slice(0, 12);
    const planCount = Array.isArray(
      (option.decision as { planFiles?: unknown } | null | undefined)?.planFiles,
    )
      ? ((option.decision as { planFiles: unknown[] }).planFiles?.length ?? 0)
      : 0;
    const oneTimeSelection = !offer && !h.grant ? oneTime.get(option.key) : undefined;
    const prompt = offer
      ? !(option.accepted || option.trusted)
        ? "Review source with /why " +
          key +
          ". Approve once with /approve " +
          key +
          (planCount
            ? " to enable this exact selected collection plan (" +
              planCount +
              " file" +
              (planCount === 1 ? "" : "s") +
              ") for this request."
            : " to enable this request for this exact book discovery.")
        : !s.enabled
          ? "Discovery only. Enable verified transfers with /acquire " + s.request.slice(0, 8)
          : ""
      : oneTimeSelection
        ? !s.enabled
          ? "Discovery only. Enable verified transfers with /acquire " + s.request.slice(0, 8)
          : ""
        : !h.grant
          ? "Review source and permissions with /why " +
            key +
            ". Draft with /template " +
            key +
            " " +
            s.units[0]
          : h.extra && !option.pack
            ? (h.volume
                ? "Volume " + h.volume.number + ", chapters " + h.volume.first + "–" + h.volume.last + ", "
                : "Indivisible archive, ") +
              h.bytes +
              " bytes. To allow extras use /pack " +
              key
            : !option.accepted && !option.trusted
              ? "Approve once with /approve " +
                key +
                (identity(h)
                  ? " or trust " + identity(h) + " for " + s.data.kind + " with /trust " + key
                  : "")
              : !s.enabled
                ? "Discovery only. Enable verified transfers with /acquire " + s.request.slice(0, 8)
                : "";
    const audioNote = (
      option.decision as { audioPreference?: { label?: string } } | null | undefined
    )?.audioPreference?.label;
    let autoNote = "";
    const requestUnits = fitRequestUnits;
    const remainingUnits = sortedUnits(s.units);
    const requestYear = s.data.year;
    const selectedFit =
      s.data.kind === "comic"
        ? comicListingFit(s.data, h, requestUnits, fitContext)
        : undefined;
    const workConflict = async () => {
      for (const r of choices) {
        if (r.key === option.key) continue;
        const other =
          offers.get(r.key) ??
          bookOfferForUnits(
            this.offerTarget(s, r.key, blockedPackUnits),
            r.release,
            r.decision,
            !!r.pack,
            fitContext,
          );
        if (!other) continue;
        const fit = comicListingFit(s.data, r.release as Hit, requestUnits, fitContext);
        // Unrelated or unreadable neighbours never cause a question.
        if (!fit.workMatch || !fit.yearOk) continue;
        if (!selectedFit?.workMatch || fit.seriesKey !== selectedFit.seriesKey) return true;
        if (fit.year !== undefined && fit.year !== requestYear && !fit.editionLike) return true;
      }
      return false;
    };
    const revoked = !!s.revoked;
    const confidentComplete =
      !!offer?.plan.complete && !revoked && s.phase !== "cancelled" && !s.expired;
    if ((s.auto_approve || confidentComplete) && searchActive(s) && s.phase !== "cancelled" && !s.expired && prompt) {
      if (s.data.kind === "comic" && !chosenListings.length && selectedFit && !selectedFit.autoSafe) {
        autoNote = "Automatic approval skipped: another run of this series may exist. ";
      } else if (chosenListings.length) {
        const approved = await this.autoApprove(s, option.key, fitContext);
        if (approved) return;
        autoNote =
          "Automatic approval skipped: found content does not match the chosen listing. ";
      } else if (!offer) {
        autoNote = "Automatic approval skipped: discovery is not an exact single-book match. ";
      } else if (!(option.accepted || option.trusted)) {
        if (confidentComplete) {
          // A complete form of the right work is selected without asking even
          // when another complete form (e.g. #1-6 vs #1-5) is also offered.
          // Ask only when another offer points at a different work/run.
          const verifiedAnthology = anthologyChapterOffer(s, h, offer);
          if (!offer.plan.wholeEdition && !verifiedAnthology && (await workConflict())) {
            autoNote = "Automatic approval skipped: another offer differs in series, year or coverage. ";
          } else {
            const approved = await this.autoApprove(s, option.key, fitContext);
            if (approved) return;
            autoNote = "Automatic approval skipped: discovery changed before approval. ";
          }
        } else {
        const planCoverage = sortedUnits(offer.plan.coverage ?? [offer.unit]);
        const chosenExact =
          !!selectedFit &&
          selectedFit.workMatch &&
          selectedFit.yearOk &&
          sameUnits(sortedUnits(fitCoverage(selectedFit, requestUnits)), requestUnits) &&
          sameUnits(planCoverage, remainingUnits) &&
          offer.plan.title === s.data.id &&
          offer.plan.year === requestYear &&
          !h.extra &&
          !option.pack &&
          !h.grant;
        if (!chosenExact) {
          autoNote = "Automatic approval skipped: discovery does not exactly match the request. ";
        } else if (await workConflict()) {
          autoNote = "Automatic approval skipped: another offer differs in series, year or coverage. ";
        } else {
          const approved = await this.autoApprove(s, option.key, fitContext);
          if (approved) return;
          autoNote = "Automatic approval skipped: discovery changed before approval. ";
        }
        }
      }
    }
    const finalPrompt = prompt ? autoNote + prompt : prompt;
    if (finalPrompt) {
      if (s.data.kind === "comic" && !offer && !h.grant) {
        const parsed = parseListingName({
          provider: h.provider,
          ref: h.ref,
          name: h.name,
        });
        const coverage = parsed ? listingUnits(parsed) : [];
        const requested = [...new Set(s.units)].filter((unit) => unit > 0);
        if (
          parsed &&
          parsed.kind === "range" &&
          requested.length > 0 &&
          requested.every((unit) => coverage.includes(unit))
        ) {
          const asked = await this.state.tx((db) =>
            askSearchListingChoice(db, {
              actor: s.actor,
              request: s.request,
              titleText: s.data.name,
              title: s.data,
              hit: h,
            }),
          );
          if (asked)
            return this.set(
              s,
              "review",
              "Waiting for your numbered choice: " + h.name.slice(0, 100),
              86400,
              false,
            );
        }
      }
      return this.set(
        s,
        "review",
        h.name.slice(0, 100) + " · " + finalPrompt + (audioNote ? " · Audio preference: " + audioNote : ""),
        86400,
      );
    }
    if (oneTimeSelection) {
      const planned = await this.state.tx(async (db) => {
        const result = await db.query(
          `select a.id from assets a join searches s on s.request=$1 and s.revision=$2 and ${enabledSql("s")} and s.phase<>'cancelled' where a.title=$3 and a.season=$4 and a.unit=$5 and a.state='needs_source' for update of a,s`,
          [s.request, s.revision, s.data.id, s.season, oneTimeSelection.unit],
        );
        if (!result.rowCount) return false;
        const asset = result.rows[0].id;
        if (h.infoHash) {
          await db.query("select pg_advisory_xact_lock(hashtextextended($1,56))", [h.infoHash]);
          const busy = await db.query(
            `select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.asset<>$1 and a.state in (${ACTIVE_TRANSFER_SQL}) and d.release->>'infoHash'=$2 limit 1`,
            [asset, h.infoHash],
          );
          if (busy.rowCount) return false;
        }
        const existing = (
          await db.query(
            "select request,key,state,progress,error,revision from acquisition_steps where asset=$1 for update",
            [asset],
          )
        ).rows[0] as
          | {
              request: string;
              key: string;
              state: string;
              error: string | null;
              revision: number | string;
            }
          | undefined;
        if (existing) {
          if (
            existing.request === s.request &&
            existing.key === option.key &&
            Number(existing.revision) <= Number(s.revision) &&
            isActiveStagingState(existing.state)
          ) {
            if (Number(existing.revision) < Number(s.revision))
              await db.query(
                "update acquisition_steps set revision=$2,changed=now() where asset=$1 and state=$3",
                [asset, s.revision, existing.state],
              );
            return true;
          }
          if (["CANCELLED", "REVOKED", "REJECTED"].includes(String(existing.error ?? "")))
            return "stopped";
          if (!["failed", "stopped", "prestopped", "prefailed"].includes(existing.state))
            return false;
          await db.query(
            "update acquisition_steps set request=$2,key=$3,revision=$4,state='preparing',progress=0,error=null,changed=now(),progress_at=now() where asset=$1",
            [asset, s.request, option.key, s.revision],
          );
          await journal(
            db,
            s.request,
            "STAGING_AUTHORIZED",
            option.key + " restarted after " + existing.state,
          );
          return true;
        }
        await db.query(
          "insert into acquisition_steps(asset,request,key,state,revision,progress,error,changed,progress_at) values($1,$2,$3,'preparing',$4,0,null,now(),now())",
          [asset, s.request, option.key, s.revision],
        );
        await journal(db, s.request, "STAGING_AUTHORIZED", option.key);
        return true;
      });
      if (planned === "stopped")
        return this.set(
          s,
          "review",
          "Staging was stopped for this unit. Review the discovery or start a new authorization.",
          86400,
          false,
        );
      if (!planned)
        return this.set(
          s,
          "transferring",
          "Another transfer or pre-verification staging step is handling this unit.",
          30,
          false,
        );
      return this.set(
        s,
        "transferring",
        "One-time Telegram authorization staged for #" +
          oneTimeSelection.unit +
          ". Integrity verification and publication remain required.",
        30,
        false,
      );
    }
    const rule = offer ? offer.plan : entries.find((g) => digest(JSON.stringify(g)) === h.grant);
    const unit = offer
      ? offer.unit
      : rule && !isBookPlan(rule)
        ? authorizedHits(s, [rule]).find((hit) => fingerprint(hit) === option.key)?.coverage?.[0]
        : undefined;
    if (!rule || !unit)
      return this.set(s, "searching", "Authorization changed. Rechecking sources.", 1, false);
    const job = await this.state.tx(async (db) => {
      const result = await db.query(
        `select a.id from assets a join searches s on s.request=$1 and s.revision=$2 and ${enabledSql("s")} and s.phase<>'cancelled' where a.title=$3 and a.season=$4 and a.unit=$5 and a.state='needs_source' for update of a,s`,
        [s.request, s.revision, s.data.id, s.season, unit],
      );
      if (!result.rowCount) return;
      const asset = result.rows[0].id;
      const step = (
        await db.query(
          "select state,error,request,key,revision from acquisition_steps where asset=$1 for update",
          [asset],
        )
      ).rows[0] as
        | { state: string; error: string | null; request: string; key: string; revision: number | string }
        | undefined;
      if (step && step.state === "bound" && offer?.plan.wholeEdition) return "handled";
      if (step && isActiveStagingState(step.state)) return;
      if (
        step &&
        ["prestopped", "prefailed"].includes(step.state) &&
        ["CANCELLED", "REVOKED", "REJECTED"].includes(String(step.error ?? ""))
      )
        return "stopped";
      if (
        step &&
        ["planned", "downloading", "checking", "staging"].includes(step.state) &&
        step.request === s.request &&
        step.key === option.key &&
        Number(step.revision) <= Number(s.revision)
      ) {
        if (Number(step.revision) < Number(s.revision))
          await db.query(
            "update acquisition_steps set revision=$4,changed=now() where asset=$1 and request=$2 and key=$3 and revision<$4",
            [asset, s.request, option.key, s.revision],
          );
      } else if (shouldReplacePlannedStep(step, s.request, option.key, Number(s.revision))) {
        await db.query(
          "update acquisition_steps set key=$3,revision=$4,state='planned',failures=0,progress=0,error=null,changed=now(),progress_at=now() where asset=$1 and request=$2",
          [asset, s.request, option.key, s.revision],
        );
      }
      if (h.infoHash) {
        await db.query("select pg_advisory_xact_lock(hashtextextended($1,56))", [h.infoHash]);
        const busy = await db.query(
          `select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.asset<>$1 and a.state in (${ACTIVE_TRANSFER_SQL}) and d.release->>'infoHash'=$2 limit 1`,
          [asset, h.infoHash],
        );
        if (busy.rowCount) return;
      }
      if (
        s.data.kind === "comic" &&
        isBookPlan(rule) &&
        rule.source !== "nyaa" &&
        (rule.complete === true || rule.volume !== undefined)
      ) {
        const releaseParams = sharedReleaseParams(rule);
        await db.query("select pg_advisory_xact_lock(hashtextextended($1,59))", [
          "comic-release:" + s.data.id + "|" + s.season + "|" + releaseParams.join("|"),
        ]);
        // A cancelled or expired first request, or a dead worker whose step
        // stopped heartbeating, must never hold another request forever.
        await db.query(
          `update acquisition_steps a set state='failed',error='STALLED',changed=now()
           from searches s2, requests r2, discoveries d
           where a.request=s2.request and r2.id=s2.request and d.request=a.request and d.key=a.key
             and a.request<>$1 and r2.title=$2 and r2.season=$3
             and a.state in (${ACTIVE_TRANSFER_SQL})
             and (s2.phase in ('cancelled','expired') or ${SHARED_WAIT_STALE_SQL})
             and ${sharedReleaseSql("d", 4)}`,
          [s.request, s.data.id, s.season, ...releaseParams],
        );
        const busy = await db.query(
          `select 1 from acquisition_steps a
           join searches s2 on s2.request=a.request
           join requests r2 on r2.id=s2.request
           join discoveries d on d.request=a.request and d.key=a.key
           where a.request<>$1 and a.asset<>$4
             and a.state in (${ACTIVE_TRANSFER_SQL})
             and s2.phase not in ('cancelled','expired','complete') and s2.expires>now()
             and r2.title=$2 and r2.season=$3
             and not (${SHARED_WAIT_STALE_SQL})
             and ${sharedReleaseSql("d", 5)}
           limit 1`,
          [s.request, s.data.id, s.season, asset, ...releaseParams],
        );
        if (busy.rowCount) return "waiting";
      }
      const inserted = await db.query(
        "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,$3,'planned',$4) on conflict(asset) do update set request=$2,key=$3,revision=$4,state='planned',changed=now(),progress_at=now(),progress=0,error=null where acquisition_steps.state in ('failed','stopped','prestaged','prestopped','prefailed')",
        [asset, s.request, option.key, s.revision],
      );
      if (inserted.rowCount)
        await journal(db, s.request, "PLANNED", "Selected " + option.key + " for #" + unit);
      const row = (
        await db.query(
          "select * from acquisition_steps where asset=$1 and request=$2 and key=$3 and revision=$4",
          [asset, s.request, option.key, s.revision],
        )
      ).rows[0];
      if (!row) return;
      return {
        request: s.request,
        actor: s.actor,
        revision: s.revision,
        asset,
        key: option.key,
        rule,
        started: row.progress_at,
        progress: Number(row.progress),
        state: row.state,
        changed: row.changed,
        error: row.error ?? null,
      };
    });
    if (job === "handled")
      return this.set(
        s,
        "transferring",
        "Complete edition queued for publication.",
        30,
        false,
      );
    if (job === "stopped")
      return this.set(
        s,
        "review",
        "Staging was stopped for this unit. Review the discovery or start a new authorization.",
        86400,
        false,
      );
    if (job === "waiting")
      return this.set(
        s,
        "transferring",
        "Waiting for the active download of this release to finish.",
        15,
        false,
      );
    if (!job)
      return this.set(
        s,
        "transferring",
        "Another transfer or pre-verification staging step is handling this unit.",
        30,
        false,
      );
    const active = async () => {
      const row = await this.state.pool.query(
        `select 1 from searches s join discoveries d on d.request=s.request where s.request=$1 and s.revision>=$2 and ${enabledSql("s")} and s.expires>now() and s.phase<>'cancelled' and d.key=$3 and not d.rejected and (d.accepted or exists(select 1 from trusted_sources where actor=$4 and kind=$5 and identity=$6))`,
        [s.request, s.revision, job.key, s.actor, s.data.kind, identity(h)],
      );
      return (
        !!row.rowCount &&
        (!!offer ||
          (await this.load(s.request, s.data.id)).some((g) => digest(JSON.stringify(g)) === h.grant))
      );
    };
    try {
      if (!(await active())) throw Error("SEARCH_CHANGED");
      const status = await this.transport.transfer(job, active);
      if (status === "pending") {
        const step = (
          await this.state.pool.query(
            "select failures,changed,error from acquisition_steps where asset=$1",
            [job.asset],
          )
        ).rows[0] as
          | { failures?: unknown; changed?: Date | string; error?: string | null }
          | undefined;
        const failures = Number(step?.failures ?? 0);
        const changed =
          step?.changed instanceof Date
            ? step.changed.getTime()
            : Date.parse(String(step?.changed ?? ""));
        if (failures > 0 && Number.isFinite(changed) && changed > Date.now()) {
          const delay = Math.max(1, Math.ceil((changed - Date.now()) / 1000));
          if (step?.error === "PROVIDER_TEMPORARY" && failures >= BOOK_RETRY_LIMIT)
            return await this.exhaustedTemporary(s, job, option.key, delay);
          return this.set(
            s,
            "transferring",
            (step?.error ?? "Temporary failure") + " · retry " + failures,
            delay,
            false,
          );
        }
        if (step?.error === "PROVIDER_TEMPORARY" && failures >= BOOK_RETRY_LIMIT)
          return await this.exhaustedTemporary(s, job, option.key);
        return this.set(
          s,
          "transferring",
          "Transfer in progress. See /results " + s.request.slice(0, 8),
          10,
          false,
        );
      }
      await this.state.pool.query(
        "update acquisition_steps set state='bound',error=null,failures=0,changed=now() where asset=$1 and state not in ('stopped','failed','prestopped','prefailed','prestop','bound') and (exists(select 1 from sources src join assets ast on ast.id=src.asset and ast.hash=src.hash where src.asset=$1) or $2::boolean)",
        [job.asset, !!offer?.plan.wholeEdition],
      );
      await this.state.pool.query(
        "update discoveries set priority=greatest(0,priority-1000) where request=$1 and key=$2 and priority>=1000",
        [s.request, option.key],
      );
      return this.set(
        s,
        "transferring",
        "Verified unit " +
          unit +
          " queued for publication." +
          (audioNote ? " · Audio preference: " + audioNote : ""),
        1,
        false,
      );
    } catch (e) {
      const code = transferFailureCode(e);
      const failureClass = classifyTransferFailure(code);
      if (failureClass === "review") {
        try {
          await this.transport.stop(job);
        } catch {
          // The step still moves to owner review; nothing is deleted or rejected.
        }
        await this.state.pool.query(
          "update acquisition_steps set state='stopped',changed=now(),error=$2 where asset=$1 and state in ('planned','downloading','checking','staging')",
          [job.asset, code],
        );
        return this.set(
          s,
          "review",
          "Checking exceeded 6 hours. Nothing was deleted. Use /retry " +
            s.request.slice(0, 8) +
            " to resume.",
          86400,
          true,
        );
      }
      if (failureClass === "retry") {
        const retryDetail = code === "LOW_SPACE" && e instanceof Error ? e.message : code;
        return this.set(
          s,
          "transferring",
          retryDetail + " · retry pending",
          code === "RATE_LIMIT" || code === "PIXELDRAIN_BUDGET" || code === "PIXELDRAIN_QUOTA"
            ? 3600
            : 300,
        );
      }
      if (failureClass === "temporary") {
        if (code === "PROVIDER_TEMPORARY")
          return await this.exhaustedTemporary(s, job, option.key);
        const current = await this.state.pool.query(
          "select failures from acquisition_steps where asset=$1",
          [job.asset],
        );
        const failures = Number(current.rows[0]?.failures ?? 0) + 1;
        const delay = providerRetryDelaySeconds(failures);
        const exhausted = failures >= BOOK_RETRY_LIMIT;
        await this.state.pool.query(
          "update acquisition_steps set failures=$2,error=$3,changed=now()+$4*interval '1 second' where asset=$1",
          [job.asset, failures, exhausted ? "PROVIDER_TEMPORARY" : code, delay],
        );
        if (!exhausted)
          return this.set(
            s,
            "transferring",
            code + " · retry " + failures,
            delay,
            false,
          );
        if (failures === BOOK_RETRY_LIMIT)
          await this.state.pool.query(
            "update discoveries set priority=priority+1000 where request=$1 and key=$2",
            [s.request, option.key],
          );
        return await this.exhaustedTemporary(s, job, option.key, delay);
      }
      await this.transport.stop(job);
      if (code === "SEARCH_CHANGED") {
        await this.state.pool.query(
          "update acquisition_steps set state='failed',changed=now(),error=$2 where asset=$1",
          [job.asset, code],
        );
        return;
      }
      const failureRule = (e as { rule?: unknown } | null)?.rule;
      const failureEntry = (e as { entry?: unknown } | null)?.entry;
      const failureHash = (e as { contentHash?: unknown } | null)?.contentHash;
      const failureFile = (e as { file?: unknown } | null)?.file;
      if (
        code === "UNSAFE_ARCHIVE" &&
        isBookPlan(rule) &&
        rule.source === "nyaa" &&
        typeof rule.infoHash === "string" &&
        /^[a-f0-9]{40}$/i.test(rule.infoHash) &&
        typeof rule.file === "string" &&
        rule.file.length > 0 &&
        failureRule === "unsupported-image-page"
      ) {
        const safe = (value: unknown, length: number) =>
          typeof value === "string"
            ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, length)
            : "";
        const skipUnit = rule.unit;
        const entry = safe(failureEntry ?? "unknown", 200);
        const file = safe(
          failureFile ?? rule.file,
          160,
        ).split("/").at(-1) ?? "unknown";
        const hash =
          typeof failureHash === "string" && /^[a-f0-9]{64}$/i.test(failureHash)
            ? failureHash
            : "";
        const skipDetail =
          "Unit #" +
          skipUnit +
          " skipped in pack \"" +
          h.name.slice(0, 100) +
          "\": unsupported image page" +
          (entry ? " entry=" + entry : "") +
          " rule=unsupported-image-page" +
          (file ? " file=" + file : "") +
          (hash ? " sha256=" + hash : "") +
          "; remaining pack files continue. Use /results " +
          s.request.slice(0, 8) +
          " or /retry " +
          s.request.slice(0, 8) +
          " to reattempt this unit.";
        await this.state.tx(async (db) => {
          await db.query(
            "update acquisition_steps set state='failed',changed=now(),error='UNSUPPORTED_IMAGE_PAGE' where asset=$1",
            [job.asset],
          );
          await db.query(
            "update assets set last_error='UNSUPPORTED_IMAGE_PAGE' where id=$1 and state='needs_source'",
            [job.asset],
          );
          await journal(db, s.request, "UNSUPPORTED_IMAGE_PAGE", skipDetail, false);
        });
        return this.set(
          s,
          "transferring",
          "Unit " + skipUnit + " skipped (unsupported page); continuing remaining pack files.",
          1,
          false,
        );
      }
      const droppedReason: Record<string, string> = {
        BAD_MAGIC_HTML: "the server returned an HTML page instead of an archive",
        BAD_MAGIC_WRONG_TYPE: "the file was not a ZIP or CBR archive",
        BAD_MAGIC_NO_LENGTH: "the server did not declare a valid file size",
        BAD_MAGIC: "the file was not a readable ZIP or RAR archive",
        INTERRUPTED: "the download was cut off",
        CHECKSUM: "the checksum did not match",
        BAD_MANIFEST: "the file manifest did not match the approved release",
        BAD_METADATA: "the file content did not match the requested work or issue",
        CONTENT_INCOMPLETE: "the file is missing requested issues",
        CONTENT_WRONG_WORK: "the file contains another work",
        CONTENT_TINY_PAGES: "the file has too few pages for the requested issues",
        CONTENT_MISMATCH: "the file content does not match the requested run",
        PROVIDER_HTTP_4XX: "the provider returned a permanent HTTP error",
      };
      const failureLabel =
        code === "PROVIDER_HTTP_4XX" ? "a permanent provider HTTP error" : code;
      const contentFailure = code.startsWith("CONTENT_") || code === "BAD_METADATA";
      const contentDetail = (e as { contentReason?: string } | null)?.contentReason;
      const contentHash = (e as { contentHash?: string } | null)?.contentHash;
      const detail =
        "Approved download dropped for \"" +
        h.name.slice(0, 100) +
        "\": " +
        (droppedReason[code] ?? code) +
        (contentDetail ? " (" + contentDetail + ")" : "") +
        ". File rejected; not added to the Library. Evaluating alternatives. Use /results " +
        s.request.slice(0, 8) +
        " or /retry " +
        s.request.slice(0, 8) +
        ".";
      await this.state.tx(async (db) => {
        await db.query(
          "update acquisition_steps set state='failed',error=$2,failures=0,progress=0,changed=now() where asset=$1",
          [job.asset, code],
        );
        await db.query(
          "update discoveries set rejected=true,reject_source='auto',accepted=false where request=$1 and key=$2",
          [s.request, option.key],
        );
        await journal(db, s.request, code, detail, !contentFailure);
        if (!isBookPlan(rule)) return;
        const releaseParams = sharedReleaseParams(rule);
        const affected = (
          await db.query(
            `update discoveries d set rejected=true,reject_source='auto',accepted=false
             from searches s2, requests r2
             where d.request=s2.request and r2.id=s2.request
               and d.request<>$1 and r2.title=$2 and r2.season=$3
               and not d.rejected
               and ${sharedReleaseSql("d", 4)}
             returning d.request`,
            [s.request, s.data.id, s.season, ...releaseParams],
          )
        ).rows as { request: string }[];
        for (const request of new Set(affected.map((row) => row.request))) {
          const sharedDetail =
            "Shared download dropped for \"" +
            h.name.slice(0, 100) +
            "\": " +
            (droppedReason[code] ?? code) +
            (contentDetail ? " (" + contentDetail + ")" : "") +
            ". Evaluating alternatives. Use /results " +
            request.slice(0, 8) +
            " or /retry " +
            request.slice(0, 8) +
            ".";
          await db.query("insert into search_log(request,code,detail) values($1,$2,$3)", [
            request,
            code,
            sharedDetail,
          ]);
          if (contentFailure) {
            await db.query(
              `insert into content_rejections
                 (request,title_id,season,provider,ref,release_name,info_hash,content_hash,code,reason)
               values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
              [
                request,
                s.data.id,
                s.season,
                rule.provider ?? "",
                rule.ref ?? "",
                rule.name ?? "",
                rule.infoHash ?? "",
                contentHash && /^[a-f0-9]{64}$/i.test(contentHash) ? contentHash : null,
                code,
                (contentDetail ?? droppedReason[code] ?? code).slice(0, 400),
              ],
            );
          }
          await db.query(
            "update searches set phase='transferring',due=now(),summary=$2,changed=now() where request=$1 and phase not in ('cancelled','expired','complete','processing')",
            [request, "Evaluating alternatives after " + failureLabel],
          );
        }
      });
      return this.set(s, "transferring", "Evaluating alternatives after " + failureLabel, 5, false);
    }
  }
  private async verifyProcessing(s: Search) {
    const rows = (
      await this.state.pool.query(
        `select u as unit,a.id as asset,a.state as asset_state,a.last_error,(${VERIFIED_UNIT_SQL}) as verified
         from requests r cross join lateral unnest(r.units) u
         left join assets a on a.title=r.title and a.season=r.season and a.unit=u
         where r.id=$1 order by u`,
        [s.request],
      )
    ).rows as {
      unit: number;
      asset: string | null;
      asset_state: string | null;
      last_error: string | null;
      verified: boolean;
    }[];
    const active = await this.state.pool.query(
      `select 1 from acquisition_steps where request=$1 and state in (${ACTIVE_TRANSFER_SQL}) limit 1`,
      [s.request],
    );
    const post = await this.state.pool.query(
      "select 1 from post_transfers where request=$1 and state in ('pending','working','held') limit 1",
      [s.request],
    );
    if (active.rowCount || post.rowCount)
      return this.set(s, "processing", "Waiting for library verification.", 60, false);
    const held = rows.filter((row) => row.asset_state === "held");
    if (held.length) {
      const detail = held
        .map((row) => "#" + row.unit + (row.last_error ? " " + row.last_error : ""))
        .join(", ");
      await this.state.tx(async (db) => {
        for (const row of held) {
          if (!row.asset) continue;
          await queueHeldNotice(db, {
            asset: row.asset,
            unit: row.unit,
            reason: row.last_error,
            data: s.data,
            request: s.request,
            actor: s.actor,
          });
        }
      });
      return this.set(
        s,
        "review",
        "Unit " + detail + " held. Use /retry or /results " + s.request.slice(0, 8) + ".",
        86400,
        false,
      );
    }
    const missing = rows.filter((row) => !row.asset_state);
    if (missing.length)
      return this.set(
        s,
        "review",
        "Unit " +
          missing.map((row) => "#" + row.unit).join(", ") +
          " missing from library. Use /results " +
          s.request.slice(0, 8) +
          ".",
        86400,
        true,
      );
    const unverified = rows.filter((row) => row.asset_state === "available" && !row.verified);
    if (unverified.length)
      return this.set(
        s,
        "review",
        "Unit " +
          unverified.map((row) => "#" + row.unit).join(", ") +
          " available but verification failed. Use /results " +
          s.request.slice(0, 8) +
          ".",
        86400,
        true,
      );
    if (rows.length && rows.every((row) => row.verified)) {
      await this.reconcile();
      const phase = (
        await this.state.pool.query("select phase from searches where request=$1", [s.request])
      ).rows[0]?.phase;
      if (phase === "complete") return;
      if (!searchActive(s))
        return this.set(
          s,
          "review",
          "Library verified. Enable acquisition with /acquire " +
            s.request.slice(0, 8) +
            " to complete.",
          86400,
          true,
        );
    }
    return this.set(s, "processing", "Waiting for library verification.", 60, false);
  }
  private async defer(id: string) {
    await this.state.pool.query(
      "update searches set due=greatest(due,now()+interval '15 seconds') where request=$1",
      [id],
    );
  }
  private async overlappingComicSearch(s: Search) {
    if (s.data.kind !== "comic" || s.attempt > 0) return false;
    const rows = await this.state.pool.query(
      `select r.id from requests r join searches s on s.request=r.id join requests cur on cur.id=$4
       where r.actor=$1 and r.title=$2 and r.season=$3 and r.id<>$4
         and s.phase in ('searching','waiting') and s.due<=now() and s.expires>now()
         and (s.enabled or not exists(select 1 from search_log l where l.request=s.request and l.code='ACQUISITION_DISABLED'))
         and r.units && $5::int[]
         and (r.created < cur.created or (r.created = cur.created and r.id < cur.id))
         and not exists(select 1 from search_log l where l.request=$4 and l.code='RETRY' and l.happened >= now() - interval '5 minutes')
       limit 1`,
      [s.actor, s.data.id, s.season, s.request, s.units],
    );
    return (rows.rowCount ?? rows.rows?.length ?? 0) > 0;
  }
  async run(id: string) {
    const client = await this.state.pool.connect();
    try {
      if (
        !(await client.query("select pg_try_advisory_lock(hashtextextended($1,55)) ok", [id])).rows[0].ok
      ) {
        await this.defer(id);
        return;
      }
      let s = await this.current(id);
      if (!s) return;
      if (s.data.kind === "comic" && s.has_cover_parent) {
        await this.linkCoveredComic(id);
        s = (await this.current(id)) ?? s;
      }
      if (s.expired)
        return await this.set(
          s,
          "expired",
          "Search expired after 30 days. Use /retry " + id.slice(0, 8) + " to reopen.",
          0,
        );
      if (!searchActive(s) && s.phase !== "processing") {
        return await this.set(
          s,
          "review",
          "Discovery only. Enable verified transfers with /acquire " + s.request.slice(0, 8) + ".",
          86400,
          false,
        );
      }
      if (!s.units.length) return await this.verifyProcessing(s);
      if (s.phase === "searching")
        await this.state.pool.query(
          "update discoveries d set priority=greatest(0,d.priority-1000) where d.request=$1 and d.priority>=1000 and not exists(select 1 from acquisition_steps a where a.request=d.request and a.key=d.key and a.failures>0)",
          [id],
        );
      if (s.phase === "processing")
        return await this.set(s, "searching", "Searching for remaining units.", 0, false);
      const staged = await client.query(
        "select 1 from acquisition_steps where request=$1 and state in ('preparing','predownloading','prestaged','prestop') limit 1",
        [id],
      );
      if (staged.rowCount) return;
      try {
        if (s.data.kind === "manga") {
          const intent = await client.query(
            "select scope from manga_intents where actor=$1 and title=$2 and season=$3 and status='confirmed' limit 1",
            [s.actor, s.data.id, s.season],
          );
          if (intent.rows[0]?.scope === "series" && mangaPublication(s.data)) {
            s.mangaCollection = true;
            const editionRows = await client.query(
              "select id,format,language,quality,volume_number as volume,first_unit as start,last_unit as finish,to_char(released,'YYYY-MM-DD') as released from editions where title=$1 and format='volume' and (language='en' or language like 'en-%') and released<=current_date and volume_number>0 and last_unit-first_unit<=500 order by volume_number,quality desc,id limit 500",
              [s.data.id],
            );
            s.editions = editionRows.rows.map((row) => ({
              id: String(row.id),
              format: String(row.format),
              language: String(row.language),
              quality: Number(row.quality),
              volume: Number(row.volume),
              start: Number(row.start),
              end: Number(row.finish),
              released: String(row.released),
            })) as MangaEditionMapping[];
            const assetRows = await client.query(
              "select a.unit,a.state,(a.covered_by is not null) as covered_by,p.state as parent_state,s.edition_id,s.volume_number from assets a left join assets p on p.id=a.covered_by and p.title=a.title and p.season=a.season left join sources s on s.asset=coalesce(p.id,a.id) where a.title=$1 and a.season=$2 and (a.state='available' or a.state='covered') order by a.unit limit 2000",
              [s.data.id, s.season],
            );
            const coverage = planMangaCoverage({
              title: s.data,
              editions: s.editions,
              assets: assetRows.rows
                .map((row) => ({
                  unit: Number(row.unit),
                  state:
                    String(row.state) === "available" ||
                    (row.covered_by === true && String(row.parent_state) === "available")
                      ? "available"
                      : String(row.state),
                  ...(row.edition_id ? { editionId: String(row.edition_id) } : {}),
                  ...(row.volume_number ? { volumeNumber: Number(row.volume_number) } : {}),
                  ...(row.covered_by === true ? { coveredBy: true } : {}),
                  ...(row.parent_state
                    ? { parentAvailable: String(row.parent_state) === "available" }
                    : {}),
                }))
                .filter((row) => row.state === "available"),
            });
            s.availableUnits = coverage.installedUnits;
          }
        }
        if (s.data.kind === "comic") {
          const editionRows = await client.query(
            "select id,format,language,quality,volume_number as volume,first_unit as start,last_unit as finish,to_char(released,'YYYY-MM-DD') as released from editions where title=$1 and format='collection' and (language='en' or language like 'en-%') and released<=current_date and volume_number>0 and last_unit-first_unit<=500 order by volume_number,quality desc,id limit 500",
            [s.data.id],
          );
          s.editions = editionRows.rows.map((row) => ({
            id: String(row.id),
            format: String(row.format),
            language: String(row.language),
            quality: Number(row.quality),
            volume: Number(row.volume),
            start: Number(row.start),
            end: Number(row.finish),
            released: String(row.released),
          })) as MangaEditionMapping[];
        }
        const records = await this.load(s.request, s.data.id);
        if (s.data.kind === "manga" || s.data.kind === "comic") {
          const editions = records
            .filter((g) => g.title === s.data.id && g.sidecar?.startsWith("volume-"))
            .map((g) => g.sidecar?.slice(7));
          if (editions.length) {
            const rows = await client.query(
              s.data.kind === "comic"
                ? "select id,first_unit,last_unit,volume_number from editions where title=$1 and id=any($2::text[]) and format='collection' and (language='en' or language like 'en-%') and released<=current_date and volume_number>0 and last_unit-first_unit<=500"
                : "select id,first_unit,last_unit,volume_number from editions where title=$1 and id=any($2::text[]) and format='volume' and (language='en' or language like 'en-%') and released<=current_date and volume_number>0 and last_unit-first_unit<=500",
              [s.data.id, editions],
            );
            s.volumes = new Map(
              rows.rows.map((r) => [
                r.id,
                { first: r.first_unit, last: r.last_unit, number: r.volume_number },
              ]),
            );
          }
        }
        let recentNotes: string[] | undefined;
        if (s.phase !== "transferring" || !s.attempt) {
          const available = authorizedHits(s, records);
          const excluded = new Set(
            (
              await client.query("select key from discoveries where request=$1 and rejected", [id])
            ).rows.map((r) => r.key),
          );
          // A lower-quality movie manifest must not hide better discovered releases from comparison.
          const full =
            s.data.kind !== "movie" &&
            s.units.every((n) =>
              available.some((h) => !excluded.has(fingerprint(h)) && h.coverage?.includes(n)),
            );
          const check = async () =>
            !!(
              await this.state.pool.query(
                "select 1 from searches where request=$1 and revision=$2 and phase<>'cancelled' and phase not in ('complete','expired')",
                [id, s.revision],
              )
            ).rowCount;
          let hits: Hit[];
          let notes: string[];
          let realRequests: number | undefined;
          if (full) {
            hits = [];
            notes = ["Curated manifest covers all missing units"];
          } else {
            if (await this.overlappingComicSearch(s)) {
              await this.defer(id);
              return;
            }
            const tracker = this.discovery as unknown as {
              resetProviderRequests?: (request: string) => void;
              providerRequestCount?: (request: string) => number;
            };
            tracker.resetProviderRequests?.(id);
            const collected = await this.discovery.collect(id, s, check);
            hits = collected.hits;
            notes = collected.notes;
            realRequests = tracker.providerRequestCount?.(id);
          }
          const combined = [...authorizedHits(s, records, hits), ...hits];
          if (s.data.kind === "manga") {
            try {
              const hashes = combined
                .map((hit) => hit.sha256)
                .filter((hash): hash is string => typeof hash === "string");
              if (hashes.length) {
                const profiles = await storedMangaQualityByHash(client, {
                  titleId: s.data.id,
                  hashes,
                });
                for (const hit of combined) {
                  if (!hit.sha256) continue;
                  const options = (profiles.get(hit.sha256) ?? []).filter(
                    (profile) =>
                      !hit.coverage?.length ||
                      !profile.units.length ||
                      profile.units.some((unit) => hit.coverage?.includes(unit)),
                  );
                  const chosen =
                    options.find((profile) => profile.status === "measured") ??
                    options.find((profile) => profile.status === "review") ??
                    options.find((profile) => profile.status === "unverified") ??
                    options.find((profile) => profile.status === "ineligible");
                  if (!chosen) continue;
                  hit.measured = {
                    policy: chosen.policy,
                    status: chosen.status,
                    profileHash: chosen.profileHash,
                    ...(chosen.score !== undefined ? { score: chosen.score } : {}),
                    ...(chosen.confidence ? { confidence: chosen.confidence } : {}),
                    ...(chosen.reviewReasons.length
                      ? { reviewReasons: chosen.reviewReasons }
                      : {}),
                  };
                }
              }
            } catch {
              // Measured evidence is advisory; missing/unsupported profiles leave
              // first-intake claim-only selection untouched.
            }
          }
          if (s.mangaCollection) {
            const evidence = collectMangaEvidence(s, combined);
            const desired = Array.isArray(s.requested) && s.requested.length ? s.requested : s.units;
            s.mangaPlan = selectMangaCollection({
              desiredUnits: desired,
              availableUnits: s.availableUnits ?? [],
              candidates: evidence.candidates,
              unresolved: evidence.unresolved,
              bonus: evidence.bonus,
              limit: 500,
            });
          }
          const blocked = notes.some((note) =>
            /(?:^| · )(?:BUDGET(?:_SHARE)?|COOLDOWN|RATE_LIMIT|ACCESS_REQUIRED|LAYOUT_CHANGED)$/.test(
              note,
            ),
          );
          const noProviderRequest = realRequests !== undefined && realRequests === 0;
          const countAttempt = !(noProviderRequest && blocked);
          if (!countAttempt) recentNotes = notes;
          if (
            !(await this.save(s, combined, notes, {
              countAttempt,
              logNotes: countAttempt,
            }))
          )
            return;
        }
        await this.choose(s, records, recentNotes);
      } catch (e) {
        const code = failure(e);
        if (code !== "SEARCH_CHANGED") {
          await this.set(
            s,
            "searching",
            "Search error " + code + ". Retry scheduled.",
            Math.min(3600, 60 * 2 ** Math.min(s.attempt, 6)),
          );
          await this.state.event(code, id, "discovery");
        }
      }
    } finally {
      client.release(true);
    }
  }
}
