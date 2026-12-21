import assert from "node:assert/strict";
import test from "node:test";
import { catalog, type Title } from "../packages/core/catalog";
import { Discovery } from "../packages/core/discovery";
import { details } from "../packages/core/listings";
import { decide, type Hit } from "../packages/core/selection";

const comic = (name: string, ref = "/comics/" + name): Hit => ({
  provider: "getcomics",
  ref,
  name,
});
const manga = (name: string): Hit => ({
  provider: "nyaa",
  ref: "/view/123",
  name,
  infoHash: "a".repeat(40),
  seeds: 4,
  language: "en",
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
});

test("comic matching separates spin-offs, collections, variants and wrong series", () => {
  const absolute = catalog.find((t) => t.id === "absolute");
  assert.ok(absolute);
  const rows = decide({ data: absolute, season: 1, units: [1, 25] }, [
    comic("Absolute Batman: Beyond Ark-M #1 (2025)"),
    comic("Absolute Batman Vol. 1 TPB (2024)"),
    comic("Absolute Batman TPB (2024)"),
    comic("Absolute Batman #25 (2026) Variant Cover"),
    comic("Absolute Superman #1 (2025)"),
  ]);
  assert.ok(rows.every((row) => row.outcome === "reject"), JSON.stringify(rows, null, 2));
  const spinoff = rows.find((row) => row.hit.name.includes("Beyond Ark-M"));
  assert.ok(spinoff?.reasons.includes("spin-off or different title"));
  const wrong = rows.find((row) => row.hit.name.includes("Superman"));
  assert.ok(wrong?.reasons.includes("different title"));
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
  const [explicit] = decide(
    { data: kagurabachi, season: 1, units: [1, 2, 66, 67, 68, 120] },
    [manga("Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)")],
  );
  assert.equal(explicit.outcome, "review");
  assert.deepEqual(explicit.units, [66, 67, 68, 120]);
  const [volumeOnly] = decide(
    { data: kagurabachi, season: 1, units: [1, 2, 3] },
    [manga("Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)")],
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
