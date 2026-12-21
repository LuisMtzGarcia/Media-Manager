import { digest } from "./state";
import { catalog, normalize, type Title } from "./catalog";
import {
  checkMovieTitle,
  parseReleaseEvidence,
  rankMovieRelease,
  type RankingExplanation,
} from "./ranking";

export type Target = {
  data: Title;
  season: number;
  units: number[];
  edition?: string;
  requested?: number[];
  volumes?: Map<string, { first: number; last: number; number: number }>;
};
export type Hit = {
  provider: string;
  ref: string;
  name: string;
  bytes?: number;
  infoHash?: string;
  seeds?: number;
  issuer?: string;
  files?: string[];
  mirrors?: string[];
  language?: string;
  origin?: string;
  // Only a locally checked rights manifest can set these fields.
  grant?: string;
  coverage?: number[];
  selected?: number;
  extra?: boolean;
  volume?: { first: number; last: number; number: number };
  quality?: number;
  // Reliable release metadata for ranking. Subtitle availability is never an input.
  source?: string;
  bitrateKbps?: number;
  description?: string;
  edition?: string;
  runtimeMinutes?: number;
};
export type Verdict = {
  key: string;
  hit: Hit;
  units: number[];
  outcome: "reject" | "review" | "eligible";
  reasons: string[];
  quality: number;
  ranking: RankingExplanation;
};
// Indexers often normalize titles to plain words. Keep one bounded movie
// variant that drops internal apostrophes and turns commas into word spaces.
function movieTitleVariant(name: string) {
  return name
    .normalize("NFKC")
    .replace(/(?<=[\p{L}\p{N}])['\u2018\u2019`](?=[\p{L}\p{N}])/gu, "")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function queries(target: Target) {
  const { data: t, season, units } = target;
  const n = Math.min(...units),
    p = String(n).padStart(2, "0"),
    s = "S" + String(season).padStart(2, "0");
  const groups: Record<Title["kind"], string[]> = {
    comic: [t.year + " " + n, String(t.year), "", "#" + n, p.padStart(3, "0"), "Complete"],
    manga: ["c" + p.padStart(3, "0"), "", "v" + p, "English", "Digital", "Complete"],
    movie: [String(t.year), "", t.year + " Remux", "2160p", "1080p"],
    tv: [s + "E" + p, s, "", "Season " + season, s + " Complete"],
    anime: [
      s + "E" + p,
      "",
      s,
      "Season " + season,
      ...(season === 1 || t.absoluteOffsets?.[season - 1] !== undefined
        ? ["- " + String(n + (t.absoluteOffsets?.[season - 1] ?? 0)).padStart(2, "0")]
        : []),
      "Batch",
      "BD",
    ],
    animeMovie: [String(t.year), "", "Movie", "BD", "1080p"],
  };
  const suffix = groups[t.kind];
  const aliases = [...new Set(t.aliases.filter((a) => a.trim() && a !== t.name))].sort().slice(0, 4);
  const edition = target.edition?.trim();
  const original = t.name.replace(/\s+/g, " ").trim();
  const variant = t.kind === "movie" ? movieTitleVariant(t.name) : "";
  const stripped = variant && variant !== original ? variant : "";
  const list = [
    ...(edition ? [[t.name, edition], ...aliases.map((a) => [a, edition])] : []),
    ...suffix
      .slice(0, 3)
      .flatMap((x, index) =>
        index === 0 && stripped
          ? [
              [t.name, x],
              [stripped, x],
            ]
          : [[t.name, x]],
      ),
    ...aliases.map((a) => [a, ""]),
    ...suffix.slice(3).map((x) => [t.name, x]),
    ...aliases.map((a) => [a, suffix[0]]),
  ];
  return [...new Set(list.map(([a, b]) => (a + " " + b).replace(/\s+/g, " ").trim().slice(0, 160)))];
}
export function identity(h: Hit) {
  return h.issuer ? h.provider + "/" + h.issuer : undefined;
}
export function fingerprint(h: Hit) {
  // The same authorized file can appear via several listings or vanish from the index.
  if (h.grant && h.volume)
    return digest(
      JSON.stringify([h.grant, h.volume.number, h.volume.first, h.volume.last, h.extra]),
    ).slice(0, 24);
  if (h.grant) return digest("manifest/" + h.grant).slice(0, 24);
  return digest(
    JSON.stringify([
      h.provider,
      h.ref,
      h.issuer,
      h.infoHash,
      h.name,
      h.bytes,
      h.grant,
      h.coverage,
      h.selected,
      h.extra,
    ]),
  ).slice(0, 24);
}
export function evaluateQuality(t: Title, h: Hit, edition?: string) {
  return qualityDetails(h, t, edition);
}
function qualityDetails(
  h: Hit,
  t: Title,
  edition?: string,
): { quality: number; ranking: RankingExplanation } {
  if (h.grant && h.quality !== undefined) {
    const evidence = parseReleaseEvidence(h, edition);
    const cutNote = edition?.trim() ? " · " + evidence.cut.label : "";
    return {
      quality: h.quality,
      ranking: {
        score: h.quality,
        band: "grant",
        summary: "owner manifest quality " + h.quality + cutNote,
        reasons: [
          "authorized manifest quality supplied by owner",
          ...(edition?.trim() && evidence.cut.state !== "match" ? [evidence.cut.label] : []),
        ],
        evidence,
      },
    };
  }
  if (t.kind === "movie" || t.kind === "tv") {
    const ranking = rankMovieRelease(t, h, edition);
    return { quality: ranking.score, ranking };
  }
  const n = h.name.toLowerCase();
  const res = /2160p|\b4k\b/.test(n) ? 4 : /1080p/.test(n) ? 3 : /720p/.test(n) ? 2 : 1;
  const remux = /\bremux\b/.test(n),
    bd = /\b(?:blu[- .]?ray|bd|bdrip)\b/.test(n);
  let score: number;
  let summary: string;
  if (t.kind === "manga") {
    score = (/digital/i.test(n) ? 40 : 0) + (/\bv(?:ol)?\.?\s*\d/i.test(n) ? 20 : 0);
    summary = "manga · " + (/digital/i.test(n) ? "digital" : "scan") + " edition";
  } else if (t.kind === "comic") {
    score = /digital/i.test(n) ? 10 : 0;
    summary = "comic · " + (score ? "digital" : "standard") + " edition";
  } else {
    score =
      (remux ? 0 : bd ? 400 : /web/.test(n) ? 300 : 200) + res * 10 + Number(/atmos/.test(n));
    summary =
      "anime · " +
      (remux ? "remux" : bd ? "BD" : /web/.test(n) ? "web" : "encode") +
      " · " +
      (res === 4 ? "2160p" : res === 3 ? "1080p" : res === 2 ? "720p" : "SD");
  }
  return {
    quality: score,
    ranking: {
      score,
      band: "other",
      summary,
      reasons: ["non-movie policy unchanged"],
    },
  };
}
function multipleRuns(t: Title) {
  const names = new Set([t.name, ...t.aliases].map(normalize).filter(Boolean));
  return catalog.some(
    (other) =>
      other.kind === t.kind &&
      other.year !== t.year &&
      [other.name, ...other.aliases].some((name) => names.has(normalize(name))),
  );
}
function ongoingComic(t: Title, year: number) {
  if (t.kind !== "comic" || t.retired || year <= t.year || multipleRuns(t)) return false;
  const meta = t as Title & { finished?: boolean; ongoing?: boolean; status?: string };
  if (typeof meta.finished === "boolean") return meta.finished === false;
  if (meta.ongoing !== undefined) return meta.ongoing === true;
  if (typeof meta.status === "string")
    return /^(?:ongoing|continuing|running|present)$/i.test(meta.status.trim());
  // Built-in catalog titles carry no explicit status. Only allow a recent
  // known unique run; unknown same-title releases and old finished runs fail.
  return (
    year - t.year <= 2 &&
    catalog.some((other) => other.id === t.id && other.year === t.year && other.kind === t.kind)
  );
}
function bareComicHeading(name: string, aliases: string[]) {
  const tokens = name.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [];
  const known = new Set(aliases);
  let matched = 0;
  let joined = "";
  for (let index = 0; index < tokens.length; index++) {
    joined += normalize(tokens[index]);
    if (known.has(joined)) matched = index + 1;
  }
  if (!matched) return false;
  const rest = tokens.slice(matched);
  const issue = rest[0];
  if (!issue || !/^0*[1-9]\d{0,4}$/.test(issue) || /^(?:19|20)\d{2}$/.test(issue)) return false;
  return !rest.slice(1).some((token) => /^\d{1,5}$/.test(token) && !/^(?:19|20)\d{2}$/.test(token));
}
function fileChapter(t: Title, file: string) {
  const aliases = [...new Set([t.name, ...t.aliases].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const cleaned = file
    .normalize("NFKC")
    .replace(/\(\s*\d+(?:\.\d+)?\s*[KMGT]?i?B\s*\)\s*$/i, " ")
    .replace(/\s+\d+(?:\.\d+)?\s*[KMGT]?i?B\s*$/i, " ")
    .replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "")
    .replace(/[._]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  const tokens = cleaned.split(" ");
  for (const alias of aliases) {
    let joined = "";
    for (let i = 0; i < tokens.length; i++) {
      joined = normalize(joined + " " + tokens[i]);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined !== alias) continue;
      const next = tokens[i + 1];
      if (!next || /^v(?:ol(?:ume)?)?\.?\s*\d/i.test(next)) return undefined;
      if (/^v(?:ol(?:ume)?)?\.?$/i.test(next)) return undefined;
      const marker = next.match(/^(?:c|ch|chapter)\.?\s*(\d+)$/i);
      if (marker) {
        const number = Number(marker[1]);
        return number >= 1 && number <= 100000 ? number : undefined;
      }
      if (/^(?:c|ch|chapter)\.?$/i.test(next) && /^\d{1,5}$/.test(tokens[i + 2] ?? "")) {
        const number = Number(tokens[i + 2]);
        return number >= 1 && number <= 100000 ? number : undefined;
      }
      const bare = next.match(/^#?(\d{1,5})$/);
      if (!bare) return undefined;
      const number = Number(bare[1]);
      return number >= 1 && number <= 100000 ? number : undefined;
    }
  }
  return undefined;
}
function inspect(target: Target, h: Hit): Verdict {
  const { data: t, season, units } = target;
  const name = h.name
    .normalize("NFKC")
    .replace(/[–—−]/g, "-")
    .replace(/[._]/g, " ")
    .replace(/^(?:\s*\[[^\]]{1,100}\]\s*)+/, "")
    .trim();
  const aliases = [t.name, ...t.aliases].map(normalize).filter(Boolean);
  const reasons: string[] = [];
  let reject = false;
  const bad = (s: string) => {
    reasons.push(s);
    reject = true;
  };
  const video = !["comic", "manga"].includes(t.kind),
    episodic = !!(t.kind === "anime" || t.kind === "tv");
  const series = normalize(name);
  const title = aliases.sort((a, b) => b.length - a.length).find((x) => series.startsWith(x));
  const qualityInfo = qualityDetails(h, t, target.edition);
  const cut = qualityInfo.ranking.evidence?.cut;
  const savedCut =
    t.kind === "movie" &&
    !!target.edition?.trim() &&
    cut &&
    ["conflict", "ambiguous", "unknown"].includes(cut.state);
  let match: number[] = [];
  if (h.grant && h.coverage) match = units.filter((n) => h.coverage?.includes(n));
  else {
    if (t.kind === "movie") {
      const check = checkMovieTitle(name, [t.name, ...t.aliases], t.year);
      if (!title && !check.matched) bad("different title");
      if (check.issue) bad(check.issue);
      if (check.verifyYear) reasons.push("verify year");
    } else {
      if (!title) bad("different title");
      const year = Number(name.match(/\b((?:19|20)\d{2})\b/)?.[1]);
      if (!episodic && t.kind !== "manga" && year && year !== t.year) {
        if (!(t.kind === "comic" && ongoingComic(t, year))) bad("wrong year or run");
      }
      if (!year && !episodic && t.kind !== "manga") reasons.push("verify year");
      if (t.kind === "comic" && title) {
        const cut = name.indexOf("#");
        if (cut >= 0) {
          const heading = name
            .slice(0, cut)
            .replace(/\b(?:19|20)\d{2}\b/g, " ")
            .trim();
          if (!aliases.includes(normalize(heading))) bad("spin-off or different title");
        } else if (!bareComicHeading(name, aliases)) {
          // GetComics file names may omit "#": "Absolute Batman 025 (2026)".
          // The exact full title/alias must be followed by one standalone positive
          // issue token; continuations, years, ranges, collections and variants fail.
          bad("spin-off or different title");
        }
      }
    }
    if (
      /\b(trailer|teaser|featurette|sample|recap|creditless|ncop|nced|ova|oad|bonus only|annual|variant|team[- ]up|raws? only)\b/i.test(
        name,
      )
    )
      bad("special or unrelated edition");
    if (
      t.kind === "comic" &&
      /\b(?:tpb|trade paperback|omnibus|collected (?:edition|volume)|graphic novel|deluxe edition)\b/i.test(
        name,
      )
    )
      bad("collection instead of issues");
    if (
      t.kind === "comic" &&
      /\b(?:virgin|incentive|retailer|foil|sketch|facsimile|reprints?|second\s+printing|2nd\s+printing|3rd\s+printing|4th\s+printing|cover\s+[a-h]|[a-h]\s+cover)\b/i.test(
        name,
      )
    )
      bad("special or unrelated edition");
    if (
      /colored|colour|director.s cut|extended|alternate cut|omnibus|tpb/i.test(name) &&
      !(t.kind === "movie" && cut?.state === "match")
    )
      reasons.push("alternate edition");
    if (video) {
      if (/\b(camrip|hdcam|telesync|cam)\b/i.test(name)) bad("ineligible video source");
      const ep = name.match(/\bS(\d{1,3})(?:E(\d{1,4})(?:\s*-\s*E?(\d+))?)?/i);
      const sn = Number(
        ep?.[1] ??
          name.match(/\bseason\s*(\d+)/i)?.[1] ??
          name.match(/\b(\d+)(?:st|nd|rd|th)\s*season/i)?.[1],
      );
      if (!episodic && sn) bad("episodic release");
      if (episodic) {
        if (sn && sn !== season) bad("wrong season");
        const absolute = name.match(/\s-\s*(\d{1,4})(?:v\d)?(?:\s|\[|$)/i);
        const offset = t.absoluteOffsets?.[season - 1] ?? (season === 1 ? 0 : undefined);
        if (!sn && t.kind === "anime" && absolute && offset !== undefined)
          match = units.filter((x) => x + offset === Number(absolute[1]));
        if (!sn && !match.length) reasons.push("episode mapping required");
        if (ep?.[2]) match = units.filter((x) => x >= Number(ep[2]) && x <= Number(ep[3] ?? ep[2]));
        else if (sn) match = units;
        if (
          !match.length &&
          (ep?.[2] || (!sn && t.kind === "anime" && absolute && offset !== undefined))
        )
          bad("no requested episodes");
      } else match = units;
      reasons.push("verify audio, video and both subtitles");
    } else {
      const vol = name.match(/\bv(?:ol(?:ume)?)?\.?\s*(\d+)(?:\s*-\s*v?(\d+))?/i);
      let ranges: [number, number][] = [];
      if (t.kind === "comic") {
        const m = name.match(/#\s*(\d+)(?:\s*-\s*#?(\d+))?/i);
        if (m) ranges.push([Number(m[1]), Number(m[2] ?? m[1])]);
      } else {
        for (const m of name.matchAll(
          /\b(?:c|ch|chapter)\.?\s*(\d+)(?:\s*-\s*(?:c|ch)?\.?\s*(\d+))?/gi,
        ))
          ranges.push([Number(m[1]), Number(m[2] ?? m[1])]);
        if (vol) {
          const suffix = name.match(
            /\bv(?:ol(?:ume)?)?\.?\s*\d+(?:\s*-\s*v?\d+)?((?:\s*,\s*\d+(?:\s*-\s*\d+)?)+)/i,
          );
          if (suffix)
            for (const m of suffix[1].matchAll(/(\d+)(?:\s*-\s*(\d+))?/g))
              ranges.push([Number(m[1]), Number(m[2] ?? m[1])]);
        }
        ranges = ranges.filter(([first, last]) => first >= 1 && last >= first && last <= 100000);
      }
      if (ranges.length) {
        const mixed = t.kind === "manga" && !!vol;
        const backed = mixed
          ? new Set(
              (h.files ?? [])
                .map((file) => fileChapter(t, file))
                .filter((n): n is number => n !== undefined),
            )
          : undefined;
        match = units.filter(
          (x) =>
            ranges.some(([first, last]) => x >= first && x <= last) &&
            (!backed || backed.has(x)),
        );
        if (!match.length) {
          if (vol && t.kind === "manga") {
            if (units.includes(1) && Number(vol[1]) > 1) bad("volume one missing");
            reasons.push("verify chapter coverage");
          } else bad("no requested units");
        }
      } else if (vol) {
        if (t.kind === "comic") bad("collection instead of issues");
        if (units.includes(1) && Number(vol[1]) > 1) bad("volume one missing");
        reasons.push("verify chapter coverage");
      } else reasons.push("unit mapping required");
      if (t.kind === "manga") {
        if (h.language && h.language !== "en") bad("not English");
        if (!h.language) reasons.push("verify English pages");
        const prefix = name
          .split(
            /\b(?:v(?:ol(?:ume)?)?|c(?:h(?:apter)?)?)\.?\s*\d|\(\s*(?:19|20)\d{2}|\[\s*(?:19|20)\d{2}|\b(?:19|20)\d{2}\b|\[/i,
          )[0]
          .replace(/\b(?:digital|colored|coloured|edition|scan|scanlation)\b/gi, " ");
        if (!aliases.includes(normalize(prefix))) bad("possible spin-off");
      }
    }
    if (!match.length) reasons.push("unknown coverage");
    if (!h.issuer) reasons.push("unknown source");
    if (h.seeds === 0) reasons.push("no confirmed seeder");
    reasons.push("needs authorized file manifest");
  }
  if (h.grant && !match.length) bad("no requested units");
  if (t.kind === "movie" && !!target.edition?.trim() && cut?.state === "ambiguous")
    bad("ambiguous alternate cut");
  if (savedCut && cut) {
    if (cut.state === "conflict")
      reasons.push("alternate cut (" + cut.release.join("/") + ")");
    else if (cut.state === "ambiguous") {
      if (!reasons.includes("ambiguous alternate cut")) reasons.push("ambiguous alternate cut");
    } else if (cut.state === "unknown") reasons.push("requested edition not confirmed");
  }
  reasons.push("ranking: " + qualityInfo.ranking.summary);
  return {
    hit: h,
    key: fingerprint(h),
    units: match,
    outcome: reject ? "reject" : h.grant ? "eligible" : "review",
    quality: qualityInfo.quality,
    ranking: qualityInfo.ranking,
    reasons,
  };
}
export function decide(t: Target, hits: Hit[]) {
  const weight = { eligible: 0, review: 1, reject: 2 };
  const movie = t.data.kind === "movie";
  const sorted = hits
    .map((h) => inspect(t, h))
    .sort(
      (a, b) =>
        (movie
          ? Number(a.outcome === "reject") - Number(b.outcome === "reject")
          : weight[a.outcome] - weight[b.outcome]) ||
        Number(!!b.units.length) - Number(!!a.units.length) ||
        Number(a.hit.seeds === 0) - Number(b.hit.seeds === 0) ||
        b.quality - a.quality ||
        // Movies choose edition and quality first; an existing grant only breaks equal-quality ties.
        (movie ? weight[a.outcome] - weight[b.outcome] : 0) ||
        b.units.length - a.units.length ||
        Number((b.hit.seeds ?? 1) > 0) - Number((a.hit.seeds ?? 1) > 0) ||
        Number(!!a.hit.extra) - Number(!!b.hit.extra) ||
        (a.hit.selected ?? a.hit.bytes ?? Infinity) - (b.hit.selected ?? b.hit.bytes ?? Infinity) ||
        Number(b.hit.provider === "pixeldrain") - Number(a.hit.provider === "pixeldrain") ||
        a.key.localeCompare(b.key),
    );
  const seen = new Set<string>();
  return sorted.filter(({ hit: h, key }) => {
    const id = h.grant ? key : (h.infoHash ?? h.provider + ":" + h.ref);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
