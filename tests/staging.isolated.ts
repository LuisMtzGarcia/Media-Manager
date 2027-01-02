import assert from "node:assert/strict";
import test from "node:test";
import { withSchema } from "./helpers/pg";
import { Requests } from "../packages/core/requests";
import {
  stagingError,
  Staging,
  selectEpisodes,
  selectFeature,
  STAGING,
  stagingUsage,
  seasonEpisodes,
  type StageFile,
} from "../packages/core/staging";
import type { State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import { QBittorrent } from "../packages/core/transfer";
import type { Title } from "../packages/core/catalog";

const HASH = "c".repeat(40);
const KEY = "abcdef012345" + "6789abcdef01";
const REQ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ASSET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TITLE = "wikidata:Q900001";
const MANAGED = "D:\\MediaManager\\Downloads\\Incomplete";
const SEARCH_REVISION = 3;

type TitleData = Title & { retired?: boolean; generated?: boolean };
type SearchState = {
  phase: string;
  attempt: number;
  revision: number;
  summary: string;
  enabled: boolean;
  expired: boolean;
};
type DiscoveryState = {
  request: string;
  key: string;
  release: Record<string, unknown>;
  decision: Record<string, unknown>;
  attempt: number;
  rejected: boolean;
  accepted: boolean;
  pack: boolean;
  priority: number;
};
type AssetState = {
  id: string;
  title: string;
  season: number;
  unit: number;
  state: string;
};
type StepState = {
  asset: string;
  request: string;
  key: string;
  state: string;
  progress: number;
  error: string | null;
  revision: number;
  changed: Date;
  progress_at: Date;
  failures: number;
};

function defaultRelease(): Record<string, unknown> {
  return {
    provider: "prowlarr",
    ref: "1:hash",
    name: "Synthetic Feature 2021 1080p",
    origin: "1337x",
    infoHash: HASH,
    bytes: 5000,
    seeds: 5,
    issuer: "SyntheticSource",
  };
}

function defaultDecision(): Record<string, unknown> {
  return { key: KEY, outcome: "review", reasons: ["needs authorized file manifest"] };
}

type SeedOptions = {
  kind?: Title["kind"];
  name?: string;
  year?: number;
  actor?: string;
  release?: Record<string, unknown>;
};

async function seed(state: State, options: SeedOptions = {}) {
  const kind = options.kind ?? "movie";
  const name = options.name ?? "Synthetic Feature";
  const year = options.year ?? 2021;
  const actor = options.actor ?? "telegram:42";
  const release = options.release ?? defaultRelease();
  const title: TitleData = { id: TITLE, name, year, kind, aliases: [] };
  await state.pool.query("insert into titles(id,data) values($1,$2::jsonb)", [
    TITLE,
    JSON.stringify(title),
  ]);
  await state.pool.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,1,$4)", [
    REQ,
    actor,
    TITLE,
    [1],
  ]);
  await state.pool.query(
    "insert into searches(request,phase,due,expires,attempt,revision,changed,summary,enabled) values($1,'review',now(),now()+interval '1 day',1,$2,now(),'Review source',false)",
    [REQ, SEARCH_REVISION],
  );
  await state.pool.query(
    "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')",
    [ASSET, TITLE],
  );
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,attempt,rejected,accepted,pack,priority) values($1,$2,$3::jsonb,$4::jsonb,1,false,false,false,0)",
    [REQ, KEY, JSON.stringify(release), JSON.stringify(defaultDecision())],
  );
  if (/^telegram:[0-9]+$/.test(actor))
    await state.pool.query(
      "insert into owner_channels(actor,channel,verified,approval_rights,verified_at) values($1,'telegram',true,true,now()) on conflict(actor) do nothing",
      [actor],
    );
}

async function seedSeasonPack(state: State) {
  await seed(state, {
    kind: "tv",
    name: "Harbor Ledger",
    year: 2030,
    release: {
      provider: "prowlarr",
      ref: "1:hash",
      name: "Harbor Ledger S01 1080p COMPLETE",
      origin: "1337x",
      infoHash: HASH,
      bytes: 9000,
      seeds: 5,
      issuer: "SyntheticSource",
    },
  });
}

async function patchTitle(state: State, patch: Partial<TitleData>) {
  await state.pool.query("update titles set data=data||$2::jsonb where id=$1", [
    TITLE,
    JSON.stringify(patch),
  ]);
}

async function getSearch(state: State): Promise<SearchState> {
  const row = (
    await state.pool.query(
      "select phase,attempt,revision,summary,enabled,expires<=now() as expired from searches where request=$1",
      [REQ],
    )
  ).rows[0];
  return { ...row, attempt: Number(row.attempt), revision: Number(row.revision) };
}

async function getDiscovery(state: State): Promise<DiscoveryState> {
  const row = (
    await state.pool.query(
      "select request,key,release,decision,attempt,rejected,accepted,pack,priority from discoveries where request=$1 and key=$2",
      [REQ, KEY],
    )
  ).rows[0];
  return { ...row, attempt: Number(row.attempt), priority: Number(row.priority) };
}

async function getRelease(state: State) {
  return (await getDiscovery(state)).release;
}

async function setRelease(state: State, release: Record<string, unknown>) {
  await state.pool.query(
    "update discoveries set release=$3::jsonb where request=$1 and key=$2",
    [REQ, KEY, JSON.stringify(release)],
  );
}

async function patchRelease(state: State, patch: Record<string, unknown>) {
  await setRelease(state, { ...(await getRelease(state)), ...patch });
}

async function getAsset(state: State, asset = ASSET): Promise<AssetState | undefined> {
  return (
    await state.pool.query("select id,title,season,unit,state from assets where id=$1", [asset])
  ).rows[0];
}

async function getStep(state: State, asset = ASSET): Promise<StepState | undefined> {
  const row = (
    await state.pool.query(
      "select asset,request,key,state,progress,error,revision,changed,progress_at,failures from acquisition_steps where asset=$1",
      [asset],
    )
  ).rows[0];
  if (!row) return undefined;
  return {
    ...row,
    progress: Number(row.progress),
    revision: Number(row.revision),
    failures: Number(row.failures),
  };
}

async function stepCount(state: State) {
  return Number(
    (await state.pool.query("select count(*)::int as count from acquisition_steps")).rows[0]
      .count,
  );
}

async function logs(state: State) {
  return (
    await state.pool.query("select code,detail from search_log where request=$1 order by id", [REQ])
  ).rows as { code: string; detail: string }[];
}

async function trustedCount(state: State) {
  return Number(
    (await state.pool.query("select count(*)::int as count from trusted_sources")).rows[0].count,
  );
}

async function sourceCount(state: State) {
  return Number((await state.pool.query("select count(*)::int as count from sources")).rows[0].count);
}

async function selections(state: State) {
  return (
    await state.pool.query(
      "select file_index from season_pack_selections where hash=$1 order by file_index",
      [HASH],
    )
  ).rows.map((row) => Number(row.file_index));
}

async function setStepError(state: State, error: string | null, asset = ASSET) {
  await state.pool.query("update acquisition_steps set error=$2 where asset=$1", [asset, error]);
}

async function resetStepPreparing(state: State, asset = ASSET) {
  await state.pool.query(
    "update acquisition_steps set state='preparing',progress=0,error=null,changed=now() where asset=$1",
    [asset],
  );
}

async function setStepTiming(
  state: State,
  timing: { progress_at?: Date; changed?: Date },
  asset = ASSET,
) {
  await state.pool.query(
    "update acquisition_steps set progress_at=coalesce($2,progress_at),changed=coalesce($3,changed) where asset=$1",
    [asset, timing.progress_at ?? null, timing.changed ?? null],
  );
}

