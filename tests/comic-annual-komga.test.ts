import assert from "node:assert/strict";
import test from "node:test";
import { Komga } from "../packages/core/komga";
import type { Storage } from "../packages/core/storage";

test("Komga client patches fractional metadata and creates/updates ordered read lists", async () => {
  const previousPassword = process.env.KOMGA_PASSWORD;
  const previousFetch = globalThis.fetch;
  process.env.KOMGA_PASSWORD = "test-komga-password";
  const calls: { method: string; url: string; body?: string; contentType?: string }[] = [];
  const readLists: Record<string, unknown>[] = [];
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({
      method,
      url,
      ...(body ? { body } : {}),
      ...(headers["Content-Type"] ? { contentType: headers["Content-Type"] } : {}),
    });
    if (url.endsWith("/libraries") && method === "GET")
      return json([
        {
          root: "Library/Comics",
          id: "lib-comics",
          name: "Comics",
          scanOnStartup: false,
          emptyTrashAfterScan: false,
          scanInterval: "DISABLED",
        },
      ]);
    if (url.includes("/books?library_id=lib-comics") && method === "GET")
      return json({
        last: true,
        content: [
          {
            id: "book-annual",
            url: "Annual 1.cbz",
            deleted: false,
            media: { status: "READY", pagesCount: 3 },
          },
        ],
      });
    if (url.includes("/readlists?library_id=lib-comics") && method === "GET")
      return json(readLists);
    if (url.endsWith("/readlists") && method === "POST") {
      const payload = JSON.parse(body ?? "{}") as Record<string, unknown>;
      const created = { id: "rl-9", ...payload };
      readLists.push(created);
      return json(created);
    }
    if (url.includes("/books/book-annual/metadata") && method === "PATCH")
      return new Response(null, { status: 204 });
    if (url.includes("/readlists/rl-9") && method === "PATCH") return new Response(null, { status: 204 });
    if (url.includes("/readlists/rl-9") && method === "DELETE") {
      if (readLists.length === 0) return new Response(null, { status: 404 });
      readLists.splice(0, readLists.length);
      return new Response(null, { status: 204 });
    }
    throw Error("UNEXPECTED_KOMGA_REQUEST " + method + " " + url);
  };
  try {
    const storage = {
      dir: async (parts: string[]) => parts.join("/"),
    } as unknown as Storage;
    const komga = new Komga(storage);
    assert.equal(await komga.libraryId("Comics"), "lib-comics");
    const resolved = await komga.resolveBookIds("Comics", ["Annual 1.cbz", "missing.cbz"]);
    assert.deepEqual([...resolved.entries()], [["Annual 1.cbz", "book-annual"]]);

    await komga.updateBookMetadata("book-annual", {
      title: "Annual #1",
      numberSort: 12.5,
      numberSortLock: true,
    });
    const metadataCall = calls.find((call) => call.url.includes("/books/book-annual/metadata"));
    assert.ok(metadataCall);
    assert.equal(metadataCall.method, "PATCH");
    assert.equal(metadataCall.contentType, "application/json");
    assert.deepEqual(JSON.parse(metadataCall.body ?? "{}"), {
      title: "Annual #1",
      numberSort: 12.5,
      numberSortLock: true,
    });

    assert.deepEqual(await komga.listReadLists("lib-comics"), []);
    const created = await komga.createReadList({
      name: "The Amazing Spider-Man (2018) — Reading Order",
      ordered: true,
      bookIds: ["book-12", "book-annual", "book-13"],
    });
    assert.deepEqual(created, { id: "rl-9" });
    const createCall = calls.find((call) => call.method === "POST" && call.url.endsWith("/readlists"));
    assert.ok(createCall);
    assert.deepEqual(JSON.parse(createCall.body ?? "{}"), {
      name: "The Amazing Spider-Man (2018) — Reading Order",
      summary: "",
      ordered: true,
      bookIds: ["book-12", "book-annual", "book-13"],
    });
    assert.deepEqual(await komga.listReadLists("lib-comics"), readLists);

    await komga.updateReadList("rl-9", {
      ordered: true,
      bookIds: ["book-12", "book-annual", "book-13", "book-14"],
    });
    const updateCall = calls.find((call) => call.method === "PATCH" && call.url.includes("/readlists/rl-9"));
    assert.ok(updateCall);
    assert.deepEqual(JSON.parse(updateCall.body ?? "{}"), {
      ordered: true,
      bookIds: ["book-12", "book-annual", "book-13", "book-14"],
    });

    await komga.deleteReadList("rl-9");
    const deleteCall = calls.find(
      (call) => call.method === "DELETE" && call.url.includes("/readlists/rl-9"),
    );
    assert.ok(deleteCall);
    assert.deepEqual(await komga.listReadLists("lib-comics"), []);
    // Already-missing list (404) is treated as cleared idempotently.
    await komga.deleteReadList("rl-9");
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPassword === undefined) delete process.env.KOMGA_PASSWORD;
    else process.env.KOMGA_PASSWORD = previousPassword;
  }
});
