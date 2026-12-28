import { z } from "zod";
import type { PoolClient } from "pg";
import { catalog, type Title } from "./catalog";
import { generateBook } from "./books";
import { type Grant, manifest } from "./grants";
import {
  movieSubtitleRule,
  pendingSubtitleWorkOf,
  prepare,
  readSubtitleProof,
  subtitleSkippable,
} from "./intake";
import { requiredSubtitleLanguages } from "./movie-preferences";
import { sampleClip } from "./video";
import { type State, digest } from "./state";
import { type Storage, fileHash } from "./storage";
import { control } from "./controls";

export const samples: Title[] = [
  {
    id: "sample:manga",
    name: "Signal Pages",
    year: 2026,
    kind: "manga",
    aliases: [],
    released: 3,
    retired: true,
  },
  {
    id: "sample:anime",
    name: "Meteor Transmission",
    year: 2026,
    kind: "anime",
    aliases: [],
    seasons: [{ total: 2, released: 2 }],
    retired: true,
  },
  {
    id: "sample:movie",
    name: "Midnight Test Pattern",
    year: 2026,
    kind: "movie",
    aliases: [],
    retired: true,
  },
];
const dir = ["Downloads", "Complete"];
async function register(db: PoolClient, entry: Grant, request?: string) {
  const key = digest(JSON.stringify([request ?? null, entry]));
  const saved = await db.query(
    "insert into local_offers(key,title,request,entry) values($1,$2,$3,$4) on conflict do nothing",
    [key, entry.title, request, entry],
  );
  return !!saved.rowCount;
}
export async function localEntries(state: State, request: string, title: string) {
  const { rows } = await state.pool.query(
    "select entry from local_offers where title=$1 and (request is null or request=$2) order by key limit 2001",
    [title, request],
  );
  const parsed = manifest(rows.map((r) => r.entry));
  if (parsed.some((g) => g.title !== title || g.via.type !== "local")) throw Error("BAD_MANIFEST");
  return parsed;
}
type Volume = { volume_number: number; first_unit: number; last_unit: number };
export async function verifiedVolume(
  state: State,
  title: Title,
  unit: number,
  sidecar?: string,
): Promise<(Volume & { edition: string }) | undefined> {
  if (!sidecar?.startsWith("volume-")) return undefined;
  if (title.kind !== "manga" && title.kind !== "comic") throw Error("BAD_MANIFEST");
  const edition = sidecar.slice(7);
  if (!/^[A-Za-z0-9._-]{1,90}$/.test(edition)) throw Error("BAD_MANIFEST");
  const volume = (
    await state.pool.query<Volume>(
      title.kind === "comic"
        ? "select volume_number,first_unit,last_unit from editions where title=$1 and id=$2 and format='collection' and (language='en' or language like 'en-%') and released<=current_date and volume_number>0 and last_unit-first_unit<=500 and $3 between first_unit and last_unit"
        : "select volume_number,first_unit,last_unit from editions where title=$1 and id=$2 and format='volume' and (language='en' or language like 'en-%') and released<=current_date and volume_number>0 and last_unit-first_unit<=500 and $3 between first_unit and last_unit",
      [title.id, edition, unit],
    )
  ).rows[0];
  if (!volume) throw Error("VOLUME_REQUIRED");
  return { ...volume, edition };
}
export async function offerFile(
  state: State,
  storage: Storage,
  request: string,
  unit: number,
  file: string,
  sidecar?: string,
) {
  if (/^[a-f0-9]{8}$/i.test(request)) {
    const matches = await state.pool.query(
      "select request from searches where request::text like $1 limit 2",
      [request.toLowerCase() + "%"],
    );
    if (!matches.rowCount) throw Error("NO_PENDING_SEARCH");
    if (matches.rowCount !== 1) throw Error("FULL_REQUEST_ID_REQUIRED");
    request = matches.rows[0].request;
  }
  z.uuid().parse(request);
  if (!Number.isSafeInteger(unit) || unit < 1) throw Error("INVALID_UNIT");
  const target = (
    await state.pool.query(
      "select t.data,r.season,a.id,a.unit,r.actor,r.subtitle_preference from requests r join titles t on t.id=r.title join assets a on a.title=r.title and a.season=r.season join searches s on s.request=r.id where r.id=$1 and a.unit=$2 and $2=any(r.units) and a.state='needs_source' and s.phase in ('waiting','review','searching')",
      [request, unit],
    )
  ).rows[0];
  if (!target) throw Error("NO_PENDING_SEARCH");
  const t: Title = target.data;
  if (!["manga", "comic"].includes(t.kind) && sidecar?.startsWith("volume-")) throw Error("BAD_MANIFEST");
  const volume = await verifiedVolume(state, t, unit, sidecar);
  if (t.volumesOnly && !volume) throw Error("VOLUME_MANIFEST_REQUIRED");
  const src = await storage.intake(file);
  const sha256 = await fileHash(src.path);
  if (!movieSubtitleRule(t.kind) && !["comic", "manga"].includes(t.kind) && !sidecar)
    throw Error("BAD_MANIFEST");
  let proof: Awaited<ReturnType<typeof readSubtitleProof>> = null;
  if (sidecar) {
    try {
      proof = await readSubtitleProof(storage, sidecar);
    } catch (error) {
      if (!movieSubtitleRule(t.kind) || !subtitleSkippable(error)) throw error;
      proof = null;
    }
  }
  const prepared = await prepare(
    storage,
    target,
    {
      hash: sha256,
      size_bytes: String(src.bytes),
      source_name: file,
      evidence: proof,
      ...(volume ? { volume_number: volume.volume_number } : {}),
    },
    false,
    { requiredLanguages: requiredSubtitleLanguages(target.subtitle_preference) },
  );
  const keepSidecar =
    !!sidecar && !(movieSubtitleRule(t.kind) && pendingSubtitleWorkOf(prepared.subtitleEvidence));
  const [entry] = manifest([
    {
      title: t.id,
      kind: t.kind,
      year: t.year,
      season: target.season,
      unit,
      authorized: true,
      bytes: src.bytes,
      sha256,
      via: { type: "local", file },
      ...(keepSidecar ? { sidecar } : {}),
      name: file,
    },
  ]);
  return state.tx(async (db) => {
    const active = await db.query(
      "select request from searches where request=$1 and phase in ('waiting','review','searching') for update",
      [request],
    );
    if (!active.rowCount) throw Error("SEARCH_CHANGED");
    const added = await register(db, entry, request);
    if (added) await control(db, target.actor, "/retry " + request);
    return { request, unit, sha256, review: "/results " + request.slice(0, 8) };
  });
}

