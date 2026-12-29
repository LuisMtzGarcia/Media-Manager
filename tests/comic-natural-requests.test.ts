import assert from "node:assert/strict";
import test from "node:test";
import { parse, resolve } from "../packages/core/catalog";
import { analyzeComicRequest, comicSignals, isComicWordToken } from "../packages/core/comic-requests";
import { parseComicRequest } from "../packages/core/comic-intake";

test("all 17 real comic requests are recognised with typed titles and creator hints", () => {
  const cases: Array<{
    text: string;
    mode: "start" | "ask" | "manga";
    title: string;
    creator?: string;
  }> = [
    {
      text: "Add Ultimate fantastic four to the download queue, the old one",
      mode: "start",
      title: "Ultimate fantastic four",
    },
    { text: "add marvel zombies to the queue", mode: "start", title: "marvel zombies" },
    {
      text: "download 30 days of night the comicobok",
      mode: "start",
      title: "30 days of night",
    },
    {
      text: "darth vader comic book i think its from charles soule, the best regarding one",
      mode: "start",
      title: "darth vader",
      creator: "Charles Soule",
    },
    { text: "the boys comicbook", mode: "start", title: "the boys" },
    { text: "y the last man comicbook", mode: "start", title: "y the last man" },
    { text: "marvel civil war", mode: "ask", title: "marvel civil war" },
    { text: "marvel young avengers the original one", mode: "ask", title: "marvel young avengers" },
    { text: "hawkeve by matt fraciton", mode: "ask", title: "hawkeve", creator: "Matt Fraciton" },
    { text: "wolverine the origin", mode: "ask", title: "wolverine the origin" },
    { text: "wolverine snikt the japanese manga", mode: "manga", title: "wolverine snikt" },
    { text: "blame! manga", mode: "manga", title: "blame!" },
    {
      text: "wolverine by barry windsor smith",
      mode: "ask",
      title: "wolverine",
      creator: "Barry Windsor Smith",
    },
    {
      text: "monster by barry windsor smith",
      mode: "ask",
      title: "monster",
      creator: "Barry Windsor Smith",
    },
    { text: "marvel nyx the first appearance of x23", mode: "ask", title: "marvel nyx" },
    { text: "omega men dc comics", mode: "start", title: "omega men" },
    { text: "mister miracle tom king", mode: "ask", title: "mister miracle", creator: "Tom King" },
  ];
  for (const entry of cases) {
    const analysis = analyzeComicRequest(entry.text);
    assert.equal(analysis.candidate, true, entry.text);
    assert.equal(analysis.title, entry.title, entry.text);
    assert.equal(analysis.creator, entry.creator, entry.text);
    if (entry.mode === "start") {
      assert.equal(analysis.clear, true, entry.text);
      assert.equal(analysis.ambiguous, false, entry.text);
      assert.notEqual(analysis.kind, "manga", entry.text);
    } else if (entry.mode === "ask") {
      assert.equal(analysis.ambiguous, true, entry.text);
      assert.equal(analysis.clear, false, entry.text);
    } else {
      assert.equal(analysis.kind, "manga", entry.text);
      assert.equal(analysis.clear, false, entry.text);
      assert.equal(analysis.ambiguous, false, entry.text);
    }
    const parsed = parseComicRequest(entry.text);
    assert.equal(parsed.title, entry.title, entry.text);
    if (entry.creator) assert.equal(parsed.scope.creator, entry.creator, entry.text);
  }
});

test("titles keep leading The, punctuation, case and short titles as typed", () => {
  assert.equal(parse("Download The Boys comicbook").query, "The Boys");
  assert.equal(parse("the boys comicbook").query, "the boys");
  assert.equal(parse("Download Y: The Last Man comicbook").query, "Y: The Last Man");
  assert.equal(parse("y the last man comicbook").query, "y the last man");
  assert.equal(parse("Download BLAME! manga").query, "BLAME!");
  assert.equal(parse("blame! manga").query, "blame!");
  assert.equal(parseComicRequest("the boys comicbook").title, "the boys");
  assert.equal(parseComicRequest("Y: The Last Man comicbook #1-60").title, "Y: The Last Man");
  assert.equal(parseComicRequest("BLAME! manga").title, "BLAME!");
  assert.equal(parseComicRequest("The Best of Both Worlds comic").title, "The Best of Both Worlds");
  assert.equal(parseComicRequest("Y comic").title, "Y");
  assert.equal(parseComicRequest("Download Cosmic Ghost Rider comic").title, "Cosmic Ghost Rider");
  assert.equal(parseComicRequest("Cosmic Ghost Rider comic").title, "Cosmic Ghost Rider");
  const boys = { id: "boys", name: "The Boys", year: 2006, kind: "comic" as const, aliases: [] };
  assert.equal(resolve("Download The Boys comicbook", [boys])[0]?.id, "boys");
  assert.equal(resolve("Download Boys comicbook", [boys])[0]?.id, "boys");
});

