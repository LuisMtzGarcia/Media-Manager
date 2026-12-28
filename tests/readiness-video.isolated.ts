import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { Discovery } from "../packages/core/discovery";
import { control } from "../packages/core/controls";
import type { Title } from "../packages/core/catalog";
import { Searches, type Transport } from "../packages/core/search";
import { rss } from "../packages/core/listings";
import { Releases } from "../packages/core/releases";

// Fail closed before constructing State: this file is only safe under the
// disposable PostgreSQL readiness runner and its high ephemeral port.
const isolation = globalThis as typeof globalThis & {
  __READINESS_ISOLATION_ACTIVE__?: boolean;
  __READINESS_PG_PORT__?: number;
};
if (
  isolation.__READINESS_ISOLATION_ACTIVE__ !== true ||
  !Number.isInteger(isolation.__READINESS_PG_PORT__) ||
  (isolation.__READINESS_PG_PORT__ ?? 0) < 20000 ||
  (isolation.__READINESS_PG_PORT__ ?? 0) > 65535
)
  throw Error("READINESS_VIDEO_ISOLATION_REQUIRED");

const title: Title = {
  id: "movie:readiness-video-signal",
  name: "Signal Harbor",
  year: 2026,
  kind: "movie",
  aliases: [],
};
test("readiness fixture requires isolated disposable PostgreSQL", () => {
  assert.equal(isolation.__READINESS_ISOLATION_ACTIVE__, true);
});

test("F1 synthetic 1337x discovery reaches production search and remains gated for review", async () => {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();
    const videoTitle: Title = {
      id: "movie:readiness-signal-harbor",
      name: "Signal Harbor",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, videoTitle));
    const calls: string[] = [];
    const callbackErrors: string[] = [];
    const key = "synthetic-prowlarr-key";
    const previous = process.env.PROWLARR_KEY;
    process.env.PROWLARR_KEY = key;
    const http: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.pathname + url.search);
      try {
        if (url.hostname === "archive.org") return Response.json({ response: { docs: [] } });
        assert.equal(url.origin, "http://127.0.0.1:9696");
        assert.equal(init?.redirect, "error");
        assert.equal(new Headers(init?.headers).get("X-Api-Key"), key);
        if (url.pathname === "/api/v1/indexer")
          return Response.json([
            {
              id: 7,
              name: "1337x",
              enable: true,
              protocol: "torrent",
              privacy: "public",
              supportsSearch: true,
            },
          ]);
        if (url.pathname === "/api/v1/search") {
          assert.equal(url.searchParams.get("indexerIds"), "7");
          assert.match(url.searchParams.get("query") ?? "", /Signal Harbor/);
          return Response.json([
            {
              title: "Signal Harbor 2026 1080p WEB-DL",
              guid: "fixture-good",
              indexerId: 7,
              size: 1200000000,
              seeders: 8,
              infoHash: "a".repeat(40),
              protocol: "torrent",
            },
            {
              title: "Signal Harbor 1998 1080p",
              guid: "fixture-decoy",
              indexerId: 7,
              size: 1200000000,
              seeders: 8,
              infoHash: "b".repeat(40),
              protocol: "torrent",
            },
          ]);
        }
        assert.fail("unexpected synthetic Prowlarr route " + url.pathname);
      } catch (error) {
        callbackErrors.push(String(error));
        throw error;
      }
    };
    try {
      const request = new Requests(
        state,
        () => ({ search: async () => [videoTitle] }) as never,
        undefined,
        { suggest: async () => undefined } as never,
      );
      const offer = await request.handle(
        "local",
        "video-f1-offer",
        "download the Signal Harbor movie 2026",
      );
      assert.match(offer.text, /Signal Harbor \(2026, movie\)/);
      const confirmed = await request.handle("local", "video-f1-confirm", "yes");
      assert.ok(confirmed.request);
      const req = await state.pool.query("select actor,title,season,units from requests where id=$1", [
        confirmed.request,
      ]);
      assert.deepEqual(req.rows[0], { actor: "local", title: videoTitle.id, season: 1, units: [1] });
      let transfers = 0;
      const transport: Transport = {
        transfer: async () => {
          transfers++;
          throw Error("unexpected transfer");
        },
        stop: async () => undefined,
      };
      const searches = new Searches(state, transport, new Discovery(state, http), async () => []);
      await searches.run(confirmed.request);
      assert.ok(
        calls.some((route) => route.startsWith("/api/v1/search?")),
        "production Discovery must issue a 1337x search",
      );
      assert.deepEqual(callbackErrors, []);
      assert.deepEqual(
        (await state.pool.query("select phase from searches where request=$1", [confirmed.request]))
          .rows[0],
        { phase: "review" },
      );
      const found = (
        await state.pool.query(
          "select release->>'name' name,release->>'infoHash' hash,accepted,rejected from discoveries where request=$1 order by priority",
          [confirmed.request],
        )
      ).rows;
      const exact = found.filter(
        (row: { hash: string; rejected: boolean }) => row.hash === "a".repeat(40) && !row.rejected,
      );
      assert.equal(exact.length, 1);
      assert.match(exact[0].name, /Signal Harbor 2026/);
      assert.equal(exact[0].accepted, false);
      assert.equal(found.length, 2, "both the matching release and the decoy are persisted for review");
      assert.ok(
        found.some((row: { name: string }) => /1998/.test(row.name)),
        "the decoy identity is retained for normal review",
      );
      assert.equal(transfers, 0);
      const candidate = (
        await state.pool.query(
          "select key from discoveries where request=$1 and release->>'infoHash'=$2",
          [confirmed.request, "a".repeat(40)],
        )
      ).rows[0];
      assert.ok(candidate?.key);
      const wrongActor = await state.tx((db) =>
        control(db, "telegram:wrong-actor", `/approve ${confirmed.request} ${candidate.key}`),
      );
      assert.match(wrongActor, /not found|No matching|request/i);
      assert.deepEqual(
        (
          await state.pool.query(
            "select accepted,rejected from discoveries where request=$1 and key=$2",
            [confirmed.request, candidate.key],
          )
        ).rows[0],
        { accepted: false, rejected: false },
      );
      assert.equal(
        (
          await state.pool.query("select state from assets where title=$1 and state<>'needs_source'", [
            videoTitle.id,
          ])
        ).rowCount,
        0,
      );
    } finally {
      if (previous === undefined) delete process.env.PROWLARR_KEY;
      else process.env.PROWLARR_KEY = previous;
    }
  } finally {
    await state.close();
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
});

