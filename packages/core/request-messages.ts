import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { State } from "./state";
import type { Title } from "./catalog";
import { queueWebOutbound } from "./web-outbox";

type Queryable = Pick<PoolClient, "query">;
export type SetbackCause =
  | "damaged"
  | "incomplete"
  | "wrong book"
  | "wrong issue"
  | "wrong edition"
  | "wrong series"
  | "unsupported pages"
  | "source gone"
  | "didn't work";

const FAILURE_CODES = [
  "BAD_METADATA",
  "CHECKSUM",
  "BAD_MAGIC",
  "BAD_MAGIC_WRONG_TYPE",
  "BAD_MAGIC_NO_LENGTH",
  "BAD_MAGIC_HTML",
  "INTERRUPTED",
  "TRANSFER_INTERRUPTED",
  "BAD_MANIFEST",
  "CORRUPT_ARCHIVE",
  "UNSAFE_ARCHIVE",
  "UNSAFE_PATH",
  "SOURCE_GONE",
  "PROVIDER_HTTP_4XX",
  "TORRENT_MISSING",
  "UNMANAGED_TORRENT",
];
const FAILURE_CODES_SQL = FAILURE_CODES.map((c) => `'${c}'`).join(",");
const FAILURE_SQL = `(code like 'CONTENT_%' or code in (${FAILURE_CODES_SQL}))`;
// Errors that are retried or cancelled are not setbacks.
const IGNORED_STEP_ERRORS = [
  "PROVIDER_TEMPORARY",
  "SEARCH_CHANGED",
  "CANCELLED",
  "REVOKED",
  "REJECTED",
  "STOP_REQUIRED",
  "OWNER_PAUSED",
  "APP_STOPPED",
  "STALLED",
  "TRANSFER_INTERRUPTED",
  "INTERRUPTED",
  "BAD_MAGIC_HTML",
  "TIMEOUT",
  "PROVIDER_TIMEOUT",
  "PROVIDER_HTTP",
  "PROVIDER_HTTP_5XX",
  "UNSUPPORTED_IMAGE_PAGE",
];
const IGNORED_SQL = IGNORED_STEP_ERRORS.map((c) => `'${c}'`).join(",");

export function setbackCause(code: string, detail?: string): SetbackCause {
  const refusal = String(detail ?? "");
  if (/rule=unsupported-image-page\b|reason=unsupported image page\b|\(unsupported image page\b/i.test(refusal))
    return "unsupported pages";
  if (
    /reason=(?:wrong issue|collection edition for a single issue|single issue of a series|issue 1 year does not match the run)\b|\((?:wrong issue|single issue of a series|issue 1 year does not match the run)\)/i.test(
      refusal,
    )
  )
    return "wrong issue";
  if (
    /reason=(?:duplicate volume|not one complete book)\b|\(duplicate volume(?:\s+\d+)?\)|\(not one complete book\)/i.test(
      refusal,
    )
  )
    return "wrong edition";
  if (
    /reason=(?:one volume cannot cover a run)\b|\(one volume cannot cover a run\)/i.test(
      refusal,
    )
  )
    return "incomplete";
  if (
    /reason=(?:different work|ambiguous series)\b|\(different work\)|\(ambiguous series(?:\s+for issue\s+\d+)?\)|reason=ambiguous series\b/i.test(
      refusal,
    )
  )
    return "wrong series";
  if (/reason=(?:missing|tiny page count)\b|\(missing [^)]*\)|\(tiny page count\)/i.test(refusal))
    return "incomplete";
  switch (code) {
    case "CHECKSUM":
    case "BAD_MAGIC":
    case "BAD_MAGIC_WRONG_TYPE":
    case "CORRUPT_ARCHIVE":
      return "damaged";
    case "INTERRUPTED":
    case "TRANSFER_INTERRUPTED":
    case "CONTENT_INCOMPLETE":
    case "CONTENT_TINY_PAGES":
    case "BAD_MAGIC_NO_LENGTH":
    case "TRANSFER_TIMEOUT":
    case "CHECKING_TIMEOUT":
      return "incomplete";
    case "CONTENT_WRONG_WORK":
    case "CONTENT_MISMATCH":
    case "BAD_METADATA":
    case "BAD_MANIFEST":
    case "BAD_MAGIC_HTML":
      return "wrong book";
    case "SOURCE_GONE":
    case "PROVIDER_HTTP_4XX":
    case "TORRENT_MISSING":
    case "UNMANAGED_TORRENT":
    case "NOT_FOUND":
    case "GONE":
    case "REMOVED":
      return "source gone";
    default:
      if (/^CONTENT_/.test(code)) return "wrong book";
      if (/^BAD_MAGIC/.test(code)) return "damaged";
      return "didn't work";
  }
}

function stripControlCharacters(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    out += code <= 0x1f || code === 0x7f ? " " : char;
  }
  return out;
}

export function displayTitle(value: string): string {
  const plain = stripControlCharacters(String(value ?? ""))
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "Untitled";
  return plain.length > 200 ? plain.slice(0, 199).trimEnd() + "…" : plain;
}

