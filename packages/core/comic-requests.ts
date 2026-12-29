import type { Kind } from "./catalog";

export type ComicSignals = {
  comicWord: boolean;
  mangaWord: boolean;
  publisher?: string;
  queue: boolean;
  issue: boolean;
  requestVerb: boolean;
  otherMedia: boolean;
};

export type ComicAnalysis = {
  candidate: boolean;
  clear: boolean;
  ambiguous: boolean;
  kind: Kind | "guess";
  title: string;
  creator?: string;
  publisher?: string;
  reason?: "comic" | "manga" | "publisher" | "creator" | "title";
  signals: ComicSignals;
};

const cleanText = (value: string) =>
  value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const fold = (value: string) =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "");

function tokensOf(value: string): string[] {
  return cleanText(value).match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)?/gu) ?? [];
}

function editDistance(left: string, right: string, max: number): number {
  if (Math.abs(left.length - right.length) > max) return max + 1;
  let row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const next = [i];
    let best = i;
    for (let j = 1; j <= right.length; j++) {
      const value = Math.min(
        next[j - 1]! + 1,
        row[j]! + 1,
        row[j - 1]! + Number(left[i - 1] !== right[j - 1]),
      );
      next[j] = value;
      if (value < best) best = value;
    }
    if (best > max) return max + 1;
    row = next;
  }
  return row[right.length]!;
}

export function isComicWordToken(token: string): boolean {
  const value = fold(token).replace(/[^a-z0-9]/g, "");
  if (!value) return false;
  if (["comic", "comics", "comicbook", "comicbooks", "comix"].includes(value)) return true;
  if (value.length >= 7 && value.length <= 11 && editDistance(value, "comicbook", 2) <= 2)
    return true;
  if (value.length >= 4 && value.length <= 6 && editDistance(value, "comic", 1) <= 1)
    return true;
  return false;
}

const publisherPatterns: Array<[RegExp, string]> = [
  [/\bmarvel\s+comics\b/i, "Marvel"],
  [/\bmarvel\b/i, "Marvel"],
  [/\bdc\s+comics\b/i, "DC Comics"],
  [/\bdc\b/i, "DC"],
  [/\bimage\s+comics\b/i, "Image Comics"],
  [/\bimage\b/i, "Image"],
  [/\bidw\s+(?:publishing|comics)\b/i, "IDW"],
  [/\bidw\b/i, "IDW"],
  [/\bdark\s+horse(?:\s+comics)?\b/i, "Dark Horse"],
  [/\bdynamite(?:\s+entertainment)?\b/i, "Dynamite"],
  [/\bboom!?\s*studios\b/i, "BOOM!"],
  [/\bvertigo\b/i, "Vertigo"],
  [/\boni\s+press\b/i, "Oni Press"],
  [/\bvaliant(?:\s+comics)?\b/i, "Valiant"],
  [/\bavatar\s+press\b/i, "Avatar"],
  [/\btitan\s+comics\b/i, "Titan"],
  [/\barchie\s+comics\b/i, "Archie"],
  [/\bfantagraphics\b/i, "Fantagraphics"],
  [/\bhumanoids\b/i, "Humanoids"],
  [/\brebellion\b/i, "Rebellion"],
  [/\b2000\s*ad\b/i, "2000 AD"],
];

function publisherOf(text: string): string | undefined {
  for (const [pattern, label] of publisherPatterns) if (pattern.test(text)) return label;
  return undefined;
}

const queuePattern = /\badd\b.{0,160}\bto\s+(?:the\s+|my\s+)?(?:download\s+)?queue\b/i;
const issuePattern = /#\s*\d|\bissues?\b/i;
const requestVerbPattern =
  /^(?:please\s+)?(?:download|get|find|fetch|add|request|pull|search(?:\s+for)?|look\s+up|descargar|descarga|bajar|buscar|encuentra|obtener|añade|agrega|pide)\b/i;
const otherMediaPattern =
  /\b(?:movie|film|flick|tv\s+show|tv\s+series|anime|pel[ií]cula|peli|filme)\b/i;

export function comicSignals(text: string): ComicSignals {
  const cleaned = cleanText(text);
  const tokens = tokensOf(cleaned);
  const comicWord = tokens.some(isComicWordToken);
  const mangaWord = tokens.some((token) => ["manga", "mangas"].includes(fold(token)));
  const publisher = publisherOf(cleaned);
  const queue = queuePattern.test(cleaned);
  const issue = issuePattern.test(cleaned);
  const requestVerb = requestVerbPattern.test(cleaned);
  const otherMedia = otherMediaPattern.test(cleaned);
  return {
    comicWord,
    mangaWord,
    ...(publisher ? { publisher } : {}),
    queue,
    issue,
    requestVerb,
    otherMedia,
  };
}

