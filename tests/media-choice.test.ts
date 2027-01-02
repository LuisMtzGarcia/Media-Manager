import assert from "node:assert/strict";
import test from "node:test";
import { resolve, type Title } from "../packages/core/catalog";
import {
  bareYearMovieOnly,
  compactMediaAnswer,
  findMangaAnimeCollision,
  hasExplicitNonAnimeMangaKind,
  hasLeadingMediaCue,
  hasMediaChoiceTokens,
  hasNonAnimeMangaMediaWords,
  hasUnaccountedNonAnimeMangaMediaWords,
  isLocalWebActor,
  mediaChoiceQuestion,
  mediaFollowUpText,
  mediaFollowUpUnit,
  mediaSignals,
  mediaTitleQueryCandidates,
  normalizeVolumeUnits,
} from "../packages/core/media-choice";

const title = (
  id: string,
  name: string,
  kind: Title["kind"],
  year = 2020,
  aliases: string[] = [],
): Title => ({ id, name, kind, year, aliases });

const soloManga = title("solo-manga", "Solo Leveling", "manga", 2018);
const soloAnime = title("solo-anime", "Solo Leveling", "anime", 2019);

test("compact media answers map only per-question numbers and words", () => {
  for (const answer of ["1", "1.", "1 manga", "manga", "Mangas", " MANGA "])
    assert.equal(compactMediaAnswer(answer), "manga", answer);
  for (const answer of ["2", "2.", "2 anime", "anime", "Animes"])
    assert.equal(compactMediaAnswer(answer), "anime", answer);
  for (const answer of ["cancel", "yes", "comic", "movie", "3", "5", ""])
    assert.equal(compactMediaAnswer(answer), undefined, answer);
  assert.match(mediaChoiceQuestion("Solo Leveling"), /1 Manga, 2 Anime, cancel/);
  assert.match(mediaChoiceQuestion("Solo Leveling"), /Solo Leveling/);
});

test("cue detection uses whole tokens outside title mentions and flags conflicts", () => {
  assert.equal(mediaSignals("Download Watchmen", []).kind, undefined);
  assert.equal(mediaSignals("Download Watchmen", [title("w", "Watchmen", "anime")]).kind, undefined);
  const read = mediaSignals("read Solo Leveling", [soloManga, soloAnime]);
  assert.equal(read.kind, "manga");
  assert.equal(read.readCue, true);
  assert.equal(mediaSignals("I want to read Solo Leveling", [soloManga]).kind, "manga");
  assert.equal(mediaSignals("watching Solo Leveling episodes", [soloManga, soloAnime]).kind, "anime");
  assert.equal(mediaSignals("Download Solo Leveling anime", [soloManga, soloAnime]).kind, "anime");
  assert.equal(mediaSignals("Download Solo Leveling manga", [soloManga, soloAnime]).kind, "manga");
  const readWatch = mediaSignals("read and watch Solo Leveling", [soloManga, soloAnime]);
  assert.equal(readWatch.conflicted, true);
  assert.equal(readWatch.kind, undefined);
  const bothWords = mediaSignals("Download Solo Leveling manga anime", [soloManga, soloAnime]);
  assert.equal(bothWords.conflicted, true);
  const explicitVsCue = mediaSignals("watch Solo Leveling manga", [soloManga, soloAnime]);
  assert.equal(explicitVsCue.conflicted, true);
  // Same-kind cue and explicit word do not conflict.
  assert.equal(mediaSignals("manga read Solo Leveling", [soloManga]).kind, "manga");
  // Literal title words are masked rather than treated as cues.
  const readOrDie = title("rod", "Read or Die", "manga");
  assert.equal(mediaSignals("Download Read or Die", [readOrDie]).kind, undefined);
  const watchDogs = title("wd", "Watch Dogs", "anime");
  assert.equal(mediaSignals("Download Watch Dogs", [watchDogs]).kind, undefined);
  assert.equal(mediaSignals("watch Watch Dogs", [watchDogs]).kind, "anime");
});

test("query candidates strip request and cue edges without mangling literal titles", () => {
  const candidates = (text: string) => mediaTitleQueryCandidates(text);
  assert.ok(candidates("read Solo Leveling").includes("Solo Leveling"));
  assert.ok(candidates("I want to read Solo Leveling").includes("Solo Leveling"));
  assert.ok(candidates("watching Solo Leveling episodes").includes("Solo Leveling"));
  assert.ok(candidates("Solo Leveling episodes").includes("Solo Leveling"));
  assert.ok(candidates("read and watch Solo Leveling").includes("Solo Leveling"));
  assert.ok(candidates("Solo Leveling manga anime").includes("Solo Leveling"));
  assert.ok(candidates("read Read or Die").includes("Read or Die"));
  assert.ok(candidates("watch Watch Dogs").includes("Watch Dogs"));
  assert.ok(hasMediaChoiceTokens("read Solo Leveling"));
  assert.ok(!hasMediaChoiceTokens("Download Watchmen"));
});