test("comic word detection rejects real title words and only accepts misspellings in safe positions", () => {
  for (const word of ["cosmic", "conic", "tonic", "comet", "comic's", "comics'"])
    assert.equal(isComicWordToken(word, { last: true, afterThe: true }), false, word);
  assert.equal(isComicWordToken("comicobok", { last: true }), true);
  assert.equal(isComicWordToken("comicobok", { last: false, afterThe: true }), true);
  assert.equal(isComicWordToken("comicobok", { last: false, afterThe: false }), false);
  assert.equal(comicSignals("Cosmic Ghost Rider").comicWord, false);
  assert.equal(comicSignals("Conic").comicWord, false);
  assert.equal(comicSignals("Tonic").comicWord, false);
  assert.equal(comicSignals("Comet").comicWord, false);
  assert.equal(comicSignals("comics'").comicWord, false);
  assert.equal(comicSignals("Saga the comicobok").comicWord, true);
  assert.equal(parse("Download Cosmic Ghost Rider comic").query, "Cosmic Ghost Rider");
  assert.equal(parse("Download Comic").query, "Comic");
  assert.equal(parse("Download conic comic").query, "conic");
  assert.equal(parse("Download tonic comic").query, "tonic");
  assert.equal(parse("Download comet comic").query, "comet");
});

test("publisher words do not filter catalog meaning and title-like publishers survive", () => {
  assert.equal(parse("Star Wars Rebellion").kind, undefined);
  assert.equal(parse("Star Wars Rebellion").query, "Star Wars Rebellion");
  assert.equal(parse("Napoleon Dynamite").kind, undefined);
  assert.equal(parse("Napoleon Dynamite").query, "Napoleon Dynamite");
  assert.equal(parse("Napoleon Dynamite movie").kind, "movie");
  assert.equal(parse("Napoleon Dynamite movie").query, "Napoleon Dynamite");
  assert.equal(parse("Vertigo").kind, undefined);
  assert.equal(parse("Vertigo").query, "Vertigo");
  assert.equal(parse("Attack on Titan").kind, undefined);
  assert.equal(parse("Attack on Titan").query, "Attack on Titan");
  assert.equal(parse("Attack on Titan anime").kind, "anime");
  assert.equal(parse("Attack on Titan anime").query, "Attack on Titan");
  assert.equal(parse("Marvel 1602 comic").query, "Marvel 1602");
  assert.equal(parse("DC: The New Frontier comic").query, "DC: The New Frontier");
  assert.equal(parse("Image Comics").query, "Image Comics");
  assert.equal(parse("Saga image comics").query, "Saga");
  assert.equal(parse("omega men dc comics").query, "omega men");
});

test("ordinary chat and film/TV/anime/manga requests keep their meaning", () => {
  const cases: Array<{
    text: string;
    candidate: boolean;
    clear?: boolean;
    kind?: string;
  }> = [
    { text: "what is new?", candidate: false },
    { text: "what's new", candidate: false },
    { text: "status", candidate: false },
    { text: "what's downloading?", candidate: false },
    { text: "thanks", candidate: false },
    { text: "thank you", candidate: false },
    { text: "yes", candidate: false },
    { text: "2", candidate: false },
    { text: "cancel", candidate: false },
    { text: "never mind", candidate: false },
    { text: "hi", candidate: false },
    { text: "hello", candidate: false },
    { text: "how are you?", candidate: false },
    { text: "good morning", candidate: false },
    { text: "I like turtles", candidate: false },
    { text: "show my requests", candidate: false },
    { text: "maybe", candidate: false },
    { text: "ok", candidate: false },
    { text: "sure", candidate: false },
    { text: "help", candidate: false },
    { text: "hola", candidate: false },
    { text: "gracias", candidate: false },
    { text: "estado", candidate: false },
    { text: "buenos días", candidate: false },
    { text: "mis descargas", candidate: false },
    { text: "Download Storage Wars", candidate: false },
    { text: "Download Transformers 2007 movie", candidate: false },
    { text: "download the Dune movie", candidate: false },
    { text: "Civil War movie", candidate: false },
    { text: "download Civil War movie", candidate: false },
    { text: "The Boys TV show", candidate: false },
    { text: "download The Boys TV show", candidate: false },
    { text: "Monster anime", candidate: false },
    { text: "download Monster anime", candidate: false },
    { text: "Download Paper Comet chapter 1", candidate: false },
    { text: "Download Paper Comet episode 1", candidate: false },
    { text: "Download Harbor Lights", candidate: false },
    { text: "download zorblax movie", candidate: false },
    { text: "download zorblax tv show", candidate: false },
    { text: "descarga la película Dune del 2021 con subtítulos en español", candidate: false },
    { text: "Download the Good Luck Dont Cry movie", candidate: false },
    { text: "Download Fast and Furious 1", candidate: false },
    { text: "Download Superior Spidermna", candidate: false },
    { text: "Download Paper Comet manga", candidate: true, clear: false, kind: "manga" },
    { text: "Download Paper Comet chapter 1 manga", candidate: true, clear: false, kind: "manga" },
  ];
  for (const entry of cases) {
    const analysis = analyzeComicRequest(entry.text);
    assert.equal(analysis.candidate, entry.candidate, entry.text);
    if (entry.candidate) {
      assert.equal(analysis.ambiguous, false, entry.text);
      assert.equal(analysis.clear, entry.clear, entry.text);
      if (entry.kind) assert.equal(analysis.kind, entry.kind, entry.text);
    }
  }
});