function fakeStorage() {
  let offline = false;
  const verifies: string[] = [];
  const storage = {
    verify: async () => {
      verifies.push("verify");
      if (offline) throw Error("VOLUME_OFFLINE");
      return { free: 100 * 2 ** 30, total: 200 * 2 ** 30 };
    },
    dir: async (parts: string[]) => {
      if (parts.join("/") !== "Downloads/Incomplete") throw Error("UNSAFE_PATH");
      if (offline) throw Error("VOLUME_OFFLINE");
      return MANAGED;
    },
  } as unknown as Storage;
  return {
    storage,
    verifies,
    setOffline(value: boolean) {
      offline = value;
    },
  };
}

function fakeQb(hash: string, hooks: { onInfo?: (count: number) => void | Promise<void> } = {}) {
  let present = false;
  let state = "metaDL";
  let files: StageFile[] = [];
  let infoCount = 0;
  const calls: string[] = [];
  const adds: FormData[] = [];
  const priorities: { id: string; priority: string }[] = [];
  let starts = 0;
  let stops = 0;
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "http://127.0.0.1:8081") throw Error("BAD_ORIGIN");
    const route = url.pathname.replace("/api/v2/torrents/", "");
    if (route === "add") {
      const form = init?.body as FormData;
      adds.push(form);
      calls.push("add");
      present = true;
      state = "metaDL";
      files = [];
      return new Response("Ok.");
    }
    if (route === "info") {
      infoCount++;
      await hooks.onInfo?.(infoCount);
      calls.push("info");
      return Response.json(present ? [{ hash, state, tags: "media-manager", save_path: MANAGED }] : []);
    }
    if (route === "files") {
      calls.push("files");
      return Response.json(structuredClone(files));
    }
    if (route === "filePrio") {
      const body = init?.body as URLSearchParams;
      const id = body.get("id") ?? "";
      const priority = body.get("priority") ?? "";
      priorities.push({ id, priority });
      calls.push("filePrio");
      const indexes = id.split("|").map(Number);
      files = files.map((file) =>
        indexes.includes(file.index) ? { ...file, priority: Number(priority) } : { ...file },
      );
      return new Response("Ok.");
    }
    if (route === "start") {
      starts++;
      calls.push("start");
      if (!present) throw Error("TORRENT_MISSING");
      state = "downloading";
      return new Response("Ok.");
    }
    if (route === "stop") {
      stops++;
      calls.push("stop");
      if (!present) throw Error("TORRENT_MISSING");
      state = "stoppedDL";
      return new Response("Ok.");
    }
    throw Error("UNEXPECTED_ROUTE:" + route);
  };
  const qb = new QBittorrent(http);
  return {
    qb,
    calls,
    adds,
    priorities,
    get infoCount() {
      return infoCount;
    },
    get starts() {
      return starts;
    },
    get stops() {
      return stops;
    },
    get present() {
      return present;
    },
    get state() {
      return state;
    },
    get files() {
      return files;
    },
    ready(next: readonly StageFile[], nextState = "stoppedDL") {
      present = true;
      state = nextState;
      files = structuredClone([...next]);
    },
    setState(next: string) {
      state = next;
    },
    setFiles(next: StageFile[]) {
      files = structuredClone(next);
    },
  };
}

const short = REQ.slice(0, 8);
const keyShort = KEY.slice(0, 12);
process.env.QBIT_SID = "staging-test";

async function stageAuthorized(state: State, mid = "stage-1") {
  const requests = new Requests(state);
  const reply = await requests.handle("telegram:42", mid, `/stage ${short} ${keyShort} CONFIRM`);
  return { requests, reply };
}

async function stageSeasonPackAuthorized(state: State, mid: string) {
  const requests = new Requests(state);
  const reply = await requests.handle("telegram:42", mid, `/stage ${short} ${keyShort} CONFIRM`);
  assert.match(reply.text, /Pre-verification staging authorized once/);
  return { requests, reply };
}

function seasonPackFiles(): StageFile[] {
  const episodes: StageFile[] = Array.from({ length: 27 }, (_, index) => ({
    name: `Frieren/Season 01/Frieren - Episode ${String(index + 1).padStart(2, "0")} [1080p].mkv`,
    index,
    priority: 1,
    progress: 0,
    size: 1000,
  }));
  const sides: StageFile[] = Array.from({ length: 531 }, (_, index) => ({
    name: `Frieren/Season 01/side-${String(index).padStart(3, "0")}.srt`,
    index: 27 + index,
    priority: 1,
    progress: 0,
    size: 10,
  }));
  return [...episodes, ...sides];
}

const video = (index = 0, overrides: Partial<StageFile> = {}): StageFile => ({
  name: "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv",
  index,
  priority: 1,
  progress: 0,
  size: 5000,
  ...overrides,
});
const subtitle = (index = 1, overrides: Partial<StageFile> = {}): StageFile => ({
  name: "Synthetic Feature (2021)/en.srt",
  index,
  priority: 1,
  progress: 0,
  size: 50,
  ...overrides,
});

