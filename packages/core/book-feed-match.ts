import { normalize, type Title } from "./catalog";
import { isOpmWebcomicReleaseName, isOpmWebcomicTitle } from "./book-feed-opm";
import { component } from "./storage";

const SMALL_CAP_LETTERS: Record<string, string> = {
  "\uA730": "f", "\uA731": "s", "\uA7AF": "q", "\uAB53": "x", "\uA7B3": "x",
  "\u1D00": "a", "\u1D01": "ae", "\u1D02": "ae", "\u1D03": "b",
  "\u1D04": "c", "\u1D05": "d", "\u1D06": "d", "\u1D07": "e",
  "\u1D08": "e", "\u1D09": "i", "\u1D0A": "j", "\u1D0B": "k",
  "\u1D0C": "l", "\u1D0D": "m", "\u1D0E": "n", "\u1D0F": "o",
  "\u1D10": "o", "\u1D11": "o", "\u1D12": "o", "\u1D13": "o",
  "\u1D14": "oe", "\u1D15": "ou", "\u1D16": "o", "\u1D17": "o",
  "\u1D18": "p", "\u1D19": "r", "\u1D1A": "r", "\u1D1B": "t",
  "\u1D1C": "u", "\u1D1D": "u", "\u1D1E": "u", "\u1D1F": "m",
  "\u1D20": "v", "\u1D21": "w", "\u1D22": "z", "\u1D23": "z",
  "\u1D24": "z", "\u1D25": "l", "\u1D26": "l", "\u1D27": "l",
  "\u1D28": "l", "\u1D29": "l", "\u1D2A": "l", "\u1D2B": "l",
  "\u026A": "i", "\u029C": "h", "\u0280": "r", "\u028F": "y",
  "\u0274": "n", "\u0261": "g", "\u0262": "g", "\u029F": "l",
  "\u0299": "b", "\u0251": "a", "\u0276": "oe", "\u026B": "l",
};
const OBFUSCATED_LATIN =
  /[\u1D00-\u1D2B\u1D2C-\u1D6A\u0250-\u02AF\uA720-\uA7FF\u2100-\u214F\uAB30-\uAB6F]/u;
