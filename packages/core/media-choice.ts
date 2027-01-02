import { normalize, type Title } from "./catalog";

export type MediaChoiceKind = "manga" | "anime";

type Token = { raw: string; lower: string };

const fold = (value: string) =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "");

function tokenize(value: string): Token[] {
  const tokens: Token[] = [];
  for (const match of value.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)) {
    const raw = match[0];
    tokens.push({ raw, lower: fold(raw) });
  }
  return tokens;
}

export function isLocalWebActor(actor: string) {
  return actor === "local" || actor.startsWith("web:");
}

const EXPLICIT_MANGA = new Set(["manga", "mangas"]);
const EXPLICIT_ANIME = new Set(["anime", "animes"]);
const READ_CUES = new Set(["read", "reading", "reads"]);
// Chapter words only act as a read cue when followed by a unit number;
// "future chapters only" is a qualifier and must not resolve the kind.
// Volume/vol are unit qualifiers: they do not decide the kind on their own,
// but a read/reading cue resolves them to the manga chapter-unit path.
const NUMBERED_READ_WORDS = new Set(["chapter", "chapters", "ch"]);
const VOLUME_UNIT_WORDS = new Set(["volume", "volumes", "vol"]);
const WATCH_CUES = new Set(["watch", "watching", "watched", "episode", "episodes"]);
const OTHER_MEDIA_WORDS = new Set([
  "movie",
  "movies",
  "film",
  "films",
  "flick",
  "pelicula",
  "peli",
  "filme",
  "comic",
  "comics",
  "comicbook",
  "comicbooks",
  "comix",
  "tv",
  "show",
]);

// Edge tokens that describe the request, media cue or connector rather than the
// title. They are only stripped from the edges so literal title words such as
// "Read or Die" or "Watch Dogs" survive when the original query matches.
const EDGE_FILLER = new Set([
  "please",
  "pls",
  "plz",
  "hey",
  "hi",
  "yo",
  "ok",
  "okay",
  "so",
  "i",
  "we",
  "want",
  "wanna",
  "would",
  "like",
  "need",
  "to",
  "can",
  "could",
  "will",
  "you",
  "u",
  "let",
  "me",
  "help",
  "looking",
  "for",
  "download",
  "get",
  "find",
  "fetch",
  "add",
  "request",
  "pull",
  "search",
  "look",
  "up",
  "the",
  "a",
  "an",
]);
const EDGE_CONNECTORS = new Set(["and", "or", "with"]);
const EDGE_CUES = new Set([
  ...EXPLICIT_MANGA,
  ...EXPLICIT_ANIME,
  ...READ_CUES,
  ...NUMBERED_READ_WORDS,
  ...VOLUME_UNIT_WORDS,
  ...WATCH_CUES,
]);
const EDGE_STOP = new Set([...EDGE_FILLER, ...EDGE_CONNECTORS, ...EDGE_CUES]);

function titleTokenSequences(titles: Title[]): string[][] {
  const seen = new Set<string>();
  const sequences: string[][] = [];
  for (const title of titles) {
    if (title.retired) continue;
    for (const name of [title.name, ...(title.aliases ?? [])]) {
      if (typeof name !== "string" || !name.trim()) continue;
      const tokens = tokenize(name).map((token) => token.lower);
      if (!tokens.length) continue;
      const key = tokens.join("\u0000");
      if (seen.has(key)) continue;
      seen.add(key);
      sequences.push(tokens);
    }
  }
  return sequences.sort((left, right) => right.length - left.length);
}

function tokenMentions(tokens: Token[], titles: Title[]): boolean[] {
  const masked = new Array<boolean>(tokens.length).fill(false);
  for (const sequence of titleTokenSequences(titles)) {
    for (let start = 0; start + sequence.length <= tokens.length; start++) {
      let match = true;
      for (let offset = 0; offset < sequence.length; offset++) {
        if (tokens[start + offset]!.lower !== sequence[offset]) {
          match = false;
          break;
        }
      }
      if (!match) continue;
      for (let offset = 0; offset < sequence.length; offset++) masked[start + offset] = true;
    }
  }
  return masked;
}

export type MediaSignals = {
  explicitManga: boolean;
  explicitAnime: boolean;
  readCue: boolean;
  watchCue: boolean;
  conflicted: boolean;
  kind?: MediaChoiceKind;
};

