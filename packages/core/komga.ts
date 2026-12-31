import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { annualBookPath, annualSortKey, type AnnualBookRecord } from "./books";
import type {
  AnnualKomgaMetadataPatch,
  AnnualKomgaReadList,
  ResolvedSlot,
} from "./annuals";
import type { Title } from "./catalog";
import type { Storage } from "./storage";

export interface Library {
  verify(filename: string, collection: string): Promise<string>;
}

export interface KomgaSeriesPoster {
  id: string;
  type: string;
  selected: boolean;
  mediaType?: string;
  fileSize?: number;
  width?: number;
  height?: number;
}

export interface KomgaSeries {
  id: string;
  libraryId: string;
  name: string;
  url: string;
  deleted?: boolean;
  metadata?: {
    title?: string;
    releaseDate?: string;
    [key: string]: unknown;
  };
}

export interface SeriesArtLibrary {
  seriesFor(collection: string, folder: string): Promise<KomgaSeries | null>;
  listSeriesPosters(seriesId: string): Promise<KomgaSeriesPoster[]>;
  readSeriesThumbnail(seriesId: string): Promise<Buffer>;
  addSeriesPoster(seriesId: string, bytes: Buffer, selected?: boolean): Promise<KomgaSeriesPoster>;
  deleteSeriesPoster(seriesId: string, posterId: string): Promise<void>;
}

export type KomgaReadListEntry = {
  kind: "issue" | "annual";
  id: string;
  title: string;
  numberSort: number;
  seriesName: string;
  year?: number;
  annualNumber?: number;
  required?: boolean;
};

export type KomgaReadListMapping = {
  name: string;
  ordered: true;
  entries: KomgaReadListEntry[];
};

// Bounded code-point-safe readable name used by mapper and sync so Komga and
// PostgreSQL agree before any remote write; long names receive a stable hash
// suffix so distinct truncated series never collide, and no surrogate pair is
// ever split.
export function annualReadListName(parent: Pick<Title, "name" | "year">) {
  const suffix = " (" + parent.year + ") \u2014 Reading Order";
  const clean = String(parent.name ?? "")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const full = (clean || "Series") + suffix;
  if (full.length <= 240) return full;
  const digest = createHash("sha256")
    .update(String(parent.name ?? "") + "|" + String(parent.year))
    .digest("hex")
    .slice(0, 8);
  const hashPart = " [" + digest + "]";
  const bodyMax = 240 - suffix.length - hashPart.length;
  let body = "";
  for (const character of clean) {
    if (body.length + character.length > bodyMax) break;
    body += character;
  }
  body = body.trimEnd();
  if (!body) body = "Series";
  return body + hashPart + suffix;
}

export type KomgaAnnualMapping = {
  collection: string;
  folder: string;
  filename: string;
  book: {
    title: string;
    seriesName: string;
    seriesTitle: string;
    seriesYear: number;
    number: number;
    numberSort: number;
    year: number;
    metadata: {
      series: string;
      number: number;
      numberSort: number;
      year: number;
      annualNumber: number;
      parentTitle: string;
    };
  };
  readList: KomgaReadListMapping;
};

// Pure mapping for an anchored annual: same parent series identity and folder,
// with the fractional reading position exposed as Komga numberSort and a
// read-list entry. No Komga request is made here.
export function komgaAnnualMapping(
  parent: Title,
  annual: AnnualBookRecord,
  options: { collection?: string } = {},
): KomgaAnnualMapping {
  const path = annualBookPath(parent, annual);
  const numberSort = Number(annualSortKey(annual).toFixed(6));
  const title = annual.label ?? "Annual #" + annual.annualNumber;
  return {
    collection: options.collection ?? path.parts[1],
    folder: path.parts[2],
    filename: path.name,
    book: {
      title,
      seriesName: parent.name,
      seriesTitle: parent.name,
      seriesYear: parent.year,
      number: numberSort,
      numberSort,
      year: annual.year,
      metadata: {
        series: parent.name,
        number: numberSort,
        numberSort,
        year: annual.year,
        annualNumber: annual.annualNumber,
        parentTitle: parent.id,
      },
    },
    readList: {
      name: annualReadListName(parent),
      ordered: true,
      entries: [
        {
          kind: "annual",
          id: annual.id,
          title,
          numberSort,
          seriesName: parent.name,
          year: annual.year,
          annualNumber: annual.annualNumber,
          required: annual.required ?? false,
        },
      ],
    },
  };
}