test("feature selection accepts one safe video and refuses unsafe or ambiguous metadata", () => {
  assert.deepEqual(selectFeature([video(), subtitle()]), {
    index: 0,
    name: video().name,
    path: "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv",
    size: 5000,
  });
  const bad: [StageFile[], RegExp][] = [
    [[], /STAGING_UNEXPECTED_FILES/],
    [[video(0, { name: "../escape.mkv" })], /UNSAFE_PATH/],
    [[video(0, { name: "C:\\escape.mkv" })], /UNSAFE_PATH/],
    [[video(0, { name: "CON.mkv" })], /UNSAFE_PATH/],
    [[video(0, { name: "a/./b.mkv" })], /UNSAFE_PATH/],
    [[video(0, { size: 0 })], /STAGING_UNSAFE_METADATA/],
    [[video(0, { index: -1 })], /STAGING_UNSAFE_METADATA/],
    [[video(0, { priority: -1 })], /STAGING_UNSAFE_METADATA/],
    [[video(0, { progress: 1.2 })], /STAGING_UNSAFE_METADATA/],
    [[video(0), video(2, { name: "other.mp4" })], /STAGING_AMBIGUOUS_VIDEO/],
    [[video(0, { name: "sample.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(0, { name: "Synthetic Feature (2021)/Extras/feature.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(0, { name: "Synthetic Feature (2021)/Bonus/bonus.mkv" })], /STAGING_NOT_FEATURE/],
    [
      [video(0, { name: "Synthetic Feature (2021)/Featurettes/featurette.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [[video(0, { name: "Synthetic Feature (2021)/Specials/special.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(0, { name: "Bonus/Extras/feature.mkv" })], /STAGING_NOT_FEATURE/],
    [
      [video(0, { name: "Synthetic Feature (2021)/Contenido extra/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Suppléments/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Bonusmaterial/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Special Features/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/EXTRAS/Nested/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Extras y Bonus/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [[video(0, { name: "Synthetic Feature (2021)/特典/extra.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(), subtitle(1, { name: "payload.bin" })], /STAGING_UNEXPECTED_FILES/],
    [[video(), subtitle(1, { name: "run.exe" })], /STAGING_UNEXPECTED_FILES/],
    [[video(), subtitle(1, { name: "archive.zip" })], /STAGING_UNEXPECTED_FILES/],
    [[subtitle()], /STAGING_NO_VIDEO/],
    [[video(), subtitle(1), subtitle(2, { index: 1 })], /STAGING_UNSAFE_METADATA/],
  ];
  for (const [files, error] of bad) assert.throws(() => selectFeature(files), error);
  for (const name of [
    "Extras (2005)/Extras.2005.1080p.mkv",
    "Bonus (2022)/Bonus.2022.1080p.mkv",
    "Featurettes (2020)/Featurettes.2020.mkv",
    "Extras/Extras.mkv",
    "Bonus/Bonus.mkv",
    "The Extras (2005)/The.Extras.2005.mkv",
    "Bonus Track (2023)/Bonus.Track.2023.mkv",
    "Special (2019)/Special.2019.mkv",
    "Special/Special.mkv",
    "Special Features (2020)/Special.Features.2020.mkv",
  ])
    assert.equal(selectFeature([video(0, { name })]).path, name);
  assert.match(stagingUsage, /\/stage ID KEY CONFIRM/);
  assert.match(stagingUsage, /Downloads\/Incomplete/);
  assert.equal(stagingError(Error("STAGING_UNSAFE_METADATA")), "STAGING_UNSAFE_METADATA");
  assert.equal(stagingError(new Error("random")), "STAGING_FAILED");
});

test("season pack maps only requested episodes and skips samples, extras and subtitles", () => {
  const episode = (index: number, unit: number, overrides: Partial<StageFile> = {}): StageFile => ({
    name: `Season 01/Show.S01E${String(unit).padStart(2, "0")}.1080p.mkv`,
    index,
    priority: 0,
    progress: 0,
    size: 1000 + unit,
    ...overrides,
  });
  const pack = Array.from({ length: 12 }, (_, index) => episode(index, index + 1));
  const files = [
    ...pack,
    episode(12, 2, { name: "Season 01/Show.S01E02.sample.mkv", size: 50 }),
    { name: "Season 01/Extras/NCOP.mkv", index: 13, priority: 0, progress: 0, size: 40 },
    episode(14, 2, { name: "Season 01/Show.S01E02.en.srt", size: 30 }),
  ];
  assert.deepEqual(
    selectEpisodes(files, 1, [1]).map((file) => [file.index, file.season, file.episode]),
    [[0, 1, 1]],
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [2]).map((file) => file.index),
    [1],
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [2, 1]).map((file) => file.index),
    [1, 0],
  );
  assert.deepEqual(
    seasonEpisodes(files)?.map((file) => file.episode),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  );
  assert.throws(() => selectEpisodes(files, 1, [13]), /EPISODE_MISSING/);
  assert.throws(() => selectEpisodes(files, 2, [1]), /EPISODE_MISSING/);
  assert.throws(
    () => selectEpisodes([...pack, episode(12, 2, { name: "Season 01/Show.S01E02.Alt.mkv" })], 1, [1]),
    /EPISODE_AMBIGUOUS/,
  );
  assert.throws(
    () => selectEpisodes([...pack, episode(12, 13, { name: "Season 01/Show.S01E13-E14.mkv" })], 1, [1]),
    /EPISODE_AMBIGUOUS/,
  );
  const single = [episode(0, 2)];
  assert.deepEqual(
    selectEpisodes(single, 1, [2]).map((file) => [file.index, file.path]),
    [[0, single[0].name]],
  );
});

test("large Episode-NN season packs fit the pack cap and skip extras while selecting only the request", () => {
  const episode = (index: number, unit: number, overrides: Partial<StageFile> = {}): StageFile => ({
    name: `Frieren/Season 01/Frieren - Episode ${String(unit).padStart(2, "0")} [1080p].mkv`,
    index,
    priority: 0,
    progress: 0,
    size: 1000 + unit,
    ...overrides,
  });
  const pack = Array.from({ length: 12 }, (_, index) => episode(index, index + 1));
  const extras: StageFile[] = [];
  for (let index = 12; index < 558; index++) {
    const size = 20 + index;
    const name = `Frieren/Season 01/${["Extras/Extra", "NCOP", "cover", "subtitle", "readme"].at(index % 5)}-${index}${[
      ".mkv",
      ".mkv",
      ".jpg",
      ".srt",
      ".txt",
    ].at(index % 5)}`;
    extras.push({ name, index, priority: 0, progress: 0, size });
  }
  const files = [...pack, ...extras];
  assert.equal(files.length, 558);
  assert.deepEqual(
    seasonEpisodes(files)?.map((file) => [file.index, file.season, file.episode]),
    pack.map((_, index) => [index, 1, index + 1]),
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [1]).map((file) => [file.index, file.season, file.episode]),
    [[0, 1, 1]],
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [12]).map((file) => file.index),
    [11],
  );
  assert.throws(() => selectEpisodes(files, 1, [13]), /EPISODE_MISSING/);
  const tooMany = Array.from({ length: 2001 }, (_, index) =>
    episode(index, (index % 12) + 1, {
      name: `Frieren/Season 01/Frieren - Episode ${String((index % 12) + 1).padStart(2, "0")} - ${index}.mkv`,
    }),
  );
  assert.throws(() => selectEpisodes(tooMany, 1, [1]), /STAGING_UNEXPECTED_FILES/);
});

test("long unselected episode filenames are skipped while the selected episode stays validated", () => {
  const longLeaf =
    "Frieren - Episode 28 - It Would Be Embarrassing When We Met Again 1080p BDRip x265 FLAC 2.0 Kira [SEV] [Multi-Subs] Dual-Audio.mkv";
  assert.ok(longLeaf.length > 120);
  const file = (
    index: number,
    unit: number,
    leaf = `Frieren - Episode ${String(unit).padStart(2, "0")} [1080p].mkv`,
  ): StageFile => ({
    name: `Frieren/Season 01/${leaf}`,
    index,
    priority: index === 0 ? 1 : 0,
    progress: 0,
    size: 1000 + unit,
  });
  const pack = Array.from({ length: 27 }, (_, index) => file(index, index + 1));
  const withLong = [...pack, file(27, 28, longLeaf)];
  assert.deepEqual(
    selectEpisodes(withLong, 1, [1]).map((entry) => [entry.index, entry.season, entry.episode]),
    [[0, 1, 1]],
  );
  assert.deepEqual(
    seasonEpisodes(withLong)?.map((entry) => entry.episode),
    pack.map((_, index) => index + 1),
  );
  assert.throws(() => selectEpisodes(withLong, 1, [28]), /UNSAFE_PATH/);
  assert.throws(() => selectEpisodes([file(0, 28, longLeaf)], 1, [28]), /UNSAFE_PATH/);
  assert.throws(
    () => selectEpisodes([file(0, 1, "../Frieren - Episode 01 [1080p].mkv")], 1, [1]),
    /UNSAFE_PATH/,
  );
  assert.throws(
    () =>
      selectEpisodes(
        [file(0, 1, "Frieren - Episode 01 [1080p].mkv"), file(1, 1, "../Show.S01E01.mkv")],
        1,
        [1],
      ),
    /UNSAFE_PATH/,
  );
});

test("Episode, Ep and E naming map exact episode numbers with season context and no ranges", () => {
  const file = (index: number, name: string): StageFile => ({
    name,
    index,
    priority: 0,
    progress: 0,
    size: 100 + index,
  });
  const named = [
    file(0, "Show/Season 02/[Sub] Show - Episode 03 [1080p].mkv"),
    file(1, "Show/Ep 04.mkv"),
    file(2, "Show/E05.mkv"),
    file(3, "Show S01/Episode 06.mkv"),
    file(4, "Season 02/Show - Ep. 07 - 1080p.mkv"),
    file(5, "Show - Episode 08 - 720p.mkv"),
    file(6, "Show/Season 03/Episode 09.mkv"),
    file(7, "Show/Season 03/Episode 10.mkv"),
  ];
  assert.deepEqual(
    seasonEpisodes(named)?.map((episode) => [episode.index, episode.season, episode.episode]),
    [
      [0, 2, 3],
      [1, 1, 4],
      [2, 1, 5],
      [3, 1, 6],
      [4, 2, 7],
      [5, 1, 8],
      [6, 3, 9],
      [7, 3, 10],
    ],
  );
  assert.deepEqual(
    selectEpisodes(named, 2, [3, 7]).map((episode) => episode.index),
    [0, 4],
  );
  assert.deepEqual(
    selectEpisodes(named, 1, [8, 4]).map((episode) => episode.index),
    [5, 1],
  );
  assert.throws(() => selectEpisodes(named, 2, [4]), /EPISODE_MISSING/);
  assert.throws(() => selectEpisodes(named, 1, [11]), /EPISODE_MISSING/);
  assert.equal(seasonEpisodes([file(0, "Show/NCOP.mkv"), file(1, "Show/Episode 99.mkv")])?.length, 1);
  assert.equal(seasonEpisodes([file(0, "Show/NCOP.mkv")]), null);
  for (const name of [
    "Show/Season 01/Show - Episode 01-02.mkv",
    "Show/Season 01/Show - Episode 01 to 02.mkv",
    "Show/Season 01/Show - Episode 01 - Episode 02.mkv",
    "Show/Season 01/Show - Episode 01 E02.mkv",
    "Show/Season 01/Show - E01E02.mkv",
  ])
    assert.throws(() => seasonEpisodes([file(0, name)]), /EPISODE_AMBIGUOUS/, name);
  assert.throws(
    () =>
      seasonEpisodes([
        file(0, "Show/Season 01/Show - Episode 01.mkv"),
        file(1, "Show/Season 01/Show - Ep 01.mkv"),
      ]),
    /EPISODE_AMBIGUOUS/,
  );
});

test("benign torrent side files are skipped and never selected while unknown files still fail", () => {
  const expected = {
    index: 0,
    name: video().name,
    path: "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv",
    size: 5000,
  };
  const side = (name: string, index: number): StageFile => ({
    name: "Synthetic Feature (2021)/" + name,
    index,
    priority: 0,
    progress: 0,
    size: 20,
  });
  assert.deepEqual(selectFeature([video(), subtitle()]), expected);
  assert.deepEqual(
    selectFeature([
      video(),
      side("[TGx]Downloaded from torrentgalaxy.to .txt", 1),
      side("release.nfo", 2),
      side("cover.jpg", 3),
    ]),
    expected,
  );
  for (const name of [
    "readme.txt",
    "release.nfo",
    "release.sfv",
    "release.md5",
    "release.sha1",
    "release.sha256",
    "site.url",
    "playlist.m3u",
    "disc.cue",
    "install.log",
    "cover.jpg",
    "cover.jpeg",
    "cover.png",
    "cover.webp",
    "cover.gif",
    "cover.bmp",
  ])
    assert.deepEqual(selectFeature([video(), side(name, 1)]), expected, name);
  for (const name of [
    "payload.exe",
    "installer.msi",
    "archive.rar",
    "archive.zip",
    "archive.7z",
    "image.bin",
    "run.bat",
    "run.cmd",
    "run.ps1",
    "unknown",
  ])
    assert.throws(() => selectFeature([video(), side(name, 1)]), /STAGING_UNEXPECTED_FILES/, name);
  assert.throws(
    () => selectFeature([video(0), video(2, { name: "other.mkv" })]),
    /STAGING_AMBIGUOUS_VIDEO/,
  );
  assert.throws(
    () => selectFeature([video(0, { name: "Synthetic Feature (2021)/sample.mkv" })]),
    /STAGING_NOT_FEATURE/,
  );
});

test("stage command requires explicit owner-scoped current nonrejected movie discovery confirmation", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const requests = new Requests(state);
    const ask = (text: string, actor = "telegram:42", mid: string = crypto.randomUUID()) =>
      requests.handle(actor, mid, text);

    assert.equal((await ask("/stage")).text, stagingUsage);
    assert.equal((await ask(`/stage ${short}`)).text, stagingUsage);
    assert.equal((await ask(`/stage ${short} ${keyShort}`)).text, stagingUsage);
    assert.match((await ask(`/stage ${short} ${keyShort} WRONG`)).text, /\/stage ID KEY CONFIRM/);
    assert.match(
      (await ask(`/stage ${short} ${keyShort} CONFIRM ${HASH}`)).text,
      /\/stage ID KEY CONFIRM/,
    );
    assert.match(
      (await ask(`/stage ${short} ${keyShort} CONFIRM`, "telegram:99")).text,
      /unique request ID/,
    );
    assert.equal(await stepCount(state), 0);
    assert.equal((await logs(state)).length, 0);

    await patchTitle(state, { kind: "tv" });
    assert.match(
      (await ask(`/stage ${short} ${keyShort} CONFIRM`)).text,
      /One-time Telegram authorization requires/,
    );
    await patchTitle(state, { kind: "movie" });
    await state.pool.query(
      "update discoveries set rejected=true,reject_source='user' where request=$1 and key=$2",
      [REQ, KEY],
    );
    assert.match((await ask(`/stage ${short} ${keyShort} CONFIRM`)).text, /Rejected or incompatible/);
    await state.pool.query(
      "update discoveries set rejected=false,reject_source=null where request=$1 and key=$2",
      [REQ, KEY],
    );
    await state.pool.query("update searches set phase='cancelled' where request=$1", [REQ]);
    assert.match((await ask(`/stage ${short} ${keyShort} CONFIRM`)).text, /Search is closed for staging/);
    await state.pool.query("update searches set phase='review' where request=$1", [REQ]);
    const originalRelease = await getRelease(state);
    await setRelease(state, { ...originalRelease, infoHash: "not-a-hash" });
    assert.match((await ask(`/stage ${short} ${keyShort} CONFIRM`)).text, /stored torrent discovery/);
    await setRelease(state, originalRelease);
    assert.equal(await stepCount(state), 0);

    const confirmed = await ask(`/stage ${short} ${keyShort} CONFIRM`, "telegram:42", "stage-mid");
    assert.match(confirmed.text, /Pre-verification staging authorized once/);
    assert.match(
      confirmed.text,
      /No standing trust, other source, pack, subtitle, checksum, identity or quality bypass/,
    );
    assert.match(confirmed.text, /Progress: preparing · 0 bytes/);
    assert.equal(await stepCount(state), 1);
    const step = (await getStep(state))!;
    assert.deepEqual(
      {
        request: step.request,
        key: step.key,
        state: step.state,
        progress: step.progress,
        revision: step.revision,
      },
      { request: REQ, key: KEY, state: STAGING.preparing, progress: 0, revision: SEARCH_REVISION },
    );
    const discovery = await getDiscovery(state);
    assert.equal(discovery.accepted, true);
    assert.equal(discovery.pack, false);
    assert.equal(await trustedCount(state), 0);
    assert.equal(
      (await logs(state)).filter((entry) => entry.code === "STAGING_AUTHORIZED").length,
      1,
    );
    assert.equal((await getSearch(state)).revision, SEARCH_REVISION);
    assert.equal((await getSearch(state)).enabled, false);
    const again = await ask(`/stage ${short} ${keyShort} CONFIRM`);
    assert.match(again.text, /already authorized/);
    assert.match(again.text, /Progress: preparing · 0 bytes/);
    assert.equal(await stepCount(state), 1);
    assert.equal(
      (await logs(state)).filter((entry) => entry.code === "STAGING_AUTHORIZED").length,
      1,
    );
    const progress = await ask(`/stage ${short} ${keyShort}`);
    assert.match(progress.text, /\/stage ID KEY CONFIRM/);
    assert.match(progress.text, /Progress: preparing · 0 bytes/);
    const replay = await ask(`/stage ${short} ${keyShort} CONFIRM`, "telegram:42", "stage-mid");
    assert.match(replay.text, /Pre-verification staging authorized once/);
    assert.equal(await stepCount(state), 1);
  });
});

