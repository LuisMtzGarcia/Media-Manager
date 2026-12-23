import type { PoolClient } from "pg";
import {
  label,
  normalize,
  parse,
  parseBookStatus,
  resolve,
  titleBookStatus,
  type Kind,
  type Title,
} from "./catalog";
import {
  type CollectionAdvice,
  type CollectionRecommendation,
  type EditionCollectionAdvice,
  type OwnedEntry,
  recommendCollection,
  recommendEditionCollection,
} from "./collection";
import {
  type MangaAssetEvidence,
  planMangaCoverage,
  validMangaPublication,
} from "./manga";
import { chooseEditions, type EditionInput } from "./releases";
import type { Hit } from "./selection";

// Collection chat advice is owner-scoped and strictly read-only. Every query is
// bounded, every actor-owned table is filtered by the requesting actor, and the
// pure collection helpers remain advisory: nothing is approved or downloaded.
export const collectionUsage =
  "Use /collection TITLE [season N] (N 1-200) for read-only collection recommendations. TITLE may be a catalog ID or name.";

export const collectionLimits = {
  input: 500,
  titleQuery: 120,
  season: 200,
  units: 500,
  owned: 500,
  discoveries: 80,
  editions: 500,
  recommendations: 8,
  notes: 6,
  editionRows: 4,
  outputChars: 3200,
} as const;

type ParsedCommand = { title: string; season: number };
type LoadedOwned = {
  owned: OwnedEntry[];
  installed: { unit: number; edition?: string; quality?: number }[];
  requestedUnits: number[];
  volumeCoveredUnits: number[];
  pendingUnits: number[];
  evidence: MangaAssetEvidence[];
  skipped: number;
};

const kinds = new Set<Kind>(["movie", "tv", "anime", "animeMovie", "comic", "manga"]);
const editionFormats = new Set<EditionInput["format"]>([
  "issue",
  "chapter",
  "volume",
  "variant",
  "annual",
  "collection",
]);

function hasControl(value: string) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function stripControl(value: string) {
  let cleaned = "";
  for (const character of value) {
    const code = character.charCodeAt(0);
    cleaned += code < 32 || code === 127 ? " " : character;
  }
  return cleaned;
}

function text(value: unknown, max: number) {
  if (typeof value !== "string") return undefined;
  const cleaned = stripControl(value).trim();
  return cleaned ? cleaned.slice(0, max) : undefined;
}

function clip(value: string, max: number) {
  const cleaned = stripControl(value).replace(/\s+/g, " ").trim();
  return cleaned.length <= max ? cleaned : cleaned.slice(0, Math.max(0, max - 3)).trimEnd() + "...";
}

function positiveInteger(value: unknown, max = 2_000_000_000) {
  const number = typeof value === "number" ? value : undefined;
  return number !== undefined && Number.isSafeInteger(number) && number > 0 && number <= max
    ? number
    : undefined;
}

function nonNegativeInteger(value: unknown, max = 2_000_000_000) {
  const number = typeof value === "number" ? value : undefined;
  return number !== undefined && Number.isSafeInteger(number) && number >= 0 && number <= max
    ? number
    : undefined;
}

function finiteNumber(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : undefined;
}

function uniqueUnits(values: unknown[]) {
  return [
    ...new Set(
      values
        .map((value) => positiveInteger(value))
        .filter((value): value is number => value !== undefined),
    ),
  ].sort((a, b) => a - b);
}