// Converts resolved issue/annual slots into one ordered parent-series read list
// whose issue rows keep integer sort keys and annual rows keep fractional ones.
export function komgaSeriesReadList(
  parent: Title,
  slots: ResolvedSlot[],
): KomgaReadListMapping {
  const entries = slots
    .map((slot): KomgaReadListEntry => {
      if (slot.kind === "annual") {
        if (slot.annualNumber === undefined || slot.year === undefined)
          throw Error("ANNUAL_INVALID");
        return {
          kind: "annual",
          id: slot.id,
          title: slot.label ?? "Annual #" + slot.annualNumber,
          numberSort: slot.sortKey,
          seriesName: parent.name,
          year: slot.year,
          annualNumber: slot.annualNumber,
          required: slot.required ?? false,
        };
      }
      if (slot.unit === null) throw Error("INVALID_ISSUE_UNIT");
      return {
        kind: "issue",
        id: slot.id,
        title: parent.name + " #" + slot.unit,
        numberSort: slot.unit,
        seriesName: parent.name,
      };
    })
    .sort((left, right) => left.numberSort - right.numberSort || left.id.localeCompare(right.id));
  return {
    name: annualReadListName(parent),
    ordered: true,
    entries,
  };
}

const BASE = "http://127.0.0.1:25601/api/v1/";

export class Komga implements Library, SeriesArtLibrary {
  constructor(private storage: Storage) {}

  private authHeader() {
    if (!process.env.KOMGA_PASSWORD) throw Error("KOMGA_CONFIG");
    const key = Buffer.from("manager@localhost.invalid:" + process.env.KOMGA_PASSWORD).toString(
      "base64",
    );
    return "Basic " + key;
  }

