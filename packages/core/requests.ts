import { command, control, instructions } from "./controls";
import { annualPlanForDb } from "./annuals";
import {
  Releases,
  assetSummary,
  knownBookBaseline,
  nextStep,
  scheduleUnits,
} from "./releases";
import { FilmMetadata } from "./films";
import { interpretMovieRequest, type MovieIntent } from "./movie-requests";
import type { MoviePreferences } from "./movie-preferences";
import { AnimeMetadata } from "./anime";
import { Metadata, enrich, type MetadataProvider } from "./providers";
import type { PoolClient } from "pg";
import {
  isXkcd,
  label,
  normalize,
  parse,
  sample,
  titleBookStatus,
  titleLookupKey,
  type Kind,
  type Title,
} from "./catalog";
import {
  analyzeComicRequest,
  comicScopeLabel,
  stripMediaWords,
  type ComicAnalysis,
} from "./comic-requests";
import { LocalAI } from "./ai";
import {
  bareYearMovieOnly,
  compactMediaAnswer,
  findMangaAnimeCollision,
  hasLeadingMediaCue,
  hasMediaChoiceTokens,
  hasNonAnimeMangaMediaWords,
  hasUnaccountedNonAnimeMangaMediaWords,
  isLocalWebActor,
  mediaChoiceQuestion,
  mediaFollowUpText,
  mediaSignals,
  mediaTitleQueryCandidates,
  normalizeVolumeUnits,
  type MediaChoiceKind,
} from "./media-choice";
import {
  MANGA_COLLECTION_LIMIT,
  mangaPublication,
  parseMangaIntentDetailed,
  type MangaIntent,
} from "./manga";
import type { State } from "./state";
import {
  answerIntakeQuestion,
  cancelIntakeQuestion,
  holdIntakeQuestions,
  intakeKey,
  lastDeliveredIntakeQuestion,
  listingUnits,
  parseComicRequest,
  parseListingName,
  promoteIntakeQuestion,
  recordComicIntake,
} from "./comic-intake";
type MoviePreference = {
  subtitles?: string;
  subtitleLanguage?: "Spanish" | "English";
  audio?: "Spanish" | "English" | "original";
  audioNote?: string;
};
type Offer = {
  id: string;
  season: number;
  units: number[];
  follow: boolean;
  preference?: MoviePreference;
  manga?: MangaIntent;
  complete?: boolean;
};
async function requiredAnnualNote(db: PoolClient, title: Title, complete: boolean) {
  if (title.kind !== "comic" || !complete) return "";
  try {
    const plan = await annualPlanForDb(db, title.id, { complete: true });
    if (!plan.annuals.length) return "";
    return (
      " Required annuals: " +
      plan.annuals.map((annual) => "Annual #" + annual.annualNumber).join(", ") +
      "."
    );
  } catch {
    return "";
  }
}
type RestartOffer = {
  request: string;
  title: string;
  season: number;
  units: number[];
};
type PendingComic = {
  raw: string;
  title: string;
  creator?: string;
  publisher?: string;
  hint?: string;
  at: string;
};
type PendingMediaChoice = {
  raw: string;
  title: string;
  year?: number;
  unit?: string;
  qualifier?: string;
  at: string;
  mid?: string;
};
type Context = {
  current?: string;
  season?: number;
  choices?: Offer[];
  choicesAt?: string;
  choicesMid?: string;
  preference?: MoviePreference;
  restart?: RestartOffer;
  pendingComic?: PendingComic;
  pendingMediaChoice?: PendingMediaChoice;
};
type QuestionTarget =
  | { kind: "catalog" }
  | { kind: "intake"; intakeId: number; titleText: string }
  | { kind: "media" }
  | undefined;
const requestLead =
  /^(?:please\s+)?(?:download|get|find|fetch|add|request|pull|search(?:\s+for)?|look\s+up|descargar|descarga|bajar|buscar|encuentra|obtener|añade|agrega|pide)\b/i;