function parseTitle(raw: unknown): Title | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const id = text(value.id, 120);
  const name = text(value.name, 200);
  const kind = text(value.kind, 20) as Kind | undefined;
  const year = positiveInteger(value.year, 9999);
  if (!id || !name || !kind || !kinds.has(kind) || !year) return undefined;
  if (value.retired === true) return undefined;
  const title: Title = {
    id,
    name,
    year,
    kind,
    aliases: Array.isArray(value.aliases)
      ? value.aliases
          .map((alias) => text(alias, 180))
          .filter((alias): alias is string => !!alias)
          .slice(0, 50)
      : [],
  };
  const units = Array.isArray(value.units)
    ? uniqueUnits(value.units).slice(0, collectionLimits.units)
    : [];
  if (units.length) title.units = units;
  const released = nonNegativeInteger(value.released, 100_000);
  if (released !== undefined) title.released = released;
  if (Array.isArray(value.seasons)) {
    title.seasons = value.seasons.slice(0, collectionLimits.season).map((season) => {
      if (!season || typeof season !== "object" || Array.isArray(season)) return { released: 0 };
      const info = season as Record<string, unknown>;
      const units = Array.isArray(info.units)
        ? uniqueUnits(info.units).slice(0, collectionLimits.units)
        : [];
      const total = nonNegativeInteger(info.total, 100_000);
      return {
        released: nonNegativeInteger(info.released, 100_000) ?? 0,
        ...(total !== undefined ? { total } : {}),
        ...(units.length ? { units } : {}),
      };
    });
  }
  if (Array.isArray(value.firstVolume)) {
    const firstVolume = uniqueUnits(value.firstVolume).slice(0, collectionLimits.units);
    if (firstVolume.length) title.firstVolume = firstVolume;
  }
  if (Array.isArray(value.absoluteOffsets)) {
    const offsets = value.absoluteOffsets
      .map((offset) => nonNegativeInteger(offset, 100_000))
      .filter((offset): offset is number => offset !== undefined)
      .slice(0, collectionLimits.season);
    if (offsets.length) title.absoluteOffsets = offsets;
  }
  if (value.volumesOnly === true) title.volumesOnly = true;
  if (value.generated === true) title.generated = true;
  if (typeof value.finished === "boolean") title.finished = value.finished;
  if (typeof value.status === "string") title.status = parseBookStatus(value.status);
  else if (value.finished === true) title.status = "finished";
  else if (value.finished === false) title.status = "ongoing";
  const publication = validMangaPublication(value.publication);
  if (publication) title.publication = publication;
  return title;
}

function parseCommand(input: string): ParsedCommand | undefined {
  if (typeof input !== "string") return undefined;
  const raw = input.trim();
  if (!raw || raw.length > collectionLimits.input || hasControl(raw)) return undefined;
  const match = raw.match(/^\/collection(?:\s+(.*))?$/i);
  if (!match) return undefined;
  let rest = (match[1] ?? "").trim().replace(/\s+/g, " ");
  if (!rest) return undefined;
  let season = 1;
  const seasonMatch = rest.match(/\s+season\s+(\S+)$/i);
  if (seasonMatch) {
    if (!/^\d{1,3}$/.test(seasonMatch[1])) return undefined;
    season = Number(seasonMatch[1]);
    if (!Number.isSafeInteger(season) || season < 1 || season > collectionLimits.season)
      return undefined;
    rest = rest.slice(0, seasonMatch.index).trim();
  } else if (/\s+season\s+\d/i.test(rest)) {
    // A numeric season clause with trailing words is malformed, while titles
    // containing the word "season" (for example "A Season to Remember") remain searchable.
    return undefined;
  }
  if (!rest || rest.length > collectionLimits.titleQuery) return undefined;
  return { title: rest, season };
}

function desiredUnits(title: Title, season: number) {
  if (title.kind === "movie" || title.kind === "animeMovie") return { units: [1], limited: false };
  const info = title.seasons?.[season - 1];
  const explicit = uniqueUnits(info?.units ?? title.units ?? []);
  if (explicit.length) {
    return {
      units: explicit.slice(0, collectionLimits.units),
      limited: explicit.length > collectionLimits.units,
    };
  }
  const released = nonNegativeInteger(info?.released ?? title.released ?? 0, 1_000_000) ?? 0;
  const count = Math.min(released, collectionLimits.units);
  return {
    units: Array.from({ length: count }, (_, index) => index + 1),
    limited: released > count,
  };
}

function hasReleaseMetadata(title: Title, season: number) {
  if (title.kind === "movie" || title.kind === "animeMovie") return true;
  const info = title.seasons?.[season - 1];
  return (
    uniqueUnits(info?.units ?? title.units ?? []).length > 0 ||
    info?.released !== undefined ||
    title.released !== undefined
  );
}

