import { zipSync, strToU8 } from "fflate";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { Title } from "./catalog";
import { component } from "./storage";
export function bookPath(t: Title, n: number) {
  const folder = component(t.name + " (" + t.year + ")");
  const num = String(n).padStart(4, "0");
  const stem = folder + (t.kind === "comic" ? " #" : t.volumesOnly ? " v" : " c") + num;
  return {
    parts: ["Library", t.kind === "comic" ? "Comics" : "Manga", folder],
    name: stem + ".cbz",
    stem,
  };
}
const escapeXml = (x: string) =>
  x.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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
  return Buffer.from(zipSync(entries, { level: 0, mtime: new Date(2020, 0, 1) }));
}
async function extract(zip: ZipFile, e: Entry) {
  const stream = await new Promise<NodeJS.ReadableStream>((ok, no) =>
    zip.openReadStream(e, (err, s) => (err ? no(err) : ok(s))),
  );
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > e.uncompressedSize) throw Error("ARCHIVE_LIMIT");
    chunks.push(Buffer.from(chunk));
  }
  const data = Buffer.concat(chunks);
  if (crc32(data) !== e.crc32) throw Error("CORRUPT_ARCHIVE");
  return data;
}
export function imageFormat(bytes: Buffer) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP")
    return "webp";
  throw Error("UNSAFE_IMAGE");
}
export async function inspectBook(data: Buffer) {
  if (data.length > 128 * 1024 ** 2) throw Error("ARCHIVE_LIMIT");
  const zip = await new Promise<ZipFile>((ok, no) =>
    fromBuffer(data, { lazyEntries: true, strictFileNames: true }, (err, z) => (err ? no(err) : ok(z))),
  );
  const entries = new Map<string, Buffer>();
  let total = 0;
  await new Promise<void>((ok, no) => {
    zip.on("error", no).once("end", ok);
    zip.on("entry", (e: Entry) => {
      const name = e.fileName.toLowerCase();
      total += e.uncompressedSize;
      if (
        entries.size >= 500 ||
        e.uncompressedSize > 16 * 1024 ** 2 ||
        total > 192 * 1024 ** 2 ||
        e.uncompressedSize > Math.max(1024, e.compressedSize * 150) ||
        e.generalPurposeBitFlag & 1 ||
        ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000 ||
        entries.has(name) ||
        !/^(?:comicinfo\.xml|[\w -]+\.(?:jpg|jpeg|png|webp))$/.test(name)
      )
        return no(Error("UNSAFE_ARCHIVE"));
      extract(zip, e)
        .then((buf) => {
          entries.set(name, buf);
          zip.readEntry();
        })
        .catch(no);
    });
    zip.readEntry();
  }).finally(() => zip.close());
  const xml = entries.get("comicinfo.xml")?.toString();
  if (!xml || xml.length > 65536 || xml.includes("<!") || XMLValidator.validate(xml) !== true)
    throw Error("BAD_METADATA");
  const info = new XMLParser({ processEntities: false }).parse(xml).ComicInfo;
  if (
    typeof info?.Series !== "string" ||
    info.Series.length > 220 ||
    typeof info.Number !== "number" ||
    !Number.isSafeInteger(info.Year)
  )
    throw Error("BAD_METADATA");
  info.Series = info.Series.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  entries.delete("comicinfo.xml");
  if (!info?.Series || !entries.size || entries.size !== Number(info.PageCount))
    throw Error("BAD_METADATA");
  const names = [...entries.keys()].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  for (const name of names) {
    const bytes = entries.get(name) as Buffer;
    const ext = imageFormat(bytes);
    if (!name.endsWith("." + ext) && !(ext === "jpeg" && name.endsWith(".jpg"))) throw Error("BAD_PAGE");
    const image = sharp(bytes, { limitInputPixels: 24000000, failOn: "warning" });
    const { format } = await image.metadata();
    if (!format || !["jpeg", "png", "webp"].includes(format)) throw Error("BAD_PAGE");
    await image.resize(64).toBuffer();
  }
  const first = entries.get(names[0]) as Buffer;
  const cover =
    imageFormat(first) === "jpeg"
      ? first
      : await sharp(first, { limitInputPixels: 24000000 }).jpeg({ quality: 95 }).toBuffer();
  return { info, cover, pages: names.length };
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
