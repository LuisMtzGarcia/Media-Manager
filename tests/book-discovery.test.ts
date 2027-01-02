import assert from "node:assert/strict";
import test from "node:test";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import { wrongLanguage } from "../packages/core/book-feed-match";
import { curatedComicTitles } from "../packages/core/book-catalog";
import { catalog, type Title } from "../packages/core/catalog";
import { Discovery } from "../packages/core/discovery";
import { details, rss } from "../packages/core/listings";
import {
  COMIC_UNIT_QUERY_LIMIT,
  comicUnitQueries,
  decide,
  mangaUnitQueries,
  queries,
  type Hit,
} from "../packages/core/selection";
import { digest } from "../packages/core/state";
import { loadVerifiedEditionCatalogSync } from "../packages/core/verified-editions";

const comic = (name: string, ref = "/comics/" + name): Hit => ({
  provider: "getcomics",
  ref,
  name,
});
const manga = (name: string, files?: string[]): Hit => ({
  provider: "nyaa",
  ref: "/view/123",
  name,
  infoHash: "a".repeat(40),
  seeds: 4,
  language: "en",
  ...(files ? { files } : {}),
});
const series = (name: string, year: number, kind: Title["kind"] = "comic"): Title => ({
  id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  name,
  year,
  kind,
  aliases: [],
});

test("comic year filtering accepts ongoing issues while keeping runs strict", () => {
  const absolute = catalog.find((t) => t.id === "absolute");
  assert.ok(absolute);
  const target = { data: absolute, season: 1, units: [1, 25] };
  const [ongoing] = decide(target, [comic("Absolute Batman #25 (2026)")]);
  assert.equal(ongoing.outcome, "review");
  assert.deepEqual(ongoing.units, [25]);
  assert.ok(!ongoing.reasons.includes("wrong year or run"));
  const [older] = decide(target, [comic("Absolute Batman #1 (2023)")]);
  assert.equal(older.outcome, "reject");
  assert.ok(older.reasons.includes("wrong year or run"));
  const explicitFinished = {
    ...absolute,
    finished: true,
    ongoing: true,
    status: "ongoing",
  } as Title;
  const [finishedAbsolute] = decide(
    { data: explicitFinished, season: 1, units: [25] },
    [comic("Absolute Batman #25 (2026)")],
  );
  assert.equal(finishedAbsolute.outcome, "reject");
  assert.ok(finishedAbsolute.reasons.includes("wrong year or run"));

  const amazing = catalog.find((t) => t.id === "amazing");
  assert.ok(amazing);
  const explicitOngoingRun = {
    ...amazing,
    finished: false,
    ongoing: false,
    status: "ended",
  } as Title;
  const [olderOngoing] = decide(
    { data: explicitOngoingRun, season: 1, units: [1] },
    [comic("The Amazing Spider-Man #1 (2026)")],
  );
  assert.equal(olderOngoing.outcome, "review");
  assert.deepEqual(olderOngoing.units, [1]);
  assert.ok(!olderOngoing.reasons.includes("wrong year or run"));

  const superior = catalog.find((t) => t.id === "superior-2013");
  assert.ok(superior);
  const [otherRun] = decide(
    { data: superior, season: 1, units: [1] },
    [comic("Superior Spider-Man #1 (2023)")],
  );
  assert.equal(otherRun.outcome, "reject");
  assert.ok(otherRun.reasons.includes("wrong year or run"));
  const [sameRun] = decide(
    { data: superior, season: 1, units: [1] },
    [comic("Superior Spider-Man #1 (2013)")],
  );
  assert.equal(sameRun.outcome, "review");
  assert.deepEqual(sameRun.units, [1]);

  const darkKnight = series("Batman: The Dark Knight Returns", 1986);
  const [finished] = decide(
    { data: darkKnight, season: 1, units: [1, 2, 3, 4] },
    [comic("Batman - The Dark Knight Returns #1 - 4 (2026)")],
  );
  assert.equal(finished.outcome, "reject");
  assert.ok(finished.reasons.includes("wrong year or run"));
  const [unknownSameTitle] = decide(
    { data: series("Nightwing", 2024), season: 1, units: [1] },
    [comic("Nightwing #1 (2026)")],
  );
  assert.equal(unknownSameTitle.outcome, "reject");
  assert.ok(unknownSameTitle.reasons.includes("wrong year or run"));
  const [catalogCopy] = decide(
    { data: series("Absolute Batman", 2024), season: 1, units: [25] },
    [comic("Absolute Batman #25 (2026)")],
  );
  assert.equal(catalogCopy.outcome, "reject");
  assert.ok(catalogCopy.reasons.includes("wrong year or run"));
  const explicit = { ...series("Nightwing", 2024), ongoing: true } as Title;
  const [explicitOngoing] = decide(
    { data: explicit, season: 1, units: [1] },
    [comic("Nightwing #1 (2026)")],
  );
  assert.equal(explicitOngoing.outcome, "review");
  assert.deepEqual(explicitOngoing.units, [1]);
});

test("ongoing comic issue years after series start are accepted only for the right series", () => {
  const curated = curatedComicTitles();
  const find = (id: string) => {
    const title = curated.find((entry) => entry.id === id);
    assert.ok(title, id);
    return title;
  };
  const cases: [string, string, number][] = [
    ["comic:transformers-2023", "Transformers #6 (2024)", 6],
    ["comic:saga-2012", "Saga #57 (2022)", 57],
    ["comic:radiant-black-2021", "Radiant Black #12 (2022)", 12],
  ];
  for (const [id, name, unit] of cases) {
    const target = { data: find(id), season: 1, units: [unit] };
    const hit: Hit = {
      provider: "getcomics",
      ref: "/comics/series-issue/",
      name,
      issuer: "getcomics-uploader",
      mirrors: ["pixeldrain:Abcd1234"],
    };
    const [verdict] = decide(target, [hit]);
    assert.equal(verdict.outcome, "review", name);
    assert.deepEqual(verdict.units, [unit], name);
    assert.ok(!verdict.reasons.includes("wrong year or run"), name);
    const offer = bookOffer(target, hit, verdict);
    assert.ok(offer, name);
    assert.equal(offer.unit, unit, name);
    const decision = bookDecision(target, verdict);
    assert.equal(decision.outcome, "review", name);
    assert.deepEqual(decision.units, [unit], name);
  }
  const older: [string, string, number][] = [
    ["comic:transformers-2023", "Transformers #6 (2022)", 6],
    ["comic:saga-2012", "Saga #57 (2011)", 57],
    ["comic:radiant-black-2021", "Radiant Black #12 (2020)", 12],
  ];
  for (const [id, name, unit] of older) {
    const target = { data: find(id), season: 1, units: [unit] };
    const hit: Hit = {
      provider: "getcomics",
      ref: "/comics/series-issue/",
      name,
      issuer: "getcomics-uploader",
      mirrors: ["pixeldrain:Abcd1234"],
    };
    const [verdict] = decide(target, [hit]);
    assert.equal(verdict.outcome, "reject", name);
    assert.ok(verdict.reasons.includes("wrong year or run"), name);
    assert.equal(bookOffer(target, hit, verdict), undefined, name);
  }
  // A same-name relaunch in the catalog and a spin-off stay rejected.
  const superior = catalog.find((entry) => entry.id === "superior-2013");
  assert.ok(superior);
  const relaunch: Hit = {
    provider: "getcomics",
    ref: "/comics/superior-spider-man/",
    name: "Superior Spider-Man #1 (2023)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
  };
  const [relaunchVerdict] = decide({ data: superior, season: 1, units: [1] }, [relaunch]);
  assert.equal(relaunchVerdict.outcome, "reject");
  assert.ok(relaunchVerdict.reasons.includes("wrong year or run"));
  assert.equal(bookOffer({ data: superior, season: 1, units: [1] }, relaunch, relaunchVerdict), undefined);
  const spinOff: Hit = {
    provider: "getcomics",
    ref: "/comics/saga-deluxe/",
    name: "Saga Deluxe #57 (2022)",
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
  };
  const [spinOffVerdict] = decide({ data: find("comic:saga-2012"), season: 1, units: [57] }, [spinOff]);
  assert.equal(spinOffVerdict.outcome, "reject");
  assert.ok(spinOffVerdict.reasons.includes("spin-off or different title"));
  assert.equal(bookOffer({ data: find("comic:saga-2012"), season: 1, units: [57] }, spinOff, spinOffVerdict), undefined);
});

test("comic matching separates spin-offs, collections, variants and wrong series", () => {
  const absolute = catalog.find((t) => t.id === "absolute");
  assert.ok(absolute);
  const rows = decide({ data: absolute, season: 1, units: [1, 25] }, [
    comic("Absolute Batman: Beyond Ark-M #1 (2025)"),
    comic("Absolute Batman Beyond Ark-M (2025)"),
    comic("Absolute Batman Beyond Ark-M #1 (2025)"),
    comic("Absolute Batman Vol. 1 #1-6 (2025)"),
    comic("Absolute Batman, Vol. One (2025)"),
    comic("Absolute Batman Vol. 1 TPB (2024)"),
    comic("Absolute Batman TPB (2024)"),
    comic("Absolute Batman #25 (2026) Variant Cover"),
    comic("Absolute Superman #1 (2025)"),
  ]);
  assert.ok(rows.every((row) => row.outcome === "reject"), JSON.stringify(rows, null, 2));
  for (const row of rows.filter((row) => row.hit.name.includes("Beyond Ark-M")))
    assert.ok(row.reasons.includes("spin-off or different title"), row.hit.name);
  const wrong = rows.find((row) => row.hit.name.includes("Superman"));
  assert.ok(wrong?.reasons.includes("different title"));
});

test("bare comic issue headings require exact title or alias and one positive issue token", () => {
  const absolute = catalog.find((t) => t.id === "absolute");
  assert.ok(absolute);
  const target = { data: absolute, season: 1, units: [25] };
  for (const name of [
    "Absolute Batman #25 (2026)",
    "Absolute Batman 025 (2026) (Digital) (Shan-Empire).cbz",
  ]) {
    const [row] = decide(target, [comic(name)]);
    assert.equal(row.outcome, "review", name);
    assert.ok(!row.reasons.includes("spin-off or different title"), name);
    assert.ok(!row.reasons.includes("wrong year or run"), name);
  }
  const [hashIssue] = decide(target, [comic("Absolute Batman #25 (2026)")]);
  assert.deepEqual(hashIssue.units, [25]);
  const [alias] = decide(
    { data: series("Signal Harbour", 2026), season: 1, units: [1] },
    [comic("Signal Harbour 1 (2026)")],
  );
  assert.equal(alias.outcome, "review");
  assert.ok(!alias.reasons.includes("spin-off or different title"));
  const [older] = decide(target, [comic("Absolute Batman 025 (2023) (Digital).cbz")]);
  assert.equal(older.outcome, "reject");
  assert.ok(older.reasons.includes("wrong year or run"));
  const [finishedBare] = decide(
    {
      data: { ...absolute, finished: true, ongoing: true, status: "ongoing" } as Title,
      season: 1,
      units: [25],
    },
    [comic("Absolute Batman 025 (2026) (Digital).cbz")],
  );
  assert.equal(finishedBare.outcome, "reject");
  assert.ok(finishedBare.reasons.includes("wrong year or run"));
  for (const name of [
    "Absolute Batman Beyond Ark-M 1 (2025)",
    "Absolute Batman Annual 1 (2025)",
    "Absolute Batman 2025 (2025)",
    "Absolute Batman 025-026 (2026)",
    "Absolute Batman 025 - 026 (2026)",
    "Absolute Batman Vol. 1 025 (2026)",
    "Absolute Batman 025 (2026) Cover B",
    "Absolute Batman 025 (2026) Variant Cover",
    "Absolute Batman TPB 025 (2026)",
    "Absolute Batman Omnibus 1 (2026)",
    "Absolute Superman 1 (2026)",
  ]) {
    const [row] = decide({ data: absolute, season: 1, units: [1, 25] }, [comic(name)]);
    assert.equal(row.outcome, "reject", name);
  }
  const [spinOff] = decide(
    { data: absolute, season: 1, units: [1, 25] },
    [comic("Absolute Batman Beyond Ark-M 1 (2025)")],
  );
  assert.ok(spinOff.reasons.includes("spin-off or different title"));
});

test("comic Comics heading requires exact title, covering range and matching year", () => {
  const walkingDead: Title = {
    id: "comic:walking-dead-2003",
    name: "The Walking Dead",
    year: 2003,
    kind: "comic",
    aliases: ["Walking Dead", "The Walking Dead 2003"],
    finished: true,
  };
  const target = { data: walkingDead, season: 1, units: [1, 2, 3] };
  const [allowed] = decide(target, [
    comic("The Walking Dead Comics #1 \u2013 193 (2003-2019)"),
  ]);
  assert.equal(allowed.outcome, "review");
  assert.deepEqual(allowed.units, [1, 2, 3]);
  assert.ok(!allowed.reasons.includes("spin-off or different title"));
  const [alias] = decide(target, [comic("Walking Dead Comics #1 - 193 (2003-2019)")]);
  assert.equal(alias.outcome, "review");
  for (const name of [
    "The Walking Dead Deluxe #1 - 193 (2003-2019)",
    "The Walking Dead Comics: Survivors #1 - 193 (2003-2019)",
    "The Walking Dead Comics Comics #1 - 193 (2003-2019)",
    "The Walking Dead Comics #1 - 193 (2004-2019)",
    "The Walking Dead Comics #1 - 193 (2019)",
    "The Walking Dead Comics #1 (2003)",
    "The Walking Dead Comics #1 - 193",
    "The Walking Dead #1 (2019)",
  ]) {
    const [row] = decide(target, [comic(name)]);
    assert.equal(row.outcome, "reject", name);
  }
  const [wrongYear] = decide(target, [comic("The Walking Dead Comics #1 - 193 (2004-2019)")]);
  assert.ok(wrongYear.reasons.includes("wrong year or run"));
  const [otherRun] = decide(target, [comic("The Walking Dead Comics #1 - 193 (2019)")]);
  assert.ok(otherRun.reasons.includes("wrong year or run"));
  const [partial] = decide(
    { data: walkingDead, season: 1, units: [1, 194] },
    [comic("The Walking Dead Comics #1 - 193 (2003-2019)")],
  );
  assert.equal(partial.outcome, "reject");
  assert.ok(partial.reasons.includes("spin-off or different title"));
});

test("Nyaa RSS sets English language only from validated categoryId 3_1", () => {
  const hash = "b".repeat(40);
  const feed = (categoryId?: string) =>
    "<rss><channel><title>Nyaa</title><item><title>Paper Comet v01 (Digital) English</title>" +
    "<guid>https://nyaa.si/view/123</guid><nyaa:infoHash>" +
    hash +
    "</nyaa:infoHash>" +
    (categoryId === undefined ? "" : "<nyaa:categoryId>" + categoryId + "</nyaa:categoryId>") +
    "<nyaa:seeders>5</nyaa:seeders><nyaa:size>1 GiB</nyaa:size></item></channel></rss>";
  const [english] = rss("nyaa", feed("3_1"), "3_1");
  assert.equal(english.language, "en");
  const enriched = details(
    english,
    '<div class="torrent-file-list"><ul><li>Paper Comet v01.cbz</li></ul></div>',
  );
  assert.equal(enriched.language, "en");
  assert.deepEqual(enriched.files, ["Paper Comet v01.cbz"]);
  for (const categoryId of [undefined, "unknown", "3_2"]) {
    const [row] = rss("nyaa", feed(categoryId));
    assert.equal(row.language, undefined);
    assert.ok(!("language" in row));
  }
  assert.throws(() => rss("nyaa", feed("3_2"), "3_1"), /LAYOUT_CHANGED/);
  const [nonEnglishFiltered] = rss("nyaa", feed("3_2"), "3_2");
  assert.equal(nonEnglishFiltered.language, undefined);
  const nonEnglishDetail = details(
    nonEnglishFiltered,
    '<div class="torrent-file-list"><ul><li>Paper Comet v01.cbz</li></ul></div>',
  );
  assert.equal(nonEnglishDetail.language, undefined);
  assert.ok(!("language" in nonEnglishDetail));
});

test("Paper Comet standalone chapter stays valid while Heroines is rejected", () => {
  const paper = catalog.find((t) => t.id === "demo-manga");
  assert.ok(paper);
  const [heroines] = decide({ data: paper, season: 1, units: [1] }, [
    manga("Paper Comet Heroines c001"),
  ]);
  assert.equal(heroines.outcome, "reject");
  assert.ok(heroines.reasons.includes("possible spin-off"));
  const [chapter] = decide({ data: paper, season: 1, units: [1] }, [manga("Paper Comet c001")]);
  assert.equal(chapter.outcome, "review");
  assert.deepEqual(chapter.units, [1]);
  assert.ok(!chapter.reasons.includes("possible spin-off"));
});

