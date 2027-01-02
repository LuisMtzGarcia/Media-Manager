import test from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import timersPromises = require("node:timers/promises");
import type { Title } from "../packages/core/catalog";
import { command, control, instructions } from "../packages/core/controls";
import { decide, type Hit, type Verdict } from "../packages/core/selection";
import { QBittorrent } from "../packages/core/transfer";
import type { Storage } from "../packages/core/storage";
import { megaPath } from "../packages/core/mega";
import { ensureTelegramOwner } from "../packages/core/owner-channels";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

type SeedOptions = {
  actor?: string;
  season?: number;
  units?: number[];
  key?: string;
  decision?: Pick<Verdict, "key" | "outcome" | "units" | "reasons" | "quality">;
  pack?: boolean;
  rejected?: boolean;
  created?: Date;
  phase?: string;
  summary?: string;
  enabled?: boolean;
  expires?: Date;
};

let nextRequestSequence = 1;

function nextRequestId() {
  const sequence = nextRequestSequence++;
  return (
    sequence.toString(16).padStart(8, "0") +
    "-1111-4111-8111-" +
    String(sequence).padStart(12, "0")
  );
}

async function seedControls(
  state: State,
  title: Title,
  release: Hit,
  options: SeedOptions = {},
) {
  const request = nextRequestId();
  const key = options.key ?? "abcdef0123456789abcdef01";
  const season = options.season ?? 1;
  const units = options.units ?? [1];
  const [verdict] = decide({ data: title, season, units }, [release]);
  const decision = options.decision ?? {
    key: verdict.key,
    outcome: verdict.outcome,
    units: verdict.units,
    reasons: verdict.reasons,
    quality: verdict.quality,
  };
  const created = options.created ?? new Date();
  const expires = options.expires ?? new Date(Date.now() + 86400000);
  await state.tx(async (db) => {
    await db.query(
      "insert into titles(id,data) values($1,$2::jsonb) on conflict(id) do update set data=excluded.data",
      [title.id, JSON.stringify(title)],
    );
    await db.query(
      "insert into requests(id,actor,title,season,units,created) values($1,$2,$3,$4,$5,$6)",
      [request, options.actor ?? "telegram:42", title.id, season, units, created],
    );
    await db.query(
      "insert into searches(request,phase,due,expires,attempt,revision,changed,summary,enabled) values($1,$2,now(),$3,1,0,now(),$4,$5)",
      [request, options.phase ?? "review", expires, options.summary ?? "", options.enabled ?? false],
    );
    await db.query(
      "insert into discoveries(request,key,release,decision,attempt,rejected,reject_source,accepted,pack) values($1,$2,$3::jsonb,$4::jsonb,1,$5,$6,false,$7)",
      [
        request,
        key,
        JSON.stringify(release),
        JSON.stringify(decision),
        options.rejected ?? false,
        options.rejected ? "auto" : null,
        options.pack ?? false,
      ],
    );
  });
  return {
    request,
    key,
    short: request.slice(0, 8),
    keyShort: key.slice(0, 12),
  };
}

const runControl = (state: State, actor: string, input: string) =>
  state.tx((db) => control(db, actor, input));

async function searchRow(state: State, request: string) {
  return (
    await state.pool.query(
      "select phase,attempt,revision,summary,enabled,expires from searches where request=$1",
      [request],
    )
  ).rows[0] as {
    phase: string;
    attempt: number;
    revision: number;
    summary: string;
    enabled: boolean;
    expires: Date;
  };
}

async function discoveryRow(state: State, request: string, key: string) {
  return (
    await state.pool.query(
      "select accepted,pack,rejected from discoveries where request=$1 and key=$2",
      [request, key],
    )
  ).rows[0] as { accepted: boolean; pack: boolean; rejected: boolean };
}

async function countRows(state: State, sql: string, params: unknown[] = []) {
  return Number(((await state.pool.query(sql, params)).rows[0] as { n: number }).n);
}

async function logsFor(state: State, request: string) {
  return (
    await state.pool.query("select code,detail from search_log where request=$1 order by id", [
      request,
    ])
  ).rows as { code: string; detail: string }[];
}

const unseenTitles: Record<string, Title> = {
  movie: {
    id: "unseen:film-amber",
    name: "Amber Meridian",
    year: 2031,
    kind: "movie",
    aliases: [],
  },
  tv: {
    id: "unseen:tv-harbor",
    name: "Harbor Ledger",
    year: 2030,
    kind: "tv",
    aliases: [],
    seasons: [{ total: 8, released: 8 }],
  },
  anime: {
    id: "unseen:anime-ferry",
    name: "Star Ferry",
    year: 2027,
    kind: "anime",
    aliases: [],
    seasons: [{ total: 12, released: 12 }],
  },
  animeMovie: {
    id: "unseen:animemovie-voyage",
    name: "Star Ferry Voyage",
    year: 2027,
    kind: "animeMovie",
    aliases: [],
  },
  comic: {
    id: "unseen:comic-lantern",
    name: "Signal Lantern",
    year: 2029,
    kind: "comic",
    aliases: [],
  },
  manga: {
    id: "unseen:manga-tempest",
    name: "Paper Tempest",
    year: 2028,
    kind: "manga",
    aliases: [],
  },
};