test("collision detection requires exact canonical normalized names and respects year", () => {
  const punctuationManga = title("m", "Solo-Leveling", "manga", 2018);
  const collision = findMangaAnimeCollision([punctuationManga, soloAnime]);
  assert.ok(collision);
  assert.equal(collision.key, "sololeveling");
  assert.equal(collision.manga.length, 1);
  assert.equal(collision.anime.length, 1);

  assert.equal(
    findMangaAnimeCollision([
      soloManga,
      title("other-anime", "Solo Leveling Season 2", "anime", 2019),
    ]),
    undefined,
  );
  assert.equal(findMangaAnimeCollision([soloManga]), undefined);
  assert.equal(findMangaAnimeCollision([soloManga, soloAnime], { year: 2019 }), undefined);
  assert.equal(findMangaAnimeCollision([soloManga, soloAnime], { year: 2018 }), undefined);
  const sameYearAnime = { ...soloAnime, year: 2018 };
  assert.equal(findMangaAnimeCollision([soloManga, sameYearAnime], { year: 2018 })?.name, "Solo Leveling");
  assert.equal(findMangaAnimeCollision([soloManga, soloAnime, title("c", "Solo Leveling", "comic")])?.key, "sololeveling");
  // Two distinct colliding titles are not guessed silently.
  assert.equal(
    findMangaAnimeCollision([
      soloManga,
      soloAnime,
      title("f-m", "Frieren", "manga"),
      title("f-a", "Frieren", "anime"),
    ]),
    undefined,
  );
});

test("numbered chapter cues resolve manga while volume qualifiers stay kind-neutral until answered", () => {
  assert.equal(mediaSignals("read Solo Leveling volume 3", [soloManga, soloAnime]).kind, "manga");
  assert.equal(mediaSignals("reading Solo Leveling vol. 3", [soloManga]).kind, "manga");
  assert.equal(mediaSignals("Download Solo Leveling volume 3", [soloManga, soloAnime]).kind, undefined);
  assert.equal(mediaSignals("Solo Leveling volume 3", [soloManga, soloAnime]).kind, undefined);
  assert.equal(mediaSignals("Download Solo Leveling chapter 3", [soloManga, soloAnime]).kind, "manga");
  assert.equal(
    mediaSignals("Download Solo Leveling future chapters only", [soloManga, soloAnime]).kind,
    undefined,
  );
  assert.equal(
    mediaSignals("Download Solo Leveling future chapters only", [soloManga, soloAnime]).readCue,
    false,
  );
  assert.equal(normalizeVolumeUnits("read Solo Leveling volume 3"), "read Solo Leveling chapter 3");
  assert.equal(normalizeVolumeUnits("vol. 3 / Volumes 12"), "chapter 3 / chapter 12");
});

test("collision detection includes shared aliases and fuzzy query resolution", () => {
  const aliasAnime = title("alias-a", "I Alone Level-Up", "anime", 2019, ["Solo Leveling"]);
  const aliasManga = title("alias-m", "Solo Leveling", "manga", 2018);
  const collision = findMangaAnimeCollision([aliasManga, aliasAnime]);
  assert.ok(collision);
  assert.equal(collision.key, "sololeveling");
  assert.equal(collision.name, "Solo Leveling");
  assert.equal(collision.anime[0]?.id, "alias-a");
  // Alias resolution can match the anime through its shared alias.
  const resolved = resolve("Download Solo Leveling", [aliasManga, aliasAnime]);
  assert.deepEqual(
    resolved.map((entry) => entry.kind).sort(),
    ["anime", "manga"],
  );
  // Misspelled explicit query still resolves the intended manga item.
  const fuzzy = resolve("Download Solo Levling manga", [soloManga, soloAnime]);
  assert.deepEqual(
    fuzzy.map((entry) => entry.id),
    ["solo-manga"],
  );
});

