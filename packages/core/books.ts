import { zipSync, strToU8 } from "fflate";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";
import { crc32 } from "node:zlib";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { Title } from "./catalog";
import { boundedComponent } from "./storage";

export type UnsafeCode = "UNSAFE_ARCHIVE" | "UNSAFE_PATH";
export function sanitizeLogValue(value: string, max: number) {
  return value.replace(/[\p{Cc}\p{Cf}]+/gu, "").slice(0, max);
}
export function unsafeError(code: UnsafeCode, rule: string, entry?: string) {
  const error = Error(code) as Error & { rule?: string; entry?: string };
  error.rule = sanitizeLogValue(rule, 80);
  if (entry !== undefined) error.entry = sanitizeLogValue(entry, 240);
  return error;
}
export const SIDE_FILE_RE =
  /\.(?:nfo|txt|url|ion|sfv|xml|pdf|epub|html?|docx?|rtf|md|markdown|json|log|ini|cfg|conf|ya?ml|csv|tsv|mobi|azw3|opf|gif|bmp|tiff?|avif|avifs|jxl|heic|heics|heif|heifs|ico|cur|svg|psd|psb|jfif|jif|jfi|jpe|jp2|j2k|exr|hdr|tga|pcx|ppm|pgm|pbm|pnm|dng|cr2|nef|arw|orf|rw2|raf|apng|mng|xbm|xpm|wbmp|qoi|dds|jxr|wdp|hdp|bpg|flif|fpx|sgi|ras|pict|pct|cin|dpx|fits|db|part|bak|tmp)$/i;
export const SUPPORTED_IMAGE_RE = /\.(?:jpe?g|png|webp)$/i;
export const UNSUPPORTED_IMAGE_RE =
  /\.(?:gif|bmp|tiff?|avif|avifs|jxl|heic|heics|heif|heifs|ico|cur|svg|psd|psb|jfif|jif|jfi|jpe|jp2|j2k|exr|hdr|tga|pcx|ppm|pgm|pbm|pnm|dng|cr2|nef|arw|orf|rw2|raf|apng|mng|xbm|xpm|wbmp|qoi|dds|jxr|wdp|hdp|bpg|flif|fpx|sgi|ras|pict|pct|cin|dpx|fits)$/i;
export type ImageScanEntry = {
  path: string;
  base: string;
  supported: boolean;
  unsupported: boolean;
};
function lastImageNumber(base: string) {
  const stem = base.replace(/\.[^.]+$/, "");
  const range = stem.match(/(\d{1,4})-(\d{1,4})$/);
  if (range) {
    const first = Number(range[1]);
    const last = Number(range[2]);
    if (
      Number.isSafeInteger(first) &&
      Number.isSafeInteger(last) &&
      last > first &&
      last - first <= 3
    ) {
      const prefix = stem.slice(0, range.index);
      return {
        value: first,
        values: Array.from({ length: last - first + 1 }, (_, index) => first + index),
        template: prefix.replace(/\d+/g, "#").toLowerCase() + "#",
      };
    }
  }
  const matches = [...stem.matchAll(/\d+/g)];
  if (!matches.length) return undefined;
  const last = matches[matches.length - 1]!;
  const value = Number(last[0]);
  if (!Number.isSafeInteger(value)) return undefined;
  return {
    value,
    values: [value],
    template: stem.replace(/\d+/g, "#").toLowerCase(),
  };
}
// One shared rule for ZIP, RAR and normalization: unsupported image types are
// skipped when isolated (like a lone gif), but count as missing/unsupported
// pages when they sit inside the page numbering or dominate the folder.
export function unsupportedImagePages(entries: ImageScanEntry[]) {
  const byFolder = new Map<string, ImageScanEntry[]>();
  for (const entry of entries) {
    if (!entry.supported && !entry.unsupported) continue;
    const folder = entry.path.split("/").slice(0, -1).join("/");
    const list = byFolder.get(folder) ?? [];
    list.push(entry);
    byFolder.set(folder, list);
  }
  const result = new Map<string, string[]>();
  for (const [folder, list] of byFolder) {
    const supported = list.filter((entry) => entry.supported);
    const unsupported = list.filter((entry) => entry.unsupported);
    if (!unsupported.length) continue;
    const pageLike = new Set<ImageScanEntry>();
    if (unsupported.length > supported.length && unsupported.length >= 2)
      for (const entry of unsupported) pageLike.add(entry);
    const byTemplate = new Map<
      string,
      { supported: number[]; unsupported: { entry: ImageScanEntry; value: number }[] }
    >();
    for (const entry of list) {
      const parsed = lastImageNumber(entry.base);
      if (!parsed) continue;
      const group = byTemplate.get(parsed.template) ?? { supported: [], unsupported: [] };
      if (entry.supported) group.supported.push(...parsed.values);
      else
        group.unsupported.push(
          ...parsed.values.map((value) => ({ entry, value })),
        );
      byTemplate.set(parsed.template, group);
    }
    for (const group of byTemplate.values()) {
      if (!group.supported.length || !group.unsupported.length) continue;
      const values = [...group.supported, ...group.unsupported.map((item) => item.value)];
      const unique = new Set(values);
      const min = Math.min(...values);
      const max = Math.max(...values);
      let contiguous = true;
      for (let value = min; value <= max; value++)
        if (!unique.has(value)) {
          contiguous = false;
          break;
        }
      if (!contiguous) continue;
      for (const item of group.unsupported)
        if (item.value >= min && item.value <= max) pageLike.add(item.entry);
    }
    if (supported.length) {
      const supportedNumbers = supported.flatMap(
        (entry) => lastImageNumber(entry.base)?.values ?? [],
      );
      if (supportedNumbers.length) {
        const min = Math.min(...supportedNumbers);
        const max = Math.max(...supportedNumbers);
        for (const entry of unsupported) {
          if (pageLike.has(entry)) continue;
          const values = lastImageNumber(entry.base)?.values ?? [];
          if (values.some((value) => value === min - 1 || value === max + 1))
            pageLike.add(entry);
        }
      }
    }
    if (pageLike.size) {
      result.set(
        folder,
        [...pageLike]
          .map((entry) => entry.path)
          .sort((left, right) => left.localeCompare(right, "en", { numeric: true })),
      );
    }
  }
  return result;
}
export function isUnsafeProgramName(base: string) {
  return /\.(?:exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|scr|msi|msp|dll|sys|drv|lnk|reg|hta|jar|apk|sh|bash|py|pl|rb|php|asp|aspx|jsp|cpl|inf|scf|pif|gadget|appref-ms)$/i.test(
    base,
  );
}
export function harmlessSideFile(parts: string[]) {
  const first = (parts[0] ?? "").toLowerCase();
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  if (parts.some((part) => part === "." || part === ".." || part === "")) return false;
  if (first === "__macosx") return true;
  if (base === "comicinfo.xml") return false;
  if (parts.some((part) => part.startsWith("."))) return true;
  if (
    base === ".ds_store" ||
    base === "thumbs.db" ||
    base === "zwater.jpg" ||
    base.startsWith("._") ||
    SIDE_FILE_RE.test(base) ||
    !base.includes(".")
  )
    return true;
  return false;
}
export const BOOK_MIB = 1024 ** 2;
// Books have no compressed-size ceiling. Per-entry, entry-count and ratio limits
// bound memory while inspecting archives; total expansion is capped at 50x the
// compressed size with a 64 MiB floor, so multi-GB ordinary books still pass.
export const BOOK_LIMIT = {
  maxEntries: 6000,
  maxEntryBytes: 16 * BOOK_MIB,
  maxXmlChars: 65536,
  maxXmlBytes: 256 * 1024,
  maxRatio: 150,
  totalRatio: 50,
  minExpandedBytes: 64 * BOOK_MIB,
  ordinaryBytes: Number.MAX_SAFE_INTEGER,
  mangaVolumeBytes: Number.MAX_SAFE_INTEGER,
} as const;

