import { setTimeout as wait } from "node:timers/promises";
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
  ): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: this.authHeader() };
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
}