test("Telegram staging applies video eligibility to movies and anime movies while local staging keeps its scope", async () => {
  const cases: { kind: Title["kind"]; name: string; release: string; extra?: boolean }[] = [
    { kind: "movie", name: "Synthetic Feature", release: "Synthetic Feature 2021 1080p", extra: true },
    { kind: "animeMovie", name: "Synthetic Voyage", release: "Synthetic Voyage 2020 1080p" },
  ];
  for (const item of cases) {
    await withSchema(async (state) => {
      const release = {
        ...defaultRelease(),
        name: item.release,
        ...(item.extra ? { extra: true } : {}),
        ...(item.kind === "animeMovie" ? { provider: "nyaa" } : {}),
      };
      await seed(state, { kind: item.kind, name: item.name, release });
      const requests = new Requests(state);
      const reply = await requests.handle(
        "telegram:42",
        crypto.randomUUID(),
        `/stage ${short} ${keyShort} CONFIRM`,
      );
      assert.match(reply.text, /One-time Telegram authorization requires/, item.kind);
      assert.equal(await stepCount(state), 0, item.kind);
    });
  }
  await withSchema(async (state) => {
    await seed(state, {
      kind: "tv",
      name: "Harbor Ledger",
      year: 2030,
      actor: "local",
      release: { ...defaultRelease(), name: "Harbor Ledger S01E01 1080p" },
    });
    const localRequests = new Requests(state);
    const localReply = await localRequests.handle(
      "local",
      crypto.randomUUID(),
      `/stage ${short} ${keyShort} CONFIRM`,
    );
    assert.match(localReply.text, /Local pre-verification staging allows only movie and animeMovie/);
    assert.equal(await stepCount(state), 0);
  });
});

