import { digest } from "./state";
import { normalize, type Title } from "./catalog";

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
};
export type Verdict = {
  key: string;
  hit: Hit;
  units: number[];
  outcome: "reject" | "review" | "eligible";
  reasons: string[];
  quality: number;
};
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
  const list = [
    ...(edition ? [[t.name, edition], ...aliases.map((a) => [a, edition])] : []),
    ...suffix.slice(0, 3).map((x) => [t.name, x]),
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
function matchesEdition(name: string, edition: string) {
  const needle = edition
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[._'’]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!needle) return false;
  const hay =
    " " +
    name
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[._'’]/g, " ")
      .replace(/\s+/g, " ")
      .trim() +
    " ";
  return needle.split(" ").every((token) => hay.includes(" " + token + " "));
}
function quality(h: Hit, t: Title, edition?: string) {
  if (h.grant && h.quality !== undefined) return h.quality;
  const n = h.name.toLowerCase(),
    anime = t.kind.startsWith("anime");
  const res = /2160p|\b4k\b/.test(n) ? 4 : /1080p/.test(n) ? 3 : /720p/.test(n) ? 2 : 1;
  const remux = /\bremux\b/.test(n),
    bd = /\b(?:blu[- .]?ray|bd|bdrip)\b/.test(n);
  if (t.kind === "manga")
    return (/digital/i.test(n) ? 40 : 0) + (/\bv(?:ol)?\.?\s*\d/i.test(n) ? 20 : 0);
  if (t.kind === "comic") return /digital/i.test(n) ? 10 : 0;
  if (anime)
    return (
      (remux ? 0 : bd ? 400 : /web/.test(n) ? 300 : 200) + res * 10 + Number(/atmos/.test(n))
    );
  const criterion = /(?:^|[^a-z0-9])criterion(?:[^a-z0-9]|$)/i.test(n);
  const uhd =
    /2160p/.test(n) ||
    (/\b4k\b/.test(n) && !/\b4k\b[\s._-]*(?:restor|remaster)/.test(n));
  const videoRes = uhd ? 4 : /1080p/.test(n) ? 3 : /720p/.test(n) ? 2 : 1;
  const hdr =
    uhd && /\bhdr(?:10)?\+?\b|\b(?:dv|dovi)\b|dolby[\s._-]*vision/.test(n);
  const sub =
    videoRes * 100 +
    Number(remux) * 50 +
    Number(/\b(dv|dovi|dolby vision)\b/.test(n)) * 10 +
    Number(/atmos/.test(n));
  const bytes =
    typeof h.bytes === "number" && Number.isFinite(h.bytes) ? Math.max(0, h.bytes) : 0;
  const tech = hdr
    ? 2_000_000_000 + sub
    : Math.min(Math.floor(bytes / 2 ** 20), 1_000_000) * 1000 + sub;
  const band = criterion
    ? uhd
      ? 15_000_000_000
      : 12_000_000_000
    : edition
      ? matchesEdition(h.name, edition)
        ? 9_000_000_000
        : 6_000_000_000
      : 0;
  return band + tech;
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
  let match: number[] = [];
  if (h.grant && h.coverage) match = units.filter((n) => h.coverage?.includes(n));
  else {
    if (!title) bad("different title");
    if (
      /\b(trailer|teaser|featurette|sample|recap|creditless|ncop|nced|ova|oad|bonus only|annual|variant|team[- ]up|raws? only)\b/i.test(
        name,
      )
    )
      bad("special or unrelated edition");
    const year = Number(name.match(/\b((?:19|20)\d{2})\b/)?.[1]);
    if (!episodic && t.kind !== "manga" && year && year !== t.year) bad("wrong year or run");
    if (!year && !episodic && t.kind !== "manga") reasons.push("verify year");
    if (/colored|colour|director.s cut|extended|alternate cut|omnibus|tpb/i.test(name))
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
      const m = name.match(
        t.kind === "comic"
          ? /#\s*(\d+)(?:\s*-\s*#?(\d+))?/i
          : /\b(?:c|ch|chapter)\s*(\d+)(?:\s*-\s*(?:c|ch)?(\d+))?/i,
      );
      const vol = name.match(/\bv(?:ol(?:ume)?)?\s*(\d+)(?:\s*-\s*v?(\d+))?/i);
      if (m) match = units.filter((x) => x >= Number(m[1]) && x <= Number(m[2] ?? m[1]));
      else if (vol) {
        if (t.kind === "comic") bad("collection instead of issues");
        if (units.includes(1) && Number(vol[1]) > 1) bad("volume one missing");
        reasons.push("verify chapter coverage");
      } else reasons.push("unit mapping required");
      if (t.kind === "manga") {
        if (h.language && h.language !== "en") bad("not English");
        if (!h.language) reasons.push("verify English pages");
        const prefix = name.split(/\b(?:v(?:ol(?:ume)?)?|c(?:h(?:apter)?)?)\s*\d|\(\d{4}\)|\[/i)[0];
        if (vol && !aliases.includes(normalize(prefix)) && !/digital|edition|colored/i.test(prefix))
          bad("possible spin-off");
      }
      if (m && !match.length) bad("no requested units");
    }
    if (!match.length) reasons.push("unknown coverage");
    if (!h.issuer) reasons.push("unknown source");
    if (h.seeds === 0) reasons.push("no confirmed seeder");
    reasons.push("needs authorized file manifest");
  }
  if (h.grant && !match.length) bad("no requested units");
  return {
    hit: h,
    key: fingerprint(h),
    units: match,
    outcome: reject ? "reject" : h.grant ? "eligible" : "review",
    quality: quality(h, t, target.edition),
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