test("real Dark Knight Returns issue range maps years and units", () => {
  const title = series("Batman: The Dark Knight Returns", 1986);
  const [row] = decide(
    { data: title, season: 1, units: [1, 2, 3, 4, 5] },
    [comic("Batman – The Dark Knight Returns #1 – 4 (1986)")],
  );
  assert.equal(row.outcome, "review");
  assert.deepEqual(row.units, [1, 2, 3, 4]);
  assert.ok(!row.reasons.includes("different title"));
});

test("real Nyaa manga packs keep unknown volume coverage unclaimed", () => {
  const yuYu = series("YuYu Hakusho", 1990, "manga");
  const [complete] = decide(
    { data: yuYu, season: 1, units: [1, 2, 3] },
    [manga("YuYu Hakusho (2003-2010) (Digital) (Rillant)")],
  );
  assert.equal(complete.outcome, "review");
  assert.deepEqual(complete.units, []);
  assert.ok(complete.reasons.includes("unit mapping required"));
  assert.ok(!complete.reasons.includes("wrong year or run"));
  assert.ok(!complete.reasons.includes("possible spin-off"));

  const kagurabachi = series("Kagurabachi", 2024, "manga");
  const pack = "Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)";
  const [unbacked] = decide(
    { data: kagurabachi, season: 1, units: [1, 2, 66, 67, 68, 120] },
    [manga(pack)],
  );
  assert.equal(unbacked.outcome, "review");
  assert.deepEqual(unbacked.units, []);
  assert.ok(unbacked.reasons.includes("verify chapter coverage"));
  const files = [
    "Kagurabachi v01.cbz (101.2 MiB)",
    "Kagurabachi 66.cbz (7.1 MiB)",
    "Kagurabachi 67.cbz (7.2 MiB)",
    "Kagurabachi 68.cbz (7.3 MiB)",
    "Kagurabachi 120 (2026) (Digital) (LuCaZ).cbz (7.3 MiB)",
  ];
  const [explicit] = decide(
    { data: kagurabachi, season: 1, units: [1, 2, 66, 67, 68, 120] },
    [manga(pack, files)],
  );
  assert.equal(explicit.outcome, "review");
  assert.deepEqual(explicit.units, [66, 67, 68, 120]);
  const [missing120] = decide(
    { data: kagurabachi, season: 1, units: [1, 2, 66, 67, 68, 120] },
    [
      manga(pack, [
        ...files.filter((file) => !file.includes("120")),
        "Other Series 120.cbz (7.3 MiB)",
      ]),
    ],
  );
  assert.equal(missing120.outcome, "review");
  assert.deepEqual(missing120.units, [66, 67, 68]);
  const listed = details(
    manga(pack),
    '<div class="torrent-file-list"><ul><li>Kagurabachi 120 (2026) (Digital) (LuCaZ).cbz (7.3 MiB)</li></ul></div>',
  );
  const [fromList] = decide({ data: kagurabachi, season: 1, units: [120] }, [listed]);
  assert.deepEqual(fromList.units, [120]);
  const [volumeOnly] = decide(
    { data: kagurabachi, season: 1, units: [1, 2, 3] },
    [manga(pack)],
  );
  assert.equal(volumeOnly.outcome, "review");
  assert.deepEqual(volumeOnly.units, []);
  assert.ok(volumeOnly.reasons.includes("verify chapter coverage"));
});

test("GetComics PixelDrain labelled button resolves one bounded manual GET redirect", async () => {
  const token = "opaque_secret_Token1234567890";
  const html =
    '<a class="button" href="https://getcomics.org/dls/' +
    token +
    '"><span>PIXELDRAIN</span></a><a href="https://example.org/sponsored">sponsor</a>';
  const detail = details(comic("Absolute Batman #25 (2026)"), html);
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(token));
  const calls: { url: string; init?: RequestInit }[] = [];
  const notes: string[] = [];
  const d = new Discovery({} as never, (async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(null, {
      status: 302,
      headers: { location: "https://pixeldrain.com/u/AbCd1234" },
    });
  }) as typeof fetch);
  const resolved = await d.resolvePixeldrain(detail, (outcome) => notes.push(outcome));
  assert.deepEqual(resolved.mirrors, ["pixeldrain:AbCd1234"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://getcomics.org/dls/" + token);
  assert.equal(calls[0].init?.method, "GET");
  assert.equal(calls[0].init?.redirect, "manual");
  assert.equal(calls[0].init?.credentials, "omit");
  assert.equal(calls[0].init?.headers, undefined);
  assert.deepEqual(notes, []);
  assert.doesNotMatch(JSON.stringify(resolved), new RegExp(token));
});

test("GetComics PixelDrain buttons accept live slash-separated base64-style tokens", async () => {
  const segment = "opaqueSlug";
  const token = "AbCd+Ef:Gh=Ij_Kl-Mn0123456789";
  const path = "/dls/" + segment + "/" + token;
  const detail = details(
    comic("Absolute Batman #25 (2026)"),
    '<a href="https://getcomics.org' + path + '" title="PIXELDRAIN">PIXELDRAIN</a>',
  );
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(token));
  const calls: { url: string; init?: RequestInit }[] = [];
  const d = new Discovery({} as never, (async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(null, {
      status: 302,
      headers: { location: "https://pixeldrain.com/u/AbCd1234" },
    });
  }) as typeof fetch);
  const resolved = await d.resolvePixeldrain(detail);
  assert.deepEqual(resolved.mirrors, ["pixeldrain:AbCd1234"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://getcomics.org" + path);
  assert.equal(calls[0].init?.redirect, "manual");
  assert.doesNotMatch(JSON.stringify(resolved), new RegExp(token));
  for (const bad of [
    "/dls/../secret",
    "/dls/a%2Fb",
    "/dls//AbCd1234",
    "/dls/slug/a.b",
    "/dls/slug/" + "A".repeat(257),
  ]) {
    assert.throws(
      () =>
        details(
          comic("Absolute Batman #25 (2026)"),
          '<a href="https://getcomics.org' + bad + '">PIXELDRAIN</a>',
        ),
      /LAYOUT_CHANGED/,
      bad,
    );
  }
});

test("GetComics button validation rejects deceptive labels, hosts and redirect targets", async () => {
  const token = "opaque-secret-token-123456";
  const cases = [
    '<a href="https://getcomics.org/dls/' + token + '">MEGA</a>',
    '<a href="https://evil.example/dls/' + token + '">PIXELDRAIN</a>',
    '<a href="https://user:pass@getcomics.org/dls/' + token + '">PIXELDRAIN</a>',
    '<a href="https://getcomics.org/dls/' + token + '?next=1">PIXELDRAIN</a>',
  ];
  for (const html of cases) {
    assert.throws(() => details(comic("Absolute Batman #1 (2024)"), html), /LAYOUT_CHANGED/);
  }
  const detail = details(
    comic("Absolute Batman #25 (2026)"),
    '<a href="https://getcomics.org/dls/' + token + '">PIXELDRAIN</a>',
  );
  const badRedirects = [
    new Response(null, {
      status: 200,
      headers: { location: "https://pixeldrain.com/u/AbCd1234" },
    }),
    new Response(null, {
      status: 301,
      headers: { location: "https://pixeldrain.com/u/AbCd1234" },
    }),
    new Response(null, {
      status: 302,
      headers: { location: "http://pixeldrain.com/u/AbCd1234" },
    }),
    new Response(null, {
      status: 302,
      headers: { location: "https://pixeldrain.com.evil.example/u/AbCd1234" },
    }),
    new Response(null, {
      status: 302,
      headers: { location: "https://pixeldrain.com/u/AbCd1234?download=1" },
    }),
    new Response(null, {
      status: 302,
      headers: { location: "https://pixeldrain.com/u/id/extra" },
    }),
    new Response(null, { status: 302, headers: { location: "/u/AbCd1234" } }),
  ];
  for (const response of badRedirects) {
    let calls = 0;
    const notes: string[] = [];
    const d = new Discovery({} as never, (async () => {
      calls++;
      return response;
    }) as typeof fetch);
    const resolved = await d.resolvePixeldrain(detail, (outcome) => notes.push(outcome));
    assert.deepEqual(resolved.mirrors, []);
    assert.equal(calls, 1);
    assert.ok(notes.length > 0);
    assert.doesNotMatch(JSON.stringify({ resolved, notes }), new RegExp(token));
  }
});

test("direct PixelDrain links remain mirrors alongside a validated button", async () => {
  const detail = details(
    comic("Absolute Batman #25 (2026)"),
    '<a href="https://pixeldrain.com/u/Existing1">mirror</a><a href="https://getcomics.org/dls/token12345">PIXELDRAIN</a>',
  );
  assert.deepEqual(detail.mirrors, ["pixeldrain:Existing1"]);
  const calls: string[] = [];
  const d = new Discovery({} as never, (async (input) => {
    calls.push(String(input));
    return new Response(null, {
      status: 302,
      headers: { location: "https://pixeldrain.com/u/Button123" },
    });
  }) as typeof fetch);
  const resolved = await d.resolvePixeldrain(detail);
  assert.deepEqual(resolved.mirrors, ["pixeldrain:Button123", "pixeldrain:Existing1"]);
  assert.equal(calls.length, 1);
});

function fakeDiscoveryState(
  options: {
    cooldown?: boolean;
    budget?: boolean;
    delay?: number;
    activeTitles?: number;
    sharedBudget?: number;
    shared?: Record<string, number>;
    budgetAfter?: number;
    searchAttempt?: number;
    searchRetried?: boolean;
    intakeAttempts?: number;
    pendingFirstAttempts?: number;
    pendingRepeats?: number;
    pendingRepeatIntakes?: number;
    pendingIntakes?: number;
    budgetWaitingIntakes?: number;
    pendingOlder?: number;
    pendingRepeatOlder?: number;
  } = {},
) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const cache = new Map<string, unknown>();
  const discoveries: unknown[] = [];
  const successes: unknown[][] = [];
  const failures: unknown[][] = [];
  const health = new Map<string, { failures: number; pausedUntil: number | null }>();
  const progress = new Map<string, { searched: number[]; generalDone: boolean }>();
  const budgetUsed = new Map<string, number>();
  let budgetCalls = 0;
  const sharedUsed = new Map<string, number>(Object.entries(options.shared ?? {}));
  let alerts = 0;
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.startsWith("select pg_advisory_xact_lock")) return { rowCount: 1, rows: [{}] };
    if (sql.startsWith("select (select count(*)::int from searches s join requests r on r.id=s.request join titles t on t.id=r.title"))
      return {
        rowCount: 1,
        rows: [
          {
            pending_search: options.pendingFirstAttempts ?? 0,
            pending_intakes:
              options.budgetWaitingIntakes !== undefined &&
              sql.includes("last_error in ('BUDGET'")
                ? options.budgetWaitingIntakes
                : (options.pendingIntakes ?? 0),
            pending_repeat_search: options.pendingRepeats ?? (options.searchAttempt ? 1 : 0),
            pending_repeat_intakes: options.pendingRepeatIntakes ?? 0,
          },
        ],
      };
    if (sql.startsWith("select s.attempt, exists(select 1 from search_log l where l.request=s.request and l.code='REVIEW'"))
      return {
        rowCount: 1,
        rows: [
          {
            attempt: options.searchAttempt ?? 0,
            retried: options.searchRetried ?? false,
            created: new Date(0),
          },
        ],
      };
    if (sql.startsWith("select ((select count(*)::int from searches s join requests r on r.id=s.request join titles t on t.id=r.title")) {
      const repeatQuery =
        sql.includes("s.attempt>0 and not") || sql.includes("attempts>1");
      return {
        rowCount: 1,
        rows: [
          {
            n:
              (repeatQuery
                ? options.pendingRepeatOlder ?? options.pendingOlder
                : options.pendingOlder) ?? 0,
          },
        ],
      };
    }
    if (sql.startsWith("select count(*)::int as n from searches where phase in ('waiting','searching') and expires>now() and attempt=0"))
      return { rowCount: 1, rows: [{ n: options.pendingFirstAttempts ?? 0 }] };
    if (sql.startsWith("select count(*)::int as n from searches s join requests"))
      return { rowCount: 1, rows: [{ n: options.pendingOlder ?? 0 }] };
    if (sql.startsWith("select count(*)::int as n from comic_intakes where (state='pending' or state='running') and expires>now() and attempts<=1 and (created,id)"))
      return { rowCount: 1, rows: [{ n: options.pendingOlder ?? 0 }] };
    if (sql.startsWith("select count(*)::int as n from comic_intakes where (state='pending'"))
      return { rowCount: 1, rows: [{ n: options.pendingIntakes ?? 0 }] };
    if (sql.startsWith("select count(*)::int as n from comic_intakes"))
      return { rowCount: 1, rows: [{ n: options.pendingIntakes ?? 0 }] };
    if (sql.startsWith("select count(*)::int as n from searches"))
      return { rowCount: 1, rows: [{ n: options.activeTitles ?? 1 }] };
    if (sql.startsWith("select attempt from searches where request=$1"))
      return { rowCount: 1, rows: [{ attempt: options.searchAttempt ?? 0 }] };
    if (sql.startsWith("select attempts, created from comic_intakes where id=$1"))
      return {
        rowCount: 1,
        rows: [{ attempts: options.intakeAttempts ?? 1, created: new Date(0) }],
      };
    if (sql.startsWith("select attempts from comic_intakes where id=$1"))
      return { rowCount: 1, rows: [{ attempts: options.intakeAttempts ?? 1 }] };
    if (sql.startsWith("select l.provider,l.name,l.year,l.ref from comic_intake_listings"))
      return { rowCount: 0, rows: [] };
    if (sql.startsWith("select d.provider,d.name,d.year,d.ref from comic_intake_discoveries"))
      return { rowCount: 0, rows: [] };
    if (sql.startsWith("select key from discoveries where request=$1 and rejected"))
      return { rowCount: 0, rows: [] };
    if (sql.startsWith("select searched, general_done from discovery_unit_progress")) {
      const row = progress.get(String(params[0]));
      return row
        ? { rowCount: 1, rows: [{ searched: row.searched, general_done: row.generalDone }] }
        : { rowCount: 0, rows: [] };
    }
    if (sql.startsWith("insert into discovery_unit_progress")) {
      progress.set(String(params[0]), {
        searched: Array.isArray(params[1]) ? (params[1] as number[]) : [],
        generalDone: params[2] === true,
      });
      return { rowCount: 1, rows: [] };
    }
    if (sql.startsWith("select provider,used from discovery_shared_budget")) {
      const providers = Array.isArray(params[0]) ? (params[0] as unknown[]).map(String) : [];
      const rows = providers
        .filter((provider) => sharedUsed.has(provider))
        .map((provider) => ({ provider, used: sharedUsed.get(provider) }));
      return { rowCount: rows.length, rows };
    }
    if (sql.startsWith("insert into discovery_shared_budget")) {
      const key = String(params[0]);
      const limit = Number(params[1]);
      const used = sharedUsed.get(key) ?? 0;
      if (options.sharedBudget !== undefined && used >= options.sharedBudget)
        return { rowCount: 0, rows: [] };
      if (used >= limit) return { rowCount: 0, rows: [] };
      sharedUsed.set(key, used + 1);
      return { rowCount: 1, rows: [{ used: used + 1 }] };
    }
    if (sql.startsWith("select failures, paused_until")) {
      const row = health.get(String(params[0]));
      if (!row) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [
          {
            failures: row.failures,
            paused_until: row.pausedUntil ? new Date(row.pausedUntil) : null,
            paused: row.pausedUntil !== null && row.pausedUntil > Date.now(),
          },
        ],
      };
    }
    if (sql.startsWith("select release")) {
      const includesReview = sql.includes("decision->>'outcome'");
      const rows = discoveries.filter((entry) => {
        const row = entry as {
          release?: unknown;
          decision?: { outcome?: string };
          accepted?: boolean;
          pack?: boolean;
        };
        if (!row || typeof row !== "object") return false;
        if (!("decision" in row) && !("accepted" in row) && !("pack" in row)) return true;
        if (row.accepted || row.pack) return true;
        return (
          includesReview &&
          (row.decision?.outcome === "review" || row.decision?.outcome === "reject")
        );
      });
      return {
        rowCount: rows.length,
        rows: rows.map((entry) => ({
          release: (entry as { release?: unknown }).release ?? entry,
          outcome: (entry as { decision?: { outcome?: string } }).decision?.outcome,
        })),
      };
    }
    if (sql.startsWith("select payload from search_cache"))
      return cache.has(String(params[0]))
        ? { rowCount: 1, rows: [{ payload: cache.get(String(params[0])) }] }
        : { rowCount: 0, rows: [] };
    if (sql.startsWith("select 1 from discovery_health")) {
      const provider = params[0] === undefined ? "" : String(params[0]);
      const host = params[1] === undefined ? "" : String(params[1]);
      const paused = [...health.entries()].some(
        ([name, row]) =>
          (name === provider || name.split("-")[0] === host) &&
          row.pausedUntil !== null &&
          row.pausedUntil > Date.now(),
      );
      return { rowCount: options.cooldown || paused ? 1 : 0, rows: options.cooldown || paused ? [{}] : [] };
    }
    if (sql.startsWith("insert into comic_intake_budget")) {
      const limit = Number(params[2]);
      const key = String(params[1]);
      const used = (budgetUsed.get("intake:" + key) ?? 0) + 1;
      if (used > limit) return { rowCount: 0, rows: [] };
      budgetUsed.set("intake:" + key, used);
      return { rowCount: 1, rows: [{ used }] };
    }
    if (sql.startsWith("insert into acquisition_budget")) {
      if (options.budget) return { rowCount: 0, rows: [] };
      budgetCalls++;
      if (options.budgetAfter !== undefined && budgetCalls > options.budgetAfter)
        return { rowCount: 0, rows: [] };
      const key = String(params[1]);
      const limit = Number(params[2]);
      const used = (budgetUsed.get(key) ?? 0) + 1;
      if (used > limit) return { rowCount: 0, rows: [] };
      budgetUsed.set(key, used);
      return { rowCount: 1, rows: [{ used }] };
    }
    if (sql.startsWith("insert into discovery_clock"))
      return { rowCount: 1, rows: [{ delay: options.delay ?? 0 }] };
    if (sql.startsWith("insert into discovery_health(provider,last_success)")) {
      successes.push(params);
      return { rowCount: 1, rows: [] };
    }
    if (sql.startsWith("insert into discovery_health(provider,last_error")) {
      failures.push(params);
      const provider = String(params[0]);
      const increment = Number(params[2]);
      const retry = Number(params[3]);
      const previous = health.get(provider);
      const count = (previous?.failures ?? 0) + increment;
      let pausedUntil: number | null = null;
      if (retry > 0) pausedUntil = Date.now() + retry * 1000;
      else if (count >= 3) pausedUntil = Date.now() + 3600 * 1000;
      health.set(provider, { failures: count, pausedUntil });
      return {
        rowCount: 1,
        rows: [
          {
            failures: count,
            paused_until: pausedUntil ? new Date(pausedUntil) : null,
            paused: pausedUntil !== null && pausedUntil > Date.now(),
          },
        ],
      };
    }
    if (sql.startsWith("insert into search_cache")) {
      cache.set(String(params[0]), JSON.parse(String(params[1])));
      return { rowCount: 1, rows: [] };
    }
    if (sql.startsWith("delete from search_cache")) return { rowCount: 0, rows: [] };
    if (sql.startsWith("insert into search_alerts")) {
      alerts++;
      return { rowCount: 1, rows: [] };
    }
    throw Error("UNEXPECTED_SQL " + sql);
  };
  return {
    state: {
      pool: { query: handle },
      tx: async <T>(fn: (db: { query: typeof handle }) => Promise<T>) => fn({ query: handle }),
    },
    calls,
    cache,
    discoveries,
    successes,
    failures,
    alerts: () => alerts,
    resetBudget: () => {
      budgetUsed.clear();
      budgetCalls = 0;
      sharedUsed.clear();
    },
  };
}