export function bookArchiveLimit(_mangaVolume = false) {
  return Number.MAX_SAFE_INTEGER;
}

export function bookLimits(dataLength: number, _mangaVolume = false) {
  if (!Number.isSafeInteger(dataLength) || dataLength <= 0)
    throw Error("ARCHIVE_LIMIT");
  const maxExpandedBytes = Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.max(BOOK_LIMIT.minExpandedBytes, Math.floor(dataLength * BOOK_LIMIT.totalRatio)),
  );
  return {
    maxEntries: BOOK_LIMIT.maxEntries,
    maxEntryBytes: BOOK_LIMIT.maxEntryBytes,
    maxExpandedBytes,
    maxRatio: BOOK_LIMIT.maxRatio,
    maxXmlBytes: BOOK_LIMIT.maxXmlBytes,
    maxXmlChars: BOOK_LIMIT.maxXmlChars,
  };
}

export function bookPath(t: Title, n: number) {
  const base = t.name.replace(/[?<>:"/\\|*]/g, " -").trim() + " (" + t.year + ")";
  const num = String(n).padStart(4, "0");
  const suffix = (t.kind === "comic" ? " #" : t.volumesOnly ? " v" : " c") + num;
  const maxFolder = 120 - suffix.length - ".cbz".length;
  const folder = boundedComponent(base, maxFolder, [t.id, t.kind, t.name, t.year].join("|"));
  const stem = folder + suffix;
  return {
    parts: ["Library", t.kind === "comic" ? "Comics" : "Manga", folder],
    name: stem + ".cbz",
    stem,
  };
}
export type AnnualBookRecord = {
  id: string;
  annualNumber: number;
  year: number;
  sortKey: number | null;
  parentTitle?: string;
  required?: boolean;
  label?: string | null;
};
function boundedAnnualSeriesGroup(parent: Title) {
  const suffix = " (" + parent.year + ")";
  const name = parent.name.trim();
  const full = name + suffix;
  if (full.length <= 220 && escapeXml(full).length <= 220) return full;
  const digest = createHash("sha256")
    .update(parent.id + "|" + parent.name + "|" + parent.year)
    .digest("hex")
    .slice(0, 8);
  const hashPart = " [" + digest + "]";
  const tailLength = escapeXml(hashPart + suffix).length;
  const budget = Math.max(0, 220 - tailLength);
  let body = "";
  let escapedLength = 0;
  for (const character of name) {
    const charEscaped = escapeXml(character).length;
    if (body.length + character.length > 220 || escapedLength + charEscaped > budget) break;
    body += character;
    escapedLength += charEscaped;
  }
  body = body.trimEnd();
  if (!body) body = "Series";
  const result = body + hashPart + suffix;
  return result.length <= 220 && escapeXml(result).length <= 220
    ? result
    : "Series" + hashPart + suffix;
}
function unescapeXmlText(value: string) {
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|amp|quot|apos));/g, (_, hex, dec, named) => {
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "amp") return "&";
    if (named === "quot") return '"';
    if (named === "apos") return "'";
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    }
    const code = Number.parseInt(dec, 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : "";
  });
}
export type AnnualCrossover = { name: string; order: number };
export function annualSortKey(annual: AnnualBookRecord) {
  if (
    typeof annual.sortKey !== "number" ||
    !Number.isFinite(annual.sortKey) ||
    annual.sortKey <= 0 ||
    annual.sortKey > 1_000_000
  )
    throw Error("ANNUAL_UNPLACED");
  return annual.sortKey;
}
function validateAnnualBookIdentity(parent: Title, annual: AnnualBookRecord) {
  if (!["comic", "manga"].includes(parent.kind)) throw Error("WRONG_KIND");
  if (annual.parentTitle !== undefined && annual.parentTitle !== parent.id)
    throw Error("ANNUAL_WRONG_SERIES");
  if (
    !Number.isSafeInteger(annual.annualNumber) ||
    annual.annualNumber <= 0 ||
    annual.annualNumber > 100000
  )
    throw Error("ANNUAL_WRONG_ANNUAL");
  if (
    !Number.isSafeInteger(annual.year) ||
    annual.year < 1800 ||
    annual.year > 2100 ||
    (Number.isSafeInteger(parent.year) && annual.year < parent.year)
  )
    throw Error("ANNUAL_WRONG_YEAR");
  return annualSortKey(annual);
}
// Annuals live in the same parent-series folder as ordinary issues and volumes
// so Komga keeps one series identity; the filename stays collision-free.
export function annualBookPath(t: Title, annual: AnnualBookRecord) {
  const sortKey = validateAnnualBookIdentity(t, annual);
  void sortKey;
  const folder = bookPath(t, 1).parts[2];
  const yearLabel = annual.year === t.year ? "" : " (" + annual.year + ")";
  const suffix = " Annual #" + String(annual.annualNumber).padStart(4, "0") + yearLabel;
  const stem = boundedComponent(
    folder + suffix,
    116,
    [t.id, t.kind, t.name, t.year, annual.id, annual.year, annual.annualNumber].join("|"),
  );
  return {
    parts: ["Library", t.kind === "comic" ? "Comics" : "Manga", folder],
    name: stem + ".cbz",
    stem,
  };
}
export type AnnualComicInfo = {
  parentSeries: string;
  parentTitle: string;
  seriesGroup: string;
  title: string;
  label: string;
  annualNumber: number;
  year: number;
  number: number;
  numberSort: number;
  sortKey: number;
  pageCount: number;
  language?: string;
  crossover?: AnnualCrossover;
};
export function annualComicInfoFields(
  parent: Title,
  annual: AnnualBookRecord,
  pages: number,
  language?: string,
  options: { crossover?: { name: string; order?: number }; label?: string } = {},
): AnnualComicInfo {
  if (!Number.isSafeInteger(pages) || pages <= 0) throw Error("BAD_METADATA");
  const sortKey = validateAnnualBookIdentity(parent, annual);
  if (
    typeof parent.name !== "string" ||
    !parent.name.trim() ||
    parent.name.length > 220 ||
    /[\p{Cc}\p{Cf}]/u.test(parent.name)
  )
    throw Error("BAD_METADATA");
  if (language !== undefined && (typeof language !== "string" || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language)))
    throw Error("BAD_METADATA");
  const label = options.label ?? annual.label ?? "Annual #" + annual.annualNumber;
  if (!label.trim() || label.length > 120 || /[\p{Cc}\p{Cf}]/u.test(label))
    throw Error("BAD_METADATA");
  const canonicalLabel = new RegExp("\\bAnnual\\s*#\\s*" + annual.annualNumber + "\\b", "i");
  if (!canonicalLabel.test(label))
    throw Error("BAD_METADATA");
  const seriesGroup = boundedAnnualSeriesGroup(parent);
  let crossover: AnnualCrossover | undefined;
  if (options.crossover !== undefined) {
    const name = options.crossover.name?.trim();
    const order = options.crossover.order ?? 1;
    if (
      !name ||
      name.length > 120 ||
      /[\p{Cc}\p{Cf}]/u.test(name) ||
      !Number.isSafeInteger(order) ||
      order <= 0 ||
      order > 100000
    )
      throw Error("BAD_METADATA");
    crossover = { name, order };
  }
  const number = Number(sortKey.toFixed(6));
  return {
    parentSeries: parent.name,
    parentTitle: parent.id,
    seriesGroup,
    title: label,
    label,
    annualNumber: annual.annualNumber,
    year: annual.year,
    number,
    numberSort: number,
    sortKey: number,
    pageCount: pages,
    ...(language ? { language } : {}),
    ...(crossover ? { crossover } : {}),
  };
}
// Managed annual ComicInfo uses parent Series and decimal Number (the fractional
// reading position) so Komga imports the same series and fractional numberSort;
// StoryArc is emitted only for explicit crossover/event entries.
export function annualComicInfoXml(
  parent: Title,
  annual: AnnualBookRecord,
  pages: number,
  language?: string,
  options: { crossover?: { name: string; order?: number }; label?: string } = {},
) {
  const fields = annualComicInfoFields(parent, annual, pages, language, options);
  let xml =
    "<ComicInfo><Series>" +
    escapeXml(fields.parentSeries) +
    "</Series><Number>" +
    String(fields.number) +
    "</Number><Title>" +
    escapeXml(fields.title) +
    "</Title><AnnualNumber>" +
    fields.annualNumber +
    "</AnnualNumber><Year>" +
    fields.year +
    "</Year><PageCount>" +
    fields.pageCount +
    "</PageCount>";
  if (fields.language) xml += "<LanguageISO>" + escapeXml(fields.language) + "</LanguageISO>";
  xml += "<SeriesGroup>" + escapeXml(fields.seriesGroup) + "</SeriesGroup>";
  if (fields.crossover) {
    xml +=
      "<StoryArc>" +
      escapeXml(fields.crossover.name) +
      "</StoryArc><StoryArcNumber>" +
      fields.crossover.order +
      "</StoryArcNumber>";
  }
  return xml + "</ComicInfo>";
}
export function parseAnnualComicInfo(
  xml: string,
  options: { parent?: Pick<Title, "id"> } = {},
): AnnualComicInfo {
  const info = parseComicInfo(xml);
  if (!Number.isSafeInteger(info.Year) || info.Year < 1800 || info.Year > 2100)
    throw Error("BAD_METADATA");
  if (info.AnnualNumber !== undefined) {
    if (
      typeof info.AnnualNumber !== "number" ||
      !Number.isSafeInteger(info.AnnualNumber) ||
      info.AnnualNumber <= 0 ||
      info.AnnualNumber > 100000
    )
      throw Error("BAD_METADATA");
  }
  if (info.SortKey !== undefined) {
    if (
      typeof info.SortKey !== "number" ||
      !Number.isFinite(info.SortKey) ||
      info.SortKey <= 0 ||
      info.SortKey > 1_000_000
    )
      throw Error("BAD_METADATA");
  }
  const rawNumber = Number(info.Number);
  if (!Number.isFinite(rawNumber) || rawNumber <= 0 || rawNumber > 1_000_000)
    throw Error("BAD_METADATA");
  const title = typeof info.Title === "string" ? unescapeXmlText(info.Title).trim() : "";
  if (title.length > 220) throw Error("BAD_METADATA");
  const titleMatches = [...title.matchAll(/\bAnnual\s*#?\s*(\d{1,6})\b/gi)].map((match) =>
    Number(match[1]),
  );
  let annualNumber: number;
  if (info.AnnualNumber !== undefined) {
    annualNumber = Number(info.AnnualNumber);
  } else if (titleMatches.length === 1) {
    annualNumber = titleMatches[0] as number;
  } else {
    annualNumber = Number.NaN;
  }
  if (!Number.isSafeInteger(annualNumber) || annualNumber <= 0 || annualNumber > 100000)
    throw Error("BAD_METADATA");
  if (
    info.AnnualNumber !== undefined &&
    titleMatches.length > 0 &&
    !titleMatches.includes(annualNumber)
  )
    throw Error("BAD_METADATA");
  const sortKey =
    info.SortKey !== undefined && Number.isInteger(rawNumber)
      ? Number(info.SortKey)
      : rawNumber;
  if (!Number.isFinite(sortKey) || sortKey <= 0 || sortKey > 1_000_000)
    throw Error("BAD_METADATA");
  let seriesGroup = "";
  if (info.SeriesGroup !== undefined) {
    if (typeof info.SeriesGroup !== "string") throw Error("BAD_METADATA");
    const decodedGroup = unescapeXmlText(info.SeriesGroup);
    if (!decodedGroup || decodedGroup.length > 220) throw Error("BAD_METADATA");
    seriesGroup = decodedGroup;
  }
  if (info.LanguageISO !== undefined && typeof info.LanguageISO !== "string")
    throw Error("BAD_METADATA");
  let crossover: AnnualCrossover | undefined;
  if (info.StoryArc !== undefined) {
    if (typeof info.StoryArc !== "string") throw Error("BAD_METADATA");
    const storyArc = unescapeXmlText(info.StoryArc);
    if (!storyArc.trim() || storyArc.length > 120) throw Error("BAD_METADATA");
    const order = info.StoryArcNumber === undefined ? 1 : Number(info.StoryArcNumber);
    if (typeof info.StoryArcNumber !== "undefined" && !Number.isSafeInteger(Number(info.StoryArcNumber)))
      throw Error("BAD_METADATA");
    if (!Number.isSafeInteger(order) || order <= 0 || order > 100000) throw Error("BAD_METADATA");
    crossover = { name: storyArc, order };
  }
  const label = title || "Annual #" + annualNumber;
  return {
    parentSeries: info.Series,
    parentTitle: options.parent?.id ?? "",
    seriesGroup,
    title: label,
    label,
    annualNumber,
    year: info.Year,
    number: rawNumber,
    numberSort: sortKey,
    sortKey,
    pageCount: Number.isSafeInteger(Number(info.PageCount)) ? Number(info.PageCount) : 0,
    ...(typeof info.LanguageISO === "string" ? { language: info.LanguageISO } : {}),
    ...(crossover ? { crossover } : {}),
  };
}
const escapeXml = (x: string) =>
  x.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
// Repacks flat CBZ pages with managed annual ComicInfo metadata (decimal
// Number, parent Series, Title and SeriesGroup). Original staging bytes are
// read only; callers publish the returned archive once.
export async function repackAnnualBook(
  source: Buffer,
  parent: Title,
  annual: AnnualBookRecord,
  options: {
    language?: string;
    crossover?: { name: string; order?: number };
    label?: string;
  } = {},
) {
  if (!Buffer.isBuffer(source) || !source.length) throw Error("UNSAFE_ARCHIVE");
  const limits = bookLimits(source.length, false);
  const pages: { name: string; bytes: Buffer }[] = [];
  const seen = new Set<string>();
  let total = 0;
  let count = 0;
  const zip = await openBookZip(source);
  try {
    await new Promise<void>((ok, no) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        no(error);
      };
      zip.on("error", fail).once("end", () => {
        if (settled) return;
        settled = true;
        ok();
      });
      zip.on("entry", (e: Entry) => {
        if (settled) return;
        void Promise.resolve()
          .then(async () => {
            const rawName = e.fileName;
            const lower = rawName.toLowerCase();
            total += e.uncompressedSize;
            if (
              e.uncompressedSize > limits.maxEntryBytes ||
              total > limits.maxExpandedBytes ||
              e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio) ||
              e.generalPurposeBitFlag & 1 ||
              ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000 ||
              seen.has(lower)
            )
              throw unsafeError(
                "UNSAFE_ARCHIVE",
                e.uncompressedSize > limits.maxEntryBytes
                  ? "book-entry-size"
                  : total > limits.maxExpandedBytes
                    ? "book-expanded-limit"
                    : e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio)
                      ? "book-ratio-limit"
                      : e.generalPurposeBitFlag & 1
                        ? "book-encrypted"
                        : ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000
                          ? "book-symlink"
                          : seen.has(lower)
                            ? "book-duplicate-entry"
                            : "book-entry-type",
                rawName,
              );
            seen.add(lower);
            if (lower === "comicinfo.xml") {
              if (e.uncompressedSize > limits.maxXmlBytes) throw Error("BAD_METADATA");
              return;
            }
            if (
              rawName.includes("/") ||
              rawName.includes("\\") ||
              /[\p{Cc}\p{Cf}]/u.test(rawName) ||
              !/\.(?:jpg|jpeg|png|webp)$/i.test(rawName)
            )
              throw unsafeError("UNSAFE_ARCHIVE", "annual-entry-type", rawName);
            if (++count > limits.maxEntries)
              throw unsafeError("UNSAFE_ARCHIVE", "book-entry-count", rawName);
            const bytes = await extractBookEntry(zip, e);
            await validateImagePage(bytes, lower);
            pages.push({ name: rawName, bytes });
          })
          .then(() => {
            if (!settled) zip.readEntry();
          })
          .catch(fail);
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  if (!pages.length) throw Error("BAD_METADATA");
  pages.sort(
    (left, right) =>
      left.name.localeCompare(right.name, "en", { numeric: true }) ||
      left.name.localeCompare(right.name),
  );
  const entries: Record<string, Uint8Array> = {};
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index] as { name: string; bytes: Buffer };
    const ext = imageFormat(page.bytes);
    const suffix = ext === "jpeg" ? "jpg" : ext;
    entries[String(index + 1).padStart(4, "0") + "." + suffix] = page.bytes;
  }
  entries["ComicInfo.xml"] = strToU8(
    annualComicInfoXml(parent, annual, pages.length, options.language ?? "en", {
      ...(options.crossover ? { crossover: options.crossover } : {}),
      ...(options.label ? { label: options.label } : {}),
    }),
  );
  return packBook(entries);
}
export async function generateBook(t: Title, n: number) {
  if (!t.generated || !["demo", "demo-manga"].includes(t.id)) throw Error("NEEDS_SOURCE");
  const entries: Record<string, Uint8Array> = {};
  for (let i = 1; i <= 3; i++) {
    const bg = t.kind === "comic" ? "#0e253f" : "#312540";
    const accent = ["#ff794e", "#9af4ca", "#ebc86b"][(i + n) % 3];
    const title = escapeXml(t.name.toUpperCase());
    const svg =
      '<svg width="1200" height="1800" xmlns="http://www.w3.org/2000/svg"><rect width="1200" height="1800" fill="' +
      bg +
      '"/><circle cx="' +
      (350 + i * 95) +
      '" cy="860" r="412" fill="' +
      accent +
      '"/><path fill="#070e24" d="M0 1350 L350 990 450 1130 720 810 1200 1360V1800H0Z"/><g font-family="Arial" fill="#fff"><text x="80" y="130" font-size="40">MEDIA MANAGER    /    EDITION 0' +
      n +
      '</text><text x="70" y="300" font-weight="bold" font-size="110">' +
      title +
      '</text><text x="80" y="1600" font-size="58">' +
      ["", "The night watch", "A light across the water", "The signal returns"][i] +
      '</text><text x="80" y="1710" font-size="36">ORIGINAL TEST PRINT   •   ' +
      i +
      " / 3</text></g></svg>";
    entries["00" + i + ".jpg"] = await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
  }
  entries["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Title>The signal " +
      n +
      "</Title><Series>" +
      escapeXml(t.name) +
      "</Series><Number>" +
      n +
      "</Number><Year>" +
      t.year +
      '</Year><LanguageISO>en</LanguageISO><PageCount>3</PageCount><Pages><Page Image="0" Type="FrontCover"/></Pages></ComicInfo>',
  );
  return packBook(entries);
}
export async function extractBookEntry(zip: ZipFile, e: Entry) {
  const stream = await new Promise<NodeJS.ReadableStream>((ok, no) =>
    zip.openReadStream(e, (err, s) => (err ? no(err) : ok(s))),
  );
  const data = Buffer.allocUnsafe(e.uncompressedSize);
  let offset = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (offset + bytes.length > e.uncompressedSize) throw Error("ARCHIVE_LIMIT");
    bytes.copy(data, offset);
    offset += bytes.length;
  }
  if (offset !== e.uncompressedSize) throw Error("CORRUPT_ARCHIVE");
  if (crc32(data) !== e.crc32) throw Error("CORRUPT_ARCHIVE");
  return data;
}
export function openBookZip(data: Buffer) {
  return new Promise<ZipFile>((ok, no) => {
    try {
      fromBuffer(data, { lazyEntries: true, strictFileNames: true }, (err, z) =>
        err ? no(unsafeError("UNSAFE_ARCHIVE", "zip-open")) : ok(z),
      );
    } catch {
      no(unsafeError("UNSAFE_ARCHIVE", "zip-open"));
    }
  });
}
export function packBook(files: Record<string, Uint8Array>) {
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}
export function imageFormat(bytes: Buffer) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP")
    return "webp";
  throw Error("UNSAFE_IMAGE");
}
export const MAX_IMAGE_PIXELS = 24_000_000;
export const GIF_IMAGE_RE = /\.gif$/i;
// Animated GIFs are expanded into consecutive static pages during normalization.
// Bound frame count, per-frame pixels and total decoded bytes before any decode.
export const GIF_PAGE_LIMIT = {
  maxFrames: 8,
  maxPixels: MAX_IMAGE_PIXELS,
  maxTotalPixels: MAX_IMAGE_PIXELS,
  maxDecodedBytes: MAX_IMAGE_PIXELS * 4,
} as const;
export function isGifBytes(bytes: Buffer) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 6) return false;
  const magic = bytes.subarray(0, 6).toString("latin1");
  return magic === "GIF87a" || magic === "GIF89a";
}
function parseGifStructure(bytes: Buffer, maxFrames: number) {
  if (bytes.length < 14 || !isGifBytes(bytes)) throw Error("UNSAFE_IMAGE");
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (!width || !height) throw Error("UNSAFE_IMAGE");
  let offset = 13;
  const globalPacked = bytes[10]!;
  const hasGlobalTable = !!(globalPacked & 0x80);
  if (hasGlobalTable) {
    offset += 3 * 2 ** ((globalPacked & 7) + 1);
    if (offset > bytes.length) throw Error("UNSAFE_IMAGE");
  }
  const skipSubBlocks = () => {
    for (;;) {
      if (offset >= bytes.length) throw Error("UNSAFE_IMAGE");
      const length = bytes[offset++]!;
      if (length === 0) return;
      offset += length;
      if (offset > bytes.length) throw Error("UNSAFE_IMAGE");
    }
  };
  let frames = 0;
  let trailer = false;
  while (offset < bytes.length) {
    const marker = bytes[offset++]!;
    if (marker === 0x3b) {
      trailer = true;
      break;
    }
    if (marker === 0x21) {
      if (offset >= bytes.length) throw Error("UNSAFE_IMAGE");
      offset += 1;
      skipSubBlocks();
      continue;
    }
    if (marker === 0x2c) {
      if (offset + 9 > bytes.length) throw Error("UNSAFE_IMAGE");
      const left = bytes.readUInt16LE(offset);
      const top = bytes.readUInt16LE(offset + 2);
      const frameWidth = bytes.readUInt16LE(offset + 4);
      const frameHeight = bytes.readUInt16LE(offset + 6);
      const imagePacked = bytes[offset + 8]!;
      offset += 9;
      if (
        !frameWidth ||
        !frameHeight ||
        left + frameWidth > width ||
        top + frameHeight > height
      )
        throw Error("UNSAFE_IMAGE");
      const hasLocalTable = !!(imagePacked & 0x80);
      if (!hasGlobalTable && !hasLocalTable) throw Error("UNSAFE_IMAGE");
      if (hasLocalTable) {
        offset += 3 * 2 ** ((imagePacked & 7) + 1);
        if (offset > bytes.length) throw Error("UNSAFE_IMAGE");
      }
      if (offset >= bytes.length) throw Error("UNSAFE_IMAGE");
      const minimumCodeSize = bytes[offset]!;
      if (minimumCodeSize < 2 || minimumCodeSize > 8) throw Error("UNSAFE_IMAGE");
      offset += 1;
      skipSubBlocks();
      frames += 1;
      if (frames > maxFrames) throw Error("UNSAFE_IMAGE");
      continue;
    }
    throw Error("UNSAFE_IMAGE");
  }
  if (!trailer || offset !== bytes.length || frames < 1) throw Error("UNSAFE_IMAGE");
  return { width, height, frames };
}
async function decodeGifPageFrames(bytes: Buffer) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 14 ||
    bytes.length > BOOK_LIMIT.maxEntryBytes
  )
    throw Error("UNSAFE_IMAGE");
  const structure = parseGifStructure(bytes, GIF_PAGE_LIMIT.maxFrames);
  const framePixels = structure.width * structure.height;
  const totalPixels = framePixels * structure.frames;
  if (
    framePixels > GIF_PAGE_LIMIT.maxPixels ||
    totalPixels > GIF_PAGE_LIMIT.maxTotalPixels
  )
    throw Error("UNSAFE_IMAGE");
  const meta = await sharp(bytes, {
    limitInputPixels: MAX_IMAGE_PIXELS,
    failOn: "warning",
  }).metadata();
  if (
    meta.format !== "gif" ||
    meta.width !== structure.width ||
    meta.height !== structure.height ||
    (meta.pages ?? 1) !== structure.frames
  )
    throw Error("UNSAFE_IMAGE");
  const decoded = await sharp(bytes, {
    pages: structure.frames,
    limitInputPixels: MAX_IMAGE_PIXELS,
    failOn: "warning",
  })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const channels = decoded.info.channels;
  if (channels !== 3 && channels !== 4) throw Error("UNSAFE_IMAGE");
  if (
    decoded.info.width !== structure.width ||
    decoded.info.height !== structure.height * structure.frames
  )
    throw Error("UNSAFE_IMAGE");
  if (decoded.info.pageHeight !== undefined && decoded.info.pageHeight !== structure.height)
    throw Error("UNSAFE_IMAGE");
  const expectedBytes = totalPixels * channels;
  if (decoded.data.length !== expectedBytes || expectedBytes > GIF_PAGE_LIMIT.maxDecodedBytes)
    throw Error("UNSAFE_IMAGE");
  return { ...structure, channels, data: decoded.data };
}
export async function validateGifPage(bytes: Buffer) {
  return (await decodeGifPageFrames(bytes)).frames;
}
export async function normalizeGifPage(bytes: Buffer) {
  const decoded = await decodeGifPageFrames(bytes);
  const frameBytes = decoded.width * decoded.height * decoded.channels;
  const pages: Buffer[] = [];
  for (let index = 0; index < decoded.frames; index++) {
    const frame = decoded.data.subarray(index * frameBytes, (index + 1) * frameBytes);
    pages.push(
      await sharp(frame, {
        raw: {
          width: decoded.width,
          height: decoded.height,
          channels: decoded.channels as 3 | 4,
        },
      })
        .png()
        .toBuffer(),
    );
  }
  return pages;
}
export async function normalizeImagePage(bytes: Buffer, name?: string) {
  if (isGifBytes(bytes)) {
    if (name && !GIF_IMAGE_RE.test(name)) throw Error("BAD_PAGE");
    const frames = await normalizeGifPage(bytes);
    return frames.map((frame) => ({ bytes: frame, ext: "png" }));
  }
  const ext = await validateImagePage(bytes, name);
  return [{ bytes, ext }];
}
const validatedImages = new Map<string, Promise<void>>();
export async function validateImagePage(bytes: Buffer, name?: string) {
  const ext = imageFormat(bytes);
  if (name && !name.endsWith("." + ext) && !(ext === "jpeg" && name.endsWith(".jpg")))
    throw Error("BAD_PAGE");
  const key = createHash("sha256").update(bytes).digest("hex");
  let pending = validatedImages.get(key);
  if (!pending) {
    pending = (async () => {
      const image = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" });
      const { format } = await image.metadata();
      if (!format || !["jpeg", "png", "webp"].includes(format)) throw Error("BAD_PAGE");
      await image.resize(64).toBuffer();
    })();
    if (validatedImages.size >= 4000) validatedImages.clear();
    validatedImages.set(key, pending);
    pending.catch(() => validatedImages.delete(key));
  }
  await pending;
  return ext;
}
export type BookInfo = {
  Series: string;
  Number: number;
  Year: number;
  PageCount?: unknown;
  LanguageISO?: unknown;
  [key: string]: unknown;
};
export function parseComicInfo(
  xml: string,
  options?: {
    allowUnusableNumber?: boolean;
    allowMissingYear?: boolean;
    allowDecimalNumber?: boolean;
  },
): BookInfo {
  if (
    !xml ||
    xml.length > BOOK_LIMIT.maxXmlChars ||
    xml.includes("<!") ||
    XMLValidator.validate(xml) !== true
  )
    throw Error("BAD_METADATA");
  const info = new XMLParser({ processEntities: false }).parse(xml).ComicInfo;
  if (
    !info ||
    typeof info !== "object" ||
    Array.isArray(info) ||
    typeof info.Series !== "string"
  )
    throw Error("BAD_METADATA");
  const decodedSeries = unescapeXmlText(info.Series);
  if (!decodedSeries || decodedSeries.length > 220) throw Error("BAD_METADATA");
  info.Series = decodedSeries;
  if (info.Year === undefined || info.Year === "") {
    if (!options?.allowMissingYear) throw Error("BAD_METADATA");
    info.Year = Number.NaN;
  } else if (typeof info.Year !== "number" || !Number.isSafeInteger(info.Year)) {
    throw Error("BAD_METADATA");
  }
  const decimalAllowed = options?.allowDecimalNumber !== false;
  if (
    typeof info.Number !== "number" ||
    !Number.isFinite(info.Number) ||
    (!decimalAllowed && !Number.isSafeInteger(info.Number))
  ) {
    if (!options?.allowUnusableNumber) throw Error("BAD_METADATA");
    info.Number = Number.NaN;
  }
  if (
    info.LanguageISO !== undefined &&
    (typeof info.LanguageISO !== "string" || info.LanguageISO.length > 35)
  )
    throw Error("BAD_METADATA");
  return info as BookInfo;
}
async function scanBookZip(
  data: Buffer,
  onEntry: (zip: ZipFile, e: Entry) => Promise<void> | void,
) {
  const zip = await openBookZip(data);
  try {
    await new Promise<void>((ok, no) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        no(error);
      };
      zip.on("error", fail).once("end", () => {
        if (settled) return;
        settled = true;
        ok();
      });
      zip.on("entry", (e: Entry) => {
        if (settled) return;
        void Promise.resolve()
          .then(() => onEntry(zip, e))
          .then(() => {
            if (!settled) zip.readEntry();
          })
          .catch(fail);
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

export async function inspectBook(data: Buffer, options?: { mangaVolume?: boolean }) {
  const limits = bookLimits(data.length, options?.mangaVolume === true);
  const seen = new Set<string>();
  let metronInfo = false;
  let total = 0;
  let count = 0;
  let xml: Buffer | undefined;
  let pages = 0;
  let coverName: string | undefined;
  await scanBookZip(data, async (zip, e) => {
    const rawName = e.fileName;
    const name = rawName.toLowerCase();
    const isMetronInfo = rawName === "MetronInfo.xml";
    total += e.uncompressedSize;
    if (
      e.uncompressedSize > limits.maxEntryBytes ||
      total > limits.maxExpandedBytes ||
      e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio) ||
      e.generalPurposeBitFlag & 1 ||
      ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000 ||
      seen.has(name) ||
      (!isMetronInfo &&
        !(
          name === "comicinfo.xml" ||
          (!name.includes("/") &&
            !name.includes("\\") &&
            !/[\p{Cc}\p{Cf}]/u.test(name) &&
            /\.(?:jpg|jpeg|png|webp)$/i.test(name))
        ))
    )
      throw unsafeError(
        "UNSAFE_ARCHIVE",
        e.uncompressedSize > limits.maxEntryBytes
          ? "book-entry-size"
          : total > limits.maxExpandedBytes
            ? "book-expanded-limit"
            : e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio)
              ? "book-ratio-limit"
              : e.generalPurposeBitFlag & 1
                ? "book-encrypted"
                : ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000
                  ? "book-symlink"
                  : seen.has(name)
                    ? "book-duplicate-entry"
                    : "book-entry-type",
        rawName,
      );
    seen.add(name);
    if (isMetronInfo) {
      if (metronInfo || e.uncompressedSize <= 0)
        throw unsafeError("UNSAFE_ARCHIVE", "book-metron-duplicate", rawName);
      if (e.uncompressedSize > limits.maxXmlBytes) throw Error("BAD_METADATA");
      metronInfo = true;
      await extractBookEntry(zip, e);
      return;
    }
    if (name === "comicinfo.xml") {
      if (e.uncompressedSize > limits.maxXmlBytes) throw Error("BAD_METADATA");
      xml = await extractBookEntry(zip, e);
      return;
    }
    if (++count > limits.maxEntries)
      throw unsafeError("UNSAFE_ARCHIVE", "book-entry-count", rawName);
    pages++;
    if (!coverName || name.localeCompare(coverName, "en", { numeric: true }) < 0) coverName = name;
  });
  const xmlText = xml?.toString();
  if (!xmlText || Buffer.byteLength(xmlText, "utf8") > limits.maxXmlBytes)
    throw Error("BAD_METADATA");
  const info = parseComicInfo(xmlText);
  if (!pages || pages !== Number(info.PageCount) || !Number.isSafeInteger(Number(info.PageCount)))
    throw Error("BAD_METADATA");
  let coverBytes: Buffer | undefined;
  await scanBookZip(data, async (zip, e) => {
    const name = e.fileName.toLowerCase();
    if (name === "comicinfo.xml" || e.fileName === "MetronInfo.xml") return;
    const bytes = await extractBookEntry(zip, e);
    await validateImagePage(bytes, name);
    if (name === coverName) coverBytes = bytes;
  });
  const first = coverBytes as Buffer;
  const cover =
    imageFormat(first) === "jpeg"
      ? first
      : await sharp(first, { limitInputPixels: 24000000 }).jpeg({ quality: 95 }).toBuffer();
  return { info, cover, pages };
}
export type Edition = {
  id: string;
  start: number;
  end: number;
  language: string;
  quality: number;
  volume: boolean;
};
export function coverage(editions: Edition[], read: number[]) {
  const chosen = new Map<number, string>();
  for (const e of editions
    .filter((x) => /^en(-|$)/i.test(x.language))
    .sort((a, b) => Number(b.volume) - Number(a.volume) || b.quality - a.quality)) {
    if (!Number.isInteger(e.start) || e.start < 1 || !Number.isInteger(e.end) || e.end - e.start > 500)
      continue;
    for (let i = e.start; i <= e.end; i++) if (!chosen.has(i)) chosen.set(i, e.id);
  }
  return { chosen, read: [...new Set(read)] };
}
