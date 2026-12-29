import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { legacyNormalize, normalize, parse, type Title } from "./catalog";
import { cleanComicTitle, extractCreator } from "./comic-requests";
import { Discovery, getcomicsQueries, searchUrl } from "./discovery";
import { rss } from "./listings";
import { assetSummary, nextStep, scheduleUnits } from "./releases";
import type { Hit } from "./selection";
import type { State } from "./state";
import { digest } from "./state";

export type IntakeHit = Hit & { year?: number };
export type IntakeSearch = (intakeId: number, query: string) => Promise<IntakeHit[]>;

const cleanText = (v: unknown, max = 120) =>
  typeof v === "string"
    ? v
        .normalize("NFKC")
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max)
    : "";

export type IntakeKey = { comicIntake: number };
export function intakeKeyObject(id: number): IntakeKey {
  return { comicIntake: id };
}
export function parseComicRequest(text: string): { title: string; scope: Record<string, unknown> } {
  const p = parse(text);
  // A range token whose endpoint is fractional (#2-4.5) or suffixed (#2-4A,
  // ISSUE 2-4.5) is malformed: never degrade it to a single issue (#2) or a
  // valid range. Separators are dashes or the word "to", never single t/o.
  // A suffixed single (#2A) is likewise malformed.
  const malformedRange =
    /(?:\b(?:issues?|no\.?)\s*#?\s*\d+|#\s*\d+)\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+|[A-Za-z])/i.test(text);
  const malformedSingle =
    /(?:\b(?:issues?|no\.?)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]|#\s*\d+(?:\.\d+)?[A-Za-z])/.test(text) &&
    !/(?:[-–—]|\bto\b)\s*#?\s*\d+/.test(text);
  const range = malformedRange
    ? undefined
    : (text.match(
        /\b(?:issues?|#|no\.?)\s*#?\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i,
      ) ?? text.match(/#\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i));
  const singleToken =
    range || malformedRange || malformedSingle
      ? undefined
      : (text.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+(?:\.\d+)?)(?!\d|\.\d|[A-Za-z])/i) ??
        text.match(/#\s*(\d+(?:\.\d+)?)(?!\d|\.\d|[A-Za-z])/));
  const single = singleToken?.[1];
  const season = text.match(/\bseason\s+(\d+)\b/i)?.[1];
  const title = cleanComicTitle(
    (p.query || "")
      .replace(/#\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]*)?/gi, "")
      .replace(/\b(?:issues?|season)\s*#?\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+)?/gi, "")
      .replace(/\s+((?:18|19|20)\d{2})\s*$/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  // One title with one issue or range. Anything left after that token (#2, #3,
  // #2-4 and #7, #1-5 plus Annual 2001) would be dropped silently, so ask instead.
  const token = range ?? singleToken;
  const rest = token
    ? text
        .slice((token.index ?? 0) + token[0].length)
        .replace(/\b(?:comic(?: ?book)?s?|please|season\s+\d+)\b/gi, " ")
        .replace(/[([]?\b(?:18|19|20)\d{2}\b[)\]]?/, " ")
    : "";
  const reversed = !!range && Number(range[1]) > Number(range[2]);
  const bareRange = !token && /\s\d+\s*(?:[-–—]|to)\s*\d+$/i.test(title);
  const invalid =
    malformedRange || reversed || bareRange
      ? "range"
      : malformedSingle
        ? "issue"
        : /[\p{L}\p{N}#]/u.test(rest)
          ? "extra"
          : undefined;
  const creator = extractCreator(text);
  return {
    title,
    scope: {
      kind: "comic",
      ...(p.year !== undefined ? { year: p.year } : {}),
      ...(creator ? { creator } : {}),
      ...(invalid ? { invalid } : {}),
      ...(range && !invalid ? { issueFrom: Number(range[1]), issueTo: Number(range[2]) } : {}),
      ...(single && !invalid ? { issue: Number(single) } : {}),
      ...(season ? { season: Number(season) } : {}),
    },
  };
}
export function intakeScope(text: string): Record<string, unknown> {
  return parseComicRequest(text).scope;
}

export function intakeKey(titleText: string, scope: Record<string, unknown>): string {
  const keys = Object.keys(scope).sort();
  return digest(
    normalize(titleText) + "|" + keys.map((k) => k + "=" + JSON.stringify(scope[k])).join("|"),
  ).slice(0, 32);
}
function legacyIntakeKey(titleText: string, scope: Record<string, unknown>): string {
  const keys = Object.keys(scope).sort();
  return digest(
    legacyNormalize(titleText) + "|" + keys.map((k) => k + "=" + JSON.stringify(scope[k])).join("|"),
  ).slice(0, 32);
}

export async function recordComicIntake(
  db: PoolClient,
  actor: string,
  titleText: string,
  scope: Record<string, unknown>,
): Promise<boolean> {
  const title = cleanText(titleText);
  if (!title || !normalize(title)) return false;
  const normalized = normalize(title);
  const scopeHash = intakeKey(title, scope);
  const scopeJson = JSON.stringify(scope);
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,58))", [
    `comic-intake:${actor}:${normalized}:${scopeHash}`,
  ]);
  const current = await db.query(
    "select id,state,expires<=now() expired from comic_intakes where actor=$1 and normalized=$2 and scope_hash=$3 for update",
    [actor, normalized, scopeHash],
  );
  if (current.rowCount) {
    const row = current.rows[0] as { id: number | string; state?: string; expired?: boolean };
    if (row.state === "failed" || row.expired === true) {
      await db.query(
        "update comic_intakes set title_text=$2,scope=$3::jsonb,state='pending',classification=null,request=null,attempts=0,next_attempt=now(),last_error=null,lease_token=null,lease_until=null,expires=now()+interval '30 days',created=now(),updated=now() where id=$1",
        [row.id, title, scopeJson],
      );
      await db.query("delete from comic_intake_questions where intake_id=$1", [row.id]);
      return true;
    }
    return false;
  }
  const legacy = await db.query(
    "select id from comic_intakes where actor=$1 and normalized=$2 and scope_hash=$3 and scope=$4::jsonb for update",
    [actor, legacyNormalize(title), legacyIntakeKey(title, scope), scopeJson],
  );
  if (legacy.rowCount) {
    await db.query(
      "update comic_intakes set normalized=$2,scope_hash=$3,updated=now() where id=$1",
      [legacy.rows[0].id, normalized, scopeHash],
    );
    return false;
  }
  const r = await db.query(
    `insert into comic_intakes(actor,title_text,normalized,scope,scope_hash) values($1,$2,$3,$4::jsonb,$5)
     on conflict(actor,normalized,scope_hash) do nothing returning id`,
    [actor, title, normalized, scopeJson, scopeHash],
  );
  return r.rowCount === 1;
}

function hitYear(name: string): number | undefined {
  const m =
    name.match(/\(\s*((?:18|19|20)\d{2})\s*(?:[-–—]|to)\s*(?:18|19|20)\d{2}\s*\)\s*$/i) ??
    name.match(/\[\s*((?:18|19|20)\d{2})\s*(?:[-–—]|to)\s*(?:18|19|20)\d{2}\s*\]\s*$/i) ??
    name.match(/\(\s*((?:19|20)\d{2})\s*\)\s*$/) ??
    name.match(/\b((?:18|19|20)\d{2})\s*(?:[-–—]|to)\s*(?:18|19|20)\d{2}\s*$/) ??
    name.match(/\b((?:19|20)\d{2})\s*$/) ??
    name.match(/,\s*((?:19|20)\d{2})\s*$/);
  return m ? Number(m[1]) : undefined;
}
function sanitizeRef(ref: string): string {
  const ok = (p: string) => /^\/[^\s?#\\]{1,200}$/.test(p) && !p.split("/").includes("..");
  try {
    const u = new URL(ref, "https://getcomics.org");
    return ok(u.pathname) ? u.pathname : "";
  } catch {
    return ok(ref) ? ref : "";
  }
}
export type ParsedListing = {
  provider: string;
  name: string;
  ref: string;
  series: string;
  year?: number;
  yearStated: boolean;
  kind: "range" | "single" | "edition" | "invalid";
  issue?: number;
  issueFrom?: number;
  issueTo?: number;
  publisherStripped: boolean;
};
function stripTrailingYear(name: string) {
  const yearRange = "(?:18|19|20)\\d{2}(?:\\s*[-–—]\\s*(?:18|19|20)\\d{2})?";
  return name
    .replace(new RegExp(`\\s*[([,]\\s*${yearRange}\\s*[)\\]]\\s*$`), "")
    .replace(new RegExp(`\\s+${yearRange}\\s*$`), "")
    .replace(new RegExp(`,\\s*${yearRange}\\s*$`), "")
    .trim();
}
function stripPublisherPossessive(value: string) {
  return value.replace(/^[^'’]{1,40}['’]s\s+/u, "").trim();
}
export function parseListingName(hit: IntakeHit): ParsedListing | undefined {
  const name = cleanText(hit.name);
  if (!name) return;
  const year =
    typeof hit.year === "number" && Number.isSafeInteger(hit.year) && hit.year >= 1800 && hit.year <= 2100
      ? hit.year
      : hitYear(name);
  const stripped = stripTrailingYear(name);
  if (!stripped) return;
  const malformed =
    /#\s*\d+(?:\.\d+)?[A-Za-z]/.test(stripped) ||
    /\b(?:issues?|no\.?)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]/i.test(stripped) ||
    /#\s*\d+\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+|[A-Za-z])/i.test(stripped) ||
    /\b(?:issues?|no\.?)\s*#?\s*\d+\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+|[A-Za-z])/i.test(stripped);
  if (malformed)
    return {
      provider: hit.provider,
      name,
      ref: sanitizeRef(hit.ref),
      series: stripped,
      ...(year !== undefined ? { year } : {}),
      yearStated: year !== undefined,
      kind: "invalid",
      publisherStripped: false,
    };
  const range =
    stripped.match(/#\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i) ??
    stripped.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i);
  const single = range
    ? undefined
    : (stripped.match(/#\s*(\d+)(?!\d|\.\d|[A-Za-z])/i) ??
      stripped.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i));
  const token = range ?? single;
  const series = (token ? stripped.slice(0, token.index) : stripped)
    .replace(/[\s,;:–—-]+$/g, "")
    .trim();
  if (!series) return;
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from)
      return { provider: hit.provider, name, ref: sanitizeRef(hit.ref), series, ...(year !== undefined ? { year } : {}), yearStated: year !== undefined, kind: "invalid", publisherStripped: false };
    return { provider: hit.provider, name, ref: sanitizeRef(hit.ref), series, ...(year !== undefined ? { year } : {}), yearStated: year !== undefined, kind: "range", issueFrom: from, issueTo: to, publisherStripped: false };
  }
  if (single) {
    const issue = Number(single[1]);
    if (!Number.isSafeInteger(issue) || issue < 1)
      return { provider: hit.provider, name, ref: sanitizeRef(hit.ref), series, ...(year !== undefined ? { year } : {}), yearStated: year !== undefined, kind: "invalid", publisherStripped: false };
    return { provider: hit.provider, name, ref: sanitizeRef(hit.ref), series, ...(year !== undefined ? { year } : {}), yearStated: year !== undefined, kind: "single", issue, publisherStripped: false };
  }
  return { provider: hit.provider, name, ref: sanitizeRef(hit.ref), series, ...(year !== undefined ? { year } : {}), yearStated: year !== undefined, kind: "edition", publisherStripped: false };
}
export function listingUnits(p: ParsedListing): number[] {
  if (p.kind === "range" && p.issueFrom !== undefined && p.issueTo !== undefined)
    return Array.from({ length: p.issueTo - p.issueFrom + 1 }, (_, i) => p.issueFrom! + i);
  if (p.kind === "single" && p.issue !== undefined) return [p.issue];
  if (p.kind === "edition") return [1];
  return [];
}
export function formatIssues(units: number[]) {
  if (!units.length) return "";
  if (units.length === 1) return String(units[0]);
  const contiguous = units.every((unit, i) => i === 0 || unit === units[i - 1]! + 1);
  return contiguous ? `${units[0]}–${units[units.length - 1]}` : units.join(", ");
}
export type IntakeClassification =
  | { kind: "exact"; listing: ParsedListing; units: number[] }
  | { kind: "unsure"; choices: ParsedListing[]; reason: string }
  | { kind: "none" };
function issueRelevant(p: ParsedListing, scope: Record<string, unknown>) {
  const hasRange = typeof scope.issueFrom === "number" && typeof scope.issueTo === "number";
  const hasIssue = typeof scope.issue === "number";
  if (hasRange) {
    if (p.kind === "range") return p.issueFrom! <= (scope.issueTo as number) && p.issueTo! >= (scope.issueFrom as number);
    if (p.kind === "single") return p.issue! >= (scope.issueFrom as number) && p.issue! <= (scope.issueTo as number);
    return p.kind === "edition";
  }
  if (hasIssue) {
    if (p.kind === "single") return p.issue === scope.issue;
    if (p.kind === "range") return p.issueFrom! <= (scope.issue as number) && p.issueTo! >= (scope.issue as number);
    return p.kind === "edition";
  }
  return true;
}
function issuesExact(p: ParsedListing, scope: Record<string, unknown>) {
  const hasRange = typeof scope.issueFrom === "number" && typeof scope.issueTo === "number";
  const hasIssue = typeof scope.issue === "number";
  if (hasRange)
    return p.kind === "range" && p.issueFrom === scope.issueFrom && p.issueTo === scope.issueTo;
  if (hasIssue) return p.kind === "single" && p.issue === scope.issue;
  return p.kind === "range" || p.kind === "edition";
}
function coverageKey(p: ParsedListing) {
  if (p.kind === "range") return `${p.issueFrom}-${p.issueTo}`;
  if (p.kind === "single") return `${p.issue}`;
  return "edition";
}
export function classifyIntake(
  hits: IntakeHit[],
  titleText: string,
  scope: Record<string, unknown>,
): IntakeClassification {
  const reqNorm = normalize(titleText);
  if (!reqNorm) return { kind: "none" };
  const parsed = hits
    .map(parseListingName)
    .filter((p): p is ParsedListing => !!p && p.provider === "getcomics" && p.kind !== "invalid");
  const titleMatches = parsed.filter((p) => {
    const seriesNorm = normalize(p.series);
    if (seriesNorm === reqNorm) return true;
    if (normalize(stripPublisherPossessive(p.series)) === reqNorm) {
      p.publisherStripped = true;
      return true;
    }
    if (normalize(stripPublisherPossessive(titleText)) === seriesNorm) {
      p.publisherStripped = true;
      return true;
    }
    return false;
  });
  if (!titleMatches.length) return { kind: "none" };
  const reqYear = typeof scope.year === "number" ? scope.year : undefined;
  const yearFiltered = titleMatches.filter(
    (p) => reqYear === undefined || p.year === undefined || p.year === reqYear,
  );
  if (!yearFiltered.length) return { kind: "none" };
  const relevant = yearFiltered.filter((p) => issueRelevant(p, scope));
  if (!relevant.length) return { kind: "none" };
  const reasons: string[] = [];
  if (relevant.some((p) => p.publisherStripped)) reasons.push("publisher");
  if (relevant.some((p) => p.year === undefined)) reasons.push("year-missing");
  if (reqYear === undefined) {
    const years = new Set(relevant.map((p) => p.year).filter((y): y is number => y !== undefined));
    if (years.size > 1) reasons.push("years");
  }
  if (relevant.some((p) => !issuesExact(p, scope))) reasons.push("coverage");
  const seriesKeys = new Set(relevant.map((p) => normalize(p.series) + "|" + (p.year ?? "")));
  if (seriesKeys.size > 1) reasons.push("series");
  if (new Set(relevant.map(coverageKey)).size > 1) reasons.push("ranges");
  if (reasons.length) {
    const seen = new Set<string>();
    const choices: ParsedListing[] = [];
    for (const p of relevant) {
      const key = p.ref + "|" + normalize(p.name) + "|" + (p.year ?? "") + "|" + coverageKey(p);
      if (seen.has(key)) continue;
      seen.add(key);
      choices.push(p);
      if (choices.length >= 5) break;
    }
    return { kind: "unsure", choices, reason: reasons.join(",") };
  }
  return { kind: "exact", listing: relevant[0]!, units: listingUnits(relevant[0]!) };
}
export type IntakeListing = {
  provider: string;
  name: string;
  series: string;
  year: number;
  ref: string;
  kind: "range" | "single" | "edition";
  issue?: number;
  issueFrom?: number;
  issueTo?: number;
};
export async function queueIntakeMessage(db: PoolClient, actor: string, mid: string, body: string) {
  if (/^telegram:\d+$/.test(actor)) {
    await db.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values($1,$2,0,$3,date_trunc('milliseconds',now())) on conflict(actor,mid) do nothing",
      [actor, mid, body],
    );
    return;
  }
  if (actor === "local") {
    await db.query(
      "insert into actor_notices(actor,mid,body) values($1,$2,$3) on conflict(actor,mid) do nothing",
      [actor, mid, body],
    );
    return;
  }
  if (actor.startsWith("web:")) {
    await db.query(
      "insert into web_outbox(actor,mid,direction,body,state,next_attempt) values($1,$2,'out',$3,'pending',date_trunc('milliseconds',now())) on conflict(actor,mid,direction) do nothing",
      [actor, mid, body],
    );
  }
}
type IntakeChoiceRow = {
  idx: number;
  provider: string;
  name: string;
  series: string;
  year: number | null;
  ref: string;
  kind: string;
  issue: number | null;
  issue_from: number | null;
  issue_to: number | null;
};
function choiceIssues(row: IntakeChoiceRow) {
  if (row.kind === "range") return `#${row.issue_from}–${row.issue_to}`;
  if (row.kind === "single") return `#${row.issue}`;
  return "single book";
}
export async function promoteIntakeQuestion(
  db: PoolClient,
  actor: string,
  catalogOpen?: boolean,
): Promise<boolean> {
  const any = await db.query(
    "select intake_id from comic_intake_questions where actor=$1 limit 1",
    [actor],
  );
  if (!any.rowCount) return false;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  if (catalogOpen === undefined) {
    const conv = (await db.query("select context from conversations where actor=$1", [actor]))
      .rows[0] as { context?: { choices?: unknown[] } } | undefined;
    catalogOpen = Array.isArray(conv?.context?.choices) && conv.context.choices.length > 0;
  }
  if (catalogOpen) return false;
  const active = await db.query(
    "select 1 from comic_intake_questions where actor=$1 and asked_at is not null limit 1",
    [actor],
  );
  if (active.rowCount) return false;
  const next = (
    await db.query(
      `select q.intake_id,q.ask_count,i.title_text from comic_intake_questions q
       join comic_intakes i on i.id=q.intake_id
       where q.actor=$1 and q.asked_at is null and i.state='ambiguous' and i.expires>now()
       order by q.created,q.intake_id limit 1 for update of q`,
      [actor],
    )
  ).rows[0] as { intake_id: number | string; ask_count: number; title_text: string } | undefined;
  if (!next) return false;
  const intakeId = Number(next.intake_id);
  const choices = (
    await db.query("select * from comic_intake_choices where intake_id=$1 order by idx", [intakeId])
  ).rows as IntakeChoiceRow[];
  if (!choices.length) return false;
  const askCount = Number(next.ask_count) + 1;
  const mid = askCount === 1 ? `intake:${intakeId}:choices` : `intake:${intakeId}:choices:${askCount}`;
  const lines = choices.map(
    (p, i) => `${i + 1}. ${p.series} (${p.year ?? "year unknown"}) ${choiceIssues(p)}`,
  );
  const body = `I found more than one possible match for "${next.title_text}". Reply with a number${choices.length === 1 ? " or yes" : ""}:\n${lines.join("\n")}`;
  await db.query(
    "update comic_intake_questions set asked_at=now(),ask_count=$2,mid=$3 where intake_id=$1",
    [intakeId, askCount, mid],
  );
  await queueIntakeMessage(db, actor, mid, body);
  return true;
}
export async function holdIntakeQuestions(db: PoolClient, actor: string): Promise<void> {
  const active = await db.query(
    "select intake_id from comic_intake_questions where actor=$1 and asked_at is not null limit 1",
    [actor],
  );
  if (!active.rowCount) return;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  const rows = (
    await db.query(
      "select intake_id,mid from comic_intake_questions where actor=$1 and asked_at is not null for update",
      [actor],
    )
  ).rows as Array<{ intake_id: number | string; mid: string | null }>;
  for (const row of rows) {
    if (row.mid) {
      await db.query(
        "delete from telegram_outbox where actor=$1 and mid=$2 and state='pending'",
        [actor, row.mid],
      );
      await db.query(
        "delete from actor_notices where actor=$1 and mid=$2 and delivered is null",
        [actor, row.mid],
      );
      await db.query(
        "delete from web_outbox where actor=$1 and mid=$2 and direction='out' and state='pending'",
        [actor, row.mid],
      );
    }
    await db.query("update comic_intake_questions set asked_at=null where intake_id=$1", [
      row.intake_id,
    ]);
  }
}
export type DeliveredIntakeQuestion = {
  intakeId: number;
  actor: string;
  titleText: string;
  mid: string;
  deliveredAt: Date;
};
export async function lastDeliveredIntakeQuestion(
  db: PoolClient,
  actor: string,
): Promise<DeliveredIntakeQuestion | undefined> {
  const any = await db.query(
    "select intake_id from comic_intake_questions where actor=$1 limit 1",
    [actor],
  );
  if (!any.rowCount) return;
  const local = actor === "local";
  const web = actor.startsWith("web:");
  const delivery = local
    ? "(select n.delivered from actor_notices n where n.actor=q.actor and n.mid=q.mid and n.delivered is not null)"
    : web
      ? "(select o.sent_at from web_outbox o where o.actor=q.actor and o.mid=q.mid and o.direction='out' and o.state='sent')"
      : "(select o.sent_at from telegram_outbox o where o.actor=q.actor and o.mid=q.mid and o.state='sent')";
  const rows = (
    await db.query(
      `select q.intake_id,q.actor,q.mid,i.title_text,${delivery} as delivered_at
       from comic_intake_questions q join comic_intakes i on i.id=q.intake_id
       where q.actor=$1 and q.mid is not null`,
      [actor],
    )
  ).rows as Array<{
    intake_id: number | string;
    actor: string;
    mid: string;
    title_text: string;
    delivered_at: Date | string | null;
  }>;
  const delivered = rows
    .filter((row) => row.delivered_at !== null && row.delivered_at !== undefined)
    .sort(
      (a, b) =>
        new Date(b.delivered_at as Date | string).getTime() -
          new Date(a.delivered_at as Date | string).getTime() ||
        Number(b.intake_id) - Number(a.intake_id),
    );
  const top = delivered[0];
  if (!top) return;
  return {
    intakeId: Number(top.intake_id),
    actor: top.actor,
    titleText: top.title_text,
    mid: top.mid,
    deliveredAt: new Date(top.delivered_at as Date | string),
  };
}
export async function cancelIntakeQuestion(
  db: PoolClient,
  actor: string,
  intakeId: number,
): Promise<string> {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  const row = (
    await db.query("select title_text from comic_intakes where id=$1 and actor=$2 for update", [
      intakeId,
      actor,
    ])
  ).rows[0] as { title_text: string } | undefined;
  if (!row) return "Nothing to cancel.";
  await db.query(
    "update comic_intakes set state='failed',classification='cancelled',last_error='CANCELLED',lease_token=null,lease_until=null,updated=now() where id=$1",
    [intakeId],
  );
  await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
  await promoteIntakeQuestion(db, actor);
  return `Cancelled the comic request for "${row.title_text}". Nothing was downloaded.`;
}
async function activeSearchRequest(
  db: PoolClient,
  actor: string,
  titleId: string,
  season: number,
  units: number[],
): Promise<string | undefined> {
  const row = (
    await db.query(
      `select r.id from requests r join searches s on s.request=r.id
       where r.actor=$1 and r.title=$2 and r.season=$3
         and array(select distinct unnest(r.units) order by 1)
           = array(select distinct unnest($4::int[]) order by 1)
         and s.enabled and s.phase='searching' and s.expires>now()
       order by r.created desc,r.id desc limit 1`,
      [actor, titleId, season, units],
    )
  ).rows[0] as { id: string } | undefined;
  return row?.id;
}
export async function completeExactIntake(
  db: PoolClient,
  intake: { id: number; actor: string; title_text: string },
  listing: IntakeListing,
  units: number[],
  options: { queueMessage: boolean; leaseToken?: string },
): Promise<{ message: string; request?: string; title: Title; installed: boolean }> {
  const existing = (
    await db.query(
      "select id,data from titles where data->>'kind'='comic' and data->>'retired' is null and data->>'year'=$1::text",
      [String(listing.year)],
    )
  ).rows.find((row: { data: Title }) => normalize(row.data.name) === normalize(listing.series));
  let title: Title;
  if (existing) {
    title = existing.data as Title;
  } else {
    const id = `getcomics:${normalize(listing.series)}:${listing.year}`;
    const data: Title = {
      id,
      name: listing.series,
      year: listing.year,
      kind: "comic",
      aliases: [],
    };
    const inserted = await db.query(
      "insert into titles(id,data) values($1,$2) on conflict(id) do nothing",
      [id, data],
    );
    if (inserted.rowCount === 1)
      await db.query("insert into aliases(title,name) values($1,$2) on conflict do nothing", [
        id,
        normalize(listing.series),
      ]);
    title = (await db.query("select data from titles where id=$1", [id])).rows[0].data as Title;
  }
  const available = (
    await db.query(
      "select unit from assets where title=$1 and season=1 and unit=any($2::int[]) and state='available'",
      [title.id, units],
    )
  ).rows.map((row: { unit: number }) => Number(row.unit));
  const allAvailable = units.length > 0 && units.every((unit) => available.includes(unit));
  let request: string | undefined;
  let message: string;
  if (allAvailable) {
    message = `${title.name} (${title.year}) #${formatIssues(units)} is already in your library. Nothing to download.`;
  } else {
    const scheduled = await scheduleUnits(db, title, intake.actor, 1, units, false, true);
    request = scheduled.request;
    const summary = assetSummary(scheduled.assets);
    const allSearching =
      units.length > 0 &&
      scheduled.assets?.length === units.length &&
      scheduled.assets.every((asset) => asset.state === "needs_source");
    let searchActive = scheduled.discover;
    if (!searchActive && request)
      searchActive =
        (
          await db.query(
            "select 1 from searches where request=$1 and phase in ('searching','transferring','review','waiting') and expires>now()",
            [request],
          )
        ).rowCount === 1;
    if (!searchActive && !scheduled.units.length) {
      const existing = await activeSearchRequest(db, intake.actor, title.id, 1, units);
      if (existing) {
        request = existing;
        searchActive = true;
      }
    }
    if (searchActive) {
      if (request)
        await db.query(
          "update requests set auto_approve=true,auto_approve_basis='comic_exact',comic_intake=coalesce(comic_intake,$2) where id=$1",
          [request, intake.id],
        );
      message =
        allSearching || !summary
          ? `Starting download: ${title.name} (${title.year}) #${formatIssues(units)}. Searching for sources now.`
          : `${title.name} (${title.year}) #${formatIssues(units)} · ${summary}. ${nextStep(summary)}`;
    } else if (summary) {
      message = `${title.name} (${title.year}) #${formatIssues(units)} · ${summary}. ${nextStep(summary)}`;
    } else {
      message = scheduled.installed
        ? `${title.name} (${title.year}) #${formatIssues(units)} is already in your library. Nothing to download.`
        : `${title.name} (${title.year}) #${formatIssues(units)} is already requested.`;
    }
  }
  const updated = options.leaseToken
    ? await db.query(
        "update comic_intakes set state='ready',classification='exact',request=$2,lease_token=null,lease_until=null,last_error=null,updated=now() where id=$1 and state='running' and lease_token=$3",
        [intake.id, request ?? null, options.leaseToken],
      )
    : await db.query(
        "update comic_intakes set state='ready',classification='exact',request=$2,lease_token=null,lease_until=null,last_error=null,updated=now() where id=$1",
        [intake.id, request ?? null],
      );
  if (!updated.rowCount) throw Error("INTAKE_LEASE_LOST");
  await db.query(
    "insert into comic_intake_discoveries(intake_id,provider,name,year,ref,query) values($1,$2,$3,$4,$5,$6) on conflict(intake_id) do nothing",
    [intake.id, listing.provider, listing.name, listing.year, listing.ref, intake.title_text],
  );
  if (options.queueMessage) await queueIntakeMessage(db, intake.actor, `intake:${intake.id}:exact`, message);
  return { message, ...(request ? { request } : {}), title, installed: allAvailable };
}
export async function answerIntakeQuestion(
  db: PoolClient,
  actor: string,
  pick: string | undefined,
  yearReply?: number,
): Promise<{ text: string; request?: string } | undefined> {
  const delivered = await lastDeliveredIntakeQuestion(db, actor);
  if (!delivered) return;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  const question = (
    await db.query(
      "select intake_id from comic_intake_questions where intake_id=$1 and actor=$2 for update",
      [delivered.intakeId, actor],
    )
  ).rows[0] as { intake_id: number | string } | undefined;
  if (!question) return;
  const intakeId = Number(question.intake_id);
  const choices = (
    await db.query("select * from comic_intake_choices where intake_id=$1 order by idx", [intakeId])
  ).rows as IntakeChoiceRow[];
  const index = pick === undefined ? (choices.length === 1 ? 1 : 0) : Number(pick);
  if (!Number.isInteger(index) || index < 1 || index > choices.length)
    return { text: "Choose a listed number or start a new search." };
  const choice = choices[index - 1]!;
  const intake = (
    await db.query(
      "select id,actor,title_text,scope,state,expires<=now() expired from comic_intakes where id=$1 for update",
      [intakeId],
    )
  ).rows[0] as
    | { id: number | string; actor: string; title_text: string; scope: Record<string, unknown>; state: string; expired: boolean }
    | undefined;
  if (!intake || intake.actor !== actor) return;
  if (intake.expired) {
    await db.query(
      "update comic_intakes set state='failed',classification='none',last_error='EXPIRED',lease_token=null,lease_until=null,updated=now() where id=$1",
      [intakeId],
    );
    await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
    await promoteIntakeQuestion(db, actor);
    return { text: "That comic request expired. Start a new search." };
  }
  if (intake.state !== "ambiguous") {
    await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
    await promoteIntakeQuestion(db, actor);
    return { text: "That choice is no longer available." };
  }
  const year =
    choice.year ??
    (typeof intake.scope.year === "number" ? intake.scope.year : yearReply);
  if (year === undefined)
    return {
      text: `That listing for "${intake.title_text}" does not state a year, so I won't guess one. ${
        choices.length > 1
          ? "Reply with the number and year (for example 1 2026)"
          : "Reply with the year (for example 2026)"
      } or start a new search with the year.`,
    };
  const listing: IntakeListing = {
    provider: choice.provider,
    name: choice.name,
    series: choice.series,
    year,
    ref: choice.ref,
    kind: choice.kind === "range" || choice.kind === "single" ? choice.kind : "edition",
    ...(choice.issue !== null ? { issue: Number(choice.issue) } : {}),
    ...(choice.issue_from !== null ? { issueFrom: Number(choice.issue_from) } : {}),
    ...(choice.issue_to !== null ? { issueTo: Number(choice.issue_to) } : {}),
  };
  const units = listingUnits({ ...listing, yearStated: choice.year !== null, publisherStripped: false });
  await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
  const done = await completeExactIntake(
    db,
    { id: intakeId, actor: intake.actor, title_text: intake.title_text },
    listing,
    units,
    { queueMessage: false },
  );
  await promoteIntakeQuestion(db, actor);
  return { text: done.message, ...(done.request ? { request: done.request } : {}) };
}
export class ComicIntakeWorker {
  constructor(private state: State) {}
  async runDue(search?: IntakeSearch): Promise<number> {
    const provider: IntakeSearch =
      search ??
      (async (intakeId, q) => {
        const disc = new Discovery(this.state);
        const queries = getcomicsQueries({ name: q, year: 0, aliases: [] });
        const first = queries[0] ?? q;
        return disc.fetchPage(
          intakeKeyObject(intakeId),
          "getcomics-rss",
          searchUrl("getcomics", first, "1_2"),
          (s) => rss("getcomics", s, "1_2"),
        );
      });
    const due = await this.state.pool.query(
      "select id from comic_intakes where (next_attempt<=now() or expires<=now()) and (state='pending' or (state='running' and lease_until<now()) or (state='ambiguous' and expires<=now())) order by id limit 5",
    );
    // Sequential claims: leases begin only when ready and a rejected claim
    // propagates before the next row starts, holding no detached promises.
    const process = async ({ id }: { id: number }): Promise<number> => {
      const token = randomUUID();
      const claimed = (
        await this.state.pool.query(
          `update comic_intakes set state='running',lease_token=$2,lease_until=now()+interval '30 seconds',attempts=attempts+1,updated=now()
         where id=$1 and (next_attempt<=now() or expires<=now()) and (state='pending' or (state='running' and lease_until<now()) or (state='ambiguous' and expires<=now()))
         returning id,actor,title_text,scope,attempts,classification,expires<=now() expired`,
          [id, token],
        )
      ).rows[0] as
        | { id: number; actor: string; title_text: string; scope: Record<string, unknown>; attempts: number; classification: string | null; expired: boolean }
        | undefined;
      if (!claimed) return 0;
      // All writes fenced by token + unexpired lease; ready writes evidence and
      // terminal state in one transaction under a row lock.
      const fenced = async (db: PoolClient) => {
        const row = (
          await db.query(
            "select id from comic_intakes where id=$1 and state='running' and lease_token=$2 and lease_until>now() for update",
            [id, token],
          )
        ).rows[0];
        return Boolean(row);
      };
      const finish = async (state: string, extra: { last_error?: string | null; next?: string } = {}) =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return;
          await db.query(
            `update comic_intakes set state=$2,lease_token=null,lease_until=null,last_error=$3,
             ${extra.next ? `next_attempt=${extra.next},` : ""} updated=now()
             where id=$1 and state='running' and lease_token=$4`,
            [id, state, extra.last_error ?? null, token],
          );
        });
      const expiredBody =
        claimed.classification === "unsure"
          ? `The comic request for "${claimed.title_text}" expired after 30 days without a choice. Nothing was downloaded.`
          : `No exact match for "${claimed.title_text}" was found after 30 days. Discovery stopped.`;
      const finishExpired = async () =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          await db.query(
            "update comic_intakes set state='failed',classification='none',lease_token=null,lease_until=null,last_error='EXPIRED',updated=now() where id=$1 and state='running' and lease_token=$2",
            [id, token],
          );
          await queueIntakeMessage(db, claimed.actor, `intake:${id}:expired`, expiredBody);
          await db.query("delete from comic_intake_questions where intake_id=$1", [id]);
          await promoteIntakeQuestion(db, claimed.actor);
          return true;
        });
      const finishNone = async () =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          const expired = (
            await db.query("select expires<=now() expired from comic_intakes where id=$1", [id])
          ).rows[0]?.expired;
          if (expired) {
            await db.query(
              "update comic_intakes set state='failed',classification='none',lease_token=null,lease_until=null,last_error='EXPIRED',updated=now() where id=$1 and state='running' and lease_token=$2",
              [id, token],
            );
            await queueIntakeMessage(db, claimed.actor, `intake:${id}:expired`, expiredBody);
            await db.query("delete from comic_intake_questions where intake_id=$1", [id]);
            await promoteIntakeQuestion(db, claimed.actor);
            return true;
          }
          const backoff = Math.min(3600, 60 * 2 ** Math.max(0, claimed.attempts - 1));
          await db.query(
            `update comic_intakes set state='pending',classification='none',lease_token=null,lease_until=null,last_error='NO_MATCH',next_attempt=now()+interval '${backoff} seconds',updated=now() where id=$1 and state='running' and lease_token=$2`,
            [id, token],
          );
          await queueIntakeMessage(
            db,
            claimed.actor,
            `intake:${id}:searching`,
            `Still looking for "${claimed.title_text}" on GetComics. I'll tell you when an exact match is found.`,
          );
          return true;
        });
      const finishUnsure = async (choices: ParsedListing[], reason: string) =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          await db.query("delete from comic_intake_choices where intake_id=$1", [id]);
          for (let i = 0; i < choices.length; i++) {
            const p = choices[i]!;
            await db.query(
              "insert into comic_intake_choices(intake_id,idx,provider,name,series,year,ref,kind,issue,issue_from,issue_to) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
              [id, i + 1, p.provider, p.name, p.series, p.year ?? null, p.ref, p.kind, p.issue ?? null, p.issueFrom ?? null, p.issueTo ?? null],
            );
          }
          await db.query(
            "insert into comic_intake_questions(intake_id,actor,created,asked_at,ask_count,mid) values($1,$2,now(),null,0,null) on conflict(intake_id) do update set actor=excluded.actor,created=now(),asked_at=null,ask_count=0,mid=null",
            [id, claimed.actor],
          );
          await db.query(
            "update comic_intakes set state='ambiguous',classification='unsure',lease_token=null,lease_until=null,last_error=$3,updated=now() where id=$1 and state='running' and lease_token=$2",
            [id, token, reason.slice(0, 120)],
          );
          await promoteIntakeQuestion(db, claimed.actor);
          return true;
        });
      const finishExact = async (listing: ParsedListing, units: number[]) =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          await completeExactIntake(
            db,
            { id, actor: claimed.actor, title_text: claimed.title_text },
            {
              provider: listing.provider,
              name: listing.name,
              series: listing.series,
              year: listing.year!,
              ref: listing.ref,
              kind: listing.kind as "range" | "single" | "edition",
              ...(listing.issue !== undefined ? { issue: listing.issue } : {}),
              ...(listing.issueFrom !== undefined ? { issueFrom: listing.issueFrom } : {}),
              ...(listing.issueTo !== undefined ? { issueTo: listing.issueTo } : {}),
            },
            units,
            { queueMessage: true, leaseToken: token },
          );
          return true;
        });
      try {
        if (claimed.expired) {
          await finishExpired();
          return 1;
        }
        const hits = await provider(claimed.id, claimed.title_text);
        const result = classifyIntake(hits, claimed.title_text, claimed.scope);
        if (result.kind === "exact") {
          await finishExact(result.listing, result.units);
          return 1;
        }
        if (result.kind === "unsure") {
          await finishUnsure(result.choices, result.reason);
          return 1;
        }
        await finishNone();
        return 1;
      } catch (e) {
        if (claimed.expired) {
          await finishExpired();
          return 1;
        }
        const code =
          e instanceof Error && /^[A-Z_]{3,40}$/.test(e.message) ? e.message : "PROVIDER_HTTP";
        const backoff = Math.min(3600, 60 * 2 ** Math.max(0, claimed.attempts - 1));
        await finish("pending", { last_error: code, next: `now() + interval '${backoff} seconds'` });
        return 1;
      }
    };
    let n = 0;
    for (const row of due.rows.slice(0, 5)) {
      if (await process(row)) n++;
    }
    return n;
  }
}
