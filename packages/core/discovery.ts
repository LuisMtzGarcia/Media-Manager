import { setTimeout as wait } from "node:timers/promises";
import type { PoolClient } from "pg";
import { digest, type State } from "./state";
import { bounded } from "./providers";
import { rss, html, details, page, plain, releases, magnetHash, pixeldrainButtons } from "./listings";
import {
  nyaaMixedPack,
  nyaaOpmRangePack,
  opmNyaaPackDeliversUnit,
  packChapters,
} from "./book-feed-match";
import {
  OPM_WEBCOMIC_CHAPTER_MAX,
  OPM_WEBCOMIC_CHAPTER_MIN,
  OPM_WEBCOMIC_ISSUER,
  OPM_WEBCOMIC_SOURCE,
  fetchOpmAvailableChapters,
  isOpmWebcomicTitle,
  opmChapterRef,
  opmChapterReleaseName,
} from "./book-feed-opm";
import { extractMangaClaims } from "./manga-quality";
import {
  COMIC_UNIT_QUERY_LIMIT,
  MANGA_UNIT_QUERY_LIMIT,
  comicUnitQueries,
  decide,
  mangaUnitQueries,
  missingUnitNumbers,
  queries,
  fingerprint,
  type Hit,
  type Target,
  type Verdict,
} from "./selection";
import { normalize, type Title } from "./catalog";
import { log } from "./log";

export const GETCOMICS_DAILY_BUDGET = 90;
export const NYAA_DAILY_BUDGET = 90;
export const SEARCH_FIRST_ATTEMPT_BUDGET = 30;
export const COMIC_INTAKE_LOOKUP_LIMIT = 8;
export const FIRST_ATTEMPT_RESERVE = Math.max(
  SEARCH_FIRST_ATTEMPT_BUDGET,
  COMIC_INTAKE_LOOKUP_LIMIT,
);
const GETCOMICS_QUERY_LIMIT = 12;
const DAILY_BUDGETS: Record<string, { env: string; value: number }> = {
  getcomics: { env: "GETCOMICS_BUDGET", value: GETCOMICS_DAILY_BUDGET },
  nyaa: { env: "NYAA_BUDGET", value: NYAA_DAILY_BUDGET },
};

export function discoveryDailyBudget(host: string, env: NodeJS.ProcessEnv = process.env) {
  const config = DAILY_BUDGETS[host];
  if (!config) return 30;
  const raw = typeof env[config.env] === "string" ? (env[config.env] as string).trim() : "";
  if (!/^\d{1,6}$/.test(raw)) return config.value;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= 100000 ? value : config.value;
}

