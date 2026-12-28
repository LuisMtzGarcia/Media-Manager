"use strict";
// Standalone controlled library scan. Start with scripts/readiness-libraries.ps1.
const { root, port, storage, checkRoot } = require("../scripts/readiness-library-guard.cjs").guard(
  "komga",
);
const path = require("node:path"),
  assert = require("node:assert/strict"),
  crypto = require("node:crypto");
const { generateBook, inspectBook, bookPath } = require(path.resolve("dist/packages/core/books.js"));
const { Komga } = require(path.resolve("dist/packages/core/komga.js"));
const { setTimeout: wait } = require("node:timers/promises");
const base = "http://127.0.0.1:" + port + "/api/v1/",
  user = "manager@localhost.invalid",
  pwd = crypto.randomBytes(26).toString("hex");
const header = { Authorization: "Basic " + Buffer.from(user + ":" + pwd).toString("base64") },
  http = globalThis.fetch;
let phase = "profile",
  calls = 0;
const check = async () => {
  checkRoot();
  await storage.verify();
};
async function api(route, method = "GET", data) {
  if (!/^[a-zA-Z0-9_?&=.,/-]+$/.test(route) || route.includes("..")) throw Error("BAD_PATH");
  let headers = { ...header };
  if (route === "claim")
    headers = method === "POST" ? { "X-Komga-Email": user, "X-Komga-Password": pwd } : {};
  if (data) headers["content-type"] = "application/json";
  const r = await http(base + route, {
    headers,
    method,
    body: data ? JSON.stringify(data) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw Error("HTTP_" + r.status);
  if (method === "GET") return r.json();
  await r.body?.cancel();
}
globalThis.fetch = async (uri, options) => {
  const u = new URL(uri);
  if (
    u.origin !== "http://127.0.0.1:25601" ||
    !u.pathname.startsWith("/api/v1/") ||
    u.username ||
    u.password
  )
    throw Error("BAD_TARGET");
  if (options?.headers?.Authorization !== header.Authorization) throw Error("BAD_AUTH");
  calls++;
  return http(base + u.pathname.slice(8) + u.search, { ...options, redirect: "error" });
};
const spec = [
  ["Paper Lantern", 2026, [1]],
  ["Northern Skies", 2023, [10, 2, 1]],
  ["Northern Skies", 2024, [1]],
  ["Copper Trail", 2026, [1]],
];
(async () => {
  await check();
  assert.equal((await api("claim")).isClaimed, false);
  await api("claim", "POST");
  process.env.KOMGA_PASSWORD = pwd;
  const configure = async (name) => {
    const collection = await storage.dir(["Library", name], true);
    await api("libraries", "POST", {
      name,
      root: collection,
      scanInterval: "DISABLED",
      scanOnStartup: false,
      emptyTrashAfterScan: false,
      convertToCbz: false,
      repairExtensions: false,
      importComicInfoBook: true,
      importComicInfoSeries: true,
      importLocalArtwork: true,
      scanCbx: true,
      scanPdf: false,
      scanEpub: false,
      hashFiles: true,
      importComicInfoSeriesAppendVolume: false,
    });
  };
  if (process.env.AUDIT_SUITE) {
    phase = "isolated-db";
    await configure("Comics");
    await configure("Manga");
    const libs = await api("libraries");
    assert.deepEqual(
      libs.map((l) => l.root).sort(),
      ["Comics", "Manga"].map((n) => path.join(root, "Library", n)),
    );
    await require("../scripts/readiness-library.cjs").runLibraryTests("komga");
    phase = "inventory";
    await check();
    const books = (await api("books?size=100")).content.filter((b) => !b.deleted);
    const orders = [];
    const groups = {
      Comics: [
        ["Ivory Orbit", 2024, [1, 2, 3]],
        ["The Quiet Engine", 2025, [1]],
      ],
      Compendiums: [
        ["Silver Lattice", 2024, [1]],
        ["Lantern Index", 2025, [1, 2]],
      ],
    }[process.env.AUDIT_SUITE];
    if (groups) {
      const total = groups.reduce((sum, group) => sum + group[2].length, 0);
      assert.equal(books.length, total);
      assert.equal(new Set(books.map((b) => b.id)).size, total);
      assert.equal(new Set(books.map((b) => b.url)).size, total);
      assert.equal(new Set(books.map((b) => b.seriesId)).size, groups.length);
      const files = require("node:fs").readdirSync(path.join(root, "Library", "Comics"), {
        recursive: true,
        withFileTypes: true,
      });
      assert.ok(files.every((f) => !f.isSymbolicLink()));
      assert.deepEqual(
        files
          .filter((f) => f.isFile() && /\.cbz$/i.test(f.name))
          .map((f) => path.join(f.parentPath, f.name))
          .sort(),
        books.map((b) => b.url).sort(),
      );
      const komga = new Komga(storage);
      for (const [name, year, numbers] of groups) {
        phase = "inventory-series";
        const folder = bookPath({ kind: "comic", name, year }, 1).parts[2];
        const series = await komga.seriesFor("Comics", folder);
        assert.ok(series);
        const rows = (await api("series/" + series.id + "/books?size=100")).content.filter(
          (b) => !b.deleted,
        );
        const order = rows.map((b) => Number(b.metadata.numberSort));
        assert.deepEqual(order, numbers);
        orders.push(order);
        for (const book of rows) {
          assert.equal(book.seriesId, series.id);
          assert.equal(book.media.status, "READY");
          assert.equal(book.media.pagesCount, 3);
          assert.ok(books.some((b) => b.id === book.id && b.seriesId === series.id));
          assert.equal(path.dirname(book.url), path.join(root, "Library", "Comics", folder));
        }
      }
      phase = "inventory-rescan";
      assert.equal(await komga.verify(books[0].url, "Comics"), books[0].id);
      const again = (await api("books?size=100")).content.filter((b) => !b.deleted);
      assert.deepEqual(again.map((b) => b.id).sort(), books.map((b) => b.id).sort());
    }
    console.log(
      "KOMGA_DB_OBSERVED",
      JSON.stringify({
        suite: process.env.AUDIT_SUITE,
        books: books.length,
        ready: books.filter((b) => b.media?.status === "READY").length,
        orders,
      }),
    );
    return;
  }
  phase = "make";
  const comics = path.join(root, "Library", "Comics"),
    rows = [];
  await storage.dir(["Library", "Comics"], true);
  for (const [name, year, numbers] of spec) {
    const title = { id: "demo", generated: true, kind: "comic", name, year, aliases: [] };
    for (const number of numbers) {
      const buf = await generateBook(title, number),
        info = (await inspectBook(buf)).info;
      assert.equal(info.Number, number);
      assert.equal(info.Series, name);
      assert.equal(info.Year, year);
      const target = bookPath(title, number),
        dir = path.join(root, ...target.parts);
      assert(dir.startsWith(comics + path.sep));
      await check();
      const file = await storage.publish(target.parts, target.name, buf);
      rows.push({ series: name, year, number, dir, file });
    }
  }
  phase = "configure";
  await configure("Comics");
  const libs = await api("libraries");
  assert.equal(libs.length, 1);
  assert.equal(libs[0].root, comics);
  const adapter = new Komga(storage);
  phase = "deep-scan";
  const first = await adapter.verify(rows[0].file, "Comics");
  assert(first);
  let books = [];
  for (let retry = 0; retry < 35; retry++) {
    books = (await api("books?size=100")).content.filter((b) => !b.deleted);
    if (
      books.length === rows.length &&
      books.every((b) => b.media?.status === "READY" && b.media.pagesCount === 3)
    )
      break;
    await wait(750);
  }
  phase = "check-books";
  assert.equal(books.length, 6);
  const seen = new Set();
  const orders = [];
  for (const [name, year, numbers] of spec) {
    phase = "group";
    const expected = rows.filter((x) => x.series === name && x.year === year);
    const folder = path.basename(expected[0].dir);
    const target = await adapter.seriesFor("Comics", folder);
    assert(target);
    assert(!seen.has(target.id));
    seen.add(target.id);
    const group = books.filter((b) => b.seriesId === target.id);
    assert.equal(group.length, numbers.length);
    for (const item of expected) {
      const book = group.find((x) => x.url === item.file);
      assert(book);
      assert.equal(book.media.status, "READY");
      assert.equal(book.media.pagesCount, 3);
      assert.equal(Number(book.metadata.numberSort), item.number);
    }
    phase = "reading-order";
    const details = (await api("series/" + target.id + "/books?size=100")).content.filter(
      (b) => !b.deleted,
    );
    const order = details.map((b) => b.metadata.numberSort);
    orders.push(order);
    assert.deepEqual(
      order,
      numbers.toSorted((a, b) => a - b),
    );
  }
  phase = "rescan";
  assert.equal(await adapter.verify(rows[0].file, "Comics"), first);
  const after = (await api("books?size=100")).content.filter((b) => !b.deleted);
  assert.deepEqual(after.map((b) => b.id).sort(), books.map((b) => b.id).sort());
  console.log(
    "KOMGA_OBSERVED",
    JSON.stringify({
      physicalBooks: books.length,
      distinctSeries: seen.size,
      orders,
      readyPages: books.reduce((s, b) => s + b.media.pagesCount, 0),
      replay: "same IDs",
      adapterCalls: calls,
    }),
  );
})().catch((e) => {
  console.log(
    "KOMGA_CHECK_FAILED",
    phase,
    e.code ||
      e.cause?.code ||
      /readiness-komga\.cjs:(\d+)/.exec(e.stack || "")?.[1] ||
      (/^(HTTP_\d+|KOMGA_HTTP|SCAN_PENDING|UNSAFE_LIBRARY|BAD_TARGET|BAD_AUTH)$/.test(e.message)
        ? e.message
        : e.name),
  );
  process.exitCode = 1;
});
