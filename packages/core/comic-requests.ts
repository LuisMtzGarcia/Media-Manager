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
  reason?: "comic" | "publisher" | "creator" | "title";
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

type Token = { raw: string; start: number; end: number; lower: string };

function tokensWithPositions(value: string): Token[] {
  const text = cleanText(value);
  const tokens: Token[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)) {
    const raw = match[0];
    tokens.push({
      raw,
      start: match.index ?? 0,
      end: (match.index ?? 0) + raw.length,
      lower: fold(raw),
    });
  }
  return tokens;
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

const exactComicWords = new Set(["comic", "comics", "comicbook", "comicbooks", "comix"]);
// Real title words that happen to be close to "comic". Never treat them as
// misspellings, even in last position.
const realTitleWords = new Set(["cosmic", "conic", "tonic", "comet", "colic"]);

export function isComicWordToken(
  token: string,
  context: { last?: boolean; afterThe?: boolean } = {},
): boolean {
  const value = fold(token);
  if (/['’]/u.test(value)) return false;
  const plain = value.replace(/[^a-z0-9]/g, "");
  if (!plain) return false;
  if (exactComicWords.has(plain)) return true;
  if (realTitleWords.has(plain)) return false;
  if (!(context.last || context.afterThe)) return false;
  if (plain.length >= 7 && plain.length <= 11 && editDistance(plain, "comicbook", 2) <= 2)
    return true;
  if (plain.length >= 4 && plain.length <= 6 && editDistance(plain, "comic", 1) <= 1)
    return true;
  return false;
}

function comicWordIn(text: string): boolean {
  const cleaned = cleanText(text);
  const tokens = tokensWithPositions(cleaned);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const after = cleaned.slice(token.end, token.end + 1);
    if (after === "'" || after === "’") continue;
    const previous = i > 0 ? tokens[i - 1]!.lower : "";
    if (
      isComicWordToken(token.raw, {
        last: i === tokens.length - 1,
        afterThe: previous === "the",
      })
    )
      return true;
  }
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
  [/\bdynamite\s+entertainment\b/i, "Dynamite"],
  [/\bboom!?\s*studios\b/i, "BOOM!"],
  [/\boni\s+press\b/i, "Oni Press"],
  [/\bvaliant\s+comics\b/i, "Valiant"],
  [/\bavatar\s+press\b/i, "Avatar"],
  [/\btitan\s+comics\b/i, "Titan"],
  [/\barchie\s+comics\b/i, "Archie"],
  [/\bfantagraphics\b/i, "Fantagraphics"],
  [/\bhumanoids\b/i, "Humanoids"],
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
  const tokens = tokensWithPositions(cleaned);
  const comicWord = comicWordIn(cleaned);
  const mangaWord = tokens.some((token) => ["manga", "mangas"].includes(token.lower));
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

const exactMediaPattern =
  /\b(?:anime\s+movie|tv\s+show|tv\s+series|comic[-\s]*books?|comicbooks?|comic(?!['’])|manga|movie|film|anime)\b/gi;

export function stripMediaWords(value: string): string {
  const original = cleanText(value);
  let text = original;
  const tokens = tokensWithPositions(text);
  const remove: Array<[number, number]> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (exactComicWords.has(token.lower)) continue;
    const previous = i > 0 ? tokens[i - 1]!.lower : "";
    if (
      isComicWordToken(token.raw, {
        last: i === tokens.length - 1,
        afterThe: previous === "the",
      })
    ) {
      remove.push([token.start, token.end]);
    }
  }
  for (const [start, end] of remove.reverse())
    text = text.slice(0, start) + " " + text.slice(end);
  text = text.replace(/\s+to\s+(?:the\s+|my\s+)?(?:download\s+)?queue\b/i, " ");
  text = text.replace(exactMediaPattern, " ");
  text = text.replace(/\b(?:please|pls|plz)\b/gi, " ");
  text = text.replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(text) && /[\p{L}\p{N}]/u.test(original)) return original;
  return text;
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
  "robert kirkman",
  "fiona staples",
]);

const commonFirstNames = new Set([
  "john",
  "jane",
  "james",
  "robert",
  "michael",
  "david",
  "william",
  "richard",
  "joseph",
  "thomas",
  "charles",
  "chris",
  "daniel",
  "matthew",
  "matt",
  "anthony",
  "mark",
  "paul",
  "steven",
  "andrew",
  "joshua",
  "kenneth",
  "kevin",
  "brian",
  "george",
  "edward",
  "ronald",
  "timothy",
  "jason",
  "jeffrey",
  "ryan",
  "jacob",
  "gary",
  "nicholas",
  "eric",
  "stephen",
  "jonathan",
  "larry",
  "justin",
  "scott",
  "brandon",
  "frank",
  "benjamin",
  "gregory",
  "samuel",
  "raymond",
  "patrick",
  "jack",
  "dennis",
  "jerry",
  "tyler",
  "aaron",
  "jose",
  "adam",
  "henry",
  "nathan",
  "douglas",
  "peter",
  "zachary",
  "kyle",
  "walter",
  "harold",
  "jeremy",
  "ethan",
  "carl",
  "keith",
  "roger",
  "gerald",
  "christian",
  "terry",
  "sean",
  "arthur",
  "austin",
  "noah",
  "lawrence",
  "jesse",
  "joe",
  "bryan",
  "billy",
  "jordan",
  "albert",
  "dylan",
  "bruce",
  "willie",
  "gabriel",
  "logan",
  "alan",
  "juan",
  "wayne",
  "roy",
  "ralph",
  "randy",
  "eugene",
  "vincent",
  "russell",
  "elijah",
  "louis",
  "bobby",
  "philip",
  "johnny",
  "fiona",
  "sarah",
  "emily",
  "mary",
  "anna",
  "emma",
  "olivia",
  "sophia",
  "isabella",
  "ava",
  "mia",
  "charlotte",
  "amelia",
  "harper",
  "evelyn",
  "abigail",
  "ella",
  "elizabeth",
  "camila",
  "luna",
  "sofia",
  "avery",
  "mila",
  "aria",
  "scarlett",
  "penelope",
  "layla",
  "chloe",
  "victoria",
  "madison",
  "eleanor",
  "grace",
  "nora",
  "riley",
  "zoey",
  "hannah",
  "lily",
  "addison",
  "aubrey",
  "natalie",
  "brooklyn",
  "zoe",
  "leah",
  "audrey",
  "claire",
  "allison",
  "samantha",
]);

const nameStopWords = new Set([
  "the",
  "a",
  "an",
  "of",
  "and",
  "or",
  "in",
  "on",
  "at",
  "to",
  "for",
  "from",
  "with",
  "by",
  "vol",
  "volume",
  "issue",
  "chapter",
  "part",
  "book",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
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

function probableTrailingName(
  value: string,
): { start: number; name: string } | undefined {
  const matches = [...value.matchAll(/[\p{L}][\p{L}'’.-]*/gu)];
  if (matches.length < 3) return undefined;
  for (const size of [3, 2]) {
    if (matches.length <= size) continue;
    const slice = matches.slice(-size);
    const words = slice.map((m) => m[0]);
    const lower = words.map((w) => fold(w));
    if (lower.some((w) => nameStopWords.has(w) || /\d/.test(w))) continue;
    if (lower.some((w) => w.length < 2)) continue;
    if (!commonFirstNames.has(lower[0]!)) continue;
    const start = slice[0]!.index ?? 0;
    const before = value.slice(0, start).trim();
    if (!/[\p{L}\p{N}]/u.test(before)) continue;
    return { start, name: words.join(" ") };
  }
  return undefined;
}

export function splitCreator(value: string): {
  rest: string;
  creator?: string;
  probable?: boolean;
} {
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
  const known = trailingKnownCreator(value);
  if (known) {
    const rest = value.slice(0, known.start).replace(/[\s,;:-]+$/g, "").trim();
    return { rest, creator: titleCaseName(known.name) };
  }
  const probable = probableTrailingName(value);
  if (probable) {
    const rest = value.slice(0, probable.start).replace(/[\s,;:-]+$/g, "").trim();
    return { rest, creator: titleCaseName(probable.name), probable: true };
  }
  return { rest: value };
}

export function extractCreator(value: string): string | undefined {
  return splitCreator(stripMediaWords(stripLeadingRequest(value))).creator;
}

function stripPublisherSuffix(value: string): string {
  let text = value;
  text = text.replace(
    /,\s*(?:marvel(?:\s+comics)?|dc(?:\s+comics)?|image(?:\s+comics)?|idw(?:\s+(?:publishing|comics))?|dark\s+horse(?:\s+comics)?|dynamite(?:\s+entertainment)?|boom!?\s+studios|oni\s+press|valiant(?:\s+comics)?|avatar\s+press|titan(?:\s+comics)?|archie(?:\s+comics)?|fantagraphics|humanoids|vertigo|rebellion)\s*$/i,
    "",
  );
  text = text.replace(
    /\s+(?:marvel\s+comics|dc\s+comics|image\s+comics|idw\s+(?:publishing|comics)|dark\s+horse\s+comics|dynamite\s+entertainment|boom!?\s+studios|oni\s+press|valiant\s+comics|avatar\s+press|titan\s+comics|archie\s+comics)\s*$/i,
    "",
  );
  text = text.replace(
    /\s*\(\s*(?:marvel(?:\s+comics)?|dc(?:\s+comics)?|image(?:\s+comics)?|idw(?:\s+(?:publishing|comics))?|dark\s+horse(?:\s+comics)?|dynamite(?:\s+entertainment)?|boom!?\s+studios|oni\s+press|valiant(?:\s+comics)?|avatar\s+press|titan(?:\s+comics)?|archie(?:\s+comics)?|fantagraphics|humanoids|vertigo|rebellion)\s*\)\s*$/i,
    "",
  );
  return text.trim();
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
  text = stripPublisherSuffix(text);
  text = text.replace(/\s+(?:the|a|an)\s*$/i, "");
  text = text.replace(/^[\s,;:.–—-]+|[\s,;:.–—-]+$/g, "");
  text = text.replace(/\s+/g, " ").trim();
  return text;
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

const publisherWordSet = new Set([
  "marvel",
  "dc",
  "image",
  "idw",
  "dark",
  "horse",
  "dynamite",
  "boom",
  "studios",
  "oni",
  "press",
  "valiant",
  "avatar",
  "titan",
  "archie",
  "fantagraphics",
  "humanoids",
  "vertigo",
  "rebellion",
  "comics",
  "comic",
  "publishing",
  "entertainment",
]);

function isPublisherOnlyTitle(title: string): boolean {
  const words = tokensWithPositions(title).map((token) => token.lower);
  return words.length > 0 && words.every((word) => publisherWordSet.has(word));
}

function looksLikeTitle(text: string, signals: ComicSignals): boolean {
  const words = tokensWithPositions(text);
  if (!words.length || words.length > 8) return false;
  if (signals.requestVerb || signals.otherMedia) return false;
  if (/\b(?:18|19|20)\d{2}\b/.test(text)) return false;
  return true;
}

export function analyzeComicRequest(text: string): ComicAnalysis {
  const cleaned = cleanText(text);
  const signals = comicSignals(cleaned);
  const titleBase = stripMediaWords(stripLeadingRequest(cleaned));
  const creatorInfo = splitCreator(titleBase);
  const creator = creatorInfo.creator;
  const title = cleanComicTitle(titleBase)
    .replace(/#\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]*)?/gi, "")
    .replace(/\b(?:issues?|season)\s*#?\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+)?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const mediaOnlyWords = new Set([
    "comic",
    "comics",
    "comicbook",
    "comicbooks",
    "comix",
    "comic",
    "book",
    "manga",
    "movie",
    "film",
    "anime",
    "tv",
    "show",
  ]);
  const requestTokens = tokensWithPositions(stripLeadingRequest(cleaned));
  const mediaOnly =
    requestTokens.length > 0 && requestTokens.every((token) => mediaOnlyWords.has(token.lower));
  const hasTitle = !mediaOnly && /[\p{L}\p{N}]/u.test(title);
  const ordinary = ordinaryChat(cleaned, signals);
  const explicitComic = signals.comicWord || signals.queue || signals.issue;
  let candidate = false;
  let clear = false;
  let ambiguous = false;
  let reason: ComicAnalysis["reason"];
  if (
    signals.publisher &&
    hasTitle &&
    !signals.otherMedia &&
    isPublisherOnlyTitle(title) &&
    !signals.queue &&
    !signals.issue
  ) {
    candidate = true;
    ambiguous = true;
    reason = "publisher";
  } else if (creatorInfo.probable && hasTitle && !signals.otherMedia) {
    candidate = true;
    ambiguous = true;
    reason = "creator";
  } else if (signals.mangaWord && !signals.otherMedia && !explicitComic && hasTitle) {
    candidate = true;
    reason = undefined;
  } else if (explicitComic && !signals.otherMedia && hasTitle) {
    if (signals.comicWord || signals.queue) {
      candidate = true;
      clear = true;
      reason = "comic";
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
    signals.mangaWord && !signals.comicWord && !signals.queue && !signals.issue
      ? "manga"
      : signals.comicWord || signals.queue || signals.issue || signals.publisher
        ? "comic"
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