function plainText(value: string, limit: number): string {
  const plain = stripControlCharacters(String(value ?? ""))
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > limit ? plain.slice(0, limit - 1).trimEnd() + "…" : plain;
}

export function formatIssues(units: number[]): string {
  const sorted = [...new Set(units.filter((n) => Number.isSafeInteger(n) && n > 0))].sort(
    (a, b) => a - b,
  );
  if (!sorted.length) return "";
  const parts: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i <= sorted.length; i++) {
    const current = sorted[i];
    if (current === prev + 1) {
      prev = current;
      continue;
    }
    parts.push(start === prev ? String(start) : `${start}–${prev}`);
    if (current !== undefined) {
      start = current;
      prev = current;
    }
  }
  return parts.join(", ");
}

export function formatIssueRef(units: number[]): string {
  const text = formatIssues(units);
  return text ? `#${text}` : "";
}

export function formatSize(bytes: unknown): string {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(1).replace(/\.0$/, "") + " GB";
  if (value >= 1024 ** 2) return Math.max(1, Math.round(value / 1024 ** 2)) + " MB";
  return "";
}

export function setbackBody(input: {
  title: string;
  cause: SetbackCause;
  replacement?: { units?: number[]; kind?: string; label?: string };
  nextSearch?: string;
}): string {
  const name = `*${displayTitle(input.title)}*`;
  const prefix =
    input.cause === "wrong book"
      ? `The copy of ${name} was the wrong book.`
      : input.cause === "wrong issue"
        ? `The copy of ${name} was the wrong issue.`
        : input.cause === "wrong edition"
          ? `The first copy of ${name} was the wrong edition.`
          : input.cause === "wrong series"
          ? `The first copy of ${name} was the wrong series.`
          : input.cause === "unsupported pages"
            ? `The first copy of ${name} had unsupported pages.`
            : input.cause === "source gone"
              ? `The first copy of ${name} came from a source that is gone.`
              : input.cause === "didn't work"
                ? `The first copy of ${name} didn't work.`
                : `The first copy of ${name} was ${input.cause}.`;
  if (input.replacement) {
    const units = input.replacement.units ?? [];
    const kind = input.replacement.kind ?? "";
    const video = ["movie", "tv", "anime"].includes(kind);
    const label =
      input.replacement.label ??
      (video
        ? units.length > 1
          ? "the full set"
          : "it"
        : units.length > 1
          ? `the ${formatIssueRef(units)} set`
          : units.length === 1
            ? `the ${formatIssueRef(units)} issue`
            : "it");
    return `${prefix} I'm downloading ${label} instead. You don't need to do anything.`;
  }
  const next = input.nextSearch ? ` I'll search again ${input.nextSearch}.` : "";
  return `${prefix} No other copy is available.${next} You don't need to do anything.`;
}

export function startedBody(input: {
  title: string;
  kind?: string;
  complete?: boolean;
  bytes?: unknown;
  units?: number[];
}): string {
  const video = ["movie", "tv", "anime"].includes(input.kind ?? "");
  const size = formatSize(input.bytes);
  const detail = input.complete
    ? "complete"
    : input.units && input.units.length > 1
      ? formatIssueRef(input.units)
      : "";
  const extras = [detail, size].filter(Boolean);
  const name = `*${displayTitle(input.title)}*`;
  const verb = video ? "watch" : "read";
  return `Getting ${name}${extras.length ? ": " + extras.join(", ") : ""}. I'll tell you when it's ready to ${verb}. Reply "cancel" to stop.`;
}

export function readyBody(input: {
  title: string;
  kind?: string;
  season?: number;
  units?: number[];
  availableCount?: number;
  collectedEdition?: boolean;
}): string {
  const name = `*${displayTitle(input.title)}*`;
  const video = ["movie", "tv", "anime"].includes(input.kind ?? "");
  const library = video ? "Jellyfin" : "Komga";
  if (input.kind === "movie" || input.kind === "anime") {
    return `${name} is ready in ${library}.`;
  }
  if (input.kind === "tv") {
    const count = input.availableCount ?? 0;
    const season = input.season && input.season > 1 ? ` season ${input.season}` : "";
    const there =
      count > 0
        ? count === 1
          ? " The episode is there."
          : ` All ${count} episodes are there.`
        : "";
    return `${name}${season} is ready in ${library}.${there}`;
  }
  if (input.collectedEdition) {
    // A collected edition is one file; never claim a per-issue count or range.
    return `${name} is ready in ${library}.`;
  }
  const units = input.units ?? [];
  const count = input.availableCount ?? units.length;
  const ref = formatIssueRef(units);
  const there =
    count > 0
      ? count === 1
        ? " The issue is there."
        : ` All ${count} issues are there.`
      : "";
  return `${name}${ref ? " " + ref : ""} is ready in ${library}.${there}`;
}

