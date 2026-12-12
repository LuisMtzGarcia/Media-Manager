import { setTimeout as wait } from "node:timers/promises";
import type { Storage } from "./storage";

export interface Library {
  verify(filename: string, collection: string): Promise<string>;
}
export class Komga implements Library {
  constructor(private storage: Storage) {}
  private async api(path: string, method = "GET") {
    if (!process.env.KOMGA_PASSWORD) throw Error("KOMGA_CONFIG");
    const key = Buffer.from("manager@localhost.invalid:" + process.env.KOMGA_PASSWORD).toString(
      "base64",
    );
    const res = await fetch("http://127.0.0.1:25601/api/v1/" + path, {
      headers: { Authorization: "Basic " + key },
      method,
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw Error("KOMGA_HTTP");
    if (method === "GET") return res.json();
  }
  async verify(filename: string, collection: string) {
    const dir = await this.storage.dir(["Library", collection]);
    const libs = (await this.api("libraries")) as {
      root: string;
      id: string;
      scanOnStartup: boolean;
      emptyTrashAfterScan: boolean;
      scanInterval: string;
    }[];
    const lib = libs.find((l) => l.root === dir);
    if (!lib || lib.scanOnStartup || lib.emptyTrashAfterScan || lib.scanInterval !== "DISABLED")
      throw Error("UNSAFE_LIBRARY");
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
}
