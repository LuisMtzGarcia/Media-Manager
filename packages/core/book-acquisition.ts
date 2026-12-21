import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { inspectBook } from "./books";
import { normalize, type Title } from "./catalog";
import { bind, validateIdentity } from "./intake";
import { capacity, component, Storage } from "./storage";
import { digest, type State } from "./state";
import { PixelDrain, QBittorrent, resume, selectPack } from "./transfer";
import type { Hit, Target } from "./selection";
import type { Job } from "./search";

export type BookKind = "comic" | "manga";

export type BookPlan = {
  book: true;
  title: string;
  year: number;
  kind: BookKind;
  season: number;
  unit: number;
  name: string;
  issuer?: string;
  quality?: number;
  source: "nyaa" | "pixeldrain";
  provider: string;
  identity?: string;
  infoHash?: string;
  ids?: string[];
};

export type BookOffer = { plan: BookPlan; unit: number };

type BookDecision = {
  units?: unknown;
  reasons?: unknown;
  outcome?: unknown;
};

export function isBookPlan(value: unknown): value is BookPlan {
  return !!value && typeof value === "object" && (value as { book?: unknown }).book === true;
}

const MAX_BYTES = 128 * 1024 ** 2;
const HEX40 = /^[a-f0-9]{40}$/;
const PIXEL_ID = /^[a-z0-9_-]{4,32}$/i;
const STOPPED = new Set(["stoppedDL", "stoppedUP"]);
const WAITING = /^(?:forced)?metaDL$|^checking|^allocating$|^moving$|^queuedForChecking$/i;
const RUNNING = /^(?:downloading|stalledDL|queuedDL|forcedDL|uploading|stalledUP|queuedUP|forcedUP)$/i;
const ERROR_STATE = /^(?:error|missingFiles)$/i;

function stalled(progress: number, previous: number, since: Date, now = Date.now()) {
  return progress <= previous && now - since.getTime() >= 1800000;
}

function releaseName(name: string) {
  return name
    .normalize("NFKC")
    .replace(/[–—−]/g, "-")
    .replace(/[._]/g, " ")
    .replace(/^(?:\s*\[[^\]]{1,100}\]\s*)+/, "")
    .trim();
}

function matchesTitle(target: Target, name: string) {
  const cleaned = releaseName(name);
  const series = normalize(cleaned);
  const aliases = [target.data.name, ...target.data.aliases]
    .map(normalize)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!aliases.some((alias) => series.startsWith(alias))) return false;
  if (target.data.kind === "manga") {
    const prefix = cleaned.split(/\b(?:v(?:ol(?:ume)?)?|c(?:h(?:apter)?)?)\s*\d|\(\d{4}\)|\[/i)[0];
    if (!aliases.includes(normalize(prefix)) && !/digital|edition|colored/i.test(prefix)) return false;
  }
  if (target.data.kind === "comic") {
    const year = Number(cleaned.match(/\b((?:19|20)\d{2})\b/)?.[1]);
    if (year && year !== target.data.year) return false;
  }
  return true;
}

function exactChapter(kind: BookKind, name: string, unit: number) {
  const cleaned = releaseName(name);
  const pattern =
    kind === "comic"
      ? /#\s*(\d+)(?:\s*-\s*#?(\d+))?/gi
      : /\b(?:c|ch|chapter)\.?\s*(\d+)(?:\s*-\s*(?:c|ch|chapter)?\.?\s*(\d+))?/gi;
  const matches = [...cleaned.matchAll(pattern)];
  if (matches.length !== 1) return false;
  const match = matches[0];
  if (match[2] !== undefined) return false;
  return Number(match[1]) === unit;
}

function bookPath(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 480) return;
  const parts = value.replaceAll("\\", "/").split("/");
  if (!parts.length) return;
  try {
    for (const part of parts) component(part);
  } catch {
    return;
  }
  if (!parts.at(-1)?.toLowerCase().endsWith(".cbz")) return;
  return parts;
}

function pixelIds(hit: Hit) {
  const mirrors = Array.isArray(hit.mirrors) ? hit.mirrors : [];
  const ids: string[] = [];
  for (const mirror of mirrors) {
    if (typeof mirror !== "string" || !mirror.startsWith("pixeldrain:")) continue;
    const id = mirror.slice("pixeldrain:".length);
    if (!PIXEL_ID.test(id) || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length === 3) break;
  }
  return ids;
}