export function questionBody(input: {
  title: string;
  choices: Array<{ label: string; best?: boolean }>;
  notes?: string[];
}): string {
  const lines = input.choices.map(
    (choice, index) =>
      `${index + 1}. ${plainText(choice.label, 160)}${choice.best ? " (best match)" : ""}`,
  );
  const notes = input.notes?.length ? ` ${input.notes.map((n) => plainText(n, 200)).join(" ")}` : "";
  const reply =
    input.choices.length === 1 ? "Reply 1 or yes." : `Reply 1 or ${input.choices.length}.`;
  return `Which *${displayTitle(input.title)}*?${notes}\n${lines.join("\n")}\n\n${reply}`;
}

export function dailySummaryBody(input: {
  ready: number;
  downloading: number;
  searching: number;
  readyTitles?: string[];
  needsAnswer: boolean;
}): string {
  const lines = [
    `Today: ${input.ready} ready, ${input.downloading} downloading, ${input.searching} still searching.`,
  ];
  if (input.readyTitles?.length)
    lines.push(`Ready: ${input.readyTitles.map((name) => `*${name}*`).join(", ")}.`);
  if (!input.needsAnswer) lines.push("Nothing needs an answer from you.");
  return lines.join("\n");
}

export function messageMid(kind: string, topic: string): string {
  const slug = kind.replace(/[^a-z]/g, "") || "msg";
  const hash = createHash("sha256").update(topic).digest("hex").slice(0, 24);
  return `reqmsg_${slug}_${hash}`;
}

function supportedActor(actor: string) {
  return actor === "local" || /^telegram:\d+$/.test(actor) || actor.startsWith("web:");
}

async function requestCancelled(db: Queryable, request: string): Promise<boolean> {
  // Judge by the current state, never by an old CANCELLED log from a request
  // that was later restarted.
  const search = (
    await db.query("select phase from searches where request=$1", [request])
  ).rows[0] as { phase?: string } | undefined;
  if (search) return search.phase === "cancelled";
  const intake = (
    await db.query(
      "select classification,last_error from comic_intakes where request=$1 order by id desc limit 1",
      [request],
    )
  ).rows[0] as { classification?: string | null; last_error?: string | null } | undefined;
  if (intake)
    return intake.classification === "cancelled" || intake.last_error === "CANCELLED";
  const log = (
    await db.query("select code from search_log where request=$1 order by id desc limit 1", [
      request,
    ])
  ).rows[0] as { code?: string } | undefined;
  return log?.code === "CANCELLED";
}

async function dropPending(db: Queryable, actor: string, mid: string) {
  await db.query("delete from telegram_outbox where actor=$1 and mid=$2 and state='pending'", [
    actor,
    mid,
  ]);
  await db.query(
    "delete from web_outbox where actor=$1 and mid=$2 and direction='out' and state='pending'",
    [actor, mid],
  );
  await db.query("delete from actor_notices where actor=$1 and mid=$2 and delivered is null", [
    actor,
    mid,
  ]);
}

async function queueMessage(
  db: Queryable,
  actor: string,
  mid: string,
  body: string,
  request: string | null,
): Promise<"queued" | "exists" | "deferred"> {
  if (/^telegram:\d+$/.test(actor)) {
    const inserted = await db.query(
      `insert into telegram_outbox(actor,mid,update_id,body,request,next_attempt)
       values($1,$2,0,$3,$4,date_trunc('milliseconds',now()))
       on conflict(actor,mid) do update set body=excluded.body
       where telegram_outbox.state='pending' and telegram_outbox.body<>excluded.body
       returning id`,
      [actor, mid, body, request],
    );
    if (inserted.rowCount) return "queued";
    const existing = await db.query("select 1 from telegram_outbox where actor=$1 and mid=$2", [
      actor,
      mid,
    ]);
    return existing.rowCount ? "exists" : "deferred";
  }
  if (actor === "local") {
    const inserted = await db.query(
      `insert into actor_notices(actor,mid,body) values($1,$2,$3)
       on conflict(actor,mid) do update set body=excluded.body
       where actor_notices.delivered is null and actor_notices.body<>excluded.body
       returning id`,
      [actor, mid, body],
    );
    if (inserted.rowCount) return "queued";
    const existing = await db.query("select 1 from actor_notices where actor=$1 and mid=$2", [
      actor,
      mid,
    ]);
    return existing.rowCount ? "exists" : "deferred";
  }
  if (actor.startsWith("web:")) {
    const inserted = await queueWebOutbound(db, actor, mid, body, request);
    if (inserted) return "queued";
    const existing = await db.query(
      "select state from web_outbox where actor=$1 and mid=$2 and direction='out'",
      [actor, mid],
    );
    if (!existing.rowCount) return "deferred";
    if (existing.rows[0]?.state === "pending")
      await db.query(
        "update web_outbox set body=$3 where actor=$1 and mid=$2 and direction='out' and state='pending' and body<>$3",
        [actor, mid, body],
      );
    return "exists";
  }
  return "deferred";
}