function normalizeSmallCaps(value: string) {
  return value.replace(
    /[\uA730\uA731\uA7AF\uA7B3\uAB53\u1D00-\u1D2B\u026A\u029C\u0280\u028F\u0274\u0261\u0262\u029F\u0299\u0251\u0276\u026B]/g,
    (char) => SMALL_CAP_LETTERS[char] ?? char,
  );
}
function foldMetadata(value: string) {
  return normalizeSmallCaps(
    value
      .normalize("NFKC")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/\p{M}/gu, ""),
  );
}
const LANGUAGE_METADATA_WORDS = new Set(
  (
    "spanish espanol espanola espanolas espanoles castellano castellana spanisch " +
    "portuguese portugues portuguesa portuguesas portugueses portugues " +
    "french francais francais frances francesa francesas franceses " +
    "german deutsch deutsche deutscher deutsches deutschen aleman alemana alemanas alemanes alemao alema " +
    "italian italiano italiana italianos italianas " +
    "japanese japonais japonais japones japonesa japonesas japoneses " +
    "japan arabic arab arabe arabes nonenglish multilanguage multilingual multi " +
    "chinese chines chinesa chino chinos china latino latina tibetan " +
    "korean coreano coreana coreanos coreanas russian ruso rusa rusos rusas " +
    "polish polaco polaca polacos polacas polski polska " +
    "turkish turco turca turcos turcas turk turkiye " +
    "indonesian indonesio indonesia vietnamese vietnamita " +
    "thai tailandes tailandesa hindi hindustani hindu " +
    "espanhol espanhola espagnol espagnole espagnols espagnoles spagnolo spagnola spagnoli spagnole " +
    "melayu catala indo chichewa oromo " +
    "japonaise japonaises russe russes chinois chinoise chinoises " +
    "coreen coreenne coreens coreennes vietnamien vietnamienne vietnamiens vietnamiennes " +
    "turc turque turques polonais polonaise polonaises " +
    "latinoamerica latinoamericana latinoamericano latinoamericanos latinoamericanas " +
    "franzosisch franzosische franzosischer franzosisches franzosischen " +
    "japanisch japanische japanischer japanisches japanischen " +
    "chinesisch chinesische chinesischer chinesisches chinesischen " +
    "koreanisch koreanische koreanischer koreanisches koreanischen " +
    "russisch russische russischer russisches russischen " +
    "polnisch polnische polnischer polnisches polnischen " +
    "turkisch turkische turkischer turkisches turkischen " +
    "portugiesisch portugiesische portugiesischer portugiesisches portugiesischen " +
    "giapponese giapponesi russo russa russi russe cinese cinesi " +
    "olandese olandesi svedese svedesi norvegese norvegesi danese danesi finlandese finlandesi " +
    "polacco polacca polacchi polacche greco greca greci greche ebraico ebraica arabo araba " +
    "persiano persiana indiano indiana ceco ceca ungherese ungheresi rumeno rumena " +
    "bulgaro bulgara croato croata serbo serba ucraino ucraina " +
    "vostfr vostf vosta vost " +
    "spanisch spanische spanischer spanisches spanischen francaise francaises francophone francophones francese francesi " +
    "italien italienne italiens italiennes italienisch italienische italienischer italienisches italienischen " +
    "allemand allemande allemands allemandes tedesco tedesca tedeschi tedesche " +
    "portugais portugaise portugais portoghese portoghesi " +
    "espanol espanola espanoles espanolas " +
    "latam farsi mandarin cantonese tieng viet " +
    "magyar cestina romana srpski lietuviu latviesu eesti hrvatski slovencina slovenscina turkce " +
    "malayalam kannada marathi punjabi panjabi gujarati bengali tamil telugu urdu nepali sinhala odia oriya assamese sanskrit konkani maithili dogri manipuri bodo santali kashmiri sindhi " +
    "dutch nederlands neerlandes neerlandesa holandes holandesa " +
    "swedish svenska norwegian norsk danish dansk finnish suomi icelandic " +
    "czech hungarian romanian greek hebrew ukrainian persian malay filipino tagalog catalan basque galician " +
    "welsh irish croatian serbian bosnian bulgarian slovak slovenian lithuanian latvian estonian " +
    "albanian macedonian georgian armenian azerbaijani kazakh uzbek mongolian khmer laotian burmese " +
    "afrikaans amharic armenian assamese aymara belarusian bosnian burmese catalan cebuano corsican " +
    "esperanto estonian ewe friesian fulah galician georgian guarani haitian hausa hawaiian hmong igbo " +
    "javanese kinyarwanda kurdish kyrgyz luxembourgish malagasy maltese maori nyanja pashto quechua " +
    "romansh samoan scottish shona somali sundanese swahili tajik tatar tigrinya tongan turkmen uyghur " +
    "wolof xhosa yiddish yoruba zulu " +
    "brazil brasil brazilian brasilero brasilera spain espana espana espanha france francia germany deutschland " +
    "italy italia japon russia rossiya poland turkey thailand vietnam china korea netherlands holland " +
    "nederland sweden sverige norway norge denmark danmark finland mexico monaco argentina portugal belgium " +
    "switzerland schweiz suisse austria osterreich canada"
  ).split(/\s+/).filter(Boolean),
);
const NON_LATIN_SCRIPT = /(?:(?!\p{Script=Latin})\p{L})/u;
function hasWrongScript(value: string, _title?: LanguageTitle) {
  return OBFUSCATED_LATIN.test(value) || NON_LATIN_SCRIPT.test(value);
}
const LANGUAGE_CODES = new Set([
  "aa", "ab", "ae", "af", "ak", "am", "an", "ar", "as", "av", "ay", "az",
  "ba", "be", "bg", "bh", "bi", "bm", "bn", "bo", "br", "bs",
  "ca", "ce", "ch", "co", "cr", "cs", "cu", "cv", "cy",
  "da", "de", "dv", "dz",
  "ee", "el", "en", "eo", "es", "et", "eu",
  "fa", "ff", "fi", "fj", "fo", "fr", "fy",
  "ga", "gd", "gl", "gn", "gu", "gv",
  "ha", "he", "hi", "ho", "hr", "ht", "hu", "hy", "hz",
  "ia", "id", "ie", "ig", "ii", "ik", "io", "is", "it", "iu",
  "ja", "jv",
  "ka", "kg", "ki", "kj", "kk", "kl", "km", "kn", "ko", "kr", "ks", "ku", "kv", "kw", "ky",
  "la", "lb", "lg", "li", "ln", "lo", "lt", "lu", "lv",
  "mg", "mh", "mi", "mk", "ml", "mn", "mr", "ms", "mt", "my",
  "na", "nb", "nd", "ne", "ng", "nl", "nn", "no", "nr", "nv", "ny",
  "oc", "oj", "om", "or", "os",
  "pa", "pi", "pl", "ps", "pt",
  "qu",
  "rm", "rn", "ro", "ru", "rw",
  "sa", "sc", "sd", "se", "sg", "si", "sk", "sl", "sm", "sn", "so", "sq", "sr", "ss", "st", "su", "sv", "sw",
  "ta", "te", "tg", "th", "ti", "tk", "tl", "tn", "to", "tr", "ts", "tt", "tw", "ty",
  "ug", "uk", "ur", "uz",
  "ve", "vi", "vo",
  "wa", "wo",
  "xh",
  "yi", "yo",
  "za", "zh", "zu",
  "pt-br", "ptbr", "eslatam",
  "ara", "jap", "jpn", "esp", "spa", "fra", "fre", "ger", "deu", "ita", "rus",
  "kor", "chi", "chs", "cht", "chn", "zho", "por", "tha", "bra", "eng", "vie", "pol", "nld", "dut", "vf",
  "swe", "nor", "dan", "fin", "hun", "ces", "cze", "slk", "slo", "slv", "hrv",
  "srp", "bos", "bul", "ron", "rum", "ell", "gre", "heb", "ukr", "bel", "tur",
  "ind", "hin", "ben", "tam", "tel", "mar", "guj", "kan", "mal", "pan", "urd",
  "fas", "per", "pus", "khm", "lao", "mya", "bur", "msa", "may", "fil", "tgl",
  "cat", "eus", "baq", "glg", "wel", "cym", "gle", "gla", "isl", "ice", "mlt",
  "sqi", "alb", "mkd", "mac", "kat", "geo", "hye", "arm", "aze", "kaz", "uzb",
  "tuk", "kir", "tgk", "mon", "nep", "sin", "sun", "jav", "ceb", "epo", "lat",
  "lit", "lav", "est",
  "afr", "aka", "amh", "arg", "asm", "ava", "ave", "aym", "bak", "bam",
  "bis", "bod", "tib", "bre", "cha", "che", "chu", "cor", "cos", "cre",
  "div", "dsb", "dzo", "ewe", "fao", "fij", "fry", "ful", "grn", "gsw",
  "hat", "hau", "hbs", "her", "hmo", "hsb", "ibo", "ido", "iii", "iku",
  "ile", "ina", "ipk", "kau", "kik", "kin", "kom", "kon", "kua", "kur",
  "lim", "lin", "lub", "lug", "mah", "mlg", "mri", "mao", "nau", "nav",
  "ndo", "nno", "nob", "nya", "oci", "oji", "ori", "orm", "oss", "pli",
  "que", "roh", "run", "sag", "san", "sme", "smi", "smo", "sna", "snd",
  "som", "sot", "srd", "ssw", "swa", "tah", "tat", "tir", "ton", "tsn",
  "tso", "twi", "uig", "ven", "wln", "wol", "xho", "yid", "yor",
  "zha", "zul", "ltz",
]);
const COUNTRY_CODES = new Set([
  "ad", "ae", "af", "ag", "ai", "al", "am", "ao", "aq", "ar", "as", "at", "au", "aw", "ax", "az",
  "ba", "bb", "bd", "be", "bf", "bg", "bh", "bi", "bj", "bl", "bm", "bn", "bo", "bq", "br", "bs",
  "bt", "bv", "bw", "by", "bz", "ca", "cc", "cd", "cf", "cg", "ch", "ci", "ck", "cl", "cm", "cn",
  "co", "cr", "cu", "cv", "cw", "cx", "cy", "cz", "de", "dj", "dk", "dm", "do", "dz", "ec", "ee",
  "eg", "eh", "er", "es", "et", "fi", "fj", "fk", "fm", "fo", "fr", "ga", "gb", "gd", "ge", "gf",
  "gg", "gh", "gi", "gl", "gm", "gn", "gp", "gq", "gr", "gs", "gt", "gu", "gw", "gy", "hk", "hm",
  "hn", "hr", "ht", "hu", "id", "ie", "il", "im", "in", "io", "iq", "ir", "is", "it", "je", "jm",
  "jo", "jp", "ke", "kg", "kh", "ki", "km", "kn", "kp", "kr", "kw", "ky", "kz", "la", "lb", "lc",
  "li", "lk", "lr", "ls", "lt", "lu", "lv", "ly", "ma", "mc", "md", "me", "mf", "mg", "mh", "mk",
  "ml", "mm", "mn", "mo", "mp", "mq", "mr", "ms", "mt", "mu", "mv", "mw", "mx", "my", "mz", "na",
  "nc", "ne", "nf", "ng", "ni", "nl", "no", "np", "nr", "nu", "nz", "om", "pa", "pe", "pf", "pg",
  "ph", "pk", "pl", "pm", "pn", "pr", "ps", "pt", "pw", "py", "qa", "re", "ro", "rs", "ru", "rw",
  "sa", "sb", "sc", "sd", "se", "sg", "sh", "si", "sj", "sk", "sl", "sm", "sn", "so", "sr", "ss",
  "st", "sv", "sx", "sy", "sz", "tc", "td", "tf", "tg", "th", "tj", "tk", "tl", "tm", "tn", "to",
  "tr", "tt", "tv", "tw", "tz", "ua", "ug", "um", "us", "uy", "uz", "va", "vc", "ve", "vg", "vi",
  "vn", "vu", "wf", "ws", "ye", "yt", "za", "zm", "zw", "uk",
]);
const METADATA_WORD = new Set([
  "chapter",
  "chapters",
  "ch",
  "vol",
  "volume",
  "digital",
  "scan",
  "scanlation",
  "raw",
  "raws",
  "web",
  "rip",
  "cbz",
  "cbr",
  "zip",
  "rar",
  "quality",
]);
const EDITION_WORD = new Set([
  "full",
  "complete",
  "completed",
  "edition",
  "master",
  "deluxe",
  "official",
  "release",
  "omnibus",
  "collection",
]);
const VOLUME_OR_CHAPTER = /^(?:v|vol|volume|ch|chapter|c)\.?\d+/i;
const STRONG_DELIMITER = /[/\\!#+&|*=<>{}[\]【】]/;
const PUNCTUATION_DELIMITER = /[^A-Za-z0-9\s]/;
const WORD_TOKEN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const ALLOWED_ENGLISH_METADATA = new Set(["en", "eng", "us", "gb", "uk", "au", "nz", "ie"]);
const IGNORED_METADATA_CODES = new Set(["ch", "gn"]);
const SPECIAL_PATH_RE =
  /^(?:omake|omakes|bonus|bonuses|extras?|specials?|sp|variants?|omnibuses?|omnibus|splits?|illustrations?|artworks?|art[\s._-]*works?|character[\s._-]*books?|picture[\s._-]*books?|side[\s._-]*stor(?:y|ies)|spin[\s._-]*offs?|prologue|prologues|epilogue|epilogues|interlude|interludes|afterword|afterwords|gaiden|gaidens|one[\s._-]*shots?|art[\s._-]*books?|databooks?|fanbooks?|pilots?|part|parts|partes?|pt|pts|book|books|tomo|tomos?|tomes?|tankobon)(?=$|[\s._-]|\d)/i;
const VOLUME_SUFFIX_RE =
  /^(?:(?:v|vol|volume|tomos?|tomes?|book|books|ch|chapter|issue|tankobon|band|bands)|scan(?:s|lation(?:s)?)?|raws?|translations?|translated|subs?|edition|version|release|manga|comics?)$/i;
const METADATA_SUBTITLE_WORDS = new Set([
  "scan", "scans", "scanlation", "scanlations", "raw", "raws", "translation",
  "translations", "translated", "sub", "subs", "subtitle", "subtitles",
  "edition", "version", "release", "manga", "comic", "comics", "digital",
  "web", "webrip", "rip", "quality", "vol", "volume", "chapter", "ch",
  "book", "books", "tome", "tomes", "tomo", "tomos", "tankobon", "part",
  "parts", "pt", "pts",
]);
const GROUP_WORDS = new Set([
  "rillant", "scans", "scan", "team", "teams", "group", "groups",
  "translation", "translations", "scanlation", "scanlations", "release",
  "releases", "danke", "empire",
]);
const ENGLISH_SUBTITLE_2 = new Set([
  "it", "no", "in", "is", "as", "to", "so", "or", "an", "am", "at", "be",
  "by", "do", "he", "me", "my", "of", "on", "up", "us", "we",
]);
const ENGLISH_SUBTITLE_3 = new Set([
  "sun", "cat", "ice", "may", "fin", "pan", "arm", "lit", "per", "nor",
  "dog", "fox", "owl", "red", "sky", "sea", "day", "man", "boy", "art",
  "war", "law", "god", "sin", "win", "run", "fun", "top", "hot", "old",
  "new", "one", "two", "six", "ten", "yes", "you", "her", "him", "his",
  "she", "the", "and", "for", "not", "but", "all", "any", "can", "did",
  "get", "has", "had", "let", "put", "say", "see", "too", "use", "way",
  "who", "why", "how", "now", "out", "off", "bar", "bat", "bed", "big",
  "bit", "box", "car", "cut", "eat", "far", "few", "fly", "gap", "gas",
  "guy", "hit", "job", "key", "kid", "lay", "leg", "lie", "log", "lot",
  "low", "map", "mix", "net", "oil", "own", "pay", "pen", "pet", "pig",
  "pin", "pop", "pot", "row", "sad", "sat", "set", "sit", "son", "tax",
  "tea", "tie", "tip", "ton", "try", "van", "vet", "wet", "wit", "won",
  "hat", "kin", "sag", "sot", "tat", "ewe", "fry", "ave", "lug",
]);
function isEnglishSubtitleCodeWord(token: LanguageToken) {
  if (token.raw.length === 2) return ENGLISH_SUBTITLE_2.has(token.lower);
  if (token.raw.length === 3) return ENGLISH_SUBTITLE_3.has(token.lower);
  return false;
}
const COUNTRY_NAMES = new Set([
  "japan", "japon", "fr", "france", "francia", "germany", "deutschland",
  "italy", "italia", "spain", "espana", "brazil", "brasil", "russia",
  "rossiya", "poland", "polska", "turkey", "turkiye", "thailand", "vietnam",
  "china", "korea", "netherlands", "holland", "nederland", "sweden",
  "sverige", "norway", "norge", "denmark", "danmark", "finland", "mexico",
  "argentina", "portugal", "belgium", "switzerland", "schweiz", "suisse",
  "austria", "osterreich", "canada", "england", "britain", "usa", "india",
  "indonesia", "malaysia", "singapore", "australia", "ireland", "scotland",
  "wales", "greece", "egypt", "morocco", "israel", "iran", "iraq",
  "pakistan", "bangladesh", "nepal", "myanmar", "cambodia", "laos",
  "mongolia", "kazakhstan", "ukraine", "belarus", "romania", "bulgaria",
  "serbia", "croatia", "bosnia", "albania", "georgia", "armenia",
  "azerbaijan", "uzbekistan", "iceland", "luxembourg", "malta",
]);
function spacedMetadata(value: string) {
  return foldMetadata(value).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function nonEnglishPhrase(value: string) {
  return /\b(?:non english|multi language|multilanguage)\b/i.test(spacedMetadata(value));
}
function languageMetadataToken(value: string) {
  const lower = foldMetadata(value);
  if (ALLOWED_ENGLISH_METADATA.has(lower) || IGNORED_METADATA_CODES.has(lower)) return false;
  return (
    LANGUAGE_CODES.has(lower) ||
    COUNTRY_CODES.has(lower) ||
    /^raws?$/.test(lower)
  );
}
function languageMetadataWord(value: string) {
  return LANGUAGE_METADATA_WORDS.has(foldMetadata(value));
}
function isMetadataToken(value: string) {
  return languageMetadataToken(value) || languageMetadataWord(value);
}
function pathPrefixTag(segment: string, title?: LanguageTitle) {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  const segmentKey = normalize(trimmed);
  const phrases = titlePhrases(title).map(normalize).filter(Boolean);
  if (phrases.some((phrase) => segmentKey.startsWith(phrase))) return false;
  const folded = foldMetadata(trimmed);
  if (nonEnglishPhrase(trimmed)) return true;
  const spaced = spacedMetadata(trimmed);
  if (SPECIAL_PATH_RE.test(spaced)) return true;
  const firstMatch = folded.match(/^[^\p{L}]*([\p{L}]+)/u);
  if (!firstMatch) return false;
  const firstWord = firstMatch[1] ?? "";
  if (firstWord === "raw" || firstWord === "raws")
    return !segmentKey.startsWith("rawhero");
  if (isMetadataToken(firstWord)) return true;
  for (const length of [3, 2]) {
    if (firstWord.length <= length) continue;
    const prefix = firstWord.slice(0, length);
    if (!languageMetadataToken(prefix)) continue;
    const remainder = firstWord.slice(length);
    if (VOLUME_SUFFIX_RE.test(remainder)) return true;
  }
  for (const word of LANGUAGE_METADATA_WORDS) {
    if (
      word.length >= 4 &&
      firstWord.length > word.length &&
      firstWord.startsWith(word) &&
      VOLUME_SUFFIX_RE.test(firstWord.slice(word.length))
    )
      return true;
  }
  return false;
}
const TAG_REGION = /\b(?:JP|JPN|JA|KR|KO|CN|ZH|RU|ES|PT(?:-BR)?|FR|DE|IT)\s*[-_\s]\s*[A-Z]{2,5}\b/;
type LanguageToken = {
  raw: string;
  lower: string;
  start: number;
  end: number;
  insideTag: boolean;
};
function languageTokens(value: string) {
  const tags: [number, number][] = [];
  for (const match of value.matchAll(/[[(【]([^)\]】]*)[\])】]/g)) {
    const start = match.index ?? 0;
    tags.push([start, start + match[0].length]);
  }
  const tokens: LanguageToken[] = [];
  for (const match of value.matchAll(WORD_TOKEN)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    tokens.push({
      raw: match[0],
      lower: foldMetadata(match[0]),
      start,
      end,
      insideTag: tags.some(([from, to]) => start >= from && end <= to),
    });
  }
  return tokens;
}
type LanguageTitle = Pick<Title, "name" | "aliases">;
const KNOWN_TITLE_PHRASES = ["Oshi no Ko", "Raw Hero", "It Seems the Hero Is Dead", "It"];
function titlePhrases(title?: LanguageTitle) {
  return title ? [title.name, ...(title.aliases ?? [])] : KNOWN_TITLE_PHRASES;
}
function phraseWords(phrase: string) {
  return [...phrase.matchAll(WORD_TOKEN)].map((match) => foldMetadata(match[0]));
}
function tagAllowedTitle(title: LanguageTitle | undefined, content: string) {
  const contentWords = phraseWords(content);
  if (!contentWords.length) return false;
  for (const phrase of titlePhrases(title)) {
    const words = phraseWords(phrase);
    if (!words.length || contentWords.length < words.length) continue;
    if (!words.every((word, index) => contentWords[index] === word)) continue;
    const rest = contentWords.slice(words.length);
    if (
      rest.every(
        (word) => !isMetadataToken(word) && !/^raws?$/.test(word),
      )
    )
      return true;
  }
  return false;
}
function tagHasWrongLanguage(value: string, title?: LanguageTitle) {
  for (const match of value.matchAll(/[[(【]([^)\]】]*)[\])】]/g)) {
    const content = match[1] ?? "";
    if (!content.trim()) continue;
    if (nonEnglishPhrase(content)) return true;
    if (hasWrongScript(content, title)) return true;
    if (TAG_REGION.test(content)) return true;
    const words = content.match(WORD_TOKEN) ?? [];
    if (!words.some((word) => isMetadataToken(word))) continue;
    if (tagAllowedTitle(title, content)) continue;
    return true;
  }
  return false;
}
function outsideNeighbors(tokens: LanguageToken[], index: number) {
  let previousIndex = index - 1;
  while (previousIndex >= 0 && tokens[previousIndex].insideTag) previousIndex--;
  let nextIndex = index + 1;
  while (nextIndex < tokens.length && tokens[nextIndex].insideTag) nextIndex++;
  return {
    previous: previousIndex >= 0 ? tokens[previousIndex] : undefined,
    next: nextIndex < tokens.length ? tokens[nextIndex] : undefined,
    nextIndex,
  };
}
function languageTokenRejected(
  value: string,
  tokens: LanguageToken[],
  index: number,
): boolean {
  const current = tokens[index];
  const { next } = outsideNeighbors(tokens, index);
  const nextSeparator = next ? value.slice(current.end, next.start) : value.slice(current.end);
  if (
    current.lower === "pt" &&
    current.raw !== "PT" &&
    /^pt$/i.test(current.raw) &&
    next &&
    /^\d{1,4}$/.test(next.lower) &&
    !STRONG_DELIMITER.test(nextSeparator)
  )
    return false;
  return true;
}
function isTitleWord(
  tokens: LanguageToken[],
  index: number,
  title?: LanguageTitle,
) {
  const words = tokens.map((token) => token.lower);
  for (const phrase of titlePhrases(title)) {
    const wordsInPhrase = phraseWords(phrase);
    if (!wordsInPhrase.length) continue;
    for (let start = 0; start + wordsInPhrase.length <= words.length; start++) {
      if (
        wordsInPhrase.every((word, offset) => words[start + offset] === word) &&
        index >= start &&
        index < start + wordsInPhrase.length
      )
        return true;
    }
  }
  return false;
}
function normalizeLanguageText(value: string) {
  return normalizeSmallCaps(
    value
      .normalize("NFKC")
      .replace(/[\p{Cf}\p{Mn}]/gu, ""),
  )
    .replace(/【/g, "[")
    .replace(/】/g, "]");
}
function rawTokenRejected(value: string, tokens: LanguageToken[], index: number): boolean {
  const current = tokens[index];
  const { previous, next, nextIndex } = outsideNeighbors(tokens, index);
  const previousSeparator = previous
    ? value.slice(previous.end, current.start)
    : value.slice(0, current.start);
  const titleStart =
    !previous ||
    (["the", "a", "an"].includes(previous.lower) &&
      !PUNCTUATION_DELIMITER.test(previousSeparator.replace(/_/g, "")));
  if (!titleStart) return true;
  if (!next) return true;
  const nextSeparator = value.slice(current.end, next.start);
  if (STRONG_DELIMITER.test(nextSeparator)) return true;
  if (/^\d/.test(next.lower)) return true;
  if (/^v\d+$/i.test(next.lower)) return true;
  if (METADATA_WORD.has(next.lower)) return true;
  if (isMetadataToken(next.raw)) return true;
  if (previous && ["the", "a", "an"].includes(previous.lower)) return false;
  const later = value.slice(next.end);
  if (/(?:v|vol|volume|ch|chapter|c)\.?\s*\d+|\d{1,4}/i.test(later)) return false;
  const remaining = tokens.slice(nextIndex + 1);
  if (
    remaining.length > 0 &&
    remaining.every(
      (token) =>
        token.insideTag ||
        EDITION_WORD.has(token.lower) ||
        /^\d{1,4}$/.test(token.lower) ||
        VOLUME_OR_CHAPTER.test(token.lower),
    )
  )
    return false;
  const words = tokens.slice(index).filter((token) => /^[A-Za-z]+$/.test(token.raw));
  if (words.length >= 2 && words.every((token) => token.raw === token.raw.toUpperCase()))
    return false;
  if (next.lower === "hero") return false;
  return true;
}
export function normalizeListing(value: string) {
  return value
    .replace(/\u00e2\u20ac\u201c/g, "–")
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Mn}]/gu, " ")
    .replace(/[–—−]/g, "-")
    .replace(/[‘’`]/g, "'")
    .replace(/\u00d7/g, "x")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripLeadingTags(value: string) {
  return normalizeListing(value)
    .replace(/^(?:\s*\[[^\]]{0,100}\]\s*)+/, "")
    .replace(/^(?:\s*【[^】]{0,100}】\s*)+/, "")
    .trim();
}

export function untagTitleName(title: Title, value: string) {
  const match = value.match(
    /^\s*(?:\[([^\]]{1,100})\]|【([^】]{1,100})】)\s*/,
  );
  if (!match) return;
  const content = (match[1] ?? match[2] ?? "").trim();
  if (!content) return;
  const contentWords = phraseWords(content);
  if (!contentWords.length) return;
  let matchesTitle = false;
  for (const alias of [title.name, ...(title.aliases ?? [])]) {
    const words = phraseWords(alias);
    if (
      words.length &&
      words.length <= contentWords.length &&
      words.every((word, index) => contentWords[index] === word)
    ) {
      const restWords = contentWords.slice(words.length);
      if (
        restWords.every(
          (word) =>
            (/^(?:(?:chapters?|ch|vol(?:ume)?|v|c)\.?)?\d+$/i.test(word) ||
              /^(?:chapters?|ch|vol(?:ume)?)$/i.test(word)) &&
            !languageMetadataToken(word),
        )
      ) {
        matchesTitle = true;
        break;
      }
    }
  }
  if (!matchesTitle) return;
  const rest = value.slice(match[0].length).trimStart();
  return rest ? `${content} ${rest}` : content;
}

export function cutSubtitleText(text: string) {
  for (const match of text.matchAll(/[-–—]|\.{2,}|…|:/g)) {
    const index = match.index ?? 0;
    const separator = match[0];
    const before = text[index - 1] ?? "";
    if (separator === "-" && /[\p{L}\p{N}]/u.test(before)) continue;
    const after = text
      .slice(index + separator.length)
      .replace(/^[\s_.\-:]+/u, "");
    if (!/^\p{L}/u.test(after)) continue;
    return text.slice(0, index);
  }
  return text;
}
function subtitleStartIndex(value: string) {
  for (const match of value.matchAll(/[-–—]|\.{2,}|…|:/g)) {
    const index = match.index ?? 0;
    const prefix = value.slice(0, index);
    if (!/\d/.test(prefix)) continue;
    const separator = match[0];
    const before = prefix.at(-1) ?? "";
    if (
      separator === "-" &&
      /\p{L}/u.test(before) &&
      !/[\s_]/.test(before)
    )
      continue;
    const after = value
      .slice(index + separator.length)
      .replace(/^[\s_.\-:]+/u, "");
    if (!/^\p{L}/u.test(after)) continue;
    return index;
  }
  return Infinity;
}
function wrongLanguageSegment(value: string, title?: LanguageTitle) {
  if (hasWrongScript(value, title)) return true;
  const stripped = value.replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "");
  if (nonEnglishPhrase(stripped)) return true;
  if (tagHasWrongLanguage(stripped, title)) return true;
  const subtitleStart = subtitleStartIndex(stripped);
  const metadataText = stripped.slice(0, Number.isFinite(subtitleStart) ? subtitleStart : undefined);
  if (nonEnglishPhrase(metadataText)) return true;
  const tokens = languageTokens(stripped);
  if (Number.isFinite(subtitleStart)) {
    const subtitleText = stripped.slice(subtitleStart);
    if (nonEnglishPhrase(subtitleText)) return true;
    const subtitleTokens = tokens.filter(
      (token) => !token.insideTag && token.start >= subtitleStart,
    );
    const isSuffixToken = (token: LanguageToken) =>
      METADATA_SUBTITLE_WORDS.has(token.lower) ||
      /^\d+(?:\.\d+)?p?$/i.test(token.lower) ||
      /^v\d+$/i.test(token.lower) ||
      /^(?:hq|hd|fhd|uhd|4k|8k|sd|hdtv|pdtv|sdtv|uhdtv|bluray|blu|ray|bd|bdrip|brrip|webrip|webdl|web|dl|hdrip|dvdrip|x264|x265|h264|h265|hevc|avc|xvid|divx|aac|flac|opus|ac3|eac3|dts|10bit|8bit|bit|hdr|hdr10|dv|remux|proper|repack|dual|audio|h|x)$/i.test(
        token.lower,
      );
    const plainSubtitleWord = (token: LanguageToken) =>
      /^[A-Za-z][A-Za-z'-]*$/.test(token.raw) &&
      !isSuffixToken(token) &&
      !(
        token.raw.length <= 3 &&
        token.raw === token.raw.toUpperCase() &&
        isMetadataToken(token.raw)
      ) &&
      ![
        "the", "a", "an", "by", "from", "translated", "translation", "version",
        "scan", "scans", "team", "group",
      ].includes(token.lower);
    const subtitleParts = stripped
      .slice(subtitleStart)
      .split(/\s*[-–—:]+\s*/)
      .filter(Boolean);
    for (const part of subtitleParts) {
      const partTokens = languageTokens(part).filter((token) => !token.insideTag);
      if (!partTokens.length) continue;
      const firstPartToken = partTokens[0];
      if (firstPartToken.lower === "raw" || firstPartToken.lower === "raws") {
        const rest = partTokens.slice(1);
        if (
          firstPartToken.raw !== firstPartToken.raw.toUpperCase() &&
          rest.length > 0 &&
          rest.every(
            (token) =>
              !isMetadataToken(token.raw) &&
              !isSuffixToken(token) &&
              !/^\d+(?:\.\d+)?p?$/i.test(token.lower) &&
              /^[A-Za-z]/.test(token.raw),
          )
        )
          continue;
        return true;
      }
      if (languageMetadataToken(firstPartToken.raw)) {
        const isEnglishTwo =
          firstPartToken.raw.length === 2 &&
          ENGLISH_SUBTITLE_2.has(firstPartToken.lower);
        const isEnglishThree =
          firstPartToken.raw.length === 3 &&
          ENGLISH_SUBTITLE_3.has(firstPartToken.lower);
        if (isEnglishThree) {
          const rest = partTokens.slice(1);
          const restLanguageMetadata = rest.some(
            (token) =>
              isMetadataToken(token.raw) &&
              !isEnglishSubtitleCodeWord(token) &&
              !isSuffixToken(token) &&
              !/^\d+(?:\.\d+)?p?$/i.test(token.lower),
          );
          if (!restLanguageMetadata) continue;
        }
        if (isEnglishTwo) {
          const rest = partTokens.slice(1);
          if (rest.length === 0) continue;
          const restLooksEnglishWords = rest.every(
            (token) =>
              (!languageMetadataToken(token.raw) || isEnglishSubtitleCodeWord(token)) &&
              !isSuffixToken(token) &&
              !/^\d+(?:\.\d+)?p?$/i.test(token.lower) &&
              /^[A-Za-z]/.test(token.raw),
          );
          if (restLooksEnglishWords) continue;
        }
        return true;
      }
      const nonSuffixTokens = partTokens.filter(
        (token) =>
          !isSuffixToken(token) &&
          !/^\d+(?:\.\d+)?p?$/i.test(token.lower),
      );
      if (
        nonSuffixTokens.length > 0 &&
        nonSuffixTokens.every((token) => isMetadataToken(token.raw)) &&
        !(
          nonSuffixTokens.length === 1 &&
          isEnglishSubtitleCodeWord(nonSuffixTokens[0])
        )
      )
        return true;
    }
    const titleTokens = subtitleTokens.filter(
      (token) => !isSuffixToken(token) || languageMetadataWord(token.raw),
    );
    const languageWordsInSubtitle = titleTokens.filter((token) =>
      languageMetadataWord(token.raw),
    );
    if (languageWordsInSubtitle.length) {
      if (
        languageWordsInSubtitle.length !== 1 ||
        titleTokens.some((token) =>
          ["by", "translated", "translation"].includes(token.lower),
        ) ||
        titleTokens.some(
          (token) =>
            !languageMetadataWord(token.raw) && GROUP_WORDS.has(token.lower),
        )
      )
        return true;
      const languageIndex = titleTokens.indexOf(languageWordsInSubtitle[0]);
      const languageLower = languageWordsInSubtitle[0].lower;
      let englishTitle = false;
      if (titleTokens.length === 2) {
        const other = titleTokens[languageIndex === 0 ? 1 : 0];
        englishTitle = plainSubtitleWord(other);
      } else if (titleTokens.length >= 3) {
        if (languageIndex === 0) {
          englishTitle = plainSubtitleWord(titleTokens[1]);
        } else if (languageIndex === titleTokens.length - 1) {
          const previous = titleTokens[languageIndex - 1];
          englishTitle = ["in", "from"].includes(previous.lower)
            ? COUNTRY_NAMES.has(languageLower)
            : [
                "of", "at", "on", "for", "to", "under", "over", "about",
              ].includes(previous.lower);
        } else {
          const previous = titleTokens[languageIndex - 1];
          const next = titleTokens[languageIndex + 1];
          englishTitle =
            plainSubtitleWord(next) &&
            !["by", "from", "translated", "translation"].includes(previous.lower) &&
            (plainSubtitleWord(previous) ||
              ["the", "a", "an"].includes(previous.lower));
        }
      }
      if (!englishTitle) return true;
    }
    const lastSubtitle = subtitleTokens.at(-1);
    if (
      subtitleTokens.length > 1 &&
      lastSubtitle &&
      lastSubtitle.raw.length <= 3 &&
      lastSubtitle.raw === lastSubtitle.raw.toUpperCase() &&
      isMetadataToken(lastSubtitle.raw)
    )
      return true;
    if (
      subtitleTokens.length > 1 &&
      lastSubtitle &&
      lastSubtitle.raw.length === 2 &&
      isMetadataToken(lastSubtitle.raw) &&
      !ENGLISH_SUBTITLE_2.has(lastSubtitle.lower)
    )
      return true;
    if (
      subtitleTokens.length > 1 &&
      lastSubtitle &&
      lastSubtitle.raw.length === 3 &&
      isMetadataToken(lastSubtitle.raw) &&
      !ENGLISH_SUBTITLE_3.has(lastSubtitle.lower)
    )
      return true;
    if (
      subtitleTokens.some((token) => isMetadataToken(token.raw)) &&
      subtitleTokens.every(
        (token) => isMetadataToken(token.raw) || isSuffixToken(token),
      )
    )
      return true;
  }
  for (let index = 0; index < tokens.length; index++) {
    const current = tokens[index];
    if (current.insideTag) continue;
    if (current.lower === "raw" || current.lower === "raws") {
      if (current.start >= subtitleStart) {
        const next = outsideNeighbors(tokens, index).next;
        if (
          current.raw !== current.raw.toUpperCase() &&
          next &&
          !next.insideTag &&
          !isMetadataToken(next.raw) &&
          !METADATA_WORD.has(next.lower) &&
          /^\p{L}/u.test(next.raw)
        )
          continue;
      }
      if (rawTokenRejected(stripped, tokens, index)) return true;
      continue;
    }
    if (current.start >= subtitleStart) continue;
    if (isMetadataToken(current.raw)) {
      if (isTitleWord(tokens, index, title)) continue;
      if (index === 0 && /^[A-Z][a-z]+$/.test(current.raw)) {
        const next = outsideNeighbors(tokens, index).next;
        if (
          next &&
          (VOLUME_OR_CHAPTER.test(next.lower) ||
            ["vol", "volume", "chapter", "ch"].includes(next.lower))
        )
          continue;
      }
      if (languageTokenRejected(stripped, tokens, index)) return true;
    }
  }
  return false;
}

export function wrongLanguage(value: string, title?: LanguageTitle) {
  const normalizedValue = normalizeLanguageText(value);
  const segments = normalizedValue.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length <= 1) return wrongLanguageSegment(normalizedValue, title);
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (index < segments.length - 1 && pathPrefixTag(segment, title)) return true;
    if (wrongLanguageSegment(segment, title)) return true;
  }
  return false;
}

export function isMangaNonComic(value: string) {
  return (
    /\b(?:audiobook|audio\s+book|light\s+novel|novels?|ebook|e-book)\b/i.test(value) ||
    /\[(?:audiobook|novel|novels|light\s+novel)\]/i.test(value)
  );
}

export function isMangaNonComicForTitle(t: Title, raw: string) {
  const aliases = [...new Set([t.name, ...(t.aliases ?? [])].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const tokens = stripLeadingTags(raw)
    .replace(/[._]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  for (const alias of aliases) {
    let joined = "";
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index].replace(/^[()[\]]+|[()[\]]+$/g, "");
      if (!token || /^[-:;,]+$/.test(token)) continue;
      joined = normalize(`${joined} ${token}`);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined !== alias) continue;
      return isMangaNonComic(tokens.slice(index + 1).join(" "));
    }
  }
  return isMangaNonComic(raw);
}

function titleKeys(title: Title) {
  const keys = new Set<string>();
  for (const value of [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])]) {
    if (typeof value !== "string") continue;
    const text = normalizeListing(value);
    if (!text) continue;
    const key = normalize(text);
    if (key) keys.add(key);
    const year = text.match(/^(.*?)[\s([-]*((?:19|20)\d{2})[\s)\] ]*$/);
    if (year && Number(year[2]) === title.year) {
      const stripped = normalize(year[1]);
      if (stripped) keys.add(stripped);
    }
  }
  return keys;
}

export function matchSeriesPrefix(prefix: string, title: Title) {
  let value = normalizeListing(prefix)
    .replace(/^(?:\s*\[[^\]]{0,100}\]\s*)+/, "")
    .replace(/^(?:\s*【[^】]{0,100}】\s*)+/, "")
    .replace(/^[\s,;:-]+|[\s,;:-]+$/g, "")
    .trim();
  if (!value) return;
  let year: number | undefined;
  const match = value.match(/(?:^|[\s([-])((?:19|20)\d{2})[\s)\]]*$/);
  if (match?.index !== undefined) {
    year = Number(match[1]);
    value = value
      .slice(0, match.index)
      .replace(/[\s,;:([-]+$/g, "")
      .trim();
  }
  const key = normalize(value);
  if (!key || !titleKeys(title).has(key)) return;
  return { year };
}

export function isMultiUnitTail(rest: string, allowedYear?: number) {
  const text = normalizeListing(rest);
  if (allowedYear !== undefined) {
    const yearTail = text.match(/^\s*-\s*((?:19|20)\d{2})(?=$|[\s,;)])/);
    if (yearTail && Number(yearTail[1]) === allowedYear) {
      const remainder = text.slice(yearTail[0].length);
      if (
        !/^\s*(?:[-~+&/,]\s*(?:(?:chapters?|chaps?|ch|c|issue|no)\.?\s*)?#?\s*\d|\b(?:and|to|through)\b\s*\d)/i.test(
          remainder,
        )
      )
        return false;
    }
  }
  return /^\s*(?:[-~+&/,]\s*(?:(?:chapters?|chaps?|ch|c|issue|no)\.?\s*)?#?\s*\d|\b(?:and|to|through)\b\s*(?:(?:chapters?|chaps?|ch|c|issue|no)\.?\s*)?#?\s*\d)/i.test(
    text,
  );
}

export function explicitYears(value: string) {
  const years: number[] = [];
  for (const match of normalizeListing(value).matchAll(/\b((?:19|20)\d{2})\b/g)) {
    years.push(Number(match[1]));
  }
  return years;
}

export function validUnit(value: string) {
  if (!/^\d{1,12}$/.test(value)) return;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= 99999 ? number : undefined;
}

const FILE_SIZE_SUFFIX =
  /(?:\s*\(\s*\d+(?:\.\d+)?\s*[KMGT]?i?B\s*\)|\s+\d+(?:\.\d+)?\s*[KMGT]?i?B)\s*$/i;

// Nyaa detail rows append a human-readable size after the file name. Keep the
// remaining path characters intact so metadata paths can be compared exactly.
export function canonicalBookFile(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 600) return "";
  const text = value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Mn}]/gu, "")
    .replace(/\\/g, "/")
    .trim();
  return text.replace(FILE_SIZE_SUFFIX, "").trim();
}

export function bookFileParts(value: unknown) {
  const canonical = canonicalBookFile(value);
  if (!canonical || canonical.length > 480) return;
  const parts = canonical.split("/");
  if (!parts.length || parts.some((part) => !part)) return;
  try {
    for (const part of parts) component(part);
  } catch {
    return;
  }
  if (!parts.at(-1)?.toLowerCase().endsWith(".cbz")) return;
  return parts;
}

export function validMangaYear(year: number, titleYear: number) {
  return year === titleYear || year === new Date().getFullYear();
}

// Extract only an exact standalone chapter file for this series. Ranges,
// volumes, parts, variants, unrelated series and ambiguous names return
// undefined rather than being inferred or guessed.
function leafStartsWithTitle(canonical: string, aliasList: readonly string[]) {
  const leaf = canonical.split("/").at(-1) ?? "";
  const key = normalize(leaf);
  return aliasList.some((alias) => key.startsWith(alias));
}

// Nyaa detail pages list leaves below a shared series folder; preserve that
// folder as series context only for a strict "Chapter N.cbz" leaf. Bonuses
// such as Chapter 044_5.cbz never become integer units.
function folderChapter(t: Title, canonical: string) {
  const parts = canonical.split("/");
  if (parts.length < 2) return;
  const leaf = parts.at(-1) ?? "";
  const match = /^(?:chapters?|ch|chap|c)\.?\s*#?0*(\d{1,5})\.cbz$/i.exec(leaf);
  if (!match) return;
  const folders = [...new Set([parts.slice(0, -1).join("/"), parts.at(-2) ?? ""])].filter(Boolean);
  let matched = false;
  for (const folder of folders) {
    if (isOpmWebcomicReleaseName(folder) && !isOpmWebcomicTitle(t)) return;
    if (isOpmWebcomicTitle(t) && !isOpmWebcomicReleaseName(folder)) return;
    const series = matchSeriesPrefix(folder, t);
    if (!series) continue;
    if (series.year !== undefined && !validMangaYear(series.year, t.year)) return;
    matched = true;
    break;
  }
  if (!matched) return;
  const unit = Number(match[1]);
  if (!Number.isSafeInteger(unit) || unit < 1 || unit > 100000) return;
  return { unit, leaf };
}

export function fileChapter(t: Title, file: string) {
  const canonical = canonicalBookFile(file);
  if (!canonical || wrongLanguage(canonical, t)) return;
  const aliasList = [...new Set([t.name, ...t.aliases].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (!leafStartsWithTitle(canonical, aliasList)) {
    const packaged = folderChapter(t, canonical);
    if (packaged) return packaged.unit;
  }
  const leafRaw = canonical.split("/").at(-1) ?? "";
  const leaf = untagTitleName(t, leafRaw) ?? stripLeadingTags(leafRaw);
  const cleaned = leaf
    .replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "")
    .replace(/[._]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return;
  const tokens = cleaned.split(" ");
  for (const alias of aliasList) {
    let joined = "";
    for (let i = 0; i < tokens.length; i++) {
      joined = normalize(`${joined} ${tokens[i]}`);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined !== alias) continue;
      let markerIndex = i + 1;
      while (markerIndex < tokens.length) {
        const value = tokens[markerIndex]
          .replace(/^[()[\]{}]+|[()[\]{}]+$/g, "")
          .replace(/[.,;:]+$/g, "");
        if (/^\d{4}$/.test(value)) {
          if (!validMangaYear(Number(value), t.year)) return undefined;
          markerIndex++;
          continue;
        }
        if (
          !value ||
          /^[-\u2013\u2014:]+$/.test(value) ||
          /^(?:master|deluxe|omnibus|complete|full|edition|official|ver|version|by|digital|scan|scanlation)$/i.test(
            value,
          )
        ) {
          markerIndex++;
          continue;
        }
        break;
      }
      const next = tokens[markerIndex];
      if (!next || /^v(?:ol(?:ume)?)?\.?\s*\d/i.test(next)) return undefined;
      if (/^v(?:ol(?:ume)?)?\.?$/i.test(next)) return undefined;
      let unit: number | undefined;
      let end = markerIndex + 1;
      const marker = next.match(/^(?:c|ch|chap|chaps|chapter|chapters)\.?\s*(\d+)$/i);
      if (marker) {
        unit = Number(marker[1]);
      } else if (/^(?:c|ch|chap|chaps|chapter|chapters)\.?$/i.test(next) && /^\d{1,5}$/.test(tokens[markerIndex + 1] ?? "")) {
        unit = Number(tokens[markerIndex + 1]);
        end = markerIndex + 2;
      } else {
        const bare = next.match(/^#?(\d{1,5})$/);
        if (!bare || /^(?:19|20)\d{2}$/.test(bare[1])) return undefined;
        unit = Number(bare[1]);
      }
      if (!Number.isSafeInteger(unit) || unit < 1 || unit > 100000) return undefined;
      if (unsupportedChapterTail(tokens.slice(end))) return undefined;
      return unit;
    }
  }
  return undefined;
}

export type PackChapterMap = Map<number, string[]>;

export type ParsedMangaFile =
  | { kind: "volume"; number: number; canonical: string }
  | { kind: "chapter"; number: number; canonical: string }
  | { kind: "bonus"; target: "volume" | "chapter"; whole: number; decimal: string; canonical: string }
  | { kind: "range"; target: "volume" | "chapter"; canonical: string };

function mangaFileLabel(t: Title, value: string, canonical: string): ParsedMangaFile | undefined {
  const aliasList = [...new Set([t.name, ...t.aliases].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const tokens = (untagTitleName(t, value) ?? stripLeadingTags(value))
    .replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (!tokens.length) return;
  for (const alias of aliasList) {
    let joined = "";
    for (let i = 0; i < tokens.length; i++) {
      joined = normalize(`${joined} ${tokens[i]}`);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined !== alias) continue;
      let index = i + 1;
      if (index >= tokens.length) return;
      if (isMangaNonComic(tokens.slice(index).join(" "))) return;
      // Skip separators and unambiguous edition descriptors between the series
      // label and its volume/chapter marker (for example "Master Edition v01"
      // or "Blame - (v01)").
      while (index < tokens.length) {
        const bare = tokens[index].replace(/^[()[\]]+|[()[\]]+$/g, "").replace(/[.,;:]+$/g, "");
        if (!bare || /^[-\u2013\u2014:]+$/.test(bare)) {
          index++;
          continue;
        }
        if (/^(?:master|deluxe|omnibus|complete|full|edition|official|ver|version|by|digital|scan|scanlation)$/i.test(bare)) {
          index++;
          continue;
        }
        break;
      }
      if (index >= tokens.length) return;
      // Optional exact publication year token between series and marker.
      const year = tokens[index].match(/^\(?(\d{4})\)?$/);
      if (year) {
        if (!validMangaYear(Number(year[1]), t.year)) return;
        index++;
      }
      const rawFirst = tokens[index]?.replace(/^[([]+|[)\]]+$/g, "");
      if (!rawFirst) return;
      const first = rawFirst.replace(/[,;:)\]]+$/g, "").replace(/\.+$/g, "");
      if (!first) return;
      let marker: "volume" | "chapter";
      let numberToken: string;
      let tailStart: number;
      const range = first.match(/^(v|vol|volume|c|ch|chap|chapter)\.?(\d+)(?:\.\d+)?[-~]\d+$/i);
      if (range) {
        marker = range[1].toLowerCase().startsWith("v") ? "volume" : "chapter";
        return { kind: "range", target: marker, canonical };
      }
      const combined = first.match(/^(v|vol|volume|c|ch|chap|chapter)\.?(\d+)(\.\d+)?$/i);
      if (combined) {
        marker = combined[1].toLowerCase().startsWith("v") ? "volume" : "chapter";
        numberToken = combined[2] + (combined[3] ?? "");
        tailStart = index + 1;
      } else if (/^(v|vol|volume|c|ch|chap|chapter)\.?$/i.test(first)) {
        marker = /^v/i.test(first) ? "volume" : "chapter";
        const following = tokens[index + 1];
        if (!following) return;
        numberToken = following.replace(/[,;:)\]]+$/g, "").replace(/\.+$/g, "");
        tailStart = index + 2;
      } else if (/^#?\d+(?:\.\d+)?(?:[-~]\d+)?$/.test(first)) {
        if (/^#?(?:19|20)\d{2}$/.test(first)) return;
        marker = "chapter";
        numberToken = first;
        tailStart = index + 1;
      } else return;
      const numeric = numberToken.match(/^#?(\d+)(\.\d+)?([-~]\d+)?$/);
      if (!numeric) return;
      if (numeric[3]) return { kind: "range", target: marker, canonical };
      const whole = Number(numeric[1]);
      if (!Number.isSafeInteger(whole) || whole < 1 || whole > 100000) return;
      if (numeric[2])
        return {
          kind: "bonus",
          target: marker,
          whole,
          decimal: numeric[2].slice(1),
          canonical,
        };
      if (unsupportedChapterTail(tokens.slice(tailStart))) return;
      return { kind: marker, number: whole, canonical };
    }
  }
  return undefined;
}

const SPECIAL_SUBTITLE_ONLY =
  /^(?:(?:part|parts|partes?|pt|pts)\s*\.?\s*(?:\d+|[ivxlcdm]+)?|(?:omakes?|bonus(?:es)?|extras?|specials?|sp|variants?|omnibuses?|omnibus|splits?|spin[\s._-]*offs?|side[\s._-]*stor(?:y|ies)|prologues?|epilogues?|interludes?|afterwords?|gaidens?|one[\s._-]*shots?|art[\s._-]*books?|databooks?|fanbooks?|illustrations?|pilots?|books?|tomos?|tomes?|tankobon|volumes?)\s*\.?\s*(?:\d+|[ivxlcdm]+)?)$/i;
const SUBTITLE_NUMBER_PATTERN =
  "(?:\\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|first|second|third|fourth|fifth|uno|dos|tres|cuatro|cinco|un|deux|trois|eins|zwei|drei)";
function specialSubtitleRejected(subtitle: string) {
  if (SPECIAL_SUBTITLE_ONLY.test(subtitle)) return true;
  const spaced = spacedMetadata(subtitle);
  if (!spaced) return false;
  if (/\b(?:omakes?|bonus(?:es)?)\b/i.test(spaced)) return true;
  if (
    /\b(?:side\s+stor(?:y|ies)|spin[\s._-]*offs?|art[\s._-]*books?|art[\s._-]*works?|artworks?|character[\s._-]*books?|picture[\s._-]*books?|one[\s._-]*shots?|data[\s._-]*books?|fan[\s._-]*books?|guide[\s._-]*books?|illustrations?|gaidens?|prologues?|epilogues?|interludes?|afterwords?|omnibuses?|variants?)\b/i.test(
      spaced,
    )
  )
    return true;
  const lastSubtitleWord = spaced.split(" ").filter(Boolean).at(-1) ?? "";
  if (
    [
      "special", "specials", "pilot", "pilots", "split", "splits",
      "extra", "extras", "bonus", "bonuses", "omake", "omakes", "artwork",
      "artworks",
    ].includes(lastSubtitleWord)
  )
    return true;
  if (
    new RegExp(
      `\\b(?:part|parts|parte|partes|pt|pts)\\s*\\.?\\s*${SUBTITLE_NUMBER_PATTERN}\\b`,
      "i",
    ).test(spaced)
  )
    return true;
  if (
    new RegExp(
      `\\b(?:volume|vol|book|books|tome|tomes|tomo|tomos|chapter|chapters|ch|tankobon)\\s*\\.?\\s*${SUBTITLE_NUMBER_PATTERN}\\b`,
      "i",
    ).test(spaced)
  )
    return true;
  if (/\bfinal\s+(?:part|parts|volume|book|chapter|tome|tomo)\b/i.test(spaced))
    return true;
  if (
    /\b(?:special|extras?|pilots?|splits?)\s*\.?\s*(?:\d+|(?:chapters?|ch|stor(?:y|ies)|episodes?|vol(?:ume)?|books?|parts?|side|edition|features?|content|collections?|compilations?|complete|deluxe|box|set|pack)\b)/i.test(
      spaced,
    )
  )
    return true;
  return false;
}
function specialMarkerCore(spaced: string) {
  if (/\b(?:part|parts|partes?|pt|pts)(?=$|[\s._)\]}>,;:-]|\d)/i.test(spaced))
    return true;
  if (
    /\b(?:sp|omakes?|bonus(?:es)?|extras?|specials?|variants?|omnibuses?|omnibus|splits?|artworks?|art[\s._-]*works?|character[\s._-]*books?|picture[\s._-]*books?|spin[\s._-]*offs?|side[\s._-]*stor(?:y|ies)|prologues?|epilogues?|interludes?|afterwords?|gaidens?|one[\s._-]*shots?|art[\s._-]*books?|databooks?|fanbooks?|illustrations?|pilots?|books?|tomos?|tomes?|tankobon|volumes?)(?=$|[\s._)\]}>,;:-]|\d)/i.test(
      spaced,
    )
  )
    return true;
  if (/\b(?:chapters?|chaps?|ch|c)\.?\s*#?\s*\d/i.test(spaced)) return true;
  if (/\b(?:vol(?:ume)?|v)\.?\s*\d/i.test(spaced)) return true;
  return false;
}
export function stripTrailingRevision(text: string) {
  const match = text.match(/\s+(\(v\d+\)|\[v\d+\]|v\d+\.?)\s*$/i);
  if (!match || match.index === undefined) return text;
  const token = match[1] ?? "";
  const before = text.slice(0, match.index);
  if (/^[([]/.test(token)) return before;
  const tags = [...before.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map((item) =>
    (item[1] ?? item[2] ?? "").trim(),
  );
  if (tags.length > 0) return before;
  return text;
}
function trimRevisionTail(tokens: readonly string[]) {
  const last = tokens.at(-1)?.replace(/\.+$/g, "");
  if (!last) return tokens;
  const wrapped = last.match(/^[([]\s*v\d+\s*[)\]]$/i);
  const bare = /^v\d+$/i.test(last);
  if (!wrapped && !bare) return tokens;
  const earlier = tokens.slice(0, -1);
  if (wrapped) return earlier;
  const tags = earlier
    .map(
      (token) =>
        token.match(/^\(([^)]*)\)$/)?.[1]?.trim() ??
        token.match(/^\[([^\]]*)\]$/)?.[1]?.trim(),
    )
    .filter((tag): tag is string => !!tag);
  if (tags.length > 0) return earlier;
  return tokens;
}
export function specialChapterMarker(text: string) {
  const spaced = stripTrailingRevision(text.replace(/_/g, " "));
  const metadata = cutSubtitleText(spaced);
  if (specialMarkerCore(metadata)) return true;
  if (metadata.length < spaced.length) {
    const subtitle = spaced
      .slice(metadata.length)
      .replace(/^[\s_.\-:–—]+/u, "")
      .trim();
    if (subtitle && specialSubtitleRejected(subtitle)) return true;
  }
  return false;
}
function unsupportedChapterTail(tokens: readonly string[]) {
  const cleaned = trimRevisionTail(tokens)
    .map((token) =>
      token.replace(/^[()[\]{},;:]+|[()[\]{},;:]+$/g, "").replace(/\.+$/g, ""),
    )
    .filter(Boolean);
  if (!cleaned.length) return false;
  const rawText = cleaned.join(" ");
  if (specialChapterMarker(rawText)) return true;
  return cutSubtitleText(rawText)
    .split(/\s+/)
    .filter(Boolean)
    .some(
      (token) =>
        /^#?\d{1,6}$/.test(token) && !/^(?:19|20)\d{2}$/.test(token),
    );
}

// Parse an exact individual manga archive path. Only one exact series label,
// optional exact year, one exact integer volume/chapter marker and .cbz path
// are accepted. Decimal bonuses and ranges are reported separately and are
// never folded into integer chapter or volume coverage.
export function parseMangaFile(t: Title, file: unknown): ParsedMangaFile | undefined {
  const canonical = canonicalBookFile(file);
  if (!canonical || !bookFileParts(canonical) || wrongLanguage(canonical, t)) return;
  const leaf = canonical.split("/").at(-1) ?? "";
  const parsed = mangaFileLabel(t, leaf, canonical);
  if (parsed) return { ...parsed, canonical: leaf };
  const aliasList = [...new Set([t.name, ...t.aliases].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (leafStartsWithTitle(canonical, aliasList)) return;
  const packaged = folderChapter(t, canonical);
  return packaged
    ? { kind: "chapter", number: packaged.unit, canonical: packaged.leaf }
    : undefined;
}

// Parse an exact standalone release title (not a range/inferred pack title).
export function parseMangaRelease(t: Title, raw: string): ParsedMangaFile | undefined {
  const normalized = normalizeListing(raw);
  const name = untagTitleName(t, normalized) ?? stripLeadingTags(raw);
  if (!name) return;
  return mangaFileLabel(t, name, name);
}

export function packChapters(t: Title, files: readonly unknown[]): PackChapterMap {
  const byUnit: PackChapterMap = new Map();
  for (const raw of files) {
    const canonical = canonicalBookFile(raw);
    if (!canonical || !bookFileParts(canonical)) continue;
    const unit = fileChapter(t, canonical);
    if (unit === undefined) continue;
    // Rooted torrents are selected by their single leaf name; keep the root
    // only as parsing context, never as part of the plan file path.
    const stored = canonical.split("/").at(-1) ?? canonical;
    const list = byUnit.get(unit) ?? [];
    if (!list.includes(stored)) list.push(stored);
    byUnit.set(unit, list);
  }
  return byUnit;
}

export function nyaaOpmRangePack(
  raw: string,
  title: Title,
): { first: number; last: number } | undefined {
  const full = normalizeListing(raw);
  if (!full || wrongLanguage(full, title)) return;
  if (!isOpmWebcomicTitle(title) || !isOpmWebcomicReleaseName(raw)) return;
  const name = stripLeadingTags(raw);
  if (/\bv(?:ol(?:ume)?)?\.?\s*\d{1,4}(?:\s*-\s*v?\d{1,4})?(?![a-z0-9])/i.test(name))
    return;
  const chapterRange =
    /\b(?:chapters?|chaps?|ch\.?|c)\.?\s*#?\s*0*(\d{1,5})(?:\s*[-~]\s*(?:(?:chapters?|chaps?|ch\.?|c)\.?\s*)?#?\s*0*(\d{1,5}))\b/i.exec(
      name,
    );
  if (!chapterRange || chapterRange.index === undefined) return;
  const first = Number(chapterRange[1]);
  const last = Number(chapterRange[2]);
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first < 1 ||
    last <= first ||
    last > 100000
  )
    return;
  const prefix = name
    .slice(0, chapterRange.index)
    .replace(/[\s,;:([-]+$/g, "")
    .trim();
  if (!prefix) return;
  const series = matchSeriesPrefix(prefix, title);
  if (!series) return;
  if (series.year !== undefined && !validMangaYear(series.year, title.year)) return;
  return { first, last };
}

// Only a healthy range pack whose inspected files uniquely deliver this unit
// suppresses the reader fallback. Zero-seed, partial-range, failed-detail and
// unmapped packs leave the unit available to the reader source.
export function opmNyaaPackDeliversUnit(
  hit: {
    provider?: unknown;
    seeds?: unknown;
    name?: unknown;
    files?: unknown;
  },
  title: Title,
  unit: number,
): boolean {
  if (!hit || hit.provider !== "nyaa") return false;
  if (
    typeof hit.seeds !== "number" ||
    !Number.isSafeInteger(hit.seeds) ||
    hit.seeds <= 0
  )
    return false;
  if (typeof hit.name !== "string") return false;
  const range = nyaaOpmRangePack(hit.name, title);
  if (!range || unit < range.first || unit > range.last) return false;
  if (!Array.isArray(hit.files) || !hit.files.length) return false;
  const mapped = packChapters(title, hit.files).get(unit);
  if (mapped?.length === 1) return true;
  if (mapped && mapped.length > 1) return false;
  if (!isOpmWebcomicTitle(title)) return false;
  let leafMatches = 0;
  for (const raw of hit.files) {
    const canonical = canonicalBookFile(raw);
    const leaf = canonical.split("/").at(-1) ?? "";
    const match = /^(?:chapters?|ch|chap|c)\.?\s*#?0*(\d{1,5})\.cbz$/i.exec(leaf);
    if (match && Number(match[1]) === unit) leafMatches++;
  }
  return leafMatches === 1;
}

// A mixed volume/chapter pack title is only a hint to inspect its detail page.
// Chapter units always come from the individual listed files, never this title.
export function nyaaMixedPack(raw: string, title: Title) {
  const full = normalizeListing(raw);
  if (!full || wrongLanguage(full, title)) return false;
  const name = stripLeadingTags(raw);
  if (isOpmWebcomicReleaseName(name) && !isOpmWebcomicTitle(title)) return false;
  if (isOpmWebcomicTitle(title) && !isOpmWebcomicReleaseName(name)) return false;
  const volume = /\bv(?:ol(?:ume)?)?\.?\s*\d{1,4}(?:\s*-\s*v?\d{1,4})?(?![a-z0-9])/i.exec(name);
  if (!volume || volume.index === undefined) {
    // Only the verified English ONE webcomic batch is mapped from a bare
    // chapter-range pack title. Other titles keep the existing volume-gated
    // mixed-pack behavior so single chapter-range releases are not reclassified.
    return nyaaOpmRangePack(name, title) !== undefined;
  }
  const prefix = name
    .slice(0, volume.index)
    .replace(/[\s,;:([-]+$/g, "")
    .trim();
  if (!prefix) return false;
  const series = matchSeriesPrefix(prefix, title);
  if (!series) return false;
  if (series.year !== undefined && !validMangaYear(series.year, title.year)) return false;
  const restRaw = name.slice(volume.index + volume[0].length);
  const rest = restRaw.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const restWithoutParens = restRaw.replace(/\([^)]*\)/g, " ");
  const volumeIsRange = volume[0].includes("-");
  const chapterSearch = volumeIsRange ? restRaw : restWithoutParens;
  if (/^\s*(?:,|\+|&)\s*(?:(?:c|ch|chap|chaps|chapter|chapters)s?\.?\s*)?#?\d{1,5}(?=$|\s|[-,])/i.test(rest))
    return true;
  if (
    /\b(?:c|ch|chap|chaps|chapter|chapters)s?\.?\s*#?\s*\d{1,5}(?:\s*-\s*(?:(?:c|ch|chap|chaps|chapter|chapters)s?\.?\s*)?#?\s*\d{1,5})?/i.test(
      chapterSearch,
    )
  )
    return true;
  return false;
}