function videoRelease(kind: "movie" | "tv" | "anime" | "animeMovie", overrides: Partial<Hit> = {}): Hit {
  const names: Record<typeof kind, string> = {
    movie: "Amber Meridian 2031 1080p WEB-DL",
    tv: "Harbor Ledger S01E01 1080p WEB-DL",
    anime: "Star Ferry S01E01 1080p BD",
    animeMovie: "Star Ferry Voyage 2027 1080p BD",
  };
  return {
    provider: kind === "tv" || kind === "movie" ? "prowlarr" : "nyaa",
    ref: kind === "tv" || kind === "movie" ? "1:abc" : "/view/42",
    name: names[kind],
    infoHash: "c".repeat(40),
    seeds: 5,
    issuer: "Independent Indexer",
    bytes: 4096,
    ...overrides,
  };
}

test("bounded Telegram authorization approves unseen film, TV and both anime types once without manifest or standing trust", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    for (const kind of ["movie", "tv", "anime", "animeMovie"] as const) {
      const release = videoRelease(kind);
      const seeded = await seedControls(state, unseenTitles[kind], release);
      const template = await runControl(
        state,
        "telegram:42",
        `/template ${seeded.short} ${seeded.keyShort} 1`,
      );
      assert.match(template, /Eligible for one-time Telegram authorization/);
      assert.doesNotMatch(template, /\.runtime\/sources\.json|sources manifest/i);
      const reply = await runControl(
        state,
        "telegram:42",
        `/approve ${seeded.request} ${seeded.key}`,
      );
      assert.match(reply, /^Approved /);
      assert.match(reply, /once for this exact release by Telegram/);
      assert.match(reply, /No standing trust, manifest, pack or bypass/);
      assert.equal((await discoveryRow(state, seeded.request, seeded.key)).accepted, true);
      assert.equal((await searchRow(state, seeded.request)).enabled, true);
      assert.equal(
        await countRows(state, "select count(*)::int n from trusted_sources"),
        0,
      );
      assert.equal(
        (await logsFor(state, seeded.request)).filter((row) => row.code === "REVIEW").length,
        1,
      );

      const localSeed = await seedControls(state, unseenTitles[kind], release, { actor: "local" });
      const localReply = await runControl(
        state,
        "local",
        `/approve ${localSeed.request} ${localSeed.key}`,
      );
      assert.match(localReply, /Discovery only\. Verify permissions/);
      assert.doesNotMatch(localReply, /\.runtime\/sources\.json/);
      assert.equal((await discoveryRow(state, localSeed.request, localSeed.key)).accepted, false);
      assert.equal((await searchRow(state, localSeed.request)).enabled, false);
      assert.equal(
        await countRows(state, "select count(*)::int n from trusted_sources"),
        0,
      );
    }
  });
});

test("bounded Telegram authorization covers unseen comic and manga through supported book offers without manifest", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    const comicRelease: Hit = {
      provider: "getcomics",
      ref: "/comics/signal-lantern-1/",
      name: "Signal Lantern #1 (2029) (Digital)",
      issuer: "Signal Press",
      mirrors: ["pixeldrain:abc12345"],
      bytes: 2048,
    };
    const comic = await seedControls(state, unseenTitles.comic, comicRelease);
    const comicReply = await runControl(
      state,
      "telegram:42",
      `/approve ${comic.request} ${comic.key}`,
    );
    assert.match(comicReply, /^Approved /);
    assert.match(comicReply, /enabled acquisition for this exact book discovery/);
    assert.equal((await discoveryRow(state, comic.request, comic.key)).accepted, true);
    assert.equal((await searchRow(state, comic.request)).enabled, true);
    assert.equal(await countRows(state, "select count(*)::int n from trusted_sources"), 0);

    const mangaRelease: Hit = {
      provider: "nyaa",
      ref: "/view/777",
      name: "Paper Tempest c001 (2028) (Digital) (English)",
      infoHash: "d".repeat(40),
      seeds: 5,
      issuer: "uploader",
      files: ["Paper Tempest c001.cbz"],
      bytes: 1024,
      language: "en",
    };
    const manga = await seedControls(state, unseenTitles.manga, mangaRelease);
    const mangaReply = await runControl(
      state,
      "telegram:42",
      `/approve ${manga.request} ${manga.key}`,
    );
    assert.match(mangaReply, /^Approved /);
    assert.equal((await discoveryRow(state, manga.request, manga.key)).accepted, true);
    assert.equal((await searchRow(state, manga.request)).enabled, true);
    assert.equal(await countRows(state, "select count(*)::int n from trusted_sources"), 0);
  });
});