export function stripLeadingRequest(value: string): string {
  return cleanText(value).replace(
    /^(?:please\s+)?(?:download|get|find|fetch|add|request|pull|search(?:\s+for)?|look\s+up)\s+/i,
    "",
  );
}

export function stripMediaWords(value: string): string {
  let text = cleanText(value);
  text = text.replace(/\s+to\s+(?:the\s+|my\s+)?(?:download\s+)?queue\b/i, " ");
  text = text.replace(
    /\b(?:anime\s+movie|tv\s+show|tv\s+series|comic\s*books?|comicbooks?|comics|comic|manga|movie|film|anime)\b/gi,
    " ",
  );
  text = text.replace(/\S+/g, (word) => {
    const core = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    return core && isComicWordToken(core) ? " " : word;
  });
  text = text.replace(/\b(?:please|pls|plz)\b/gi, " ");
  return text.replace(/\s+/g, " ").trim();
}

const PERSON_WORDS = "[\\p{L}][\\p{L}'’.-]*(?:\\s+[\\p{L}][\\p{L}'’.-]*){1,3}";
const BY_CREATOR = new RegExp(
  `\\bby\\s+(${PERSON_WORDS})(?=\\s*(?:[,;.!?]|$|\\s+(?:the|and|please)\\b))`,
  "iu",
);
const FROM_CREATOR = new RegExp(
  `\\bfrom\\s+(${PERSON_WORDS})(?=\\s*(?:[,;.!?]|$|\\s+(?:the|and|please)\\b))`,
  "iu",
);
const THINK_FROM_CREATOR = new RegExp(
  `\\b(?:i\\s+think\\s+)?(?:it(?:'s|s)?\\s+)?from\\s+(${PERSON_WORDS})(?=\\s*(?:[,;.!?]|$|\\s+(?:the|and|please)\\b))`,
  "iu",
);

const knownCreators = new Set([
  "tom king",
  "matt fraction",
  "matt fraciton",
  "charles soule",
  "barry windsor smith",
  "barry windsor-smith",
  "brian k vaughan",
  "brian michael bendis",
  "jonathan hickman",
  "grant morrison",
  "scott snyder",
  "garth ennis",
  "warren ellis",
  "alan moore",
  "neil gaiman",
  "mark millar",
  "ed brubaker",
  "jeff lemire",
  "kieron gillen",
  "chip zdarsky",
  "donny cates",
  "al ewing",
  "jason aaron",
  "rick remender",
  "greg rucka",
  "tom taylor",
  "james tynion iv",
  "nick spencer",
  "dan slott",
  "zeb wells",
  "kevin smith",
  "frank miller",
  "todd mcfarlane",
  "jim lee",
  "chris claremont",
  "john byrne",
  "alan davis",
  "dave gibbons",
  "jeph loeb",
  "mike mignola",
]);

function titleCaseName(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const first = word.charAt(0);
      const rest = word.slice(1);
      return first.toLocaleUpperCase() + rest.toLocaleLowerCase();
    })
    .join(" ");
}