test("GetComics acquisition budget reservation uses the raised configurable daily limit", async () => {
  const previous = process.env.GETCOMICS_BUDGET;
  try {
    delete process.env.GETCOMICS_BUDGET;
    const detail = details(
      comic("Absolute Batman #25 (2026)"),
      '<a href="https://getcomics.org/dls/token12345">PIXELDRAIN</a>',
    );
    for (const [override, expected] of [
      [undefined, "90"],
      ["120", "120"],
      ["invalid", "90"],
    ] as const) {
      if (override === undefined) delete process.env.GETCOMICS_BUDGET;
      else process.env.GETCOMICS_BUDGET = override;
      const mock = fakeDiscoveryState();
      const d = new Discovery(mock.state as never, (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://pixeldrain.com/u/AbCd1234" },
        })) as typeof fetch);
      await d.resolvePixeldrain(detail, undefined, {
        request: "budget-request",
        provider: "getcomics-detail",
      });
      const budget = mock.calls.find((call) =>
        call.sql.startsWith("insert into acquisition_budget"),
      );
      assert.ok(budget);
      assert.deepEqual(budget.params, ["getcomics", "budget-request", Number(expected)]);
    }
  } finally {
    if (previous === undefined) delete process.env.GETCOMICS_BUDGET;
    else process.env.GETCOMICS_BUDGET = previous;
  }
});

test("Nyaa acquisition budget reservation uses the raised configurable daily limit", async () => {
  const previous = process.env.NYAA_BUDGET;
  try {
    delete process.env.NYAA_BUDGET;
    const url = "https://nyaa.si/?q=Weekly+Viz&c=3_1&f=0&page=rss";
    for (const [override, expected] of [
      [undefined, "90"],
      ["150", "150"],
      ["invalid", "90"],
      ["0", "90"],
    ] as const) {
      if (override === undefined) delete process.env.NYAA_BUDGET;
      else process.env.NYAA_BUDGET = override;
      const mock = fakeDiscoveryState();
      const d = new Discovery(mock.state as never, (async () =>
        new Response("<rss><channel></channel></rss>", { status: 200 })) as typeof fetch);
      await d.fetchPage("budget-request", "nyaa-rss", url, () => []);
      const budget = mock.calls.find((call) =>
        call.sql.startsWith("insert into acquisition_budget"),
      );
      assert.ok(budget);
      assert.deepEqual(budget.params, ["nyaa", "budget-request", Number(expected)]);
    }
  } finally {
    if (previous === undefined) delete process.env.NYAA_BUDGET;
    else process.env.NYAA_BUDGET = previous;
  }
});

test("detail cache version invalidates stale v1 entries before resolving buttons", async () => {
  const url = "https://getcomics.org/comics/absolute-batman-25/";
  const oldKey = digest("v1/getcomics-detail/" + url);
  const mock = fakeDiscoveryState();
  mock.cache.set(oldKey, [{ provider: "getcomics", ref: "/comics/stale/", name: "stale" }]);
  let fetches = 0;
  const d = new Discovery(mock.state as never, (async () => {
    fetches++;
    return new Response("<rss></rss>", { status: 200 });
  }) as unknown as typeof fetch);
  const parsed = [comic("Absolute Batman #25 (2026)")];
  const hits = await d.fetchPage("detail-request", "getcomics-detail", url, () => parsed);
  assert.deepEqual(hits, parsed);
  assert.equal(fetches, 1);
  assert.equal(mock.successes.length, 1);
  const stored = mock.calls.find((call) => call.sql.startsWith("insert into search_cache"));
  assert.ok(stored);
  assert.notEqual(stored.params?.[0], oldKey);
  assert.equal(mock.cache.has(String(stored.params?.[0])), true);
});

test("transient PixelDrain redirect failures are not cached or marked healthy", async () => {
  const url = "https://getcomics.org/comics/absolute-batman-25/";
  const token = "opaque-secret-token-123456";
  const html = '<a href="https://getcomics.org/dls/' + token + '">PIXELDRAIN</a>';
  let mode: "network" | "503" = "network";
  const httpCalls: string[] = [];
  const mock = fakeDiscoveryState();
  const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
    httpCalls.push(String(input));
    if (String(input) === url) return new Response(html, { status: 200 });
    if (mode === "network") throw new Error("connection reset");
    return new Response(null, { status: 503 });
  }) as typeof fetch);
  const request = crypto.randomUUID();
  const target = comic("Absolute Batman #25 (2026)", "/comics/absolute-batman-25/");
  const fetchDetail = () =>
    d.fetchPage(
      request,
      "getcomics-detail",
      url,
      async (body) => [
        await d.resolvePixeldrain(details(target, body), undefined, {
          request,
          provider: "getcomics-detail",
        }),
      ],
      { Authorization: "not-forwarded-to-buttons" },
    );
  await assert.rejects(fetchDetail(), /PROVIDER_HTTP/);
  assert.equal(httpCalls.length, 2);
  assert.equal(mock.successes.length, 0);
  assert.equal(mock.cache.size, 0);
  assert.ok(!mock.calls.some((call) => call.sql.startsWith("insert into search_cache")));
  assert.equal(mock.failures.length, 1);
  assert.deepEqual(mock.failures[0].slice(0, 2), ["getcomics-detail", "PROVIDER_HTTP"]);
  const budgets = mock.calls.filter((call) =>
    call.sql.startsWith("insert into acquisition_budget"),
  );
  const clocks = mock.calls.filter((call) => call.sql.startsWith("insert into discovery_clock"));
  assert.equal(budgets.length, 2);
  assert.equal(clocks.length, 2);
  assert.deepEqual(budgets[1].params?.slice(0, 2), ["getcomics", request]);
  assert.equal(clocks[1].params?.[0], "getcomics");

  mode = "503";
  mock.failures.length = 0;
  await assert.rejects(fetchDetail(), /RATE_LIMIT/);
  assert.equal(mock.successes.length, 0);
  assert.equal(mock.cache.size, 0);
  assert.equal(mock.failures.length, 1);
  assert.deepEqual(mock.failures[0].slice(0, 2), ["getcomics-detail", "RATE_LIMIT"]);
  assert.ok(Number(mock.failures[0][3]) >= 3600);
});

test("PixelDrain button resolution respects clock, budget and cooldown", async () => {
  const token = "opaque-secret-token-123456";
  const detail = details(
    comic("Absolute Batman #25 (2026)"),
    '<a href="https://getcomics.org/dls/' + token + '">PIXELDRAIN</a>',
  );
  const request = crypto.randomUUID();
  for (const [option, code] of [
    ["cooldown", "COOLDOWN"],
    ["budget", "BUDGET"],
  ] as const) {
    const mock = fakeDiscoveryState({ [option]: true });
    let fetches = 0;
    const d = new Discovery(mock.state as never, (async () => {
      fetches++;
      return new Response(null, { status: 302 });
    }) as unknown as typeof fetch);
    await assert.rejects(
      d.resolvePixeldrain(detail, undefined, { request, provider: "getcomics-detail" }),
      new RegExp(code),
    );
    assert.equal(fetches, 0);
    const cooldown = mock.calls.find((call) =>
      call.sql.startsWith("select 1 from discovery_health"),
    );
    assert.ok(cooldown);
    assert.deepEqual(cooldown.params, ["getcomics-detail", "getcomics"]);
  }
  const mock = fakeDiscoveryState({ delay: 25 });
  let fetches = 0;
  const d = new Discovery(mock.state as never, (async () => {
    fetches++;
    return new Response(null, {
      status: 302,
      headers: { location: "https://pixeldrain.com/u/AbCd1234" },
    });
  }) as unknown as typeof fetch);
  const started = Date.now();
  const resolved = await d.resolvePixeldrain(detail, undefined, {
    request,
    provider: "getcomics-detail",
  });
  assert.ok(Date.now() - started >= 20);
  assert.equal(fetches, 1);
  assert.deepEqual(resolved.mirrors, ["pixeldrain:AbCd1234"]);
  const budget = mock.calls.find((call) => call.sql.startsWith("insert into acquisition_budget"));
  assert.deepEqual(budget?.params?.slice(0, 2), ["getcomics", request]);
  const clock = mock.calls.find((call) => call.sql.startsWith("insert into discovery_clock"));
  assert.equal(clock?.params?.[0], "getcomics");
});