test("bounded Telegram authorization refuses zero or unknown seeder manga torrents before book offer", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    for (const seeds of [0, undefined]) {
      const release: Hit = {
        provider: "nyaa",
        ref: "/view/778",
        name: "Paper Tempest c001 (2028) (Digital) (English)",
        infoHash: "e".repeat(40),
        seeds,
        issuer: "uploader",
        files: ["Paper Tempest c001.cbz"],
        bytes: 1024,
        language: "en",
      };
      const manga = await seedControls(state, unseenTitles.manga, release);
      const reply = await runControl(
        state,
        "telegram:42",
        `/approve ${manga.request} ${manga.key}`,
      );
      assert.match(
        reply,
        /No confirmed seeder; cannot approve a zero\/unknown-seeder torrent\./,
      );
      assert.equal((await discoveryRow(state, manga.request, manga.key)).accepted, false);
      assert.equal((await searchRow(state, manga.request)).enabled, false);
    }
  });
});

test("bounded Telegram authorization refuses generic URLs, unsupported providers, bad hashes, identity mismatches, extras and cross-actor requests", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    const movie = unseenTitles.movie;
    const cases: {
      name: string;
      release: Hit;
      expected?: RegExp;
      options?: SeedOptions;
    }[] = [
      {
        name: "web URL",
        release: {
          provider: "web",
          ref: "https://example.invalid/amber",
          name: "Amber Meridian 2031 1080p",
          bytes: 4096,
        },
      },
      {
        name: "archive link",
        release: {
          provider: "archive",
          ref: "https://archive.org/details/amber",
          name: "Amber Meridian 2031 1080p",
          bytes: 4096,
        },
      },
      {
        name: "uppercase hash",
        release: videoRelease("movie", { infoHash: "C".repeat(40) }),
      },
      {
        name: "short hash",
        release: videoRelease("movie", { infoHash: "abc" }),
      },
      {
        name: "missing hash",
        release: videoRelease("movie", { infoHash: undefined }),
      },
      {
        name: "bad bytes",
        release: videoRelease("movie", { bytes: 0 }),
      },
      {
        name: "zero seeders",
        release: videoRelease("movie", { seeds: 0 }),
        expected: /No confirmed seeder; cannot approve a zero\/unknown-seeder torrent\./,
      },
      {
        name: "unknown seeders",
        release: videoRelease("movie", { seeds: undefined }),
        expected: /No confirmed seeder; cannot approve a zero\/unknown-seeder torrent\./,
      },
      {
        name: "extras without pack consent",
        release: videoRelease("movie", { extra: true }),
      },
      {
        name: "independent identity mismatch",
        release: videoRelease("movie", { name: "Other Film 2031 1080p WEB-DL" }),
        options: {
          decision: { key: "spoofed", outcome: "review", units: [1], reasons: [], quality: 1 },
        },
      },
    ];
    for (const item of cases) {
      const seeded = await seedControls(state, movie, item.release, item.options);
      const reply = await runControl(
        state,
        "telegram:42",
        `/approve ${seeded.request} ${seeded.key}`,
      );
      assert.match(
        reply,
        item.expected ?? /Discovery only\. One-time Telegram authorization requires/,
        item.name,
      );
      assert.doesNotMatch(
        reply,
        /\.runtime\/sources\.json|add this release to the local sources manifest/i,
        item.name,
      );
      assert.equal((await discoveryRow(state, seeded.request, seeded.key)).accepted, false, item.name);
      assert.equal((await searchRow(state, seeded.request)).enabled, false, item.name);
    }

    const wrongEpisode = await seedControls(
      state,
      unseenTitles.tv,
      videoRelease("tv", { name: "Harbor Ledger S01E02 1080p WEB-DL" }),
      {
        units: [1],
        decision: { key: "spoofed", outcome: "review", units: [1], reasons: [], quality: 1 },
      },
    );
    assert.match(
      await runControl(
        state,
        "telegram:42",
        `/approve ${wrongEpisode.request} ${wrongEpisode.key}`,
      ),
      /Discovery only\. One-time Telegram authorization requires/,
    );
    assert.equal(
      (await discoveryRow(state, wrongEpisode.request, wrongEpisode.key)).accepted,
      false,
    );

    const eligible = await seedControls(state, movie, videoRelease("movie"));
    assert.match(
      await runControl(
        state,
        "telegram:99",
        `/approve ${eligible.short} ${eligible.keyShort}`,
      ),
      /Use a unique request ID/,
    );
    assert.equal((await discoveryRow(state, eligible.request, eligible.key)).accepted, false);
    assert.equal((await searchRow(state, eligible.request)).enabled, false);

    assert.match(
      await runControl(
        state,
        "telegram:42",
        `/trust ${eligible.request} ${eligible.key}`,
      ),
      /Discovery only\. Verify permissions/,
    );
    assert.equal((await discoveryRow(state, eligible.request, eligible.key)).accepted, false);
    assert.equal(await countRows(state, "select count(*)::int n from trusted_sources"), 0);

    const local = await seedControls(state, movie, videoRelease("movie"), { actor: "local" });
    assert.match(
      await runControl(state, "local", `/approve ${local.request} ${local.key}`),
      /Discovery only\. Verify permissions/,
    );
    assert.equal((await discoveryRow(state, local.request, local.key)).accepted, false);
    assert.equal((await searchRow(state, local.request)).enabled, false);
    assert.equal(await countRows(state, "select count(*)::int n from trusted_sources"), 0);
  });
});