test("metadata-only staging selects one feature, confirms priorities and downloads to Incomplete without publication", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { reply } = await stageAuthorized(state);
    assert.match(reply.text, /Progress: preparing/);
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);

    await staging.reconcile();
    assert.equal(qb.adds.length, 1);
    const form = qb.adds[0];
    assert.equal(form.get("urls"), "magnet:?xt=urn:btih:" + HASH);
    assert.equal(form.get("stopped"), "false");
    assert.equal(form.get("stopCondition"), "MetadataReceived");
    assert.equal(form.get("savepath"), MANAGED);
    assert.equal(form.get("downloadPath"), MANAGED);
    assert.equal(form.get("autoTMM"), "false");
    assert.equal(form.get("tags"), "media-manager");
    assert.equal(qb.calls.filter((call) => call === "add").length, 1);
    assert.ok(!qb.calls.includes("start"));
    assert.ok(storage.verifies.length >= 1);
    const preparing = (await getStep(state))!;
    assert.equal(preparing.state, STAGING.preparing);
    assert.equal(preparing.progress, 0);

    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    assert.equal(qb.adds.length, 1);
    assert.equal(qb.starts, 1);
    assert.deepEqual(qb.priorities, [
      { id: "1", priority: "0" },
      { id: "0", priority: "1" },
    ]);
    const startIndex = qb.calls.indexOf("start");
    const lastPrio = qb.calls.lastIndexOf("filePrio");
    assert.ok(startIndex > lastPrio && lastPrio >= 0);
    assert.equal(qb.files.find((file) => file.index === 0)?.priority, 1);
    assert.equal(qb.files.find((file) => file.index === 1)?.priority, 0);
    const downloading = (await getStep(state))!;
    assert.equal(downloading.state, STAGING.downloading, JSON.stringify(downloading));
    assert.equal(downloading.progress, 0);

    qb.setFiles([video(0, { progress: 0.5, priority: 1 }), subtitle(1, { priority: 0 })]);
    qb.setState("downloading");
    await staging.reconcile();
    const half = (await getStep(state))!;
    assert.equal(half.state, STAGING.downloading);
    assert.equal(half.progress, 2500);
    assert.equal(qb.adds.length, 1);
    assert.equal(qb.starts, 1);

    qb.setFiles([video(0, { progress: 1, priority: 1 }), subtitle(1, { priority: 0 })]);
    await staging.reconcile();
    assert.equal(qb.stops, 1);
    assert.ok(qb.calls.lastIndexOf("stop") > qb.calls.indexOf("start"));
    const staged = (await getStep(state))!;
    assert.equal(staged.state, STAGING.staged);
    assert.equal(staged.progress, 5000);
    assert.equal(staged.error, null);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
    assert.equal((await getDiscovery(state)).accepted, true);
    assert.equal(await trustedCount(state), 0);
    const search = await getSearch(state);
    assert.equal(search.phase, "review");
    assert.equal(search.revision, SEARCH_REVISION);

    const callsBefore = qb.calls.length;
    assert.equal(await staging.reconcile(), 0);
    assert.equal(qb.calls.length, callsBefore);
    assert.equal((await getStep(state))!.state, STAGING.staged);
    assert.equal(await sourceCount(state), 0);
  });
});

test("staging skips benign side files and leaves their torrent priority at zero", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "side-file-stage");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    const sideTxt: StageFile = {
      name: "Synthetic Feature (2021)/[TGx]Downloaded from torrentgalaxy.to .txt",
      index: 1,
      priority: 0,
      progress: 0,
      size: 20,
    };
    const sideNfo: StageFile = {
      name: "Synthetic Feature (2021)/release.nfo",
      index: 2,
      priority: 0,
      progress: 0,
      size: 20,
    };
    qb.ready([video(0, { priority: 0 }), sideTxt, sideNfo], "stoppedDL");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    assert.equal(qb.starts, 1);
    assert.deepEqual(qb.priorities, [
      { id: "1|2", priority: "0" },
      { id: "0", priority: "1" },
    ]);
    assert.equal(qb.files.find((file) => file.index === 0)?.priority, 1);
    assert.equal(qb.files.find((file) => file.index === 1)?.priority, 0);
    assert.equal(qb.files.find((file) => file.index === 2)?.priority, 0);
  });
});

test("restart resumes existing metadata and selections without duplicate submissions or priority drift", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "restart-stage");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    await new Staging(state, storage.storage, qb.qb).reconcile();
    assert.equal(qb.adds.length, 1);

    qb.ready([video(), subtitle()], "stoppedDL");
    await new Staging(state, storage.storage, qb.qb).reconcile();
    assert.equal(qb.adds.length, 1);
    assert.equal(qb.starts, 1);
    assert.equal((await getStep(state))!.state, STAGING.downloading);

    qb.setFiles([video(0, { progress: 0.4, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })]);
    await setStepError(state, "APP_STOPPED");
    qb.setState("stoppedDL");
    await new Staging(state, storage.storage, qb.qb).reconcile();
    assert.equal(qb.adds.length, 1);
    assert.equal(qb.starts, 2);
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    assert.equal((await getStep(state))!.progress, 2000);
  });
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "restart-crash");
    const otherStorage = fakeStorage();
    const otherQb = fakeQb(HASH);
    otherQb.ready([video(0, { progress: 0.6, priority: 1 }), subtitle(1, { priority: 0 })], "downloading");
    await new Staging(state, otherStorage.storage, otherQb.qb).reconcile();
    assert.equal(otherQb.adds.length, 0);
    assert.equal(otherQb.starts, 0);
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    assert.equal((await getStep(state))!.progress, 3000);
  });
});

test("owner-paused staging stays paused without start or failure and resumes on retry", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "owner-pause-stage");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    const starts = qb.starts;
    qb.setFiles([video(0, { progress: 0.4, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })]);
    qb.setState("stoppedDL");
    await staging.reconcile();
    let step = (await getStep(state))!;
    assert.equal(step.state, STAGING.downloading);
    assert.equal(step.error, "OWNER_PAUSED");
    assert.equal(qb.starts, starts);
    assert.equal(step.failures, 0);
    qb.setState("downloading");
    await staging.reconcile();
    step = (await getStep(state))!;
    assert.equal(step.error, null);
    assert.equal(step.progress, 2000);
    qb.setState("stoppedDL");
    await staging.reconcile();
    step = (await getStep(state))!;
    assert.equal(step.error, "OWNER_PAUSED");
    assert.equal(qb.starts, starts);
    await setStepError(state, "APP_STOPPED");
    await staging.reconcile();
    step = (await getStep(state))!;
    assert.equal(step.state, STAGING.downloading);
    assert.equal(step.error, null);
    assert.equal(qb.starts, starts + 1);
  });
});

