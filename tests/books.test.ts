import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "fflate";
import { capacity, component } from "../packages/core/storage";
import { inspectBook, bookPath, generateBook, coverage } from "../packages/core/books";
import { catalog, type Title } from "../packages/core/catalog";
test("unsafe paths and low space fail closed", () => {
  for (const p of ["..", "C:", "a/b", "CON", "x.", "A\\B", "file:stream"])
    assert.throws(() => component(p));
  assert.throws(() => capacity(150, 30, 30, 100));
  assert.throws(() => capacity(NaN, 1));
  capacity(151, 30, 20, 100);
});
test("book paths replace Windows-forbidden title characters without weakening unsafe-name checks", () => {
  const title: Title = {
    id: "comic:batman-the-dark-knight-returns",
    name: "Batman: The Dark Knight Returns",
    year: 1986,
    kind: "comic",
    aliases: [],
  };
  const path = bookPath(title, 1);
  assert.deepEqual(path.parts, [
    "Library",
    "Comics",
    "Batman - The Dark Knight Returns (1986)",
  ]);
  assert.equal(path.name, "Batman - The Dark Knight Returns (1986) #0001.cbz");
  assert.equal(bookPath(catalog[0], 2).parts[2], catalog[0].name + " (" + catalog[0].year + ")");
});
test("generated CBZ has deterministic checksum input, ComicInfo, cover and ordered issue", async () => {
  const t = catalog[0],
    data = await generateBook(t, 1);
  assert.deepEqual(data, await generateBook(t, 1));
  const book = await inspectBook(data);
  assert.equal(book.info.Series, t.name);
  assert.equal(book.info.Number, 1);
  assert.equal(book.pages, 3);
  assert.equal(book.cover[0], 255);
  assert.ok(bookPath(t, 2).name < bookPath(t, 10).name);
  assert.notEqual(bookPath(t, 2).name, bookPath({ ...t, year: 1990 }, 2).name);
  data[43] ^= 1;
  await assert.rejects(inspectBook(data));
});
test("unsafe archive entries, truncation and unsupported metadata rejected", async () => {
  for (const name of ["../out.jpg", "run.exe", "dir/nested.zip", "junk.jpg"]) {
    await assert.rejects(inspectBook(Buffer.from(zipSync({ [name]: new Uint8Array(100) }))));
  }
  await assert.rejects(inspectBook(Buffer.alloc(42)));
});
test("English volume supersedes chapters without erasing read history", () => {
  const chapter = { id: "c", start: 1, end: 1, language: "en", quality: 100, volume: false };
  const { chosen, read } = coverage(
    [
      chapter,
      { ...chapter, id: "jp", language: "ja", volume: true, end: 6 },
      { ...chapter, id: "vol1", end: 4, volume: true },
    ],
    [1],
  );
  assert.deepEqual([...chosen.values()], Array(4).fill("vol1"));
  assert.deepEqual(read, [1]);
});