// Inspect cue words outside explicit title mentions so "Watchmen" is never a
// watch cue and a title such as "Read or Die" does not resolve itself to manga.
export function mediaSignals(text: string, titles: Title[]): MediaSignals {
  const tokens = tokenize(text);
  const masked = tokenMentions(tokens, titles);
  let explicitManga = false;
  let explicitAnime = false;
  let readCue = false;
  let watchCue = false;
  for (let index = 0; index < tokens.length; index++) {
    if (masked[index]) continue;
    const token = tokens[index]!.lower;
    const next = index + 1 < tokens.length && !masked[index + 1] ? tokens[index + 1]!.lower : "";
    if (EXPLICIT_MANGA.has(token)) explicitManga = true;
    else if (EXPLICIT_ANIME.has(token)) explicitAnime = true;
    else if (READ_CUES.has(token)) readCue = true;
    else if (NUMBERED_READ_WORDS.has(token) && /^\d+$/.test(next)) readCue = true;
    else if (WATCH_CUES.has(token)) watchCue = true;
  }
  const wantsManga = explicitManga || readCue;
  const wantsAnime = explicitAnime || watchCue;
  return {
    explicitManga,
    explicitAnime,
    readCue,
    watchCue,
    conflicted: wantsManga && wantsAnime,
    ...(wantsManga && !wantsAnime
      ? { kind: "manga" as const }
      : wantsAnime && !wantsManga
        ? { kind: "anime" as const }
        : {}),
  };
}

export function hasMediaChoiceTokens(text: string): boolean {
  return tokenize(text).some((token) => EDGE_CUES.has(token.lower));
}

export function hasNonAnimeMangaMediaWords(text: string): boolean {
  return tokenize(text).some((token) => OTHER_MEDIA_WORDS.has(token.lower));
}

// True when a non-manga/anime media word appears outside catalog title names
// or aliases. Words that belong to a title such as "Comic Party" are ignored;
// explicit phrases such as "Solo Leveling comic" remain explicit.
export function hasUnaccountedNonAnimeMangaMediaWords(text: string, titles: Title[]): boolean {
  const tokens = tokenize(text);
  const masked = tokenMentions(tokens, titles);
  return tokens.some(
    (token, index) => !masked[index] && OTHER_MEDIA_WORDS.has(token.lower),
  );
}

// Compact per-question answers. The global mediaAnswerKind mapping stays
// untouched for pendingComic and other existing questions.
export function compactMediaAnswer(value: string): MediaChoiceKind | undefined {
  const normalized = value.trim().replace(/[.!]+$/g, "").replace(/\s+/g, " ");
  if (/^(?:1|1\s+manga|manga|mangas)$/i.test(normalized)) return "manga";
  if (/^(?:2|2\s+anime|anime|animes)$/i.test(normalized)) return "anime";
  return undefined;
}

export function mediaChoiceQuestion(title: string): string {
  return `"${title}" is available as both manga and anime. Reply 1 Manga, 2 Anime, cancel.`;
}

export type MangaAnimeCollision = {
  key: string;
  name: string;
  manga: Title[];
  anime: Title[];
};

function normalizedTitleKeys(item: Title): string[] {
  const keys = new Set<string>();
  for (const name of [item.name, ...(item.aliases ?? [])]) {
    if (typeof name !== "string" || !name.trim()) continue;
    const key = normalize(name);
    if (key) keys.add(key);
  }
  return [...keys];
}

export function findMangaAnimeCollision(
  items: Title[],
  options: { year?: number; query?: string } = {},
): MangaAnimeCollision | undefined {
  const groups = new Map<string, { manga: Title[]; anime: Title[] }>();
  for (const item of items) {
    if (item.retired) continue;
    if (item.kind !== "manga" && item.kind !== "anime") continue;
    if (options.year !== undefined && item.year !== options.year) continue;
    for (const key of normalizedTitleKeys(item)) {
      let group = groups.get(key);
      if (!group) {
        group = { manga: [], anime: [] };
        groups.set(key, group);
      }
      if (item.kind === "manga") group.manga.push(item);
      else group.anime.push(item);
    }
  }
  const collisions = new Map<string, MangaAnimeCollision>();
  for (const [key, group] of groups) {
    if (!group.manga.length || !group.anime.length) continue;
    const signature = [
      group.manga.map((entry) => entry.id).sort().join(","),
      group.anime.map((entry) => entry.id).sort().join(","),
    ].join("|");
    if (collisions.has(signature)) continue;
    const matchingName =
      options.query?.trim() ||
      (group.manga.find((entry) => normalize(entry.name) === key)?.name ??
        group.anime.find((entry) => normalize(entry.name) === key)?.name ??
        group.manga[0]!.name);
    collisions.set(signature, {
      key,
      name: matchingName,
      manga: group.manga,
      anime: group.anime,
    });
  }
  const values = [...collisions.values()];
  return values.length === 1 ? values[0] : undefined;
}