test("Discovery searches bounded manga anthologies and reads their detail file lists", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title = series("Kagurabachi", 2023, "manga");
    const items = (rows: { id: number; name: string; hash: string }[]) =>
      `<rss><channel><title>Nyaa - Home</title>${rows
        .map(
          (row) =>
            `<item><title>${row.name}</title>` +
            `<guid isPermaLink="true">https://nyaa.si/view/${row.id}</guid>` +
            `<link>https://nyaa.si/download/${row.id}.torrent</link>` +
            `<nyaa:infoHash>${row.hash}</nyaa:infoHash>` +
            `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>1.2 GiB</nyaa:size>` +
            `<nyaa:seeders>8</nyaa:seeders></item>`,
        )
        .join("")}</channel></rss>`;
    const requests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(
            items([
              {
                id: 9201,
                name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 51 2026",
                hash: "a".repeat(40),
              },
              {
                id: 9202,
                name: "Weekly Viz, ShonenJump and Chapter Updates - Week 51 2026",
                hash: "b".repeat(40),
              },
            ]),
            { status: 200 },
          );
        return new Response(items([]), { status: 200 });
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>");
      if (url.pathname === "/view/9201")
        return new Response(
          '<div><b>Submitter:</b><a href="/user/Rillant">Rillant</a></div>' +
            '<div class="torrent-file-list"><ul>' +
            "<li>Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)</li>" +
            "<li>Other Series 121.cbz (7.3 MiB)</li></ul></div>",
        );
      if (url.pathname === "/view/9202")
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            "<li>Kagurabachi 122.cbz (7.2 MiB)</li></ul></div>",
        );
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const result = await d.collect(
      "anthology-request",
      {
        data: title,
        season: 1,
        units: [121, 122],
      },
      async () => true,
    );
    const direct = result.hits.filter((hit) => hit.provider === "nyaa");
    assert.ok(direct.some((hit) => hit.ref === "/view/9201" && hit.files?.length === 2));
    assert.ok(direct.some((hit) => hit.ref === "/view/9202" && hit.files?.length === 1));
    const queries = requests
      .filter((href) => new URL(href).searchParams.get("page") === "rss")
      .map((href) => new URL(href).searchParams.get("q"));
    assert.ok(queries.includes("Weekly Viz"));
    assert.ok(queries.includes("MangaPlus"));
    assert.ok(requests.some((href) => new URL(href).pathname === "/view/9201"));
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("manga anthology queries keep dedicated listing slots when base queries fill the cap", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title: Title = {
      ...series("Kagurabachi", 2023, "manga"),
      aliases: ["Kagurabachi Alias One", "Kagurabachi Alias Two"],
    };
    const items = (rows: { id: number; name: string; hash: string }[]) =>
      `<rss><channel><title>Nyaa - Home</title>${rows
        .map(
          (row) =>
            `<item><title>${row.name}</title>` +
            `<guid isPermaLink="true">https://nyaa.si/view/${row.id}</guid>` +
            `<link>https://nyaa.si/download/${row.id}.torrent</link>` +
            `<nyaa:infoHash>${row.hash}</nyaa:infoHash>` +
            `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>1.2 GiB</nyaa:size>` +
            `<nyaa:seeders>8</nyaa:seeders></item>`,
        )
        .join("")}</channel></rss>`;
    const anthologyTitles = new Set([
      "Weekly Viz",
      "Weekly Viz, ShonenJump and MangaPlus Chapter Updates",
      "Weekly ShonenJump",
      "MangaPlus",
    ]);
    const requests: string[] = [];
    let next = 5000;
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        const q = url.searchParams.get("q") ?? "";
        if (q === "Weekly Viz")
          return new Response(
            items([
              {
                id: 9201,
                name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 51 2026",
                hash: "a".repeat(40),
              },
            ]),
            { status: 200 },
          );
        if (anthologyTitles.has(q)) return new Response(items([]), { status: 200 });
        return new Response(
          items(
            Array.from({ length: 75 }, () => {
              const id = next++;
              return {
                id,
                name: `Unrelated Series ${id}`,
                hash: id.toString(16).padStart(40, "0"),
              };
            }),
          ),
          { status: 200 },
        );
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>");
      if (url.pathname === "/view/9201")
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            "<li>Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)</li>" +
            "<li>Other Series 121.cbz (7.3 MiB)</li></ul></div>",
        );
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const result = await d.collect(
      "anthology-cap-request",
      { data: title, season: 1, units: [121] },
      async () => true,
    );
    const listing = requests.filter((href) => new URL(href).pathname === "/");
    const queried = listing
      .filter((href) => new URL(href).searchParams.get("page") === "rss")
      .map((href) => new URL(href).searchParams.get("q"));
    for (const q of anthologyTitles) assert.ok(queried.includes(q), `missing ${q}`);
    assert.ok(listing.length <= 24 + 2 * anthologyTitles.size);
    const pack = result.hits.find((hit) => hit.provider === "nyaa" && hit.ref === "/view/9201");
    assert.ok(pack?.files?.length === 2);
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("OPM reader fallback is not suppressed by zero-seed, partial-range or failed Nyaa packs", async () => {
  const title: Title = {
    id: "manga:opm-fallback",
    name: "One Punch Man (Original WebComic)",
    year: 2009,
    kind: "manga",
    aliases: [],
  };
  const sitemap =
    '<?xml version="1.0"?><urlset>' +
    ["100", "126"]
      .map(
        (chapter) =>
          "<url><loc>https://opmwc.anwinsharon.com/read/" +
          chapter +
          "</loc></url>",
      )
      .join("") +
    "</urlset>";
  const run = async (options: {
    name: string;
    seeds: number;
    detail?: string;
  }) => {
    const mock = fakeDiscoveryState();
    const opmRequests: string[] = [];
    const http = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.origin === "https://opmwc.anwinsharon.com") {
        opmRequests.push(url.href);
        if (url.pathname === "/robots.txt")
          return new Response("User-Agent: *\nAllow: /\nAllow: /read/\n", { status: 200 });
        if (url.pathname === "/sitemap.xml") return new Response(sitemap, { status: 200 });
        return new Response("missing", { status: 404 });
      }
      if (url.origin === "https://nyaa.si") {
        if (url.pathname === "/" && url.searchParams.get("page") === "rss")
          return new Response(
            '<rss><channel><title>Nyaa - Home</title><item><title>' +
              options.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") +
              '</title><guid isPermaLink="true">https://nyaa.si/view/1237904</guid>' +
              '<link>https://nyaa.si/download/1237904.torrent</link>' +
              "<nyaa:infoHash>" + "f".repeat(40) + "</nyaa:infoHash>" +
              "<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>417.8 MiB</nyaa:size>" +
              "<nyaa:seeders>" + options.seeds + "</nyaa:seeders></item></channel></rss>",
            { status: 200 },
          );
        if (url.pathname === "/view/1237904") {
          if (options.detail === undefined) return new Response("error", { status: 500 });
          return new Response(options.detail, { status: 200 });
        }
        if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      }
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch;
    const discovery = new Discovery(mock.state as never, http);
    const result = await discovery.collect(
      "opm-fallback-" + crypto.randomUUID(),
      { data: title, season: 1, units: [100, 126] },
      async () => true,
    );
    return {
      refs: result.hits
        .filter((hit) => hit.provider === "opmwc")
        .map((hit) => hit.ref)
        .sort(),
      notes: result.notes,
      opmRequests,
    };
  };
  const partial = await run({
    name: "[Pajeet] One Punch Man (Original WebComic) Chapter 001-010 [English]",
    seeds: 5,
  });
  assert.deepEqual(partial.refs, ["/read/100", "/read/126"]);
  const zeroSeed = await run({
    name: "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]",
    seeds: 0,
  });
  assert.deepEqual(zeroSeed.refs, ["/read/100", "/read/126"]);
  const failed = await run({
    name: "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]",
    seeds: 4,
  });
  assert.deepEqual(failed.refs, ["/read/100", "/read/126"]);
  const healthy = await run({
    name: "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]",
    seeds: 4,
    detail:
      '<div class="torrent-file-list"><ul><li><a href="" class="folder">' +
      "[Pajeet] One Punch Man (Original WebComic)</a><ul>" +
      "<li>Chapter 100.cbz (1.1 MiB)</li><li>Chapter 126.cbz (1.1 MiB)</li>" +
      "</ul></li></ul></div>",
  });
  assert.deepEqual(healthy.refs, ["/read/126"]);
});

test("OPM accepted range pack gets a detail slot ahead of higher-seeded volume packs", async () => {
  const title: Title = {
    id: "manga:opm-priority",
    name: "One Punch Man (Original WebComic)",
    year: 2009,
    kind: "manga",
    aliases: [],
  };
  const units = Array.from({ length: 61 }, (_, index) => 100 + index);
  const opmId = 1237904;
  const volumePacks = Array.from({ length: 33 }, (_, index) => ({
    id: 20000 + index,
    seeds: 100 - index,
    name:
      "One Punch Man (Original WebComic) v01-" +
      String(32 - index).padStart(2, "0") +
      " (2026) (Digital) (Group " +
      (index + 1) +
      ")",
  }));
  const item = (entry: { id: number; seeds: number; name: string }) =>
    "<item><title>" +
    entry.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") +
    "</title><guid isPermaLink=\"true\">https://nyaa.si/view/" +
    entry.id +
    "</guid><link>https://nyaa.si/download/" +
    entry.id +
    ".torrent</link><nyaa:infoHash>" +
    entry.id.toString(16).padStart(40, "0") +
    "</nyaa:infoHash><nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>417.8 MiB</nyaa:size><nyaa:seeders>" +
    entry.seeds +
    "</nyaa:seeders></item>";
  const feed =
    "<rss><channel><title>Nyaa - Home</title>" +
    volumePacks.map(item).join("") +
    item({
      id: opmId,
      seeds: 5,
      name: "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]",
    }) +
    "</channel></rss>";
  const sitemap =
    '<?xml version="1.0"?><urlset>' +
    units
      .map(
        (chapter) =>
          "<url><loc>https://opmwc.anwinsharon.com/read/" +
          chapter +
          "</loc></url>",
      )
      .join("") +
    "</urlset>";
  const detailRequests: string[] = [];
  const mock = fakeDiscoveryState();
  const packedChapters = Array.from({ length: 26 }, (_, index) => 100 + index);
  const opmDetail =
    '<div class="torrent-file-list"><ul><li><a href="" class="folder">' +
    "[Pajeet] One Punch Man (Original WebComic)</a><ul>" +
    packedChapters
      .map(
        (chapter) =>
          "<li>Chapter " +
          String(chapter).padStart(3, "0") +
          ".cbz (1.1 MiB)</li>",
      )
      .join("") +
    "</ul></li></ul></div>";
  const http = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === "https://opmwc.anwinsharon.com") {
      if (url.pathname === "/robots.txt")
        return new Response("User-Agent: *\nAllow: /\nAllow: /read/\n", { status: 200 });
      if (url.pathname === "/sitemap.xml") return new Response(sitemap, { status: 200 });
      return new Response("missing", { status: 404 });
    }
    if (url.origin === "https://nyaa.si") {
      if (url.pathname === "/" && url.searchParams.get("page") === "rss")
        return new Response(feed, { status: 200 });
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      if (url.pathname === "/view/" + opmId) {
        detailRequests.push(url.pathname);
        return new Response(opmDetail, { status: 200 });
      }
      if (url.pathname.startsWith("/view/")) {
        detailRequests.push(url.pathname);
        return new Response(
          '<div class="torrent-file-list"><ul><li>One Punch Man (Original WebComic) v01.cbz (1.1 MiB)</li></ul></div>',
          { status: 200 },
        );
      }
    }
    throw Error("UNEXPECTED_URL " + url.href);
  }) as typeof fetch;
  const discovery = new Discovery(mock.state as never, http);
  const result = await discovery.collect(
    "opm-pack-priority",
    { data: title, season: 1, units, attempt: 3 },
    async () => true,
  );
  assert.equal(detailRequests[0], "/view/" + opmId);
  const packHit = result.hits.find(
    (hit) => hit.provider === "nyaa" && hit.ref === "/view/" + opmId,
  );
  assert.equal(packHit?.files?.length, 26);
  assert.ok(packHit?.files?.some((file) => file.includes("Chapter 100.cbz")));
  const readerRefs = result.hits
    .filter((hit) => hit.provider === "opmwc")
    .map((hit) => hit.ref);
  assert.equal(readerRefs.length, 35);
  for (const unit of [100, 110, 125]) {
    assert.equal(readerRefs.includes("/read/" + unit), false, "suppressed " + unit);
  }
  assert.equal(readerRefs.includes("/read/126"), true);
  assert.equal(readerRefs.includes("/read/160"), true);
});

test("OPM discovery honors a persisted provider pause without refetching robots or sitemap", async () => {
  const title: Title = {
    id: "manga:opm-paused",
    name: "One Punch Man (Original WebComic)",
    year: 2009,
    kind: "manga",
    aliases: [],
  };
  const mock = fakeDiscoveryState();
  const opmRequests: string[] = [];
  const http = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === "https://opmwc.anwinsharon.com") {
      opmRequests.push(url.href);
      if (url.pathname === "/robots.txt")
        return new Response("User-Agent: *\nAllow: /\nAllow: /read/\n", { status: 200 });
      if (url.pathname === "/sitemap.xml")
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "3600" },
        });
    }
    if (url.origin === "https://nyaa.si") {
      if (url.pathname === "/" && url.searchParams.get("page") === "rss")
        return new Response('<rss><channel><title>Nyaa - Home</title></channel></rss>', {
          status: 200,
        });
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
    }
    throw Error("UNEXPECTED_URL " + url.href);
  }) as typeof fetch;
  const discovery = new Discovery(mock.state as never, http);
  const target = { data: title, season: 1, units: [126] };
  const first = await discovery.collect("opm-paused", target, async () => true);
  assert.equal(first.notes.includes("RATE_LIMIT"), true);
  assert.equal(opmRequests.filter((url) => url.endsWith("/sitemap.xml")).length, 1);
  const before = opmRequests.length;
  const second = await discovery.collect("opm-paused", target, async () => true);
  assert.equal(opmRequests.length, before);
  assert.equal(second.notes.includes("OPM_WEBCOMIC_PAUSED"), true);
  assert.equal(
    second.hits.some((hit) => hit.provider === "opmwc"),
    false,
  );
});

function anthologyRss(rows: { id: number; name: string; hash: string; category?: string }[]) {
  return (
    "<rss><channel><title>Nyaa - Home</title>" +
    rows
      .map(
        (row) =>
          `<item><title>${row.name}</title>` +
          `<guid isPermaLink="true">https://nyaa.si/view/${row.id}</guid>` +
          `<link>https://nyaa.si/download/${row.id}.torrent</link>` +
          `<nyaa:infoHash>${row.hash}</nyaa:infoHash>` +
          `<nyaa:categoryId>${row.category ?? "3_1"}</nyaa:categoryId>` +
          `<nyaa:size>1.2 GiB</nyaa:size><nyaa:seeders>8</nyaa:seeders></item>`,
      )
      .join("") +
    "</channel></rss>"
  );
}