  private async api(
    path: string,
    method = "GET",
    body?: BodyInit,
    timeout = 6000,
    allowNotFound = false,
  ): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: this.authHeader() };
    if (typeof body === "string") headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(BASE + path, {
        headers,
        method,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw Error("KOMGA_HTTP");
    }
    if (allowNotFound && res.status === 404) return undefined;
    if (!res.ok) throw Error("KOMGA_HTTP");
    try {
      if (method === "GET") return await res.json();
      const type = res.headers.get("content-type") ?? "";
      if (res.status !== 204 && type.includes("json")) return await res.json();
      return undefined;
    } catch {
      throw Error("KOMGA_HTTP");
    }
  }

  private async binary(path: string, timeout = 15000): Promise<Buffer> {
    const headers = { Authorization: this.authHeader() };
    try {
      const res = await fetch(BASE + path, {
        headers,
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw Error("KOMGA_HTTP");
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      if (error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)) throw error;
      throw Error("KOMGA_HTTP");
    }
  }

  private async libraries() {
    return (await this.api("libraries")) as {
      root: string;
      id: string;
      name: string;
      scanOnStartup: boolean;
      emptyTrashAfterScan: boolean;
      scanInterval: string;
    }[];
  }

  private async safeLibrary(collection: string) {
    const dir = await this.storage.dir(["Library", collection]);
    const lib = (await this.libraries()).find((entry) => entry.root === dir);
    if (
      !lib ||
      lib.scanOnStartup ||
      lib.emptyTrashAfterScan ||
      lib.scanInterval !== "DISABLED"
    ) {
      throw Error("UNSAFE_LIBRARY");
    }
    return { dir, lib };
  }

  async verify(filename: string, collection: string) {
    const { lib } = await this.safeLibrary(collection);
    await this.storage.verify();
    await this.api("libraries/" + lib.id + "/scan?deep=true", "POST");
    for (let i = 0; i < 25; i++) {
      await wait(800);
      for (let page = 0; page < 20; page++) {
        const books = (await this.api("books?library_id=" + lib.id + "&size=100&page=" + page)) as {
          last: boolean;
          content: {
            id: string;
            url: string;
            deleted: boolean;
            media: { status: string; pagesCount: number };
          }[];
        };
        const book = books.content.find(
          (x) =>
            x.url === filename && !x.deleted && x.media.status === "READY" && x.media.pagesCount > 0,
        );
        if (book) {
          await this.storage.verify();
          return book.id;
        }
        if (books.last || books.content.length < 100) break;
      }
    }
    throw Error("SCAN_PENDING");
  }

  async seriesFor(collection: string, folder: string): Promise<KomgaSeries | null> {
    const { lib } = await this.safeLibrary(collection);
    const dir = await this.storage.dir(["Library", collection, folder]);
    for (let page = 0; page < 20; page++) {
      const series = (await this.api(
        `series?library_id=${encodeURIComponent(lib.id)}&size=100&page=${page}`,
      )) as { last: boolean; content: KomgaSeries[] };
      const match = series.content.find((entry) => entry.url === dir && !entry.deleted);
      if (match) return match;
      if (series.last || series.content.length < 100) break;
    }
    return null;
  }

  async listSeriesPosters(seriesId: string): Promise<KomgaSeriesPoster[]> {
    const posters = (await this.api(
      `series/${encodeURIComponent(seriesId)}/thumbnails`,
    )) as KomgaSeriesPoster[];
    if (!Array.isArray(posters)) throw Error("KOMGA_HTTP");
    return posters;
  }

  async readSeriesThumbnail(seriesId: string): Promise<Buffer> {
    return await this.binary(`series/${encodeURIComponent(seriesId)}/thumbnail`);
  }

  async addSeriesPoster(
    seriesId: string,
    bytes: Buffer,
    selected = true,
  ): Promise<KomgaSeriesPoster> {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw Error("ART_SIZE");
    const form = new FormData();
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    form.append("file", new Blob([copy], { type: "image/jpeg" }), "poster.jpg");
    const poster = (await this.api(
      `series/${encodeURIComponent(seriesId)}/thumbnails?selected=${selected ? "true" : "false"}`,
      "POST",
      form,
      20000,
    )) as KomgaSeriesPoster | undefined;
    if (!poster || typeof poster.id !== "string") throw Error("KOMGA_HTTP");
    return poster;
  }

  async deleteSeriesPoster(seriesId: string, posterId: string): Promise<void> {
    await this.api(
      `series/${encodeURIComponent(seriesId)}/thumbnails/${encodeURIComponent(posterId)}`,
      "DELETE",
    );
  }

  async libraryId(collection: string): Promise<string> {
    return (await this.safeLibrary(collection)).lib.id;
  }

  async resolveBookIds(collection: string, filenames: string[]): Promise<Map<string, string>> {
    const { lib } = await this.safeLibrary(collection);
    const wanted = new Set(filenames);
    const found = new Map<string, string>();
    if (!wanted.size) return found;
    for (let page = 0; page < 20; page++) {
      const books = (await this.api(
        `books?library_id=${encodeURIComponent(lib.id)}&size=100&page=${page}`,
      )) as {
        last: boolean;
        content: {
          id: string;
          url: string;
          deleted?: boolean;
          media?: { status?: string; pagesCount?: number };
        }[];
      };
      for (const book of books.content ?? []) {
        if (
          wanted.has(book.url) &&
          !book.deleted &&
          book.media?.status === "READY" &&
          Number(book.media?.pagesCount) > 0
        )
          found.set(book.url, book.id);
      }
      if (books.last || (books.content?.length ?? 0) < 100) break;
    }
    return found;
  }

  async updateBookMetadata(bookId: string, patch: AnnualKomgaMetadataPatch): Promise<void> {
    if (!bookId) throw Error("KOMGA_HTTP");
    await this.api(
      `books/${encodeURIComponent(bookId)}/metadata`,
      "PATCH",
      JSON.stringify(patch),
    );
  }

  async listReadLists(libraryId: string): Promise<AnnualKomgaReadList[]> {
    const result = (await this.api(
      `readlists?library_id=${encodeURIComponent(libraryId)}&unpaged=true`,
    )) as AnnualKomgaReadList[] | { content?: AnnualKomgaReadList[]; last?: boolean };
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.content)) {
      const lists = [...result.content];
      for (let page = 1; page < 20 && result.last === false; page++) {
        const next = (await this.api(
          `readlists?library_id=${encodeURIComponent(libraryId)}&size=100&page=${page}`,
        )) as { content?: AnnualKomgaReadList[]; last?: boolean };
        if (!next || !Array.isArray(next.content)) break;
        lists.push(...next.content);
        if (next.last !== false || next.content.length < 100) break;
      }
      return lists;
    }
    throw Error("KOMGA_HTTP");
  }

  async createReadList(input: {
    name: string;
    ordered: boolean;
    bookIds: string[];
  }): Promise<{ id: string }> {
    const created = (await this.api(
      "readlists",
      "POST",
      JSON.stringify({
        name: input.name,
        summary: "",
        ordered: input.ordered,
        bookIds: input.bookIds,
      }),
      20000,
    )) as { id?: unknown } | undefined;
    if (!created || typeof created.id !== "string" || !created.id) throw Error("KOMGA_HTTP");
    return { id: created.id };
  }

  async updateReadList(
    id: string,
    input: { ordered: boolean; bookIds: string[] },
  ): Promise<void> {
    if (!id) throw Error("KOMGA_HTTP");
    await this.api(
      `readlists/${encodeURIComponent(id)}`,
      "PATCH",
      JSON.stringify({ ordered: input.ordered, bookIds: input.bookIds }),
      20000,
    );
  }

  async deleteReadList(id: string): Promise<void> {
    if (!id) throw Error("KOMGA_HTTP");
    // Idempotent delete: an already-missing read list (404) counts as cleared.
    await this.api(
      `readlists/${encodeURIComponent(id)}`,
      "DELETE",
      undefined,
      20000,
      true,
    );
  }
}
