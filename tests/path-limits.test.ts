import assert from "node:assert/strict";
import test from "node:test";
import { bookPath } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { videoPath } from "../packages/core/intake";
import { component } from "../packages/core/storage";

const long = (prefix: string, length: number) => prefix + "x".repeat(length - prefix.length);

test("long video and book titles shorten deterministically with room for suffixes and no collisions", () => {
  const movieA: Title = {
    id: "movie:long-a",
    name: long("A Very Long Synthetic Feature Title ", 112),
    year: 2021,
    kind: "movie",
    aliases: [],
  };
  const movieB: Title = { ...movieA, id: "movie:long-b", name: movieA.name.slice(0, -1) + "y" };
  const pathA = videoPath(movieA, 1, 1);
  const pathB = videoPath(movieB, 1, 1);
  assert.deepEqual(videoPath(movieA, 1, 1), pathA, "deterministic");
  assert.notEqual(pathA.parts[2], pathB.parts[2], "long titles do not collide");
  assert.notEqual(pathA.stem, pathB.stem);
  assert.ok(component(pathA.parts[2]).length <= 120);
  assert.ok(component(pathA.stem + ".mkv").length <= 120);
  assert.ok(component(pathA.stem + ".es-419.srt").length <= 120);

  const series: Title = {
    id: "tv:long-series",
    name: long("A Very Long Synthetic Series Title ", 105),
    year: 2026,
    kind: "tv",
    aliases: [],
  };
  const episode = videoPath(series, 1, 1);
  assert.ok(component(episode.parts[2]).length <= 120);
  assert.ok(component(episode.stem + ".mkv").length <= 120);
  assert.ok(component(episode.stem + ".es-419.srt").length <= 120);
  assert.match(episode.stem, / - S01E01$/);

  const comicA: Title = {
    id: "comic:long-a",
    name: long("A Very Long Synthetic Comic Title ", 112),
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const comicB: Title = { ...comicA, id: "comic:long-b", name: comicA.name.slice(0, -1) + "y" };
  const bookA = bookPath(comicA, 1);
  const bookB = bookPath(comicB, 1);
  assert.deepEqual(bookPath(comicA, 1), bookA, "deterministic");
  assert.notEqual(bookA.parts[2], bookB.parts[2], "long book titles do not collide");
  assert.notEqual(bookA.name, bookB.name);
  assert.ok(component(bookA.parts[2]).length <= 120);
  assert.ok(component(bookA.name).length <= 120);
  assert.ok(component(bookA.stem + ".jpg").length <= 120);
});

test("previously publishable long names keep their exact existing paths", () => {
  const movieName = "M".repeat(105);
  const movie: Title = {
    id: "movie:existing-long",
    name: movieName,
    year: 2021,
    kind: "movie",
    aliases: [],
  };
  const movieBase = movieName + " (2021)";
  assert.equal(movieBase.length, 112);
  assert.deepEqual(videoPath(movie, 1, 1), {
    parts: ["Library", "Movies", movieBase],
    stem: movieBase,
  });
  const seriesName = "S".repeat(97);
  const series: Title = {
    id: "tv:existing-long",
    name: seriesName,
    year: 2026,
    kind: "tv",
    aliases: [],
  };
  const seriesBase = seriesName + " (2026)";
  assert.equal(seriesBase.length, 104);
  assert.deepEqual(videoPath(series, 1, 1), {
    parts: ["Library", "TV Shows", seriesBase, "Season 01"],
    stem: seriesBase + " - S01E01",
  });
  const comicName = "C".repeat(103);
  const comic: Title = {
    id: "comic:existing-long",
    name: comicName,
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  const comicBase = comicName + " (2024)";
  assert.equal(comicBase.length, 110);
  assert.deepEqual(bookPath(comic, 1), {
    parts: ["Library", "Comics", comicBase],
    name: comicBase + " #0001.cbz",
    stem: comicBase + " #0001",
  });
});

test("already published short paths stay unchanged", () => {
  const movie: Title = {
    id: "movie:transformers",
    name: "Transformers",
    year: 2007,
    kind: "movie",
    aliases: [],
  };
  assert.deepEqual(videoPath(movie, 1, 1), {
    parts: ["Library", "Movies", "Transformers (2007)"],
    stem: "Transformers (2007)",
  });
  const series: Title = {
    id: "tv:harbor-lights",
    name: "Harbor Lights",
    year: 2026,
    kind: "tv",
    aliases: [],
  };
  assert.deepEqual(videoPath(series, 2, 2), {
    parts: ["Library", "TV Shows", "Harbor Lights (2026)", "Season 02"],
    stem: "Harbor Lights (2026) - S02E02",
  });
  const comic: Title = {
    id: "comic:batman-the-dark-knight-returns",
    name: "Batman: The Dark Knight Returns",
    year: 1986,
    kind: "comic",
    aliases: [],
  };
  assert.deepEqual(bookPath(comic, 1), {
    parts: ["Library", "Comics", "Batman - The Dark Knight Returns (1986)"],
    name: "Batman - The Dark Knight Returns (1986) #0001.cbz",
    stem: "Batman - The Dark Knight Returns (1986) #0001",
  });
});