export async function emitRequestMessage(
  db: Queryable,
  input: {
    actor: string;
    topic: string;
    kind: string;
    body: string;
    request?: string | null;
    eventAt?: string | Date | null;
  },
): Promise<boolean> {
  if (!supportedActor(input.actor)) return false;
  const request = input.request ?? null;
  const mid = messageMid(input.kind, input.topic);
  if (request) {
    // Lock the search row so completion/cancellation and emission serialize:
    // either the message commits before completion (and completion drops it),
    // or completion commits first and this emit sees the final phase.
    const locked = (
      await db.query("select phase from searches where request=$1 for update", [request])
    ).rows[0] as { phase?: string } | undefined;
    const phase = locked?.phase;
    if (
      (input.kind === "started" || input.kind === "setback") &&
      (phase === "complete" || phase === "cancelled" || phase === "expired")
    ) {
      await dropPendingProgressMessages(db, request);
      return false;
    }
    if ((input.kind === "ready" || input.kind === "daily") && (phase === "cancelled" || phase === "expired")) {
      await dropPending(db, input.actor, mid);
      await db.query(
        "update request_messages set state='superseded',updated=now() where actor=$1 and topic=$2 and state<>'superseded'",
        [input.actor, input.topic],
      );
      return false;
    }
  }
  if (request && (await requestCancelled(db, request))) {
    await dropPending(db, input.actor, mid);
    await db.query(
      "update request_messages set state='superseded',updated=now() where actor=$1 and topic=$2 and state<>'superseded'",
      [input.actor, input.topic],
    );
    return false;
  }
  const existing = (
    await db.query("select body,state,kind,mid from request_messages where actor=$1 and topic=$2", [
      input.actor,
      input.topic,
    ])
  ).rows[0] as { body: string; state: string; kind: string; mid: string } | undefined;
  // Baseline rows from migration 0133 mark pre-update events as already known.
  // Only a genuinely new post-update event may replace a baseline row.
  if (existing?.kind === "baseline") {
    if (!input.eventAt) return false;
    const baseline = (
      await db.query(
        "select updated from request_messages where actor='system' and topic='baseline:0133'",
      )
    ).rows[0] as { updated?: Date | string } | undefined;
    const since = baseline?.updated ? new Date(baseline.updated).getTime() : 0;
    const at = new Date(input.eventAt).getTime();
    if (!Number.isFinite(at) || at <= since) return false;
  }
  if (existing && existing.body === input.body && existing.state === "active") return false;
  // A changed message kind gets a new mid; never leave the older pending one behind.
  if (existing?.mid && existing.mid !== mid) await dropPending(db, input.actor, existing.mid);
  const queued = await queueMessage(db, input.actor, mid, input.body, request);
  if (queued === "deferred") return false;
  await db.query(
    `insert into request_messages(actor,topic,kind,mid,body,request,state,updated)
     values($1,$2,$3,$4,$5,$6,'active',now())
     on conflict(actor,topic) do update set kind=excluded.kind,mid=excluded.mid,body=excluded.body,
       request=excluded.request,state='active',updated=now()`,
    [input.actor, input.topic, input.kind, mid, input.body, request],
  );
  return true;
}

type TitleRow = { id: string; name: string; kind?: string; year?: number };

function clock(at: Date, now: Date): string {
  const time = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const sameDay = at.toDateString() === now.toDateString();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay) return `at ${time}`;
  if (at.toDateString() === tomorrow.toDateString()) return `tomorrow at ${time}`;
  return `at ${time}`;
}

export function nextSearchText(phase: string, due: unknown, now: Date): string {
  if (phase !== "waiting") return "shortly";
  const at = due ? new Date(due as string | Date) : undefined;
  if (at && Number.isFinite(at.getTime()) && at.getTime() > now.getTime()) return clock(at, now);
  return "shortly";
}

export async function needsAnswer(
  db: Queryable,
  actor: string,
  now: Date = new Date(),
): Promise<boolean> {
  const intake = await db.query(
    `select 1 from comic_intake_questions q join comic_intakes i on i.id=q.intake_id
     where q.actor=$1 and i.state='ambiguous' and i.expires>$2 limit 1`,
    [actor, now],
  );
  if (intake.rowCount) return true;
  const conversation = (
    await db.query("select context from conversations where actor=$1", [actor])
  ).rows[0] as { context?: unknown } | undefined;
  let context = conversation?.context;
  if (typeof context === "string") {
    try {
      context = JSON.parse(context);
    } catch {
      context = undefined;
    }
  }
  const ctx = context as
    | { choices?: unknown; pendingComic?: unknown; pendingMediaChoice?: unknown }
    | null
    | undefined;
  if (Array.isArray(ctx?.choices) && ctx.choices.length > 0) return true;
  if (ctx?.pendingComic) return true;
  if (ctx?.pendingMediaChoice) return true;
  const review = await db.query(
    `select 1 from requests r join searches s on s.request=r.id
     where r.actor=$1 and s.phase='review' and s.expires>$2 limit 1`,
    [actor, now],
  );
  if (review.rowCount) return true;
  const held = await db.query(
    `select 1 from assets a
     join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units)
     join searches s on s.request=r.id
     where r.actor=$1 and a.state='held' and s.phase<>'cancelled' and s.expires>$2 limit 1`,
    [actor, now],
  );
  if (held.rowCount) return true;
  const postHeld = await db.query(
    `select 1 from post_transfers pt join requests r on r.id=pt.request join searches s on s.request=r.id
     where r.actor=$1 and pt.state='held' and s.phase<>'cancelled' and s.expires>$2 limit 1`,
    [actor, now],
  );
  return !!postHeld.rowCount;
}