function parseHit(raw: unknown): Hit | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const provider = text(value.provider, 60);
  const ref = text(value.ref, 240);
  const name = text(value.name, 200);
  if (!provider || !ref || !name) return undefined;
  const hit: Hit = { provider, ref, name };
  const optionalText = (key: string, max: number) => {
    const parsed = text(value[key], max);
    if (parsed) (hit as Record<string, unknown>)[key] = parsed;
  };
  optionalText("infoHash", 128);
  optionalText("issuer", 120);
  optionalText("language", 40);
  optionalText("origin", 80);
  optionalText("grant", 128);
  optionalText("source", 120);
  optionalText("description", 2048);
  optionalText("edition", 120);
  for (const key of [
    "bytes",
    "seeds",
    "selected",
    "quality",
    "bitrateKbps",
    "runtimeMinutes",
  ] as const) {
    const parsed = finiteNumber(value[key]);
    if (parsed !== undefined) hit[key] = parsed;
  }
  if (typeof value.extra === "boolean") hit.extra = value.extra;
  for (const key of ["files", "mirrors"] as const) {
    if (Array.isArray(value[key])) {
      const list = value[key]
        .map((entry) => text(entry, 240))
        .filter((entry): entry is string => !!entry)
        .slice(0, 25);
      if (list.length) hit[key] = list;
    }
  }
  if (Array.isArray(value.coverage)) {
    const coverage = uniqueUnits(value.coverage).slice(0, collectionLimits.units);
    if (coverage.length) hit.coverage = coverage;
  }
  if (value.volume && typeof value.volume === "object" && !Array.isArray(value.volume)) {
    const volume = value.volume as Record<string, unknown>;
    const number = positiveInteger(volume.number);
    const first = positiveInteger(volume.first);
    const last = positiveInteger(volume.last);
    if (number && first && last && last >= first && last - first <= collectionLimits.units)
      hit.volume = { first, last, number };
  }
  return hit;
}

function ownedEntryPending(entry: OwnedEntry) {
  const state = entry.state?.trim().toLowerCase() ?? "available";
  if (state === "available") return false;
  if (
    [
      "processing",
      "downloading",
      "checking",
      "staging",
      "pending",
      "transferring",
      "queued",
      "running",
      "published",
      "retry",
      "held",
      "covered",
    ].includes(state)
  )
    return true;
  const step = entry.stepState?.trim().toLowerCase();
  const post = entry.postState?.trim().toLowerCase();
  return (
    post === "pending" ||
    post === "working" ||
    post === "held" ||
    post === "handed" ||
    step === "preparing" ||
    step === "predownloading" ||
    step === "prestaged" ||
    step === "prestop" ||
    step === "bound"
  );
}

function parseOwnedRows(rows: unknown[]): LoadedOwned {
  const owned: OwnedEntry[] = [];
  const installed: { unit: number; edition?: string; quality?: number }[] = [];
  const requestedUnits = new Set<number>();
  const volumeCoveredUnits = new Set<number>();
  const pendingUnits = new Set<number>();
  const evidence: MangaAssetEvidence[] = [];
  let skipped = 0;
  const seen = new Set<number>();
  for (const raw of rows.slice(0, collectionLimits.owned)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped++;
      continue;
    }
    const row = raw as Record<string, unknown>;
    const unit = positiveInteger(row.unit);
    if (!unit || seen.has(unit)) {
      skipped++;
      continue;
    }
    seen.add(unit);
    const directValue = row.direct_owned;
    const direct =
      directValue === undefined ||
      directValue === null ||
      directValue === true ||
      directValue === 1 ||
      directValue === "1" ||
      directValue === "t" ||
      directValue === "true";
    if (direct) requestedUnits.add(unit);
    else volumeCoveredUnits.add(unit);
    const state = text(row.state, 40) ?? "available";
    const stateKey = state.trim().toLowerCase();
    const bytes = finiteNumber(row.bytes);
    const source = text(row.source_name, 300);
    const name = source?.split(/[\\/]/).pop()?.trim().slice(0, 200);
    const edition = text(row.edition_id, 90);
    const volumeNumber = positiveInteger(row.volume_number);
    const coveredBy = row.covered_by === true;
    const parentAvailable = text(row.parent_state, 40);
    const stepState = text(row.step_state, 40);
    const postState = text(row.post_state, 40);
    const postError = text(row.post_error, 80);
    const entry: OwnedEntry = {
      unit,
      state,
      ...(bytes !== undefined ? { bytes } : {}),
      ...(name ? { name } : {}),
      ...(edition ? { edition } : {}),
      ...(stepState ? { stepState } : {}),
      ...(postState ? { postState } : {}),
      ...(postError ? { postError } : {}),
    };
    owned.push(entry);
    if (ownedEntryPending(entry)) pendingUnits.add(unit);
    evidence.push({
      unit,
      state,
      ...(edition ? { editionId: edition } : {}),
      ...(volumeNumber ? { volumeNumber } : {}),
      ...(coveredBy ? { coveredBy: true } : {}),
      ...(parentAvailable ? { parentAvailable: parentAvailable.toLowerCase() === "available" } : {}),
    });
    if (stateKey === "available")
      installed.push({ unit, ...(edition ? { edition } : {}) });
  }
  return {
    owned,
    installed,
    requestedUnits: [...requestedUnits].sort((a, b) => a - b),
    volumeCoveredUnits: [...volumeCoveredUnits].sort((a, b) => a - b),
    pendingUnits: [...pendingUnits].sort((a, b) => a - b),
    evidence,
    skipped,
  };
}

function validDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function parseEditions(rows: unknown[]) {
  const editions: EditionInput[] = [];
  let skipped = 0;
  for (const raw of rows.slice(0, collectionLimits.editions)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped++;
      continue;
    }
    const row = raw as Record<string, unknown>;
    const id = text(row.id, 90);
    const format = text(row.format, 20) as EditionInput["format"] | undefined;
    const language = text(row.language, 12);
    const quality = nonNegativeInteger(row.quality, 100);
    const start = positiveInteger(row.start, 100_000);
    const finish = positiveInteger(row.finish, 100_000);
    const released = text(row.released, 10);
    const volume =
      row.volume === undefined || row.volume === null ? undefined : positiveInteger(row.volume, 100_000);
    if (
      !id ||
      !/^[A-Za-z0-9._-]{1,90}$/.test(id) ||
      !format ||
      !editionFormats.has(format) ||
      !language ||
      !/^[a-z]{2}(-[A-Z]{2})?$/.test(language) ||
      quality === undefined ||
      !start ||
      !finish ||
      finish < start ||
      finish - start > collectionLimits.units ||
      !released ||
      !validDay(released) ||
      (format === "volume" && !volume) ||
      (format !== "volume" && format !== "collection" && start !== finish)
    ) {
      skipped++;
      continue;
    }
    editions.push({
      id,
      format,
      language,
      quality,
      start,
      end: finish,
      released,
      ...(volume ? { volume } : {}),
    });
  }
  return { editions, skipped };
}

function formatUnits(values: number[]) {
  const units = uniqueUnits(values);
  if (!units.length) return "none";
  const ranges: string[] = [];
  let start = units[0];
  let previous = start;
  for (const unit of units.slice(1)) {
    if (unit === previous + 1) {
      previous = unit;
      continue;
    }
    ranges.push(start === previous ? String(start) : start + "-" + previous);
    start = previous = unit;
  }
  ranges.push(start === previous ? String(start) : start + "-" + previous);
  const joined = ranges.join(",");
  return joined.length <= 100 ? joined : joined.slice(0, 97) + "...";
}