test("Discovery rotates anthology detail inspection across retries and skips known detail cache", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title = series("Kagurabachi", 2023, "manga");
    const packs = [0, 1, 2, 3].map((index) => ({
      id: 9300 + index,
      hash: String(index + 1).repeat(40),
      name: `Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week ${48 + index} 2026`,
      unit: 130 + index,
    }));
    const requests: string[] = [];
    const detailsRequested: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(anthologyRss(packs), { status: 200 });
        return new Response(anthologyRss([]), { status: 200 });
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>");
      const pack = packs.find((entry) => url.pathname === "/view/" + entry.id);
      if (pack) {
        detailsRequested.push(pack.name);
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            `<li>Kagurabachi ${pack.unit}.cbz (7.1 MiB)</li></ul></div>`,
        );
      }
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const target = { data: title, season: 1, units: [130, 131, 132, 133] };
    const first = await d.collect("rotation-a", { ...target, attempt: 0 }, async () => true);
    assert.equal(detailsRequested.length, 2);
    const firstInspected = new Set(detailsRequested);
    const firstDetailed = new Set(
      first.hits.filter((hit) => hit.provider === "nyaa" && hit.files?.length).map((hit) => hit.ref),
    );
    assert.equal(firstDetailed.size, 2);
    const second = await d.collect("rotation-b", { ...target, attempt: 1 }, async () => true);
    assert.equal(detailsRequested.length, 4);
    for (const pack of packs) {
      assert.ok(detailsRequested.includes(pack.name), `missing detail ${pack.name}`);
    }
    for (const name of firstInspected) {
      assert.equal(
        detailsRequested.filter((entry) => entry === name).length,
        1,
        `cached detail ${name} was re-fetched`,
      );
    }
    const secondDetailed = new Set(
      second.hits.filter((hit) => hit.provider === "nyaa" && hit.files?.length).map((hit) => hit.ref),
    );
    assert.equal(secondDetailed.size, 4);
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("accepted results do not starve unseen anthology packs and requested chapters are offered", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title = series("Kagurabachi", 2023, "manga");
    const packs = [0, 1, 2, 3].map((index) => ({
      id: 9400 + index,
      hash: String(index + 5).repeat(40),
      name: `Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week ${19 + index * 10} 2026`,
      unit: index === 3 ? 141 : 120 + index,
    }));
    const standalones = [0, 1, 2].map((index) => ({
      id: 9500 + index,
      hash: String(index + 9).slice(-1).repeat(40),
      name: `Kagurabachi c${120 + index} [English]`,
    }));
    const detailRequests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(anthologyRss(packs), { status: 200 });
        if (url.searchParams.get("q") === "Kagurabachi")
          return new Response(anthologyRss(standalones), { status: 200 });
        return new Response(anthologyRss([]), { status: 200 });
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>");
      detailRequests.push(url.pathname);
      const pack = packs.find((entry) => url.pathname === "/view/" + entry.id);
      if (pack)
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            `<li>Kagurabachi ${pack.unit}.cbz (7.1 MiB)</li></ul></div>`,
        );
      const standalone = standalones.find((entry) => url.pathname === "/view/" + entry.id);
      if (standalone)
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            `<li>Kagurabachi ${standalone.name.match(/c(\d+)/)?.[1]}.cbz (7.1 MiB)</li></ul></div>`,
        );
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const target = { data: title, season: 1, units: [141] };
    await d.collect("starvation-a", { ...target, attempt: 0 }, async () => true);
    const second = await d.collect("starvation-b", { ...target, attempt: 0 }, async () => true);
    const inspectedPacks = packs
      .filter((pack) => detailRequests.includes("/view/" + pack.id))
      .map((pack) => pack.id);
    assert.deepEqual(inspectedPacks.sort(), packs.map((pack) => pack.id).sort());
    const offered = second.hits.find(
      (hit) => hit.provider === "nyaa" && hit.ref === "/view/9403",
    );
    assert.ok(offered?.files?.some((file) => /Kagurabachi 141\.cbz/.test(file)));
    assert.ok(second.hits.some((hit) => hit.ref === "/view/9403" && hit.files?.length));
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("seeded complete volume pack is inspected and offered for Battle Angel Alita", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const catalogEditions = loadVerifiedEditionCatalogSync();
    const seriesEntry = catalogEditions.series.find((entry) => entry.title === "mangabaka:8221");
    assert.ok(seriesEntry);
    const title: Title = {
      id: "mangabaka:8221",
      name: "Battle Angel Alita",
      year: 1990,
      kind: "manga",
      aliases: ["GUNNM"],
      publication: { through: 53, finished: true, source: "mangabaka" },
      released: 53,
      finished: true,
    };
    const editions = seriesEntry.editions.map((edition) => ({
      id: edition.id,
      format: edition.format,
      language: edition.language,
      quality: edition.quality,
      volume: edition.volume as number,
      start: edition.start,
      end: edition.end,
      released: edition.released,
    }));
    const target = {
      data: title,
      season: 1,
      units: Array.from({ length: 53 }, (_, index) => index + 1),
      mangaCollection: true,
      editions,
    };
    const rows: { id: number; name: string; hash: string; seeds: number }[] = [
      {
        id: 1286637,
        name: "Battle Angel Alita (v01-v09) (2017, New Translation Edition) (Digital) (Minutemen-Excelsior)",
        hash: "1".repeat(40),
        seeds: 49,
      },
      {
        id: 1014056,
        name: "Battle Angel Alita (v01-v09) (2017, New Translation Edition) (Digital) (Minutemen-Excelsior-repack) (1800px)",
        hash: "2".repeat(40),
        seeds: 2,
      },
      {
        id: 1086317,
        name: "Battle Angel Alita (PDF)",
        hash: "3".repeat(40),
        seeds: 4,
      },
      {
        id: 2095704,
        name: "Battle Angel Alita - Mars Chronicle v01-11 (2018-2026) (Digital) (danke-Empire, DeadMan, Ushi)",
        hash: "4".repeat(40),
        seeds: 43,
      },
      {
        id: 1014693,
        name: "Battle Angel Alita - Last Order (2012-2014) (Digital) (danke-Empire)",
        hash: "5".repeat(40),
        seeds: 30,
      },
      ...Array.from({ length: 9 }, (_, index) => ({
        id: 1051874 + index,
        name: `Battle Angel Alita volume ${String(index + 1).padStart(2, "0")}`,
        hash: (index + 10).toString(16).padStart(40, "0"),
        seeds: index === 0 ? 3 : index % 2 === 0 ? 1 : 0,
      })),
    ];
    const anthologies = Array.from({ length: 6 }, (_, index) => ({
      id: 2000000 + index,
      name: `Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week ${20 + index} 2026`,
      hash: (index + 20).toString(16).padStart(40, "0"),
      seeds: 12,
    }));
    const rssBody = (entries: { id: number; name: string; hash: string; seeds: number }[]) =>
      "<rss><channel><title>Nyaa - Home</title>" +
      entries
        .map(
          (row) =>
            `<item><title>${row.name}</title>` +
            `<guid isPermaLink="true">https://nyaa.si/view/${row.id}</guid>` +
            `<link>https://nyaa.si/download/${row.id}.torrent</link>` +
            `<nyaa:infoHash>${row.hash}</nyaa:infoHash>` +
            `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>6.0 GiB</nyaa:size>` +
            `<nyaa:seeders>${row.seeds}</nyaa:seeders></item>`,
        )
        .join("") +
      "</channel></rss>";
    const detailRequests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(
      mock.state as never,
      (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
          const q = url.searchParams.get("q");
          return new Response(
            q === "Battle Angel Alita"
              ? rssBody(rows)
              : q === "Weekly Viz"
                ? rssBody(anthologies)
                : rssBody([]),
            { status: 200 },
          );
        }
        if (url.pathname === "/") return new Response("<html><body>No results</body></html>");
        detailRequests.push(url.pathname);
        if (url.pathname === "/view/1286637")
          return new Response(
            '<div class="torrent-file-list"><ul>' +
              Array.from(
                { length: 9 },
                (_, index) =>
                  `<li>Battle Angel Alita Vol. ${String(index + 1).padStart(2, "0")} (2017, New Translation Edition) (digital) (Minutemen-Excelsior).cbz (1.0 MiB)</li>`,
              ).join("") +
              "</ul></div>",
          );
        if (anthologies.some((entry) => url.pathname === "/view/" + entry.id))
          return new Response(
            '<div class="torrent-file-list"><ul><li>Other Series 130.cbz (7.1 MiB)</li></ul></div>',
          );
        return new Response(
          '<div class="torrent-file-list"><ul><li>file.cbz (1.0 MiB)</li></ul></div>',
        );
      }) as typeof fetch,
    );
    const result = await d.collect("alita-pack", target, async () => true);
    assert.ok(detailRequests.includes("/view/1286637"));
    assert.equal(
      detailRequests.filter((path) => /^\/view\/20000\d\d$/.test(path)).length,
      0,
      "finished series must never search weekly anthology packs",
    );
    assert.ok(detailRequests.length <= 4, "detail budget exceeded");
    const packHit = result.hits.find(
      (hit) => hit.provider === "nyaa" && hit.ref === "/view/1286637",
    );
    assert.equal(packHit?.files?.length, 9);
    const ranked = decide(target, result.hits, catalogEditions);
    const packVerdict = ranked.find((verdict) => verdict.hit.ref === "/view/1286637");
    assert.ok(packVerdict);
    assert.notEqual(packVerdict.outcome, "reject");
    assert.deepEqual(packVerdict.units, target.units);
    const offer = bookOffer(target, packVerdict.hit, packVerdict, false, catalogEditions);
    assert.ok(offer);
    assert.equal(
      offer.plan.file,
      "Battle Angel Alita Vol. 01 (2017, New Translation Edition) (digital) (Minutemen-Excelsior).cbz",
    );
    assert.deepEqual(offer.plan.volume, { number: 1, first: 1, last: 7, edition: "viz-en-v01" });
    for (const ref of ["/view/1086317", "/view/2095704", "/view/1014693"]) {
      const verdict = ranked.find((entry) => entry.hit.ref === ref);
      assert.ok(verdict);
      assert.equal(verdict.outcome, "reject", ref);
      assert.equal(bookDecision(target, verdict, catalogEditions).outcome, "reject", ref);
      assert.equal(
        bookOffer(target, verdict.hit, verdict, false, catalogEditions),
        undefined,
        ref,
      );
    }
    const second = await d.collect("alita-pack-cached", target, async () => true);
    const cachedPack = second.hits.find(
      (hit) => hit.provider === "nyaa" && hit.ref === "/view/1286637",
    );
    assert.equal(cachedPack?.files?.length, 9);
    assert.equal(
      detailRequests.filter((path) => path === "/view/1286637").length,
      1,
      "cached pack detail was re-fetched",
    );
    // Expire the detail cache: the accepted pack must rehydrate from saved
    // discovery files even when attempt rotation gives its fresh slot away.
    mock.cache.clear();
    mock.discoveries.push({ ...cachedPack, files: cachedPack?.files });
    const expired = await d.collect("alita-pack-expired", { ...target, attempt: 2 }, async () => true);
    const expiredPack = expired.hits.find(
      (hit) => hit.provider === "nyaa" && hit.ref === "/view/1286637",
    );
    assert.equal(expiredPack?.files?.length, 9);
    assert.equal(
      detailRequests.filter((path) => path === "/view/1286637").length,
      1,
      "expired accepted pack detail was re-fetched instead of rehydrated",
    );
    const expiredVerdict = decide(target, expired.hits, catalogEditions).find(
      (verdict) => verdict.hit.ref === "/view/1286637",
    );
    assert.ok(expiredVerdict);
    assert.ok(bookOffer(target, expiredVerdict.hit, expiredVerdict, false, catalogEditions));
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("chapter-number Nyaa queries find a bare-number chapter and map requested unit 121", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title = series("Kagurabachi", 2023, "manga");
    const units = Array.from({ length: 23 }, (_, index) => 121 + index);
    const target = { data: title, season: 1, units, mangaCollection: true, attempt: 0 };
    const firstQueries = queries(target);
    assert.ok(firstQueries.includes("Kagurabachi 121"));
    assert.equal(firstQueries.filter((query) => /^Kagurabachi \d+$/.test(query)).length, 6);
    assert.ok(!firstQueries.includes("Kagurabachi 127"));
    const secondQueries = queries({ ...target, attempt: 1 });
    assert.ok(secondQueries.includes("Kagurabachi 127"));
    assert.ok(!secondQueries.includes("Kagurabachi 121"));
    const covered = new Set<number>();
    for (let attempt = 0; attempt < 4; attempt++)
      for (const query of mangaUnitQueries({ ...target, attempt }))
        covered.add(Number(query.split(" ").at(-1)));
    assert.deepEqual(
      [...covered].sort((a, b) => a - b),
      units,
    );
    const requests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Kagurabachi 121")
          return new Response(
            anthologyRss([
              { id: 9601, name: "Kagurabachi 121", hash: "1".repeat(40) },
              { id: 9602, name: "[Group] Kagurabachi 121 [English]", hash: "2".repeat(40) },
              { id: 9603, name: "Other Series 121", hash: "3".repeat(40) },
            ]),
            { status: 200 },
          );
        return new Response(anthologyRss([]), { status: 200 });
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      if (url.pathname === "/view/9601" || url.pathname === "/view/9602")
        return new Response(
          '<div class="torrent-file-list"><ul><li>Kagurabachi 121.cbz (7.1 MiB)</li></ul></div>',
          { status: 200 },
        );
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const result = await d.collect("chapter-unit-flow", target, async () => true);
    const listing = requests.filter((href) => new URL(href).pathname === "/");
    const queried = listing.map((href) => new URL(href).searchParams.get("q"));
    assert.ok(queried.includes("Kagurabachi 121"));
    assert.ok(listing.length <= 24 + 2 * 4, "listing cap exceeded");
    const hit = result.hits.find((entry) => entry.provider === "nyaa" && entry.ref === "/view/9601");
    assert.ok(hit);
    assert.deepEqual(hit.files, ["Kagurabachi 121.cbz (7.1 MiB)"]);
    const ranked = decide(target, result.hits);
    const verdict = ranked.find((entry) => entry.hit.ref === "/view/9601");
    assert.ok(verdict);
    assert.equal(verdict.outcome, "review");
    assert.deepEqual(verdict.units, [121]);
    const decision = bookDecision(target, verdict);
    assert.equal(decision.outcome, "review");
    assert.deepEqual(decision.units, [121]);
    const wrong = ranked.find((entry) => entry.hit.ref === "/view/9603");
    assert.ok(wrong);
    assert.equal(wrong.outcome, "reject");
    assert.ok(wrong.reasons.includes("different title"));
    const outside = decide(target, [
      {
        ...hit,
        ref: "/view/9699",
        infoHash: "9".repeat(40),
        name: "Kagurabachi 120",
        files: undefined,
      },
    ])[0];
    assert.ok(outside);
    assert.deepEqual(outside.units, []);
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("comic unit queries rotate missing issues with dedicated bounded slots", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const absolute = catalog.find((t) => t.id === "absolute");
    assert.ok(absolute);
    const units = Array.from({ length: 13 }, (_, index) => index + 1);
    const target = { data: absolute, season: 1, units, attempt: 0 };
    const first = comicUnitQueries(target);
    assert.equal(first.length, COMIC_UNIT_QUERY_LIMIT);
    assert.deepEqual(
      first,
      [1, 2, 3, 4, 5, 6].map((unit) => `Absolute Batman ${unit}`),
    );
    assert.deepEqual(
      comicUnitQueries({ ...target, attempt: 1 }),
      [7, 8, 9, 10, 11, 12].map((unit) => `Absolute Batman ${unit}`),
    );
    const covered = new Set<number>();
    for (let attempt = 0; attempt < Math.ceil(units.length / COMIC_UNIT_QUERY_LIMIT); attempt++)
      for (const query of comicUnitQueries({ ...target, attempt }))
        covered.add(Number(query.split(" ").at(-1)));
    assert.deepEqual([...covered].sort((a, b) => a - b), units);
    const gap = { data: absolute, season: 1, units: [1, 2, 3, 4, 5, 6, 1000], attempt: 0 };
    const gapCovered = new Set<number>();
    for (let attempt = 0; attempt < 2; attempt++)
      for (const query of comicUnitQueries({ ...gap, attempt }))
        gapCovered.add(Number(query.split(" ").at(-1)));
    assert.ok(gapCovered.has(1000));
    assert.ok(
      !comicUnitQueries({ ...target, units: [1, 2, 3], availableUnits: [1] }).some((query) =>
        query.endsWith(" 1"),
      ),
    );
    assert.ok(queries(target).includes("Absolute Batman 6"));
    assert.ok(!queries(target).includes("Absolute Batman 13"));

    const requests: string[] = [];
    const rss = (items: string[]) =>
      `<rss><channel><title>GetComics</title>${items.join("")}</channel></rss>`;
    const item = (title: string, slug: string) =>
      `<item><title>${title}</title><link>https://getcomics.org/dc/${slug}/</link>` +
      `<description>Size : 45 MB</description></item>`;
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("feed") === "rss2") {
        const q = url.searchParams.get("s") ?? "";
        if (q === "Absolute Batman 13")
          return new Response(rss([item("Absolute Batman #13 (2024)", "absolute-batman-13")]), {
            status: 200,
          });
        if (q === "Absolute Batman 25")
          return new Response(rss([item("Absolute Batman #25 (2026)", "absolute-batman-25")]), {
            status: 200,
          });
        return new Response(
          rss(Array.from({ length: 12 }, (_, index) => item(`Unrelated ${q} ${index}`, `u-${index}`))),
          { status: 200 },
        );
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      if (url.pathname === "/dc/absolute-batman-25")
        return new Response('<a href="https://pixeldrain.com/u/AbCd1234">mirror</a>', { status: 200 });
      if (url.pathname === "/dc/absolute-batman-13")
        return new Response('<a href="https://pixeldrain.com/u/AbCd1234">mirror</a>', { status: 200 });
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const later = await d.collect(
      "comic-unit-later",
      { data: absolute, season: 1, units: [1, 25], attempt: 0 },
      async () => true,
    );
    const listing = requests.filter((href) => new URL(href).pathname === "/");
    const queried = listing.map((href) => new URL(href).searchParams.get("s"));
    assert.ok(queried.includes("Absolute Batman 25"));
    assert.ok(listing.length <= 24, "listing cap exceeded");
    assert.ok(later.hits.some((hit) => hit.name === "Absolute Batman #25 (2026)"));
    requests.length = 0;
    const rotated = await d.collect(
      "comic-unit-rotated",
      { data: absolute, season: 1, units, attempt: 2 },
      async () => true,
    );
    const rotatedQueries = requests
      .filter((href) => new URL(href).pathname === "/")
      .map((href) => new URL(href).searchParams.get("s"));
    assert.ok(rotatedQueries.includes("Absolute Batman 13"));
    assert.ok(rotated.hits.some((hit) => hit.name === "Absolute Batman #13 (2024)"));
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("noisy comic searches stop variant churn and still discover a real listing", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title: Title = {
      id: "comic:300-1998",
      name: "300",
      year: 1998,
      kind: "comic",
      aliases: ["300 Frank Miller", "Frank Miller 300"],
      finished: true,
      released: 5,
    };
    const feed = (items: Array<{ title: string; slug: string }>) =>
      `<rss><channel><title>GetComics</title>${items
        .map(
          (item) =>
            `<item><title>${item.title}</title><link>https://getcomics.org/dc/${item.slug}/</link>` +
            `<description>Size : 45 MB</description></item>`,
        )
        .join("")}</channel></rss>`;
    const noise = (query: string, count = 100) =>
      Array.from({ length: count }, (_, index) => ({
        title:
          index % 2
            ? `Udemy 300 Course Lesson ${index} (2024)`
            : `X-Men 300 Tales ${index} (2024)`,
        slug: `noise-${query.replace(/[^a-z0-9]+/gi, "-")}-${index}`,
      }));
    const requests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname !== "/") throw Error("UNEXPECTED_URL " + url.href);
      const q = url.searchParams.get("s") ?? "";
      requests.push(q);
      if (url.searchParams.get("feed") !== "rss2")
        return new Response("<html><body>no results</body></html>", { status: 200 });
      if (q === "300 Frank Miller")
        return new Response(
          feed([{ title: "300 #1 \u2013 5 (1998)", slug: "300" }]),
          { status: 200 },
        );
      return new Response(feed(noise(q)), { status: 200 });
    }) as typeof fetch);
    const target = {
      data: title,
      season: 1,
      units: [1, 2, 3, 4, 5],
      attempt: 0,
    };
    const result = await d.collect("comic-noise", target, async () => true);
    const listing = requests;
    assert.ok(listing.length <= 10, "request cap exceeded: " + listing.join(" | "));
    assert.ok(listing.includes("300 Frank Miller"));
    assert.ok(!listing.some((q) => /^(?:1998|#1|001|Complete)$/.test(q)), listing.join(" | "));
    assert.ok(!listing.some((q) => q === "300 1998 1"), listing.join(" | "));
    assert.ok(
      result.hits.some((hit) => hit.provider === "getcomics" && hit.name === "300 #1 \u2013 5 (1998)"),
    );
    const ranked = decide(target, result.hits);
    const real = ranked.find((verdict) => verdict.hit.name === "300 #1 \u2013 5 (1998)");
    assert.ok(real);
    assert.equal(real.outcome, "review");
    assert.equal(bookDecision(target, real).outcome, "review");
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("review anthology pack survives cache expiry and stays preferred for missing units", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title = series("Kagurabachi", 2023, "manga");
    const packs = [0, 1, 2, 3].map((index) => ({
      id: 9700 + index,
      hash: String(index + 1).repeat(40),
      name: `Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week ${48 + index} 2026`,
      unit: 141,
    }));
    const detailRequests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(anthologyRss(packs), { status: 200 });
        return new Response(anthologyRss([]), { status: 200 });
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      const pack = packs.find((entry) => url.pathname === "/view/" + entry.id);
      if (pack) {
        detailRequests.push(url.pathname);
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            `<li>Kagurabachi ${pack.unit}.cbz (7.1 MiB)</li></ul></div>`,
        );
      }
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const target = { data: title, season: 1, units: [141], mangaCollection: true };
    const first = await d.collect("review-pack-a", { ...target, attempt: 0 }, async () => true);
    const firstPacks = first.hits.filter(
      (hit) => hit.provider === "nyaa" && hit.files?.some((file) => /Kagurabachi 141\.cbz/.test(file)),
    );
    assert.equal(firstPacks.length, 2);
    assert.equal(detailRequests.length, 2);
    const persisted = firstPacks[0];
    assert.ok(persisted);
    mock.discoveries.push({
      release: { ...persisted, files: persisted.files },
      decision: { outcome: "review" },
      accepted: false,
      pack: false,
    });
    mock.cache.clear();
    const second = await d.collect("review-pack-a", { ...target, attempt: 1 }, async () => true);
    const kept = second.hits.find(
      (hit) => hit.provider === "nyaa" && hit.ref === persisted.ref,
    );
    assert.ok(kept?.files?.some((file) => /Kagurabachi 141\.cbz/.test(file)));
    assert.equal(
      detailRequests.filter((path) => path === persisted.ref).length,
      1,
      "review pack detail was re-fetched instead of rehydrated",
    );
    assert.equal(detailRequests.length, 4);
    const verdict = decide(target, second.hits).find((entry) => entry.hit.ref === persisted.ref);
    assert.ok(verdict);
    assert.deepEqual(verdict.units, [141]);
    const decision = bookDecision(target, verdict);
    assert.equal(decision.outcome, "review");
    assert.deepEqual(decision.units, [141]);
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("stored rejected weekly pack offers its missing chapter after cache expiry and all 17 packs rotate", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title = series("Kagurabachi", 2023, "manga");
    const packs = Array.from({ length: 17 }, (_, index) => ({
      id: 9800 + index,
      hash: (index + 1).toString(16).padStart(40, "0"),
      name: `Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week ${index + 1} 2026`,
      unit: index === 0 ? 141 : 100 + index,
    }));
    const detailRequests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(anthologyRss(packs), { status: 200 });
        return new Response(anthologyRss([]), { status: 200 });
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      const pack = packs.find((entry) => url.pathname === "/view/" + entry.id);
      if (pack) {
        detailRequests.push(url.pathname);
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            `<li>Kagurabachi ${pack.unit}.cbz (7.1 MiB)</li></ul></div>`,
        );
      }
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const target = { data: title, season: 1, units: [141], mangaCollection: true };
    const stored = {
      provider: "nyaa",
      ref: "/view/9800",
      name: packs[0].name,
      infoHash: packs[0].hash,
      seeds: 8,
      language: "en",
      files: ["Kagurabachi 141.cbz (7.1 MiB)"],
    };
    mock.discoveries.push({
      release: stored,
      decision: { outcome: "reject" },
      accepted: false,
      pack: false,
    });
    mock.cache.clear();
    let offered = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const result = await d.collect("stored-pack-17", { ...target, attempt }, async () => true);
      const kept = result.hits.find((hit) => hit.provider === "nyaa" && hit.ref === "/view/9800");
      assert.ok(kept?.files?.some((file) => /Kagurabachi 141\.cbz/.test(file)), `attempt ${attempt}`);
      const verdict = decide(target, result.hits).find((entry) => entry.hit.ref === "/view/9800");
      assert.ok(verdict);
      const decision = bookDecision(target, verdict);
      assert.equal(decision.outcome, "review");
      assert.deepEqual(decision.units, [141]);
      offered = true;
    }
    assert.ok(offered);
    assert.equal(
      detailRequests.filter((path) => path === "/view/9800").length,
      0,
      "stored pack detail was re-fetched instead of rehydrated",
    );
    for (const pack of packs.slice(1))
      assert.ok(detailRequests.includes("/view/" + pack.id), `missing ${pack.name}`);
    assert.equal(new Set(detailRequests).size, 16);
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("comic unit queries rotate by units actually searched", () => {
  const absolute = catalog.find((entry) => entry.id === "absolute");
  assert.ok(absolute);
  const units = Array.from({ length: 13 }, (_, index) => index + 1);
  const target = { data: absolute, season: 1, units };
  assert.deepEqual(
    comicUnitQueries({ ...target, searchedUnits: [1, 2, 3, 4, 5, 6] }),
    [7, 8, 9, 10, 11, 12].map((unit) => `Absolute Batman ${unit}`),
  );
  assert.deepEqual(comicUnitQueries({ ...target, searchedUnits: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }), [
    "Absolute Batman 13",
  ]);
  assert.deepEqual(
    comicUnitQueries({ ...target, searchedUnits: units }),
    [1, 2, 3, 4, 5, 6].map((unit) => `Absolute Batman ${unit}`),
  );
});

test("new search gets a full first attempt while stale retries cannot spend its reserve", async () => {
  const mock = fakeDiscoveryState({ activeTitles: 22 });
  const d = new Discovery(mock.state as never, (async () => new Response("[]", { status: 200 })) as typeof fetch);
  for (let index = 0; index < 30; index++)
    await d.fetchPage("fair-request", "getcomics-rss", `https://getcomics.org/?s=fair${index}`, () => []);
  await assert.rejects(
    d.fetchPage("fair-request", "getcomics-rss", "https://getcomics.org/?s=over", () => []),
    /BUDGET/,
  );
  const budgets = mock.calls.filter((call) => call.sql.startsWith("insert into acquisition_budget"));
  assert.equal(budgets.length, 31);
  assert.ok(budgets.every((call) => call.params?.[2] === 30));
  const shared = mock.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.ok(shared.length > 0);
  assert.ok(shared.every((call) => call.params?.[1] === 90));

  const old = fakeDiscoveryState({
    activeTitles: 22,
    searchAttempt: 1,
    pendingFirstAttempts: 1,
  });
  const stale = new Discovery(old.state as never, (async () => new Response("[]", { status: 200 })) as typeof fetch);
  for (let index = 0; index < 4; index++)
    await stale.fetchPage("stale-request", "getcomics-rss", `https://getcomics.org/?s=stale${index}`, () => []);
  await assert.rejects(
    stale.fetchPage("stale-request", "getcomics-rss", "https://getcomics.org/?s=stale-over", () => []),
    /BUDGET/,
  );
  const staleBudgets = old.calls.filter((call) => call.sql.startsWith("insert into acquisition_budget"));
  assert.ok(staleBudgets.every((call) => call.params?.[2] === 4));
  const staleShared = old.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.ok(
    staleShared
      .filter((call) => String(call.params?.[0]).endsWith(":repeat"))
      .every((call) => call.params?.[1] === 90),
  );
  assert.ok(
    staleShared
      .filter((call) => call.params?.[0] === "getcomics")
      .every((call) => call.params?.[1] === 90),
  );
});