async function readyTopicWantedByOther(
  db: Queryable,
  actor: string,
  topic: string,
  cancelledRequest: string,
): Promise<boolean> {
  const rows = (
    await db.query(
      `select r.id,r.title,r.season,r.units from requests r join searches s on s.request=r.id
       where r.actor=$1 and s.phase='complete' and r.id<>$2 and cardinality(r.units)>0`,
      [actor, cancelledRequest],
    )
  ).rows as Array<{ id: string; title: string; season: number; units: number[] }>;
  for (const row of rows) {
    const key = (
      await db.query(
        `select coalesce(string_agg(distinct coalesce(a.covered_by::text,a.id::text),',' order by coalesce(a.covered_by::text,a.id::text)),'') as file_key
         from assets a where a.title=$1 and a.season=$2 and a.unit=any($3::int[]) and a.state='available'`,
        [row.title, row.season, row.units],
      )
    ).rows[0] as { file_key?: string } | undefined;
    if (`ready:${actor}:${row.title}:${row.season}:${key?.file_key ?? ""}` === topic) return true;
  }
  return false;
}

export async function dropPendingProgressMessages(
  db: Queryable,
  request: string,
): Promise<void> {
  // Completion removes every pending started/setback message for this request
  // in the same transaction that marks it complete.
  const rows = (
    await db.query(
      `select actor,topic,mid from request_messages
       where request=$1 and (kind in ('started','setback') or topic='request:'||$1||':progress')`,
      [request],
    )
  ).rows as Array<{ actor: string; topic: string; mid: string }>;
  for (const row of rows) {
    await dropPending(db, row.actor, row.mid);
    await db.query(
      "update request_messages set state='superseded',updated=now() where actor=$1 and topic=$2 and state<>'superseded'",
      [row.actor, row.topic],
    );
  }
  await db.query(
    `delete from telegram_outbox where request=$1 and state='pending'
       and (mid like 'reqmsg_started_%' or mid like 'reqmsg_setback_%')`,
    [request],
  );
  await db.query(
    `delete from web_outbox where request=$1 and direction='out' and state='pending'
       and (mid like 'reqmsg_started_%' or mid like 'reqmsg_setback_%')`,
    [request],
  );
  const actor = (
    await db.query("select actor from requests where id=$1", [request])
  ).rows[0] as { actor?: string } | undefined;
  if (actor?.actor)
    await db.query(
      `delete from actor_notices where actor=$1 and delivered is null
         and (mid like 'reqmsg_started_%' or mid like 'reqmsg_setback_%')
         and mid = any($2::text[])`,
      [actor.actor, rows.map((row) => row.mid)],
    );
}

export async function dropCancelledRequestMessages(
  db: Queryable,
  request: string,
): Promise<void> {
  const rows = (
    await db.query(
      "select actor,topic,mid,kind from request_messages where request=$1",
      [request],
    )
  ).rows as Array<{ actor: string; topic: string; mid: string; kind: string }>;
  const kept = new Set<string>();
  for (const row of rows) {
    if (
      row.topic.startsWith("ready:") &&
      (await readyTopicWantedByOther(db, row.actor, row.topic, request))
    ) {
      kept.add(row.mid);
      continue;
    }
    await dropPending(db, row.actor, row.mid);
    await db.query(
      "update request_messages set state='superseded',updated=now() where actor=$1 and topic=$2 and state<>'superseded'",
      [row.actor, row.topic],
    );
  }
  const keep = [...kept];
  // Remove every pending request message of this request, including orphans.
  await db.query(
    "delete from telegram_outbox where request=$1 and mid like 'reqmsg_%' and state='pending' and not (mid=any($2::text[]))",
    [request, keep],
  );
  await db.query(
    "delete from web_outbox where request=$1 and mid like 'reqmsg_%' and direction='out' and state='pending' and not (mid=any($2::text[]))",
    [request, keep],
  );
}