// Install permitted example inputs. Requests, source approvals and execution remain separate.
export async function installSamples(state: State, storage: Storage) {
  const all: Grant[] = [];
  for (const title of samples) {
    const count = title.released ?? title.seasons?.[0].released ?? 1;
    for (let unit = 1; unit <= count; unit++) {
      let data: Buffer, sidecar: string | undefined;
      if (title.kind === "manga") {
        data = await generateBook({ ...catalog[1], name: title.name, year: title.year }, unit);
      } else {
        const anime = title.kind === "anime";
        data = (await sampleClip(storage, 1, anime ? (unit === 1 ? 34 : 36) : 32, anime ? "jpn" : "eng"))
          .bytes;
        const tracks = [];
        for (const language of ["en", "es-MX"]) {
          const body = Buffer.from(
            "1\n00:00:00,100 --> 00:00:02,400\n" +
              (language === "en" ? "Check one" : "Prueba uno") +
              "\n\n2\n00:00:03,000 --> 00:00:05,800\n" +
              (language === "en" ? "Check two" : "Prueba dos") +
              "\n",
          );
          const hash = digest(body),
            name = "check-" + hash + ".srt";
          await storage.publish(dir, name, body);
          tracks.push({ name, hash, language, full: true, forced: false, verifiedDriftMs: 0 });
        }
        sidecar = "proof-" + digest(data) + ".json";
        await storage.publish(
          dir,
          sidecar,
          Buffer.from(JSON.stringify({ verifiedFor: digest(data), tracks })),
        );
      }
      const sha256 = digest(data),
        file = sha256 + (title.kind === "manga" ? ".cbz" : ".mkv");
      await storage.publish(dir, file, data);
      const [entry] = manifest([
        {
          title: title.id,
          kind: title.kind,
          year: title.year,
          season: 1,
          unit,
          authorized: true,
          issuer: "Media Manager generated examples",
          name: title.name + " sample " + unit,
          bytes: data.length,
          sha256,
          via: { type: "local", file },
          sidecar,
        },
      ]);
      all.push(entry);
    }
  }
  await state.tx(async (db) => {
    for (const t of samples) {
      const existing = await db.query(
        "select data=$2::jsonb as same from titles where id=$1 for update",
        [t.id, t],
      );
      if (existing.rowCount && !existing.rows[0].same) throw Error("ID_CONFLICT");
      await state.put(db, t);
    }
    for (const entry of all) await register(db, entry);
  });
  return all;
}
