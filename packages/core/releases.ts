import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { State } from "./state";
import type { Title } from "./catalog";
import { AnimeMetadata } from "./anime";
import { bounded } from "./providers";
import { coverage } from "./books";
import { log } from "./log";
const number = z.number().int().positive().max(100000);
const edition = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,90}$/),
    format: z.enum(["issue", "chapter", "volume", "variant", "annual", "collection"]),
    language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
    quality: z.number().int().min(0).max(100),
    start: number,
    end: number,
    released: z.iso.date(),
    volume: number.optional(),
  })
  .strict()
  .refine(
    (x) =>
      (x.format !== "volume" || !!x.volume) &&
      x.end >= x.start &&
      x.end - x.start <= 500 &&
      (x.format === "volume" || x.format === "collection" || x.start === x.end),
  );
const feed = z
  .array(
    z
      .object({
        title: z.string().min(1).max(100),
        editions: z.array(edition).max(2500),
      })
      .strict(),
  )
  .max(100);
export type EditionInput = z.infer<typeof edition>;
const today = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Mexico_City" }).format(new Date());
export function episodeList(input: unknown, day = today()) {
  const rows = z
    .array(z.object({ episode_number: z.number().int(), air_date: z.iso.date().nullish() }))
    .parse(input)
    .filter((x) => x.episode_number > 0);
  return {
    total: rows.length,
    released: rows.filter((x) => x.air_date && x.air_date <= day).length,
    units: rows
      .filter((x) => x.air_date && x.air_date <= day)
      .map((x) => x.episode_number)
      .sort((a, b) => a - b),
  };
}
export function chooseEditions(items: EditionInput[], manga: boolean, day = today()) {
  const eligible = items.filter(
    (x) =>
      x.released <= day &&
      (manga
        ? ["chapter", "volume"].includes(x.format) && /^en(-|$)/.test(x.language)
        : x.format === "issue"),
  );
  const list = eligible.map((x) => ({ ...x, volume: x.format === "volume", language: "en" }));
  return coverage(list, []).chosen;
}
export async function recordProgress(
  state: State,
  id: string,
  position: number,
  finish: boolean,
  actor = "local",
) {
  if (!Number.isSafeInteger(position) || position < 0 || position > 2e9) throw Error("BAD_POSITION");
  return state.tx(async (db) => {
    const row = (
      await db.query(
        "select a.title,a.season,a.unit from assets a join follows f on f.title=a.title and f.season=a.season and (a.unit=any(f.requested) or exists(select 1 from assets p where p.id=a.covered_by and p.unit=any(f.requested))) where a.id=$1 and f.actor=$2 and a.state='available'",
        [id, actor],
      )
    ).rows[0];
    if (!row) throw Error("NOT_AVAILABLE");
    const params = [actor, row.title, row.season, row.unit];
    await db.query(
      "insert into progress values($1,$2,$3,$4,$5,$6) on conflict(actor,title,season,unit) do update set position=excluded.position,completed=progress.completed or excluded.completed",
      [...params, position, finish],
    );
    if (finish)
      await db.query(
        "update follows set watched=array_append(watched,$4) where actor=$1 and title=$2 and season=$3 and not ($4=any(watched))",
        params,
      );
    return { id, position };
  });
}
export class Releases {
  constructor(
    private state: State,
    private http: typeof fetch = fetch,
  ) {}
  async importFeed(input: unknown) {
    const entries = feed.parse(input);
    await this.state.tx(async (db) => {
      for (const entry of entries) {
        const title: Title | undefined = (
          await db.query("select data from titles where id=$1 for update", [entry.title])
        ).rows[0]?.data;
        if (!title || title.generated || !["comic", "manga"].includes(title.kind))
          throw Error("INVALID_SERIES");
        for (const e of entry.editions) {
          const updated = await db.query(
            "insert into editions values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(title,id) do update set quality=excluded.quality,released=excluded.released where editions.first_unit=excluded.first_unit and editions.last_unit=excluded.last_unit and editions.format=excluded.format and editions.language=excluded.language and editions.volume_number is not distinct from excluded.volume_number",
            [title.id, e.id, e.format, e.language, e.quality, e.start, e.end, e.released, e.volume],
          );
          if (!updated.rowCount) throw Error("EDITION_CONFLICT");
        }
        const all = (
          await db.query<EditionInput>(
            "select id,format,language,quality,volume_number as volume,first_unit as start,last_unit as end,to_char(released,'YYYY-MM-DD') as released from editions where title=$1 order by first_unit,id",
            [title.id],
          )
        ).rows;
        if (entry.editions.some((e) => e.released > today())) {
          await db.query(
            "delete from reading_order where title=$1 and edition in (select id from editions where title=$1 and released>$2)",
            [title.id, today()],
          );
        }
        const choice = chooseEditions(all, title.kind === "manga");
        const units = [...choice.keys()].sort((a, b) => a - b);
        for (const [unit, id] of choice)
          await db.query(
            "insert into reading_order values($1,$2,$3) on conflict(title,unit) do update set edition=excluded.edition where reading_order.edition<>excluded.edition",
            [title.id, unit, id],
          );
        title.units = units;
        title.released = units.length;
        title.volumesOnly =
          title.kind === "manga" &&
          !all.some(
            (e) => e.format === "chapter" && e.language.startsWith("en") && e.released <= today(),
          );
        if (title.volumesOnly)
          title.firstVolume = units.filter((x) => choice.get(x) === choice.get(units[0]));
        await this.state.put(db, title);
      }
    });
    return entries.length;
  }
  async local() {
    const text = await readFile(".runtime/releases.json", "utf8").catch((e) => {
      if (e.code === "ENOENT") return "[]";
      throw e;
    });
    if (text.length > 2 ** 20) throw Error("FEED_TOO_LARGE");
    return this.importFeed(JSON.parse(text.replace(/^\uFEFF/, "")));
  }
  async refresh(id: string, season: number) {
    if (!Number.isSafeInteger(season) || season < 1 || season > 200) throw Error("BAD_SEASON");
    const token = process.env.TMDB_TOKEN;
    const parts = id.match(/^tmdb-tv:(\d+)$/);
    if (!parts || !token) throw Error("TMDB_CONFIG");
    const url = "https://api.themoviedb.org/3/tv/" + parts[1] + "/season/" + season;
    const response = await this.http(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    const data = JSON.parse((await bounded(response, 4 * 1024 ** 2)).toString());
    if (
      data?.season_number !== season ||
      !Array.isArray(data.episodes) ||
      data.episodes.some(
        (ep: { season_number?: number; show_id?: number }) =>
          ep?.season_number !== season || (ep.show_id !== undefined && ep.show_id !== Number(parts[1])),
      )
    )
      throw Error("BAD_SEASON");
    const result = episodeList(data.episodes);
    await this.state.tx(async (db) => {
      const t: Title | undefined = (
        await db.query("select data from titles where id=$1 for update", [id])
      ).rows[0]?.data;
      if (t?.kind !== "tv") throw Error("BAD_SERIES");
      t.seasons ??= [];
      t.seasons[season - 1] = result;
      await this.state.put(db, t);
    });
    return result;
  }
  async checkAnime() {
    const due = await this.state.pool.query<{ title: string }>(`
      select distinct f.title,c.checked from follows f
        join titles t on t.id=f.title left join release_checks c using(title,season)
      where f.enabled and f.season=1 and f.title ~ '^anilist:[1-9][0-9]{0,8}$'
        and t.data->>'kind'='anime' and t.data->>'retired' is null
        and (c.checked is null or (c.state<>'finished' and c.checked<now()-interval '1 hour'))
      order by c.checked nulls first,f.title limit 30`);
    if (!due.rowCount) return;
    const data = await new AnimeMetadata(this.http).episodes(due.rows.map((r) => r.title));
    await this.state.tx(async (db) => {
      for (const { title: id } of due.rows) {
        const episode = data.get(id);
        const t: Title | undefined = (
          await db.query("select data from titles where id=$1 for update", [id])
        ).rows[0]?.data;
        const old = t?.seasons?.[0];
        let status = "failed";
        // One AniList entry maps to a single series. Do not cross over into related entries.
        if (
          episode &&
          t?.kind === "anime" &&
          !t.retired &&
          t.year === episode.year &&
          t.seasons?.length === 1 &&
          old &&
          !old.units &&
          episode.released >= old.released &&
          (!old.total || episode.total !== undefined || episode.released <= old.total)
        ) {
          t.seasons[0] = { released: episode.released, total: episode.total ?? old.total };
          await this.state.put(db, t);
          status = episode.finished ? "finished" : "ok";
        }
        await db.query(
          "insert into release_checks values($1,1,now(),$2) on conflict(title,season) do update set checked=now(),state=excluded.state",
          [id, status],
        );
      }
    });
  }
  async check() {
    try {
      await this.local();
    } catch {
      log("FEED_FAILED", undefined, "worker");
    }
    try {
      await this.checkAnime();
    } catch {
      await this.state.event("METADATA_FAILED", undefined, "anilist");
    }
    if (!process.env.TMDB_TOKEN) return;
    const rows = await this.state.pool.query(
      "select distinct f.title,f.season from follows f left join release_checks c using(title,season) where f.enabled and f.title like 'tmdb-tv:%' and (c.checked is null or c.checked<now()-interval '1 hour') limit 30",
    );
    for (const r of rows.rows) {
      let status = "ok";
      try {
        await this.refresh(r.title, r.season);
      } catch {
        status = "failed";
        await this.state.event("METADATA_FAILED", undefined, "tmdb");
      }
      await this.state.pool.query(
        "insert into release_checks values($1,$2,now(),$3) on conflict(title,season) do update set checked=now(),state=excluded.state",
        [r.title, r.season, status],
      );
      await wait(500);
    }
  }
}
export async function readingList(state: State, id: string) {
  return (
    await state.pool.query(
      "select ro.unit,e.id,e.format,e.quality,e.volume_number,e.first_unit,e.last_unit,p.position,p.completed,s.edition_id as installed_edition,case when installed.id is not null then e.quality>installed.quality else null end as upgrade_available from reading_order ro join editions e on e.title=ro.title and e.id=ro.edition left join assets a on a.title=ro.title and a.season=1 and a.unit=ro.unit and a.state='available' left join sources s on s.asset=coalesce(a.covered_by,a.id) left join editions installed on installed.title=a.title and installed.id=s.edition_id left join progress p on p.actor='local' and p.title=ro.title and p.unit=ro.unit and p.season=1 where ro.title=$1 order by unit limit 500",
      [id],
    )
  ).rows;
}