test("owner-scoped acquisition disable command is documented and rejects malformed requests without database access", async () => {
  assert.equal(command.test("/unacquire 12345678 7"), true);
  assert.match(instructions, /\/unacquire ID REVISION/);
  const db = {
    query: async () => {
      throw Error("DB_ACCESSED");
    },
  } as unknown as PoolClient;
  assert.match(await control(db, "local", "/unacquire bad 7"), /No changes made/);
  assert.match(await control(db, "local", "/unacquire 12345678"), /No changes made/);
});

test("/results shows the revision and closed search retry or acquire returns guidance not help", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    const seeded = await seedControls(state, unseenTitles.movie, videoRelease("movie"));
    await state.pool.query("update searches set revision=7 where request=$1", [seeded.request]);
    const results = await runControl(state, "telegram:42", `/results ${seeded.short}`);
    assert.match(results, /revision 7/);
    assert.doesNotMatch(results, /Use \/lookup movie/);
    await state.pool.query("update searches set phase='complete' where request=$1", [
      seeded.request,
    ]);
    const retry = await runControl(state, "telegram:42", `/retry ${seeded.short}`);
    assert.match(retry, /already complete|closed/i);
    assert.doesNotMatch(retry, /Use \/lookup movie/);
    const acquire = await runControl(state, "telegram:42", `/acquire ${seeded.short}`);
    assert.match(acquire, /already complete|closed/i);
    assert.doesNotMatch(acquire, /Use \/lookup movie/);
  });
});

test("/retry resets search attempts and records a forced retry marker", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    const seeded = await seedControls(state, unseenTitles.movie, videoRelease("movie"));
    await state.pool.query(
      "update searches set attempt=4,phase='waiting' where request=$1",
      [seeded.request],
    );
    const retry = await runControl(state, "telegram:42", `/retry ${seeded.short}`);
    assert.match(retry, /Search queued again/);
    const row = await searchRow(state, seeded.request);
    assert.equal(row.attempt, 0);
    assert.equal(row.phase, "searching");
    assert.ok(
      (await logsFor(state, seeded.request)).some((entry) => entry.code === "RETRY"),
    );
  });
});