test("limited comic pass does not skip unsearched units on the next pass", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const absolute = catalog.find((entry) => entry.id === "absolute");
    assert.ok(absolute);
    const units = Array.from({ length: 13 }, (_, index) => index + 1);
    const requests: string[] = [];
    const mock = fakeDiscoveryState({ budgetAfter: 2 });
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("feed") === "rss2")
        return new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 });
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const target = { data: absolute, season: 1, units, attempt: 0 };
    await d.collect("limited-pass", target, async () => true);
    const firstQueries = requests
      .filter((href) => new URL(href).pathname === "/")
      .map((href) => new URL(href).searchParams.get("s"));
    assert.ok(firstQueries.length > 0);
    assert.ok(!firstQueries.some((q) => /^Absolute Batman \d+$/.test(q ?? "")));
    mock.resetBudget();
    requests.length = 0;
    await d.collect("limited-pass", { ...target, attempt: 1 }, async () => true);
    const secondQueries = requests
      .filter((href) => new URL(href).pathname === "/")
      .map((href) => new URL(href).searchParams.get("s"));
    assert.deepEqual(secondQueries, ["Absolute Batman 1", "Absolute Batman 2"]);
    mock.resetBudget();
    requests.length = 0;
    await d.collect("limited-pass", { ...target, attempt: 2 }, async () => true);
    const thirdQueries = requests
      .filter((href) => new URL(href).pathname === "/")
      .map((href) => new URL(href).searchParams.get("s"));
    assert.deepEqual(thirdQueries, ["Absolute Batman 3", "Absolute Batman 4"]);
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("manga title queries run before anthology queries under a tight budget", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title: Title = {
      id: "mangabaka:12030",
      name: "BLAME!",
      year: 1997,
      kind: "manga",
      aliases: [],
      finished: true,
      released: 66,
    };
    const requests: string[] = [];
    const mock = fakeDiscoveryState({ budgetAfter: 2 });
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "BLAME! c001")
          return new Response(
            "<rss><channel><title>Nyaa - Home</title>" +
              '<item><title>BLAME! c001 (v01) [Habanero Scans].zip</title>' +
              '<guid isPermaLink="true">https://nyaa.si/view/816807</guid>' +
              "<link>https://nyaa.si/download/816807.torrent</link>" +
              `<nyaa:infoHash>${"a".repeat(40)}</nyaa:infoHash>` +
              "<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>61.0 MiB</nyaa:size>" +
              "<nyaa:seeders>0</nyaa:seeders></item></channel></rss>",
            { status: 200 },
          );
        return new Response("<rss><channel><title>Nyaa - Home</title></channel></rss>", {
          status: 200,
        });
      }
      return new Response("<html><body>No results</body></html>", { status: 200 });
    }) as typeof fetch);
    await d.collect(
      "blame-tight-budget",
      {
        data: title,
        season: 1,
        units: Array.from({ length: 66 }, (_, index) => index + 1),
        mangaCollection: true,
      },
      async () => true,
    );
    const queriesSent = requests
      .filter((href) => new URL(href).pathname === "/")
      .map((href) => new URL(href).searchParams.get("q"));
    assert.ok(queriesSent.length > 0);
    assert.equal(queriesSent[0], "BLAME!");
    assert.ok(!queriesSent.slice(0, 2).some((q) => /Weekly Viz|MangaPlus|ShonenJump/.test(q ?? "")));
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("typed comic intakes share the daily budget fairly with first searches, oldest first", async () => {
  const mock = fakeDiscoveryState({
    activeTitles: 1,
    pendingFirstAttempts: 3,
    pendingIntakes: 12,
    pendingOlder: 2,
  });
  const d = new Discovery(mock.state as never, (async () => new Response("[]", { status: 200 })) as typeof fetch);
  for (let index = 0; index < 6; index++)
    await d.fetchPage(
      { comicIntake: 77 },
      "getcomics-rss",
      `https://getcomics.org/?s=intake${index}`,
      () => [],
    );
  await assert.rejects(
    d.fetchPage(
      { comicIntake: 77 },
      "getcomics-rss",
      "https://getcomics.org/?s=intake-over",
      () => [],
    ),
    /BUDGET/,
  );
  const intakeBudgets = mock.calls.filter((call) =>
    call.sql.startsWith("insert into comic_intake_budget"),
  );
  assert.ok(intakeBudgets.length > 0);
  assert.ok(intakeBudgets.every((call) => call.params?.[2] === 6));
  const shared = mock.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.ok(shared.length > 0);
  // 15 new-work items share 90 as 6 each; pools track usage under the daily cap.
  assert.ok(
    shared
      .filter((call) => String(call.params?.[0]).endsWith(":new"))
      .every((call) => call.params?.[1] === 90),
  );
  assert.ok(
    shared
      .filter((call) => call.params?.[0] === "getcomics")
      .every((call) => call.params?.[1] === 90),
  );
});

test("budget reserve counts only waiting work for the provider and keeps a repeat share", async () => {
  const empty = (async () =>
    new Response("<rss><channel><title>GetComics</title></channel></rss>", {
      status: 200,
    })) as typeof fetch;
  const nyaa = fakeDiscoveryState({
    activeTitles: 1,
    searchAttempt: 1,
    pendingRepeats: 1,
    pendingIntakes: 13,
    pendingFirstAttempts: 0,
  });
  await new Discovery(nyaa.state as never, empty).fetchPage(
    "y-repeat",
    "nyaa-rss",
    "https://nyaa.si/?page=rss&q=Y",
    () => [],
  );
  const nyaaShared = nyaa.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.deepEqual(
    nyaaShared.map((call) => call.params),
    [
      ["nyaa", 90],
      ["nyaa:repeat", 90],
    ],
  );
  // No new Nyaa work is waiting, so its unused share is lent to repeats.
  assert.equal(
    nyaa.calls.find((call) => call.sql.startsWith("insert into acquisition_budget"))?.params?.[2],
    90,
  );

  const comics = fakeDiscoveryState({
    activeTitles: 1,
    searchAttempt: 1,
    pendingRepeats: 1,
    pendingIntakes: 13,
    pendingFirstAttempts: 0,
  });
  await new Discovery(comics.state as never, empty).fetchPage(
    "y-repeat",
    "getcomics-rss",
    "https://getcomics.org/?s=Y",
    () => [],
  );
  const comicsShared = comics.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.deepEqual(
    comicsShared.map((call) => call.params),
    [
      ["getcomics", 90],
      ["getcomics:repeat", 90],
    ],
  );
  assert.equal(
    comics.calls.find((call) => call.sql.startsWith("insert into acquisition_budget"))?.params?.[2],
    30,
  );

  const intake = fakeDiscoveryState({
    activeTitles: 1,
    pendingIntakes: 13,
    pendingRepeats: 1,
    pendingFirstAttempts: 0,
  });
  await new Discovery(intake.state as never, empty).fetchPage(
    { comicIntake: 77 },
    "getcomics-rss",
    "https://getcomics.org/?s=Harbor",
    () => [],
  );
  const intakeShared = intake.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.deepEqual(
    intakeShared.map((call) => call.params),
    [
      ["getcomics", 90],
      ["getcomics:new", 90],
    ],
  );
  assert.equal(
    intake.calls.find((call) => call.sql.startsWith("insert into comic_intake_budget"))?.params?.[2],
    4,
  );
});

test("explicit retry counts as new work without bypassing per-request or daily limits", async () => {
  const retried = fakeDiscoveryState({
    activeTitles: 22,
    searchAttempt: 1,
    searchRetried: true,
    pendingFirstAttempts: 1,
    pendingRepeats: 0,
    pendingIntakes: 0,
  });
  const d = new Discovery(
    retried.state as never,
    (async () => new Response("<rss><channel></channel></rss>", { status: 200 })) as typeof fetch,
  );
  for (let index = 0; index < 30; index++)
    await d.fetchPage("retried", "getcomics-rss", `https://getcomics.org/?s=retry${index}`, () => []);
  await assert.rejects(
    d.fetchPage("retried", "getcomics-rss", "https://getcomics.org/?s=retry-over", () => []),
    /BUDGET/,
  );
  const budgets = retried.calls.filter((call) =>
    call.sql.startsWith("insert into acquisition_budget"),
  );
  assert.equal(budgets.length, 31);
  assert.ok(budgets.every((call) => call.params?.[2] === 30));
  const shared = retried.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.deepEqual(
    [...new Set(shared.map((call) => call.params?.[0]))],
    ["getcomics", "getcomics:new"],
  );
  assert.ok(
    shared
      .filter((call) => call.params?.[0] === "getcomics:new")
      .every((call) => call.params?.[1] === 90),
  );
});

test("repeat attempts keep a fair share while new work keeps its reserve", async () => {
  const empty = (async () =>
    new Response("<rss><channel></channel></rss>", { status: 200 })) as typeof fetch;
  for (const request of ["y-older", "y-newer"]) {
    const mock = fakeDiscoveryState({
      activeTitles: 2,
      searchAttempt: 1,
      pendingRepeats: 2,
      pendingIntakes: 13,
      pendingFirstAttempts: 0,
      pendingRepeatOlder: request === "y-newer" ? 1 : 0,
    });
    await new Discovery(mock.state as never, empty).fetchPage(
      request,
      "getcomics-rss",
      `https://getcomics.org/?s=${request}`,
      () => [],
    );
    assert.deepEqual(
      mock.calls
        .filter((call) => call.sql.startsWith("insert into discovery_shared_budget"))
        .map((call) => call.params),
      [
        ["getcomics", 90],
        ["getcomics:repeat", 90],
      ],
    );
    assert.equal(
      mock.calls.find((call) => call.sql.startsWith("insert into acquisition_budget"))?.params?.[2],
      15,
    );
  }
});

test("tonight's real day: 13 lookups, two Y repeats and 20 other repeats all get searches", async () => {
  const empty = (async () =>
    new Response("<rss><channel></channel></rss>", { status: 200 })) as typeof fetch;
  const mock = fakeDiscoveryState({
    activeTitles: 22,
    pendingIntakes: 13,
    pendingRepeats: 22,
    pendingFirstAttempts: 0,
    searchAttempt: 1,
  });
  const discovery = new Discovery(mock.state as never, empty);
  for (let index = 0; index < 13; index++) {
    for (let query = 0; query < 4; query++)
      await discovery.fetchPage(
        { comicIntake: index + 1 },
        "getcomics-rss",
        `https://getcomics.org/?s=lookup-${index}-${query}`,
        () => [],
      );
  }
  const repeats = ["y-older", "y-newer", ...Array.from({ length: 20 }, (_, i) => `repeat-${i}`)];
  for (const request of repeats)
    await discovery.fetchPage(
      request,
      "getcomics-rss",
      `https://getcomics.org/?s=${request}`,
      () => [],
    );
  const shared = mock.calls.filter((call) =>
    call.sql.startsWith("insert into discovery_shared_budget"),
  );
  assert.equal(shared.length, (13 * 4 + 22) * 2);
  assert.ok(shared.every((call) => call.params?.[1] === 90));
});

