import { join } from "node:path";
import { videoPath, verifyPublishedTracks } from "./intake";
import { Releases } from "./releases";
import { prepare, type Authorized } from "./intake";
import { verifiedFileHash } from "./storage";
import { log } from "./log";
import { generateVideo, Jellyfin } from "./video";
import { Worker, Queue } from "bullmq";
import { Searches, VERIFIED_UNIT_SQL } from "./search";
import { Acquisition } from "./acquire";
import { Staging } from "./staging";
import { PostTransfer } from "./post-transfer";

import { setTimeout as wait } from "node:timers/promises";
import { downloadXkcd } from "./xkcd";
import { isPlaceholderTitle, isXkcd, type Title } from "./catalog";
import { type State, openQueue, queueName, searchQueueName, connection, digest } from "./state";
import { deliverAlerts } from "./controls";
import { deliverWebAlerts, notifyWebItems } from "./web-outbox";
import { notifyHeldItems, notifyRetryItems } from "./item-notices";
import {
  dispatchDailySummary,
  dispatchRequestMessages,
  dropPendingProgressMessages,
  readyBody,
} from "./request-messages";
import { suppressStalePostAlerts } from "./post-alerts";
import { Requests } from "./requests";
import { ComicIntakeWorker } from "./comic-intake";
import { recordMangaQualityForAsset } from "./manga-quality-store";
import {
  annualSyncNeeded,
  reconcileAnnualSyncRetries,
  syncAnnualReadingState,
} from "./annuals";
import { bookPath, generateBook, inspectBook } from "./books";
import { Storage, capacity } from "./storage";
import { DbMoveJournal } from "./import-move";
import { Komga, type Library } from "./komga";
import { ensureSeriesPoster, FileSeriesArtLedger, type SeriesArtDeps } from "./series-art";
import {
  evaluateMovieAudioPreference,
  normalizeMovieAudio,
  probedAudioLanguages,
} from "./movie-preferences";
export type Notify = (actor: string, text: string, id: string) => Promise<void>;
export const RETRYABLE_ASSET_ERRORS = [
  "SCAN_PENDING",
  "VOLUME_OFFLINE",
  "KOMGA_HTTP",
  "JELLY_HTTP",
  "LOW_SPACE",
  "TORRENT_SEEDING",
  "TORRENT_PACK_PENDING",
  "PROCESS_FAILED",
  "ENOSPC",
  "EACCES",
  "EPERM",
  "EBUSY",
  "ENOENT",
  "EIO",
  "EMFILE",
  "ENFILE",
  "EROFS",
  "ENOTEMPTY",
  "EEXIST",
  "EAGAIN",
  "ETIMEDOUT",
  "ENODEV",
  "ENXIO",
  "ENOMEM",
  "ENOBUFS",
  "ESTALE",
  "EPIPE",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "EISDIR",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
] as const;
export async function retryAsset(state: State, id: string) {
  const result = await state.pool.query(
    "update assets set state='queued',attempts=0,retry_at=now() where id=$1 and state in ('retry','held') and last_error = any($2::text[])",
    [id, [...RETRYABLE_ASSET_ERRORS]],
  );
  if (result.rowCount) return { queued: result.rowCount };
  const current = (
    await state.pool.query("select state,last_error from assets where id=$1", [id])
  ).rows[0] as { state: string; last_error: string | null } | undefined;
  if (!current) return { queued: 0, message: "Asset not found." };
  if (!["retry", "held"].includes(current.state))
    return { queued: 0, message: "Asset is not waiting for retry." };
  return {
    queued: 0,
    message:
      "Asset is held for " +
      (current.last_error ?? "an unknown reason") +
      " and cannot be retried without resolving it.",
  };
}
function failureCode(error: unknown) {
  if (error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)) return error.message;
  const raw = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof raw === "string" && /^[A-Z_]{3,40}$/.test(raw)) return raw;
  return "PROCESS_FAILED";
}
const reserve = 16 * 1024 ** 2;
export class Pipeline {
  readonly storage = new Storage();
  readonly queue = openQueue();
  readonly seriesArt?: SeriesArtDeps;
  constructor(
    readonly state: State,
    readonly library: Library = new Komga(this.storage),
    readonly notify?: Notify,
    seriesArt?: SeriesArtDeps,
  ) {
    this.seriesArt =
      seriesArt ??
      (this.library instanceof Komga
        ? { storage: this.storage, komga: this.library, ledger: new FileSeriesArtLedger() }
        : undefined);
  }
  async dispatch() {
    const rows = (
      await this.state.pool.query(
        "select id from assets where state in ('queued','running','published','retry') and retry_at<=now() order by changed limit 100",
      )
    ).rows;
    for (const { id } of rows)
      await this.queue.add("process", { id }, { jobId: id, removeOnComplete: true, removeOnFail: true });
    return rows.length;
  }
  async process(id: string) {
    const db = await this.state.pool.connect();
    let locked = false;
    const start = Date.now();
    try {
      locked = (await db.query("select pg_try_advisory_lock(hashtextextended($1,0)) ok", [id])).rows[0]
        .ok;
      if (!locked) return;
      const a = (
        await db.query(
          "select a.*,t.data from assets a join titles t on t.id=a.title where a.id=$1 and state in ('queued','running','published','retry') and retry_at<=now()",
          [id],
        )
      ).rows[0];
      if (!a) return;
      const t: Title = a.data;
      // Retired placeholders, generated demos, sample titles and xkcd are
      // never published. A scan or retry cannot recreate them in Komga/Jellyfin.
      if (t.retired || isPlaceholderTitle(t)) throw Error("RETIRED");

      const source = (
        await db.query<Authorized>(
          "select hash,source_name,size_bytes,evidence,volume_number,moved_to from sources where asset=$1",
          [id],
        )
      ).rows[0];
      if (!t.generated && !source && !isXkcd(t)) throw Error("NEEDS_SOURCE");
      const published = a.filename && a.hash && a.report;
      const needed = published ? 0 : reserve;
      const space = await this.storage.verify();
      if (!published)
        await this.state.tx(async (c) => {
          await c.query("select pg_advisory_xact_lock(887710)");
          const held = Number(
            (
              await c.query(
                "select coalesce(sum(bytes),0) held from assets where state='running' and id<>$1",
                [id],
              )
            ).rows[0].held,
          );
          capacity(space.free, needed, held);
          await c.query("update assets set state='running',bytes=$2,changed=now() where id=$1", [
            id,
            needed,
          ]);
        });
      await this.state.event("PROCESSING", id, source ? "intake" : isXkcd(t) ? "xkcd" : "fixture");
      const video = !["comic", "manga"].includes(t.kind);
      if (published) {
        const dest = video
          ? videoPath(t, a.season, a.unit)
          : bookPath({ ...t, volumesOnly: !!source?.volume_number }, source?.volume_number ?? a.unit);
        const expected = join(
          await this.storage.dir(dest.parts, true),
          "name" in dest ? String(dest.name) : dest.stem + ".mkv",
        );
        if (expected !== a.filename || (await verifiedFileHash(expected)) !== a.hash)
          throw Error("CHECKSUM");
      }
      if (source && !source.moved_to) {
        const dest = video
          ? videoPath(t, a.season, a.unit)
          : bookPath({ ...t, volumesOnly: !!source.volume_number }, source.volume_number ?? a.unit);
        const expected = join(
          await this.storage.dir(dest.parts, true),
          "name" in dest ? String(dest.name) : dest.stem + ".mkv",
        );
        let moved: string | undefined;
        if (
          await verifiedFileHash(expected)
            .then((value) => value === source.hash)
            .catch(() => false)
        )
          moved = expected;
        else {
          const row = (
            await db.query(
              "select filename from assets where hash=$1 and state='available' and filename is not null limit 1",
              [source.hash],
            )
          ).rows[0] as { filename?: string } | undefined;
          if (
            row?.filename &&
            (await verifiedFileHash(row.filename)
              .then((value) => value === source.hash)
              .catch(() => false))
          )
            moved = row.filename;
        }
        if (moved) {
          await db.query("update sources set moved_to=$2,moved_at=now() where asset=$1", [
            id,
            moved,
          ]);
          source.moved_to = moved;
        }
      }
      const { filename, hash, report, bytes } = published
        ? {
            filename: String(a.filename),
            hash: String(a.hash),
            report: a.report,
            bytes: Number(a.bytes),
          }
        : source
          ? await prepare(this.storage, a, source, true, {
              journal: new DbMoveJournal(this.state),
              asset: id,
            })
          : video
            ? await generateVideo(this.storage, a.season, a.unit)
            : await (async () => {
                const book = isXkcd(t) ? await downloadXkcd(a.unit) : await generateBook(t, a.unit);
                const { info, cover, pages } = await inspectBook(book);
                if (
                  info.Series !== t.name ||
                  info.Number !== a.unit ||
                  info.Year !== t.year ||
                  info.LanguageISO !== "en"
                )
                  throw Error("BAD_METADATA");
                const path = bookPath(t, a.unit);
                await this.storage.publish(["Artwork", path.parts[2]], path.stem + ".jpg", cover);
                const filename = await this.storage.publish(path.parts, path.name, book);
                return {
                  filename,
                  hash: digest(book),
                  report: {
                    pages,
                    language: "en",
                    ...(isXkcd(t) ? { provider: "xkcd", license: "CC BY-NC 2.5" } : {}),
                  },
                  bytes: book.length,
                };
              })();
      await db.query(
        "update assets set state='published',filename=$2,hash=$3,bytes=$4,report=$5,changed=now() where id=$1",
        [id, filename, hash, bytes, report],
      );
      if (video && source) await verifyPublishedTracks(this.storage, a, filename, hash, source);
      const remote = video
        ? await new Jellyfin(this.storage).verify(filename, hash)
        : await this.library.verify(filename, bookPath(t, a.unit).parts[1]);
      if (video && source) await verifyPublishedTracks(this.storage, a, filename, hash, source);
      if (!video && (await verifiedFileHash(filename)) !== hash) throw Error("CHECKSUM");
      await this.state.tx(async (c) => {
        await c.query(
          "update assets set state='available',last_error=null,report=$2,changed=now() where id=$1",
          [id, { remote, ...report }],
        );
        if (source?.volume_number) {
          await c.query(
            "update assets set state='available',filename=$2,report=$3,changed=now() where covered_by=$1",
            [id, filename, { remote, volume: source.volume_number }],
          );
          await c.query(
            "update follows f set downloaded=array(select distinct unnest(f.downloaded||array(select unit from assets a where a.covered_by=$1 and a.unit=any(f.requested)))) where title=$2 and season=$3",
            [id, a.title, a.season],
          );
        }
        const whole = (
          source?.evidence as { wholeEdition?: { id?: unknown; volumes?: unknown; request?: unknown } } | null | undefined
        )?.wholeEdition;
        if (
          t.kind === "manga" &&
          whole &&
          typeof whole.id === "string" &&
          Number.isSafeInteger(whole.volumes) &&
          (whole.volumes as number) > 0 &&
          typeof whole.request === "string"
        ) {
          const volumes = await c.query(
            "select count(distinct s.volume_number)::int as n from assets v join sources s on s.asset=v.id where v.title=$1 and v.season=$2 and v.state='available' and s.edition_id=$3 and s.volume_number is not null and s.evidence->'wholeEdition'->>'id'=$3",
            [a.title, a.season, whole.id],
          );
          if (Number(volumes.rows[0]?.n ?? 0) === whole.volumes) {
            const parent = (
              await c.query(
                "select v.id,v.filename,v.report from assets v join sources s on s.asset=v.id where v.title=$1 and v.season=$2 and v.state='available' and s.edition_id=$3 and s.volume_number=1 limit 1",
                [a.title, a.season, whole.id],
              )
            ).rows[0] as { id: string; filename: string; report: unknown } | undefined;
            const request = (
              await c.query("select units from requests where id=$1", [whole.request])
            ).rows[0] as { units?: unknown } | undefined;
            const units = Array.isArray(request?.units)
              ? (request.units as unknown[])
                  .map(Number)
                  .filter((unit) => Number.isSafeInteger(unit) && unit > 0)
              : [];
            if (parent && units.length) {
              await c.query(
                "update assets set state='available',covered_by=$4,filename=$5,report=$6,last_error=null,changed=now() where title=$1 and season=$2 and unit=any($3::int[]) and state in ('needs_source','covered') and id<>$4",
                [
                  a.title,
                  a.season,
                  units,
                  parent.id,
                  parent.filename,
                  { ...(typeof parent.report === "object" && parent.report ? parent.report : {}), wholeEdition: whole.id },
                ],
              );
              await c.query(
                "update follows f set downloaded=array(select distinct unnest(f.downloaded||$3::int[])) where title=$1 and season=$2",
                [a.title, a.season, units],
              );
            }
          }
        }
        await c.query(
          "update follows set downloaded=array_append(downloaded,$3) where title=$1 and season=$2 and $3=any(requested) and not $3=any(downloaded)",
          [a.title, a.season, a.unit],
        );
      });
      if (!video && ["comic", "manga"].includes(t.kind) && this.library instanceof Komga) {
        try {
          if (await annualSyncNeeded(this.state, a.title))
            await syncAnnualReadingState(this.state, this.library, a.title);
        } catch {
          await this.state.event("ANNUAL_SYNC_FAILED", id, "komga").catch(() => {});
        }
      }
      if (t.kind === "manga" && !t.generated && !isXkcd(t) && source) {
        try {
          await recordMangaQualityForAsset(db, {
            title: t,
            assetId: id,
            unit: a.unit,
            filename: String(filename),
            hash: String(hash),
            pageCount: Number((report as { pages?: unknown } | null)?.pages),
          });
        } catch {
          // Quality evidence is optional/advisory and never blocks publication,
          // first acquisition or existing media processing.
        }
      }
      await this.state.event("AVAILABLE", id, video ? "jellyfin" : "komga", Date.now() - start);
      if (!video && this.seriesArt) {
        const seriesArt = this.seriesArt;
        void ensureSeriesPoster(seriesArt, t)
          .then((result) => {
            if (result.status === "error") log("SERIES_ART_FAILED", id, "worker");
          })
          .catch(() => log("SERIES_ART_FAILED", id, "worker"));
      }
    } catch (e) {
      const code = failureCode(e);
      if (process.env.NODE_TEST_CONTEXT)
        console.error(
          "PROCESS_ERROR",
          id,
          e instanceof Error ? (e.stack ?? e.message) : String(e),
        );
      const hold = [
        "UNSAFE_ARCHIVE",
        "CONFLICT",
        "BAD_METADATA",
        "CHECKSUM",
        "SUBTITLE_REVIEW",
        "DV_REVIEW",
        "AUDIO_REVIEW",
        "STALE_EVIDENCE",
        "NEEDS_SOURCE",
        "RETIRED",
        "CROSS_VOLUME",
        "MOVE_BOTH_EXIST",
        "MOVE_MISSING",
        "MOVE_TARGET_MISMATCH",
      ].includes(code);
      if (locked) {
        await db.query(
          "update assets set last_error=$3,state=case when $2 or (attempts>=4 and $3 not in ('LOW_SPACE','VOLUME_OFFLINE','SCAN_PENDING','KOMGA_HTTP','JELLY_HTTP')) then 'held' else 'retry' end,attempts=attempts+1,retry_at=now()+interval '10 seconds'*power(2,least(attempts,6)),changed=now() where id=$1 and state<>'available'",
          [id, hold, code],
        );
        await this.state.event(code, id, "pipeline", Date.now() - start);
      }
      throw Error(code, { cause: e });
    } finally {
      // A session advisory lock must never be returned to a shared pool.
      db.release(locked);
    }
  }
  async deliver(channel: "telegram" | "local" | "web" | "all" = this.notify ? "all" : "local") {
    if (channel === "local" || (channel === "all" && !this.notify)) await this.deliver("web");
    await suppressStalePostAlerts(this.state);
    await this.state.pool.query(
      "update search_alerts set sent=now() where sent is null and body like '% · Library verified'",
    );
    if (channel !== "web") {
      await notifyHeldItems(this.state, channel);
      await notifyRetryItems(this.state, channel);
    }
    if (this.notify && channel !== "local" && channel !== "web")
      await deliverAlerts(this.state, this.notify);
    if (channel === "web" || channel === "all") {
      await notifyWebItems(this.state);
      await deliverWebAlerts(this.state);
    }
    if (!this.notify && channel !== "local" && channel !== "web") channel = "local";
    const pending = (
      await this.state.pool.query(
        `select id from requests r
         where not exists(select 1 from searches where request=r.id and phase='cancelled')
           and ($1='all' or ($1='local' and actor='local') or ($1='telegram' and actor like 'telegram:%') or ($1='web' and actor like 'web:%'))
           and not notified and next_notice<=now() and cardinality(r.units)>0
           and not exists(select 1 from unnest(r.units) u where not (${VERIFIED_UNIT_SQL}))
           and not exists(select 1 from acquisition_steps a where a.request=r.id
             and a.state in ('preparing','predownloading','prestaged','prestop','planned','downloading','checking','staging'))
           and not exists(select 1 from post_transfers pt where pt.request=r.id
             and pt.state in ('pending','working','held'))
         order by created limit 200`,
        [channel],
      )
    ).rows;
    for (const { id } of pending) {
      try {
        const r = await this.state.tx(async (db) => {
          const row = (
            await db.query(
              `select r.*,t.data from requests r join titles t on t.id=r.title
               where r.id=$1 and not exists(select 1 from searches where request=r.id and phase='cancelled')
                 and not notified and next_notice<=now() and cardinality(r.units)>0
                 and not exists(select 1 from unnest(r.units) u where not (${VERIFIED_UNIT_SQL}))
                 and not exists(select 1 from acquisition_steps a where a.request=r.id
                   and a.state in ('preparing','predownloading','prestaged','prestop','planned','downloading','checking','staging'))
                 and not exists(select 1 from post_transfers pt where pt.request=r.id
                   and pt.state in ('pending','working','held'))
               for update of r skip locked`,
              [id],
            )
          ).rows[0];
          if (!row) return undefined;
          await db.query("update requests set next_notice=now()+interval '60 seconds' where id=$1", [
            id,
          ]);
          return row;
        });
        if (!r) continue;
        await this.storage.verify();
        if (!r.data.generated && !["comic", "manga"].includes(r.data.kind)) {
          const approved = await this.state.pool.query(
            "select a.id,a.season,a.unit,a.filename,a.hash,s.hash approved_hash,s.evidence from assets a join sources s on s.asset=a.id where a.title=$1 and a.season=$2 and a.unit=any($3)",
            [r.title, r.season, r.units],
          );
          if (approved.rowCount !== r.units.length) throw Error("NEEDS_SOURCE");
          for (const a of approved.rows)
            await verifyPublishedTracks(this.storage, { ...a, data: r.data }, a.filename, a.hash, {
              hash: a.approved_hash,
              evidence: a.evidence,
            });
        }
        let body =
          r.data.name +
          " (" +
          r.data.year +
          ") available · " +
          r.units.join(", ") +
          " · Request " +
          id.slice(0, 8);
        const requestedAudio = normalizeMovieAudio(r.audio_preference);
        if (requestedAudio && r.data.kind === "movie") {
          const reports = await this.state.pool.query(
            "select report from assets where title=$1 and season=$2 and unit=any($3)",
            [r.title, r.season, r.units],
          );
          const probed = reports.rows.flatMap((row) =>
            probedAudioLanguages(
              row.report as { audio?: Array<{ language?: string }> } | null | undefined,
            ),
          );
          const audio = evaluateMovieAudioPreference(requestedAudio, { probed });
          if (audio.state !== "none") body += " · Audio preference: " + audio.label;
        }
        if (r.actor !== "local" && !r.actor.startsWith("telegram:") && !r.actor.startsWith("web:")) {
          if (!this.notify) throw Error("NOTIFY_UNAVAILABLE");
          await this.notify(r.actor, body, id);
        }
        let collectedEdition = false;
        try {
          const stats = (
            await this.state.pool.query(
              `select count(distinct coalesce(a.covered_by,a.id))::int as files,
                      coalesce(bool_or(s.volume_number is not null or (a.report ? 'wholeEdition')),false) as collected
               from assets a left join sources s on s.asset=coalesce(a.covered_by,a.id)
               where a.title=$1 and a.season=$2 and a.unit=any($3::int[]) and a.state='available'`,
              [r.title, r.season, r.units],
            )
          ).rows[0] as { files?: number; collected?: boolean } | undefined;
          collectedEdition =
            Boolean(stats?.collected) || Number(stats?.files ?? 0) < (r.units as number[]).length;
        } catch {
          collectedEdition = false;
        }
        const readyText = readyBody({
          title: r.data.name,
          kind: r.data.kind,
          season: r.season,
          units: r.units,
          availableCount: (r.units as number[]).length,
          collectedEdition,
        });
        await this.state.tx(async (db) => {
          // Local chat reads completion notices; Telegram and web ready messages
          // are queued once by the shared request-message dispatcher.
          await db.query("insert into notices(request,body) values($1,$2) on conflict do nothing", [
            id,
            readyText,
          ]);
          await db.query(
            "update searches set phase='complete',summary='Library verified',changed=now() where request=$1",
            [id],
          );
          await dropPendingProgressMessages(db, id);
          await db.query(
            "update search_alerts set sent=now() where request=$1 and sent is null and body like '% · Library verified'",
            [id],
          );
          await db.query("update requests set notified=true where id=$1", [id]);
          await db.query("insert into events(trace,code) values($1,'NOTIFIED')", [id]);
        });
      } catch {
        await this.state.pool.query(
          "update requests set notice_attempts=notice_attempts+1,next_notice=now()+interval '15 seconds'*power(2,least(notice_attempts,7)) where id=$1 and not notified",
          [id],
        );
        await this.state.event("NOTIFICATION_FAILED", id, "messaging");
      }
    }
    const partial = (
      await this.state.pool.query(
        "select r.id from requests r where not exists(select 1 from searches where request=r.id and phase='cancelled') and ($1='all' or ($1='local' and r.actor='local') or ($1='telegram' and r.actor like 'telegram:%') or ($1='web' and r.actor like 'web:%')) and not r.notified and r.next_notice<=now() and (select count(*) from assets a where a.title=r.title and a.season=r.season and a.unit=any(r.units) and a.state='available') between 1 and cardinality(r.units)-1 and not exists(select 1 from events e where e.trace=r.id and e.code='PARTIAL_NOTIFIED:'||(select string_agg(a.unit::text,',' order by a.unit) from assets a where a.title=r.title and a.season=r.season and a.unit=any(r.units) and a.state='available')) order by r.created limit 200",
        [channel],
      )
    ).rows;
    for (const { id } of partial) {
      try {
        const r = await this.state.tx(async (db) => {
          const row = (
            await db.query(
              "select r.*,t.data from requests r join titles t on t.id=r.title where r.id=$1 and not exists(select 1 from searches where request=r.id and phase='cancelled') and not r.notified and r.next_notice<=now() and (select count(*) from assets a where a.title=r.title and a.season=r.season and a.unit=any(r.units) and a.state='available') between 1 and cardinality(r.units)-1 and not exists(select 1 from events e where e.trace=r.id and e.code='PARTIAL_NOTIFIED:'||(select string_agg(a.unit::text,',' order by a.unit) from assets a where a.title=r.title and a.season=r.season and a.unit=any(r.units) and a.state='available')) for update of r skip locked",
              [id],
            )
          ).rows[0];
          if (!row) return undefined;
          await db.query("update requests set next_notice=now()+interval '60 seconds' where id=$1", [
            id,
          ]);
          return row;
        });
        if (!r) continue;
        const rows = (
          await this.state.pool.query(
            "select unit,state from assets where title=$1 and season=$2 and unit=any($3::int[])",
            [r.title, r.season, r.units],
          )
        ).rows as { unit: number; state: string }[];
        const available = rows
          .filter((row) => row.state === "available")
          .map((row) => Number(row.unit))
          .sort((a, b) => a - b);
        const gaps = (r.units as number[])
          .filter((unit) => !available.includes(unit))
          .sort((a, b) => a - b);
        if (available.length === 0 || gaps.length === 0) continue;
        const prior = (
          await this.state.pool.query(
            "select code from events where trace=$1 and code like 'PARTIAL_NOTIFIED:%' order by id desc limit 1",
            [id],
          )
        ).rows[0];
        const announced = prior
          ? new Set(
              String(prior.code)
                .slice("PARTIAL_NOTIFIED:".length)
                .split(",")
                .filter(Boolean)
                .map(Number),
            )
          : new Set<number>();
        const fresh = available.filter((unit) => !announced.has(unit));
        if (fresh.length === 0) continue;
        const body =
          `${r.data.name} (${r.data.year}) partially available · new ${fresh.join(", ")}` +
          ` · readable ${available.join(", ")} · gaps ${gaps.join(", ")}`;
        const coverage = `PARTIAL_NOTIFIED:${available.join(",")}`;
        if (r.actor !== "local" && !r.actor.startsWith("telegram:") && !r.actor.startsWith("web:")) {
          if (!this.notify) throw Error("NOTIFY_UNAVAILABLE");
          await this.notify(r.actor, body, id);
        }
        await this.state.tx(async (db) => {
          if (r.actor.startsWith("telegram:"))
            await db.query(
              "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values($1,$2,0,$3,now()) on conflict(actor,mid) do nothing",
              [r.actor, "partial:" + id + ":" + available.join(","), body],
            );
          else if (r.actor.startsWith("web:"))
            await db.query(
              "insert into web_outbox(actor,mid,direction,body,request,state,next_attempt) values($1,$2,'out',$3,$4,'pending',date_trunc('milliseconds',now())) on conflict(actor,mid,direction) do nothing",
              [r.actor, "partial:" + id + ":" + available.join(","), body, id],
            );
          await db.query("insert into events(trace,code) values($1,$2)", [id, coverage]);
          await db.query("update requests set next_notice=now() where id=$1 and not notified", [
            id,
          ]);
        });
      } catch {
        await this.state.pool.query(
          "update requests set notice_attempts=notice_attempts+1,next_notice=now()+interval '15 seconds'*power(2,least(notice_attempts,7)) where id=$1 and not notified",
          [id],
        );
        await this.state.event("NOTIFICATION_FAILED", id, "messaging");
      }
    }
    try {
      await dispatchRequestMessages(this.state);
      await dispatchDailySummary(this.state);
    } catch {
      log("DELIVERY_FAILED", undefined, "messaging");
    }
  }
  async run(once: boolean) {
    const acquisition = new Acquisition(this.state, this.storage);
    const staging = new Staging(this.state, this.storage);
    const postTransfer = new PostTransfer(this.state, this.storage);
    const searches = new Searches(this.state, acquisition);
    const name = searchQueueName;
    const searchQueue = new Queue(name, { connection: connection() });
    const finder = new Worker(
      name,
      async (job) => {
        await searches.run(job.data.request);
      },
      {
        connection: { ...connection(), maxRetriesPerRequest: null },
        concurrency: 1,
        stalledInterval: 10000,
      },
    );
    searchQueue.on("error", () => log("QUEUE_ERROR", undefined, "discovery"));
    finder.on("error", () => log("QUEUE_ERROR", undefined, "discovery"));
    finder.on("failed", (job) => log("SEARCH_FAILED", job?.data.request, "discovery"));
    const worker = new Worker(
      queueName,
      async (job) => {
        if (job.name === "monitor") {
          await new Releases(this.state).check();
          return new Requests(this.state).reconcile();
        }
        if (job.name === "process") await this.process(job.data.id);
      },
      {
        connection: { ...connection(), maxRetriesPerRequest: null },
        concurrency: 1,
        stalledInterval: 10000,
      },
    );
    worker.on("error", () => log("QUEUE_ERROR", undefined, "worker"));
    log("STARTED", undefined, "worker");
    let stop = false;
    const halt = () => {
      stop = true;
    };
    process.once("SIGINT", halt);
    process.once("SIGTERM", halt);
    let intakePass: Promise<number> | undefined;
    const startIntake = () => {
      if (!intakePass) {
        const pass = new ComicIntakeWorker(this.state).runDue();
        intakePass = pass;
        // Settle handler attached immediately: a continuous-mode pass that
        // rejects before anything awaits it is never unhandled, frees the
        // single slot for the next tick, and logs a sanitized failure. Once
        // mode still awaits the raw promise below and rethrows.
        pass.then(
          () => { if (intakePass === pass) intakePass = undefined; },
          () => {
            if (intakePass === pass) intakePass = undefined;
            if (!once) log("INTAKE_FAILED", undefined, "worker");
          },
        );
      }
      return intakePass;
    };
    let annualRetryPass: Promise<unknown> | undefined;
    const startAnnualRetries = () => {
      if (!annualRetryPass && this.library instanceof Komga) {
        // Komga annual retries run in the background so a slow/offline Komga
        // never blocks dispatch, delivery or intake ticks.
        const pass = reconcileAnnualSyncRetries(this.state, this.library);
        annualRetryPass = pass;
        pass.then(
          () => { if (annualRetryPass === pass) annualRetryPass = undefined; },
          () => {
            if (annualRetryPass === pass) annualRetryPass = undefined;
            if (!once) log("ANNUAL_SYNC_RECONCILE_FAILED", undefined, "worker");
          },
        );
      }
      return annualRetryPass;
    };
    try {
      await this.queue.upsertJobScheduler(
        "monitor",
        { every: 3600000 },
        { name: "monitor", opts: { removeOnComplete: true, removeOnFail: 50 } },
      );
      await new Releases(this.state).check();
      await new Requests(this.state).reconcile();
      do {
        try {
          await searches.reconcile();
          await acquisition.reconcile();
          await staging.reconcile();
          await postTransfer.reconcile();
          // Snapshot due searches before starting intake so a search created
          // by this intake pass is dispatched on the next pass, not raced into
          // this one. Intake still starts before dispatch and is never awaited
          // here, so a slow or hanging pass cannot block searches or transfers.
          const due = await searches.due();
          const pass = startIntake();
          const annualPass = startAnnualRetries();
          await this.dispatch();
          for (const { request } of due)
            await searchQueue.add(
              "discover",
              { request },
              { jobId: request, removeOnComplete: true, removeOnFail: true },
            );
          if (once) {
            await pass;
            if (annualPass) await annualPass;
          }
        } catch (e) {
          if (once) throw e;
          log("DISPATCH_FAILED", undefined, "worker");
          await wait(5000);
          continue;
        }
        if (once) {
          const deadline = Date.now() + 180000;
          while (
            (await this.queue.getActiveCount()) +
              (await this.queue.getWaitingCount()) +
              (await searchQueue.getActiveCount()) +
              (await searchQueue.getWaitingCount()) >
            0
          ) {
            if (Date.now() > deadline) throw Error("DRAIN_TIMEOUT");
            await wait(250);
          }
        }
        try {
          await this.deliver();
        } catch (e) {
          if (once) throw e;
          log("DELIVERY_FAILED", undefined, "worker");
        }
        if (!once) await wait(3000);
      } while (!stop && !once);
    } finally {
      // Always reach cleanup even if the pass failed; once mode has
      // already rethrown above, so swallowing here loses nothing.
      try { if (intakePass) await intakePass; } catch {}
      try { if (annualRetryPass) await annualRetryPass; } catch {}
      await Promise.all([worker.close(), finder.close()]);
      await searchQueue.close();
      log("STOPPED", undefined, "worker");
      process.off("SIGINT", halt);
      process.off("SIGTERM", halt);
    }
  }
  async close() {
    await this.queue.close();
  }
}