test("/searches lists oldest review holds first with age, reason and commands across pages", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    const names = [
      "Dune",
      "Good Luck",
      "Transformers",
      "Saga",
      "Radiant Black",
      "NYX",
      "Absolute Batman",
      "BERSERK",
      "Chainsaw Man",
      "Jujutsu Kaisen",
      "SPY×FAMILY",
    ];
    const holds: { request: string; short: string; keyShort: string }[] = [];
    for (let index = 0; index < names.length; index++) {
      const name = names[index]!;
      const title: Title = { ...unseenTitles.movie, id: "unseen:hold-" + index, name };
      const key = index.toString(16).padStart(2, "0") + "abcdef0123456789abcdef0123456789";
      const seeded = await seedControls(
        state,
        title,
        videoRelease("movie", {
          name: name + " 2031 1080p WEB-DL",
          infoHash: "d".repeat(39) + index.toString(16),
        }),
        {
          key,
          created: new Date(Date.now() - (30 - index * 2) * 86400000),
        },
      );
      const shortKey = key.slice(0, 12);
      const summary =
        name +
        " 2031 1080p WEB-DL · Review source and permissions with /why " +
        seeded.short +
        " " +
        shortKey +
        ". Draft with /template " +
        seeded.short +
        " " +
        shortKey +
        " 1";
      await state.pool.query("update searches set summary=$2 where request=$1", [
        seeded.request,
        summary,
      ]);
      holds.push({ request: seeded.request, short: seeded.short, keyShort: shortKey });
    }
    for (let index = 0; index < 20; index++) {
      await seedControls(
        state,
        unseenTitles.movie,
        videoRelease("movie", { infoHash: "e".repeat(39) + index.toString(16) }),
        {
          actor: "telegram:42",
          phase: "searching",
          summary: "Searching for remaining units. #" + index,
          created: new Date(Date.now() - index * 60000),
        },
      );
    }

    const first = await runControl(state, "telegram:42", "/searches");
    const firstLines = first.split("\n");
    assert.equal(firstLines.at(-1), "More: /searches 2");
    const firstRows = firstLines.slice(0, -1);
    assert.equal(firstRows.length, 15);
    assert.ok(firstRows[0]!.startsWith(holds[0]!.short + " · Dune · review · "));
    assert.match(firstRows[0]!, /30d old/);
    assert.match(firstRows[0]!, new RegExp("/why " + holds[0]!.short + " " + holds[0]!.keyShort));
    assert.match(
      firstRows[0]!,
      new RegExp("/template " + holds[0]!.short + " " + holds[0]!.keyShort + " 1"),
    );
    assert.match(firstRows[0]!, /file manifest: \/template /);
    assert.match(firstRows[0]!, /\.runtime\/sources\.json/);
    assert.match(firstRows[0]!, new RegExp("/retry " + holds[0]!.short));
    assert.match(
      firstRows[0]!,
      new RegExp("/reject " + holds[0]!.short + " " + holds[0]!.keyShort),
    );
    assert.match(firstRows[0]!, new RegExp("/results " + holds[0]!.short));
    for (let index = 1; index < holds.length; index++) {
      assert.ok(
        firstRows[index]!.includes(holds[index]!.short + " · " + names[index] + " · review · "),
        "review order keeps oldest request at " + index,
      );
      assert.match(firstRows[index]!, new RegExp("/reject " + holds[index]!.short));
    }
    for (const row of firstRows.slice(holds.length)) {
      assert.match(row, /^[0-9a-f]{8} · Amber Meridian · searching · Searching for remaining units\. #\d+$/);
    }
    assert.equal(await runControl(state, "telegram:99", "/searches"), "No searches yet.");

    const second = await runControl(state, "telegram:42", "/searches 2");
    const secondLines = second.split("\n");
    assert.equal(secondLines.at(-1), "More: /searches 3");
    const secondRows = secondLines.slice(0, -1);
    assert.equal(secondRows.length, 15);
    const third = await runControl(state, "telegram:42", "/searches 3");
    const thirdRows = third.split("\n");
    assert.equal(thirdRows.length, 1);
    const allRows = [...firstRows, ...secondRows, ...thirdRows];
    assert.equal(allRows.length, 31);
    assert.equal(new Set(allRows.map((row) => row.slice(0, 8))).size, 31);
    assert.deepEqual(
      allRows.slice(0, holds.length).map((row) => row.slice(0, 8)),
      holds.map((hold) => hold.short),
    );
    assert.equal(
      await runControl(state, "telegram:42", "/searches 4"),
      "No searches on page 4.",
    );

    const beforeSearches = (
      await state.pool.query(
        "select request,phase,attempt,revision,summary,enabled from searches order by request",
      )
    ).rows;
    const beforeDiscoveries = (
      await state.pool.query(
        "select request,key,accepted,pack,rejected,attempt from discoveries order by request,key",
      )
    ).rows;
    const beforeLogs = (
      await state.pool.query("select request,code,detail from search_log order by id")
    ).rows;
    for (const arg of ["0", "abc", "2 extra"]) {
      assert.match(
        await runControl(state, "telegram:42", "/searches " + arg),
        /Use \/searches \[page\]/,
      );
    }
    assert.deepEqual(
      (
        await state.pool.query(
          "select request,phase,attempt,revision,summary,enabled from searches order by request",
        )
      ).rows,
      beforeSearches,
    );
    assert.deepEqual(
      (
        await state.pool.query(
          "select request,key,accepted,pack,rejected,attempt from discoveries order by request,key",
        )
      ).rows,
      beforeDiscoveries,
    );
    assert.deepEqual(
      (await state.pool.query("select request,code,detail from search_log order by id")).rows,
      beforeLogs,
    );
    assert.equal(await countRows(state, "select count(*)::int n from trusted_sources"), 0);
  });
});