export async function dispatchRequestMessages(
  state: State,
  options: { now?: Date; limit?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const limit = Math.min(200, Math.max(1, options.limit ?? 100));
  let sent = 0;

  // Remove pending messages for cancelled requests and mark them superseded.
  const linked = (
    await state.pool.query(
      `select distinct request from (
         select request from request_messages where request is not null and state='active'
         union all
         select request from telegram_outbox where request is not null and mid like 'reqmsg_%' and state='pending'
         union all
         select request from web_outbox where request is not null and mid like 'reqmsg_%' and direction='out' and state='pending'
       ) q limit 200`,
    )
  ).rows as Array<{ request: string }>;
  for (const { request } of linked) {
    if (await requestCancelled(state.pool, request)) {
      await state.tx(async (db) => {
        await dropCancelledRequestMessages(db, request);
      });
      continue;
    }
    const completed = (
      await state.pool.query("select phase from searches where request=$1", [request])
    ).rows[0] as { phase?: string } | undefined;
    if (completed?.phase === "complete") {
      await state.tx(async (db) => {
        await dropPendingProgressMessages(db, request);
      });
    }
  }

  // Started and setback messages: only once a download has really received bytes.
  const steps = (
    await state.pool.query(
      `select a.request,a.asset,a.key,a.state,a.progress,a.changed,a.revision,
              r.actor,r.title,r.season,r.units,t.data,s.phase,s.due,d.release
       from acquisition_steps a
       join requests r on r.id=a.request
       join titles t on t.id=r.title
       join searches s on s.request=r.id
       left join discoveries d on d.request=a.request and d.key=a.key
       where s.phase not in ('cancelled','expired','complete')
         and r.actor is not null and r.actor<>''
         and a.state in ('downloading','checking','staging','bound')
         and a.progress > 0 and a.revision >= s.revision
       order by a.changed desc limit 400`,
    )
  ).rows as Array<{
    request: string;
    asset: string;
    state: string;
    progress: string | number;
    revision: number;
    actor: string;
    title: string;
    season: number;
    units: number[];
    data: Title;
    phase: string;
    due: unknown;
    release: { bytes?: unknown; coverage?: unknown } | null;
  }>;
  const seen = new Set<string>();
  for (const row of steps) {
    if (seen.has(row.request)) continue;
    seen.add(row.request);
    const data = row.data as unknown as TitleRow;
    const units = Array.isArray(row.units) ? row.units.map(Number) : [];
    const logged = (
      await state.pool.query(
        `select code,detail,happened from search_log
         where request=$1 and ${FAILURE_SQL}
           and not (
             code='UNSAFE_ARCHIVE'
             and detail like '%unsupported-image-page%'
             and exists (
               select 1 from search_log u
               where u.request=search_log.request
                 and u.code='UNSUPPORTED_IMAGE_PAGE'
                 and u.id >= search_log.id
             )
           )
         order by id desc limit 1`,
        [row.request],
      )
    ).rows[0] as
      | { code: string; detail?: string | null; happened: Date | string }
      | undefined;
    const stepFailed = (
      await state.pool.query(
        `select error,changed from acquisition_steps where request=$1 and state='failed'
         and error is not null and error not in (${IGNORED_SQL}) order by changed desc limit 1`,
        [row.request],
      )
    ).rows[0] as { error: string; changed: Date | string } | undefined;
    const loggedAt = logged ? new Date(logged.happened).getTime() : 0;
    const stepAt = stepFailed ? new Date(stepFailed.changed).getTime() : 0;
    const failed = logged && loggedAt >= stepAt ? logged : stepFailed;
    const topic = `request:${row.request}:progress`;
    let body: string;
    let kind: string;
    if (failed) {
      kind = "setback";
      body = setbackBody({
        title: data.name,
        cause: setbackCause(
          String("code" in failed ? failed.code : failed.error),
          logged?.detail ?? undefined,
        ),
        replacement: { units, kind: data.kind ?? String((row.data as Title).kind ?? "") },
      });
    } else {
      kind = "started";
      const coverage = Array.isArray(row.release?.coverage)
        ? (row.release.coverage as unknown[]).map(Number)
        : [];
      const complete = units.length > 0 && units.every((unit) => coverage.includes(unit));
      body = startedBody({
        title: data.name,
        kind: data.kind ?? String((row.data as Title).kind ?? ""),
        complete,
        bytes: row.release?.bytes,
        units,
      });
    }
    await state.tx(async (db) => {
      if (
        await emitRequestMessage(db, {
          actor: row.actor,
          topic,
          kind,
          body,
          request: row.request,
          eventAt: failed
            ? "code" in failed
              ? failed.happened
              : failed.changed
            : null,
        })
      )
        sent++;
    });
  }

  // No other copy exists after a failed copy: say so and when the next search is.
  const failedSteps = (
    await state.pool.query(
      `select a.request,a.asset,a.state,a.error,a.changed,a.revision,
              r.actor,r.title,r.season,r.units,t.data,s.phase,s.due
       from acquisition_steps a
       join requests r on r.id=a.request
       join titles t on t.id=r.title
       join searches s on s.request=r.id
       where s.phase in ('waiting','searching','review')
         and r.actor is not null and r.actor<>''
         and a.state='failed' and a.error is not null and a.error not in (${IGNORED_SQL})
         and a.revision >= s.revision
         and not exists (
           select 1 from acquisition_steps b
           where b.request=a.request and b.state in ('downloading','checking','staging','bound') and b.progress > 0
             and b.changed > a.changed
         )
       order by a.changed desc limit 200`,
    )
  ).rows as Array<{
    request: string;
    error: string;
    changed: Date | string;
    actor: string;
    units: number[];
    data: Title;
    phase: string;
    due: unknown;
  }>;
  const seenFail = new Set<string>();
  for (const row of failedSteps) {
    if (seenFail.has(row.request)) continue;
    seenFail.add(row.request);
    const data = row.data as unknown as TitleRow;
    const logged = (
      await state.pool.query(
        `select detail from search_log where request=$1 and (code=$2 or ${FAILURE_SQL}) order by id desc limit 1`,
        [row.request, row.error],
      )
    ).rows[0] as { detail?: string | null } | undefined;
    const body = setbackBody({
      title: data.name,
      cause: setbackCause(String(row.error), logged?.detail ?? undefined),
      nextSearch: nextSearchText(row.phase, row.due, now),
    });
    await state.tx(async (db) => {
      if (
        await emitRequestMessage(db, {
          actor: row.actor,
          topic: `request:${row.request}:progress`,
          kind: "setback",
          body,
          request: row.request,
          eventAt: row.changed,
        })
      )
        sent++;
    });
  }

  // Durable content rejections: independent of a mutable step row so shared
  // victims and an overwritten candidate still receive one plain setback with
  // the real reason. A replacement that already received bytes is handled by
  // the started/setback pass above.
  const contentFailures = (
    await state.pool.query(
      `select cr.request,cr.code,cr.reason,cr.created,
              r.actor,t.data,s.phase,s.due
       from content_rejections cr
       join requests r on r.id=cr.request
       join titles t on t.id=r.title
       join searches s on s.request=cr.request
       where r.actor is not null and r.actor<>''
         and s.phase not in ('cancelled','expired','complete')
         and cr.id=(select max(c2.id) from content_rejections c2 where c2.request=cr.request)
         and not exists (
           select 1 from acquisition_steps a
           where a.request=cr.request
             and a.state in ('planned','preparing','predownloading','prestaged','downloading','checking','staging','bound')
             and a.changed >= cr.created
         )
         and not exists (
           select 1 from acquisition_steps a
           where a.request=cr.request and a.state='failed' and a.error is not null
             and a.error not in (${IGNORED_SQL})
             and a.changed > cr.created and a.error <> cr.code
         )
         and not exists (
           select 1 from search_log l
           where l.request=cr.request and l.happened > cr.created
             and l.code <> cr.code
             and (l.code like 'CONTENT_%' or l.code in (${FAILURE_CODES_SQL}))
         )
       order by cr.created desc limit 100`,
    )
  ).rows as Array<{
    request: string;
    code: string;
    reason: string;
    created: Date | string;
    actor: string;
    data: Title;
    phase: string;
    due: unknown;
  }>;
  for (const row of contentFailures) {
    const data = row.data as unknown as TitleRow;
    const body = setbackBody({
      title: data.name,
      cause: setbackCause(String(row.code), "reason=" + String(row.reason ?? "")),
      nextSearch: nextSearchText(row.phase, row.due, now),
    });
    await state.tx(async (db) => {
      if (
        await emitRequestMessage(db, {
          actor: row.actor,
          topic: `request:${row.request}:progress`,
          kind: "setback",
          body,
          request: row.request,
          eventAt: row.created,
        })
      )
        sent++;
    });
  }

  // Ready: only after the library verified every requested unit.
  const ready = (
    await state.pool.query(
      `select r.id,r.actor,r.title,r.season,r.units,t.data,s.changed
       from requests r join titles t on t.id=r.title join searches s on s.request=r.id
       where s.phase='complete' and cardinality(r.units)>0
         and r.actor is not null and r.actor<>''
         and not exists (
           select 1 from request_messages b where b.actor='system' and b.topic='baseline:ready:'||r.id
         )
         and not exists (
           select 1 from telegram_outbox o where o.actor=r.actor and o.mid='notice:'||r.id
         )
         and not exists (
           select 1 from web_outbox o where o.actor=r.actor and o.mid='notice:'||r.id and o.direction='out'
         )
         and not (r.actor='local' and exists(select 1 from notices n where n.request=r.id))
         and not exists (
           select 1 from unnest(r.units) u
           where not exists (
             select 1 from assets a where a.title=r.title and a.season=r.season and a.unit=u and a.state='available'
           )
         )
       order by r.created limit ${limit}`,
    )
  ).rows as Array<{
    id: string;
    actor: string;
    title: string;
    season: number;
    units: number[];
    data: Title;
    changed: Date | string;
  }>;
  type ReadyGroup = {
    actor: string;
    title: string;
    season: number;
    fileKey: string;
    request: string;
    data: TitleRow;
    units: Set<number>;
    available: Set<number>;
    collected: boolean;
    changed: Date | string;
  };
  const groups = new Map<string, ReadyGroup>();
  for (const row of ready) {
    const data = row.data as unknown as TitleRow;
    const stats = (
      await state.pool.query(
        `select count(distinct a.unit)::int as units,
                count(distinct coalesce(a.covered_by,a.id))::int as files,
                coalesce(string_agg(distinct coalesce(a.covered_by::text,a.id::text),',' order by coalesce(a.covered_by::text,a.id::text)),'') as file_key,
                coalesce(bool_or(s.volume_number is not null or (a.report ? 'wholeEdition')),false) as collected
         from assets a left join sources s on s.asset=coalesce(a.covered_by,a.id)
         where a.title=$1 and a.season=$2 and a.unit=any($3::int[]) and a.state='available'`,
        [row.title, row.season, row.units],
      )
    ).rows[0] as { units: number; files: number; file_key: string; collected: boolean };
    const key = [row.actor, row.title, row.season, stats.file_key].join("|");
    let group = groups.get(key);
    if (!group) {
      group = {
        actor: row.actor,
        title: row.title,
        season: row.season,
        fileKey: stats.file_key,
        request: row.id,
        data,
        units: new Set(),
        available: new Set(),
        collected: false,
        changed: row.changed,
      };
      groups.set(key, group);
    }
    for (const unit of row.units) group.units.add(Number(unit));
    if (Boolean(stats.collected) || Number(stats.files) < Number(stats.units))
      group.collected = true;
  }
  for (const group of groups.values()) {
    // Real available count for the grouped request units.
    const units = [...group.units].sort((a, b) => a - b);
    const available = (
      await state.pool.query(
        "select count(distinct unit)::int as n from assets where title=$1 and season=$2 and unit=any($3::int[]) and state='available'",
        [group.title, group.season, units],
      )
    ).rows[0] as { n: number };
    const body = readyBody({
      title: group.data.name,
      kind: group.data.kind ?? String((group.data as Title).kind ?? ""),
      season: group.season,
      units,
      availableCount: Number(available.n),
      collectedEdition: group.collected,
    });
    await state.tx(async (db) => {
      if (
        await emitRequestMessage(db, {
          actor: group.actor,
          topic: `ready:${group.actor}:${group.title}:${group.season}:${group.fileKey}`,
          kind: "ready",
          body,
          request: group.request,
          eventAt: group.changed,
        })
      )
        sent++;
    });
  }

  return sent;
}

export async function dispatchDailySummary(
  state: State,
  options: { now?: Date; hour?: number; force?: boolean } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const hour = options.hour ?? 20;
  if (!options.force && now.getHours() < hour) return 0;
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  // The first summary after the 0133 update counts only news since the update.
  const baseline = (
    await state.pool.query(
      "select updated from request_messages where actor='system' and topic='baseline:0133'",
    )
  ).rows[0] as { updated?: Date | string } | undefined;
  if (baseline?.updated) {
    const upgraded = new Date(baseline.updated);
    if (Number.isFinite(upgraded.getTime()) && upgraded.getTime() > start.getTime())
      start.setTime(upgraded.getTime());
  }
  const rows = (
    await state.pool.query(
      `select r.id,r.actor,r.title,r.season,r.units,t.data,s.phase,s.changed,
         exists(
           select 1 from acquisition_steps a
           where a.request=r.id and a.state in ('downloading','checking','staging','bound')
             and a.progress > 0 and a.revision >= s.revision
         ) as downloading
       from requests r join titles t on t.id=r.title join searches s on s.request=r.id
       where r.actor is not null and r.actor<>''
       order by r.created limit 1000`,
    )
  ).rows as Array<{
    id: string;
    actor: string;
    title: string;
    units: number[];
    data: Title;
    phase: string;
    changed: Date | string;
    downloading: boolean;
  }>;
  const byActor = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byActor.get(row.actor) ?? [];
    list.push(row);
    byActor.set(row.actor, list);
  }
  let sent = 0;
  for (const [actor, list] of byActor) {
    if (!supportedActor(actor)) continue;
    const topic = `daily:${actor}:${day}`;
    const already = await state.pool.query(
      "select 1 from request_messages where actor=$1 and topic=$2",
      [actor, topic],
    );
    if (already.rowCount) continue;
    let ready = 0;
    let downloading = 0;
    let searching = 0;
    const readyTitles: string[] = [];
    for (const row of list) {
      const changed = new Date(row.changed);
      if (changed.getTime() < start.getTime()) continue;
      if (row.phase === "complete" && changed.getTime() >= start.getTime()) {
        ready++;
        const name = (row.data as unknown as TitleRow).name;
        if (!readyTitles.includes(name)) readyTitles.push(name);
      } else if (row.downloading) downloading++;
      else if (row.phase === "searching" || row.phase === "waiting") searching++;
    }
    if (ready + downloading + searching === 0) continue;
    const body = dailySummaryBody({
      ready,
      downloading,
      searching,
      readyTitles: readyTitles.slice(0, 6),
      needsAnswer: await needsAnswer(state.pool, actor, now),
    });
    await state.tx(async (db) => {
      if (await emitRequestMessage(db, { actor, topic, kind: "daily", body })) sent++;
    });
  }
  return sent;
}