test("collision question keeps the matched shared-alias query as its display name", () => {
  const mangaTitle = title("shared-m", "Manga Canon", "manga", 2018, ["Shared Alias"]);
  const animeTitle = title("shared-a", "Anime Canon", "anime", 2019, ["Shared Alias"]);
  const collision = findMangaAnimeCollision([mangaTitle, animeTitle], { query: "Shared Alias" });
  assert.ok(collision);
  assert.equal(collision.key, "sharedalias");
  assert.equal(collision.name, "Shared Alias");
  const resolvedManga = resolve("Download Shared Alias manga", [mangaTitle, animeTitle], {
    kind: "manga",
    query: "Shared Alias",
  });
  assert.deepEqual(
    resolvedManga.map((entry) => entry.id),
    ["shared-m"],
  );
  const resolvedAnime = resolve("Download Shared Alias anime", [mangaTitle, animeTitle], {
    kind: "anime",
    query: "Shared Alias",
  });
  assert.deepEqual(
    resolvedAnime.map((entry) => entry.id),
    ["shared-a"],
  );
});

test("follow-up text preserves qualifiers and translates numbered units", () => {
  assert.equal(
    mediaFollowUpText({ title: "Solo Leveling", kind: "manga", qualifier: "future chapters only" }),
    "download Solo Leveling manga future chapters only",
  );
  assert.equal(mediaFollowUpText({ title: "Solo Leveling", kind: "anime", unit: "episode 5" }), "download Solo Leveling anime episode 5");
  assert.equal(mediaFollowUpText({ title: "Solo Leveling", kind: "manga", unit: "episode 5" }), "download Solo Leveling manga chapter 5");
  assert.equal(mediaFollowUpText({ title: "Solo Leveling", kind: "anime", unit: "volume 3" }), "download Solo Leveling anime episode 3");
  assert.equal(mediaFollowUpText({ title: "Solo Leveling", kind: "manga", unit: "vol. 3" }), "download Solo Leveling manga chapter 3");
  assert.equal(mediaFollowUpText({ title: "Solo Leveling", kind: "manga", unit: "volume 3" }), "download Solo Leveling manga chapter 3");
  assert.equal(mediaFollowUpUnit("chapter 2", "manga"), "chapter 2");
  assert.equal(mediaFollowUpUnit(undefined, "manga"), undefined);
});

test("title media words are only ignored when they belong to matched titles", () => {
  const comicParty = [
    title("cp-m", "Comic Party", "manga", 2018),
    title("cp-a", "Comic Party", "anime", 2019),
  ];
  assert.equal(hasNonAnimeMangaMediaWords("Download Comic Party"), true);
  assert.equal(hasUnaccountedNonAnimeMangaMediaWords("Download Comic Party", comicParty), false);
  assert.equal(hasUnaccountedNonAnimeMangaMediaWords("Download Comic Party comic", comicParty), true);
  assert.equal(hasUnaccountedNonAnimeMangaMediaWords("Download Solo Leveling comic", [soloManga, soloAnime]), true);
  const unfiltered = resolve("Download Comic Party", comicParty, { kind: null, query: "Comic Party" });
  assert.equal(unfiltered.length, 2);
  const forced = resolve("Download Comic Party manga", comicParty, {
    kind: "manga",
    query: "Comic Party",
  });
  assert.deepEqual(
    forced.map((entry) => entry.kind),
    ["manga"],
  );
});

test("actor scope and movie/cue helpers stay narrow", () => {
  assert.equal(isLocalWebActor("local"), true);
  assert.equal(isLocalWebActor("web:owner"), true);
  assert.equal(isLocalWebActor("telegram:42"), false);
  assert.equal(hasLeadingMediaCue("read Solo Leveling"), true);
  assert.equal(hasLeadingMediaCue("I want to watch Solo Leveling"), true);
  assert.equal(hasLeadingMediaCue("Download Watchmen"), false);
  assert.equal(hasLeadingMediaCue("Download Solo Leveling"), false);
  assert.equal(hasExplicitNonAnimeMangaKind("Download Solo Leveling movie"), true);
  assert.equal(hasExplicitNonAnimeMangaKind("Download Solo Leveling comic"), true);
  assert.equal(hasExplicitNonAnimeMangaKind("Download Solo Leveling anime"), false);
  assert.equal(bareYearMovieOnly("Download Berserk 2020", { year: 2020 }), true);
  assert.equal(bareYearMovieOnly("Download Berserk 2020", { year: 2020, director: "X" }), false);
  assert.equal(bareYearMovieOnly("Download Berserk 2020", { year: 2020, subtitleLanguage: "Spanish" }), false);
  assert.equal(bareYearMovieOnly("Download Berserk 2020 movie", { year: 2020 }), false);
});