test("/searches keeps long review summaries and commands and gives guidance for every review hold", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    let holdCounter = 0;
    const addHold = async (
      name: string,
      options: {
        created?: Date;
        expires?: Date;
        summary?: string;
        reasons?: string[];
      } = {},
    ) => {
      const title: Title = {
        ...unseenTitles.movie,
        id: "unseen:" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name,
      };
      const seeded = await seedControls(
        state,
        title,
        videoRelease("movie", {
          name: name + " 2031 1080p WEB-DL",
          infoHash: "f".repeat(38) + (holdCounter++).toString(16).padStart(2, "0"),
        }),
        { created: options.created ?? new Date(Date.now() - 86400000), expires: options.expires },
      );
      await state.pool.query("update searches set summary=$2 where request=$1", [
        seeded.request,
        options.summary ?? "",
      ]);
      if (options.reasons)
        await state.pool.query(
          "update discoveries set decision=jsonb_set(decision,'{reasons}',$3::jsonb,true) where request=$1 and key=$2",
          [seeded.request, seeded.key, JSON.stringify(options.reasons)],
        );
      return seeded;
    };

    const longTitle = "Dune Part Two Extended Collector Edition ".repeat(4).trim();
    const long = await addHold(longTitle, { created: new Date(Date.now() - 14 * 86400000) });
    await state.pool.query("update searches set summary=$2 where request=$1", [
      long.request,
      "Automatic approval skipped: another run of this series may exist. " +
        "Long detail ".repeat(30) +
        "Review source with /why " +
        long.short +
        " " +
        long.keyShort +
        ". Approve once with /approve " +
        long.short +
        " " +
        long.keyShort +
        " or trust Independent Indexer with /trust " +
        long.short +
        " " +
        long.keyShort,
    ]);

    const manifest = await addHold("Manifest Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      manifest.request,
      "Manifest Movie 2031 1080p WEB-DL · Review source with /why " +
        manifest.short +
        " " +
        manifest.keyShort +
        ". Draft with /template " +
        manifest.short +
        " " +
        manifest.keyShort +
        " 1",
    ]);
    await state.pool.query(
      "update discoveries set decision=jsonb_set(decision,'{reasons}',$3::jsonb,true) where request=$1 and key=$2",
      [manifest.request, manifest.key, JSON.stringify(["needs authorized file manifest"])],
    );

    const choice = await addHold("Choice Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      choice.request,
      "Waiting for your numbered choice: Some Listing",
    ]);

    const held = await addHold("Held Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      held.request,
      "Unit #1 CHECKSUM held. Use /retry or /results " + held.short + ".",
    ]);

    const discoveryOnly = await addHold("Discovery Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      discoveryOnly.request,
      "Discovery only. Enable verified transfers with /acquire " + discoveryOnly.short + ".",
    ]);

    const verified = await addHold("Verified Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      verified.request,
      "Library verified. Enable acquisition with /acquire " + verified.short + " to complete.",
    ]);

    const disabled = await addHold("Disabled Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      disabled.request,
      "Library verified. Enable acquisition with /acquire " + disabled.short + " to complete.",
    ]);
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'ACQUISITION_DISABLED','disabled by owner')",
      [disabled.request],
    );

    const expired = await addHold("Expired Movie", { expires: new Date(Date.now() - 3600000) });
    await state.pool.query("update searches set summary=$2 where request=$1", [
      expired.request,
      "Discovery only. Enable verified transfers with /acquire " + expired.short + ".",
    ]);

    const stopped = await addHold("Stopped Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      stopped.request,
      "Staging was stopped for this unit. Review the discovery or start a new authorization.",
    ]);

    const keyless = await addHold("Keyless Movie");
    await state.pool.query("update searches set summary=$2 where request=$1", [
      keyless.request,
      "Staging was stopped for this unit. Review the discovery or start a new authorization.",
    ]);
    await state.pool.query("delete from discoveries where request=$1 and key=$2", [
      keyless.request,
      keyless.key,
    ]);

    const rejected = await addHold("Rejected Movie");
    await state.pool.query(
      "update discoveries set rejected=true,reject_source='user' where request=$1 and key=$2",
      [rejected.request, rejected.key],
    );
    await state.pool.query("update searches set summary=$2 where request=$1", [
      rejected.request,
      "Discovery only. Enable verified transfers with /acquire " + rejected.short + ".",
    ]);

    const beforeSearches = (
      await state.pool.query(
        "select request,phase,attempt,revision,summary,enabled from searches order by request",
      )
    ).rows;
    const beforeDiscoveries = (
      await state.pool.query(
        "select request,key,accepted,pack,rejected,reject_source,decision from discoveries order by request,key",
      )
    ).rows;
    const beforeLogs = (
      await state.pool.query("select request,code,detail from search_log order by id")
    ).rows;

    const output = await runControl(state, "telegram:42", "/searches");
    const lines = output.split("\n");
    assert.ok(lines.every((line) => /^[0-9a-f]{8} · /.test(line)));
    const lineFor = (id: string) => {
      const line = lines.find((value) => value.startsWith(id + " · "));
      assert.ok(line, "missing line for " + id);
      return line;
    };

    const longLine = lineFor(long.short);
    assert.match(longLine, /14d old/);
    assert.match(longLine, /another run of this series may exist/);
    assert.match(longLine, new RegExp("/approve " + long.short + " " + long.keyShort));
    assert.match(longLine, new RegExp("/trust " + long.short + " " + long.keyShort));
    assert.match(longLine, new RegExp("/reject " + long.short + " " + long.keyShort));
    assert.match(longLine, new RegExp("/results " + long.short));
    assert.ok(longLine.length > 500, "long review details are not truncated at 100 characters");

    const manifestLine = lineFor(manifest.short);
    assert.match(
      manifestLine,
      new RegExp("file manifest: /template " + manifest.short + " " + manifest.keyShort + " 1"),
    );
    assert.match(manifestLine, /\.runtime\/sources\.json, then \/retry /);
    assert.match(manifestLine, new RegExp("/retry " + manifest.short));

    const choiceLine = lineFor(choice.short);
    assert.match(choiceLine, /answer the numbered prompt in chat/);
    assert.match(choiceLine, new RegExp("/cancel " + choice.short));
    assert.match(choiceLine, new RegExp("/results " + choice.short));
    assert.doesNotMatch(choiceLine, /\breply\b|\bchoose\b|\bselection\b/i);

    const heldLine = lineFor(held.short);
    assert.match(heldLine, new RegExp("/retry " + held.short));
    assert.match(heldLine, new RegExp("/results " + held.short));

    const discoveryLine = lineFor(discoveryOnly.short);
    assert.match(discoveryLine, new RegExp("/acquire " + discoveryOnly.short));
    assert.match(discoveryLine, new RegExp("/why " + discoveryOnly.short + " " + discoveryOnly.keyShort));
    assert.match(discoveryLine, new RegExp("/reject " + discoveryOnly.short + " " + discoveryOnly.keyShort));
    assert.match(discoveryLine, new RegExp("/results " + discoveryOnly.short));

    const verifiedLine = lineFor(verified.short);
    assert.match(verifiedLine, new RegExp("/acquire " + verified.short));
    assert.match(verifiedLine, new RegExp("/why " + verified.short + " " + verified.keyShort));

    const disabledLine = lineFor(disabled.short);
    assert.match(disabledLine, /review · acquisition disabled · /);
    assert.match(disabledLine, new RegExp("/retry " + disabled.short));

    const expiredLine = lineFor(expired.short);
    assert.match(expiredLine, /review · expired · /);
    assert.match(expiredLine, new RegExp("/retry " + expired.short));

    const stoppedLine = lineFor(stopped.short);
    assert.match(stoppedLine, /Staging was stopped for this unit/);
    assert.match(stoppedLine, new RegExp("/results " + stopped.short));
    assert.match(stoppedLine, new RegExp("/cancel " + stopped.short));
    assert.match(stoppedLine, new RegExp("/why " + stopped.short + " " + stopped.keyShort));
    assert.match(stoppedLine, new RegExp("/reject " + stopped.short + " " + stopped.keyShort));

    const keylessLine = lineFor(keyless.short);
    assert.match(keylessLine, new RegExp("/results " + keyless.short));
    assert.match(keylessLine, new RegExp("/cancel " + keyless.short));
    assert.doesNotMatch(keylessLine, /\/why |\/reject /);

    const rejectedLine = lineFor(rejected.short);
    assert.match(rejectedLine, new RegExp("/why " + rejected.short + " " + rejected.keyShort));
    assert.doesNotMatch(rejectedLine, /\/reject /);

    assert.deepEqual(
      (
        await state.pool.query(
          "select request,phase,attempt,revision,summary,enabled from searches order by request",
        )
      ).rows,
      beforeSearches,
    );
    assert.deepEqual(
      (
        await state.pool.query(
          "select request,key,accepted,pack,rejected,reject_source,decision from discoveries order by request,key",
        )
      ).rows,
      beforeDiscoveries,
    );
    assert.deepEqual(
      (await state.pool.query("select request,code,detail from search_log order by id")).rows,
      beforeLogs,
    );
    assert.equal(
      await countRows(state, "select count(*)::int n from discoveries where accepted"),
      0,
    );
    assert.equal(await countRows(state, "select count(*)::int n from searches where enabled"), 0);
    assert.equal(await countRows(state, "select count(*)::int n from trusted_sources"), 0);
  });
});