function phraseKey(text: string) {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function stripPolite(text: string) {
  return phraseKey(text)
    .replace(/\b(?:please|pls|plz|por favor|porfa|porfavor|gracias|thanks|thank you)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function mediaAnswerKind(
  value: string,
): "comic" | "manga" | "movie" | "tv" | "anime" | undefined {
  if (/^(?:comic|comics|comicbook|comic\s*book|1)$/.test(value)) return "comic";
  if (/^(?:manga|2)$/.test(value)) return "manga";
  if (/^(?:movie|film|3)$/.test(value)) return "movie";
  if (/^(?:tv|tv\s+show|tv\s+series|4)$/.test(value)) return "tv";
  if (/^(?:anime|5)$/.test(value)) return "anime";
  return undefined;
}
function mediaLookupText(kind: "manga" | "movie" | "tv" | "anime", title: string) {
  return kind === "movie"
    ? `download ${title} movie`
    : kind === "anime"
      ? `download ${title} anime`
      : kind === "manga"
        ? `download ${title} manga`
        : `download ${title} tv show`;
}
const affirmative =
  /^(?:yes|yeah|yep|yup|confirm|confirmed|correct|ok|okay|sure|si|claro|confirmo|vale|de acuerdo|adelante|hazlo|por supuesto|of course|go ahead|please do|do it)(?:\s+(\d{1,4}))?$/;
function parseConfirmation(text: string) {
  // A question mark makes a short reply a question, not an explicit
  // confirmation. Keep it ambiguous so it can never start a request.
  if (/[?¿]/.test(text)) return undefined;
  const value = stripPolite(text);
  if (/^\d{1,4}$/.test(value)) return { number: value };
  const match = value.match(affirmative);
  return match ? { number: match[1] } : undefined;
}
const cancelPhrases = new Set([
  "cancel",
  "cancel it",
  "cancel that",
  "cancelar",
  "cancela",
  "cancelalo",
  "cancelala",
  "no",
  "nope",
  "nah",
  "stop",
  "stop it",
  "never mind",
  "nevermind",
  "forget it",
  "dejalo",
  "olvidalo",
  "mejor no",
  "no quiero",
]);
function isCancellation(text: string) {
  return cancelPhrases.has(stripPolite(text));
}
const storageQuestion =
  /^(?:(?:how much|how many|what(?:'s| is)?|check|show|do i have)\b.*\b(?:storage|disk|space)\b|\b(?:storage|disk space)\b(?:\s+(?:left|free|available))?\??)$/i;
async function catalogDelivery(db: PoolClient, actor: string, ctx: Context) {
  if (!ctx.choices?.length) return { pending: false } as { at?: Date; pending: boolean };
  if (actor === "local")
    return { at: ctx.choicesAt ? new Date(ctx.choicesAt) : new Date(0), pending: false };
  if (/^telegram:\d+$/.test(actor) && ctx.choicesMid) {
    const row = (
      await db.query("select state,sent_at from telegram_outbox where actor=$1 and mid=$2", [
        actor,
        ctx.choicesMid,
      ])
    ).rows[0] as { state: string; sent_at: Date | string | null } | undefined;
    if (row) {
      if (row.state === "sent" && row.sent_at) return { at: new Date(row.sent_at), pending: false };
      return { pending: true };
    }
  }
  if (actor.startsWith("web:") && ctx.choicesMid) {
    const row = (
      await db.query(
        "select state,sent_at from web_outbox where actor=$1 and mid=$2 and direction='out'",
        [actor, ctx.choicesMid],
      )
    ).rows[0] as { state: string; sent_at: Date | string | null } | undefined;
    if (row) {
      if (row.state === "sent" && row.sent_at) return { at: new Date(row.sent_at), pending: false };
      return { pending: true };
    }
  }
  return { at: ctx.choicesAt ? new Date(ctx.choicesAt) : new Date(0), pending: false };
}
async function mediaChoiceDelivery(
  db: PoolClient,
  actor: string,
  ctx: Context,
): Promise<{ at?: Date; pending: boolean }> {
  const pending = ctx.pendingMediaChoice;
  if (!pending) return { pending: false };
  if (actor === "local") return { at: new Date(pending.at), pending: false };
  if (actor.startsWith("web:") && pending.mid) {
    const row = (
      await db.query(
        "select state,sent_at from web_outbox where actor=$1 and mid=$2 and direction='out'",
        [actor, pending.mid],
      )
    ).rows[0] as { state: string; sent_at: Date | string | null } | undefined;
    if (!row) return { pending: true };
    if (row.state === "sent" && row.sent_at) return { at: new Date(row.sent_at), pending: false };
    return { pending: true };
  }
  return { at: new Date(pending.at), pending: false };
}
async function currentQuestion(
  db: PoolClient,
  actor: string,
  ctx: Context,
): Promise<QuestionTarget> {
  const catalog = await catalogDelivery(db, actor, ctx);
  const intake = await lastDeliveredIntakeQuestion(db, actor);
  const media = await mediaChoiceDelivery(db, actor, ctx);
  const catalogAt = catalog.at?.getTime();
  const intakeAt = intake?.deliveredAt.getTime();
  const mediaAt = media.at?.getTime();
  if (
    mediaAt !== undefined &&
    (catalogAt === undefined || mediaAt >= catalogAt) &&
    (intakeAt === undefined || mediaAt >= intakeAt)
  )
    return { kind: "media" };
  if (intake && (catalogAt === undefined || (intakeAt as number) > catalogAt))
    return { kind: "intake", intakeId: intake.intakeId, titleText: intake.titleText };
  if (catalog.at) return { kind: "catalog" };
  return undefined;
}

type ActiveComicLookup = {
  id: number | string;
  title_text: string;
  scope: Record<string, unknown>;
  state: string;
  normalized: string;
};

async function activeComicLookups(
  db: PoolClient,
  actor: string,
): Promise<ActiveComicLookup[]> {
  return (
    await db.query(
      "select id,title_text,scope,state,normalized from comic_intakes where actor=$1 and state in ('pending','running','ambiguous') and expires>now() order by created,id",
      [actor],
    )
  ).rows as ActiveComicLookup[];
}

async function findActiveComicIntake(
  db: PoolClient,
  actor: string,
  title: string,
  scope: Record<string, unknown>,
) {
  const row = (
    await db.query(
      "select id,title_text,scope,state from comic_intakes where actor=$1 and normalized=$2 and scope_hash=$3 and expires>now() and state in ('pending','running','ambiguous','ready')",
      [actor, normalize(title), intakeKey(title, scope)],
    )
  ).rows[0] as
    | { id: number | string; title_text: string; scope: Record<string, unknown>; state: string }
    | undefined;
  return row;
}

function pendingComicLine(pending: PendingComic): string {
  const details = [pending.creator ? `by ${pending.creator}` : "", pending.publisher ? `(${pending.publisher})` : ""]
    .filter(Boolean)
    .join(" ");
  return `Comic question: ${pending.title}${details ? ` ${details}` : ""} (awaiting confirmation)`;
}

function comicClarification(analysis: ComicAnalysis, hint?: string): string {
  const details = [analysis.creator ? `by ${analysis.creator}` : "", analysis.publisher ? `(${analysis.publisher})` : ""]
    .filter(Boolean)
    .join(" ");
  const title =
    hint && normalize(hint) !== normalize(analysis.title) ? hint : analysis.title;
  return `Did you mean the comic "${title}"${details ? ` ${details}` : ""}? Reply comic, manga, movie, tv, anime or cancel.`;
}

async function pendingComicCurrent(
  db: PoolClient,
  actor: string,
  ctx: Context,
): Promise<boolean> {
  if (!ctx.pendingComic) return false;
  const catalog = await catalogDelivery(db, actor, ctx);
  const intake = await lastDeliveredIntakeQuestion(db, actor);
  const at = Date.parse(ctx.pendingComic.at);
  const catalogAt = catalog.at?.getTime();
  const intakeAt = intake?.deliveredAt.getTime();
  return at >= (catalogAt ?? 0) && at >= (intakeAt ?? 0);
}

function pendingComicListText(lookups: ActiveComicLookup[], ctx: Context): string {
  const lines = lookups.map(
    (row) => `- ${row.title_text}${comicScopeLabel(row.scope)}${row.state === "ambiguous" ? " (question pending)" : ""}`,
  );
  if (ctx.pendingComic) lines.push(`- ${pendingComicLine(ctx.pendingComic)}`);
  return lines.join("\n");
}

function mangaTextWithoutTitle(text: string, title: Title) {
  let rest = text;
  const names = [title.name, ...title.aliases]
    .filter((name) => typeof name === "string" && name.trim())
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    const pattern = name
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\s+/g, "\\s+");
    rest = rest.replace(new RegExp(pattern, "gi"), " ");
  }
  return rest
    .replace(/\b(?:download|get|find|fetch|add|the|manga)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function persistMangaIntent(
  db: PoolClient,
  actor: string,
  title: string,
  season: number,
  intent: MangaIntent,
) {
  // A newer draft never overwrites an existing confirmed linkage; cancel/no
  // can therefore leave the earlier confirmed request intact.
  await db.query(
    "insert into manga_intents(actor,title,season,scope,chapter,status,request,updated) values($1,$2,$3,$4,$5,'offered',null,now()) on conflict(actor,title,season) do update set scope=case when manga_intents.status='confirmed' then manga_intents.scope else excluded.scope end,chapter=case when manga_intents.status='confirmed' then manga_intents.chapter else excluded.chapter end,status=case when manga_intents.status='confirmed' then manga_intents.status else 'offered' end,request=case when manga_intents.status='confirmed' then manga_intents.request else null end,updated=now()",
    [actor, title, season, intent.scope, intent.chapter ?? null],
  );
}

async function cancelMangaIntent(db: PoolClient, actor: string, offers: Offer[]) {
  for (const offer of offers) {
    if (!offer.manga) continue;
    await db.query(
      "update manga_intents set status='cancelled',updated=now() where actor=$1 and title=$2 and season=$3 and status='offered'",
      [actor, offer.id, offer.season],
    );
  }
}

async function confirmMangaIntent(
  db: PoolClient,
  actor: string,
  title: string,
  season: number,
  intent: MangaIntent,
  request?: string,
) {
  const rows = await db.query(
    "insert into manga_intents(actor,title,season,scope,chapter,status,request,updated) values($1,$2,$3,$4,$5,'confirmed',$6,now()) on conflict(actor,title,season) do update set scope=case when excluded.request is not null or manga_intents.status<>'confirmed' then excluded.scope else manga_intents.scope end,chapter=case when excluded.request is not null or manga_intents.status<>'confirmed' then excluded.chapter else manga_intents.chapter end,status='confirmed',request=coalesce(excluded.request,case when manga_intents.status='confirmed' then manga_intents.request else null end),updated=now() returning request",
    [actor, title, season, intent.scope, intent.chapter ?? null, request ?? null],
  );
  return rows.rows[0]?.request as string | undefined;
}

async function startMangaMonitor(
  db: PoolClient,
  actor: string,
  title: Title,
  season: number,
  baseline: "existing" | "future",
) {
  const status = titleBookStatus(title);
  const publicationFloor = mangaPublication(title)?.through ?? null;
  if (baseline === "future") {
    await db.query(
      "insert into book_monitors(actor,title,season,state) values($1,$2,$3,'pending') on conflict(actor,title,season) do nothing",
      [actor, title.id, season],
    );
    await db.query(
      "update book_monitors set state='pending',complete=false,auto_acquire=true,checked=null,error=null,publication_floor=$4,future_only=true where actor=$1 and title=$2 and season=$3",
      [actor, title.id, season, publicationFloor],
    );
    await db.query("update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3", [
      actor,
      title.id,
      season,
      status,
    ]);
    return;
  }
  const packState = JSON.stringify({
    mode: "upgrade",
    ...(publicationFloor !== null ? { cutoff: publicationFloor } : {}),
  });
  await db.query(
    "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,checked,publication_floor,future_only,pack_state) values($1,$2,$3,$4,$5,false,true,null,$6,false,$7::jsonb) on conflict(actor,title,season) do update set state=$4,seen=excluded.seen,complete=false,auto_acquire=true,checked=null,error=null,publication_floor=excluded.publication_floor,future_only=false,pack_state=excluded.pack_state",
    [actor, title.id, season, "active", [], publicationFloor, packState],
  );
  await db.query("update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3", [
    actor,
    title.id,
    season,
    status,
  ]);
}
export type Reply = { text: string; request?: string };
function moviePreference(intent: MovieIntent | undefined): MoviePreference | undefined {
  if (!intent) return;
  const preference: MoviePreference = {
    ...(intent.subtitles ? { subtitles: intent.subtitles } : {}),
    ...(intent.subtitleLanguage ? { subtitleLanguage: intent.subtitleLanguage } : {}),
    ...(intent.audio ? { audio: intent.audio } : {}),
    ...(intent.audioNote ? { audioNote: intent.audioNote } : {}),
  };
  return Object.keys(preference).length ? preference : undefined;
}
function preferenceNotes(preference: MoviePreference | undefined) {
  return [preference?.subtitles, preference?.audioNote]
    .filter((note): note is string => Boolean(note))
    .map((note) => " · " + note)
    .join("");
}
function preferenceNotesFromLanguages(preference: MoviePreferences | undefined) {
  const notes: string[] = [];
  if (preference?.subtitles)
    notes.push(
      `${preference.subtitles} subtitles requested; movie imports first, subtitles sought later`,
    );
  if (preference?.audio)
    notes.push(
      `${
        preference.audio === "original" ? "Original audio" : `${preference.audio} audio`
      } requested; not yet verified or guaranteed`,
    );
  return notes.map((note) => " · " + note).join("");
}
const kindQuery: Record<Kind, string> = {
  movie: "movie",
  tv: "tv show",
  anime: "anime",
  animeMovie: "anime movie",
  comic: "comic",
  manga: "manga",
};
const title = async (db: PoolClient, id: string): Promise<Title> =>
  (await db.query("select data from titles where id=$1", [id])).rows[0].data;
export function metadataProvider(name: string): MetadataProvider {
  switch (name.toLowerCase()) {
    case "anime":
    case "anilist":
      return new AnimeMetadata();
    case "movie":
      return new FilmMetadata();
    case "manga":
      return new Metadata("mangabaka");
    default:
      return new Metadata(name.toLowerCase());
  }
}
type MovieRequest = {
  query: string;
  local: string;
  subtitles?: string;
  audio?: string;
};
// Natural movie requests keep the movie kind for ranking and retain explicit
// subtitle and audio preferences distinctly. Edition words stay in the query.
export function movieRequest(raw: string): MovieRequest | undefined {
  const intent = interpretMovieRequest(raw);
  if (!intent) return;
  return {
    query: intent.query,
    local: intent.local,
    ...(intent.subtitles ? { subtitles: intent.subtitles } : {}),
    ...(intent.audioNote ? { audio: intent.audioNote } : {}),
  };
}
export const startHelp = [
  "Media Manager is connected.",
  instructions,
  "Try Download Superior Spider-Man 2013 issue 1.",
  "Try Download Transformers 2007 movie.",
  "Use /collection Superior Spider-Man 2013 season 1 for read-only missing-unit and upgrade advice.",
  "Review the offer, then reply yes or cancel.",
  "Use /status for your requests or ask How much storage do I have?",
].join("\n");
export class Requests {
  constructor(
    private state: State,
    private provider: (name: string) => MetadataProvider = metadataProvider,
    private releases = new Releases(state),
    private ai: Pick<LocalAI, "suggest"> = new LocalAI(),
  ) {}
  private async interpretTitle(text: string): Promise<string | undefined> {
    let hint: string | null;
    try {
      hint = await this.ai.suggest("title", text);
    } catch {
      return;
    }
    if (typeof hint !== "string") return;
    const value = hint
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim();
    if (!value || value.length > 120) return;
    if (
      Array.from(value).some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
      })
    )
      return;
    if (normalize(value) === normalize(text)) return;
    return value;
  }
  private async startComicIntake(
    db: PoolClient,
    actor: string,
    raw: string,
    fallbackTitle?: string,
    hint?: string,
  ): Promise<Reply> {
    const { title: titleText, scope } = parseComicRequest(raw);
    const titleTextValue = titleText || fallbackTitle || "";
    if (
      hint &&
      titleTextValue &&
      normalize(hint) !== normalize(titleTextValue) &&
      !scope.invalid
    ) {
      scope.searchTitle = hint.trim().slice(0, 120);
    }
    if (scope.invalid) {
      return {
        text: "No reliable match. Clarify the issue range with one title and one issue or range per message (for example #2-4), or try /lookup movie, /lookup manga or /lookup anime followed by the title.",
      };
    }
    if (!titleTextValue) {
      return {
        text: "No reliable match. Include a year or media type, or try /lookup movie, /lookup manga or /lookup anime followed by the title.",
      };
    }
    const started = await recordComicIntake(db, actor, titleTextValue, scope);
    if (!started) {
      const existing = await findActiveComicIntake(db, actor, titleTextValue, scope);
      if (existing)
        return {
          text: `Already looking for ${existing.title_text}${comicScopeLabel(existing.scope)}.`,
        };
      return {
        text: "No reliable match. Include a year or media type, or try /lookup movie, /lookup manga or /lookup anime followed by the title.",
      };
    }
    return {
      text: `Looking for "${titleTextValue}"${comicScopeLabel(scope)}. I'll start it if I find an exact match, and ask you if I'm not sure.`,
    };
  }

  private async prepareSeason(id: string, season: number) {
    try {
      await this.releases.refresh(id, season);
      return true;
    } catch {
      await this.state.event("METADATA_FAILED", undefined, "tmdb");
      return false;
    }
  }
  async handle(actor: string, mid: string, raw: string, storage?: string): Promise<Reply> {
    if (!actor || !mid || raw.length > 500) throw Error("INVALID_MESSAGE");
    const lookup = raw
      .trim()
      .match(/^\/lookup\s+(movie|anime|manga|anilist|mangabaka|metron|tmdb)\s+(.{1,120})$/i);
    const lookupName = lookup?.[1].toLowerCase();
    const lookupLocalOnly = lookupName === "metron" && !process.env.METRON_TOKEN;
    let found: string[] | undefined;
    let lookupError: string | undefined;
    let movieError: string | undefined;
    let mangaError: string | undefined;
    let pendingMediaError: string | undefined;
    const rawText = raw.trim();
    const naturalGuard = lookup ? undefined : analyzeComicRequest(rawText);
    let movie =
      !lookup && !(naturalGuard?.candidate && naturalGuard.ambiguous)
        ? interpretMovieRequest(rawText)
        : undefined;
    movie = await this.effectiveMovieRequest(
      this.state.pool as unknown as PoolClient,
      actor,
      rawText,
      movie,
    );
    const followup =
      process.env.TMDB_TOKEN &&
      raw
        .trim()
        .match(
          /^(?:(?:download|get)\s+)?(?:the\s+)?(next season|(?:first|second|third) season|season\s+(\d{1,3})|rest|continue|more|finish(?: the season)?)\s*[.!]?$/i,
        );
    if (lookup || followup || movie) {
      const cached = await this.state.pool.query(
        "select reply from messages where actor=$1 and mid=$2",
        [actor, mid],
      );
      if (cached.rowCount) return cached.rows[0].reply;
    }
    if (followup) {
      const ctx: Context | undefined = (
        await this.state.pool.query("select context from conversations where actor=$1", [actor])
      ).rows[0]?.context;
      if (ctx?.current?.startsWith("tmdb-tv:")) {
        const action = followup[1].toLowerCase(),
          ordinal = ["first season", "second season", "third season"].indexOf(action);
        const season =
          action === "next season"
            ? (ctx.season ?? 1) + 1
            : ordinal >= 0
              ? ordinal + 1
              : followup[2]
                ? Number(followup[2])
                : (ctx.season ?? 1);
        if (season >= 1 && season <= 200) await this.prepareSeason(ctx.current, season);
      }
    }
    if (lookup) {
      try {
        found = (await enrich(this.state, this.provider(lookup[1].toLowerCase()), lookup[2]))
          .map((t) => t.id)
          .slice(0, 8);
        if (lookup[1].toLowerCase() === "tmdb") {
          const matches = await Promise.all(
            found.map(async (id) => !id.startsWith("tmdb-tv:") || (await this.prepareSeason(id, 1))),
          );
          if (matches.some((x) => !x)) {
            found = found.filter((_, i) => matches[i]);
            lookupError = "Could not verify all TV seasons. Try /lookup tmdb again.";
          }
        }
      } catch (error) {
        lookupError =
          error instanceof Error && /^(METRON_CONFIG|TMDB_CONFIG|RATE_LIMIT)$/.test(error.message)
            ? error.message
            : "Metadata provider unavailable.";
      }
    }
    if (movie) {
      const local = await this.state.search(this.state.pool as unknown as PoolClient, movie.local);
      if (!local.length) {
        try {
          await enrich(this.state, this.provider("movie"), movie.query);
        } catch (error) {
          movieError =
            error instanceof Error && /^(METRON_CONFIG|TMDB_CONFIG|RATE_LIMIT)$/.test(error.message)
              ? error.message
              : "Metadata provider unavailable.";
        }
      }
    }
    const pendingAnswer = lookup ? undefined : mediaAnswerKind(stripPolite(rawText));
    if (
      !lookup &&
      !movie &&
      naturalGuard?.kind === "manga" &&
      !naturalGuard.ambiguous &&
      !pendingAnswer &&
      naturalGuard.title
    ) {
      const local = await this.state.search(
        this.state.pool as unknown as PoolClient,
        mediaLookupText("manga", naturalGuard.title),
      );
      if (!local.length) {
        try {
          await enrich(this.state, this.provider("manga"), naturalGuard.title);
        } catch (error) {
          mangaError =
            error instanceof Error && /^(METRON_CONFIG|TMDB_CONFIG|RATE_LIMIT)$/.test(error.message)
              ? error.message
              : "Metadata provider unavailable.";
        }
      }
    }
    if (!lookup && pendingAnswer && pendingAnswer !== "comic") {
      const pendingContext = (
        await this.state.pool.query("select context from conversations where actor=$1", [actor])
      ).rows[0]?.context as Context | undefined;
      const pendingTitle = pendingContext?.pendingComic?.title;
      if (pendingTitle) {
        try {
          const local = await this.state.search(
            this.state.pool as unknown as PoolClient,
            mediaLookupText(pendingAnswer, pendingTitle),
          );
          if (!local.length)
            await enrich(
              this.state,
              this.provider(pendingAnswer === "tv" ? "tmdb" : pendingAnswer),
              pendingTitle,
            );
        } catch (error) {
          pendingMediaError =
            error instanceof Error && /^(METRON_CONFIG|TMDB_CONFIG|RATE_LIMIT)$/.test(error.message)
              ? error.message
              : "Metadata provider unavailable.";
        }
      }
    }
    return this.state.tx(async (db) => {
      await db.query("insert into conversations(actor) values($1) on conflict do nothing", [actor]);
      const ctx: Context = (
        await db.query("select context from conversations where actor=$1 for update", [actor])
      ).rows[0].context;
      const prior = await db.query("select reply from messages where actor=$1 and mid=$2", [actor, mid]);
      if (prior.rowCount) return prior.rows[0].reply;
      let result: Reply;
      if (/^\/lookup\b/i.test(raw.trim())) {
        delete ctx.choices;
        delete ctx.choicesAt;
        delete ctx.choicesMid;
        delete ctx.restart;
        if (!found?.length)
          result = {
            text:
              lookupError ??
              (found
                ? lookupLocalOnly
                  ? "No local curated comic match. Metron is not configured, so only local curated comics were searched."
                  : "No matching released titles."
                : "Use /lookup movie, anime, manga, metron or tmdb followed by a title."),
          };
        else
          result = await this.interpret(
            db,
            actor,
            ctx,
            "",
            storage,
            (
              await db.query<{ data: Title }>(
                "select data from titles where id=any($1::text[]) order by array_position($1::text[],id)",
                [found],
              )
            ).rows.map((r) => r.data),
            mid,
          );
      } else result = await this.interpret(db, actor, ctx, raw.trim(), storage, undefined, mid);
      if (lookupError && found?.length) result.text += `\n${lookupError}`;
      if (movieError) result.text += `\n${movieError}`;
      if (mangaError) result.text += `\n${mangaError}`;
      if (pendingMediaError) result.text += `\n${pendingMediaError}`;
      await promoteIntakeQuestion(db, actor, !!ctx.choices?.length || !!ctx.pendingMediaChoice);
      await db.query("update conversations set context=$1 where actor=$2", [ctx, actor]);
      await db.query("insert into messages values($1,$2,$3)", [actor, mid, result]);
      return result;
    });
  }
  private async effectiveMovieRequest(
    db: PoolClient,
    actor: string,
    text: string,
    movie: MovieIntent | undefined,
  ) {
    if (!movie || !isLocalWebActor(actor)) return movie;
    if (
      hasLeadingMediaCue(text) &&
      !/\b(?:movie|film|flick|pel[ií]cula|peli|filme)\b/i.test(text)
    )
      return undefined;
    if (!bareYearMovieOnly(text, movie)) return movie;
    const hits = await this.state.search(db, text);
    return hits.length &&
      hits.every((entry) => !entry.retired && (entry.kind === "manga" || entry.kind === "anime"))
      ? undefined
      : movie;
  }
  private async askMediaChoice(
    db: PoolClient,
    actor: string,
    ctx: Context,
    options: {
      text: string;
      titleQuery: string;
      collision: NonNullable<ReturnType<typeof findMangaAnimeCollision>>;
      year?: number;
      unit?: string;
      qualifier?: string;
      mid?: string;
    },
  ): Promise<Reply> {
    delete ctx.choices;
    delete ctx.choicesAt;
    delete ctx.choicesMid;
    delete ctx.restart;
    delete ctx.pendingComic;
    await holdIntakeQuestions(db, actor);
    ctx.pendingMediaChoice = {
      raw: options.text.trim(),
      title: options.collision.name,
      ...(options.year !== undefined ? { year: options.year } : {}),
      ...(options.unit ? { unit: options.unit } : {}),
      ...(options.qualifier ? { qualifier: options.qualifier } : {}),
      at: new Date().toISOString(),
      ...(options.mid ? { mid: options.mid } : {}),
    };
    return { text: mediaChoiceQuestion(ctx.pendingMediaChoice.title) };
  }
  private async prepareMediaChoice(
    db: PoolClient,
    actor: string,
    ctx: Context,
    input: {
      text: string;
      clean: string;
      mid?: string;
      unit?: string;
      qualifier?: string;
    },
  ): Promise<{ reply?: Reply; items?: Title[]; kind?: MediaChoiceKind } | undefined> {
    const { text, clean, mid, unit, qualifier } = input;
    const rawTitleQuery =
      clean.replace(/\s+(?:18|19|20)\d{2}\s*$/, "").trim() || clean;
    let query = clean;
    let items = await this.state.search(db, clean);
    let titleWordFallback = false;
    if (hasNonAnimeMangaMediaWords(clean) || hasNonAnimeMangaMediaWords(text)) {
      // A title such as "Comic Party" contains a media word that parse() would
      // otherwise use as an explicit kind filter. Use the unfiltered catalog
      // search only when every non-anime/manga media word in the message is
      // actually part of a matched title name or alias.
      const rawQueries = [
        rawTitleQuery,
        ...mediaTitleQueryCandidates(clean),
      ].filter((value, index, all) => value && all.indexOf(value) === index);
      for (const rawQuery of rawQueries) {
        const unfiltered = await this.state.search(db, clean, {
          kind: null,
          query: rawQuery,
        });
        if (
          !unfiltered.length ||
          !unfiltered.some(
            (entry) => !entry.retired && (entry.kind === "manga" || entry.kind === "anime"),
          ) ||
          hasUnaccountedNonAnimeMangaMediaWords(text, unfiltered)
        )
          continue;
        items = unfiltered;
        query = rawQuery;
        titleWordFallback = true;
        break;
      }
    }
    let signals = mediaSignals(text, items);
    const quick = hasMediaChoiceTokens(clean) || hasMediaChoiceTokens(text);
    const explicitSignals = signals.explicitManga || signals.explicitAnime;
    const cueOnly = !explicitSignals && signals.kind !== undefined;
    const appropriateItems =
      items.length === 0 ||
      items.some((entry) => !entry.retired && (entry.kind === "manga" || entry.kind === "anime"));
    const needsVariants =
      signals.conflicted ||
      (cueOnly &&
        !items.some((entry) => entry.kind === signals.kind) &&
        appropriateItems);
    if (quick && needsVariants) {
      for (const candidate of mediaTitleQueryCandidates(clean)) {
        if (candidate === clean) continue;
        const alt = await this.state.search(db, candidate);
        if (!alt.length) continue;
        const altSignals = mediaSignals(text, alt);
        if (!items.length || altSignals.kind || altSignals.conflicted) {
          items = alt;
          query = candidate;
          signals = altSignals;
          if (altSignals.kind || altSignals.conflicted) break;
        }
      }
    }
    const parsed = parse(query || clean);
    const year = parsed.year ?? parse(clean).year;
    const titleQuery = titleWordFallback ? rawTitleQuery : parsed.query || query || clean;
    if (!titleQuery) return undefined;
    const collision = findMangaAnimeCollision(items, {
      ...(year !== undefined ? { year } : {}),
      query: titleQuery,
    });
    if (
      !signals.explicitManga &&
      !signals.explicitAnime &&
      (signals.readCue || signals.watchCue) &&
      !items.some((entry) => !entry.retired && (entry.kind === "manga" || entry.kind === "anime"))
    )
      return undefined;
    const choiceExtras = {
      ...(year !== undefined ? { year } : {}),
      ...(unit ? { unit } : {}),
      ...(qualifier ? { qualifier } : {}),
      mid,
    };
    if (signals.conflicted) {
      if (!collision) return undefined;
      return {
        reply: await this.askMediaChoice(db, actor, ctx, {
          text,
          titleQuery,
          collision,
          ...choiceExtras,
        }),
      };
    }
    if (signals.kind) {
      const kind = signals.kind;
      const matched = items.filter(
        (entry) =>
          !entry.retired &&
          entry.kind === kind &&
          (year === undefined || entry.year === year),
      );
      delete ctx.pendingMediaChoice;
      return { items: matched, kind };
    }
    if (collision) {
      return {
        reply: await this.askMediaChoice(db, actor, ctx, {
          text,
          titleQuery,
          collision,
          ...choiceExtras,
        }),
      };
    }
    return undefined;
  }
  private async interpret(
    db: PoolClient,
    actor: string,
    ctx: Context,
    text: string,
    storage?: string,
    selected?: Title[],
    mid?: string,
    resolvedMedia?: { kind: MediaChoiceKind; title: string; year?: number },
  ): Promise<Reply> {
    if (/^\/(?:un)?follow(?:\s|$)/i.test(text)) return this.monitorBook(db, actor, text);
    if (command.test(text)) return { text: await control(db, actor, text) };
    const explicitRequest = requestLead.test(text.trim());
    if (!explicitRequest && /^\/?(?:start|help|ayuda)[.!?]*$/i.test(text.trim()))
      return { text: startHelp };
    if (!explicitRequest && /^(?:hi|hello|hey|hola)[.!?]*$/i.test(text.trim()))
      return {
        text: "Hi. Send Download <title> to request something, or /help for commands.",
      };
    if (!explicitRequest && /^(?:thanks|thank you|gracias)[.!?]*$/i.test(text.trim()))
      return {
        text: "You're welcome. Send Download <title> whenever you want something else.",
      };
    if (
      !explicitRequest &&
      /^\/?(?:status|what(?:'s| is|s)? downloading\??)$/i.test(text.trim())
    ) {
      const rows = (
        await db.query(
          "select distinct t.data->>'name' name,a.season,a.unit,a.state from assets a join titles t on a.title=t.id join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units) where r.actor=$1 order by name,a.season,a.unit limit 30",
          [actor],
        )
      ).rows;
      const lines = rows.map((x) => [x.name, "S" + x.season, "#" + x.unit, x.state].join(" "));
      const pending = await activeComicLookups(db, actor);
      if (pending.length || ctx.pendingComic) {
        lines.push("Pending comic lookups:");
        if (pending.length) lines.push(pendingComicListText(pending, {}));
        if (ctx.pendingComic) lines.push(`- ${pendingComicLine(ctx.pendingComic)}`);
        lines.push("Reply cancel <title> to cancel a comic lookup.");
      }
      return { text: lines.join("\n") || "No requests yet." };
    }
    if (!explicitRequest && storageQuestion.test(text.trim()))
      return { text: storage || "Storage unavailable." };
    if (/^stop following/i.test(text) && ctx.current) {
      await db.query("update follows set enabled=false where actor=$1 and title=$2", [
        actor,
        ctx.current,
      ]);
      delete ctx.choices;
      delete ctx.choicesAt;
      delete ctx.choicesMid;
      return { text: "Stopped monitoring." };
    }
    if (!explicitRequest && isCancellation(text)) {
      const current = await currentQuestion(db, actor, ctx);
      const pendingCurrent = await pendingComicCurrent(db, actor, ctx);
      const mediaAt = ctx.pendingMediaChoice ? Date.parse(ctx.pendingMediaChoice.at) : 0;
      const comicAt = ctx.pendingComic ? Date.parse(ctx.pendingComic.at) : 0;
      if (
        isLocalWebActor(actor) &&
        current?.kind === "media" &&
        ctx.pendingMediaChoice &&
        (!pendingCurrent || mediaAt >= comicAt)
      ) {
        const pending = ctx.pendingMediaChoice;
        delete ctx.pendingMediaChoice;
        return {
          text: `Cancelled the request for "${pending.title}". Nothing was downloaded.`,
        };
      }
      if (ctx.pendingComic && !pendingCurrent) delete ctx.pendingComic;
      if (pendingCurrent && ctx.pendingComic) {
        const pending = ctx.pendingComic;
        delete ctx.pendingComic;
        return {
          text: `Cancelled the comic request for "${pending.title}". Nothing was downloaded.`,
        };
      }
      delete ctx.restart;
      if (current?.kind === "intake")
        return { text: await cancelIntakeQuestion(db, actor, current.intakeId) };
      const offers = ctx.choices ?? [];
      delete ctx.choices;
      delete ctx.choicesAt;
      delete ctx.choicesMid;
      await cancelMangaIntent(db, actor, offers);
      if (current?.kind === "catalog" || offers.length) return { text: "Selection cleared." };
      const pending = await activeComicLookups(db, actor);
      if (pending.length)
        return {
          text:
            "You have pending comic lookups:\n" +
            pendingComicListText(pending, ctx) +
            "\nReply cancel <title> to cancel one.",
        };
      return { text: "Nothing to cancel." };
    }
    if (!explicitRequest) {
      const targeted = text.trim().match(/^(?:cancel|cancelar)\s+(.+)$/i);
      if (targeted) {
        const rawTarget = targeted[1]!.trim().replace(/^["'“”]+|["'“”]+$/g, "");
        const targetTitle = stripMediaWords(
          rawTarget
            .replace(/#.*$/i, "")
            .replace(/\s+(?:issues?|no\.?)\s*\d.*$/i, ""),
        ).trim();
        const lookups = await activeComicLookups(db, actor);
        const matches = lookups.filter(
          (row) =>
            normalize(targetTitle) === row.normalized ||
            titleLookupKey(targetTitle) === titleLookupKey(row.title_text),
        );
        let cancelledPending: string | undefined;
        if (
          ctx.pendingComic &&
          (normalize(targetTitle) === normalize(ctx.pendingComic.title) ||
            titleLookupKey(targetTitle) === titleLookupKey(ctx.pendingComic.title))
        ) {
          cancelledPending = ctx.pendingComic.title;
          delete ctx.pendingComic;
        }
        let cancelledMedia: string | undefined;
        if (isLocalWebActor(actor) && ctx.pendingMediaChoice) {
          const pendingMedia = ctx.pendingMediaChoice;
          const targetYear = rawTarget.match(/\b((?:18|19|20)\d{2})\b/)?.[1];
          const yearCompatible =
            targetYear === undefined ||
            pendingMedia.year === undefined ||
            Number(targetYear) === pendingMedia.year;
          const mediaCandidates = [
            rawTarget,
            targetTitle,
            rawTarget.replace(/\s+(?:18|19|20)\d{2}\s*$/, "").trim(),
            targetTitle.replace(/\s+(?:18|19|20)\d{2}\s*$/, "").trim(),
          ].filter(Boolean);
          const mediaMatches =
            yearCompatible &&
            mediaCandidates.some(
              (candidate) =>
                normalize(candidate) === normalize(pendingMedia.title) ||
                titleLookupKey(candidate) === titleLookupKey(pendingMedia.title),
            );
          if (mediaMatches) {
            cancelledMedia = pendingMedia.title;
            delete ctx.pendingMediaChoice;
          }
        }
        if (!matches.length && !cancelledPending && !cancelledMedia) {
          const pending = await activeComicLookups(db, actor);
          return {
            text: pending.length
              ? `No pending comic lookup matches "${rawTarget}". Pending:\n${pendingComicListText(pending, ctx)}\nReply cancel <title> to cancel one.`
              : `No pending comic lookup matches "${rawTarget}".`,
          };
        }
        const messages: string[] = [];
        for (const match of matches)
          messages.push(await cancelIntakeQuestion(db, actor, Number(match.id)));
        if (cancelledPending)
          messages.push(
            `Cancelled the comic request for "${cancelledPending}". Nothing was downloaded.`,
          );
        if (cancelledMedia)
          messages.push(
            `Cancelled the request for "${cancelledMedia}". Nothing was downloaded.`,
          );
        return { text: messages.join("\n") };
      }
    }
    const activeMediaQuestion =
      isLocalWebActor(actor) && ctx.pendingMediaChoice
        ? (await currentQuestion(db, actor, ctx))?.kind === "media"
        : false;
    if (activeMediaQuestion && !explicitRequest && ctx.pendingMediaChoice) {
      const pending = ctx.pendingMediaChoice;
      const kind = compactMediaAnswer(stripPolite(text));
      if (kind) {
        delete ctx.pendingMediaChoice;
        const lookupText = mediaFollowUpText({
          title: pending.title,
          kind,
          ...(pending.year !== undefined ? { year: pending.year } : {}),
          ...(pending.unit ? { unit: pending.unit } : {}),
          ...(pending.qualifier ? { qualifier: pending.qualifier } : {}),
        });
        return await this.interpret(
          db,
          actor,
          ctx,
          lookupText,
          storage,
          undefined,
          mid,
          {
            kind,
            title: pending.title,
            ...(pending.year !== undefined ? { year: pending.year } : {}),
          },
        );
      }
    }
    if (!activeMediaQuestion) {
      if (ctx.pendingComic && !(await pendingComicCurrent(db, actor, ctx))) delete ctx.pendingComic;
      if (ctx.pendingComic) {
        const pending = ctx.pendingComic;
        const answer = stripPolite(text);
        const kind = mediaAnswerKind(answer);
        if (kind === "comic") {
          delete ctx.pendingComic;
          return await this.startComicIntake(db, actor, pending.raw, pending.title, pending.hint);
        }
        if (kind) {
          delete ctx.pendingComic;
          return await this.interpret(
            db,
            actor,
            ctx,
            mediaLookupText(kind, pending.title),
            storage,
            undefined,
            mid,
          );
        }
        delete ctx.pendingComic;
      }
    }
    const yearChoice = text.match(/^(?:yes|confirm)?\s*(\d+)?\s*((?:18|19|20)\d{2})$/i);
    if (yearChoice) {
      const current = await currentQuestion(db, actor, ctx);
      if (current?.kind === "intake") {
        const intake = await answerIntakeQuestion(db, actor, yearChoice[1], Number(yearChoice[2]));
        if (intake) return intake;
      }
    }
    const confirmation = explicitRequest ? undefined : parseConfirmation(text);
    if (confirmation) {
      const current = await currentQuestion(db, actor, ctx);
      if (current?.kind === "intake") {
        const intake = await answerIntakeQuestion(db, actor, confirmation.number);
        if (intake) return intake;
      }
      if (current?.kind === "media" && ctx.pendingMediaChoice)
        return { text: mediaChoiceQuestion(ctx.pendingMediaChoice.title) };
      if (ctx.restart) {
        if (confirmation.number !== undefined)
          return { text: "Reply yes to start it again, or cancel." };
        const offer = ctx.restart;
        delete ctx.restart;
        return this.restart(db, actor, offer);
      }
      if (current?.kind !== "catalog")
        return { text: "Choose a listed number or start a new search." };
      const pick = confirmation.number || (ctx.choices?.length === 1 ? "1" : "0");
      const offer = ctx.choices?.[Number(pick) - 1];
      if (!offer) return { text: "Choose a listed number or start a new search." };
      delete ctx.choices;
      delete ctx.choicesAt;
      delete ctx.choicesMid;
      ctx.current = offer.id;
      ctx.season = offer.season;
      if (offer.preference) ctx.preference = { ...ctx.preference, ...offer.preference };
      else delete ctx.preference;
      return this.accept(db, actor, offer, ctx);
    }
    if (explicitRequest && ctx.pendingMediaChoice) delete ctx.pendingMediaChoice;
    const hadOffer = !!ctx.choices?.length || !!ctx.restart;
    const next = /\bnext season\b/i.test(text);
    const more =
      /^(?:i liked it[,!]?\s*)?(?:(?:download|get)\s+)?(?:the rest|more|continue|complete(?: the (?:series|season|run))?|finish(?: the (?:season|series))?)[.!]?$/i.test(
        text,
      );
    const explicit = text.match(/\b(?:season\s+(\d+)|(first|second|third) season)\b/i);
    const one = text.match(/\b(?:issue|chapter|ch\.?|episode|volume|vol\.?)\s*#?(\d+)\b/i);
    const rawQualifier = text.match(
      /(?:^|\s+)(?:(?:future|new)[\s-]+(?:chapters?|releases?)\s+only|future[\s-]+only|only\s+(?:future|new)\s+(?:chapters?|releases?)|future\s+chapters?|(?:latest|newest|most[\s-]+recent)(?:\s+(?:chapter|release))?|sample|first\s+(?:three|3)\s+chapters?|three[\s-]+chapters?\s+sample)\s*[.!]?$/i,
    );
    const qualifierBase = rawQualifier ? text.slice(0, rawQualifier.index).trim() : text;
    const qualifierCommandOnly =
      qualifierBase.replace(/^(?:download|get)\s+(?:the\s*)?/i, "").trim() === "";
    const qualifier =
      rawQualifier && (!qualifierCommandOnly || rawQualifier.index === 0) ? rawQualifier : undefined;
    const baseText = qualifier ? qualifierBase : text;
    const defaultSeason = explicit
      ? Number(explicit[1] || ["", "first", "second", "third"].indexOf(explicit[2].toLowerCase()))
      : next
        ? (ctx.season ?? 1) + 1
        : more || one || qualifier
          ? (ctx.season ?? 1)
          : 1;
    const movie = await this.effectiveMovieRequest(db, actor, text, interpretMovieRequest(text));
    const preference = moviePreference(movie);
    const clean = movie
      ? movie.local
      : baseText
          .replace(explicit?.[0] ?? "", "")
          .replace(one?.[0] ?? "", "")
          .replace(/^(?:download|get)\s+(?:the\s*)?/i, "")
          .trim();
    const contextual = next || more || ((explicit || one || qualifier) && !clean);
    const shortReply =
      !explicitRequest &&
      !next &&
      !more &&
      !explicit &&
      !one &&
      !qualifier &&
      text.trim().length <= 40 &&
      text.trim().split(/\s+/).filter(Boolean).length <= 4;
    const natural = !selected ? analyzeComicRequest(text) : undefined;
    let mediaDecision:
      | { reply?: Reply; items?: Title[]; kind?: MediaChoiceKind }
      | undefined;
    const skipMediaChoice =
      !isLocalWebActor(actor) ||
      !!selected ||
      contextual ||
      !clean ||
      !!movie ||
      next ||
      more ||
      !!explicit ||
      !!resolvedMedia ||
      !!natural?.signals.queue ||
      !!natural?.signals.issue;
    if (!skipMediaChoice) {
      mediaDecision = await this.prepareMediaChoice(db, actor, ctx, {
        text,
        clean,
        mid,
        ...(one?.[0] ? { unit: one[0] } : {}),
        ...(rawQualifier?.[0] ? { qualifier: rawQualifier[0].trim() } : {}),
      });
      if (mediaDecision?.reply) return mediaDecision.reply;
    }
    if (
      natural?.ambiguous &&
      !selected &&
      !contextual &&
      !mediaDecision?.kind &&
      !ctx.pendingMediaChoice
    ) {
      delete ctx.choices;
      delete ctx.choicesAt;
      delete ctx.choicesMid;
      delete ctx.restart;
      delete ctx.pendingMediaChoice;
      const hint = await this.interpretTitle(natural.title || text);
      ctx.pendingComic = {
        raw: text.trim(),
        title: natural.title,
        ...(natural.creator ? { creator: natural.creator } : {}),
        ...(natural.publisher ? { publisher: natural.publisher } : {}),
        ...(hint && normalize(hint) !== normalize(natural.title || text) ? { hint } : {}),
        at: new Date().toISOString(),
      };
      return { text: comicClarification(natural, hint) };
    }
    if (
      !selected &&
      !contextual &&
      clean &&
      natural?.clear &&
      (natural.signals.comicWord || natural.signals.queue) &&
      (!natural.signals.requestVerb ||
        natural.signals.queue ||
        /#\s*\d|\bissues?\b/i.test(text))
    ) {
      delete ctx.pendingMediaChoice;
      return await this.startComicIntake(db, actor, text);
    }
    let items =
      selected ??
      (contextual
        ? ctx.current
          ? [await title(db, ctx.current)]
          : []
        : mediaDecision?.items !== undefined
          ? mediaDecision.items
          : resolvedMedia
            ? await this.state.search(db, clean, {
                kind: resolvedMedia.kind,
                query: resolvedMedia.title,
              })
            : await this.state.search(db, clean));
    let suggestion: string | undefined;
    if (!items.length && !selected && !contextual && clean) {
      const hint = await this.interpretTitle(clean);
      if (hint) {
        suggestion = hint;
        const parsed = parse(clean);
        const retry = [
          hint,
          parsed.kind ? kindQuery[parsed.kind] : "",
          parsed.year !== undefined ? String(parsed.year) : "",
        ]
          .filter(Boolean)
          .join(" ");
        items = await this.state.search(db, retry);
      }
    }
    if (
      !items.length &&
      !selected &&
      !contextual &&
      clean &&
      natural?.clear
    ) {
      // Any valid explicit comic intake (title alone included) starts discovery,
      // but only a successful insert may claim it.
      delete ctx.pendingMediaChoice;
      return await this.startComicIntake(db, actor, text);
    }
    if (!items.length && !selected && !contextual && natural?.kind === "manga" && natural.title) {
      delete ctx.choices;
      delete ctx.choicesAt;
      delete ctx.choicesMid;
      delete ctx.restart;
      delete ctx.pendingMediaChoice;
      ctx.pendingComic = {
        raw: text.trim(),
        title: natural.title,
        at: new Date().toISOString(),
      };
      return {
        text: `No reliable match in manga for "${natural.title}". Reply comic to search comics for it, or cancel. You can also try /lookup manga or /lookup anime with another title.`,
      };
    }
    if (!items.length) {
      if (hadOffer && shortReply && !natural?.candidate)
        return {
          text: ctx.restart
            ? "Reply yes to start it again, or cancel."
            : "I didn't understand that. Reply yes or a number to confirm, or cancel.",
        };
      delete ctx.choices;
      delete ctx.choicesAt;
      delete ctx.choicesMid;
      delete ctx.restart;
      return {
        text: contextual
          ? "Confirm a title first."
          : suggestion
            ? `No reliable match. Did you mean "${suggestion}"? Include a year or media type, or try /lookup movie, /lookup manga or /lookup anime followed by the title.`
            : "No reliable match. Include a year or media type, or try /lookup movie, /lookup manga or /lookup anime followed by the title.",
      };
    }
    delete ctx.choices;
    delete ctx.choicesAt;
    delete ctx.choicesMid;
    delete ctx.restart;
    delete ctx.pendingMediaChoice;
    const choices: Offer[] = [],
      lines: string[] = [];
    let unresolvedLatest: Title | undefined;
    let unresolvedSeries: Title | undefined;
    let invalidManga: { title: Title; text: string } | undefined;
    for (const t of items) {
      if (t.retired) continue;
      const season = !explicit && !next && ctx.current !== t.id ? 1 : defaultSeason;
      if (season < 1 || season > 200 || ((explicit || next) && !t.seasons)) continue;
      if (
        one &&
        !(
          (/^episode/i.test(one[0]) && ["tv", "anime"].includes(t.kind)) ||
          (/^issue/i.test(one[0]) && t.kind === "comic") ||
          (/^(?:chapter|ch|volume|vol)/i.test(one[0]) && t.kind === "manga")
        )
      )
        continue;
      let units: number[];
      let follow: boolean;
      let manga: MangaIntent | undefined;
      let truncatedTotal: number | undefined;
      if (t.kind === "manga") {
        const intentText = mangaTextWithoutTitle(text, t);
        const parsedIntent = parseMangaIntentDetailed(
          isLocalWebActor(actor) ? normalizeVolumeUnits(intentText) : intentText,
        );
        if (parsedIntent.error) {
          invalidManga = { title: t, text: parsedIntent.error };
          continue;
        }
        const intent = parsedIntent.intent as MangaIntent;
        const publication = mangaPublication(t);
        if (intent.scope === "chapter") {
          const chapter = intent.chapter as number;
          if (publication && chapter > publication.through) {
            invalidManga = {
              title: t,
              text:
                "Chapter " +
                chapter +
                " is beyond the verified publication endpoint " +
                publication.through +
                ". Nothing was queued.",
            };
            continue;
          }
        }
        if (intent.scope === "latest" && !publication) {
          await persistMangaIntent(db, actor, t.id, season, intent);
          unresolvedLatest = t;
          continue;
        }
        if (intent.scope === "series" && !publication && !t.finished) {
          // Preserve the unresolved series intent instead of silently sampling.
          await persistMangaIntent(db, actor, t.id, season, intent);
          unresolvedSeries = t;
          continue;
        }
        // Persist the manga request scope before any sample or collection
        // expansion so replay/restart and downstream acquisition can distinguish
        // series, explicit chapter, sample, latest and future-only intent.
        await persistMangaIntent(db, actor, t.id, season, intent);
        manga = intent;
        if (intent.scope === "future") {
          units = [];
          follow = true;
        } else if (intent.scope === "sample") {
          units = sample(t, season, false);
          follow = false;
        } else if (intent.scope === "chapter") {
          units = [intent.chapter as number];
          follow = false;
        } else if (intent.scope === "latest") {
          units = [(publication as { through: number }).through];
          follow = false;
        } else if (publication) {
          const last = Math.min(publication.through, MANGA_COLLECTION_LIMIT);
          units = Array.from({ length: last }, (_, index) => index + 1);
          follow =
            publication.finished === false &&
            !["finished", "cancelled"].includes(titleBookStatus(t));
          if (publication.through > last) truncatedTotal = publication.through;
        } else if (t.finished) {
          units = sample(t, season, true);
          follow = false;
        } else {
          units = [];
          follow = false;
        }
      } else {
        const all = sample(t, season, !!(next || explicit || more || one));
        units =
          one &&
          !t.seasons &&
          t.released === undefined &&
          Number(one[1]) >= 1 &&
          Number(one[1]) <= 100000
            ? [Number(one[1])]
            : one
              ? all.filter((n) => n === Number(one[1]))
              : all;
        follow =
          more &&
          !isXkcd(t) &&
          ["comic", "manga", "anime", "tv"].includes(t.kind) &&
          !(
            ["comic", "manga"].includes(t.kind) && ["finished", "cancelled"].includes(titleBookStatus(t))
          );
      }
      if (!units.length && manga?.scope !== "future") continue;
      const fullUnits = t.kind === "comic" ? sample(t, season, true) : [];
      const completeRun =
        t.kind === "comic" &&
        !manga &&
        !one &&
        units.length > 0 &&
        (more ||
          next ||
          (units.length === fullUnits.length && units.length > sample(t, season, false).length));
      choices.push({
        id: t.id,
        season,
        units,
        follow,
        ...(completeRun ? { complete: true } : {}),
        ...(manga ? { manga } : {}),
        ...(preference ? { preference } : {}),
      });
      lines.push(
        choices.length +
          ". " +
          label(t) +
          (t.seasons ? " S" + season : "") +
          (manga?.scope === "future"
            ? " future chapters only"
            : " #" +
              units[0] +
              (units.length > 1 ? "–" + units.at(-1) : "") +
              (truncatedTotal ? " of " + truncatedTotal + " (truncated)" : "")) +
          (follow ? " + monitor" : "") +
          (isXkcd(t)
            ? " · xkcd.com download (4-issue sampler, CC BY-NC)"
            : t.generated
              ? " · generated sample"
              : " · search for sources") +
          preferenceNotes(preference),
      );
    }
    if (!choices.length)
      return {
        text: invalidManga
          ? label(invalidManga.title) + " · " + invalidManga.text
          : unresolvedLatest
            ? label(unresolvedLatest) +
              " latest chapter is unresolved; no independently verified publication endpoint is available. Nothing was queued."
            : unresolvedSeries
              ? label(unresolvedSeries) +
                " publication endpoint is unresolved; series intent preserved and no sample was queued."
              : "No matching released units. Check the season or issue.",
      };
    await holdIntakeQuestions(db, actor);
    ctx.choices = choices;
    ctx.choicesAt = new Date().toISOString();
    if (mid) ctx.choicesMid = mid;
    else delete ctx.choicesMid;
    return {
      text:
        lines.join("\n") +
        "\nReply " +
        (choices.length === 1 ? "yes" : "with a number") +
        " to confirm, or cancel.",
    };
  }
  private async monitorBook(db: PoolClient, actor: string, text: string): Promise<Reply> {
    const tokens = text.trim().split(/\s+/);
    const op = tokens[0].toLowerCase();
    const follow = op === "/follow";
    let complete = false;
    let id = tokens[1] ?? "";
    if (follow && tokens.length === 3 && /^complete$/i.test(tokens[1])) {
      complete = true;
      id = tokens[2];
    } else if (follow && tokens.length === 3 && /^complete$/i.test(tokens[2])) {
      complete = true;
    } else if (tokens.length !== 2) {
      return { text: "Use /follow <request-id> [complete] or /unfollow <request-id>." };
    }
    if (!/^[a-f0-9-]{8,36}$/i.test(id)) return { text: "Use a confirmed request ID from /searches." };
    const found = await db.query(
      "select r.id,r.title,r.season,r.units,t.data from requests r join titles t on t.id=r.title where r.actor=$1 and r.id::text like $2 order by r.created limit 2",
      [actor, id.toLowerCase() + "%"],
    );
    if (found.rowCount !== 1)
      return {
        text:
          found.rowCount && found.rowCount > 1
            ? "Request ID is ambiguous. Use a longer ID from /searches."
            : "No matching confirmed request. Use /searches for your request ID.",
      };
    const row = found.rows[0];
    const t: Title = row.data;
    if (!["comic", "manga"].includes(t.kind))
      return { text: "Following is only available for confirmed manga or comic requests." };
    const key = [actor, row.title, row.season];
    if (!follow) {
      await db.query(
        "update follows set enabled=false,checked=now() where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query(
        "insert into book_monitors(actor,title,season,state,checked) values($1,$2,$3,'stopped',now()) on conflict(actor,title,season) do update set state='stopped',complete=false,auto_acquire=false,checked=now(),error=null",
        key,
      );
      return { text: "Stopped monitoring. " + label(t) };
    }
    const season = Number(row.season);
    const status = titleBookStatus(t);
    if (status === "finished") {
      if (!complete) {
        return {
          text:
            label(t) +
            " is finished. Use /follow " +
            String(row.id).slice(0, 8) +
            " complete to request all known units.",
        };
      }
      const scheduled = await scheduleUnits(db, t, actor, season, sample(t, season, true), false, true);
      const annualNote = await requiredAnnualNote(db, t, true);
      await db.query(
        "update follows set enabled=false,checked=now() where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,checked) values($1,$2,$3,'finished',$4,false,now()) on conflict(actor,title,season) do update set state='finished',seen=excluded.seen,complete=false,checked=now(),error=null",
        [...key, scheduled.units],
      );
      await db.query("update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3", [
        ...key,
        "finished",
      ]);
      return {
        ...(scheduled.request ? { request: scheduled.request } : {}),
        text:
          (scheduled.units.length ? "Complete request queued. " : "Already requested. ") +
          label(t) +
          " is finished; monitoring is not needed." +
          annualNote,
      };
    }
    if (status === "cancelled") {
      await db.query(
        "update follows set enabled=false,checked=now() where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query(
        "insert into book_monitors(actor,title,season,state,checked) values($1,$2,$3,'stopped',now()) on conflict(actor,title,season) do update set state='stopped',complete=false,auto_acquire=false,checked=now(),error=null",
        key,
      );
      await db.query("update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3", [
        ...key,
        "cancelled",
      ]);
      return { text: label(t) + " is cancelled; monitoring is not needed." };
    }
    const statusNote =
      status === "hiatus"
        ? " Status: hiatus; not finished, monitoring continues."
        : status === "unknown"
          ? " Status: unknown; completion is not assumed."
          : "";
    return this.followBookMonitor(db, actor, t, season, statusNote, complete);
  }
  private async followBookMonitor(
    db: PoolClient,
    actor: string,
    t: Title,
    season: number,
    statusNote: string,
    complete = false,
  ): Promise<Reply> {
    const key = [actor, t.id, season];
    const status = titleBookStatus(t);
    await db.query(
      "insert into follows(actor,title,season) values($1,$2,$3) on conflict do nothing",
      key,
    );
    const current = (
      await db.query(
        "select enabled,requested,downloaded from follows where actor=$1 and title=$2 and season=$3 for update",
        key,
      )
    ).rows[0];
    const monitor = (
      await db.query(
        "select state,auto_acquire from book_monitors where actor=$1 and title=$2 and season=$3 for update",
        key,
      )
    ).rows[0];
    const catalog = knownBookBaseline(t);
    const baseline = catalog
      ? [
          ...new Set([
            ...catalog,
            ...((current?.requested as number[] | null) ?? []).map(Number),
            ...((current?.downloaded as number[] | null) ?? []).map(Number),
          ]),
        ].sort((a, b) => a - b)
      : [];
    const state = catalog ? "active" : "pending";
    if (complete) {
      const scheduled = await scheduleUnits(db, t, actor, season, sample(t, season, true), true, true);
      const annualNote = await requiredAnnualNote(db, t, true);
      await db.query(
        "update follows set enabled=true,checked=null where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,checked) values($1,$2,$3,$4,$5,true,true,null) on conflict(actor,title,season) do update set state=case when book_monitors.state in ('pending','active') then book_monitors.state else excluded.state end,seen=case when book_monitors.state in ('pending','active') then book_monitors.seen else excluded.seen end,complete=true,auto_acquire=true,checked=null,error=null",
        [...key, state, baseline],
      );
      await db.query("update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3", [
        ...key,
        status,
      ]);
      return {
        ...(scheduled.request ? { request: scheduled.request } : {}),
        text:
          (scheduled.units.length ? "Complete request queued. " : "Already requested. ") +
          "Monitoring enabled. Following " +
          label(t) +
          "." +
          statusNote +
          annualNote,
      };
    }
    if (current?.enabled && (monitor?.state === "active" || monitor?.state === "pending")) {
      if (monitor.auto_acquire) {
        return { text: "Already following " + label(t) + "." + statusNote };
      }
      await db.query(
        "update follows set enabled=true,checked=null where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query(
        "update book_monitors set auto_acquire=true,checked=null,error=null where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query("update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3", [
        ...key,
        status,
      ]);
      return { text: "Monitoring enabled. Following " + label(t) + "." + statusNote };
    }
    await db.query(
      "update follows set enabled=true,checked=null where actor=$1 and title=$2 and season=$3",
      key,
    );
    await db.query(
      "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,checked,pack_state) values($1,$2,$3,$4,$5,false,true,null,$6::jsonb) on conflict(actor,title,season) do update set state=excluded.state,seen=excluded.seen,complete=false,auto_acquire=true,checked=null,error=null,pack_state=case when book_monitors.pack_state='{}'::jsonb then excluded.pack_state else book_monitors.pack_state end",
      [...key, state, baseline, JSON.stringify({ mode: "follow" })],
    );
    await db.query("update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3", [
      ...key,
      status,
    ]);
    return { text: "Monitoring enabled. Following " + label(t) + "." + statusNote };
  }
  private async restart(db: PoolClient, actor: string, offer: RestartOffer): Promise<Reply> {
    const found = await db.query(
      "select r.id,r.actor,r.auto_approve,r.auto_approve_basis,r.comic_intake,r.season,r.units,t.data from requests r join titles t on t.id=r.title join searches s on s.request=r.id where r.id=$1 and r.actor=$2 and (s.phase in ('cancelled','expired') or s.expires<=now()) for update of s",
      [offer.request, actor],
    );
    const row = found.rows[0] as
      | {
          id: string;
          actor: string;
          auto_approve: boolean;
          auto_approve_basis: string | null;
          comic_intake: string | number | null;
          season: number;
          units: number[];
          data: Title;
        }
      | undefined;
    if (!row) return { text: "That request is no longer available to restart. Start a new search." };
    const updated = await db.query(
      "update searches set phase='searching',due=now(),changed=now(),revision=revision+1,summary='Search restarted.',expires=case when expires<=now() then now()+interval '30 days' else expires end where request=$1 and (phase in ('cancelled','expired') or expires<=now()) returning request",
      [offer.request],
    );
    if (!updated.rowCount)
      return { text: "That request is no longer available to restart. Start a new search." };
    await db.query(
      "delete from content_rejections where request=$1 or (title_id=(select title from requests where id=$1) and season=(select season from requests where id=$1))",
      [offer.request],
    );
    const restore = await this.restartAutoApprove(db, actor, row);
    await db.query(
      restore
        ? "update requests set auto_approve=true where id=$1"
        : "update requests set auto_approve=false,auto_approve_basis=null where id=$1",
      [offer.request],
    );
    await db.query(
      "insert into search_log(request,code,detail) values($1,'RESTART',$2)",
      [
        offer.request,
        restore
          ? "Search restarted from chat; automatic start restored for exact matches."
          : "Search restarted from chat; approval will be needed.",
      ],
    );
    return {
      request: offer.request,
      text:
        label(row.data) +
        " · searching again · " +
        (restore
          ? "automatic start restored for exact matches."
          : "approval will be needed before download."),
    };
  }
  private async restartAutoApprove(
    db: PoolClient,
    actor: string,
    row: {
      id: string;
      actor: string;
      auto_approve: boolean;
      auto_approve_basis: string | null;
      comic_intake: string | number | null;
      season: number;
      units: number[];
      data: Title;
    },
  ) {
    if (row.actor !== actor || row.data.retired) return false;
    if (!row.comic_intake) return false;
    const intake = (
      await db.query(
        "select id,actor,request,classification,state,expires>now() live from comic_intakes where id=$1",
        [row.comic_intake],
      )
    ).rows[0] as
      | {
          id: string | number;
          actor: string;
          request: string | null;
          classification: string | null;
          state: string;
          live: boolean;
        }
      | undefined;
    if (!intake) return false;
    const basis =
      row.auto_approve_basis === "comic_exact" ||
      (row.auto_approve && intake.classification === "exact");
    if (!basis) return false;
    if (
      intake.actor !== actor ||
      intake.request !== row.id ||
      intake.classification !== "exact" ||
      intake.state !== "ready" ||
      !intake.live
    )
      return false;
    const discovery = (
      await db.query(
        "select provider,name,year,ref from comic_intake_discoveries where intake_id=$1",
        [intake.id],
      )
    ).rows[0] as
      | { provider: string; name: string; year: number | null; ref: string }
      | undefined;
    if (!discovery) return false;
    const listing = parseListingName({
      provider: discovery.provider,
      name: discovery.name,
      ref: discovery.ref,
      ...(discovery.year !== null ? { year: discovery.year } : {}),
    });
    if (!listing || listing.kind === "invalid") return false;
    if (
      listing.year !== row.data.year ||
      normalize(listing.series) !== normalize(row.data.name)
    )
      return false;
    const expected = listingUnits(listing).sort((a, b) => a - b);
    const requested = [...row.units].map(Number).sort((a, b) => a - b);
    if (expected.length !== requested.length || expected.some((unit, i) => unit !== requested[i]))
      return false;
    const rejected = await db.query(
      "select 1 from discoveries where request=$1 and rejected and coalesce(reject_source,'user')='user' limit 1",
      [row.id],
    );
    if (rejected.rowCount) return false;
    const revoked = await db.query(
      "select 1 from discoveries d join titles t on t.id=$2 where d.request=$1 and d.accepted and d.release ? 'grant' and not exists (select 1 from trusted_sources ts where ts.actor=$3 and ts.kind=t.data->>'kind' and ts.identity=(d.release->>'provider')||'/'||(d.release->>'issuer')) limit 1",
      [row.id, row.data.id, actor],
    );
    return !revoked.rowCount;
  }
  async accept(db: PoolClient, actor: string, o: Offer, ctx?: Context): Promise<Reply> {
    const t = await title(db, o.id);
    if (t.retired) return { text: "Catalog updated. Please search again." };
    if (o.manga?.scope === "future") {
      await scheduleUnits(db, t, actor, o.season, [], true);
      await startMangaMonitor(db, actor, t, o.season, "future");
      await confirmMangaIntent(db, actor, t.id, o.season, o.manga);
      return {
        text:
          label(t) +
          " · future chapters only · monitoring enabled; no historical chapters were requested.",
      };
    }
    const stored = o.preference
      ? {
          ...(o.preference.audio ? { audio: o.preference.audio } : {}),
          ...(o.preference.subtitleLanguage ? { subtitles: o.preference.subtitleLanguage } : {}),
        }
      : undefined;
    const scheduled = await scheduleUnits(
      db,
      t,
      actor,
      o.season,
      o.units,
      o.follow,
      false,
      stored && Object.keys(stored).length ? stored : undefined,
    );
    const notes = scheduled.preferences
      ? preferenceNotesFromLanguages(scheduled.preferences)
      : preferenceNotes(o.preference);
    const annualNote = await requiredAnnualNote(db, t, o.complete === true);
    let confirmedRequest: string | undefined;
    if (o.manga) {
      if (
        o.manga.scope === "series" &&
        o.follow &&
        o.units.length &&
        !["finished", "cancelled"].includes(titleBookStatus(t))
      )
        await startMangaMonitor(db, actor, t, o.season, "existing");
      confirmedRequest = await confirmMangaIntent(db, actor, t.id, o.season, o.manga, scheduled.request);
    } else if (
      o.follow &&
      t.kind === "comic" &&
      !["finished", "cancelled"].includes(titleBookStatus(t))
    ) {
      await this.followBookMonitor(db, actor, t, o.season, "");
    }
    const summary = assetSummary(scheduled.assets);
    if (!scheduled.units.length) {
      if (scheduled.installed)
        return {
          text:
            "Already requested. " +
            label(t) +
            " · already in library" +
            (o.follow ? " Monitoring enabled." : "") +
            notes +
            (scheduled.preferenceUpdated ? " · Preference saved." : ""),
        };
      const prior = await db.query(
        "select r.id,s.phase,s.expires<=now() expired from requests r left join searches s on s.request=r.id where r.actor=$1 and r.title=$2 and r.season=$3 and r.units && $4::int[] order by r.created desc,r.id desc limit 1",
        [actor, t.id, o.season, o.units],
      );
      const row = prior.rows[0] as
        | { id: string; phase?: string | null; expired?: boolean }
        | undefined;
      const needsSource =
        scheduled.assets?.some((asset) => asset.state === "needs_source") ?? false;
      if (
        row &&
        needsSource &&
        (row.phase === "cancelled" || row.phase === "expired" || row.expired === true)
      ) {
        if (ctx) {
          ctx.restart = { request: row.id, title: t.id, season: o.season, units: o.units };
          delete ctx.choices;
          delete ctx.choicesAt;
          delete ctx.choicesMid;
        }
        return {
          request: row.id,
          text:
            label(t) +
            " · this request was " +
            (row.phase === "cancelled" ? "cancelled" : "expired") +
            ". Reply yes to start it again, or cancel.",
        };
      }
      return {
        ...(confirmedRequest ? { request: confirmedRequest } : row?.id ? { request: row.id } : {}),
        text:
          "Already requested." +
          (summary ? " " + summary.charAt(0).toUpperCase() + summary.slice(1) + "." : "") +
          (summary ? " " + nextStep(summary) : "") +
          (o.follow ? " Monitoring enabled." : "") +
          notes +
          (scheduled.preferenceUpdated ? " · Preference updated for retry." : ""),
      };
    }
    const generated = t.generated || isXkcd(t);
    const state = generated
      ? "queued"
      : summary ?? (scheduled.discover ? "searching" : "being processed");
    const step = generated ? "Use /status for progress." : nextStep(state);
    return {
      request: scheduled.request,
      text:
        label(t) +
        " · " +
        scheduled.units.join(", ") +
        " · " +
        (scheduled.available.length === scheduled.units.length ? "already in library" : state) +
        " · " +
        step +
        notes +
        annualNote,
    };
  }
  async reconcile() {
    return this.state.tx(async (db) => {
      const rows = (
        await db.query(
          "select f.*,t.data from follows f join titles t on t.id=f.title where f.enabled and f.checked<now()-interval '1 hour' and not exists(select 1 from book_monitors m where m.actor=f.actor and m.title=f.title and m.season=f.season) order by checked limit 50 for update of f skip locked",
        )
      ).rows;
      for (const r of rows) {
        const t = r.data as Title;
        if (t.kind === "comic") await this.followBookMonitor(db, r.actor, t, r.season, "");
        else
          await this.accept(db, r.actor, {
            id: r.title,
            season: r.season,
            units: sample(t, r.season, true),
            follow: true,
          });
      }
      return rows.length;
    });
  }
}
