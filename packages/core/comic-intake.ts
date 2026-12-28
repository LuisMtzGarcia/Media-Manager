import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { normalize, parse } from "./catalog";
import { Discovery, getcomicsQueries, searchUrl } from "./discovery";
import { rss } from "./listings";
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
  const title = (p.query || "")
    .replace(/#\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]*)?/gi, "")
    .replace(/\b(?:issues?|season)\s*#?\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+)?/gi, "")
    .replace(/\s+((?:18|19|20)\d{2})\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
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
  return {
    title,
    scope: {
      kind: "comic",
      ...(p.year !== undefined ? { year: p.year } : {}),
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

export async function recordComicIntake(
  db: PoolClient,
  actor: string,
  titleText: string,
  scope: Record<string, unknown>,
): Promise<boolean> {
  const title = cleanText(titleText);
  if (!title || !normalize(title)) return false;
  const r = await db.query(
    `insert into comic_intakes(actor,title_text,normalized,scope,scope_hash) values($1,$2,$3,$4::jsonb,$5)
     on conflict(actor,normalized,scope_hash) do nothing returning id`,
    [actor, title, normalize(title), JSON.stringify(scope), intakeKey(title, scope)],
  );
  return r.rowCount === 1;
}

function seriesPart(name: string): string {
  return name.split(/\s*(?:#|\bissue\s*#?|\bno\.?\s*#?)\s*\d/i)[0]?.trim() ?? name;
}
function hitIssue(name: string): number | undefined {
  const m = name.match(/(?:#|\bissue\s*#?|\bno\.?\s*#?)\s*(\d+(?:\.\d+)?)(?!\d|\.\d|[A-Za-z])/i);
  return m ? Number(m[1]) : undefined;
}
function hitYear(name: string): number | undefined {
  const m =
    name.match(/\(((?:19|20)\d{2})\)\s*$/) ??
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
function matches(hit: IntakeHit, titleText: string, scope: Record<string, unknown>): boolean {
  if (hit.provider !== "getcomics") return false;
  const name = cleanText(hit.name);
  if (!name || normalize(seriesPart(name)) !== normalize(titleText)) return false;
  if (typeof scope.issueFrom === "number" || typeof scope.issueTo === "number") {
    if (
      typeof scope.issueFrom !== "number" ||
      typeof scope.issueTo !== "number" ||
      scope.issueFrom > scope.issueTo
    )
      return false;
    const range = name.match(/#\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i);
    if (!range || Number(range[1]) !== scope.issueFrom || Number(range[2]) !== scope.issueTo)
      return false;
  } else {
    if (/#\s*\d+\s*(?:[-–—]|to)\s*#?\s*\d+/i.test(name)) return false;
    if (/#\s*\d+(?:\.\d+)?[A-Za-z]/.test(name)) return false;
    const issue = hitIssue(name);
    if (typeof scope.issue === "number" && issue !== scope.issue) return false;
  }
  if (typeof scope.season === "number") {
    const hitSeason = name.match(/\bseason\s*#?\s*(\d+)/i)?.[1];
    if (hitSeason !== undefined && Number(hitSeason) !== scope.season) return false;
  }
  if (typeof scope.year === "number") {
    const y = typeof hit.year === "number" ? hit.year : hitYear(name);
    if (y !== undefined && y !== scope.year) return false;
    if (y === undefined && typeof hit.year !== "number" && typeof scope.year === "number") return false;
  }
  return true;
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
      "select id from comic_intakes where next_attempt<=now() and (state='pending' or (state='running' and lease_until<now())) order by id limit 5",
    );
    // Sequential claims: leases begin only when ready and a rejected claim
    // propagates before the next row starts, holding no detached promises.
    const process = async ({ id }: { id: number }): Promise<number> => {
      const token = randomUUID();
      const claimed = (
        await this.state.pool.query(
          `update comic_intakes set state='running',lease_token=$2,lease_until=now()+interval '30 seconds',attempts=attempts+1,updated=now()
         where id=$1 and next_attempt<=now() and (state='pending' or (state='running' and lease_until<now()))
         returning id,title_text,scope,attempts`,
          [id, token],
        )
      ).rows[0];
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
      const finishReady = async (ev: {
        name: string;
        year: number | null;
        ref: string;
        query: string;
      }) =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          const inserted =
            (
              await db.query(
                `insert into comic_intake_discoveries(intake_id,provider,name,year,ref,query)
             values($1,'getcomics',$2,$3,$4,$5) on conflict(intake_id) do nothing returning intake_id`,
                [id, ev.name, ev.year, ev.ref, ev.query],
              )
            ).rowCount === 1;
          if (!inserted) return false;
          await db.query(
            `update comic_intakes set state='ready',lease_token=null,lease_until=null,last_error=null,updated=now()
             where id=$1 and state='running' and lease_token=$2`,
            [id, token],
          );
          return true;
        });
      try {
        const hits = await provider(claimed.id, claimed.title_text);
        const matched = hits.filter((h) => matches(h, claimed.title_text, claimed.scope));
        const distinct = new Map(
          matched.map((h) => [
            sanitizeRef(h.ref) +
              "|" +
              normalize(h.name) +
              "|" +
              (typeof h.year === "number" ? h.year : (hitYear(h.name) ?? "")),
            h,
          ]),
        );
        if (distinct.size > 1) {
          await finish("ambiguous", { last_error: "AMBIGUOUS" });
          return 1;
        }
        const only = [...distinct.values()][0];
        if (!only) {
          const backoff = Math.min(3600, 60 * 2 ** Math.max(0, claimed.attempts - 1));
          await finish("pending", {
            last_error: "NO_MATCH",
            next: `now() + interval '${backoff} seconds'`,
          });
          return 1;
        }
        const name = cleanText(only.name);
        const year =
          typeof only.year === "number" &&
          Number.isSafeInteger(only.year) &&
          only.year >= 1800 &&
          only.year <= 2100
            ? only.year
            : (hitYear(name) ?? null);
        const ok = await finishReady({
          name,
          year,
          ref: sanitizeRef(only.ref),
          query: cleanText(claimed.title_text),
        });
        if (!ok)
          await finish("pending", { last_error: "DUPLICATE", next: "now() + interval '60 seconds'" });
        return 1;
      } catch (e) {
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