test("unverified review control rejects an unknown synthetic request", async () => {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();
    await state.tx((db) => state.put(db, title));
    const reply = await new Requests(state, () => ({ search: async () => [] }) as never).handle(
      "local",
      "video-t1",
      "Signal Harbor 2026",
    );
    assert.ok(reply.text);
    const rows = await state.pool.query("select id from requests");
    assert.equal(rows.rowCount, 0);
    const gate = await state.tx((db) => control(db, "local", "/approve unknown unknown"));
    assert.match(gate, /not found|No matching|request/i);
  } finally {
    await state.close();
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
});

async function animeFallback(suffix: string, eligible1337: boolean) {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  const anime: Title = {
    id: "animeMovie:readiness-moon-" + suffix,
    name: "Moonlit Archive " + suffix,
    year: 2025,
    kind: "animeMovie",
    aliases: [],
  };
  const calls: string[] = [];
  const previous = process.env.PROWLARR_KEY;
  process.env.PROWLARR_KEY = "synthetic-prowlarr-key";
  const callbackErrors: string[] = [];
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();
    await state.tx((db) => state.put(db, anime));
    const nyaaXml = `<rss version="2.0" xmlns:nyaa="https://nyaa.si/xmlns/nyaa"><channel><title>Nyaa</title><item><title>${anime.name} 2025 1080p Japanese</title><guid>https://nyaa.si/view/${eligible1337 ? "41002" : "41001"}</guid><nyaa:categoryId>1_2</nyaa:categoryId><nyaa:infoHash>${"d".repeat(40)}</nyaa:infoHash><nyaa:size>900 MiB</nyaa:size><nyaa:seeders>9</nyaa:seeders></item></channel></rss>`;
    assert.equal(rss("nyaa", nyaaXml, "1_2").length, 1, "fixture RSS must pass production parser");
    const http: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.origin + url.pathname + url.search);
      try {
        if (url.hostname === "127.0.0.1") {
          assert.equal(init?.redirect, "error");
          if (url.pathname === "/api/v1/indexer")
            return Response.json([{ id: 7, name: "1337x", enable: true, protocol: "torrent" }]);
          if (url.pathname === "/api/v1/search") {
            assert.equal(url.searchParams.get("indexerIds"), "7");
            return Response.json([
              {
                title: eligible1337
                  ? anime.name + " 2025 1080p Japanese"
                  : anime.name + " 1999 1080p Japanese",
                guid: "anime-1337-" + suffix,
                indexerId: 7,
                size: 900000000,
                seeders: 7,
                infoHash: "c".repeat(40),
                protocol: "torrent",
              },
            ]);
          }
        }
        if (url.hostname === "nyaa.si") {
          if (url.pathname === "/view/41001" || url.pathname === "/view/41002")
            return new Response(
              `<html><ul id="torrent-file-list"><li>${anime.name} 2025.mkv</li></ul><span>Submitter:</span><a href="/user/synthetic">synthetic</a></html>`,
            );
          assert.equal(url.pathname, "/");
          assert.equal(url.searchParams.get("page"), "rss");
          assert.equal(url.searchParams.get("c"), "1_2");
          return new Response(nyaaXml, { headers: { "content-type": "application/rss+xml" } });
        }
        if (url.hostname === "archive.org") return Response.json({ response: { docs: [] } });
        assert.fail("unexpected synthetic provider URL: " + url.href);
      } catch (error) {
        callbackErrors.push(String(error));
        throw error;
      }
    };
    const request = new Requests(state, () => ({ search: async () => [anime] }) as never, undefined, {
      suggest: async () => undefined,
    } as never);
    const offer = await request.handle(
      "local",
      "anime-offer-" + suffix,
      `download the ${anime.name} anime movie`,
    );
    assert.match(
      offer.text,
      new RegExp(anime.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " \\(2025, animeMovie\\)"),
    );
    const confirmed = await request.handle("local", "anime-yes-" + suffix, "yes");
    assert.ok(confirmed.request);
    let transfers = 0;
    await new Searches(
      state,
      {
        transfer: async () => {
          transfers++;
          throw Error("unexpected transfer");
        },
        stop: async () => undefined,
      },
      new Discovery(state, http),
      async () => [],
    ).run(confirmed.request);
    assert.ok(
      calls.some((url) => url.includes("/api/v1/search?")),
      "1337x search fixture reached",
    );
    const nyaaAt = calls.findIndex((url) => url.startsWith("https://nyaa.si/"));
    const prowlarrAt = calls.findIndex((url) => url.includes("/api/v1/search?"));
    const rows = (
      await state.pool.query(
        "select release->>'name' name,release->>'infoHash' hash,decision,accepted from discoveries where request=$1",
        [confirmed.request],
      )
    ).rows;
    assert.ok(rows.length >= 1, "observed at least one persisted candidate");
    assert.deepEqual(
      callbackErrors,
      [],
      "synthetic callback assertions must not be swallowed as provider outages",
    );
    assert.deepEqual(
      (await state.pool.query("select phase from searches where request=$1", [confirmed.request]))
        .rows[0],
      { phase: "review" },
    );
    assert.equal(transfers, 0);
    if (!eligible1337) {
      assert.ok(nyaaAt >= 0, "fallback Nyaa fixture reached");
      assert.ok(
        rows.some(
          (row: { hash: string; decision: { outcome: string } }) =>
            row.hash === "d".repeat(40) && row.decision.outcome === "review",
        ),
        "Nyaa candidate persisted",
      );
      assert.ok(
        rows.some(
          (row: { name: string; decision: { outcome: string } }) =>
            /1999/.test(row.name) && row.decision.outcome === "reject",
        ),
        "wrong-year 1337x candidate is persisted as evidence",
      );
      assert.ok(
        rows.every((row: { accepted: boolean }) => !row.accepted),
        "no candidate is auto-approved",
      );
      assert.ok(prowlarrAt >= 0 && prowlarrAt < nyaaAt, "1337x must precede Nyaa fallback");
    } else {
      assert.equal(nyaaAt, -1, "eligible 1337x result suppresses Nyaa fallback");
      assert.ok(
        rows.some(
          (row: { hash: string; accepted: boolean }) => row.hash === "c".repeat(40) && !row.accepted,
        ),
        "eligible 1337x candidate remains unapproved",
      );
    }
  } finally {
    if (previous === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previous;
    await state.close();
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
}

test("F2A anime movie falls back from 1337x miss to Nyaa after the indexer query", () =>
  animeFallback("fallback", false));
test("F2B eligible 1337x anime movie suppresses Nyaa fallback", () => animeFallback("direct", true));

test("T1 a few episodes then whole season reuses stable assets and schedules only missing units", async () => {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  const tv: Title = {
    id: "tv:readiness-season-flow",
    name: "Copper Valley",
    year: 2024,
    kind: "tv",
    aliases: [],
    seasons: [
      { total: 4, released: 4 },
      { total: 3, released: 3 },
    ],
  };
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();
    await state.tx((db) => state.put(db, tv));
    const requests = new Requests(state, () => ({ search: async () => [tv] }) as never, undefined, {
      suggest: async () => undefined,
    } as never);
    const ask = async (messageId: string, text: string) => {
      const offer = await requests.handle("local", messageId + "-offer", text);
      assert.match(offer.text, /Copper Valley \(2024, tv\)/);
      return requests.handle("local", messageId + "-yes", "yes");
    };
    const first = await ask("t1-first", "download Copper Valley season 1 episode 1");
    assert.ok(first.request);
    const third = await ask("t1-third", "download Copper Valley season 1 episode 3");
    assert.ok(third.request);
    assert.deepEqual(
      (
        await state.pool.query("select units from requests where id=any($1::uuid[]) order by created", [
          [first.request, third.request],
        ])
      ).rows.map((row: { units: number[] }) => row.units),
      [[1], [3]],
    );
    const firstAssets = (
      await state.pool.query(
        "select id,unit,state from assets where title=$1 and season=1 order by unit",
        [tv.id],
      )
    ).rows;
    assert.deepEqual(
      firstAssets.map((row: { unit: number }) => row.unit),
      [1, 3],
    );
    const firstIds = firstAssets.map((row: { id: string }) => row.id);

    // Synthetic delivery boundary: mark only the two first-request assets available.
    await state.pool.query(
      "update assets set state='available',hash=case unit when 1 then $2 else $3 end where title=$1 and season=1 and unit=any($4::int[])",
      [tv.id, "1".repeat(64), "2".repeat(64), [1, 3]],
    );
    const beforeWhole = (
      await state.pool.query(
        "select id,unit,state,hash from assets where title=$1 and season=1 order by unit",
        [tv.id],
      )
    ).rows;
    const wholeOffer = await requests.handle(
      "local",
      "t1-whole-offer",
      "download Copper Valley season 1",
    );
    assert.match(wholeOffer.text, /Copper Valley \(2024, tv\)/);
    const whole = await requests.handle("local", "t1-whole-yes", "yes");
    assert.ok(whole.request);
    const secondRow = (
      await state.pool.query("select title,season,units from requests where id=$1", [whole.request])
    ).rows[0];
    assert.deepEqual(secondRow, { title: tv.id, season: 1, units: [2, 4] });
    const finalAssets = (
      await state.pool.query(
        "select id,unit,state,hash from assets where title=$1 and season=1 order by unit",
        [tv.id],
      )
    ).rows;
    assert.deepEqual(
      finalAssets.map((row: { unit: number }) => row.unit),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      finalAssets
        .filter((row: { unit: number }) => row.unit === 1 || row.unit === 3)
        .map((row: { id: string }) => row.id),
      firstIds,
    );
    assert.deepEqual(
      finalAssets
        .filter((row: { unit: number }) => row.unit === 1 || row.unit === 3)
        .map((row: { hash: string }) => row.hash),
      ["1".repeat(64), "2".repeat(64)],
    );
    assert.deepEqual(
      finalAssets.filter((row: { unit: number }) => row.unit === 1 || row.unit === 3),
      beforeWhole,
    );
    assert.deepEqual(
      (
        await state.pool.query("select count(*)::int count from assets where title=$1 and season=2", [
          tv.id,
        ])
      ).rows[0],
      { count: 0 },
    );
    const repeated = await requests.handle(
      "local",
      "t1-repeat-offer",
      "download Copper Valley season 1",
    );
    assert.match(repeated.text, /Copper Valley \(2024, tv\)/);
    const repeatYes = await requests.handle("local", "t1-repeat-yes", "yes");
    assert.match(repeatYes.text, /Already requested/);
    assert.equal(
      (
        await state.pool.query("select count(*)::int count from assets where title=$1 and season=1", [
          tv.id,
        ])
      ).rows[0].count,
      4,
    );
  } finally {
    await state.close();
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
});

test("T2 opted-in TV follow replays one missed release after State reopen", async () => {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  const tv: Title = {
    id: "tmdb-tv:424242",
    name: "Copper Headland",
    year: 2026,
    kind: "tv",
    aliases: [],
    seasons: [{ total: 4, released: 3, units: [1, 2, 3] }],
  };
  const previousToken = process.env.TMDB_TOKEN;
  const previousProwlarr = process.env.PROWLARR_KEY;
  process.env.TMDB_TOKEN = "synthetic-tmdb-token";
  process.env.PROWLARR_KEY = "synthetic-prowlarr-key";
  let airDate = "2099-01-01";
  const seasonResponse = () =>
    Response.json({
      season_number: 1,
      episodes: Array.from({ length: 4 }, (_, i) => ({
        show_id: 424242,
        season_number: 1,
        episode_number: i + 1,
        air_date: i === 3 ? airDate : `2026-01-0${i + 1}`,
      })),
    });
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();
    await state.tx((db) => state.put(db, tv));
    const service = new Releases(state, async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/3/tv/424242/season/1");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer synthetic-tmdb-token");
      return seasonResponse();
    });
    const requests = new Requests(state, () => ({ search: async () => [tv] }) as never, service, {
      suggest: async () => undefined,
    } as never);
    const offer = await requests.handle("local", "t2-offer", "/lookup tmdb Copper Headland");
    assert.match(offer.text, /Copper Headland \(2026, tv\)/);
    const confirmed = await requests.handle("local", "t2-confirm", "yes");
    assert.ok(confirmed.request);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [confirmed.request])).rows[0]
        .units,
      [1, 2],
    );
    await requests.handle("local", "t2-continue-offer", "continue");
    const optedIn = await requests.handle("local", "t2-continue-yes", "yes");
    assert.ok(
      /Already requested|searching/.test(optedIn.text),
      "continue confirmation remains in normal request flow",
    );
    assert.equal(
      (
        await state.pool.query(
          "select enabled from follows where actor='local' and title=$1 and season=1",
          [tv.id],
        )
      ).rows[0].enabled,
      true,
    );
    // Only the monitor writes release_checks. Let the first healthy check see a
    // season whose final episode has yet to air before simulating the outage.
    await service.check();
    airDate = "2026-02-04";
    await state.pool.query("update follows set checked=now()-interval '2 hours' where title=$1", [
      tv.id,
    ]);
    await state.pool.query("update release_checks set checked=now()-interval '2 hours' where title=$1", [
      tv.id,
    ]);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int count from follows where title=$1 and checked<now()-interval '1 hour'",
          [tv.id],
        )
      ).rows[0].count,
      1,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int count from release_checks where title=$1 and checked<now()-interval '1 hour'",
          [tv.id],
        )
      ).rows[0].count,
      1,
    );
    await state.close();
    const reopened = new State(schema);
    try {
      const restartedService = new Releases(reopened, async (input) => {
        assert.equal(new URL(String(input)).pathname, "/3/tv/424242/season/1");
        return seasonResponse();
      });
      await restartedService.check();
      const reconcileReturns = await Promise.all([
        new Requests(reopened).reconcile(),
        new Requests(reopened).reconcile(),
      ]);
      assert.deepEqual(reconcileReturns.sort(), [0, 1]);
      assert.deepEqual(
        (await reopened.pool.query("select data from titles where id=$1", [tv.id])).rows[0].data
          .seasons[0].units,
        [1, 2, 3, 4],
      );
      await Promise.all([new Requests(reopened).reconcile(), new Requests(reopened).reconcile()]);
      let additions = (
        await reopened.pool.query(
          "select id,units from requests where title=$1 and season=1 and units @> array[4]::int[]",
          [tv.id],
        )
      ).rows;
      assert.equal(additions.length, 1);
      assert.deepEqual(additions[0].units, [4]);
      const requestId = additions[0].id as string;
      await restartedService.check();
      await Promise.all([new Requests(reopened).reconcile(), new Requests(reopened).reconcile()]);
      additions = (
        await reopened.pool.query(
          "select id,units from requests where title=$1 and season=1 and units @> array[4]::int[]",
          [tv.id],
        )
      ).rows;
      assert.equal(additions.length, 1);
      assert.equal(
        (
          await reopened.pool.query(
            "select count(*)::int count from assets where title=$1 and season=1 and unit=4",
            [tv.id],
          )
        ).rows[0].count,
        1,
      );
      assert.equal(
        (
          await reopened.pool.query(
            "select count(*)::int count from assets where title=$1 and season=2",
            [tv.id],
          )
        ).rows[0].count,
        0,
      );
      const calls: string[] = [];
      const callbackErrors: string[] = [];
      const http: typeof fetch = async (input) => {
        const url = new URL(String(input));
        calls.push(url.origin + url.pathname + url.search);
        try {
          if (url.hostname === "127.0.0.1" && url.pathname === "/api/v1/indexer")
            return Response.json([{ id: 7, name: "1337x", enable: true, protocol: "torrent" }]);
          if (url.hostname === "127.0.0.1" && url.pathname === "/api/v1/search")
            return Response.json([
              {
                title: "Copper Headland S01E04 1080p WEB-DL",
                guid: "t2-episode-four",
                indexerId: 7,
                size: 850000000,
                seeders: 6,
                infoHash: "e".repeat(40),
                protocol: "torrent",
              },
            ]);
          if (url.hostname === "archive.org") return Response.json({ response: { docs: [] } });
          assert.fail("unexpected synthetic T2 URL " + url.href);
        } catch (error) {
          callbackErrors.push(String(error));
          throw error;
        }
      };
      let transfers = 0;
      await new Searches(
        reopened,
        {
          transfer: async () => {
            transfers++;
            throw Error("unauthorized T2 transfer");
          },
          stop: async () => undefined,
        },
        new Discovery(reopened, http),
        async () => [],
      ).run(requestId);
      assert.ok(calls.some((call) => call.includes("/api/v1/search?")));
      assert.deepEqual(callbackErrors, []);
      const candidate = (
        await reopened.pool.query(
          "select release->>'infoHash' hash,release->>'name' name,decision from discoveries where request=$1",
          [requestId],
        )
      ).rows;
      assert.ok(
        candidate.some(
          (row: { hash: string; name: string; decision: { outcome: string } }) =>
            row.hash === "e".repeat(40) && /S01E04/.test(row.name) && row.decision.outcome !== "reject",
        ),
      );
      assert.deepEqual(
        (await reopened.pool.query("select phase,enabled from searches where request=$1", [requestId]))
          .rows[0],
        { phase: "review", enabled: false },
      );
      assert.equal(transfers, 0);
    } finally {
      await reopened.close();
    }
  } finally {
    if (previousToken === undefined) delete process.env.TMDB_TOKEN;
    else process.env.TMDB_TOKEN = previousToken;
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
    await state.close().catch(() => undefined);
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
});