function trimLeadingTokens(tokens: Token[], stop: Set<string>) {
  let index = 0;
  while (index < tokens.length && stop.has(tokens[index]!.lower)) index++;
  return tokens.slice(index);
}

function trimTrailingTokens(tokens: Token[], stop: Set<string>) {
  let index = tokens.length;
  while (index > 0 && stop.has(tokens[index - 1]!.lower)) index--;
  return tokens.slice(0, index);
}

function singleLeadingCue(tokens: Token[]) {
  let index = 0;
  while (index < tokens.length && EDGE_FILLER.has(tokens[index]!.lower)) index++;
  if (index < tokens.length && EDGE_CUES.has(tokens[index]!.lower)) index++;
  return tokens.slice(index);
}

// Ordered title-query candidates for requests whose clean query includes cue
// words or explicit media words. The original clean query is tried separately
// first so literal titles keep precedence.
export function mediaTitleQueryCandidates(clean: string): string[] {
  const tokens = tokenize(clean);
  if (!tokens.length) return [];
  const candidates: string[] = [];
  const add = (value: Token[]) => {
    const query = value
      .map((token) => token.raw)
      .join(" ")
      .trim();
    if (query && !candidates.includes(query)) candidates.push(query);
  };
  const single = singleLeadingCue(tokens);
  add(trimTrailingTokens(single, EDGE_STOP));
  add(trimTrailingTokens(tokens, EDGE_STOP));
  const withoutLeading = trimLeadingTokens(tokens, EDGE_STOP);
  add(withoutLeading);
  add(trimTrailingTokens(withoutLeading, EDGE_STOP));
  return candidates;
}

export function mediaFollowUpUnit(unit: string | undefined, kind: MediaChoiceKind): string | undefined {
  if (!unit) return undefined;
  const match = unit.match(/(\d+)/);
  if (!match) return undefined;
  const number = match[1]!;
  if (kind === "anime") return `episode ${number}`;
  // Manga has only chapter-unit intent; route volume/vol to the same unit path.
  return `chapter ${number}`;
}

export function normalizeVolumeUnits(text: string): string {
  return text.replace(/\b(?:volumes?|vol)\.?\s*#?(\d+)\b/gi, "chapter $1");
}

export function mediaFollowUpText(input: {
  title: string;
  kind: MediaChoiceKind;
  year?: number;
  unit?: string;
  qualifier?: string;
}): string {
  const unit = mediaFollowUpUnit(input.unit, input.kind);
  return [
    "download",
    input.title,
    ...(input.year !== undefined ? [String(input.year)] : []),
    input.kind,
    ...(unit ? [unit] : []),
    ...(input.qualifier ? [input.qualifier] : []),
  ].join(" ");
}

export function hasLeadingMediaCue(text: string): boolean {
  const value = text
    .trim()
    .replace(/^(?:(?:please|pls|plz|hey|hi|yo|ok|okay|so)[,\s]+)+/i, "");
  return /^(?:(?:can|could|would|will)\s+(?:you|u)\s+(?:please\s+)?|(?:i|we)\s+(?:want|wanna|would\s+like|'d\s+like|need)\s+(?:to\s+)?|(?:i'?m|i\s+am)\s+looking\s+for\s+|(?:help\s+me\s+)?(?:to\s+)?)?(?:read|reading|watch|watching)\b/i.test(
    value,
  );
}

export function hasExplicitNonAnimeMangaKind(text: string): boolean {
  return /\b(?:movie|film|flick|pel[ií]cula|peli|filme|comics?|comic\s*books?|comicbooks?|comix|tv(?:\s+(?:show|series))?)\b/i.test(
    text,
  );
}

export function bareYearMovieOnly(text: string, intent: {
  year?: number;
  subtitleLanguage?: string;
  audio?: string;
  director?: string;
  platform?: string;
}): boolean {
  return (
    intent.year !== undefined &&
    !intent.subtitleLanguage &&
    !intent.audio &&
    !intent.director &&
    !intent.platform &&
    !/\b(?:movie|film|flick|pel[ií]cula|peli|filme)\b/i.test(text)
  );
}