test("second table of 49 requests generalises beyond the original examples", () => {
  const cases: Array<{
    text: string;
    title: string;
    mode: "start" | "ask" | "manga" | "other";
    creator?: string;
  }> = [
    { text: "Saga comic", title: "Saga", mode: "start" },
    { text: "Invincible comicbook", title: "Invincible", mode: "start" },
    { text: "Cosmic Ghost Rider comic", title: "Cosmic Ghost Rider", mode: "start" },
    { text: "Cosmic Ghost Rider", title: "Cosmic Ghost Rider", mode: "ask" },
    { text: "Marvel 1602 comic", title: "Marvel 1602", mode: "start" },
    { text: "DC: The New Frontier comic", title: "DC: The New Frontier", mode: "start" },
    { text: "The Walking Dead comic", title: "The Walking Dead", mode: "start" },
    { text: "V for Vendetta comic", title: "V for Vendetta", mode: "start" },
    { text: "House of X comic", title: "House of X", mode: "start" },
    { text: "Vinland Saga manga", title: "Vinland Saga", mode: "manga" },
    { text: "Chainsaw Man manga", title: "Chainsaw Man", mode: "manga" },
    { text: "Berserk manga", title: "Berserk", mode: "manga" },
    { text: "Fullmetal Alchemist manga", title: "Fullmetal Alchemist", mode: "manga" },
    { text: "One Punch Man manga", title: "One Punch Man", mode: "manga" },
    {
      text: "Saga by Brian K Vaughan comic",
      title: "Saga",
      mode: "start",
      creator: "Brian K Vaughan",
    },
    {
      text: "House of X by Jonathan Hickman comic",
      title: "House of X",
      mode: "start",
      creator: "Jonathan Hickman",
    },
    {
      text: "V for Vendetta by Alan Moore comic",
      title: "V for Vendetta",
      mode: "start",
      creator: "Alan Moore",
    },
    {
      text: "Mister Miracle John Doe comic",
      title: "Mister Miracle",
      mode: "ask",
      creator: "John Doe",
    },
    {
      text: "mister miracle john doe",
      title: "mister miracle",
      mode: "ask",
      creator: "John Doe",
    },
    {
      text: "Hawkeye by Matt Fraction comic",
      title: "Hawkeye",
      mode: "start",
      creator: "Matt Fraction",
    },
    {
      text: "Batman by Scott Snyder comic",
      title: "Batman",
      mode: "start",
      creator: "Scott Snyder",
    },
    {
      text: "Daredevil by Chip Zdarsky comic",
      title: "Daredevil",
      mode: "start",
      creator: "Chip Zdarsky",
    },
    { text: "Spawn comicbook", title: "Spawn", mode: "start" },
    { text: "Hellboy comic", title: "Hellboy", mode: "start" },
    { text: "The Sandman comic", title: "The Sandman", mode: "start" },
    { text: "Saga image comics", title: "Saga", mode: "start" },
    { text: "Omega Men dc comics", title: "Omega Men", mode: "start" },
    { text: "Image Comics", title: "Image Comics", mode: "ask" },
    { text: "Marvel Comics", title: "Marvel Comics", mode: "ask" },
    { text: "Saga comic issues 1 to 6", title: "Saga", mode: "start" },
    { text: "Invincible #1-12", title: "Invincible", mode: "start" },
    { text: "The Walking Dead #193", title: "The Walking Dead", mode: "start" },
    { text: "Cosmic Ghost Rider #1", title: "Cosmic Ghost Rider", mode: "start" },
    { text: "Conic comic", title: "Conic", mode: "start" },
    { text: "Tonic comic", title: "Tonic", mode: "start" },
    { text: "Comet comic", title: "Comet", mode: "start" },
    { text: "Saga the comicobok", title: "Saga", mode: "start" },
    { text: "The Best of Both Worlds comic", title: "The Best of Both Worlds", mode: "start" },
    { text: "Y comic", title: "Y", mode: "start" },
    { text: "the film Vertigo", title: "the Vertigo", mode: "other" },
    { text: "Vertigo movie", title: "Vertigo", mode: "other" },
    { text: "Napoleon Dynamite movie", title: "Napoleon Dynamite", mode: "other" },
    { text: "Napoleon Dynamite", title: "Napoleon Dynamite", mode: "ask" },
    { text: "Attack on Titan anime", title: "Attack on Titan", mode: "other" },
    { text: "Attack on Titan", title: "Attack on Titan", mode: "ask" },
    { text: "Star Wars Rebellion", title: "Star Wars Rebellion", mode: "ask" },
    { text: "Star Wars Rebellion movie", title: "Star Wars Rebellion", mode: "other" },
    { text: "Severance TV show", title: "Severance", mode: "other" },
    { text: "The Last of Us TV show", title: "The Last of Us", mode: "other" },
  ];
  for (const entry of cases) {
    const analysis = analyzeComicRequest(entry.text);
    assert.equal(analysis.title, entry.title, entry.text);
    assert.equal(analysis.creator, entry.creator, entry.text);
    if (entry.mode === "other") {
      assert.equal(analysis.candidate, false, entry.text);
    } else if (entry.mode === "start") {
      assert.equal(analysis.clear, true, entry.text);
      assert.equal(analysis.ambiguous, false, entry.text);
    } else if (entry.mode === "ask") {
      assert.equal(analysis.ambiguous, true, entry.text);
      assert.equal(analysis.clear, false, entry.text);
    } else {
      assert.equal(analysis.kind, "manga", entry.text);
      assert.equal(analysis.clear, false, entry.text);
    }
    if (entry.mode !== "other" && entry.mode !== "manga") {
      const parsed = parseComicRequest(entry.text);
      assert.equal(parsed.title, entry.title, entry.text);
      if (entry.creator) assert.equal(parsed.scope.creator, entry.creator, entry.text);
    }
  }
});

