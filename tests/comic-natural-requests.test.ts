import assert from "node:assert/strict";
import test from "node:test";
import { parse, resolve } from "../packages/core/catalog";
import { analyzeComicRequest } from "../packages/core/comic-requests";
import { parseComicRequest } from "../packages/core/comic-intake";

test("all 17 real comic requests are recognised with clean titles and creator hints", () => {
  const cases: Array<{
    text: string;
    mode: "start" | "ask";
    title: string;
    creator?: string;
  }> = [
    {
      text: "Add Ultimate fantastic four to the download queue, the old one",
      mode: "start",
      title: "Ultimate Fantastic Four",
    },
    { text: "add marvel zombies to the queue", mode: "start", title: "Marvel Zombies" },
    {
      text: "download 30 days of night the comicobok",
      mode: "start",
      title: "30 Days of Night",
    },
    {
      text: "darth vader comic book i think its from charles soule, the best regarding one",
      mode: "start",
      title: "Darth Vader",
      creator: "Charles Soule",
    },
    { text: "the boys comicbook", mode: "start", title: "The Boys" },
    { text: "y the last man comicbook", mode: "start", title: "Y: The Last Man" },
    { text: "marvel civil war", mode: "ask", title: "Civil War" },
    { text: "marvel young avengers the original one", mode: "ask", title: "Young Avengers" },
    { text: "hawkeve by matt fraciton", mode: "ask", title: "hawkeve", creator: "Matt Fraciton" },
    { text: "wolverine the origin", mode: "ask", title: "Wolverine: Origin" },
    { text: "wolverine snikt the japanese manga", mode: "start", title: "Wolverine: Snikt!" },
    { text: "blame! manga", mode: "start", title: "BLAME!" },
    {
      text: "wolverine by barry windsor smith",
      mode: "ask",
      title: "Wolverine",
      creator: "Barry Windsor Smith",
    },
    {
      text: "monster by barry windsor smith",
      mode: "ask",
      title: "Monster",
      creator: "Barry Windsor Smith",
    },
    { text: "marvel nyx the first appearance of x23", mode: "ask", title: "NYX" },
    { text: "omega men dc comics", mode: "start", title: "Omega Men" },
    { text: "mister miracle tom king", mode: "ask", title: "Mister Miracle", creator: "Tom King" },
  ];
  for (const entry of cases) {
    const analysis = analyzeComicRequest(entry.text);
    assert.equal(analysis.candidate, true, entry.text);
    assert.equal(analysis.title, entry.title, entry.text);
    assert.equal(analysis.creator, entry.creator, entry.text);
    if (entry.mode === "start") {
      assert.equal(analysis.clear, true, entry.text);
      assert.equal(analysis.ambiguous, false, entry.text);
    } else {
      assert.equal(analysis.ambiguous, true, entry.text);
      assert.equal(analysis.clear, false, entry.text);
    }
    const parsed = parseComicRequest(entry.text);
    assert.equal(parsed.title, entry.title, entry.text);
    if (entry.creator) assert.equal(parsed.scope.creator, entry.creator, entry.text);
  }
});

test("titles keep a leading The, punctuation and short titles through parsing and matching", () => {
  assert.equal(parse("Download The Boys comicbook").query, "The Boys");
  assert.equal(parse("the boys comicbook").query, "The Boys");
  assert.equal(parse("Download Y: The Last Man comicbook").query, "Y: The Last Man");
  assert.equal(parse("y the last man comicbook").query, "Y: The Last Man");
  assert.equal(parse("Download BLAME! manga").query, "BLAME!");
  assert.equal(parse("blame! manga").query, "BLAME!");
  assert.equal(parseComicRequest("the boys comicbook").title, "The Boys");
  assert.equal(parseComicRequest("Y: The Last Man comicbook #1-60").title, "Y: The Last Man");
  assert.equal(parseComicRequest("BLAME! manga").title, "BLAME!");
  assert.equal(parseComicRequest("The Best of Both Worlds comic").title, "The Best of Both Worlds");
  assert.equal(parseComicRequest("Y comic").title, "Y");
  const boys = { id: "boys", name: "The Boys", year: 2006, kind: "comic" as const, aliases: [] };
  assert.equal(resolve("Download The Boys comicbook", [boys])[0]?.id, "boys");
  assert.equal(resolve("Download Boys comicbook", [boys])[0]?.id, "boys");
});

test("ordinary chat and film/TV/anime/manga requests keep their meaning", () => {
  const cases: Array<{ text: string; candidate: boolean; clear?: boolean }> = [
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
    { text: "Download Paper Comet manga", candidate: true, clear: true },
    { text: "Download Paper Comet chapter 1 manga", candidate: true, clear: true },
  ];
  for (const entry of cases) {
    const analysis = analyzeComicRequest(entry.text);
    assert.equal(analysis.candidate, entry.candidate, entry.text);
    if (entry.candidate) {
      assert.equal(analysis.ambiguous, false, entry.text);
      assert.equal(analysis.clear, entry.clear, entry.text);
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