function isNyaa(hit: Hit) {
  return (
    hit.provider === "nyaa" || (hit.provider === "prowlarr" && /^nyaa(?:\.si)?$/i.test(hit.origin ?? ""))
  );
}

export function bookOffer(
  target: Target,
  release: Hit,
  decision: BookDecision | null | undefined,
  pack = false,
): BookOffer | undefined {
  if (target.data.kind !== "comic" && target.data.kind !== "manga") return;
  if (target.data.generated || target.data.retired) return;
  if (release.grant || release.extra || pack) return;
  if (release.seeds === 0) return;
  if (
    release.bytes !== undefined &&
    (!Number.isSafeInteger(release.bytes) || release.bytes < 1 || release.bytes > MAX_BYTES)
  )
    return;
  if (
    target.data.kind === "manga" &&
    ((release.language !== undefined && release.language !== "en") ||
      /(?:\(|\[)[^)\]]*\b(?:japanese|jpn|raws?|spanish|french|german|italian|portuguese|russian|chinese|korean)\b[^)\]]*(?:\)|\])/i.test(
        release.name,
      ))
  )
    return;
  if (!decision || decision.outcome === "reject") return;
  if (
    Array.isArray(decision.reasons) &&
    decision.reasons.some((reason) => /alternate edition/i.test(String(reason)))
  )
    return;
  if (!Array.isArray(decision.units) || decision.units.length !== 1) return;
  const unit = decision.units[0];
  if (!Number.isSafeInteger(unit) || unit < 1 || !target.units.includes(unit)) return;
  if (!matchesTitle(target, release.name) || !exactChapter(target.data.kind, release.name, unit)) return;
  const base = {
    book: true as const,
    title: target.data.id,
    year: target.data.year,
    kind: target.data.kind,
    season: target.season,
    unit,
    name: release.name,
    ...(release.issuer ? { issuer: release.issuer } : {}),
    ...(release.quality !== undefined ? { quality: release.quality } : {}),
    provider: release.provider,
    ...(release.issuer ? { identity: release.provider + "/" + release.issuer } : {}),
  };
  if (isNyaa(release)) {
    if (typeof release.infoHash !== "string" || !HEX40.test(release.infoHash)) return;
    if (release.files !== undefined) {
      if (!Array.isArray(release.files) || release.files.length !== 1) return;
      if (!bookPath(release.files[0])) return;
    }
    return { plan: { ...base, source: "nyaa", infoHash: release.infoHash }, unit };
  }
  if (release.provider === "getcomics") {
    const ids = pixelIds(release);
    if (!ids.length) return;
    return { plan: { ...base, source: "pixeldrain", ids }, unit };
  }
}

function hasSelection(files: { index: number; priority?: number }[], wanted: number) {
  return files.every((file) => (file.index === wanted) === (file.priority ?? 0) > 0);
}

type Download = { data: Buffer; bytes: number };

export class BookAcquisition {
  constructor(
    readonly state: State,
    readonly storage = new Storage(),
    readonly qb = new QBittorrent(),
    private http: typeof fetch = fetch,
  ) {}

  private async stopHash(hash: string) {
    try {
      await this.qb.stop(this.storage, hash);
    } catch (e) {
      if (!(e instanceof Error && e.message === "TORRENT_MISSING")) throw e;
    }
  }

  async stop(job: Job) {
    const plan = job.rule;
    if (!isBookPlan(plan)) return;
    if (plan.source === "nyaa" && plan.infoHash) await this.stopHash(plan.infoHash);
  }

  private async mark(job: Job, state: string, bytes: number) {
    await this.state.pool.query(
      "update acquisition_steps set state=$2,changed=now(),progress=$3,progress_at=case when $3>progress then now() else progress_at end where asset=$1 and request=$4 and key=$5 and revision=$6 and state not in ('stopped','failed','bound')",
      [job.asset, state, bytes, job.request, job.key, job.revision],
    );
  }