function recommendationLine(recommendation: CollectionRecommendation) {
  const candidate = recommendation.candidate;
  const warnings = recommendation.warnings.length
    ? " · " + clip(recommendation.warnings.join(" "), 160)
    : "";
  if (recommendation.kind === "missing") {
    if (!candidate)
      return "Missing unit " + recommendation.unit + ": " + clip(recommendation.reason, 280);
    return (
      "Missing unit " +
      recommendation.unit +
      ": candidate " +
      clip(candidate.name, 80) +
      " · key " +
      candidate.key.slice(0, 12) +
      " · " +
      candidate.outcome +
      " · quality " +
      candidate.quality +
      " · " +
      clip(candidate.rankingSummary, 100) +
      " · " +
      (candidate.authorizationRequired
        ? "authorization required"
        : "authorized; confirmation still required") +
      " · advisory only" +
      warnings +
      "."
    );
  }
  const installed = recommendation.installed;
  const installedDetails = installed
    ? [
        installed.name ? clip(installed.name, 70) : "",
        installed.edition ? "edition " + clip(installed.edition, 40) : "",
        "quality " + (installed.quality ?? "unknown"),
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const candidateDetails = candidate
    ? "candidate " +
      clip(candidate.name, 80) +
      " · key " +
      candidate.key.slice(0, 12) +
      " · " +
      candidate.outcome +
      " · quality " +
      candidate.quality +
      " · " +
      clip(candidate.rankingSummary, 100) +
      " · " +
      (candidate.authorizationRequired
        ? "authorization required"
        : "authorized; confirmation still required")
    : "";
  return [
    "Upgrade unit " + recommendation.unit + ":",
    installedDetails ? "installed " + installedDetails : "",
    candidateDetails,
    "Advisory review only; existing media and progress are preserved and no automatic replacement occurs.",
  ]
    .filter(Boolean)
    .join(" ")
    .concat(warnings);
}

function editionLines(advice: EditionCollectionAdvice) {
  const lines: string[] = [];
  lines.push(
    "Editions: missing " +
      advice.missing.length +
      " · upgrades " +
      advice.upgrades.length +
      " · review " +
      advice.requiresReview.length +
      " · unchanged " +
      advice.unchanged.length,
  );
  for (const missing of advice.missing.slice(0, collectionLimits.editionRows))
    lines.push(
      "Edition missing unit " +
        missing.unit +
        ": " +
        (missing.edition
          ? "eligible edition " +
            clip(missing.edition.id, 90) +
            " (quality " +
            missing.edition.quality +
            ") · " +
            missing.edition.format +
            " · units " +
            (missing.edition.start === missing.edition.end
              ? String(missing.edition.start)
              : missing.edition.start + "-" + missing.edition.end) +
            " for review. Advisory only."
          : clip(missing.reason, 220)),
    );
  for (const upgrade of advice.upgrades.slice(0, collectionLimits.editionRows))
    lines.push("Edition upgrade unit " + upgrade.unit + ": " + clip(upgrade.reason, 260));
  for (const review of advice.requiresReview.slice(0, collectionLimits.editionRows))
    lines.push("Edition review unit " + review.unit + ": " + clip(review.reason, 220));
  const hidden =
    Math.max(0, advice.missing.length - collectionLimits.editionRows) +
    Math.max(0, advice.upgrades.length - collectionLimits.editionRows) +
    Math.max(0, advice.requiresReview.length - collectionLimits.editionRows);
  if (hidden) lines.push("... and " + hidden + " more edition item(s) not shown.");
  return lines;
}

function selectNotes(notes: string[]) {
  const priority = notes.filter((note) =>
    /unknown|missing|cannot|pending|skipped|retained|unusable|limited/i.test(note),
  );
  const rest = notes.filter((note) => !priority.includes(note));
  return [...priority, ...rest].slice(0, collectionLimits.notes);
}

function boundOutput(lines: string[]) {
  const output: string[] = [];
  let size = 0;
  for (const line of lines) {
    const clipped = clip(line, 460);
    const cost = clipped.length + (output.length ? 1 : 0);
    if (size + cost > collectionLimits.outputChars - 40) {
      output.push("... output truncated at limit.");
      break;
    }
    output.push(clipped);
    size += cost;
  }
  const result = output.join("\n");
  return result.length <= collectionLimits.outputChars
    ? result
    : result.slice(0, collectionLimits.outputChars);
}

function optionsReply(options: Title[]) {
  return [
    "Multiple catalog titles match. Use /collection <id> [season N]:",
    ...options
      .slice(0, 5)
      .map((title, index) => index + 1 + ". " + clip(label(title), 160) + " · " + clip(title.id, 120)),
  ].join("\n");
}

async function resolveTitle(db: PoolClient, query: string) {
  const exact = await db.query<{ data: unknown }>(
    "select data from titles where id=$1 and data->>'retired' is null limit 1",
    [query],
  );
  const exactTitle = parseTitle(exact.rows[0]?.data);
  if (exactTitle && exactTitle.id === query) return { title: exactTitle };
  const needle = normalize(parse(query).query);
  if (!needle || needle.length > collectionLimits.titleQuery) return {};
  const rows = await db.query<{ data: unknown }>(
    "select t.data from titles t join (select al.title,max(similarity(al.name,$1)) score from aliases al join titles x on x.id=al.title where (al.name % $1 or al.name=$1) and x.data->>'retired' is null group by al.title order by score desc,al.title limit 20) a on a.title=t.id where t.data->>'retired' is null order by a.score desc,t.id limit 20",
    [needle],
  );
  const candidates = rows.rows
    .slice(0, 20)
    .map((row) => parseTitle(row.data))
    .filter((title): title is Title => !!title);
  const resolved = resolve(query, candidates);
  if (resolved.length === 1) return { title: resolved[0] };
  if (resolved.length > 1) return { options: resolved.slice(0, 5) };
  return {};
}

export async function collectionCommand(db: PoolClient, actor: string, input: string): Promise<string> {
  if (typeof actor !== "string" || !actor || actor.length > 200 || hasControl(actor))
    return "Collection advice unavailable.";
  const parsed = parseCommand(input);
  if (!parsed) return collectionUsage;
  const found = await resolveTitle(db, parsed.title);
  if (found.options?.length) return optionsReply(found.options);
  if (!found.title) return "No matching catalog title. " + collectionUsage;
  const title = found.title;
  if (title.seasons) {
    if (!title.seasons.length)
      return (
        clip(label(title), 160) +
        " has no listed seasons. Advisory only; nothing was changed."
      );
    if (parsed.season > title.seasons.length)
      return (
        "Season " +
        parsed.season +
        " is not listed for " +
        clip(label(title), 160) +
        ". Available seasons: 1-" +
        title.seasons.length +
        "."
      );
  } else if (parsed.season !== 1) {
    return clip(label(title), 160) + " has no season " + parsed.season + ".";
  }
  const ownedRows = await db.query(
    "select a.unit,a.state,a.bytes,s.source_name,s.edition_id,s.volume_number,(a.covered_by is not null) as covered_by,p.state as parent_state,st.state as step_state,pt.state as post_state,pt.error as post_error,(exists (select 1 from requests r where r.actor=$1 and r.title=a.title and r.season=a.season and a.unit=any(r.units)) or exists (select 1 from follows f where f.actor=$1 and f.title=a.title and f.season=a.season and (a.unit=any(f.requested) or a.unit=any(f.downloaded) or a.unit=any(f.watched)))) as direct_owned from assets a left join assets p on p.id=a.covered_by and p.title=a.title and p.season=a.season left join sources s on s.asset=coalesce(p.id,a.id) left join acquisition_steps st on st.asset=a.id and exists (select 1 from searches se join requests sr on sr.id=se.request where se.request=st.request and sr.actor=$1 and sr.title=a.title and sr.season=a.season) left join post_transfers pt on pt.asset=a.id and exists (select 1 from searches se join requests pr on pr.id=se.request where se.request=pt.request and pr.actor=$1 and pr.title=a.title and pr.season=a.season) where a.title=$2 and a.season=$3 and (exists (select 1 from requests r where r.actor=$1 and r.title=a.title and r.season=a.season and (a.unit=any(r.units) or (p.id is not null and p.unit=any(r.units)))) or exists (select 1 from follows f where f.actor=$1 and f.title=a.title and f.season=a.season and (a.unit=any(f.requested) or a.unit=any(f.downloaded) or a.unit=any(f.watched) or (p.id is not null and (p.unit=any(f.requested) or p.unit=any(f.downloaded) or p.unit=any(f.watched)))))) order by a.unit limit $4",
    [actor, title.id, parsed.season, collectionLimits.owned],
  );
  const loaded = parseOwnedRows(ownedRows.rows);

  const editionRows =
    title.kind === "comic" || title.kind === "manga"
      ? await db.query(
          "select id,format,language,quality,volume_number as volume,first_unit as start,last_unit as finish,to_char(released,'YYYY-MM-DD') as released from editions where title=$1 order by first_unit,id limit $2",
          [title.id, collectionLimits.editions],
        )
      : { rows: [] };
  const parsedEditions = parseEditions(editionRows.rows);
  const editionById = new Map(parsedEditions.editions.map((entry) => [entry.id, entry]));
  const relatedEdition = (edition: string | undefined, unit: number) => {
    if (!edition) return undefined;
    const match = editionById.get(edition);
    return match && unit >= match.start && unit <= match.end ? match.id : undefined;
  };
  // Only attribute a stored source edition when that edition is present for
  // this title and actually covers the unit; unrelated or malformed edition
  // metadata never marks an unrelated edition as installed.
  for (const entry of loaded.owned) {
    const edition = relatedEdition(entry.edition, entry.unit);
    if (edition) {
      entry.edition = edition;
      if (entry.quality === undefined) {
        const mapping = editionById.get(edition);
        if (mapping) entry.quality = mapping.quality;
      }
    } else delete entry.edition;
  }
  for (const entry of loaded.installed) {
    const edition = relatedEdition(entry.edition, entry.unit);
    if (edition) {
      entry.edition = edition;
      if (entry.quality === undefined) {
        const mapping = editionById.get(edition);
        if (mapping) entry.quality = mapping.quality;
      }
    } else delete entry.edition;
  }

  let desired = desiredUnits(title, parsed.season);
  const releaseMetadata = hasReleaseMetadata(title, parsed.season);
  const mangaPlan =
    title.kind === "manga"
      ? planMangaCoverage({
          title,
          editions: parsedEditions.editions,
          assets: loaded.evidence,
          pending: loaded.pendingUnits,
          limit: collectionLimits.units,
        })
      : undefined;
  if (mangaPlan && mangaPlan.desiredUnits.length) {
    desired = {
      units: mangaPlan.desiredUnits.slice(0, collectionLimits.units),
      limited: mangaPlan.limited || mangaPlan.desiredUnits.length > collectionLimits.units,
    };
  }
  if (
    !desired.units.length &&
    (title.kind === "comic" || title.kind === "manga")
  ) {
    // Without a validated count, only sparse eligible English editions define
    // known units. Never expand a range from an installed issue or latest number.
    const eligible = [...chooseEditions(parsedEditions.editions, title.kind === "manga").keys()]
      .sort((a, b) => a - b);
    const units = eligible.slice(0, collectionLimits.units);
    if (units.length) desired = { units, limited: eligible.length > units.length };
  }
  if (!desired.units.length && !loaded.owned.length)
    return (
      "No released units are listed for " +
      clip(label(title), 160) +
      " season " +
      parsed.season +
      ". Advisory only; nothing was changed."
    );

  const discoveryRows = await db.query(
    "select d.release from discoveries d join searches s on s.request=d.request join requests r on r.id=s.request where r.actor=$1 and r.title=$2 and r.season=$3 and d.attempt=s.attempt and not d.rejected and coalesce(d.decision->>'outcome','')<>'reject' order by s.changed desc,d.priority,d.key limit $4",
    [actor, title.id, parsed.season, collectionLimits.discoveries],
  );
  const discovered: Hit[] = [];
  let skippedDiscoveries = 0;
  for (const row of discoveryRows.rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      skippedDiscoveries++;
      continue;
    }
    const hit = parseHit((row as { release?: unknown }).release);
    if (hit) discovered.push(hit);
    else skippedDiscoveries++;
  }

  const effectiveOwned = [...loaded.owned];
  const effectiveInstalled = [...loaded.installed];
  if (mangaPlan) {
    const ownedByUnit = new Map(effectiveOwned.map((entry) => [entry.unit, entry]));
    const installedByUnit = new Map(effectiveInstalled.map((entry) => [entry.unit, entry]));
    const wanted = new Set(desired.units);
    for (const covered of mangaPlan.installedByUnit) {
      if (!wanted.has(covered.unit)) continue;
      const edition = covered.editions.find((id) => editionById.has(id));
      const mapping = edition ? editionById.get(edition) : undefined;
      const existing = ownedByUnit.get(covered.unit);
      if (existing) {
        if (covered.via === "volume" && edition && mapping) {
          if (!existing.edition) existing.edition = edition;
          if (existing.quality === undefined) existing.quality = mapping.quality;
        }
      } else {
        const synthetic: OwnedEntry = {
          unit: covered.unit,
          state: "available",
          ...(edition ? { edition } : {}),
          ...(mapping ? { quality: mapping.quality } : {}),
        };
        effectiveOwned.push(synthetic);
        ownedByUnit.set(covered.unit, synthetic);
      }
      const installed = installedByUnit.get(covered.unit);
      if (installed) {
        if (covered.via === "volume" && edition && mapping) {
          if (!installed.edition) installed.edition = edition;
          if (installed.quality === undefined) installed.quality = mapping.quality;
        }
      } else {
        effectiveInstalled.push({
          unit: covered.unit,
          ...(edition ? { edition } : {}),
          ...(mapping ? { quality: mapping.quality } : {}),
        });
        installedByUnit.set(covered.unit, effectiveInstalled[effectiveInstalled.length - 1]);
      }
    }
  }

  let advice: CollectionAdvice;
  let editionAdvice: EditionCollectionAdvice | undefined;
  try {
    advice = recommendCollection({
      title,
      season: parsed.season,
      units: desired.units,
      owned: effectiveOwned,
      discovered,
    });
    if (parsedEditions.editions.length && desired.units.length)
      editionAdvice = recommendEditionCollection({
        editions: parsedEditions.editions,
        installed: effectiveInstalled,
        units: desired.units,
        manga: title.kind === "manga",
      });
  } catch {
    return "Collection advice unavailable for this title. No changes were made.";
  }

  const extraNotes: string[] = [];
  if (!releaseMetadata && !mangaPlan?.publicationVerified && (title.kind === "comic" || title.kind === "manga"))
    extraNotes.push(
      "Release coverage has an unknown total; installed issues are not counted as validated releases and noncontiguous issue numbers do not imply missing ranges.",
    );
  if (mangaPlan) extraNotes.push(...mangaPlan.notes);
  if (desired.limited && !mangaPlan?.limited)
    extraNotes.push(
      "Desired units were limited to the first " + collectionLimits.units + " released units.",
    );
  if (loaded.skipped)
    extraNotes.push(
      loaded.skipped + " stored owned-unit row(s) had unusable metadata and were ignored.",
    );
  if (skippedDiscoveries)
    extraNotes.push(
      skippedDiscoveries + " stored discovery candidate(s) had unusable metadata and were ignored.",
    );
  if (parsedEditions.skipped)
    extraNotes.push(
      parsedEditions.skipped + " stored edition row(s) had unusable metadata and were ignored.",
    );
  if (ownedRows.rows.length >= collectionLimits.owned)
    extraNotes.push("Owned-unit inspection was limited to " + collectionLimits.owned + " rows.");
  if (discoveryRows.rows.length >= collectionLimits.discoveries)
    extraNotes.push(
      "Candidate inspection was limited to the first " +
        collectionLimits.discoveries +
        " stored discoveries.",
    );
  if (editionRows.rows.length >= collectionLimits.editions)
    extraNotes.push("Edition inspection was limited to " + collectionLimits.editions + " rows.");

  const lines = [
    clip(label(title), 220) + " · season " + parsed.season + " · advisory only",
    "Read-only advice only: no download, approval, replacement or deletion is started.",
    "Desired " +
      formatUnits(advice.desiredUnits) +
      " · installed " +
      formatUnits(advice.installedUnits) +
      " · pending " +
      formatUnits(advice.pendingUnits) +
      " · missing " +
      formatUnits(mangaPlan ? mangaPlan.missingUnits : advice.missingUnits),
  ];
  const bookStatus = titleBookStatus(title);
  if (title.kind === "comic" || title.kind === "manga") {
    const statusText =
      bookStatus === "finished"
        ? "finished (completed)"
        : bookStatus === "cancelled"
          ? "cancelled (not complete; monitoring stops)"
          : bookStatus === "hiatus"
            ? "hiatus (not finished; monitoring continues without declaring completion)"
            : bookStatus === "ongoing"
              ? "ongoing"
              : "unknown (completion is not assumed)";
    lines.push("Status: " + statusText + ".");
  }
  if (mangaPlan) {
    const publication = mangaPlan.publication;
    if (publication) {
      const state =
        bookStatus === "finished"
          ? "finished"
          : bookStatus === "cancelled"
            ? "cancelled"
            : bookStatus === "hiatus"
              ? "hiatus"
              : bookStatus === "unknown"
                ? "unknown"
                : "ongoing";
      const status = mangaPlan.complete
        ? "collection complete"
        : mangaPlan.caughtUp
          ? "current published chapters covered; " +
            (bookStatus === "hiatus" ? "hiatus" : "ongoing") +
            " series is not complete"
          : mangaPlan.missingUnits.length + " published chapter(s) missing; coverage incomplete";
      lines.push(
        "Publication independently verified through " +
          publication.through +
          " (" +
          state +
          " via " +
          publication.source +
          ") · " +
          status +
          (mangaPlan.limited
            ? " · limited to first " +
              collectionLimits.units +
              " chapters; " +
              (collectionLimits.units + 1) +
              "-" +
              publication.through +
              " not requested"
            : "") +
          ".",
      );
    } else {
      lines.push(
        "Latest published chapter is unresolved; coverage is based only on known chapters and is not confirmed complete.",
      );
    }
  }
  const installedCoverage = new Set(advice.installedUnits);
  const volumeAdded = loaded.volumeCoveredUnits.filter((unit) => installedCoverage.has(unit));
  if (volumeAdded.length)
    lines.push(
      "Requested " +
        formatUnits(loaded.requestedUnits) +
        " · accessible volume coverage " +
        formatUnits(advice.installedUnits) +
        " (adds " +
        formatUnits(volumeAdded) +
        ").",
    );
  if (advice.recommendations.length) {
    lines.push("Recommendations (" + advice.recommendations.length + "):");
    for (const recommendation of advice.recommendations.slice(0, collectionLimits.recommendations))
      lines.push(recommendationLine(recommendation));
    const hidden = advice.recommendations.length - collectionLimits.recommendations;
    if (hidden > 0) lines.push("... and " + hidden + " more recommendation(s) not shown.");
  } else {
    lines.push("No missing-unit or upgrade recommendations.");
  }
  if (editionAdvice) lines.push(...editionLines(editionAdvice));
  const allNotes = [...advice.notes, ...(editionAdvice?.notes ?? []), ...extraNotes];
  const shownNotes = selectNotes(allNotes);
  if (shownNotes.length) {
    lines.push("Notes:");
    for (const note of shownNotes) lines.push("- " + clip(note, 240));
    if (allNotes.length > shownNotes.length)
      lines.push("... and " + (allNotes.length - shownNotes.length) + " more note(s) not shown.");
  }
  return boundOutput(lines);
}