test("unused share is lent and a budget-share waiter succeeds after the share frees", async () => {
  const empty = (async () =>
    new Response("<rss><channel></channel></rss>", { status: 200 })) as typeof fetch;
  const options = {
    activeTitles: 22,
    searchAttempt: 1,
    pendingIntakes: 1,
    budgetWaitingIntakes: 5,
    pendingRepeats: 22,
    pendingFirstAttempts: 0,
    shared: { getcomics: 70, "getcomics:new": 30, "getcomics:repeat": 3 },
  };
  const mock = fakeDiscoveryState(options);
  const discovery = new Discovery(mock.state as never, empty);
  // Live-shaped: five lookups waiting on the old new-pool wall are counted,
  // so the remaining 20 slots split by need instead of stopping at 30/30.
  await discovery.fetchPage(
    { comicIntake: 9 },
    "getcomics-rss",
    "https://getcomics.org/?s=darth",
    () => [],
  );
  assert.equal(
    mock.calls.find((call) => call.sql.startsWith("insert into comic_intake_budget"))?.params?.[2],
    8,
  );
  assert.equal(
    [...mock.calls].reverse().find((call) => call.sql.startsWith("insert into discovery_shared_budget"))
      ?.params?.[1],
    90,
  );

  const blocked = fakeDiscoveryState({
    activeTitles: 22,
    searchAttempt: 1,
    pendingIntakes: 1,
    pendingRepeats: 22,
    pendingFirstAttempts: 0,
    shared: { getcomics: 70, "getcomics:new": 30, "getcomics:repeat": 3 },
  });
  const waiting = new Discovery(blocked.state as never, empty);
  await assert.rejects(
    waiting.fetchPage(
      { comicIntake: 10 },
      "getcomics-rss",
      "https://getcomics.org/?s=blocked",
      () => [],
    ),
    /BUDGET_SHARE/,
  );
  // The repeat work is no longer runnable today; its unused share is lent.
  options.pendingRepeats = 0;
  const freed = fakeDiscoveryState({
    ...options,
    shared: { getcomics: 70, "getcomics:new": 30, "getcomics:repeat": 3 },
  });
  await new Discovery(freed.state as never, empty).fetchPage(
    { comicIntake: 10 },
    "getcomics-rss",
    "https://getcomics.org/?s=retry-same-day",
    () => [],
  );
  assert.equal(
    freed.calls.find((call) => call.sql.startsWith("insert into discovery_shared_budget"))?.params?.[1],
    90,
  );
});
test("manga chapter gaps trigger weekly anthology discovery for older missing chapters", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title: Title = {
      ...series("Kagurabachi", 2023, "manga"),
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    const packs = [
      {
        id: 2108511,
        hash: "a".repeat(40),
        name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
        unit: 121,
      },
      {
        id: 2175799,
        hash: "b".repeat(40),
        name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 42 2026",
        unit: 135,
      },
    ];
    const requests: string[] = [];
    const mock = fakeDiscoveryState();
    const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(anthologyRss(packs), { status: 200 });
        return new Response(anthologyRss([]), { status: 200 });
      }
      if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
      const pack = packs.find((entry) => url.pathname === "/view/" + entry.id);
      if (pack)
        return new Response(
          '<div class="torrent-file-list"><ul>' +
            `<li>Kagurabachi ${pack.unit} (2026) (Digital) (Rillant).cbz (7.1 MiB)</li>` +
            "<li>Other Series " + pack.unit + ".cbz (7.0 MiB)</li></ul></div>",
          { status: 200 },
        );
      throw Error("UNEXPECTED_URL " + url.href);
    }) as typeof fetch);
    const target = { data: title, season: 1, units: [121, 135], attempt: 0 };
    const result = await d.collect("gap-anthology", target, async () => true);
    const queries = requests
      .filter((href) => new URL(href).pathname === "/")
      .map((href) => new URL(href).searchParams.get("q"));
    assert.ok(queries.includes("Kagurabachi"));
    assert.ok(queries.includes("Weekly Viz"), "older chapter gap must enqueue anthology queries");
    for (const pack of packs) {
      const hit = result.hits.find((entry) => entry.provider === "nyaa" && entry.ref === "/view/" + pack.id);
      assert.ok(hit);
      assert.ok(hit.files?.some((file) => file.includes(`Kagurabachi ${pack.unit} (2026)`)));
      const [verdict] = decide(target, [hit]);
      const offer = bookOffer(target, hit, verdict);
      assert.ok(offer, String(pack.id));
      assert.equal(offer.unit, pack.unit);
      assert.equal(offer.plan.complete, true);
      assert.equal(offer.plan.file, `Kagurabachi ${pack.unit} (2026) (Digital) (Rillant).cbz`);
    }
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("anthology gap discovery stays within strict Nyaa daily and shared budget caps", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title: Title = {
      ...series("Kagurabachi", 2023, "manga"),
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    for (const { options, cap } of [
      { options: { budgetAfter: 6 }, cap: 6 },
      { options: { sharedBudget: 5 }, cap: 5 },
    ]) {
      const requests: string[] = [];
      const mock = fakeDiscoveryState(options);
      const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        requests.push(url.href);
        if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
          if (url.searchParams.get("q") === "Weekly Viz")
            return new Response(
              anthologyRss([
                {
                  id: 2108511,
                  hash: "a".repeat(40),
                  name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
                },
              ]),
              { status: 200 },
            );
          return new Response(anthologyRss([]), { status: 200 });
        }
        if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
        if (url.pathname === "/view/2108511")
          return new Response(
            '<div class="torrent-file-list"><ul><li>Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)</li></ul></div>',
            { status: 200 },
          );
        throw Error("UNEXPECTED_URL " + url.href);
      }) as typeof fetch);
      const result = await d.collect(
        "gap-budget-" + cap,
        { data: title, season: 1, units: [121, 135], attempt: 0 },
        async () => true,
      );
      const queried = requests
        .filter((href) => new URL(href).pathname === "/")
        .map((href) => new URL(href).searchParams.get("q"));
      assert.ok(queried.includes("Kagurabachi"));
      assert.ok(queried.includes("Weekly Viz"));
      assert.ok(requests.length <= cap, `HTTP requests ${requests.length} exceeded cap ${cap}`);
      assert.ok(result.notes.some((note) => /BUDGET/.test(note)), "budget stop recorded");
    }
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("tight fair-share caps reach exact unit query, Weekly Viz listing and detail", async () => {
  const previousProwlarr = process.env.PROWLARR_KEY;
  delete process.env.PROWLARR_KEY;
  try {
    const title: Title = {
      ...series("Kagurabachi", 2023, "manga"),
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    for (const { units, cap } of [
      { units: [121, 135], cap: 4 },
      { units: [121, 122, 123, 124, 125, 126, 127], cap: 6 },
    ]) {
      const requests: string[] = [];
      const mock = fakeDiscoveryState({ budgetAfter: cap });
      const packId = 2190000 + cap;
      const d = new Discovery(mock.state as never, (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        requests.push(url.href);
        if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
        if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
          if (url.searchParams.get("q") === "Weekly Viz")
            return new Response(
              anthologyRss([
                {
                  id: packId,
                  hash: String(cap).repeat(40),
                  name: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
                },
              ]),
              { status: 200 },
            );
          return new Response(anthologyRss([]), { status: 200 });
        }
        if (url.pathname === "/")
          return new Response("<html><body>No results</body></html>", { status: 200 });
        if (url.pathname === "/view/" + packId)
          return new Response(
            '<div class="torrent-file-list"><ul><li>Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)</li></ul></div>',
            { status: 200 },
          );
        throw Error("UNEXPECTED_URL " + url.href);
      }) as typeof fetch);
      const target = { data: title, season: 1, units, mangaCollection: true, attempt: 0 };
      const result = await d.collect("tight-share-" + cap, target, async () => true);
      const queried = requests
        .filter((href) => new URL(href).pathname === "/")
        .map((href) => new URL(href).searchParams.get("q"));
      assert.ok(queried.includes("Kagurabachi 121"), "missing unit query: " + queried.join(","));
      assert.ok(queried.includes("Weekly Viz"), "missing Weekly Viz: " + queried.join(","));
      assert.ok(requests.length <= cap, `HTTP requests ${requests.length} exceeded cap ${cap}`);
      const pack = result.hits.find(
        (entry) => entry.provider === "nyaa" && entry.ref === "/view/" + packId,
      );
      assert.ok(pack);
      assert.ok(pack.files?.some((file) => file.includes("Kagurabachi 121 (2026)")));
      const [verdict] = decide(target, [pack]);
      const offer = bookOffer(target, pack, verdict);
      assert.ok(offer);
      assert.equal(offer.unit, 121);
      assert.equal(offer.plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
    }
  } finally {
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});

test("language gate rejects RAW metadata tokens but keeps legitimate Raw Hero title", () => {
  for (const value of [
    "Kagurabachi_121_(2026)_JP_RAW.cbz",
    "Kagurabachi 121 (2026) [JP_RAW].cbz",
    "Raw",
    "(RAW)",
    "[RAW]",
    "Kagurabachi 121 RAW.cbz",
    "Kagurabachi 121 (2026) JP.cbz",
    "Kagurabachi 121 (2026) RAW Rillant.cbz",
    "Kagurabachi 121 (2026) - RAW - Rillant.cbz",
    "Kagurabachi 121 (2026) RAW 1080p.cbz",
    "Kagurabachi 121 (2026) RAW v2.cbz",
    "Kagurabachi 121 (2026) RAW Web.cbz",
    "Kagurabachi.121.RAW.cbz",
    "RAW/Kagurabachi 121 (2026) (Digital).cbz",
    "JP/Kagurabachi 121 (2026) (Digital).cbz",
    "RAW!Kagurabachi 121 (2026) (Digital).cbz",
    "RAW#1 Kagurabachi 121.cbz",
    "Kagurabachi JP 121.cbz",
    "Kagurabachi_Raw_121.cbz",
    "Kagurabachi 121 (2026) (Rillant) JA 1080p.cbz",
    "Raw (Rillant).cbz",
    "Raw Rillant.cbz",
    "[JP] BLAME! Master Edition v01-v06 (Complete)",
    "RAW Kagurabachi/Kagurabachi 121 (2026) (Digital).cbz",
    "PT/Kagurabachi 121 (2026) (Digital).cbz",
    "PT-BR/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) PT-BR.cbz",
    "【RAW】 BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    "PT BR/Kagurabachi 121 (2026) (Digital).cbz",
    "ES LATAM/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp-Rillant",
    "Jp-Rillant Kagurabachi 121 (2026).cbz",
    "Chainsaw Man 121 (2018) [Japan].cbz",
    "Chainsaw Man 121 (2018) [Japan Rillant].cbz",
    "Japan/Kagurabachi 121 (2026).cbz",
    "Japanese/Kagurabachi 121 (2026).cbz",
    "Chainsaw Man Jp.cbz",
    "Chainsaw Man Es.cbz",
    "Chainsaw Man Pt.cbz",
    "Chainsaw Man JP 121.cbz",
    "Chainsaw Man JP Rillant 121.cbz",
    "Kagurabachi 121 (2026) AR.cbz",
    "Kagurabachi 121 (2026) [AR].cbz",
    "Kagurabachi 121 (2026) (Digital) (Arabic).cbz",
    "Kagurabachi 121 (2026) (Digital) (عربي).cbz",
    "Kagurabachi 121 (2026) Japan.cbz",
    "Kagurabachi 121 (2026) JAP.cbz",
    "Kagurabachi 121 (2026) PTBR.cbz",
    "Kagurabachi 121 (2026) ESP.cbz",
    "Kagurabachi 121 (2026) FRA.cbz",
    "Kagurabachi 121 (2026) GER.cbz",
    "Kagurabachi 121 (2026) ITA.cbz",
    "Kagurabachi 121 (2026) RUS.cbz",
    "Kagurabachi 121 (2026) KOR.cbz",
    "Kagurabachi 121 (2026) CHI.cbz",
    "Kagurabachi 121 (2026) [ITA].cbz",
    "Kagurabachi 121 (2026) [CHS].cbz",
    "Kagurabachi 121 (2026) [CHT].cbz",
    "Kagurabachi 121 (2026) [POR].cbz",
    "Kagurabachi 121 (2026) [SPA].cbz",
    "ESLATAM/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) [日本語].cbz",
    "Kagurabachi 121 (2026) (Digital) [ไทย].cbz",
    "Kagurabachi 121 (2026) (Digital) [Русский].cbz",
    "Kagurabachi 121 (2026) (Digital) [हिन्दी].cbz",
    "Kagurabachi 121 (2026) [TH].cbz",
    "Kagurabachi 121 (2026) [VI].cbz",
    "Kagurabachi 121 (2026) [PL].cbz",
    "Kagurabachi 121 (2026) [NL].cbz",
    "Kagurabachi 121 (2026) [Brazil].cbz",
    "Kagurabachi 121 (2026) (Spain).cbz",
    "Kagurabachi 121 (2026) [Spanisch].cbz",
    "Kagurabachi 121 (2026) (Japonesa).cbz",
    "Kagurabachi 121 (2026) (Digital) [J\uFE0FP].cbz",
    "Thai/Kagurabachi 121 (2026) (Digital).cbz",
    "France/Kagurabachi 121 (2026) (Digital).cbz",
    "Русский/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp.Vol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp.v1/Kagurabachi 121 (2026) (Digital).cbz",
    "Es.Vol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Es.v1/Kagurabachi 121 (2026) (Digital).cbz",
    "JpVol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "EsVol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "JpV01/Kagurabachi 121 (2026) (Digital).cbz",
    "EsTomo01/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi_c121_Spanish.cbz",
    "Espanol_LATAM/Kagurabachi 121 (2026) (Digital).cbz",
    "Español_Scan/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi c121 (2026) [Spanish_Scan].cbz",
    "Omake/Kagurabachi 121 (2026) (Digital).cbz",
    "Variant/Kagurabachi 121 (2026) (Digital).cbz",
    "Variants/Kagurabachi 121 (2026) (Digital).cbz",
    "Tome 1/Kagurabachi 121 (2026) (Digital).cbz",
    "Omnibus/Kagurabachi 121 (2026) (Digital).cbz",
    "SpanishScan/Kagurabachi 121 (2026) (Digital).cbz",
    "EspanolScan/Kagurabachi 121 (2026) (Digital).cbz",
    "FrenchScan/Kagurabachi 121 (2026) (Digital).cbz",
    "Non_English/Kagurabachi 121 (2026) (Digital).cbz",
    "FrTome01/Kagurabachi 121 (2026) (Digital).cbz",
    "DeBand01/Kagurabachi 121 (2026) (Digital).cbz",
    ".JpVol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) Non_English.cbz",
    "Kagurabachi 121 (2026) - Spanish.cbz",
    "Kagurabachi 121 (2026) - Español Scan.cbz",
    "Kagurabachi 121 (2026) - Non_English.cbz",
    "Kagurabachi 121 (2026): Non_English.cbz",
    "Kagurabachi 121 (2026) -_ Non_English.cbz",
    "Kagurabachi 121 (2026) - Non-English.cbz",
    "Kagurabachi 121 (2026) - Multi_Language.cbz",
    "Kagurabachi 121 (2026): Multi Language.cbz",
    "Kagurabachi 121 (2026) - Spanish by Rillant.cbz",
    "Kagurabachi 121 (2026) - Español by Rillant.cbz",
    "Kagurabachi 121 (2026) - By Rillant Spanish.cbz",
    "Kagurabachi 121 (2026) - Translated by Rillant Spanish.cbz",
    "Kagurabachi 121 (2026) - Spanish The Sun.cbz",
    "Kagurabachi 121 (2026) - Spanish v2.cbz",
    "Kagurabachi 121 (2026) - Spanish HQ.cbz",
    "Kagurabachi 121 (2026): Spanish v2.cbz",
    "Kagurabachi 121 (2026) – Non–English.cbz",
    "Kagurabachi 121 (2026) Non–English.cbz",
    "Kagurabachi 121 (2026) Non—English.cbz",
    "Kagurabachi 121 (2026) [Latino].cbz",
    "Kagurabachi 121 (2026) [Tibetan].cbz",
    "Kagurabachi 121 (2026) [CHN].cbz",
    "Kagurabachi 121 (2026) [BRA].cbz",
    "Kagurabachi 121 (2026) [ZHO].cbz",
    "SpanishScanlations/Kagurabachi 121 (2026) (Digital).cbz",
    "Non–English/Kagurabachi 121 (2026) (Digital).cbz",
    "Magyar/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) - The Sun - Spanish.cbz",
    "Kagurabachi 121 (2026) - The Sun Spanish.cbz",
    "Kagurabachi 121 (2026) - Scan by Spanish Team.cbz",
    "Kagurabachi 121 (2026) - The Sun - es.cbz",
    "Kagurabachi 121 (2026) - The Sun - fr.cbz",
    "Kagurabachi 121 (2026) - The Sun - jp.cbz",
    "Kagurabachi 121 (2026) - The Sun - de.cbz",
    "Kagurabachi 121 (2026) - The Sun - spa.cbz",
    "Kagurabachi 121 (2026) - The Sun - es HD.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p BluRay.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p HDTV.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p HDTVRip.cbz",
    "Kagurabachi 121 (2026) - The Sun - es DDP5.1 TrueHD Atmos AV1.cbz",
    "Kagurabachi 121 (2026) - The Sun - pt 1080p.cbz",
    "Kagurabachi 121 (2026) - it 1080p.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p Blu-Ray.cbz",
    "Kagurabachi 121 (2026) - The Sun - fr 1080p x264.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 720p WEB-DL.cbz",
    "Kagurabachi 121 (2026) - The Sun - afr.cbz",
    "Kagurabachi 121 (2026) - The Sun - amh.cbz",
    "Kagurabachi 121 (2026) - The Sun - zul.cbz",
    "Kagurabachi 121 (2026) - The Sun - xho.cbz",
    "Kagurabachi 121 (2026) - The Sun - yid.cbz",
    "Kagurabachi 121 (2026) - The Sun - ltz.cbz",
    "Kagurabachi 121 (2026) - The Sun - swa.cbz",
    "Kagurabachi 121 (2026) - The Sun - Chichewa.cbz",
    "Kagurabachi 121 (2026) - The Sun - Oromo.cbz",
    "Kagurabachi 121 (2026) - The Sun - es-419.cbz",
    "Kagurabachi 121 (2026) - Nail Polish - es-419.cbz",
    "Kagurabachi 121 (2026) - Made in Japan - es HD.cbz",
    "Kagurabachi 121 (2026) - The Sun in Spanish.cbz",
    "Kagurabachi 121 (2026) - Spanish Rillant.cbz",
    "Kagurabachi 121 (2026) - French Danke.cbz",
    "Kagurabachi 121 (2026) [VF].cbz",
    "Kagurabachi 121 (2026) [Indo].cbz",
    "Kagurabachi 121 (2026) [afr].cbz",
    "Kagurabachi 121 (2026) [Chichewa].cbz",
    "Kagurabachi 121 (2026) [Oromo].cbz",
    "Kagurabachi 121 (2026) [Version Japonaise].cbz",
    "Kagurabachi 121 (2026) [Latinoamérica].cbz",
    "Kagurabachi 121 (2026) [Französisch].cbz",
    "Kagurabachi 121 (2026) [Giapponese].cbz",
    "Kagurabachi 121 (2026) [Japanisch].cbz",
    "Kagurabachi 121 (2026) [Chinesisch].cbz",
    "Kagurabachi 121 (2026) [Russisch].cbz",
    "Kagurabachi 121 (2026) [Polnisch].cbz",
    "Kagurabachi 121 (2026) [Türkisch].cbz",
    "Kagurabachi 121 (2026) [Version Russe].cbz",
    "Kagurabachi 121 (2026) [Version Chinoise].cbz",
    "Kagurabachi 121 (2026) [Version Coréen].cbz",
    "Kagurabachi 121 (2026) [Version Vietnamien].cbz",
    "Kagurabachi 121 (2026) [Version Turc].cbz",
    "Kagurabachi 121 (2026) [Version Polonais].cbz",
    "Kagurabachi 121 (2026) [VOSTFR].cbz",
    "Kagurabachi 121 (2026) [Magyar].cbz",
    "Kagurabachi 121 (2026) [Espagnol].cbz",
    "Kagurabachi 121 (2026) (Version Espagnole).cbz",
    "Kagurabachi 121 (2026) [Française].cbz",
    "Kagurabachi 121 (2026) [Italienne].cbz",
    "Kagurabachi 121 (2026) [Melayu].cbz",
    "Kagurabachi 121 (2026) [Català].cbz",
    "Kagurabachi 121 (2026) [ꜱᴘᴀɴɪꜱʜ].cbz",
    "Kagurabachi 121 (2026) [ɢᴇʀᴍᴀɴ].cbz",
    "Kagurabachi 121 (2026) [ᴘᴏʟɪꜱʜ].cbz",
    "Illustration Book/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) [Čeština].cbz",
    "Kagurabachi 121 (2026) [Română].cbz",
    "Kagurabachi 121 (2026) [Srpski].cbz",
    "Kagurabachi 121 (2026) [Lietuvių].cbz",
    "Kagurabachi 121 (2026) [Farsi].cbz",
    "Kagurabachi 121 (2026) [Mandarin].cbz",
    "Kagurabachi 121 (2026) [Cantonese].cbz",
    "Kagurabachi 121 (2026) [Tiếng Việt].cbz",
    "Kagurabachi 121 (2026) [Non_English].cbz",
    "Kagurabachi 121 (2026) [Francês].cbz",
    "Kagurabachi 121 (2026) [Espanhol].cbz",
    "Kagurabachi 121 (2026) [Alemão].cbz",
    "Kagurabachi 121 (2026) [LATAM].cbz",
    "Kagurabachi 121 (2026) (Malayalam).cbz",
    "Kagurabachi 121 (2026) (Kannada).cbz",
    "Kagurabachi 121 (2026) (Marathi).cbz",
    "Kagurabachi 121 (2026) (Punjabi).cbz",
    "Kagurabachi 121 (2026) (Gujarati).cbz",
    "Kagurabachi 121 (2026) [THA].cbz",
    "Kagurabachi 121 (2026) [Arab].cbz",
    "Kagurabachi 121 (2026) (Italiana).cbz",
    "Kagurabachi 121 (2026) (Deutsche).cbz",
    "Kagurabachi 121 (2026) (Francés).cbz",
    "Kagurabachi 121 (2026) (Digital) (Japonês).cbz",
    "Kagurabachi 121 (2026) (Japonés).cbz",
    "Kagurabachi 121 (2026) Japones.cbz",
    "Kagurabachi 121 (2026) (Digital) R\u200bAW.cbz",
    "Kagurabachi 121 (2026) [R\u200bAW].cbz",
    "Kagurabachi 121 (2026) (Digital) [J\u200bP].cbz",
    "Kagurabachi 121 (2026) (Digital) R\u00adAW.cbz",
    "Kagurabachi 121 (2026) (Digital) RA\u200cW.cbz",
    "Jp-Vol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp v1/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp vol 1/Kagurabachi 121 (2026) (Digital).cbz",
    "Es vol 1/Kagurabachi 121 (2026) (Digital).cbz",
    "【ＲＡＷ】 Whole Ledger Master Edition v01-v03 (Complete)",
    "[ＲＡＷ] Whole Ledger Master Edition v01-v03 (Complete)",
    "[AR] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Arabic] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Japan] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Japonesa] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Brazil] Whole Ledger Master Edition v01-v03 (Complete)",
    "(Spain) Whole Ledger Master Edition v01-v03 (Complete)",
    "[Spanisch] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ไทย] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Русский] Whole Ledger Master Edition v01-v03 (Complete)",
    "[हिन्दी] Whole Ledger Master Edition v01-v03 (Complete)",
    "[J\uFE0FP] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Non_English] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Francês] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Espanhol] Whole Ledger Master Edition v01-v03 (Complete)",
    "[LATAM] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Farsi] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Mandarin] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Cantonese] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Tiếng Việt] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Latino] Whole Ledger Master Edition v01-v03 (Complete)",
    "[VF] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Indo] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Version Japonaise] Whole Ledger Master Edition v01-v03 (Complete)",
    "(Version Japonaise) Whole Ledger Master Edition v01-v03 (Complete)",
    "[Latinoamérica] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Französisch] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Giapponese] Whole Ledger Master Edition v01-v03 (Complete)",
    "[VOSTFR] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Magyar] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Espagnol] Whole Ledger Master Edition v01-v03 (Complete)",
    "(Version Espagnole) Whole Ledger Master Edition v01-v03 (Complete)",
    "[Française] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Italienne] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Melayu] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Català] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ꜱᴘᴀɴɪꜱʜ] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ɢᴇʀᴍᴀɴ] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ᴘᴏʟɪꜱʜ] Whole Ledger Master Edition v01-v03 (Complete)",
    "Illustration Book/Whole Ledger Master Edition v01-v03 (Complete)",
    "[Čeština] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Română] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Srpski] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Lietuvių] Whole Ledger Master Edition v01-v03 (Complete)",
    "Magyar/Whole Ledger Master Edition v01-v03 (Complete)",
    "[Tibetan] Whole Ledger Master Edition v01-v03 (Complete)",
    "[CHN] Whole Ledger Master Edition v01-v03 (Complete)",
    "[BRA] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ZHO] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Non–English] Whole Ledger Master Edition v01-v03 (Complete)",
    "Jp.Vol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "JpVol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "Omake/Whole Ledger Master Edition v01-v03 (Complete)",
    "Non_English/Whole Ledger Master Edition v01-v03 (Complete)",
    "Non–English/Whole Ledger Master Edition v01-v03 (Complete)",
    "Variant/Whole Ledger Master Edition v01-v03 (Complete)",
    "Tome 1/Whole Ledger Master Edition v01-v03 (Complete)",
    "Omnibus/Whole Ledger Master Edition v01-v03 (Complete)",
    "SpanishScan/Whole Ledger Master Edition v01-v03 (Complete)",
    "SpanishScanlations/Whole Ledger Master Edition v01-v03 (Complete)",
    "FrTome01/Whole Ledger Master Edition v01-v03 (Complete)",
    "DeBand01/Whole Ledger Master Edition v01-v03 (Complete)",
    ".JpVol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "Whole Ledger Master Edition v01-v03 (Complete) (AR)",
    "Whole Ledger Master Edition v01-v03 (Complete) (Italiana)",
    "Whole Ledger Master Edition v01-v03 (Complete) (Deutsche)",
    "Kagurabachi 121 (2026) Master Edition ES.cbz",
    "Kagurabachi 121 (2026) Deluxe Edition FR.cbz",
    "Kagurabachi 121 (2026) Official Release JP.cbz",
    "Kagurabachi 121 (2026) [JP Rillant].cbz",
    "Kagurabachi 121 (2026) [JP-Rillant].cbz",
    "Kagurabachi 121 (2026) [RAW Rillant].cbz",
    "Kagurabachi 121 (2026) [Raw Rillant].cbz",
    "Kagurabachi 121 (2026) [Jp Rillant].cbz",
    "Chainsaw Man 121 (2018) [RAW RILLANT].cbz",
    "Chainsaw Man 121 (2018) [Viz Media JP].cbz",
    "Chainsaw Man 121 [Chainsaw Man 121 JP]",
    "[JP Rillant] BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    "Jp Rillant/Kagurabachi 121 (2026).cbz",
    "raw manga/Kagurabachi 121 (2026).cbz",
    "raw-rillant/Kagurabachi 121 (2026).cbz",
    "es latam/Kagurabachi 121 (2026).cbz",
    "pt-br/Kagurabachi 121 (2026).cbz",
  ])
    assert.equal(wrongLanguage(value), true, value);
  for (const value of [
    "Raw Hero",
    "Raw Hero.cbz",
    "Raw Hero v01 (2023) (Digital) (Yen Press)",
    "Raw Hero v01 (2023) (Digital) (Yen Press).cbz",
    "(RAW HERO)",
    "(RAW HERO) v01.cbz",
    "Raw Hero/Raw Hero v01 (2023) (Digital) (Yen Press).cbz",
    "RAW HERO",
    "Raw_Hero_v01",
    "The_Raw_Hero",
    "Oshi no Ko v01 (2023) (Digital) (Yen Press)",
    "Oshi no Ko v01 (2023) (Digital) (Yen Press).cbz",
    "Oshi no Ko 121 (2023) (Digital) (Rillant).cbz",
    "Oshi no Ko (2023).cbz",
    "Oshi no Ko Vol 1 (2023) (Digital).cbz",
    "Oshi no Ko Volume 1.cbz",
    "Oshi no Ko Chapter 121.cbz",
    "Oshi no Ko (Digital) v01.cbz",
    "Oshi no Ko - v01 (2023) (Digital) (Yen Press).cbz",
    "Oshi no Ko - Vol 1.cbz",
    "[Oshi no Ko] v01 (2023) (Digital).cbz",
    "It Seems the Hero Is Dead v01 (2023) (Digital).cbz",
    "It Seems the Hero Is Dead v01",
    "It Seems the Hero Is Dead v01.cbz",
    "It Seems the Hero Is Dead/It Seems the Hero Is Dead v01.cbz",
    "It Seems the Hero Is Dead/It Seems the Hero Is Dead v01 (2023) (Digital).cbz",
    "[It Seems the Hero Is Dead] v01 (2023) (Digital).cbz",
    "Oshi no Ko.cbz",
    "Kagurabachi - Pt 1.cbz",
    "Kagurabachi Pt 1.cbz",
    "Ko v01 (2023) (Digital).cbz",
    "It 121 (2026) (Digital) (Rillant).cbz",
    "It c121 (2026) (Digital) (Rillant).cbz",
    "It v01 (2023) (Digital) (Rillant).cbz",
    "[Rillant] It 121 (2026) (Digital).cbz",
    "Oshi no Ko 121 (2026) - It Ends Here.cbz",
    "Raw Hero 121 (2026) - It Ends Here.cbz",
    "Kagurabachi 121 (2026) [UK].cbz",
    "Kagurabachi 121 (2026) EN-UK.cbz",
    "UK/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) (Digital) - The Sun.cbz",
    "Kagurabachi 121 (2026) (Digital) - Nail Polish.cbz",
    "Kagurabachi 121 (2026) (Digital) - Cat and Mouse.cbz",
    "Kagurabachi 121 (2026) - Under the Sun.cbz",
    "Kagurabachi 121 (2026) - The Ice Queen.cbz",
    "Kagurabachi 121 (2026) - May Showers.cbz",
    "KAGURABACHI 121 (2026) - IT ENDS HERE.cbz",
    "KAGURABACHI 121 (2026) - NO WAY BACK.cbz",
    "KAGURABACHI 121 (2026) - TO THE TOP.cbz",
    "KAGURABACHI 121 (2026) - AS IT WAS.cbz",
    "Kagurabachi 121 (2026) - Part of Me.cbz",
    "Kagurabachi 121 (2026) - Book of Days.cbz",
    "Kagurabachi 121 (2026) - Special Delivery.cbz",
    "Kagurabachi 121 (2026) - Pilot Light.cbz",
    "Kagurabachi 121 (2026) - Extra Credit.cbz",
    "Kagurabachi 121 (2026) - Raw Deal.cbz",
    "Kagurabachi 121 (2026) - French Toast.cbz",
    "Kagurabachi 121 (2026) - Turkey Shoot.cbz",
    "Kagurabachi 121 (2026) - The Turkey Shoot.cbz",
    "Kagurabachi 121 (2026) - Made in Japan.cbz",
    "Kagurabachi 121 (2026) - The French Dispatch.cbz",
    "Kagurabachi 121 (2026) - My French Toast.cbz",
    "Kagurabachi 121 (2026) - The Spanish Princess.cbz",
    "Kagurabachi 121 (2026) - Split Second.cbz",
    "Kagurabachi 121 (2026) - Special One.cbz",
    "Kagurabachi 121 (2026) - Pilot One.cbz",
    "Kagurabachi 121 (2026) - The Sun - ice.cbz",
    "Kagurabachi 121 (2026) - The Sun - ice 1080p.cbz",
    "Kagurabachi 121 (2026) - The Sun - sun.cbz",
    "Kagurabachi 121 (2026) - The Sun - Fin.cbz",
    "Kagurabachi 121 (2026) - The Sun - Pan.cbz",
    "Kagurabachi 121 (2026) - The Sun - Arm.cbz",
    "Kagurabachi 121 (2026) - The Sun - Lit.cbz",
    "Kagurabachi 121 (2026) - The Sun - Per.cbz",
    "Kagurabachi 121 (2026) - The Sun - Nor.cbz",
    "Kagurabachi 121 (2026) - Nail Polish.cbz",
    "Kagurabachi 121 (2026) - Nail Polish (Digital) v2.cbz",
    "[Rillant] Kagurabachi 121 [English].cbz",
    "[Rillant] Kagurabachi 121 [English] v2.cbz",
    "Kagurabachi 121 (2026) (Digital) (Rillant) (v2).cbz",
    "Kagurabachi - Chapter 121 [English].cbz",
    "[TitanScans] Kagurabachi - Chapter 121 [English].cbz",
    "Kagurabachi 121 (2026) (Digital) (Rillant) v2.cbz",
    "Kagurabachi 121 (2026) v2.cbz",
    "Kagurabachi - Chap. 121 [English].cbz",
    "One Piece 1130 (2026) - The Sun - Straw Hat.cbz",
    "One Piece 1130 (2026) - Next of Kin.cbz",
    "Kagurabachi_121_(2026)_-_The_Sun.cbz",
    "Kagurabachi_121_(2026)_-_Nail_Polish.cbz",
    "Kagurabachi 121 (2026) -The Sun.cbz",
    "Kagurabachi 121 (2026): The Sun.cbz",
    "Kagurabachi 121 (2026): No Way Back.cbz",
    "Kagurabachi 121 (2026): Nail Polish.cbz",
    "Raw Hero [Full]",
    "Raw Hero [Full] v01-v03 (Complete)",
    "Raw Hero Complete Edition",
    "Raw Hero Complete Edition v01-v03 (Complete)",
    "[Oshi no Ko Chapter 121] (2023) (Digital) (Rillant).cbz",
    "[Raw Hero 121] (2023) (Digital) (Rillant).cbz",
    "[It Seems the Hero Is Dead Ch. 121] (2023) (Digital) (Rillant).cbz",
    "[Oshi no Ko v121] (2023) (Digital) (Rillant).cbz",
    "[Raw Hero v01] (2023) (Digital).cbz",
    "[Oshi no Ko v01] (2023) (Digital) (Yen Press).cbz",
    "[Oshi no Ko - Vol. 1] (2023) (Digital) (Yen Press).cbz",
    "[It Seems the Hero Is Dead v01] (2023) (Digital).cbz",
  ])
    assert.equal(wrongLanguage(value), false, value);
  assert.equal(
    wrongLanguage("[It Seems the Hero Is Dead] v01 (2023) (Digital).cbz", {
      name: "It Seems the Hero Is Dead",
      aliases: [],
    }),
    false,
  );
  assert.equal(
    wrongLanguage("[It Seems the Hero Is Dead] v01 (2023) (Digital).cbz", {
      name: "Chainsaw Man",
      aliases: [],
    }),
    true,
  );
  const title: Title = {
    id: "manga:raw-hero",
    name: "Raw Hero",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/9901",
    name: "Raw Hero 1 (2023) (Digital) (Yen Press)",
    infoHash: "a".repeat(40),
    seeds: 5,
    issuer: "Yen Press",
    language: "en",
    files: ["Raw Hero 1 (2023) (Digital) (Yen Press).cbz"],
    bytes: 1024,
  };
  const target = { data: title, season: 1, units: [1] };
  const [verdict] = decide(target, [release]);
  assert.equal(verdict.outcome, "review");
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  assert.equal(offer.unit, 1);
});
