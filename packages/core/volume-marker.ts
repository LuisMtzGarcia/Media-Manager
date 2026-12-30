export type VolumeKind = "v" | "vol" | "volume" | "book";

export type VolumeMarker = {
  kind: VolumeKind;
  value: number;
  index: number;
  length: number;
};

const VOLUME_MARKER_SOURCE =
  "(?<![\\p{L}\\p{N}])(volume|vol|book|v)(?:[^\\p{L}\\p{N}]*)(?:(?:no\\.?(?![\\p{L}])|number(?![\\p{L}])|#)(?:[^\\p{L}\\p{N}]*)?)?0*(\\d{1,4})(?![\\p{L}\\p{N}])";

const VOLUME_TOKEN_SOURCE =
  "(?<![\\p{L}\\p{N}])(?:volume|vol|book|v)(?:[^\\p{L}\\p{N}]*)(?:(?:no\\.?(?![\\p{L}])|number(?![\\p{L}])|#)(?:[^\\p{L}\\p{N}]*)?)?(?=\\d)";

export function volumeMarkers(text: string): VolumeMarker[] {
  const markers: VolumeMarker[] = [];
  for (const match of text.matchAll(new RegExp(VOLUME_MARKER_SOURCE, "giu"))) {
    const value = Number(match[2]);
    if (!Number.isSafeInteger(value) || value <= 0 || value > 9999) continue;
    const word = match[1]!.toLowerCase();
    const kind: VolumeKind =
      word === "v" ? "v" : word === "book" ? "book" : word === "vol" ? "vol" : "volume";
    markers.push({
      kind,
      value,
      index: match.index ?? 0,
      length: match[0].length,
    });
  }
  return markers;
}

export function hasVolumeToken(text: string): boolean {
  return new RegExp(VOLUME_TOKEN_SOURCE, "iu").test(text);
}

const VOLUME_LABEL_WORD_SOURCE =
  "(?<![\\p{L}\\p{N}])(?:volumes?|vols?|books?|v(?:'s)?)(?![\\p{L}])";

export function hasVolumeLabelToken(text: string): boolean {
  return (
    hasVolumeToken(text) ||
    new RegExp(VOLUME_LABEL_WORD_SOURCE, "iu").test(text)
  );
}

const FORMAT_BRACKET_WORD_RE =
  /\b(?:digital|scan|scans|scanned|c2c|tpb|trade|paperback|hardcover|omnibus|compendium|collection|collected|deluxe|edition|complete|fan|made|fanmade|retail|webrip|web|rip|fixed|repack|remastered|hd|sd|cbz|cbr|zip|rar|v|vol|volume|book|issue|part|chapter|ch|cover|variant|promo|preview|sample|noads|ads|empire|shan|marvel|dc|image|boom|idw|minutemen|glorith|danke|oak|lucaz|1r0n|compilation|unlimited|original|zone|getcomics|info|comic|comics|dcp|king|son)\b/i;

function isMetadataBracket(content: string) {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (/^(?:19|20)\d{2}(?:\s*[-\u2013\u2014~]\s*(?:(?:19|20)?\d{2,4}))?$/.test(trimmed))
    return true;
  const words = trimmed.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!words.length) return true;
  return words.every(
    (word) => /^\d+$/.test(word) || FORMAT_BRACKET_WORD_RE.test(word),
  );
}

export function replaceFormatBrackets(text: string) {
  return text.replace(
    /[\(\[\{]([^)\]\}]*)[\)\]\}]/g,
    (_whole, content: string) => (isMetadataBracket(content) ? " " : ` ${content} `),
  );
}

export function volumeMarker(text: string): VolumeMarker | undefined {
  return volumeMarkers(text)[0];
}

// Preserve character positions while removing volume labels so explicit #issue
// detection never sees a # that belongs to a volume marker.
export function maskVolumeMarkers(text: string): string {
  const markers = volumeMarkers(text);
  if (!markers.length) return text;
  const chars = text.split("");
  for (const marker of markers) {
    for (let index = marker.index; index < marker.index + marker.length; index++) {
      if (index < chars.length) chars[index] = " ";
    }
  }
  return chars.join("");
}