function cleanComicQuery(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function punctuationNormalizedQuery(value: string) {
  return cleanComicQuery(
    value
      .replace(/[‘’`]/g, "'")
      .replace(/[–—−]/g, "-")
      .replace(/&/g, " and ")
      .replace(/:/g, " ")
      .replace(/[,;]+/g, " ")
      .replace(/[()[\]{}]/g, " ")
      .replace(/['"]/g, "")
      .replace(/\s+-\s+/g, " "),
  );
}

function subtitleStrippedQuery(value: string) {
  const index = value.search(/[:–—]/);
  if (index <= 0) return "";
  return cleanComicQuery(value.slice(0, index));
}

function shortenedComicQuery(raw: string) {
  const subtitle = subtitleStrippedQuery(raw);
  const base =
    subtitle.length >= 3 && /\p{L}/u.test(subtitle) ? subtitle : punctuationNormalizedQuery(raw);
  const short = cleanComicQuery(
    base
      .replace(/^(?:the|a|an)\s+/i, "")
      .replace(/\b(?:vol(?:ume)?\.?|book)\s*\d+\b/gi, " ")
      .replace(/\s+by\s+/gi, " ")
      .replace(/[\s,;:-]+$/g, ""),
  );
  return short.length >= 3 ? short : "";
}

function trimmedEditionQuery(raw: string) {
  const short = shortenedComicQuery(raw);
  if (!/\b(?:omnibus|deluxe|complete)\b/i.test(short)) return "";
  return cleanComicQuery(short.replace(/\b(?:omnibus|deluxe|complete)\b/gi, " "));
}

// GetComics is a WordPress search that matches literal title tokens. Build a
// bounded, ordered set of variants so alternate listings (punctuation changes,
// subtitle-less editions, short series names, curated aliases/authors, year)
// can be discovered without unbounded searching.
export function getcomicsQueries(
  title: Pick<Title, "name" | "aliases" | "year">,
  limit = GETCOMICS_QUERY_LIMIT,
) {
  if (!title || typeof title.name !== "string") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== "string" || out.length >= limit) return;
    const value = cleanComicQuery(raw);
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(value);
  };
  const name = cleanComicQuery(title.name);
  if (!name) return [];
  const aliases = (Array.isArray(title.aliases) ? title.aliases : [])
    .filter((alias): alias is string => typeof alias === "string")
    .map(cleanComicQuery)
    .filter(Boolean);
  const year =
    Number.isSafeInteger(title.year) && title.year >= 1800 && title.year <= 2100
      ? String(title.year)
      : "";
  add(name);
  for (const alias of aliases.slice(0, 2)) add(alias);
  add(punctuationNormalizedQuery(name));
  const subtitle = subtitleStrippedQuery(name);
  if (subtitle.length >= 3 && /\p{L}/u.test(subtitle)) add(subtitle);
  if (year && !name.includes(year)) add(name + " " + year);
  add(shortenedComicQuery(name));
  add(trimmedEditionQuery(name));
  for (const alias of aliases.slice(2)) add(alias);
  for (const alias of aliases.slice(0, 4)) {
    add(punctuationNormalizedQuery(alias));
    const aliasSubtitle = subtitleStrippedQuery(alias);
    if (aliasSubtitle.length >= 3 && /\p{L}/u.test(aliasSubtitle)) add(aliasSubtitle);
    add(shortenedComicQuery(alias));
  }
  return out.slice(0, limit);
}

// Known weekly manga anthology titles publish individual series chapters only
// in their detail file lists, never in the anthology release title. Searches
// are bounded by the caller's request/listing budget.
export const MANGA_ANTHOLOGY_TITLES = [
  "Weekly Viz",
  "Weekly Viz, ShonenJump and MangaPlus Chapter Updates",
  "Weekly ShonenJump",
  "MangaPlus",
] as const;

export function mangaAnthologyQueries(limit: number = MANGA_ANTHOLOGY_TITLES.length) {
  const max = Number.isSafeInteger(limit)
    ? Math.max(0, Math.min(MANGA_ANTHOLOGY_TITLES.length, limit))
    : MANGA_ANTHOLOGY_TITLES.length;
  return MANGA_ANTHOLOGY_TITLES.slice(0, max);
}

export function isMangaAnthology(raw: string) {
  if (typeof raw !== "string") return false;
  const name = raw
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:\s*\[[^\]]{0,100}\]\s*)+/, "")
    .trim()
    .toLowerCase();
  if (!name) return false;
  return (
    /\bweekly\s+viz\b/.test(name) ||
    /\bweekly\s+shonen\s*jump\b/.test(name) ||
    /^manga\s*plus\b/.test(name)
  );
}

export function searchUrl(
  site: "getcomics" | "nyaa",
  q: string,
  cat: string,
  feed = true,
  p = 1,
  sort?: "seeders",
) {
  if (site === "getcomics")
    return (
      "https://getcomics.org/?" +
      new URLSearchParams({
        s: q,
        ...(feed ? { feed: "rss2" } : {}),
        ...(p > 1 ? { paged: String(p) } : {}),
      })
    );
  return (
    "https://nyaa.si/?" +
    new URLSearchParams({
      q,
      c: cat,
      f: "0",
      ...(feed ? { page: "rss" } : {}),
      ...(p > 1 ? { p: String(p) } : {}),
      ...(sort === "seeders" ? { s: "seeders", o: "desc" } : {}),
    })
  );
}
function claimCoveredUnits(target: Target, name: string) {
  const claims = extractMangaClaims({ name, provider: "nyaa" });
  if (claims.language === "non-english") return [] as number[];
  const aliases = new Set(
    [target.data.name, ...target.data.aliases].map((value) => normalize(value)).filter(Boolean),
  );
  if (!claims.claimedSeries || !aliases.has(normalize(claims.claimedSeries))) return [] as number[];
  const covered = new Set<number>();
  const add = (value: number) => {
    if (Number.isSafeInteger(value) && value > 0 && value <= 100_000 && covered.size < 5000)
      covered.add(value);
  };
  const addRange = (first: number, last: number) => {
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first) return;
    for (let unit = first; unit <= last && covered.size < 5000; unit++) add(unit);
  };
  if (target.data.volumesOnly) {
    for (const unit of claims.volumeNumbers) add(unit);
    for (const range of claims.volumeRanges) addRange(range.first, range.last);
  } else {
    for (const unit of claims.chapterNumbers) add(unit);
    for (const range of claims.chapterRanges) addRange(range.first, range.last);
    const editions = target.editions ?? [];
    const addVolume = (volume: number) => {
      const mapping = editions
        .filter(
          (edition) =>
            edition.format === "volume" &&
            /^en(-|$)/i.test(edition.language) &&
            edition.volume === volume,
        )
        .sort((a, b) => b.quality - a.quality)[0];
      if (mapping) addRange(mapping.start, mapping.end);
    };
    for (const volume of claims.volumeNumbers) addVolume(volume);
    for (const range of claims.volumeRanges)
      for (let volume = range.first; volume <= range.last && covered.size < 5000; volume++)
        addVolume(volume);
  }
  return [...covered];
}

function coveredChapterUnits(target: Target, hits: Hit[]) {
  const covered = new Set<number>();
  for (const hit of hits) {
    if (!hit || typeof hit.name !== "string") continue;
    for (const unit of claimCoveredUnits(target, hit.name)) covered.add(unit);
  }
  return covered;
}

const ANTHOLOGY_GAP_WINDOW = 30;
export function mangaAnthologyGapEligible(target: Target) {
  if (target.data.kind !== "manga" || target.data.finished === true) return false;
  const missing = missingUnitNumbers(target, "manga");
  if (!missing.length) return false;
  const publication = target.data.publication;
  if (publication && Number.isSafeInteger(publication.through) && publication.through > 0) {
    const newest = publication.through;
    // Weekly anthology packs cover recent publication weeks, not the whole
    // back catalogue. Search them for gaps within the recent window.
    return missing.some((unit) => unit <= newest && newest - unit <= ANTHOLOGY_GAP_WINDOW);
  }
  // Recency unknown: anthology lookups remain available after title/number
  // searches for the remaining missing chapters.
  return true;
}
function anthologyNeeded(target: Target, hits: Hit[], kind: string) {
  if (kind !== "manga" || target.data.finished === true) return false;
  const missing = missingUnitNumbers(target, "manga");
  if (!missing.length) return false;
  const covered = coveredChapterUnits(target, hits);
  const uncovered = missing.filter((unit) => !covered.has(unit));
  if (!uncovered.length) return false;
  return mangaAnthologyGapEligible({ ...target, units: uncovered });
}

export function archiveQueries(t: Target) {
  const { name, year, kind, aliases } = t.data;
  const names = [...new Set([name, ...aliases])].slice(0, 4);
  const attempts = new Set<string>();
  for (const value of names) {
    const phrase = value
      .replace(/[^\p{L}\p{N} ]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    if (!phrase) continue;
    const title = 'mediatype:movies AND title:"' + phrase + '"';
    if (kind === "movie") attempts.add(title + " AND year:" + year);
    attempts.add(title);
    if (kind === "tv")
      attempts.add("mediatype:movies AND collection:" + phrase.toLowerCase().replaceAll(" ", ""));
  }
  return [...attempts].map(
    (q) =>
      "https://archive.org/advancedsearch.php?" +
      new URLSearchParams({
        q,
        "fl[]": "identifier,title,year",
        rows: "50",
        page: "1",
        output: "json",
        "sort[]": "identifier asc",
      }),
  );
}
export function archiveResults(body: string): Hit[] {
  const docs = JSON.parse(body)?.response?.docs;
  if (!Array.isArray(docs)) throw Error("LAYOUT_CHANGED");
  return docs.slice(0, 50).flatMap((r) => {
    if (
      typeof r?.identifier !== "string" ||
      !/^[a-z0-9_][a-z0-9._-]{0,99}$/i.test(r.identifier) ||
      typeof r.title !== "string"
    )
      return [];
    const name = plain(r.title);
    if (!name) return [];
    const year = /^(19|20)\d{2}$/.test(String(r.year)) ? String(r.year) : "";
    return [
      {
        provider: "archive",
        ref: "https://archive.org/details/" + r.identifier,
        name: name + (year && !name.includes(year) ? " (" + year + ")" : ""),
      },
    ];
  });
}
function web(body: string): Hit[] {
  const result = JSON.parse(body);
  if (!result?.web && !result?.query) throw Error("LAYOUT_CHANGED");
  const rows = result.web?.results ?? [];
  if (!Array.isArray(rows)) throw Error("LAYOUT_CHANGED");
  return rows.slice(0, 10).flatMap((r: { title: string; url: string }) => {
    if (!URL.canParse(r.url) || typeof r.title !== "string") return [];
    const u = new URL(r.url);
    if (u.protocol !== "https:" || u.username || u.password) return [];
    return [{ provider: "web", ref: digest(u.href), name: plain(r.title), origin: u.hostname }];
  });
}
export function failure(e: unknown) {
  return e instanceof Error && /^[A-Z_]{3,40}$/.test(e.message) ? e.message : "PROVIDER_HTTP";
}
// Transient redirect failures must not turn into cached detail hits or health
// success. Gate/budget/cooldown errors propagate separately without recording a
// provider failure.
class TransientFailure extends Error {
  constructor(
    readonly code: string,
    readonly retry = 0,
  ) {
    super(code);
  }
}
export class Discovery {
  private providerRequestCounts = new Map<string, number>();
  private readonly budgetLeft = new Map<string, number>();
  private readonly opmPackFailures = new Set<string>();
  constructor(
    readonly state: State,
    private http: typeof fetch = fetch,
  ) {}
  private requestKey(request: string | { comicIntake: number }) {
    return typeof request === "string" ? "search:" + request : "intake:" + request.comicIntake;
  }
  providerRequestCount(request: string | { comicIntake: number }) {
    return this.providerRequestCounts.get(this.requestKey(request)) ?? 0;
  }
  resetProviderRequests(request: string | { comicIntake: number }) {
    this.providerRequestCounts.delete(this.requestKey(request));
  }
  private noteProviderRequest(request: string | { comicIntake: number }) {
    const key = this.requestKey(request);
    this.providerRequestCounts.set(key, (this.providerRequestCounts.get(key) ?? 0) + 1);
  }
  private budgetKey(request: string | { comicIntake: number }, host: string) {
    return (typeof request === "string" ? request : "intake:" + request.comicIntake) + ":" + host;
  }
  private async reserve(
    request: string | { comicIntake: number },
    provider: string,
    db?: PoolClient,
  ) {
    const host = provider === "nyaa-via-prowlarr" ? "nyaa" : provider.split("-")[0];
    const budgetKey = this.budgetKey(request, host);
    const run = async (client: PoolClient) => {
      const state = await client.query(
        "select 1 from discovery_health where (provider=$1 or (split_part(provider,'-',1)=$2 and last_error in ('RATE_LIMIT','ACCESS_REQUIRED'))) and paused_until>now()",
        [provider, host],
      );
      if (state.rowCount) throw Error("COOLDOWN");
      const daily = discoveryDailyBudget(host);
      await client.query("select pg_advisory_xact_lock(hashtextextended($1,58))", [
        "discovery-budget:" + host,
      ]);
      const isIntake = typeof request === "object";
      const providerKinds =
        host === "getcomics"
          ? "t.data->>'kind'='comic'"
          : host === "nyaa"
            ? "t.data->>'kind' in ('manga','anime','animeMovie')"
            : host === "archive"
              ? "t.data->>'kind' in ('movie','tv')"
              : "true";
      const retriedSql =
        "exists(select 1 from search_log l where l.request=s.request and l.code='REVIEW' and l.detail='Search queued again.' and l.happened>=date_trunc('day',now()))";
      let limit = daily;
      let firstAttempt = true;
      let activeShare = daily;
      if (isIntake) {
        const row = (
          await client.query("select attempts, created from comic_intakes where id=$1", [
            request.comicIntake,
          ])
        ).rows[0] as { attempts?: number } | undefined;
        firstAttempt = !row || Number(row.attempts ?? 1) <= 1;
      } else {
        const active = await client.query(
          "select count(*)::int as n from searches where phase in ('waiting','searching') and expires>now()",
        );
        const titles = Math.max(1, Number(active.rows[0]?.n ?? 1));
        activeShare = Math.max(1, Math.floor(daily / titles));
        const row = (
          await client.query(
            `select s.attempt, ${retriedSql} as retried, r.created from searches s join requests r on r.id=s.request where s.request=$1`,
            [request],
          )
        ).rows[0] as { attempt?: number; retried?: boolean } | undefined;
        firstAttempt = !row || Number(row.attempt ?? 0) === 0 || row.retried === true;
      }
      // Count waiting work that can still run today for this provider. A
      // lookup waiting on a share limit is included so a freed or lent share
      // retries it today instead of reserving it for tomorrow.
      const budgetWaitingSearchSql =
        "exists(select 1 from search_log l where l.request=s.request and l.code='QUERY' and l.detail ~ 'BUDGET(_SHARE)?$' and l.happened>=date_trunc('day',now()))";
      const counts = (
        await client.query(
          `select (select count(*)::int from searches s join requests r on r.id=s.request join titles t on t.id=r.title where s.phase in ('waiting','searching') and s.expires>now() and (s.due < date_trunc('day',now()) + interval '1 day' or ${budgetWaitingSearchSql}) and (s.attempt=0 or ${retriedSql}) and ${providerKinds}) as pending_search, (select count(*)::int from comic_intakes where (state='pending' or state='running') and expires>now() and (next_attempt < date_trunc('day',now()) + interval '1 day' or last_error in ('BUDGET','BUDGET_SHARE')) and attempts<=1) as pending_intakes, (select count(*)::int from searches s join requests r on r.id=s.request join titles t on t.id=r.title where s.phase in ('waiting','searching','transferring','review') and s.expires>now() and (s.due < date_trunc('day',now()) + interval '1 day' or ${budgetWaitingSearchSql}) and s.attempt>0 and not ${retriedSql} and ${providerKinds}) as pending_repeat_search, (select count(*)::int from comic_intakes where (state='pending' or state='running') and expires>now() and (next_attempt < date_trunc('day',now()) + interval '1 day' or last_error in ('BUDGET','BUDGET_SHARE')) and attempts>1) as pending_repeat_intakes`,
        )
      ).rows[0] as
        | {
            pending_search?: unknown;
            pending_intakes?: unknown;
            pending_repeat_search?: unknown;
            pending_repeat_intakes?: unknown;
          }
        | undefined;
      let pendingSearch = Number(counts?.pending_search ?? 0);
      let pendingIntake =
        host === "getcomics" ? Number(counts?.pending_intakes ?? 0) : 0;
      let pendingRepeats =
        Number(counts?.pending_repeat_search ?? 0) +
        (host === "getcomics" ? Number(counts?.pending_repeat_intakes ?? 0) : 0);
      if (firstAttempt && pendingSearch + pendingIntake === 0) pendingSearch = 1;
      if (!firstAttempt && pendingRepeats === 0) pendingRepeats = 1;
      const usageRows = (
        await client.query(
          "select provider,used from discovery_shared_budget where day=current_date and provider = any($1::text[])",
          [[host, host + ":new", host + ":repeat"]],
        )
      ).rows as { provider?: string; used?: unknown }[];
      const usedTotal = Number(usageRows.find((row) => row.provider === host)?.used ?? 0);
      const usedNew = Number(usageRows.find((row) => row.provider === host + ":new")?.used ?? 0);
      const usedRepeat = Number(
        usageRows.find((row) => row.provider === host + ":repeat")?.used ?? 0,
      );
      const hasNew = pendingSearch + pendingIntake > 0;
      const hasRepeat = pendingRepeats > 0;
      let newShare = 0;
      let repeatShare = 0;
      if (hasNew && hasRepeat) {
        const cap =
          daily >= 2 ? Math.min(daily - 1, Math.max(1, Math.floor((daily * 2) / 3))) : 0;
        newShare = Math.min(
          cap,
          Math.max(
            FIRST_ATTEMPT_RESERVE,
            pendingSearch * SEARCH_FIRST_ATTEMPT_BUDGET +
              pendingIntake * COMIC_INTAKE_LOOKUP_LIMIT,
          ),
        );
        repeatShare = daily - newShare;
      } else if (hasNew) newShare = daily;
      else if (hasRepeat) repeatShare = daily;
      const pendingNew = Math.max(1, pendingSearch + pendingIntake);
      const fairShareNew = Math.max(1, Math.floor(newShare / pendingNew));
      const fairShareRepeat = Math.max(
        1,
        Math.floor(repeatShare / Math.max(1, pendingRepeats)),
      );
      let hardCap: number;
      let fairShare: number;
      if (firstAttempt) {
        if (isIntake) {
          hardCap = COMIC_INTAKE_LOOKUP_LIMIT;
          fairShare = fairShareNew;
        } else {
          hardCap = Math.max(SEARCH_FIRST_ATTEMPT_BUDGET, activeShare);
          fairShare = fairShareNew;
        }
      } else if (isIntake) {
        hardCap = COMIC_INTAKE_LOOKUP_LIMIT;
        fairShare = fairShareRepeat;
      } else {
        hardCap = activeShare;
        fairShare = fairShareRepeat;
      }
      limit = Math.min(hardCap, fairShare);
      // Each side keeps its guaranteed share while it has runnable work today;
      // only unused share is lent. When earlier legacy usage leaves less than
      // both sides still need, split the remainder by remaining need so neither
      // side is starved and the daily total never exceeds its cap.
      const remaining = Math.max(0, daily - usedTotal);
      const needNew = hasNew ? Math.max(0, newShare - usedNew) : 0;
      const needRepeat = hasRepeat ? Math.max(0, repeatShare - usedRepeat) : 0;
      let allowance = 0;
      if (remaining > 0) {
        if (needNew === 0 && needRepeat === 0) allowance = remaining;
        else if (firstAttempt) {
          if (needNew === 0) allowance = Math.max(0, remaining - needRepeat);
          else if (needRepeat === 0) allowance = remaining;
          else if (remaining >= needNew + needRepeat) allowance = remaining - needRepeat;
          else allowance = Math.floor((remaining * needNew) / (needNew + needRepeat));
        } else {
          if (needRepeat === 0) allowance = Math.max(0, remaining - needNew);
          else if (needNew === 0) allowance = remaining;
          else if (remaining >= needNew + needRepeat) allowance = remaining - needNew;
          else allowance = Math.floor((remaining * needRepeat) / (needNew + needRepeat));
        }
      }
      const quota = isIntake
        ? await client.query(
            "insert into comic_intake_budget(provider,intake_id,day,used) values($1,$2,current_date,1) on conflict(provider,intake_id,day) do update set used=comic_intake_budget.used+1 where comic_intake_budget.used<$3 returning used",
            [host, request.comicIntake, limit],
          )
        : await client.query(
            "insert into acquisition_budget values($1,$2,current_date,1) on conflict(provider,request,day) do update set used=acquisition_budget.used+1 where acquisition_budget.used<$3 returning used",
            [host, request, limit],
          );
      if (!quota.rowCount) {
        this.budgetLeft.set(budgetKey, 0);
        if (remaining > 0 && limit < hardCap) throw Error("BUDGET_SHARE");
        throw Error("BUDGET");
      }
      if (remaining <= 0) {
        this.budgetLeft.set(budgetKey, 0);
        throw Error("BUDGET");
      }
      if (allowance < 1) {
        this.budgetLeft.set(budgetKey, 0);
        throw Error("BUDGET_SHARE");
      }
      const total = await client.query(
        "insert into discovery_shared_budget(provider,day,used) values($1,current_date,1) on conflict(provider,day) do update set used=discovery_shared_budget.used+1 where discovery_shared_budget.used<$2 returning used",
        [host, daily],
      );
      if (!total.rowCount) {
        this.budgetLeft.set(budgetKey, 0);
        throw Error("BUDGET");
      }
      const shared = await client.query(
        "insert into discovery_shared_budget(provider,day,used) values($1,current_date,1) on conflict(provider,day) do update set used=discovery_shared_budget.used+1 where discovery_shared_budget.used<$2 returning used",
        [host + (firstAttempt ? ":new" : ":repeat"), daily],
      );
      if (!shared.rowCount) {
        this.budgetLeft.set(budgetKey, 0);
        throw Error("BUDGET");
      }
      const quotaUsed = Number((quota.rows[0] as { used?: unknown } | undefined)?.used ?? 0);
      const totalUsed = Number((total.rows[0] as { used?: unknown } | undefined)?.used ?? 0);
      const remainingAfter = Math.min(
        limit - (Number.isFinite(quotaUsed) ? quotaUsed : 0),
        daily - (Number.isFinite(totalUsed) ? totalUsed : 0),
      );
      this.budgetLeft.set(
        budgetKey,
        Math.max(0, Number.isFinite(remainingAfter) ? remainingAfter : 0),
      );
      return (
        await client.query(
          "insert into discovery_clock values($1,clock_timestamp()+$2*interval '1 millisecond') on conflict(host) do update set next_at=greatest(discovery_clock.next_at,clock_timestamp())+$2*interval '1 millisecond' returning extract(epoch from (next_at-clock_timestamp()))*1000-$2 delay",
          [host, host === "nyaa" ? 5500 : 1000],
        )
      ).rows[0].delay;
    };
    const slot = db ? await run(db) : await this.state.tx(run);
    if (slot > 0) await wait(Math.ceil(Number(slot)));
  }
  private async recordFailure(
    provider: string,
    request: string | { comicIntake: number },
    code: string,
    retry: number,
    db?: PoolClient,
  ) {
    const increment = Number(code === "LAYOUT_CHANGED");
    const retrySeconds = Math.min(2147483647, Math.ceil(retry));
    const run = async (client: PoolClient) => {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
        "discovery-health:" + provider,
      ]);
      const previous = (
        await client.query(
          "select failures, paused_until, (paused_until is not null and paused_until > now()) as paused from discovery_health where provider=$1 for update",
          [provider],
        )
      ).rows[0] as { paused?: boolean } | undefined;
      const updated = (
        await client.query(
          "insert into discovery_health(provider,last_error,failures,paused_until) values($1,$2,$3,case when $4::int>0 then now()+$4*interval '1 second' end) on conflict(provider) do update set failures=discovery_health.failures+$3,last_error=$2,paused_until=case when $4>0 then now()+$4*interval '1 second' when discovery_health.failures+$3>=3 then now()+interval '1 hour' end returning failures, paused_until, (paused_until is not null and paused_until > now()) as paused",
          [provider, code, increment, retrySeconds],
        )
      ).rows[0] as { failures?: number; paused?: boolean } | undefined;
      return {
        alert: code === "LAYOUT_CHANGED" && previous?.paused !== true && updated?.paused === true,
      };
    };
    const result = db ? await run(db) : await this.state.tx(run);
    if (result.alert && typeof request === "string") {
      log("LAYOUT_CHANGED", request, "discovery");
      const alert = "insert into search_alerts(request,body) values($1,$2)";
      const params = [
        request,
        provider + " parser changed. Paused for one hour. Other providers will continue.",
      ];
      if (db) await db.query(alert, params);
      else await this.state.pool.query(alert, params);
    }
  }
  private cacheKey(provider: string, url: string) {
    // Detail payloads gained resolved PixelDrain mirrors; never reuse v1 detail
    // entries that predate button resolution.
    return digest((provider.endsWith("-detail") ? "v2/" : "v1/") + provider + "/" + url);
  }
  private async cachedPage(
    provider: string,
    url: string,
    db?: PoolClient,
  ): Promise<Hit[] | undefined> {
    const query = "select payload from search_cache where cache_key=$1 and expires>now()";
    const params = [this.cacheKey(provider, url)];
    const old = db ? await db.query(query, params) : await this.state.pool.query(query, params);
    return old.rowCount ? (old.rows[0].payload as Hit[]) : undefined;
  }
  // Accepted, approved or review discoveries keep their inspected detail files
  // across search-cache expiry. Reuse those persisted rows instead of losing
  // the plan when the one-hour detail cache is evicted. Bounded to this request.
  private async storedDetails(request: string): Promise<Map<string, Hit>> {
    const rows = await this.state.pool.query<{ release: Hit; outcome?: string }>(
      "select release,decision->>'outcome' as outcome from discoveries where request=$1 and not rejected and (accepted or pack or decision->>'outcome' in ('review','reject')) and jsonb_typeof(release->'files')='array' and jsonb_array_length(release->'files')>0 order by accepted desc,pack desc,attempt desc,key limit 300",
      [request],
    );
    const details = new Map<string, Hit>();
    for (const row of rows.rows) {
      const release = row.release;
      if (
        !release ||
        typeof release.provider !== "string" ||
        typeof release.ref !== "string" ||
        !Array.isArray(release.files) ||
        !release.files.length
      )
        continue;
      // Anthology packs are rejected as "different title" by decide() because
      // their release name lacks the series name; keep their inspected files
      // so bookDecision can still offer a requested chapter after cache expiry.
      if (row.outcome === "reject" && !isMangaAnthology(release.name)) continue;
      const key = release.provider + "\u0000" + release.ref;
      if (!details.has(key)) details.set(key, release);
    }
    return details;
  }
  async fetchPage(
    request: string | { comicIntake: number },
    provider: string,
    url: string,
    parse: (s: string) => Hit[] | Promise<Hit[]>,
    headers: Record<string, string> = {},
    db?: PoolClient,
  ) {
    const key = this.cacheKey(provider, url);
    const cached = await this.cachedPage(provider, url, db);
    if (cached) return cached;
    await this.reserve(request, provider, db);
    this.noteProviderRequest(request);
    let retry = 0;
    try {
      const response = await this.http(url, {
        headers,
        signal: AbortSignal.timeout(provider.startsWith("prowlarr") ? 90000 : 16000),
        redirect: "error",
      });
      if ([403, 429, 503].includes(response.status)) {
        const header = response.headers.get("retry-after") ?? "";
        retry = Math.max(
          3600,
          /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000 || 0,
        );
        await response.body?.cancel().catch(() => undefined);
        throw Error(response.status === 403 ? "ACCESS_REQUIRED" : "RATE_LIMIT");
      }
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw Error("NOT_FOUND");
      }
      const text = (await bounded(response, 4 * 1024 ** 2)).toString();
      if (/<title>\s*(?:just a moment|access denied|attention required)/i.test(text)) {
        retry = 3600;
        throw Error("ACCESS_REQUIRED");
      }
      let hits: Hit[];
      try {
        hits = await parse(text);
      } catch (e) {
        if (
          e instanceof TransientFailure ||
          (e instanceof Error &&
            (e.message === "COOLDOWN" ||
              e.message === "BUDGET" ||
              e.message === "BUDGET_SHARE"))
        )
          throw e;
        throw Error("LAYOUT_CHANGED");
      }
      const persist = async (client: PoolClient) => {
        await client.query(
          "insert into discovery_health(provider,last_success) values($1,now()) on conflict(provider) do update set failures=0,last_error=null,paused_until=null,last_success=now()",
          [provider],
        );
        await client.query("delete from search_cache where expires<=now()");
        await client.query(
          "insert into search_cache values($1,$2,now()+interval '1 hour') on conflict(cache_key) do update set payload=excluded.payload,expires=excluded.expires",
          [key, JSON.stringify(hits)],
        );
      };
      if (db) await persist(db);
      else await this.state.tx(persist);
      return hits;
    } catch (e) {
      if (
        e instanceof Error &&
        (e.message === "COOLDOWN" || e.message === "BUDGET" || e.message === "BUDGET_SHARE")
      )
        throw e;
      const code = e instanceof TransientFailure ? e.code : failure(e);
      await this.recordFailure(
        provider,
        request,
        code,
        e instanceof TransientFailure ? e.retry : retry,
        db,
      );
      throw e;
    }
  }
  async resolvePixeldrain(
    hit: Hit,
    note?: (outcome: string) => void,
    options?: { request?: string; provider?: string; db?: PoolClient },
  ) {
    const pending = pixeldrainButtons(hit);
    if (!pending.length) return hit;
    const provider = options?.provider ?? "getcomics-detail";
    const request = options?.request;
    const mirrors = new Set(hit.mirrors ?? []);
    const deadline = Date.now() + 16000;
    for (const url of pending) {
      if (request) {
        await this.reserve(request, provider, options?.db);
        this.noteProviderRequest(request);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        note?.("PROVIDER_HTTP");
        throw new TransientFailure("PROVIDER_HTTP");
      }
      try {
        const response = await this.http(url, {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          signal: AbortSignal.timeout(remaining),
        });
        if ([403, 429, 503].includes(response.status)) {
          const header = response.headers.get("retry-after") ?? "";
          const retry = Math.max(
            3600,
            /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000 || 0,
          );
          await response.body?.cancel().catch(() => undefined);
          const code = response.status === 403 ? "ACCESS_REQUIRED" : "RATE_LIMIT";
          note?.(code);
          throw new TransientFailure(code, retry);
        }
        if (response.status >= 500 || response.status === 408) {
          await response.body?.cancel().catch(() => undefined);
          note?.("PROVIDER_HTTP");
          throw new TransientFailure("PROVIDER_HTTP");
        }
        if (response.status !== 302) {
          await response.body?.cancel().catch(() => undefined);
          note?.("BUTTON_REJECTED");
          continue;
        }
        const location = response.headers.get("location") ?? "";
        await response.body?.cancel().catch(() => undefined);
        if (!URL.canParse(location)) {
          note?.("BUTTON_REJECTED");
          continue;
        }
        const target = new URL(location);
        if (
          target.origin !== "https://pixeldrain.com" ||
          target.username ||
          target.password ||
          target.search ||
          target.hash ||
          !/^\/u\/[\w-]{4,32}$/.test(target.pathname)
        ) {
          note?.("BUTTON_REJECTED");
          continue;
        }
        mirrors.add("pixeldrain:" + target.pathname.slice(3));
      } catch (e) {
        if (e instanceof TransientFailure) throw e;
        note?.(failure(e));
        throw new TransientFailure(failure(e));
      }
    }
    return { ...hit, mirrors: [...mirrors].sort().slice(0, 20) };
  }
  private async rejectedKeys(request: string): Promise<Set<string>> {
    const rows = await this.state.pool.query(
      "select key from discoveries where request=$1 and rejected",
      [request],
    );
    return new Set(rows.rows.map((row: { key: unknown }) => String(row.key)));
  }
  private async intakeListings(request: string, rejected: Set<string>): Promise<Hit[]> {
    const rows = await this.state.pool.query(
      "select l.provider,l.name,l.year,l.ref from comic_intake_listings l join comic_intakes i on i.id=l.intake_id where i.request=$1 order by l.idx",
      [request],
    );
    const list = rows.rowCount
      ? rows.rows
      : (
          await this.state.pool.query(
            "select d.provider,d.name,d.year,d.ref from comic_intake_discoveries d join comic_intakes i on i.id=d.intake_id where i.request=$1",
            [request],
          )
        ).rows;
    return list
      .map(
        (row: { provider: string; name: string; year?: number; ref: string }) =>
          ({
            provider: row.provider,
            ref: row.ref,
            name: row.name,
            ...(typeof row.year === "number" && Number.isSafeInteger(row.year)
              ? { year: row.year }
              : {}),
          }) as Hit & { year?: number },
      )
      .filter((hit: Hit) => !rejected.has(fingerprint(hit)));
  }
  async collect(
    request: string,
    target: Target & { attempt?: number },
    stillActive: () => Promise<boolean>,
  ) {
    if (typeof request === "string") {
      this.budgetLeft.delete(request + ":nyaa");
      this.budgetLeft.delete(request + ":getcomics");
    }
    const hits: Hit[] = [],
      notes: string[] = [];
    const kind = target.data.kind;
    let seededListings: Hit[] | undefined;
    let rejected = new Set<string>();
    if (typeof request === "string" && kind === "comic") {
      rejected = await this.rejectedKeys(request);
      const seeded = await this.intakeListings(request, rejected);
      if (seeded.length) {
        seededListings = seeded;
        hits.push(...seeded);
      }
    }
    const site =
      kind === "comic" ? "getcomics" : kind === "manga" || kind.startsWith("anime") ? "nyaa" : null;
    const cat = kind === "manga" ? "3_1" : "1_2";
    let progress: { searched: number[]; generalDone: boolean } | undefined;
    if (typeof request === "string" && (kind === "comic" || kind === "manga")) {
      const row = (
        await this.state.pool.query(
          "select searched, general_done from discovery_unit_progress where request=$1",
          [request],
        )
      ).rows[0] as { searched?: unknown; general_done?: unknown } | undefined;
      if (row) {
        const searched = Array.isArray(row.searched)
          ? row.searched.map(Number).filter((unit) => Number.isSafeInteger(unit) && unit > 0)
          : [];
        const missing = missingUnitNumbers(target, kind);
        const covered = missing.length > 0 && missing.every((unit) => searched.includes(unit));
        progress = { searched: covered ? [] : searched, generalDone: row.general_done === true };
      }
    }
    const queryTarget = progress ? { ...target, searchedUnits: progress.searched } : target;
    const baseNames =
      kind === "comic"
        ? [...new Set([...getcomicsQueries(target.data), ...comicUnitQueries(queryTarget)])]
        : queries(queryTarget);
    const anthologyNames: string[] =
      kind === "manga" && target.data.finished !== true ? mangaAnthologyQueries() : [];
    const unitBase =
      kind === "manga"
        ? new Set(mangaUnitQueries(queryTarget))
        : new Set<string>();
    const titleBase = kind === "manga" ? baseNames.filter((q) => !unitBase.has(q)) : baseNames;
    const unitNames = kind === "manga" ? baseNames.filter((q) => unitBase.has(q)) : [];
    const gapAnthology =
      kind === "manga" &&
      target.data.finished !== true &&
      mangaAnthologyGapEligible(target);
    // Exact title and unit/chapter queries must get their own search slots, but
    // gap requests also need anthology listings and detail within a tight
    // fair-share budget, so interleave unit and anthology lookups.
    let names: string[];
    if (kind === "manga") {
      const ordered: string[] = [];
      if (titleBase.length) ordered.push(titleBase[0]);
      if (gapAnthology) {
        const max = Math.max(unitNames.length, anthologyNames.length);
        for (let index = 0; index < max; index++) {
          if (unitNames[index]) ordered.push(unitNames[index]);
          if (anthologyNames[index]) ordered.push(anthologyNames[index]);
        }
        ordered.push(...titleBase.slice(1));
      } else {
        ordered.push(...unitNames, ...anthologyNames, ...titleBase.slice(1));
      }
      names = [...new Set(ordered)];
    } else {
      names = baseNames;
    }
    const record = (id: string, q: string, outcome: string) =>
      notes.push([id, q.slice(0, 160), outcome].join(" · "));
    const check = async () => {
      if (!(await stillActive())) throw Error("SEARCH_CHANGED");
    };
    const attempted = new Set<string>();
    let indexerCache: Hit[] | undefined;
    const loadIndexers = async (): Promise<Hit[]> => {
      if (indexerCache) return indexerCache;
      try {
        indexerCache = await this.fetchPage(
          request,
          "prowlarr-directory",
          "http://127.0.0.1:9696/api/v1/indexer",
          (s2) => {
            const v = JSON.parse(s2);
            if (!Array.isArray(v)) throw Error("LAYOUT_CHANGED");
            return v
              .filter(
                (i) =>
                  i.enable &&
                  i.protocol === "torrent" &&
                  Number.isInteger(i.id) &&
                  typeof i.name === "string",
              )
              .map((i) => ({ provider: "prowlarr", ref: String(i.id), name: plain(i.name) }));
          },
          { "X-Api-Key": process.env.PROWLARR_KEY ?? "" },
        );
      } catch (e) {
        record("prowlarr", "directory", failure(e));
        // One directory failure per search, even when two passes need the list.
        indexerCache = [];
      }
      return indexerCache;
    };
    const resolveHashes = async (rows: Hit[], raw: unknown): Promise<Hit[]> => {
      if (!Array.isArray(raw) || attempted.size >= 8) return rows;
      const downloads = new Map<string, string>();
      for (const item of raw) {
        if (!item || !Number.isSafeInteger(item.indexerId) || typeof item.guid !== "string") continue;
        const href = typeof item.downloadUrl === "string" ? item.downloadUrl : "";
        if (!URL.canParse(href)) continue;
        const u = new URL(href);
        if (u.origin !== "http://127.0.0.1:9696" || !/^\/\d+\/download$/.test(u.pathname)) continue;
        downloads.set(item.indexerId + ":" + digest(item.guid), u.href);
      }
      const picks = decide(target, rows)
        .filter((v) => v.outcome !== "reject" && !v.hit.infoHash && downloads.has(v.hit.ref))
        .slice(0, 8 - attempted.size);
      const deadline = Date.now() + 75000;
      for (const v of picks) {
        const href = downloads.get(v.hit.ref) as string;
        if (attempted.has(href)) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        attempted.add(href);
        try {
          const r = await this.http(href, {
            redirect: "manual",
            signal: AbortSignal.timeout(Math.min(30000, remaining)),
          });
          const location = r.headers.get("location") ?? "";
          const hash = r.status >= 300 && r.status < 400 ? magnetHash(location) : undefined;
          if (hash) v.hit.infoHash = hash;
          else if (r.status >= 300 && r.status < 400 && /^magnet:/i.test(location))
            record("prowlarr", "hash", "MAGNET_INVALID");
        } catch (e) {
          record("prowlarr", "hash", failure(e));
        }
      }
      return rows;
    };
    const searchProwlarr = async (ids: Hit[], viaNyaa: boolean) => {
      for (const q of ids.length ? names : []) {
        await check();
        try {
          for (let pg = 0; pg < 3; pg++) {
            const url =
              "http://127.0.0.1:9696/api/v1/search?" +
              new URLSearchParams([
                ["query", q],
                ["limit", "100"],
                ["offset", String(pg * 100)],
                ...ids.map((i) => ["indexerIds", i.ref]),
                ...(viaNyaa ? [["categories", kind === "manga" ? "7030" : "5070"]] : []),
              ]);
            const rows = await this.fetchPage(
              request,
              viaNyaa ? "nyaa-via-prowlarr" : "prowlarr",
              url,
              async (s2) => {
                const raw = JSON.parse(s2);
                return resolveHashes(releases(raw), raw);
              },
              { "X-Api-Key": process.env.PROWLARR_KEY ?? "" },
            );
            record("prowlarr", q, String(rows.length));
            const unique = rows.filter(
              (r) => !hits.some((h) => h.provider === r.provider && h.ref === r.ref),
            );
            hits.push(...unique);
            if (!unique.length || rows.length < 100) break;
          }
        } catch (e) {
          record("prowlarr", q, failure(e));
          break;
        }
      }
    };
    const is1337x = (h: Hit) => /^1337x/i.test(h.name);
    let first1337xUsable = false;
    let first1337xAttempted = false;
    if (kind === "animeMovie" && process.env.PROWLARR_KEY) {
      await check();
      const idx = await loadIndexers();
      const only = idx.filter(is1337x);
      if (only.length) {
        first1337xAttempted = true;
        await searchProwlarr(only, false);
        first1337xUsable = decide(
          target,
          hits.filter((h) => h.provider === "prowlarr"),
        ).some((v) => v.outcome !== "reject" && /^[a-f0-9]{40}$/i.test(v.hit.infoHash ?? ""));
      }
    }
    const runSite = async () => {
      if (site) {
        let empty = true;
        const persistedDetail = await this.storedDetails(request);
        const persistedKey = (hit: Hit) => hit.provider + "\u0000" + hit.ref;
        let earlyDetailCount = 0;
        // Manga anthology titles list chapters only inside weekly pack detail
        // files and never match the series name. Give those queries dedicated,
        // bounded listing slots first so base queries cannot consume the shared
        // cap and starve them (Kagurabachi 121+).
        const baseListingLimit = 24;
        const anthologyQueryListingLimit = 2;
        const anthologySet = new Set(anthologyNames);
        const anthologyListingLimit = anthologySet.size * anthologyQueryListingLimit;
        const unitQueries =
          kind === "manga"
            ? mangaUnitQueries(queryTarget)
            : kind === "comic"
              ? comicUnitQueries(queryTarget)
              : [];
        const unitSet = new Set(unitQueries);
        const unitQueryListingLimit = 1;
        const unitListingLimit = Math.min(
          unitSet.size,
          kind === "comic" ? COMIC_UNIT_QUERY_LIMIT : MANGA_UNIT_QUERY_LIMIT,
        );
        const skipGeneral =
          kind === "comic" && unitQueries.length > 0 && progress?.generalDone === true;
        const generalListingLimit = skipGeneral
          ? 0
          : Math.max(0, baseListingLimit - unitListingLimit);
        const searchedThisPass = new Set<number>();
        let generalSucceeded = false;
        // Exact title and unit queries stay first, then gap-needed anthology
        // lookups, then remaining variants within the same bounded caps.
        const listingNames = names;
        const budgetKey = typeof request === "string" ? request + ":nyaa" : "";
        const gapReserve = gapAnthology && site === "nyaa" && typeof request === "string";
        const budgetRemaining = () => (gapReserve ? this.budgetLeft.get(budgetKey) : undefined);
        const primaryTitle = titleBase[0];
        const criticalNames = gapReserve
          ? [primaryTitle, unitNames[0], anthologyNames[0]].filter(
              (q): q is string => typeof q === "string" && q.length > 0,
            )
          : [];
        const lastCritical = criticalNames.at(-1);
        let earlyDetailDone = false;
        const earlyAnthologyDetail = async () => {
          if (earlyDetailDone) return;
          earlyDetailDone = true;
          if (target.attempt && Number(target.attempt) > 0) return;
          let candidate: Hit | undefined;
          for (const hit of hits) {
            if (
              hit.provider !== "nyaa" ||
              !/^\/view\/\d+$/.test(hit.ref) ||
              !isMangaAnthology(hit.name) ||
              (Array.isArray(hit.files) && hit.files.length)
            )
              continue;
            const key = persistedKey(hit);
            if (persistedDetail.has(key)) continue;
            const [fromCache] =
              (await this.cachedPage(site + "-detail", page(site, hit.ref))) ?? [];
            if (fromCache) continue;
            candidate = hit;
            break;
          }
          if (!candidate) return;
          earlyDetailCount++;
          try {
            const [enriched] = await this.fetchPage(
              request,
              site + "-detail",
              page(site, candidate.ref),
              async (s) => [
                await this.resolvePixeldrain(
                  details(candidate as Hit, s),
                  (outcome) => record(site, "pixeldrain", outcome),
                  { request, provider: site + "-detail" },
                ),
              ],
            );
            const index = hits.indexOf(candidate);
            if (index >= 0)
              hits[index] = {
                ...candidate,
                files: enriched.files,
                issuer: enriched.issuer || candidate.issuer,
                mirrors: enriched.mirrors,
              };
          } catch (e) {
            record(site, "detail", failure(e));
          }
        };
        if (!seededListings) {
          let generalListingCount = 0;
          let unitListingCount = 0;
          let anthologyListingCount = 0;
          let noisyGeneralQueries = 0;
          let skipGeneralVariants = false;
          const queryListingCounts = new Map<string, number>();
          listing: for (const q of listingNames) {
            await check();
            if (gapReserve) {
              const left = budgetRemaining();
              if (left !== undefined && left <= 1) break listing;
            }
            const anthology = anthologySet.has(q);
            const unit = !anthology && unitSet.has(q);
            if (
              kind === "comic" &&
              site === "getcomics" &&
              !unit &&
              !anthology &&
              skipGeneralVariants
            )
              continue;
            if (anthology && !anthologyNeeded(target, hits, kind)) continue;
            if (unit) {
              const unitNumber = Number(q.split(/\s+/).at(-1));
              if (
                Number.isSafeInteger(unitNumber) &&
                unitNumber > 0 &&
                coveredChapterUnits(target, hits).has(unitNumber)
              ) {
                searchedThisPass.add(unitNumber);
                continue;
              }
              if (unitListingCount >= unitListingLimit) continue;
            } else if (anthology) {
              if (anthologyListingCount >= anthologyListingLimit) continue;
            } else if (generalListingCount >= generalListingLimit) continue;
            let first: Hit[] | undefined;
            let cutOff = false;
            const rssOnly =
              gapReserve && (q === primaryTitle || q === anthologyNames[0]);
            for (const feed of unit ? [true] : rssOnly ? [true] : [true, false]) {
              const method = site + (feed ? "-rss" : "-html");
              try {
                for (let p = 1; p <= 3; p++) {
                  if (gapReserve) {
                    const left = budgetRemaining();
                    if (left !== undefined) {
                      if (left <= 1) break listing;
                      if (!feed && q === primaryTitle && left <= 3) break;
                    }
                  }
                  if (unit) {
                    if (p > unitQueryListingLimit || unitListingCount >= unitListingLimit) break;
                    unitListingCount++;
                  } else if (anthology) {
                    const used = queryListingCounts.get(q) ?? 0;
                    if (
                      used >= anthologyQueryListingLimit ||
                      anthologyListingCount >= anthologyListingLimit
                    )
                      break;
                    queryListingCounts.set(q, used + 1);
                    anthologyListingCount++;
                  } else {
                    if (generalListingCount >= generalListingLimit) break;
                    generalListingCount++;
                  }
                  const url = searchUrl(site, q, cat, feed, p);
                  const rows = await this.fetchPage(request, method, url, (s) =>
                    feed ? rss(site, s, cat) : html(site, s),
                  );
                  if (unit) {
                    const unitNumber = Number(q.split(/\s+/).at(-1));
                    if (Number.isSafeInteger(unitNumber) && unitNumber > 0)
                      searchedThisPass.add(unitNumber);
                  } else if (!anthology) generalSucceeded = true;
                  record(method, q, String(rows.length));
                  if (!rows.length) break;
                  // Broad comic searches ("300") return pages of unrelated
                  // listings. Ignore a whole noisy page, stop paging it and,
                  // after a small bounded set, searching more title variants.
                  const noisyComicPage =
                    kind === "comic" &&
                    site === "getcomics" &&
                    rows.length >= 5 &&
                    !rows.some((row) =>
                      decide(target, [row]).some((verdict) => verdict.outcome !== "reject"),
                    );
                  const fresh = noisyComicPage
                    ? []
                    : rows.filter(
                        (r) =>
                          !hits.some((h) => h.provider === r.provider && h.ref === r.ref),
                      );
                  if (!noisyComicPage) hits.push(...fresh);
                  first = rows;
                  empty = false;
                  if (
                    site === "nyaa" &&
                    feed &&
                    !unit &&
                    !anthology &&
                    rows.length >= 75
                  ) {
                    cutOff = true;
                    break;
                  }
                  if (noisyComicPage) {
                    if (!unit && !anthology) {
                      noisyGeneralQueries++;
                      if (noisyGeneralQueries >= 4) skipGeneralVariants = true;
                    }
                    break;
                  }
                  if (!fresh.length || rows.length < (site === "nyaa" ? 75 : feed ? 10 : 12)) break;
                  await check();
                }
              } catch (e) {
                record(method, q, failure(e));
                if (
                  ["ACCESS_REQUIRED", "RATE_LIMIT", "BUDGET", "BUDGET_SHARE", "COOLDOWN", "LAYOUT_CHANGED"].includes(
                    failure(e),
                  )
                )
                  break listing;
              }
              if (cutOff || first?.length) break;
            }
            if (cutOff) {
              // Nyaa RSS ignores sorting and stops at 75 rows. Follow a cut-off
              // page with one seeder-sorted HTML query; missing chapters are
              // still searched later by title + number within the unit limits.
              // Under a tight gap share, keep slots for unit/anthology/detail.
              const left = gapReserve ? budgetRemaining() : undefined;
              if (gapReserve && (rssOnly || (left !== undefined && left <= 1))) continue;
              await check();
              try {
                const method = site + "-html";
                const rows = await this.fetchPage(
                  request,
                  method,
                  searchUrl(site, q, cat, false, 1, "seeders"),
                  (s) => html(site, s),
                );
                if (!anthology) generalSucceeded = true;
                record(method, q, String(rows.length));
                if (rows.length) {
                  const fresh = rows.filter(
                    (r) => !hits.some((h) => h.provider === r.provider && h.ref === r.ref),
                  );
                  hits.push(...fresh);
                  empty = false;
                }
              } catch (e) {
                record(site + "-html", q, failure(e));
                if (
                  ["ACCESS_REQUIRED", "RATE_LIMIT", "BUDGET", "BUDGET_SHARE", "COOLDOWN", "LAYOUT_CHANGED"].includes(
                    failure(e),
                  )
                )
                  break listing;
              }
            }
            if (gapReserve && q === lastCritical) await earlyAnthologyDetail();
          }
          if (typeof request === "string" && (kind === "comic" || kind === "manga")) {
            const merged = new Set(progress?.searched ?? []);
            for (const unit of searchedThisPass) merged.add(unit);
            const missing = missingUnitNumbers(target, kind);
            const allCovered =
              missing.length > 0 && missing.every((unit) => merged.has(unit));
            const searched = allCovered ? [] : [...merged].sort((a, b) => a - b);
            const generalDone = progress?.generalDone === true || generalSucceeded;
            await this.state.pool.query(
              "insert into discovery_unit_progress(request,searched,general_done,updated) values($1,$2,$3,now()) on conflict(request) do update set searched=excluded.searched,general_done=excluded.general_done,updated=now()",
              [request, searched, generalDone],
            );
          }
          if (empty) {
            await check();
            try {
              const control = await this.fetchPage(
                request,
                site + "-rss",
                searchUrl(site, kind === "comic" ? "Batman" : "One Piece", cat),
                (s) => rss(site, s, cat),
              );
              if (!control.length) record(site, "control", "EMPTY_CONTROL");
            } catch (e) {
              record(site, "control", failure(e));
            }
          }

        }
        // Rehydrate inspected detail files before ranking so review packs keep
        // their file evidence after the one-hour detail cache expires.
        for (let index = 0; index < hits.length; index++) {
          const hit = hits[index];
          if (Array.isArray(hit.files) && hit.files.length) continue;
          const known = persistedDetail.get(persistedKey(hit));
          if (!known) continue;
          hits[index] = {
            ...hit,
            files: known.files,
            issuer: hit.issuer || known.issuer,
            mirrors: hit.mirrors ?? known.mirrors,
          };
        }
        const ranked = decide(target, hits);
        const accepted = ranked.filter((v) => v.outcome !== "reject" && !rejected.has(v.key));
        // Anthology titles intentionally lack the series name; keep a bounded
        // share of detail-inspection slots for them so their file lists can be
        // read and validated before any offer is made.
        const anthologies =
          kind === "manga"
            ? ranked.filter(
                (v) =>
                  v.outcome === "reject" &&
                  v.hit.provider === "nyaa" &&
                  /^\/view\/\d+$/.test(v.hit.ref) &&
                  isMangaAnthology(v.hit.name),
              )
            : [];
        const anthologyDetailLimit = 2;
        // Accepted Nyaa releases without standalone chapter units (for example a
        // seeded complete volume pack such as "Title (v01-v09)") need their file
        // list before volume mappings can be offered. They otherwise rank behind
        // every individual volume/chapter result and never get a detail slot.
        const packs =
          kind === "manga"
            ? accepted.filter(
                (v) =>
                  v.hit.provider === "nyaa" &&
                  /^\/view\/\d+$/.test(v.hit.ref) &&
                  (v.units.length === 0 || nyaaMixedPack(v.hit.name, target.data)),
              )
            : [];
        // Prefer complete range/collection packs and well-seeded releases so a
        // unitless pack cannot be crowded out by weak single-volume discoveries.
        const packValue = (v: Verdict) =>
          Number(
            /\bv(?:ol(?:ume)?)?\.?\s*\d+\s*[-–]\s*v?\d+\b/i.test(v.hit.name) ||
              /\b(?:collection|omnibus|complete)\b/i.test(v.hit.name),
          );
        packs.sort(
          (a, b) =>
            packValue(b) - packValue(a) ||
            (b.hit.seeds ?? 0) - (a.hit.seeds ?? 0) ||
            b.quality - a.quality ||
            a.key.localeCompare(b.key),
        );
        const packDetailLimit = 2;
        // Packs already known from persisted state to contain a missing unit are
        // preferred over unseen packs; the rest still rotate by attempt so
        // repeated retries reach new packs even after detail cache entries expire.
        const available = new Set(target.availableUnits ?? []);
        const missingUnits = new Set(
          target.units.filter(
            (unit) => Number.isSafeInteger(unit) && unit > 0 && !available.has(unit),
          ),
        );
        const knownMissing = new Set<string>();
        if (kind === "manga" && missingUnits.size) {
          for (const [key, release] of persistedDetail) {
            const chapters = packChapters(
              target.data,
              Array.isArray(release.files) ? release.files : [],
            );
            if ([...chapters.keys()].some((unit) => missingUnits.has(unit))) knownMissing.add(key);
          }
        }
        const attempt =
          Number.isSafeInteger(target.attempt) && (target.attempt as number) > 0
            ? (target.attempt as number)
            : 0;
        const rotate = (candidates: Verdict[], limit: number) => {
          const known = candidates.filter((v) => knownMissing.has(persistedKey(v.hit)));
          const rest = candidates.filter((v) => !knownMissing.has(persistedKey(v.hit)));
          const offset = rest.length ? (attempt * limit) % rest.length : 0;
          return [...known, ...rest.slice(offset), ...rest.slice(0, offset)];
        };
        const rotatedAnthologies = rotate(anthologies, anthologyDetailLimit);
        const opmPriorityPacks =
          kind === "manga" && isOpmWebcomicTitle(target.data)
            ? packs.filter(
                (v) =>
                  nyaaOpmRangePack(v.hit.name, target.data) !== undefined &&
                  !this.opmPackFailures.has(request + "\u0000" + v.hit.ref),
              )
            : [];
        const remainingPacks = opmPriorityPacks.length
          ? packs.filter((v) => !opmPriorityPacks.includes(v))
          : packs;
        const rotatedPacks = [
          ...opmPriorityPacks,
          ...rotate(remainingPacks, packDetailLimit),
        ];
        const cachedDetail = async (candidates: Verdict[]) => {
          const cached = new Set<Verdict>();
          for (const v of candidates) {
            const [fromCache] = (await this.cachedPage(site + "-detail", page(site, v.hit.ref))) ?? [];
            const known = fromCache ?? persistedDetail.get(v.hit.provider + "\u0000" + v.hit.ref);
            if (!known) continue;
            cached.add(v);
            hits[hits.indexOf(v.hit)] = {
              ...v.hit,
              files: known.files,
              issuer: known.issuer || v.hit.issuer,
              mirrors: known.mirrors,
            };
          }
          return cached;
        };
        // Reuse detail files already cached or saved on accepted discoveries
        // without spending a network/budget slot, then give fresh detail slots to
        // unseen packs first, then anthologies, then remaining accepted results.
        const cachedAnthology = await cachedDetail(rotatedAnthologies);
        const unseenAnthologies = rotatedAnthologies.filter((v) => !cachedAnthology.has(v));
        const cachedPack = await cachedDetail(rotatedPacks);
        const unseenPacks = rotatedPacks.filter((v) => !cachedPack.has(v));
        const best: Verdict[] = [];
        const picked = new Set<Verdict>();
        const choose = (candidates: Verdict[], limit: number) => {
          let added = 0;
          for (const v of candidates) {
            if (added >= limit || best.length >= 4) break;
            if (picked.has(v) || cachedAnthology.has(v) || cachedPack.has(v)) continue;
            if (Array.isArray(v.hit.files) && v.hit.files.length) continue;
            if (persistedDetail.has(persistedKey(v.hit))) continue;
            picked.add(v);
            best.push(v);
            added++;
          }
        };
        choose(unseenPacks, packDetailLimit);
        choose(unseenAnthologies, Math.max(0, anthologyDetailLimit - earlyDetailCount));
        choose(accepted, 4);
        for (const v of best) {
          await check();
          try {
            const [enriched] = await this.fetchPage(
              request,
              site + "-detail",
              page(site, v.hit.ref),
              async (s) => [
                await this.resolvePixeldrain(
                  details(v.hit, s),
                  (outcome) => record(site, "pixeldrain", outcome),
                  { request, provider: site + "-detail" },
                ),
              ],
            );
            hits[hits.indexOf(v.hit)] = {
              ...v.hit,
              files: enriched.files,
              issuer: enriched.issuer || v.hit.issuer,
              mirrors: enriched.mirrors,
            };
          } catch (e) {
            const code = failure(e);
            record(site, "detail", code);
            const transient = [
              "BUDGET",
              "BUDGET_SHARE",
              "COOLDOWN",
              "RATE_LIMIT",
              "ACCESS_REQUIRED",
              "PROVIDER_HTTP",
              "PROVIDER_TIMEOUT",
              "PROVIDER_DNS",
              "PROVIDER_TEMPORARY",
            ].includes(code);
            if (
              !transient &&
              typeof request === "string" &&
              kind === "manga" &&
              isOpmWebcomicTitle(target.data) &&
              nyaaOpmRangePack(v.hit.name, target.data) !== undefined
            )
              this.opmPackFailures.add(request + "\u0000" + v.hit.ref);
            if (seededListings) {
              const index = hits.indexOf(v.hit);
              if (index >= 0) hits.splice(index, 1);
              if (!transient && typeof request === "string") {
                const key = fingerprint(v.hit);
                rejected.add(key);
                await this.state.pool.query(
                  "insert into discoveries(request,key,release,decision,priority,attempt,rejected,reject_source) values($1,$2,$3::jsonb,$4::jsonb,0,$5,true,'auto') on conflict(request,key) do update set rejected=true,reject_source='auto',decision=excluded.decision,release=excluded.release",
                  [
                    request,
                    key,
                    JSON.stringify(v.hit),
                    JSON.stringify({ outcome: "reject", key, units: [], reasons: [code] }),
                    Number(target.attempt ?? 0) + 1,
                  ],
                );
              }
            }
          }
        }
        // Reattach persisted accepted/approved detail files even when the detail
        // cache expired or the release dropped out of the current listing.
        for (const [key, release] of persistedDetail) {
          const index = hits.findIndex((h) => h.provider + "\u0000" + h.ref === key);
          if (index >= 0) {
            const hit = hits[index];
            if (Array.isArray(hit.files) && hit.files.length) continue;
            hits[index] = {
              ...hit,
              files: release.files,
              issuer: hit.issuer || release.issuer,
              mirrors: hit.mirrors ?? release.mirrors,
            };
            continue;
          }
          if (release.infoHash && hits.some((h) => h.infoHash === release.infoHash)) continue;
          hits.push(release);
        }
      }
    }; // end runSite
    if (!first1337xUsable) await runSite();
    if (!seededListings) {
      if (process.env.PROWLARR_KEY && !first1337xUsable) {
        const indexes = await loadIndexers();
        const ids = indexes.filter(
          (i) => !/^nyaa\.si$/i.test(i.name) || (site === "nyaa" && !hits.length),
        );
        const viaNyaa = ids.some((i) => /^nyaa\.si$/i.test(i.name));
        if (!ids.length) record("prowlarr", "source list", "NO_ADDITIONAL_INDEXERS");
        await searchProwlarr(first1337xAttempted ? ids.filter((i) => !is1337x(i)) : ids, viaNyaa);
      } else if (!process.env.PROWLARR_KEY) record("prowlarr", "setup", "PROWLARR_CONFIG");
      if (kind === "movie" || kind === "tv") {
        for (const url of archiveQueries(target)) {
          await check();
          const q = new URL(url).searchParams.get("q") ?? "";
          try {
            const rows = await this.fetchPage(request, "archive", url, archiveResults);
            hits.push(...rows);
            record("archive", q, String(rows.length));
          } catch (e) {
            record("archive", q, failure(e));
            break;
          }
        }
      }
      if (process.env.BRAVE_SEARCH_KEY) {
        for (const q of [
          ...new Set([
            site ? "site:" + (site === "nyaa" ? "nyaa.si" : "getcomics.org") + " " + names[0] : names[0],
            target.data.name + " " + target.data.year + " " + kind,
          ]),
        ]) {
          await check();
          try {
            const rows = await this.fetchPage(
              request,
              "web",
              "https://api.search.brave.com/res/v1/web/search?" +
                new URLSearchParams({ q, count: "10", safesearch: "strict" }),
              web,
              { "X-Subscription-Token": process.env.BRAVE_SEARCH_KEY },
            );
            hits.push(...rows);
            record("web", q, String(rows.length));
          } catch (e) {
            record("web", q, failure(e));
            break;
          }
        }
      } else record("web", "setup", "WEB_CONFIG");

    }
    if (kind === "manga" && isOpmWebcomicTitle(target.data)) {
      const requested = new Set(
        target.units.filter(
          (unit) =>
            Number.isSafeInteger(unit) &&
            unit >= OPM_WEBCOMIC_CHAPTER_MIN &&
            unit <= OPM_WEBCOMIC_CHAPTER_MAX,
        ),
      );
      if (requested.size) {
        try {
          await this.reserve(request, OPM_WEBCOMIC_SOURCE);
          const chapters = await fetchOpmAvailableChapters({ http: this.http });
          for (const chapter of chapters) {
            if (!requested.has(chapter)) continue;
            if (
              hits.some((hit) => opmNyaaPackDeliversUnit(hit, target.data, chapter))
            )
              continue;
            const ref = opmChapterRef(chapter);
            if (hits.some((hit) => hit.provider === OPM_WEBCOMIC_SOURCE && hit.ref === ref))
              continue;
            hits.push({
              provider: OPM_WEBCOMIC_SOURCE,
              ref,
              name: opmChapterReleaseName(chapter),
              language: "en",
              issuer: OPM_WEBCOMIC_ISSUER,
            });
          }
        } catch (error) {
          const code = error instanceof Error ? error.message : "OPM_WEBCOMIC_UNAVAILABLE";
          if (code === "RATE_LIMIT") {
            const retryAfter = Number(
              (error as Error & { retryAfterSeconds?: unknown }).retryAfterSeconds,
            );
            await this.recordFailure(
              OPM_WEBCOMIC_SOURCE,
              request,
              "RATE_LIMIT",
              Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 3600,
            ).catch(() => undefined);
          }
          notes.push(code === "COOLDOWN" ? "OPM_WEBCOMIC_PAUSED" : code);
        }
      }
    }
    return { hits, notes };
  }
}