test("MEGAcmd only accepts a specific owner account path, no keys or patterns", () => {
  assert.equal(megaPath("/Books/My sample.cbz"), "My sample.cbz");
  for (const input of ["https://mega.nz/file/a#key", "/../foo.cbz", "/books/*.cbz", "--help", "/books"])
    assert.throws(() => megaPath(input));
});
test("torrent start requires managed stopped state and re-read priorities, stop never deletes", async (t) => {
  const hash = "a".repeat(40);
  const old = process.env.QBIT_SID;
  process.env.QBIT_SID = "test";
  const waits: number[] = [];
  const restoreWait = replaceProperty(timersPromises, "setTimeout", (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  });
  t.after(restoreWait);
  const storage = {
    dir: async () => "managed",
    verify: async () => ({ free: 2 ** 40 }),
  } as unknown as Storage;
  let priorities = [0, 1],
    folder = "managed";
  const actions: string[] = [];
  const qb = new QBittorrent(async (url, opt) => {
    const route = new URL(String(url)).pathname.split("/").at(-1) ?? "";
    if (route === "info")
      return Response.json([{ hash, state: "stoppedDL", tags: "media-manager", save_path: folder }]);
    if (route === "files")
      return Response.json(
        priorities.map((priority, index) => ({ index, name: index + ".mkv", size: 1024, priority })),
      );
    assert.equal(opt?.method, "POST");
    actions.push(route);
    return new Response("");
  });
  try {
    await assert.rejects(qb.start(storage, hash, [0]), /SELECTION_NOT_CONFIRMED/);
    assert.deepEqual(waits, Array(20).fill(250));
    assert.ok(!actions.includes("start"));
    priorities = [1, 0];
    await qb.start(storage, hash, [0]);
    await qb.stop(storage, hash);
    assert.deepEqual(actions.slice(-2), ["start", "stop"]);
    folder = "external";
    await assert.rejects(qb.stop(storage, hash), /UNMANAGED_TORRENT/);
  } finally {
    restoreWait();
    if (old) process.env.QBIT_SID = old;
    else delete process.env.QBIT_SID;
  }
});