test("volume is verified before metadata and before start; offline pauses safely", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "volume-stage");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    storage.setOffline(true);
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.preparing);
    assert.equal((await getStep(state))!.error, "VOLUME_OFFLINE");
    assert.equal(qb.calls.length, 0);
    assert.equal(qb.adds.length, 0);

    storage.setOffline(false);
    await staging.reconcile();
    assert.equal(qb.adds.length, 1);
    assert.equal((await getStep(state))!.error, null);
    qb.ready([video(), subtitle()], "stoppedDL");
    storage.setOffline(true);
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.preparing);
    assert.equal((await getStep(state))!.error, "VOLUME_OFFLINE");
    assert.equal(qb.starts, 0);
    assert.equal(qb.priorities.length, 0);
    storage.setOffline(false);
    await staging.reconcile();
    assert.equal(qb.starts, 1);
    assert.equal((await getStep(state))!.state, STAGING.downloading);
  });
});

test("cancellation rechecks before start and stops managed staging without publication", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { requests } = await stageAuthorized(state, "cancel-mid");
    const storage = fakeStorage();
    const qb = fakeQb(HASH, {
      onInfo: async (count) => {
        if (count === 3) {
          const reply = await requests.handle("telegram:42", "cancel-control", `/cancel ${short}`);
          assert.match(reply.text, /Search cancelled/);
        }
      },
    });
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    assert.equal(qb.starts, 0);
    assert.ok(qb.stops >= 1);
    assert.equal((await getSearch(state)).phase, "cancelled");
    assert.equal((await getDiscovery(state)).accepted, false);
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.stopped);
    assert.equal(step.error, "CANCELLED");
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
  });
});

test("cancellation during download stops managed staging and keeps Incomplete bytes", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { requests } = await stageAuthorized(state, "cancel-download");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    qb.setFiles([video(0, { progress: 0.25, priority: 1 }), subtitle(1, { priority: 0 })]);
    qb.setState("downloading");
    await staging.reconcile();
    assert.equal((await getStep(state))!.progress, 1250);

    const reply = await requests.handle("telegram:42", "cancel-download-msg", `/cancel ${short}`);
    assert.match(reply.text, /Active managed transfers will stop/);
    assert.equal((await getDiscovery(state)).accepted, false);
    assert.equal((await getStep(state))!.state, STAGING.stopping);
    assert.equal((await getStep(state))!.error, "CANCELLED");
    const stopsBefore = qb.stops;
    const startsBefore = qb.starts;
    await staging.reconcile();
    assert.equal(qb.stops, stopsBefore + 1);
    assert.equal(qb.starts, startsBefore);
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.stopped);
    assert.equal(step.error, "CANCELLED");
    assert.equal(step.progress, 1250);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
    await staging.reconcile();
    assert.equal(qb.stops, stopsBefore + 1);
  });
});

test("revocation stops managed staging before start and during download", async () => {
  for (const mode of ["before-start", "downloading"] as const) {
    await withSchema(async (state) => {
      await seed(state);
      const { requests } = await stageAuthorized(state, "revoke-stage-" + mode);
      await state.pool.query("insert into trusted_sources values($1,$2,$3)", [
        "telegram:42",
        "movie",
        "prowlarr/SyntheticSource",
      ]);
      await state.pool.query(
        "update discoveries set accepted=true where request=$1 and key=$2",
        [REQ, KEY],
      );
      const storage = fakeStorage();
      const qb = fakeQb(HASH);
      const staging = new Staging(state, storage.storage, qb.qb);
      await staging.reconcile();
      qb.ready([video(), subtitle()], "stoppedDL");
      if (mode === "downloading") {
        await staging.reconcile();
        assert.equal((await getStep(state))!.state, STAGING.downloading);
        qb.setFiles([video(0, { progress: 0.5, priority: 1 }), subtitle(1, { priority: 0 })]);
        qb.setState("downloading");
      }
      const reply = await requests.handle(
        "telegram:42",
        "revoke-msg-" + mode,
        `/revoke ${short} ${keyShort}`,
      );
      assert.match(reply.text, /Revoked prowlarr\/SyntheticSource for movie/);
      assert.equal(await trustedCount(state), 0);
      assert.equal((await getDiscovery(state)).accepted, false);
      assert.equal((await getStep(state))!.state, STAGING.stopping);
      assert.equal((await getStep(state))!.error, "REVOKED");
      const startsBefore = qb.starts;
      await staging.reconcile();
      assert.equal(qb.starts, startsBefore);
      assert.ok(qb.stops >= 1);
      const step = (await getStep(state))!;
      assert.equal(step.state, STAGING.stopped);
      assert.equal(step.error, "REVOKED");
      assert.equal((await getAsset(state))!.state, "needs_source");
      assert.equal(await sourceCount(state), 0);
    });
  }
});

test("revocation without a standing issuer still stops staged discovery", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { requests } = await stageAuthorized(state, "revoke-unknown");
    const release = await getRelease(state);
    delete release.issuer;
    await setRelease(state, release);
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    const reply = await requests.handle(
      "telegram:42",
      "revoke-unknown-msg",
      `/revoke ${short} ${keyShort}`,
    );
    assert.match(reply.text, /Revoked pre-verification staging/);
    assert.equal((await getDiscovery(state)).accepted, false);
    assert.equal((await getStep(state))!.error, "REVOKED");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.stopped);
    assert.equal(qb.starts, 0);
    assert.ok(qb.stops >= 1);
  });
});

test("revocation with a known issuer but no standing trust still stops staged authorization", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { requests } = await stageAuthorized(state, "revoke-no-trust");
    assert.equal((await getDiscovery(state)).accepted, true);
    assert.equal(await trustedCount(state), 0);
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    const reply = await requests.handle(
      "telegram:42",
      "revoke-no-trust-msg",
      `/revoke ${short} ${keyShort}`,
    );
    assert.match(reply.text, /Revoked pre-verification staging/);
    assert.doesNotMatch(reply.text, /Revoked prowlarr\//);
    assert.equal((await getDiscovery(state)).accepted, false);
    assert.equal(await trustedCount(state), 0);
    assert.equal((await getStep(state))!.state, STAGING.stopping);
    assert.equal((await getStep(state))!.error, "REVOKED");
    const starts = qb.starts;
    await staging.reconcile();
    assert.equal(qb.starts, starts);
    assert.equal((await getStep(state))!.state, STAGING.stopped);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
  });
});

test("rejection stops managed staging and unsafe metadata is refused after stopping", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { requests } = await stageAuthorized(state, "reject-stage");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    qb.setState("downloading");
    const reply = await requests.handle("telegram:42", "reject-msg", `/reject ${short} ${keyShort}`);
    assert.match(reply.text, /Rejected/);
    assert.equal((await getDiscovery(state)).rejected, true);
    assert.equal((await getStep(state))!.state, STAGING.stopping);
    assert.equal((await getStep(state))!.error, "REJECTED");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.stopped);
    assert.equal((await getStep(state))!.error, "REJECTED");
    assert.equal(qb.starts, 1);
  });

  for (const { files, error } of [
    { files: [video(0, { name: "../escape.mkv" })], error: "UNSAFE_PATH" },
    {
      files: [video(0), video(2, { name: "Synthetic Feature (2021)/sample.mkv" })],
      error: "STAGING_AMBIGUOUS_VIDEO",
    },
    {
      files: [video(0), subtitle(1, { name: "Synthetic Feature (2021)/payload.bin" })],
      error: "STAGING_UNEXPECTED_FILES",
    },
    {
      files: [video(0, { name: "Synthetic Feature (2021)/trailer.mkv" })],
      error: "STAGING_NOT_FEATURE",
    },
    { files: [video(0, { progress: -0.1 })], error: "STAGING_UNSAFE_METADATA" },
  ] as const) {
    await withSchema(async (state) => {
      await seed(state);
      await stageAuthorized(state, "unsafe-" + error);
      const unsafeStorage = fakeStorage();
      const unsafeQb = fakeQb(HASH);
      const unsafeStaging = new Staging(state, unsafeStorage.storage, unsafeQb.qb);
      await unsafeStaging.reconcile();
      unsafeQb.ready(files, "stoppedDL");
      await unsafeStaging.reconcile();
      const step = (await getStep(state))!;
      assert.equal(step.state, STAGING.failed);
      assert.equal(step.error, error);
      assert.equal(unsafeQb.starts, 0);
      assert.equal(unsafeQb.priorities.length, 0);
      assert.ok(unsafeQb.stops >= 1);
      assert.equal((await getAsset(state))!.state, "needs_source");
      assert.equal(await sourceCount(state), 0);
    });
  }
});