  private async nyaa(
    job: Job,
    plan: BookPlan,
    active: () => Promise<boolean>,
  ): Promise<Download | undefined> {
    if (!plan.infoHash || !HEX40.test(plan.infoHash)) throw Error("BAD_MANIFEST");
    const hash = plan.infoHash;
    const existing = await this.qb.managed(this.storage, hash).catch((e) => {
      if (e instanceof Error && e.message === "TORRENT_MISSING") return null;
      throw e;
    });
    if (!existing) {
      if (job.state !== "planned" && stalled(0, job.progress, job.started)) throw Error("STALLED");
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.qb.stage(this.storage, "magnet:?xt=urn:btih:" + hash, true);
      await this.mark(job, "staging", 0);
      return;
    }
    const { files, t } = existing;
    const state = String((t as { state?: unknown } | undefined)?.state ?? "");
    if (WAITING.test(state)) {
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      return;
    }
    if (ERROR_STATE.test(state)) throw Error("TORRENT_INVALID");
    if (!Array.isArray(files) || !files.length) {
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      return;
    }
    if (files.length !== 1) throw Error("UNSUPPORTED_PACK");
    const file = files[0];
    const parts = bookPath(file?.name);
    if (!parts) throw Error("BAD_MANIFEST");
    if (
      !Number.isSafeInteger(file.index) ||
      file.index < 0 ||
      !Number.isSafeInteger(file.size) ||
      file.size < 1 ||
      file.size > MAX_BYTES
    )
      throw Error("BAD_MANIFEST");
    selectPack(files, [file.index]);
    const progress =
      typeof file.progress === "number" && Number.isFinite(file.progress)
        ? Math.min(1, Math.max(0, file.progress))
        : 0;
    const confirmed = hasSelection(files, file.index);
    if (progress === 1 && confirmed) {
      if (typeof t?.hash === "string" && t.hash !== hash) throw Error("BAD_MANIFEST");
      await this.stopHash(hash);
      const dir = await this.storage.dir(["Downloads", "Incomplete"]);
      const path = join(dir, ...parts);
      const stat = await lstat(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size !== file.size ||
        stat.size > MAX_BYTES
      )
        throw Error("BAD_MANIFEST");
      const data = await readFile(path);
      if (data.length !== file.size || data.length > MAX_BYTES) throw Error("BAD_MANIFEST");
      return { data, bytes: data.length };
    }
    if (STOPPED.has(state)) {
      if (!(await active())) throw Error("SEARCH_CHANGED");
      const disk = await this.storage.verify();
      capacity(disk.free, file.size * 3);
      await this.qb.start(this.storage, hash, [file.index], active);
      await this.mark(job, "downloading", Math.floor(progress * file.size));
      return;
    }
    if (RUNNING.test(state)) {
      if (!confirmed) throw Error("SELECTION_NOT_CONFIRMED");
      const bytes = Math.floor(progress * file.size);
      if (stalled(bytes, job.progress, job.started)) throw Error("STALLED");
      await this.mark(job, "downloading", bytes);
      return;
    }
    if (stalled(Math.floor(progress * file.size), job.progress, job.started)) throw Error("STALLED");
  }