test("anime movie grant drafts follow the movie subtitle rule", async () => {
  await withSchema(async (state) => {
    const seeded = await seedControls(state, unseenTitles.animeMovie, videoRelease("animeMovie"), {
      actor: "local",
    });
    const reply = await runControl(
      state,
      "local",
      `/template ${seeded.short} ${seeded.keyShort} 1`,
    );
    assert.match(reply, /anime movie drafts import without subtitles/);
    const draft = JSON.parse(reply.split("\n").slice(1).join("\n"));
    assert.equal("sidecar" in draft, false);
  });
});

test("season-pack video grant drafts map only the requested episode file path and refuse missing or ambiguous episodes", async () => {
  await withSchema(async (state) => {
    const release = videoRelease("tv", {
      name: "Harbor Ledger S01 1080p COMPLETE",
      files: [
        "Season 01/Harbor.Ledger.S01E01.1080p.mkv",
        "Season 01/Harbor.Ledger.S01E01.1080p.sample.mkv",
        "Season 01/Harbor.Ledger.S01E02.1080p.mkv",
        "Season 01/Harbor.Ledger.S01E02.en.srt",
      ],
    });
    const one = await seedControls(state, unseenTitles.tv, release, { actor: "local", units: [1] });
    const first = await runControl(state, "local", `/template ${one.request} ${one.keyShort} 1`);
    assert.match(first, /Season-pack grants are one entry per requested episode/);
    const draft = JSON.parse(first.split("\n").slice(1).join("\n"));
    assert.equal(draft.unit, 1);
    assert.equal(draft.authorized, false);
    assert.equal(draft.via.type, "torrent");
    assert.equal(draft.via.path, "Season 01/Harbor.Ledger.S01E01.1080p.mkv");

    const two = await seedControls(state, unseenTitles.tv, release, { actor: "local", units: [2] });
    const second = await runControl(state, "local", `/template ${two.request} ${two.keyShort} 2`);
    const secondDraft = JSON.parse(second.split("\n").slice(1).join("\n"));
    assert.equal(secondDraft.unit, 2);
    assert.equal(secondDraft.via.path, "Season 01/Harbor.Ledger.S01E02.1080p.mkv");

    const missing = await seedControls(state, unseenTitles.tv, release, { actor: "local", units: [3] });
    const third = await runControl(
      state,
      "local",
      `/template ${missing.request} ${missing.keyShort} 3`,
    );
    assert.match(third, /Season-pack video grants are generated per requested episode/);
    assert.doesNotMatch(third, /"authorized"/);

    const ambiguous = videoRelease("tv", {
      name: "Harbor Ledger S01 1080p COMPLETE",
      files: ["Season 01/Harbor.Ledger.S01E01.1080p.mkv", "Season 01/Alt/Harbor.Ledger.S01E01.1080p.mkv"],
    });
    const both = await seedControls(state, unseenTitles.tv, ambiguous, { actor: "local", units: [1] });
    assert.match(
      await runControl(state, "local", `/template ${both.request} ${both.keyShort} 1`),
      /Season-pack video grants are generated per requested episode/,
    );
  });
});