test("priority drift during download fails closed, stops managed staging and never publishes", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "priority-stage");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    qb.setFiles([video(0, { progress: 0.5, priority: 0 }), subtitle(1, { progress: 0, priority: 1 })]);
    qb.setState("downloading");
    await staging.reconcile();
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.failed);
    assert.equal(step.error, "SELECTION_NOT_CONFIRMED");
    assert.ok(qb.stops >= 1);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
  });
});

test("staging waiting states stall on progress_at and tolerate rising checking progress", async () => {
  const minute = 60 * 1000;
  for (const waiting of ["metaDL", "allocating", "queuedForChecking"]) {
    await withSchema(async (state) => {
      await seed(state);
      await stageAuthorized(state, "stall-" + waiting);
      const storage = fakeStorage();
      const qb = fakeQb(HASH);
      const staging = new Staging(state, storage.storage, qb.qb);
      await staging.reconcile();
      qb.setState(waiting);
      await setStepTiming(state, {
        progress_at: new Date(Date.now() - 31 * minute),
        changed: new Date(),
      });
      await staging.reconcile();
      const step = (await getStep(state))!;
      assert.equal(step.state, STAGING.failed, waiting);
      assert.equal(step.error, "STALLED", waiting);
    });
  }
  for (const checking of ["checkingDL", "checkingResumeData", "moving"]) {
    await withSchema(async (state) => {
      await seed(state);
      await stageAuthorized(state, "long-" + checking);
      const storage = fakeStorage();
      const qb = fakeQb(HASH);
      const staging = new Staging(state, storage.storage, qb.qb);
      await staging.reconcile();
      qb.ready([video(0, { progress: checking === "moving" ? 1 : 0.5 })], checking);
      await setStepTiming(state, { progress_at: new Date(Date.now() - 31 * minute) });
      await staging.reconcile();
      let step = (await getStep(state))!;
      assert.equal(step.state, STAGING.preparing, checking);
      assert.equal(step.error, null, checking);
      await setStepTiming(state, { progress_at: new Date(Date.now() - 7 * 60 * minute) });
      await staging.reconcile();
      step = (await getStep(state))!;
      assert.equal(step.state, STAGING.failed, checking);
      assert.equal(step.error, "STALLED", checking);
    });
  }
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "rising-check");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(0, { progress: 0.5 })], "checkingDL");
    await setStepTiming(state, { progress_at: new Date(Date.now() - 7 * 60 * minute) });
    await staging.reconcile();
    let step = (await getStep(state))!;
    assert.equal(step.state, STAGING.preparing);
    assert.equal(step.error, null);
    assert.equal(step.progress, 2500);
    assert.ok(step.progress_at.getTime() > Date.now() - minute);
    await setStepTiming(state, { progress_at: new Date(Date.now() - 7 * 60 * minute) });
    qb.setFiles([video(0, { progress: 0.6 })]);
    await staging.reconcile();
    step = (await getStep(state))!;
    assert.equal(step.state, STAGING.preparing);
    assert.equal(step.error, null);
    assert.equal(step.progress, 3000);
    assert.ok(step.progress_at.getTime() > Date.now() - minute);
  });
});

test("staging running downloads stall on progress_at but tolerate app downtime and clock jumps", async () => {
  const minute = 60 * 1000;
  const start = async (
    name: string,
    run: (state: State, qb: ReturnType<typeof fakeQb>, staging: Staging) => Promise<void>,
  ) => {
    await withSchema(async (state) => {
      await seed(state);
      await stageAuthorized(state, name);
      const storage = fakeStorage();
      const qb = fakeQb(HASH);
      const staging = new Staging(state, storage.storage, qb.qb);
      await staging.reconcile();
      qb.ready([video(0, { progress: 0.5 })], "downloading");
      await staging.reconcile();
      assert.equal((await getStep(state))!.state, STAGING.downloading);
      await run(state, qb, staging);
    });
  };
  await start("running-stall", async (state, _qb, staging) => {
    await setStepTiming(state, {
      progress_at: new Date(Date.now() - 31 * minute),
      changed: new Date(),
    });
    await staging.reconcile();
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.failed);
    assert.equal(step.error, "STALLED");
  });
  for (const label of ["app-off", "clock-jump"]) {
    await start("running-" + label, async (state, qb, staging) => {
      await setStepTiming(state, {
        progress_at: new Date(Date.now() - 7 * 60 * minute),
        changed: new Date(Date.now() - 7 * 60 * minute),
      });
      await staging.reconcile();
      let step = (await getStep(state))!;
      assert.equal(step.state, STAGING.downloading, label);
      assert.equal(step.error, null, label);
      assert.ok(step.progress_at.getTime() > Date.now() - minute, label);
      await setStepTiming(state, {
        progress_at: new Date(Date.now() - 31 * minute),
        changed: new Date(),
      });
      qb.setFiles([video(0, { progress: 0.6 })]);
      await staging.reconcile();
      step = (await getStep(state))!;
      assert.equal(step.state, STAGING.downloading, label);
      assert.equal(step.progress, 3000, label);
      assert.ok(step.progress_at.getTime() > Date.now() - minute, label);
    });
  }
});

test("staging tolerates additive trust, approve, pack and acquire changes but stops on cancel", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { requests } = await stageAuthorized(state, "additive-stage");
    await patchRelease(state, { grant: "synthetic-grant", extra: true, bytes: 5000 });
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    for (const [mid, text, expected] of [
      ["additive-trust", `/trust ${short} ${keyShort}`, /Trusted/],
      ["additive-approve", `/approve ${short} ${keyShort}`, /Approved/],
      ["additive-pack", `/pack ${short} ${keyShort}`, /Allowed the entire/],
      ["additive-acquire", `/acquire ${short}`, /Acquisition enabled/],
    ] as const) {
      const reply = await requests.handle("telegram:42", mid, text);
      assert.match(reply.text, expected);
    }
    qb.setFiles([video(0, { progress: 0.5, priority: 1 }), subtitle(1, { priority: 0 })]);
    qb.setState("downloading");
    const stopsBefore = qb.stops;
    await staging.reconcile();
    assert.equal(qb.stops, stopsBefore);
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    assert.equal((await getStep(state))!.progress, 2500);
    const cancelled = await requests.handle("telegram:42", "additive-cancel", `/cancel ${short}`);
    assert.match(cancelled.text, /Active managed transfers will stop/);
    await staging.reconcile();
    assert.equal((await getStep(state))!.state, STAGING.stopped);
    assert.equal((await getStep(state))!.error, "CANCELLED");
  });
});