test("very long input is parsed in bounded time", () => {
  const text = "comic ".repeat(5000) + " a".repeat(10000);
  const start = Date.now();
  analyzeComicRequest(text);
  parseComicRequest(text);
  assert.ok(Date.now() - start < 1000, "long input must not cause slow regular expressions");
});

test("eight additional loosely written requests for other comics, films and manga keep their meaning", () => {
  const cases: Array<{
    text: string;
    candidate: boolean;
    clear?: boolean;
    kind?: string;
    title?: string;
    creator?: string;
  }> = [
    { text: "invincible comicbook", candidate: true, clear: true, kind: "comic", title: "invincible" },
    { text: "the walking dead comicbook", candidate: true, clear: true, kind: "comic", title: "the walking dead" },
    {
      text: "saga by brian k vaughan comic",
      candidate: true,
      clear: true,
      kind: "comic",
      title: "saga",
      creator: "Brian K Vaughan",
    },
    { text: "sandman comic", candidate: true, clear: true, kind: "comic", title: "sandman" },
    { text: "hellboy comicbook", candidate: true, clear: true, kind: "comic", title: "hellboy" },
    { text: "download dune movie", candidate: false },
    { text: "the matrix film", candidate: false },
    { text: "chainsaw man manga", candidate: true, kind: "manga", title: "chainsaw man" },
  ];
  for (const entry of cases) {
    const analysis = analyzeComicRequest(entry.text);
    assert.equal(analysis.candidate, entry.candidate, entry.text);
    if (entry.candidate) {
      assert.equal(analysis.title, entry.title, entry.text);
      assert.equal(analysis.creator, entry.creator, entry.text);
      if (entry.kind === "comic") {
        assert.equal(analysis.kind, "comic", entry.text);
        assert.equal(analysis.clear, true, entry.text);
        assert.equal(analysis.ambiguous, false, entry.text);
        const parsed = parseComicRequest(entry.text);
        assert.equal(parsed.title, entry.title, entry.text);
      } else {
        assert.equal(analysis.kind, "manga", entry.text);
        assert.equal(analysis.ambiguous, false, entry.text);
      }
    }
  }
});