  private async downloadPixelDrain(
    plan: BookPlan,
    signal: AbortSignal,
    onProgress: (n: number) => void,
  ): Promise<Download> {
    if (
      !Array.isArray(plan.ids) ||
      !plan.ids.length ||
      plan.ids.length > 3 ||
      plan.ids.some((id) => typeof id !== "string" || !PIXEL_ID.test(id))
    )
      throw Error("BAD_MANIFEST");
    const db = await this.state.pool.connect();
    try {
      if (!(await db.query("select pg_try_advisory_lock(772088) ok")).rows[0]?.ok)
        throw Error("TRANSFER_BUSY");
      const dir = await this.storage.dir(["Downloads", "Incomplete"]);
      let last: unknown;
      let invalid = false;
      for (const id of plan.ids) {
        signal.throwIfAborted();
        const source = new PixelDrain(id, this.http);
        let info: { name: string; bytes: number };
        try {
          info = await source.inspect();
        } catch (e) {
          last = e;
          continue;
        }
        let leaf: string;
        try {
          leaf = component(String(info?.name ?? ""));
        } catch {
          invalid = true;
          continue;
        }
        if (!leaf.toLowerCase().endsWith(".cbz")) {
          invalid = true;
          continue;
        }
        const total = Number(info?.bytes);
        if (!Number.isSafeInteger(total) || total < 1 || total > MAX_BYTES) {
          invalid = true;
          continue;
        }
        capacity((await this.storage.verify()).free, total * 3);
        const key = digest(["book-pixeldrain", id, leaf, String(total)].join("/")).slice(0, 40);
        const part = join(dir, key + ".part");
        const st = await lstat(part).catch((e) => {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          return null;
        });
        if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.size > total))
          throw Error("UNSAFE_PATH");
        try {
          const fd = await open(part, "a+");
          try {
            await resume(
              source,
              {
                length: async () => (await fd.stat()).size,
                append: async (data) => {
                  await this.storage.verify();
                  await fd.writeFile(data);
                },
              },
              total,
              signal,
              onProgress,
            );
            await fd.sync();
          } finally {
            await fd.close();
          }
          await this.storage.verify();
          const data = await readFile(part);
          if (data.length !== total) throw Error("INTERRUPTED");
          return { data, bytes: data.length };
        } catch (e) {
          if (
            signal.aborted ||
            e === undefined ||
            (e instanceof Error && ["RATE_LIMIT", "SIZE_LIMIT", "UNSAFE_PATH"].includes(e.message))
          )
            throw e;
          last = e;
        }
      }
      if (invalid && !last) throw Error("BAD_MANIFEST");
      if (invalid && last instanceof Error && last.message === "BAD_MANIFEST") throw last;
      throw Error("TRANSFER_INTERRUPTED");
    } finally {
      db.release(true);
    }
  }

  private async quarantine(hash: string, data: Buffer) {
    await this.storage.publish(["Quarantine"], hash + ".blocked", data);
  }

  private async validateBook(plan: BookPlan, data: Buffer, hash: string) {
    if (data.length < 1 || data.length > MAX_BYTES) {
      await this.quarantine(hash, data);
      throw Error("BAD_MANIFEST");
    }
    let info: Awaited<ReturnType<typeof inspectBook>>["info"];
    try {
      ({ info } = await inspectBook(data));
    } catch {
      await this.quarantine(hash, data);
      throw Error("QUARANTINED");
    }
    const row = (await this.state.pool.query("select data from titles where id=$1", [plan.title]))
      .rows[0];
    const title = row?.data as Title | undefined;
    if (
      !title ||
      title.id !== plan.title ||
      title.kind !== plan.kind ||
      title.generated ||
      title.retired
    ) {
      await this.quarantine(hash, data);
      throw Error("BAD_METADATA");
    }
    try {
      validateIdentity(title, plan.unit, info);
    } catch {
      await this.quarantine(hash, data);
      throw Error("BAD_METADATA");
    }
  }

  async transfer(job: Job, active: () => Promise<boolean>): Promise<"pending" | "bound"> {
    const plan = job.rule;
    if (!isBookPlan(plan)) throw Error("BAD_MANIFEST");
    if (
      (plan.kind !== "comic" && plan.kind !== "manga") ||
      typeof plan.title !== "string" ||
      !plan.title ||
      !Number.isSafeInteger(plan.unit) ||
      plan.unit < 1 ||
      typeof plan.name !== "string" ||
      !plan.name
    )
      throw Error("BAD_MANIFEST");
    await this.storage.verify();
    if (!(await active())) throw Error("SEARCH_CHANGED");
    let downloaded: Download | undefined;
    if (plan.source === "nyaa") {
      downloaded = await this.nyaa(job, plan, active);
    } else if (plan.source === "pixeldrain") {
      const cancel = new AbortController();
      let running = false;
      let received = 0;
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
        downloaded = await this.downloadPixelDrain(plan, cancel.signal, (n) => {
          received = n;
        });
      } catch (e) {
        if (cancel.signal.aborted && cancel.signal.reason instanceof Error) throw cancel.signal.reason;
        throw e;
      } finally {
        clearInterval(timer);
      }
    } else {
      throw Error("BAD_MANIFEST");
    }
    if (!downloaded) return "pending";
    if (!(await active())) throw Error("SEARCH_CHANGED");
    await this.mark(job, "checking", downloaded.bytes);
    const sha256 = digest(downloaded.data);
    await this.validateBook(plan, downloaded.data, sha256);
    const name = sha256 + ".cbz";
    await this.storage.publish(["Downloads", "Complete"], name, downloaded.data);
    if (!(await active())) throw Error("SEARCH_CHANGED");
    await bind(this.state, this.storage, job.asset, name, sha256, undefined, {
      request: job.request,
      key: job.key,
      revision: job.revision,
      actor: job.actor,
      kind: plan.kind,
      identity: plan.identity,
      hash: plan.source === "nyaa" ? plan.infoHash : undefined,
    });
    return "bound";
  }
}