test("terminal prestaged rows do not starve active staging and SQL reads request ownership", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "starvation-stage");
    await state.pool.query("update acquisition_steps set changed=$2 where asset=$1", [
      ASSET,
      new Date(100),
    ]);
    const base = await getDiscovery(state);
    for (let i = 0; i < 30; i++) {
      const asset = "cccccccc-cccc-4ccc-8ccc-" + String(i).padStart(12, "0");
      const key = "f" + String(i).padStart(23, "0");
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,2,$3,'needs_source')",
        [asset, TITLE, i + 1],
      );
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,rejected,accepted,pack,priority) values($1,$2,$3::jsonb,$4::jsonb,1,false,false,false,0)",
        [REQ, key, JSON.stringify(base.release), JSON.stringify(base.decision)],
      );
      const at = new Date(i);
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state,progress,revision,error,changed,progress_at,failures) values($1,$2,$3,$4,5000,$5,null,$6,$7,0)",
        [asset, REQ, key, STAGING.staged, SEARCH_REVISION, at, at],
      );
    }
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    assert.equal(qb.adds.length, 1);
    assert.equal((await getStep(state))!.state, STAGING.preparing);
    assert.equal((await getStep(state))!.error, null);
    assert.equal(
      Number(
        (
          await state.pool.query(
            "select count(*)::int as count from acquisition_steps where request=$1 and state=$2",
            [REQ, STAGING.staged],
          )
        ).rows[0].count,
      ),
      30,
    );

    qb.ready([video(), subtitle()], "stoppedDL");
    await staging.reconcile();
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.downloading);
    assert.equal(step.request, REQ);
    assert.equal(step.key, KEY);
    assert.equal(qb.starts, 1);
    const request = (
      await state.pool.query("select actor,units from requests where id=$1", [REQ])
    ).rows[0];
    assert.equal(request.actor, "telegram:42");
    assert.deepEqual(request.units, [1]);
  });
});

test("preparing adopts an existing complete managed single MKV stoppedUP without start or add", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "adopt-complete");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    qb.ready(
      [video(0, { progress: 1, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })],
      "stoppedUP",
    );
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.staged);
    assert.equal(step.progress, 5000);
    assert.equal(step.error, null);
    assert.equal(qb.state, "stoppedUP");
    assert.equal(qb.adds.length, 0);
    assert.equal(qb.starts, 0);
    assert.equal(qb.stops, 0);
    assert.equal(qb.priorities.length, 0);
    assert.equal(storage.verifies.length >= 2, true);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
    assert.equal((await getDiscovery(state)).accepted, true);
    assert.equal((await getDiscovery(state)).pack, false);
    assert.equal(await trustedCount(state), 0);
    assert.equal((await getSearch(state)).enabled, false);
    const calls = qb.calls.length;
    assert.equal(await staging.reconcile(), 0);
    assert.equal(qb.calls.length, calls);
    assert.equal(qb.adds.length, 0);
    assert.equal(qb.starts, 0);
  });
});

test("partial stoppedUP fails closed without start or add", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "adopt-partial");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    qb.ready(
      [video(0, { progress: 0.5, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })],
      "stoppedUP",
    );
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.failed);
    assert.equal(step.error, "STAGING_INCOMPLETE");
    assert.equal(qb.adds.length, 0);
    assert.equal(qb.starts, 0);
    assert.equal(qb.priorities.length, 0);
    assert.ok(qb.stops >= 1);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
  });
});

test("stoppedUP with wrong priorities fails closed without start or add", async () => {
  await withSchema(async (state) => {
    await seed(state);
    await stageAuthorized(state, "adopt-priority");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    qb.ready(
      [video(0, { progress: 1, priority: 0 }), subtitle(1, { progress: 1, priority: 1 })],
      "stoppedUP",
    );
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.failed);
    assert.equal(step.error, "SELECTION_NOT_CONFIRMED");
    assert.equal(qb.adds.length, 0);
    assert.equal(qb.starts, 0);
    assert.equal(qb.priorities.length, 0);
    assert.ok(qb.stops >= 1);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
  });
});

test("stoppedUP revoked before adoption transition stops without start or add", async () => {
  await withSchema(async (state) => {
    await seed(state);
    const { requests } = await stageAuthorized(state, "adopt-revoked");
    await state.pool.query("insert into trusted_sources values($1,$2,$3)", [
      "telegram:42",
      "movie",
      "prowlarr/SyntheticSource",
    ]);
    await state.pool.query("update discoveries set accepted=true where request=$1 and key=$2", [
      REQ,
      KEY,
    ]);
    const storage = fakeStorage();
    const qb = fakeQb(HASH, {
      onInfo: async (count) => {
        if (count === 1) {
          const reply = await requests.handle(
            "telegram:42",
            "adopt-revoke-msg",
            `/revoke ${short} ${keyShort}`,
          );
          assert.match(reply.text, /Revoked prowlarr\/SyntheticSource for movie/);
        }
      },
    });
    qb.ready(
      [video(0, { progress: 1, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })],
      "stoppedUP",
    );
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.stopped);
    assert.equal(step.error, "REVOKED");
    assert.equal(qb.adds.length, 0);
    assert.equal(qb.starts, 0);
    assert.equal(qb.priorities.length, 0);
    assert.ok(qb.stops >= 1);
    assert.equal(await trustedCount(state), 0);
    assert.equal((await getAsset(state))!.state, "needs_source");
    assert.equal(await sourceCount(state), 0);
  });
});

test("fresh all-priority-1 558-file season pack selects only the requested episode", async () => {
  await withSchema(async (state) => {
    await seedSeasonPack(state);
    await stageSeasonPackAuthorized(state, "fresh-pack");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);

    await staging.reconcile();
    assert.equal(qb.adds.length, 1);
    const files = seasonPackFiles();
    assert.equal(files.length, 558);
    assert.ok(files.every((file) => file.priority === 1));
    qb.ready(files, "stoppedDL");
    await staging.reconcile();

    assert.equal(qb.starts, 1);
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    assert.deepEqual(
      qb.files.filter((file) => file.priority > 0).map((file) => file.index),
      [0],
    );
    assert.ok(qb.files.every((file) => file.priority === (file.index === 0 ? 1 : 0)));
    assert.deepEqual(qb.priorities[0], {
      id: files
        .slice(1)
        .map((file) => file.index)
        .join("|"),
      priority: "0",
    });
    assert.deepEqual(qb.priorities[1], { id: "0", priority: "1" });
    assert.deepEqual(await selections(state), [0]);
  });
});

test("explicit episode selections accumulate on the same torrent hash without deselecting", async () => {
  await withSchema(async (state) => {
    await seedSeasonPack(state);
    await stageSeasonPackAuthorized(state, "accumulate-pack");
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(state, storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready(seasonPackFiles(), "stoppedDL");
    await staging.reconcile();
    assert.deepEqual(await selections(state), [0]);

    await state.pool.query("update requests set units=$2 where id=$1", [REQ, [2]]);
    await state.pool.query("update assets set unit=2 where id=$1", [ASSET]);
    await resetStepPreparing(state);
    qb.setState("stoppedDL");
    const before = qb.starts;
    await staging.reconcile();

    assert.equal(qb.starts, before + 1);
    assert.equal((await getStep(state))!.state, STAGING.downloading);
    assert.deepEqual(
      qb.files.filter((file) => file.priority > 0).map((file) => file.index),
      [0, 1],
    );
    assert.ok(qb.files.every((file) => file.priority === (file.index <= 1 ? 1 : 0)));
    assert.deepEqual(await selections(state), [0, 1]);
    const secondStart = qb.priorities.slice(-2);
    assert.ok(
      !secondStart.some((entry) => entry.id === "0" && entry.priority === "0"),
      "Episode 01 must not be deselected",
    );
    assert.ok(secondStart.some((entry) => entry.id === "0|1" && entry.priority === "1"));
  });
});

test("stage command authorizes a Telegram TV season-pack episode discovery once without standing trust", async () => {
  await withSchema(async (state) => {
    await seedSeasonPack(state);
    const requests = new Requests(state);
    const reply = await requests.handle(
      "telegram:42",
      crypto.randomUUID(),
      `/stage ${REQ.slice(0, 8)} ${KEY.slice(0, 12)} CONFIRM`,
    );
    assert.match(reply.text, /Pre-verification staging authorized once/);
    assert.match(reply.text, /No standing trust, other source, pack, subtitle/);
    const step = (await getStep(state))!;
    assert.equal(step.state, STAGING.preparing);
    assert.equal(step.revision, (await getSearch(state)).revision);
    assert.equal((await getDiscovery(state)).accepted, true);
    assert.equal(await trustedCount(state), 0);
    assert.equal(await sourceCount(state), 0);
  });
});
