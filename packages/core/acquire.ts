import { createHash } from "node:crypto";
import { basename } from "node:path";
import { readFile, unlink } from "node:fs/promises";
import {
  APP_STOPPED,
  authorizedBook,
  accumulatePack,
  OWNER_PAUSED,
  PixelDrain,
  QBittorrent,
  qbitStoppedByClient,
  recordedPackSelections,
  rememberPackSelections,
  selectPack,
} from "./transfer";
import { ACTIVE_TRANSFER_SQL, LONG_STALL_MS, seasonEpisodes, selectEpisodes } from "./staging";
import { megaBook } from "./mega";
import { digest, type State } from "./state";
import { fileHash, Storage } from "./storage";
import { admitDownload, releaseAdmission } from "./space";
import { DbMoveJournal } from "./import-move";
import { bind } from "./intake";
import { prepareArchive } from "./archives";
import { BookAcquisition, isBookPlan } from "./book-acquisition";
import type { Grant } from "./grants";
import type { Job, Transport } from "./search";
import { log } from "./log";

// Hash the original bencoded info slice. Never decode/re-encode an info dict.
export function torrentId(b: Buffer) {
  if (b.length > 2 ** 20 || b[0] !== 100) throw Error("TORRENT_INVALID");
  let pos = 1,
    start = -1,
    end = -1;
  function str() {
    const first = pos;
    while (b[pos] >= 48 && b[pos] <= 57) pos++;
    if (first === pos || pos - first > 7 || b[pos++] !== 58) throw Error("TORRENT_INVALID");
    const count = Number(b.subarray(first, pos - 1).toString("ascii"));
    if (pos + count > b.length) throw Error("TORRENT_INVALID");
    pos += count;
    return b.subarray(pos - count, pos);
  }
  function skip(depth: number) {
    if (depth > 40) throw Error("TORRENT_INVALID");
    const code = b[pos];
    if (code === 100 || code === 108) {
      pos++;
      while (b[pos] !== 101) {
        if (code === 100) str();
        skip(depth + 1);
      }
      pos++;
    } else if (code === 105) {
      const stop = b.indexOf(101, ++pos);
      if (stop < pos || stop - pos > 24 || !/^(-?\d+)$/.test(b.subarray(pos, stop).toString("ascii")))
        throw Error("TORRENT_INVALID");
      pos = stop + 1;
    } else str();
  }
  while (b[pos] !== 101) {
    const key = str().toString("utf8");
    if (key === "info") {
      if (start !== -1 || b[pos] !== 100) throw Error("TORRENT_INVALID");
      start = pos;
      skip(0);
      end = pos;
    } else skip(0);
  }
  if (pos !== b.length - 1 || start === -1) throw Error("TORRENT_INVALID");
  return createHash("sha1").update(b.subarray(start, end)).digest("hex");
}
export function stalled(progress: number, previous: number, since: Date, now = Date.now()) {
  return progress <= previous && now - since.getTime() >= 1800000;
}
const packQueues = new Map<string, Promise<void>>();
async function serialPack<T>(hash: string, run: () => Promise<T>): Promise<T> {
  const previous = packQueues.get(hash) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  packQueues.set(hash, tail);
  await previous.catch(() => undefined);
  try {
    return await run();
  } finally {
    release();
    if (packQueues.get(hash) === tail) packQueues.delete(hash);
  }
}
export class Acquisition implements Transport {
  private readonly books: BookAcquisition;
  constructor(
    readonly state: State,
    readonly storage = new Storage(),
    readonly qb = new QBittorrent(),
    private http: typeof fetch = fetch,
  ) {
    this.books = new BookAcquisition(state, storage, qb, http);
  }
  async stop(job: Job) {
    if (isBookPlan(job.rule)) return this.books.stop(job);
    if (job.rule.via.type === "torrent") await this.stopHash(job.rule.via.hash);
  }
  private async stopHash(hash: string) {
    try {
      await this.qb.stop(this.storage, hash);
    } catch (e) {
      if (
        !(
          e instanceof Error &&
          (e.message === "TORRENT_MISSING" || e.message === "UNMANAGED_TORRENT")
        )
      )
        throw e;
    }
  }
  async reconcile() {
    await this.state.pool.query(
      `update acquisition_steps a
       set state='bound',error=null,failures=0,changed=now()
       from assets ast, sources src
       where a.asset=ast.id and src.asset=ast.id and src.hash=ast.hash
         and ast.hash is not null and ast.state not in ('needs_source','covered')
         and a.state in ('planned','downloading','checking','staging')`,
    );
    const rows = await this.state.pool.query(
      "select a.asset,a.request,a.key,d.release->>'infoHash' hash from acquisition_steps a join searches s on s.request=a.request join discoveries d on d.request=a.request and d.key=a.key join requests r on r.id=s.request join titles t on r.title=t.id where a.state in ('planned','downloading','checking','staging') and (s.phase in ('cancelled','expired','complete') or s.expires<=now() or s.revision<a.revision or d.rejected or (not d.accepted and not exists(select 1 from trusted_sources ts where ts.actor=r.actor and ts.kind=t.data->>'kind' and ts.identity=(d.release->>'provider')||'/'||(d.release->>'issuer')))) limit 50",
    );
    for (const row of rows.rows) {
      try {
        let owned = true;
        if (row.hash) {
          const active = await this.state.pool.query(
            `select 1 from acquisition_steps a join searches s on s.request=a.request join discoveries d on d.request=a.request and d.key=a.key join requests r on r.id=s.request join titles t on r.title=t.id where a.asset<>$1 and d.release->>'infoHash'=$2 and a.state in (${ACTIVE_TRANSFER_SQL}) and s.phase not in ('cancelled','expired','complete') and s.expires>now() and s.revision=a.revision and not d.rejected and (d.accepted or exists(select 1 from trusted_sources ts where ts.actor=r.actor and ts.kind=t.data->>'kind' and ts.identity=(d.release->>'provider')||'/'||(d.release->>'issuer'))) limit 1`,
            [row.asset, row.hash],
          );
          if (active.rowCount) owned = false;
        }
        if (row.hash && owned) await this.stopHash(row.hash);
        await this.state.pool.query(
          "update acquisition_steps set state='stopped',changed=now() where asset=$1 and request=$2 and key=$3 and state<>'bound'",
          [row.asset, row.request, row.key],
        );
      } catch {
        log("TRANSFER_STOP_FAILED", row.request, "discovery");
      }
    }
  }
  private async mark(job: Job, state: string, bytes: number) {
    await this.state.pool.query(
      "update acquisition_steps set state=$2,changed=now(),progress=$3,error=null,progress_at=case when $3>progress then now() else progress_at end where asset=$1 and request=$4 and key=$5 and revision=$6 and state not in ('stopped','failed','bound')",
      [job.asset, state, bytes, job.request, job.key, job.revision],
    );
  }
  private async markError(job: Job, code: string) {
    await this.state.pool.query(
      "update acquisition_steps set error=$2,changed=now() where asset=$1 and request=$3 and key=$4 and revision=$5 and state not in ('stopped','failed','bound')",
      [job.asset, code, job.request, job.key, job.revision],
    );
  }
  private async space(job: Job, needed: number, kind: string, bytes?: number, progress?: number) {
    try {
      await admitDownload(this.storage, this.state, {
        asset: job.asset,
        kind,
        bytes: bytes ?? needed,
        progress: progress ?? 0,
      });
    } catch (error) {
      if (error instanceof Error && (error as { code?: string }).code === "LOW_SPACE")
        await this.markError(job, error.message);
      throw error;
    }
  }
  private async resume(job: Job, bytes: number) {
    await this.state.pool.query(
      "update acquisition_steps set state='downloading',changed=now(),progress=$2,error=null,progress_at=now() where asset=$1 and request=$3 and key=$4 and revision=$5 and state not in ('stopped','failed','bound')",
      [job.asset, bytes, job.request, job.key, job.revision],
    );
  }
  private async wait(job: Job, bytes: number, reset: boolean) {
    await this.state.pool.query(
      reset
        ? "update acquisition_steps set progress=$2,progress_at=now(),changed=now(),error=null where asset=$1 and request=$3 and key=$4 and revision=$5 and state not in ('stopped','failed','bound')"
        : "update acquisition_steps set changed=now(),error=null where asset=$1 and request=$2 and key=$3 and revision=$4 and state not in ('stopped','failed','bound')",
      reset
        ? [job.asset, bytes, job.request, job.key, job.revision]
        : [job.asset, job.request, job.key, job.revision],
    );
  }
  private async torrent(
    job: Job,
    v: Extract<Grant["via"], { type: "torrent" }>,
    active: () => Promise<boolean>,
  ) {
    const selected = job.rule;
    if (isBookPlan(selected)) throw Error("BAD_MANIFEST");
    const g = selected;
    if (g.kind === "tv" || g.kind === "anime")
      return serialPack(v.hash, () => this.torrentLocked(job, v, g, active));
    return this.torrentLocked(job, v, g, active);
  }
  private async torrentLocked(
    job: Job,
    v: Extract<Grant["via"], { type: "torrent" }>,
    g: Grant,
    active: () => Promise<boolean>,
  ) {
    const existing = await this.qb.managed(this.storage, v.hash).catch((e) => {
      if (e.message === "TORRENT_MISSING") return null;
      throw e;
    });
    if (!existing) {
      if (job.state !== "planned" && stalled(0, job.progress, job.started)) throw Error("STALLED");
      let input: string | Blob = "magnet:?xt=urn:btih:" + v.hash;
      if (v.file) {
        const src = await this.storage.intake(v.file);
        if (src.bytes > 2 ** 20) throw Error("TORRENT_SIZE");
        const data = await readFile(src.path);
        if (torrentId(data) !== v.hash) throw Error("TORRENT_INVALID");
        input = new Blob([new Uint8Array(data)]);
      }
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.qb.stage(this.storage, input, !v.file);
      await this.mark(job, "staging", 0);
      return;
    }
    const { files, t } = existing;
    // Verification is active work; stale byte progress must not look like a stall after restart.
    if (/checking/i.test(t.state)) {
      const targetFile = files.find((file) => file.index === v.index);
      const observed = Math.floor((targetFile?.progress ?? 0) * (targetFile?.size ?? 0));
      const started = new Date(job.started).getTime();
      const changed = job.changed ? new Date(job.changed).getTime() : started;
      const now = Date.now();
      if (observed > job.progress) {
        await this.wait(job, observed, true);
        return;
      }
      if (now - changed >= LONG_STALL_MS) {
        await this.wait(job, job.progress, true);
        return;
      }
      if (now - started >= LONG_STALL_MS) throw Error("CHECKING_TIMEOUT");
      await this.wait(job, job.progress, false);
      return;
    }
    if (!files.length || /metaDL/i.test(t.state)) {
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, job.progress, true);
        if (job.state === "planned") await this.mark(job, "staging", job.progress);
        return;
      }
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      await this.wait(job, job.progress, false);
      return;
    }
    const episodeMode = g.kind === "tv" || g.kind === "anime";
    const episodes = episodeMode ? seasonEpisodes(files) : null;
    let target: { index: number; name: string; path: string; size: number; progress?: number };
    let wanted: number[];
    if (episodes) {
      const pick = selectEpisodes(files, g.season, [g.unit])[0];
      const path = v.path.replaceAll("\\", "/");
      if (pick.index !== v.index || pick.path.replaceAll("\\", "/") !== path || pick.size !== g.bytes)
        throw Error("BAD_MANIFEST");
      const file = files.find((item) => item.index === pick.index);
      if (!file) throw Error("BAD_MANIFEST");
      target = { ...file, path: pick.path };
      wanted = await this.state.tx(async (db) => {
        await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [v.hash]);
        const recorded = await recordedPackSelections(db, v.hash);
        const next = accumulatePack(
          files,
          episodes.map((episode) => episode.index),
          [pick.index],
          recorded.length ? recorded : undefined,
        );
        const selected = new Set(next);
        const confirmed = files.every((item) => selected.has(item.index) === item.priority > 0);
        if (target.progress !== 1 || confirmed) await rememberPackSelections(db, v.hash, next);
        return next;
      });
      selectPack(files, wanted);
    } else {
      selectPack(files, [v.index]);
      const file = files.find((f) => f.index === v.index);
      const path = v.path.replaceAll("\\", "/");
      if (!file || file.name.replaceAll("\\", "/") !== path || file.size !== g.bytes)
        throw Error("BAD_MANIFEST");
      target = { ...file, path };
      wanted = [v.index];
    }
    const selectedSet = new Set(wanted);
    const confirmed = files.every((file) => selectedSet.has(file.index) === file.priority > 0);
    const bytes = Math.floor((target.progress ?? 0) * target.size);
    if (target.progress === 1) {
      if (!confirmed) throw Error("SELECTION_NOT_CONFIRMED");
      const otherSelectedIncomplete = files.some(
        (file) =>
          file.index !== target.index && file.priority > 0 && (file.progress ?? 0) < 1,
      );
      if (otherSelectedIncomplete) {
        const packState = String(t.state ?? "");
        if (
          ["stoppedDL", "stoppedUP", "pausedDL", "pausedUP", "stalledDL"].includes(packState) ||
          qbitStoppedByClient(t)
        )
          throw Error("STALLED");
        await this.markError(job, "TORRENT_PACK_PENDING");
        return;
      }
      const wantedComplete = wanted.every((index) => {
        const file = files.find((item) => item.index === index);
        return file?.progress === 1;
      });
      if (!episodes || wantedComplete) await this.stopHash(v.hash);
      const stopped = await this.qb
        .managed(this.storage, v.hash)
        .catch((e) => {
          if (e instanceof Error && e.message === "TORRENT_MISSING") return null;
          throw e;
        });
      if (stopped) {
        const state = String(stopped.t?.state ?? "");
        if (
          !["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"].includes(state) ||
          /^(?:uploading|stalledUP|queuedUP|forcedUP)$/i.test(state)
        ) {
          await this.markError(job, "TORRENT_SEEDING");
          return;
        }
      }
      const parts = target.path.split("/"),
        source = parts.pop();
      if (!source) throw Error("BAD_MANIFEST");
      const ext = g.archive?.format ?? (["comic", "manga"].includes(g.kind) ? "cbz" : "mkv");
      const name = g.sha256 + "." + ext;
      await this.storage.publishLarge(
        ["Downloads", "Complete"],
        name,
        source,
        g.bytes,
        g.sha256,
        parts,
        { journal: new DbMoveJournal(this.state), asset: job.asset },
      );
      let otherSelectedRemain = false;
      for (const file of files) {
        if (file.index === target.index || file.priority <= 0) continue;
        const otherParts = file.name.replaceAll("\\", "/").split("/");
        const otherLeaf = otherParts.pop();
        if (!otherLeaf) continue;
        try {
          await this.storage.staged(["Downloads", "Incomplete", ...otherParts], otherLeaf);
          otherSelectedRemain = true;
          break;
        } catch (error) {
          const code = error instanceof Error ? error.message : "";
          if (code === "VOLUME_OFFLINE") throw error;
        }
      }
      if (!otherSelectedRemain && typeof this.qb.forget === "function") {
        try {
          await this.qb.forget(this.storage, v.hash);
        } catch (error) {
          if (!(error instanceof Error && error.message === "TORRENT_MISSING")) throw error;
        }
      }
      return name;
    }
    const stopped = ["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"].includes(String(t.state));
    const resumed = job.error === OWNER_PAUSED;
    if (stopped) {
      if (qbitStoppedByClient(t)) throw Error("STALLED");
      const appStartable =
        job.error === APP_STOPPED ||
        job.state === "planned" ||
        (job.state === "staging" && files.length > 0);
      if (appStartable) {
        if (!(await active())) throw Error("SEARCH_CHANGED");
        const selectedFiles = files.filter((file) => wanted.includes(file.index));
        const total = selectedFiles.reduce((sum, file) => sum + file.size, 0);
        const downloaded = selectedFiles.reduce(
          (sum, file) => sum + Math.floor((file.progress ?? 0) * file.size),
          0,
        );
        await this.space(job, Math.max(0, total - downloaded), g.kind, total, downloaded);
        if ((await this.qb.start(this.storage, v.hash, wanted, active)) === "pending") return;
      } else {
        if (job.error !== OWNER_PAUSED) await this.markError(job, OWNER_PAUSED);
        return;
      }
    } else {
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, bytes, true);
        await this.mark(job, "downloading", bytes);
        return;
      }
      if (resumed) await this.resume(job, bytes);
      if (!resumed && stalled(bytes, job.progress, job.started)) throw Error("STALLED");
      if (!confirmed) {
        if (!episodes) throw Error("SELECTION_NOT_CONFIRMED");
        if (!(await active())) throw Error("SEARCH_CHANGED");
        await this.markError(job, APP_STOPPED);
        await this.stopHash(v.hash);
        return;
      }
    }
    await this.mark(job, "downloading", bytes);
    return;
  }
  async transfer(job: Job, active: () => Promise<boolean>): Promise<"pending" | "bound"> {
    const selected = job.rule;
    if (isBookPlan(selected)) return this.books.transfer(job, active);
    const g = selected,
      v = g.via;
    let name: string | undefined;
    if (v.type === "local") name = v.file;
    else if (v.type === "torrent") name = await this.torrent(job, v, active);
    else {
      const total = g.bytes + (g.archive ? 192 * 1024 ** 2 : 0);
      await this.space(job, total, g.kind, total, 0);
      const cancel = new AbortController();
      let running = false,
        received = 0;
      const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
          if (!(await active())) cancel.abort(Error("SEARCH_CHANGED"));
          else await this.mark(job, "downloading", received);
        } catch {
          cancel.abort(Error("SEARCH_CHANGED"));
        } finally {
          running = false;
        }
      }, 1500);
      try {
        const path =
          v.type === "mega"
            ? await megaBook(
                this.storage,
                v.path,
                g.sha256,
                g.bytes,
                cancel.signal,
                this.state,
                job.asset,
                g.kind,
              )
            : await authorizedBook(
                this.state,
                this.storage,
                v.ids.map((id) => new PixelDrain(id, this.http)),
                g.sha256,
                g.bytes,
                cancel.signal,
                (n) => {
                  received = n;
                },
                g.archive?.format,
                job.asset,
                g.kind,
              );
        name = basename(path);
      } finally {
        clearInterval(timer);
      }
    }
    if (!name) return "pending";
    if (!(await active())) throw Error("SEARCH_CHANGED");
    await this.mark(job, "checking", g.bytes);
    const src = await this.storage.intake(name);
    if (src.bytes !== g.bytes || (await fileHash(src.path)) !== g.sha256) throw Error("CHECKSUM");
    let hash = g.sha256;
    let originalName: string | undefined;
    if (g.archive) {
      const title = (await this.state.pool.query("select data from titles where id=$1", [g.title]))
        .rows[0].data;
      const data = await prepareArchive(src.path, g, title).catch(async (e) => {
        const raw = await readFile(src.path);
        if (digest(raw) === g.sha256)
          await this.storage.publish(["Quarantine"], g.sha256 + ".blocked", raw);
        throw e;
      });
      hash = digest(data);
      originalName = name;
      name = basename(await this.storage.publish(["Downloads", "Complete"], hash + ".cbz", data));
    }
    if (!(await active())) throw Error("SEARCH_CHANGED");
    await bind(this.state, this.storage, job.asset, name, hash, g.sidecar, {
      request: job.request,
      key: job.key,
      revision: job.revision,
      actor: job.actor,
      kind: g.kind,
      identity: g.issuer ? v.type + "/" + g.issuer : undefined,
      hash: v.type === "torrent" ? v.hash : undefined,
    });
    if (originalName && originalName !== name) {
      const original = await this.storage.intake(originalName).catch(() => null);
      if (original) await unlink(original.path).catch(() => undefined);
    }
    await releaseAdmission(this.state, job.asset);
    return "bound";
  }
}
