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
  /\b(?:digital|scan|scans|scanned|paper|c2c|tpb|trade|paperback|hardcover|hc|omnibus|compendium|collection|collected|deluxe|edition|complete|fan|made|fanmade|retail|webrip|web|rip|fixed|repack|remastered|hd|sd|cbz|cbr|zip|rar|v|vol|volume|book|issue|part|chapter|ch|covers?|variants?|promo|preview|sample|noads|ads|empire|shan|marvel|dc|image|boom|idw|minutemen|glorith|danke|oak|lucaz|1r0n|compilation|unlimited|getcomics|comic|comics|dcp|steam|reprint|group|release|team|rebirth|relaunch)\b/i;

function isReleaseGroupBracket(content: string) {
  const trimmed = content.trim();
  if (!trimmed || /[!?]/.test(trimmed)) return false;
  if (/\s/.test(trimmed)) {
    return /[A-Za-z0-9]+-[A-Za-z0-9]+/.test(trimmed);
  }
  if (/^[A-Z]{1,3}$/.test(trimmed)) return false;
  if (/^[A-Za-z]+$/.test(trimmed)) {
    if (/[a-z][A-Z]/.test(trimmed)) return true;
    return /^(?:oak|danke|glorith|minutemen|lucaz|empire|shan)$/i.test(trimmed);
  }
  if (/^[A-Za-z0-9._-]+$/.test(trimmed) && /[A-Za-z]/.test(trimmed) && /\d/.test(trimmed))
    return true;
  if (/^[A-Za-z]+(?:-[A-Za-z0-9]+)+$/.test(trimmed)) return true;
  return false;
}

function isMetadataBracket(content: string) {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (/^(?:19|20)\d{2}(?:\s*[-\u2013\u2014~]\s*(?:(?:19|20)?\d{2,4}))?$/.test(trimmed))
    return true;
  if (/^\d+\s*(?:of|\/)\s*\d+$/i.test(trimmed)) return true;
  if (/^of\s*#?0*\d{1,4}$/i.test(trimmed)) return true;
  // Keep bracketed volume labels for volume guards; compact parenthetical vN
  // is a release/variant tag.
  if (
    /^(?:vol(?:ume)?|book)(?:[^\p{L}\p{N}]*)(?:(?:no\.?|number|#)(?:[^\p{L}\p{N}]*)?)?0*\d{1,4}$/iu.test(
      trimmed,
    )
  )
    return false;
  if (
    /^v(?:[^\p{L}\p{N}]*)(?:(?:no\.?|number|#)(?:[^\p{L}\p{N}]*)?)?0*\d{1,4}$/iu.test(
      trimmed,
    )
  )
    return true;
  const words = trimmed.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!words.length) return true;
  if (
    words.every(
      (word) => /^\d+$/.test(word) || FORMAT_BRACKET_WORD_RE.test(word),
    )
  )
    return true;
  return isReleaseGroupBracket(trimmed);
}

function hasIssueBefore(prefix: string) {
  return /(?:#\s*0*\d{1,4}|(?<![\p{L}\p{N}])(?:c|ch|chapter|chap|issue|iss)\.?\s*#?0*\d{1,4}(?:[x.-]\d{1,4})?(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])0*\d{1,3}(?![\p{L}\p{N}]))/u.test(
    prefix,
  );
}

export function replaceFormatBrackets(text: string) {
  return text.normalize("NFKC").replace(
    /[\(\[\{]([^)\]\}]*)[\)\]\}]/g,
    (_whole, content: string, offset: number, full: string) => {
      const prefix = full.slice(0, offset);
      const trimmed = content.trim();
      if (
        /^v(?:[^\p{L}\p{N}]*)(?:(?:no\.?|number|#)(?:[^\p{L}\p{N}]*)?)?0*\d{1,4}$/iu.test(
          trimmed,
        )
      ) {
        // A parenthetical vN after the issue number is a release/variant tag;
        // otherwise it is a volume label and must stay visible to guards.
        return hasIssueBefore(prefix) ? " " : ` ${content} `;
      }
      if (
        /^\d+$/.test(trimmed) &&
        !/^(?:19|20)\d{2}$/.test(trimmed) &&
        /(?:volume|vol|book)(?:[^\p{L}\p{N}]*)(?:(?:no\.?|number|#)(?:[^\p{L}\p{N}]*)?)?$/iu.test(
          prefix,
        )
      )
        return ` ${content} `;
      return isMetadataBracket(content) ? " " : ` ${content} `;
    },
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