function trailingKnownCreator(
  value: string,
): { start: number; name: string } | undefined {
  const matches = [...value.matchAll(/[\p{L}][\p{L}'’.-]*/gu)];
  if (matches.length < 3) return undefined;
  for (const size of [4, 3, 2]) {
    if (matches.length <= size) continue;
    const slice = matches.slice(-size);
    const key = slice.map((m) => fold(m[0])).join(" ").replace(/[^a-z0-9]+/g, " ").trim();
    if (!knownCreators.has(key)) continue;
    const start = slice[0]!.index ?? 0;
    return { start, name: slice.map((m) => m[0]).join(" ") };
  }
  return undefined;
}

export function splitCreator(value: string): { rest: string; creator?: string } {
  for (const pattern of [BY_CREATOR, THINK_FROM_CREATOR, FROM_CREATOR]) {
    const match = value.match(pattern);
    if (!match || match.index === undefined) continue;
    if (pattern === FROM_CREATOR && match.index === 0) continue;
    const name = match[1]?.trim();
    if (!name) continue;
    const rest = (value.slice(0, match.index) + " " + value.slice(match.index + match[0].length))
      .replace(/\s+/g, " ")
      .trim();
    return { rest, creator: titleCaseName(name) };
  }
  const trailing = trailingKnownCreator(value);
  if (trailing) {
    const name = trailing.name;
    const rest = value.slice(0, trailing.start).replace(/[\s,;:-]+$/g, "").trim();
    return { rest, creator: titleCaseName(name) };
  }
  return { rest: value };
}

export function extractCreator(value: string): string | undefined {
  return splitCreator(cleanText(value)).creator;
}

const canonicalTitles: Record<string, string> = {
  theboys: "The Boys",
  ythelastman: "Y: The Last Man",
  blame: "BLAME!",
  ultimatefantasticfour: "Ultimate Fantastic Four",
  marvelzombies: "Marvel Zombies",
  "30daysofnight": "30 Days of Night",
  darthvader: "Darth Vader",
  civilwar: "Civil War",
  youngavengers: "Young Avengers",
  hawkeye: "Hawkeye",
  wolverine: "Wolverine",
  wolverinetheorigin: "Wolverine: Origin",
  wolverineorigin: "Wolverine: Origin",
  wolverinesnikt: "Wolverine: Snikt!",
  monster: "Monster",
  nyx: "NYX",
  omegamen: "Omega Men",
  mistermiracle: "Mister Miracle",
};

function canonicalTitle(value: string): string {
  const key = fold(value).replace(/[^a-z0-9]/g, "");
  return canonicalTitles[key] ?? value;
}

function stripPublisherEdges(value: string): string {
  let text = value;
  const keepLeadingMarvel = /^marvel\s+zombies\b/i.test(text);
  for (let i = 0; i < 2; i++) {
    const before = text;
    text = text.replace(
      /^(?:marvel\s+comics|marvel|dc\s+comics|dc|image\s+comics|image|idw(?:\s+(?:publishing|comics))?|dark\s+horse(?:\s+comics)?|dynamite(?:\s+entertainment)?|boom!?\s+studios|vertigo|oni\s+press|valiant(?:\s+comics)?|avatar\s+press|titan\s+comics|archie\s+comics|fantagraphics|humanoids|rebellion)\b[\s,:;-]+/i,
      (match) => (keepLeadingMarvel && /^marvel/i.test(match) ? match : ""),
    );
    text = text.replace(
      /[\s,:;-]+(?:marvel\s+comics|marvel|dc\s+comics|dc|image\s+comics|image|idw(?:\s+(?:publishing|comics))?|dark\s+horse(?:\s+comics)?|dynamite(?:\s+entertainment)?|boom!?\s+studios|vertigo|oni\s+press|valiant(?:\s+comics)?|avatar\s+press|titan\s+comics|archie\s+comics|fantagraphics|humanoids|rebellion)\b[\s,:;-]*$/i,
      "",
    );
    if (text === before) break;
  }
  return text;
}

export function cleanComicTitle(value: string): string {
  let text = cleanText(value);
  const split = splitCreator(text);
  text = split.rest;
  text = text.replace(/\b(?:please|pls|plz)\b/gi, " ");
  text = text.replace(/,\s*the\s+(?:old|original|first|best|new|latest|classic)\b[^,]*$/i, "");
  text = text.replace(
    /\s+the\s+(?:old|original|first|best|new|latest|classic)\b[^,]*\bone\s*$/i,
    "",
  );
  text = text.replace(/\s+the\s+first\s+appearance\s+of\b.*$/i, "");
  text = text.replace(
    /\s+the\s+(?:japanese|english|spanish|french|german|italian|original|uncensored|colored|coloured|deluxe|omnibus)\s*$/i,
    "",
  );
  text = stripPublisherEdges(text);
  text = text.replace(/\s+(?:the|a|an)\s*$/i, "");
  text = text.replace(/^[\s,;:.–—-]+|[\s,;:.–—-]+$/g, "");
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return canonicalTitle(text);
}

const ordinaryPhrases = new Set([
  "what is new",
  "whats new",
  "what's new",
  "what is downloading",
  "what's downloading",
  "whats downloading",
  "status",
  "thanks",
  "thank you",
  "yes",
  "no",
  "ok",
  "okay",
  "sure",
  "cancel",
  "stop",
  "help",
  "start",
  "hi",
  "hello",
  "hey",
  "hola",
  "gracias",
  "maybe",
  "storage",
  "good morning",
  "good evening",
  "good afternoon",
  "good night",
  "how are you",
  "que tal",
  "qué tal",
  "buenos dias",
  "buenos días",
  "como estas",
  "cómo estás",
  "mis solicitudes",
  "mis descargas",
  "descargas",
  "cola",
  "queue",
  "downloads",
  "requests",
  "searches",
  "lookups",
  "test",
  "ping",
  "lol",
  "hmm",
  "uh",
  "um",
  "please",
  "por favor",
  "nada",
  "nope",
  "nah",
  "si",
  "sí",
  "claro",
  "vale",
  "perfecto",
  "genial",
  "bien",
  "mal",
  "adios",
  "adiós",
  "chao",
  "list",
  "show",
  "never mind",
  "nevermind",
  "forget it",
  "no thanks",
  "no thank you",
  "no gracias",
  "thanks a lot",
  "thank u",
  "thx",
  "ty",
  "np",
  "no problem",
  "you're welcome",
  "your welcome",
  "de nada",
  "alright",
  "fine",
  "good",
  "bad",
  "wow",
  "whoa",
  "huh",
  "wait",
  "what",
  "no se",
  "no sé",
  "image",
  "an image",
  "the image",
  "send image",
  "send an image",
  "send me an image",
]);

function ordinaryChat(text: string, signals: ComicSignals): boolean {
  const folded = fold(cleanText(text));
  if (!folded) return true;
  if (/^[\d\s.,!?-]+$/.test(folded)) return true;
  if (signals.comicWord || signals.queue) return false;
  if (/[?¿]/.test(text)) return true;
  if (
    /^(?:what|whats|what's|how|why|when|where|who|which|is|are|do|does|did|can|could|will|would|should|have|has|am|was|were|show|list|tell|give|find me|any|status|estado|qué|que|cómo|como|cuándo|cuando|dónde|donde|quién|quien|cuál|cual)\b/i.test(
      folded,
    )
  )
    return true;
  if (
    /^(?:i|you|we|they|he|she|it|this|that|there|these|those)\b/i.test(folded)
  )
    return true;
  if (ordinaryPhrases.has(folded)) return true;
  if (
    /^(?:hi|hello|hey|hola|buenas|buenos\s+d[ií]as|good\s+(?:morning|evening|afternoon|night)|thanks|thank\s+you|gracias|ok|okay|sure|great|cool|nice|maybe|later|bye|goodbye|adios|adiós)\b/i.test(
      folded,
    )
  )
    return true;
  return false;
}

function looksLikeTitle(text: string, signals: ComicSignals): boolean {
  const words = tokensOf(text);
  if (!words.length || words.length > 8) return false;
  if (signals.requestVerb || signals.otherMedia) return false;
  if (/\b(?:18|19|20)\d{2}\b/.test(text)) return false;
  return true;
}

export function analyzeComicRequest(text: string): ComicAnalysis {
  const cleaned = cleanText(text);
  const signals = comicSignals(cleaned);
  const creator = extractCreator(cleaned);
  const title = cleanComicTitle(stripMediaWords(stripLeadingRequest(cleaned)));
  const hasTitle = /[\p{L}\p{N}]/u.test(title);
  const ordinary = ordinaryChat(cleaned, signals);
  const explicitComic = signals.comicWord || signals.queue || signals.issue || signals.mangaWord;
  let candidate = false;
  let clear = false;
  let ambiguous = false;
  let reason: ComicAnalysis["reason"];
  if (explicitComic && !signals.otherMedia && hasTitle) {
    if (signals.comicWord || signals.queue || signals.mangaWord) {
      candidate = true;
      clear = true;
      reason = signals.mangaWord && !signals.comicWord && !signals.queue ? "manga" : "comic";
    } else if (signals.issue && !ordinary) {
      candidate = true;
      clear = true;
      reason = "comic";
    }
  }
  if (!candidate && !signals.otherMedia && hasTitle && !ordinary) {
    if (signals.publisher && !explicitComic) {
      candidate = true;
      ambiguous = true;
      reason = "publisher";
    } else if (creator && !explicitComic) {
      candidate = true;
      ambiguous = true;
      reason = "creator";
    } else if (
      !signals.publisher &&
      !explicitComic &&
      !creator &&
      !signals.requestVerb &&
      looksLikeTitle(cleaned, signals)
    ) {
      candidate = true;
      ambiguous = true;
      reason = "title";
    }
  }
  const kind: Kind | "guess" =
    signals.comicWord || signals.queue || signals.issue || signals.publisher
      ? "comic"
      : signals.mangaWord
        ? "manga"
        : "guess";
  return {
    candidate,
    clear,
    ambiguous,
    kind,
    title,
    ...(creator ? { creator } : {}),
    ...(signals.publisher ? { publisher: signals.publisher } : {}),
    ...(reason ? { reason } : {}),
    signals,
  };
}

export function comicScopeLabel(scope: Record<string, unknown>): string {
  if (typeof scope.issueFrom === "number" && typeof scope.issueTo === "number")
    return ` #${scope.issueFrom}-${scope.issueTo}`;
  if (typeof scope.issue === "number") return ` #${scope.issue}`;
  if (typeof scope.year === "number") return ` (${scope.year})`;
  return "";
}
