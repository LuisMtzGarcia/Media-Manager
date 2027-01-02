// Isolated PostgreSQL verification for book monitoring. Every data connection
// uses a generated disposable test schema via withSchema; no public schema,
// network, live service, media, filesystem or credentials are touched.
import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { manifest } from "../packages/core/grants";
import { Releases } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { Searches, type Job } from "../packages/core/search";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

type FollowRow = {
  actor: string;
  title: string;
  season: number;
  enabled: boolean;
  requested: number[];
  downloaded: number[];
  watched: number[];
  checked: Date | null;
};
type RequestRow = {
  id: string;
  actor: string;
  title: string;
  season: number;
  units: number[];
  created: Date;
  notified: boolean;
};
type AssetRow = {
  id: string;
  title: string;
  season: number;
  unit: number;
  state: string;
};
type MonitorRow = {
  actor: string;
  title: string;
  season: number;
  state: string;
  status: string;
  seen: number[];
  complete: boolean;
  autoAcquire: boolean;
  packState: Record<string, unknown>;
  publicationFloor: number | null;
  futureOnly: boolean;
  checked: Date | null;
  error: string | null;
};
type SearchRow = {
  request: string;
  phase: string;
  enabled: boolean;
  due: Date;
  expires: Date;
  attempt: number;
  revision: number;
  changed: Date;
  summary: string;
};
type DiscoveryRow = {
  request: string;
  key: string;
  release: Record<string, unknown>;
  decision: Record<string, unknown>;
  attempt: number;
  priority: number;
  rejected: boolean;
  accepted: boolean;
  pack: boolean;
};
type StepRow = {
  asset: string;
  request: string;
  key: string;
  state: string;
  revision: number;
  progress_at: Date;
  progress: number;
  error?: string | null;
};
type MangaIntentRow = {
  actor: string;
  title: string;
  season: number;
  scope: string;
  chapter: number | null;
  status: string;
  request?: string | null;
};

// Thin PostgreSQL accessors for the persisted book-monitor state. All reads go
// through the disposable schema connection; nothing is cached in memory.
class PgDB {
  constructor(readonly state: State) {}

  asState() {
    return this.state;
  }

  async advance(ms: number) {
    // Emulate elapsed time by moving previously stored timestamps into the past
    // relative to the real database clock used by prod queries.
    const interval = "$1 * interval '1 millisecond'";
    await this.state.pool.query(
      `update follows set checked=checked - ${interval} where checked is not null`,
      [ms],
    );
    await this.state.pool.query(
      `update book_monitors set checked=checked - ${interval} where checked is not null`,
      [ms],
    );
    await this.state.pool.query(
      `update searches set due=due - ${interval},expires=expires - ${interval},changed=changed - ${interval}`,
      [ms],
    );
    await this.state.pool.query(`update requests set created=created - ${interval}`, [ms]);
  }

  async addTitle(title: Title) {
    await this.state.tx(async (db) => this.state.put(db, title));
  }

  async addTrusted(key: string) {
    const [actor, kind, ...identity] = key.split("|");
    await this.state.pool.query(
      "insert into trusted_sources(actor,kind,identity) values($1,$2,$3) on conflict do nothing",
      [actor, kind, identity.join("|")],
    );
  }

  async trustedSourceCount() {
    return Number(
      (await this.state.pool.query("select count(*)::int n from trusted_sources")).rows[0].n,
    );
  }

  async sourceCount() {
    return Number(
      (await this.state.pool.query("select count(*)::int n from sources")).rows[0].n,
    );
  }

  async stepCount() {
    return Number(
      (await this.state.pool.query("select count(*)::int n from acquisition_steps")).rows[0].n,
    );
  }

  async discoveryCount() {
    return Number(
      (await this.state.pool.query("select count(*)::int n from discoveries")).rows[0].n,
    );
  }

  async seedConversation(actor: string, context: unknown) {
    await this.state.pool.query(
      "insert into conversations(actor,context) values($1,$2) on conflict(actor) do update set context=excluded.context",
      [actor, context],
    );
  }

  async seedMonitor(row: MonitorRow) {
    await this.state.pool.query(
      "insert into book_monitors(actor,title,season,state,status,seen,complete,auto_acquire,pack_state,publication_floor,future_only,checked,error) values($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13) on conflict(actor,title,season) do update set state=excluded.state,status=excluded.status,seen=excluded.seen,complete=excluded.complete,auto_acquire=excluded.auto_acquire,pack_state=excluded.pack_state,publication_floor=excluded.publication_floor,future_only=excluded.future_only,checked=excluded.checked,error=excluded.error",
      [
        row.actor,
        row.title,
        row.season,
        row.state,
        row.status,
        row.seen,
        row.complete,
        row.autoAcquire,
        JSON.stringify(row.packState),
        row.publicationFloor,
        row.futureOnly,
        row.checked,
        row.error,
      ],
    );
  }

  async resetFollowChecked(actor: string, title: string, season = 1) {
    await this.state.pool.query(
      "update follows set checked=null where actor=$1 and title=$2 and season=$3",
      [actor, title, season],
    );
  }

  async follow(actor: string, title: string, season = 1) {
    const row = (
      await this.state.pool.query(
        "select actor,title,season,enabled,requested,downloaded,watched,checked from follows where actor=$1 and title=$2 and season=$3",
        [actor, title, season],
      )
    ).rows[0];
    return row as FollowRow | undefined;
  }

  async follows() {
    return (
      await this.state.pool.query(
        "select actor,title,season,enabled,requested,downloaded,watched,checked from follows order by actor,title,season",
      )
    ).rows as FollowRow[];
  }

  async asset(title: string, season: number, unit: number) {
    const row = (
      await this.state.pool.query(
        "select id,title,season,unit,state from assets where title=$1 and season=$2 and unit=$3",
        [title, season, unit],
      )
    ).rows[0];
    return row as AssetRow | undefined;
  }

  async assets() {
    return (
      await this.state.pool.query(
        "select id,title,season,unit,state from assets order by title,season,unit",
      )
    ).rows as AssetRow[];
  }

  async requests() {
    return (
      await this.state.pool.query(
        "select id,actor,title,season,units,created,notified from requests order by created,id",
      )
    ).rows as RequestRow[];
  }

  async search(request: string) {
    const row = (
      await this.state.pool.query(
        "select request,phase,enabled,due,expires,attempt,revision,changed,summary from searches where request=$1",
        [request],
      )
    ).rows[0];
    return row as SearchRow | undefined;
  }

  private mapMonitor(row: Record<string, unknown>): MonitorRow {
    const raw = row.pack_state;
    const packState =
      typeof raw === "string"
        ? (JSON.parse(raw) as Record<string, unknown>)
        : ((raw as Record<string, unknown> | null) ?? {});
    return {
      actor: String(row.actor),
      title: String(row.title),
      season: Number(row.season),
      state: String(row.state),
      status: String(row.status),
      seen: ((row.seen as number[] | null) ?? []).map(Number),
      complete: Boolean(row.complete),
      autoAcquire: Boolean(row.auto_acquire),
      packState,
      publicationFloor:
        row.publication_floor === null || row.publication_floor === undefined
          ? null
          : Number(row.publication_floor),
      futureOnly: Boolean(row.future_only),
      checked: (row.checked as Date | null) ?? null,
      error: (row.error as string | null) ?? null,
    };
  }

  async monitor(actor: string, title: string, season = 1) {
    const row = (
      await this.state.pool.query(
        "select actor,title,season,state,status,seen,complete,auto_acquire,pack_state,publication_floor,future_only,checked,error from book_monitors where actor=$1 and title=$2 and season=$3",
        [actor, title, season],
      )
    ).rows[0];
    return row ? this.mapMonitor(row) : undefined;
  }

  async monitors() {
    const rows = (
      await this.state.pool.query(
        "select actor,title,season,state,status,seen,complete,auto_acquire,pack_state,publication_floor,future_only,checked,error from book_monitors order by actor,title,season",
      )
    ).rows;
    return rows.map((row) => this.mapMonitor(row));
  }

  async discoveries() {
    return (
      await this.state.pool.query(
        "select request,key,release,decision,attempt,priority,rejected,accepted,pack from discoveries order by request,priority,key",
      )
    ).rows as DiscoveryRow[];
  }

  async step(asset: string) {
    const row = (
      await this.state.pool.query(
        "select asset,request,key,state,revision,progress_at,progress,error from acquisition_steps where asset=$1",
        [asset],
      )
    ).rows[0];
    return row as StepRow | undefined;
  }

  async steps() {
    return (
      await this.state.pool.query(
        "select asset,request,key,state,revision,progress_at,progress,error from acquisition_steps order by asset",
      )
    ).rows as StepRow[];
  }

  async mangaIntent(key: string) {
    const [actor, title, ...rest] = key.split("|");
    const row = (
      await this.state.pool.query(
        "select actor,title,season,scope,chapter,status,request from manga_intents where actor=$1 and title=$2 and season=$3",
        [actor, title, Number(rest.join("|"))],
      )
    ).rows[0];
    return row as MangaIntentRow | undefined;
  }

  async hasMangaIntent(key: string) {
    return (await this.mangaIntent(key)) !== undefined;
  }
}

async function ask(
  requests: Requests,
  text: string,
  actor = "local",
  mid = crypto.randomUUID(),
) {
  return requests.handle(actor, mid, text);
}

async function confirm(requests: Requests, titleName: string, actor = "local") {
  const offer = await ask(requests, "Download " + titleName, actor);
  assert.match(offer.text, /1/);
  const accepted = await ask(requests, "yes", actor);
  assert.ok(accepted.request);
  return accepted.request;
}

async function addTitle(db: PgDB, title: Title) {
  await db.addTitle(title);
}

function bookGrant(title: Title, unit: number, issuer = "Synthetic Press") {
  return manifest([
    {
      title: title.id,
      year: title.year,
      kind: title.kind,
      season: 1,
      unit,
      issuer,
      name: `${title.name} #${unit} (${title.year}) (Digital) (English)`,
      authorized: true,
      bytes: 1024 + unit,
      sha256: "a".repeat(64),
      via: { type: "local", file: `${title.id.replace(/[^a-z0-9]/gi, "-")}-${unit}.cbz` },
    },
  ])[0];
}

function bookTransport(state?: State) {
  const transfers: Job[] = [];
  return {
    transfers,
    transport: {
      async transfer(job: Job, active: () => Promise<boolean>) {
        assert.equal(await active(), true);
        transfers.push(job);
        if (state) {
          // A real transport binds a verified source before reporting bound;
          // Searches only marks the step bound when that persisted source exists.
          const hash = "b".repeat(64);
          await state.pool.query("update assets set hash=$2 where id=$1", [job.asset, hash]);
          await state.pool.query(
            "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'verified',1,'{}'::jsonb) on conflict (asset) do nothing",
            [job.asset, hash],
          );
        }
        return "bound" as const;
      },
      async stop(_job: Job) {},
    },
  };
}

test("book follow baselines safely, schedules the exact new issue, and repeats idempotently", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:lantern",
      name: "Lantern Diary",
      year: 2026,
      kind: "manga",
      aliases: [],
      released: 3,
    };
    await addTitle(db, title);
    const state = db.asState();
    const requests = new Requests(state);
    const original = await confirm(requests, "Lantern Diary sample");
    assert.deepEqual((await db.requests()).find((row) => row.id === original)?.units, [1, 2, 3]);

    const followed = await ask(requests, `/follow ${original.slice(0, 8)}`);
    assert.match(followed.text, /Monitoring enabled\. Following Lantern Diary/);
    assert.equal((await db.follow("local", title.id))?.enabled, true);
    assert.equal((await db.follow("local", title.id))?.checked, null, "explicit follow is immediately due");
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 3]);
    assert.equal((await db.monitor("local", title.id))?.autoAcquire, true);

    let feed = [1, 2, 3];
    let calls = 0;
    const releases = new Releases(state, async () => {
      throw Error("NO_NETWORK");
    }, async (queried, http) => {
      calls++;
      assert.equal(queried.id, title.id);
      assert.equal(typeof http, "function");
      return [...feed];
    });

    assert.equal(await releases.checkBooks(), 1, "first scan runs without waiting an hour");
    assert.equal(calls, 1);
    assert.equal((await db.requests()).length, 1, "baseline must not backfill already requested units");
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 3]);
    assert.equal((await db.monitor("local", title.id))?.state, "active");

    await db.advance(2 * 3600000);
    feed = [1, 2, 3, 5, 5];
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 2);
    const newRequest = (await db.requests())[1];
    assert.deepEqual(newRequest.units, [5], "only exact feed units, never inferred gap 4");
    assert.equal(newRequest.actor, "local");
    assert.equal((await db.asset(title.id, 1, 5))?.state, "needs_source");
    assert.equal(await db.asset(title.id, 1, 4), undefined);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 3, 5]);

    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 2, "repeated scan must not duplicate the new issue");
    assert.equal((await db.assets()).filter((asset) => asset.title === title.id).length, 4);

    await db.advance(2 * 3600000);
    feed = [1, 2, 3, 4, 5];
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual((await db.requests())[2]?.units, [4], "late explicit unit is exact, not a watermark");

    await db.advance(2 * 3600000);
    feed = [1, 2, 3, 4, 5, 6];
    // Both concurrent scans must select the due row before either can commit;
    // gate both feed lookups so the race is deterministic over real PG.
    let arrived = 0;
    let releaseBoth!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const concurrentReleases = new Releases(state, fetch, async (queried, http) => {
      calls++;
      assert.equal(queried.id, title.id);
      assert.equal(typeof http, "function");
      arrived++;
      if (arrived === 2) releaseBoth();
      await bothArrived;
      return [...feed];
    });
    const concurrent = await Promise.all([
      concurrentReleases.checkBooks(),
      concurrentReleases.checkBooks(),
    ]);
    assert.deepEqual(concurrent, [1, 1]);
    assert.equal((await db.requests()).length, 4);
    assert.deepEqual(
      (await db.requests()).filter((row) => row.units.includes(6)).map((row) => row.units),
      [[6]],
    );
    assert.equal(calls, 6);
  });
});
test("book follow was stopped by owner request id and remains silent", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "comic:tide",
      name: "Tide Ledger",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const request = await confirm(requests, "Tide Ledger");
    assert.match((await ask(requests, `/follow ${request}`)).text, /Monitoring enabled/);
    await db.advance(2 * 3600000);
    let feed = [1, 2];
    let calls = 0;
    const releases = new Releases(db.asState(), fetch, async () => {
      calls++;
      return [...feed];
    });
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2]);

    assert.match((await ask(requests, `/unfollow ${request.slice(0, 8)}`)).text, /Stopped monitoring/);
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal((await db.monitor("local", title.id))?.state, "stopped");

    await db.advance(4 * 3600000);
    feed = [1, 2, 3, 4];
    assert.equal(await releases.checkBooks(), 0);
    assert.equal(calls, 1, "stopped monitor must not call the feed again");
    assert.equal((await db.requests()).length, 1);
    assert.equal(await db.asset(title.id, 1, 3), undefined);

    // Re-enabling is immediately due against the known catalog baseline, not a stale clock.
    assert.match((await ask(requests, `/follow ${request}`)).text, /Monitoring enabled/);
    assert.equal((await db.follow("local", title.id))?.checked, null);
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual((await db.requests())[1]?.units, [3, 4]);
    assert.equal((await db.asset(title.id, 1, 3))?.state, "needs_source");
    feed = [1, 2, 3, 4, 5];
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual((await db.requests())[2]?.units, [5]);
  });
});
test("book follow isolates owners, rejects foreign requests and ignores unrelated titles", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const shared: Title = {
      id: "comic:shared",
      name: "Shared Signal",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
    };
    const other: Title = {
      id: "manga:other",
      name: "Other Pages",
      year: 2026,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await addTitle(db, shared);
    await addTitle(db, other);
    const requests = new Requests(db.asState());
    const localRequest = await confirm(requests, "Shared Signal", "local");
    const telegramRequest = await confirm(requests, "Shared Signal", "telegram:42");
    const otherRequest = await confirm(requests, "Other Pages sample", "local");

    const foreign = await ask(requests, `/follow ${localRequest}`, "telegram:42");
    assert.match(foreign.text, /No matching confirmed request/);
    assert.equal((await db.follow("telegram:42", shared.id))?.enabled, false);
    assert.match((await ask(requests, `/follow ${localRequest}`, "local")).text, /Monitoring enabled/);
    assert.equal((await db.follow("local", shared.id))?.enabled, true);

    // The second owner opts in with its own confirmed request before the baseline scan.
    assert.match(
      (await ask(requests, `/follow ${telegramRequest.slice(0, 8)}`, "telegram:42")).text,
      /Monitoring enabled/,
    );
    assert.match((await ask(requests, `/follow ${localRequest}`, "local")).text, /Already following/);
    let feed = new Map([
      [shared.id, [1, 2]],
      [other.id, [1, 2]],
    ]);
    const queried: string[] = [];
    const releases = new Releases(db.asState(), fetch, async (title) => {
      queried.push(title.id);
      return [...(feed.get(title.id) ?? [])];
    });
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 2);
    assert.deepEqual(queried, [shared.id]);
    assert.equal((await db.requests()).length, 3);

    await db.advance(2 * 3600000);
    feed = new Map([
      [shared.id, [1, 2, 3]],
      [other.id, [1, 2, 3]],
    ]);
    assert.equal(await releases.checkBooks(), 2);
    assert.deepEqual(queried, [shared.id, shared.id]);
    const newForShared = (await db.requests()).filter((row) => row.title === shared.id && row.units.includes(3));
    assert.deepEqual(
      newForShared.map((row) => [row.actor, row.units]).sort(),
      [
        ["local", [3]],
        ["telegram:42", [3]],
      ],
    );
    assert.equal(
      (await db.requests()).some((row) => row.title === other.id && row.units.includes(3)),
      false,
    );
    assert.equal(await db.asset(other.id, 1, 3), undefined);

    await db.advance(2 * 3600000);
    feed = new Map([
      [shared.id, [1, 2, 3]],
      [other.id, [1, 2, 3]],
    ]);
    assert.equal(await releases.checkBooks(), 2);
    assert.match((await ask(requests, `/unfollow ${localRequest}`, "local")).text, /Stopped monitoring/);
    assert.equal((await db.follow("local", shared.id))?.enabled, false);
    assert.equal((await db.follow("telegram:42", shared.id))?.enabled, true);
    await db.advance(2 * 3600000);
    feed = new Map([
      [shared.id, [1, 2, 3, 4]],
      [other.id, [1, 2, 3]],
    ]);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.asset(shared.id, 1, 4))?.state, "needs_source");
    assert.deepEqual(
      (await db.requests()).filter((row) => row.units.includes(4)).map((row) => [row.actor, row.units]),
      [["telegram:42", [4]]],
    );
    // Another owner's confirmed request cannot be followed with a title-only command.
    assert.match(
      (await ask(requests, `/follow ${otherRequest}`, "telegram:42")).text,
      /No matching confirmed request/,
    );
    assert.match((await ask(requests, "/follow invalid", "local")).text, /request ID/);
  });
});
test("finished series is finite and explicit complete requests only known units", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:complete",
      name: "Complete Run",
      year: 2024,
      kind: "manga",
      aliases: [],
      released: 5,
      finished: true,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const request = await confirm(requests, "Complete Run sample");
    assert.deepEqual((await db.requests()).find((row) => row.id === request)?.units, [1, 2, 3]);

    const passive = await ask(requests, `/follow ${request}`);
    assert.match(passive.text, /is finished/);
    assert.match(passive.text, /complete/);
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal((await db.requests()).length, 1);

    const complete = await ask(requests, `/follow ${request} complete`);
    assert.match(complete.text, /Complete request queued/);
    assert.match(complete.text, /is finished; monitoring is not needed/);
    assert.ok(complete.request);
    assert.deepEqual((await db.requests()).find((row) => row.id === complete.request)?.units, [4, 5]);
    assert.equal((await db.asset(title.id, 1, 4))?.state, "needs_source");
    assert.equal((await db.asset(title.id, 1, 5))?.state, "needs_source");
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal((await db.monitor("local", title.id))?.state, "finished");
    assert.equal((await db.monitor("local", title.id))?.status, "finished");

    let calls = 0;
    const releases = new Releases(db.asState(), fetch, async () => {
      calls++;
      return [1, 2, 3, 4, 5];
    });
    await db.advance(4 * 3600000);
    assert.equal(await releases.checkBooks(), 0);
    assert.equal(calls, 0, "finished series must not poll for more issues");
    assert.equal((await db.requests()).length, 2);

    // Existing chat continuation is also an explicit complete request for a finished run.
    const offer = await ask(requests, "complete the series");
    assert.match(offer.text, /Complete Run/);
    assert.ok(!/\+ monitor/.test(offer.text), "finished series must not display ongoing monitor");
    const accepted = await ask(requests, "yes");
    assert.equal(accepted.request, request, "repeated confirmation retains the confirmed request ID");
    assert.equal((await db.follow("local", title.id))?.enabled, false);
  });
});
test("cancelled series stops polling and is not marked finished", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:cancelled",
      name: "Cancelled Run",
      year: 2024,
      kind: "manga",
      aliases: [],
      released: 2,
      status: "cancelled",
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const request = await confirm(requests, "Cancelled Run sample");
    const reply = await ask(requests, `/follow ${request}`);
    assert.match(reply.text, /cancelled/);
    assert.ok(!/finished/i.test(reply.text));
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal((await db.monitor("local", title.id))?.state, "stopped");
    assert.equal((await db.monitor("local", title.id))?.status, "cancelled");

    let calls = 0;
    const releases = new Releases(db.asState(), fetch, async () => {
      calls++;
      return [1, 2, 3];
    });
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 0);
    assert.equal(calls, 0, "cancelled series must not poll");
    assert.notEqual((await db.monitor("local", title.id))?.state, "finished");
  });
});
test("hiatus series keeps polling without ever being declared finished", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:hiatus",
      name: "Hiatus Run",
      year: 2024,
      kind: "manga",
      aliases: [],
      released: 3,
      status: "hiatus",
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const request = await confirm(requests, "Hiatus Run sample");
    const reply = await ask(requests, `/follow ${request}`);
    assert.match(reply.text, /hiatus/i);
    assert.ok(!/is finished/i.test(reply.text));
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.equal((await db.monitor("local", title.id))?.status, "hiatus");

    let calls = 0;
    const releases = new Releases(db.asState(), fetch, async () => {
      calls++;
      return [1, 2, 3, 4];
    });
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(calls, 1);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.equal((await db.monitor("local", title.id))?.status, "hiatus");
    assert.ok((await db.requests()).some((row) => row.title === title.id && row.units.includes(4)));
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.notEqual((await db.monitor("local", title.id))?.state, "finished");
  });
});
test("unknown-status series is never treated as finished", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:unknown-status",
      name: "Unknown Status Run",
      year: 2024,
      kind: "manga",
      aliases: [],
      status: "unknown",
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const request = await confirm(requests, "Unknown Status Run sample");
    const reply = await ask(requests, `/follow ${request}`);
    assert.match(reply.text, /unknown/i);
    assert.ok(!/is finished/i.test(reply.text));
    assert.equal((await db.monitor("local", title.id))?.status, "unknown");
    assert.notEqual((await db.monitor("local", title.id))?.state, "finished");

    let calls = 0;
    const releases = new Releases(db.asState(), fetch, async () => {
      calls++;
      return [1, 2, 3, 4];
    });
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(calls, 1);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.equal((await db.monitor("local", title.id))?.status, "unknown");
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.notEqual((await db.monitor("local", title.id))?.state, "finished");
    assert.equal((await db.monitor("local", title.id))?.status, "unknown");
  });
});
test("monitor releases keep normal acquisition permissions without extra confirmation", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "comic:permissions",
      name: "Permission Pages",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const request = await confirm(requests, "Permission Pages");
    assert.match((await ask(requests, `/follow ${request}`)).text, /Monitoring enabled/);

    let feed = [1, 2];
    const releases = new Releases(db.asState(), fetch, async () => feed);
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.follow("local", title.id))?.enabled, true);
    feed = [1, 2, 3];
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);

    const releaseRequest = (await db.requests()).find((row) => row.units.includes(3));
    assert.ok(releaseRequest);
    assert.equal(releaseRequest.actor, "local");
    assert.equal((await db.asset(title.id, 1, 3))?.state, "needs_source");
    const search = await db.search(releaseRequest.id);
    assert.ok(search);
    assert.equal(search.enabled, true, "explicit /follow opts future releases into acquisition");
    assert.equal(search.phase, "searching");
    assert.equal(await db.trustedSourceCount(), 0, "follow never grants trust");
    assert.equal((await db.discoveries()).length, 0, "follow never accepts a release or grants pack rights");
    assert.equal(await db.sourceCount(), 0, "follow never records sources");
    assert.equal(await db.stepCount(), 0, "follow never creates acquisition steps");
    // No hidden auto-confirmation existed; normal chat confirmation created the first request.
    assert.equal((await db.requests()).filter((row) => row.actor === "local").length, 2);
  });
});
test("first scan uses reliable catalog baseline immediately and never infers gaps", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const requests = new Requests(db.asState());
    const released: Title = {
      id: "comic:released-baseline",
      name: "Released Baseline",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 3,
    };
    const gapped: Title = {
      id: "manga:gapped-baseline",
      name: "Gapped Baseline",
      year: 2025,
      kind: "manga",
      aliases: [],
      units: [1, 2, 4],
    };
    const unknown: Title = {
      id: "comic:unknown-baseline",
      name: "Unknown Baseline",
      year: 2024,
      kind: "comic",
      aliases: [],
    };
    await addTitle(db, released);
    await addTitle(db, gapped);
    await addTitle(db, unknown);
    const releasedRequest = await confirm(requests, "Released Baseline");
    const gappedOffer = await ask(requests, "Download Gapped Baseline sample");
    assert.match(gappedOffer.text, /Gapped Baseline/);
    const gappedRequest = (await ask(requests, "yes")).request;
    assert.ok(gappedRequest);
    assert.deepEqual((await db.requests()).find((row) => row.id === gappedRequest)?.units, [1, 2, 4]);
    const unknownOffer = await ask(requests, "Download Unknown Baseline issue 1");
    assert.match(unknownOffer.text, /#1/);
    const unknownRequest = (await ask(requests, "yes")).request;
    assert.ok(unknownRequest);
    await ask(requests, `/follow ${releasedRequest}`);
    await ask(requests, `/follow ${gappedRequest}`);
    await ask(requests, `/follow ${unknownRequest}`);
    assert.equal((await db.follow("local", released.id))?.checked, null);
    assert.equal((await db.monitor("local", gapped.id))?.state, "active");
    assert.deepEqual((await db.monitor("local", gapped.id))?.seen, [1, 2, 4]);
    assert.equal((await db.monitor("local", unknown.id))?.state, "pending");

    const feeds = new Map<string, number[]>([
      [released.id, [1, 2, 3, 4]],
      [gapped.id, [1, 2, 4, 5]],
      [unknown.id, [1, 2]],
    ]);
    const releases = new Releases(db.asState(), fetch, async (title) => [
      ...(feeds.get(title.id) ?? []),
    ]);
    assert.equal(await releases.checkBooks(), 3);
    assert.deepEqual(
      (await db.requests()).find((row) => row.title === released.id && row.units.includes(4))?.units,
      [4],
    );
    assert.equal((await db.asset(released.id, 1, 4))?.state, "needs_source");
    assert.equal((await db.search((await db.requests()).find((row) => row.title === released.id && row.units.includes(4))?.id ?? ""))?.enabled, true);
    assert.equal(
      (await db.requests()).some((row) => row.title === gapped.id && row.units.includes(3)),
      false,
    );
    assert.equal(await db.asset(gapped.id, 1, 3), undefined);
    assert.deepEqual(
      (await db.requests()).find((row) => row.title === gapped.id && row.units.includes(5))?.units,
      [5],
    );
    assert.equal((await db.requests()).filter((row) => row.title === unknown.id).length, 1);
    assert.deepEqual((await db.monitor("local", unknown.id))?.seen, [1, 2]);
    assert.equal((await db.monitor("local", unknown.id))?.state, "active");

    await db.advance(2 * 3600000);
    feeds.set(unknown.id, [1, 2, 3]);
    assert.equal(await releases.checkBooks(), 3);
    assert.deepEqual(
      (await db.requests()).find((row) => row.title === unknown.id && row.units.includes(3))?.units,
      [3],
    );
  });
});
test("trusted auto-enabled follow acquires without /acquire while untrusted needs approval", async () => {
  await withSchema(async (pgState) => {
    const trusted = new PgDB(pgState);
    const trustedTitle: Title = {
      id: "comic:trusted",
      name: "Trusted Pages",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
    };
    await addTitle(trusted, trustedTitle);
    await trusted.addTrusted("local|comic|local/Synthetic Press");
    const trustedRequests = new Requests(trusted.asState());
    const trustedFollow = await confirm(trustedRequests, "Trusted Pages");
    await ask(trustedRequests, `/follow ${trustedFollow}`);
    const trustedReleases = new Releases(trusted.asState(), fetch, async () => [1, 2, 3]);
    assert.equal(await trustedReleases.checkBooks(), 1);
    const trustedRelease = (await trusted.requests()).find(
      (row) => row.title === trustedTitle.id && row.units.includes(3),
    );
    assert.ok(trustedRelease);
    assert.equal((await trusted.search(trustedRelease.id))?.enabled, true);
    const trustedRun = bookTransport(trusted.asState());
    const trustedSearches = new Searches(
      trusted.asState(),
      trustedRun.transport,
      undefined,
      async () => [bookGrant(trustedTitle, 3)],
    );
    await trustedSearches.run(trustedRelease.id);
    assert.equal(trustedRun.transfers.length, 1, "trusted source transfers with follow opt-in only");
    assert.equal(trustedRun.transfers[0].rule.unit, 3);
    assert.equal(
      (
        await trusted.step(
          (await trusted.asset(trustedTitle.id, 1, 3))?.id ?? "",
        )
      )?.state,
      "bound",
    );
    const trustedDiscovery = (await trusted.discoveries())[0];
    assert.equal(trustedDiscovery?.accepted, false);
    assert.equal(trustedDiscovery?.pack, false);
  });

  await withSchema(async (pgState) => {
    const untrusted = new PgDB(pgState);
    const untrustedTitle: Title = {
      id: "comic:untrusted",
      name: "Untrusted Pages",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
    };
    await addTitle(untrusted, untrustedTitle);
    const untrustedRequests = new Requests(untrusted.asState());
    const untrustedFollow = await confirm(untrustedRequests, "Untrusted Pages");
    await ask(untrustedRequests, `/follow ${untrustedFollow}`);
    const untrustedReleases = new Releases(untrusted.asState(), fetch, async () => [1, 2, 3]);
    assert.equal(await untrustedReleases.checkBooks(), 1);
    const untrustedRelease = (await untrusted.requests()).find(
      (row) => row.title === untrustedTitle.id && row.units.includes(3),
    );
    assert.ok(untrustedRelease);
    assert.equal((await untrusted.search(untrustedRelease.id))?.enabled, true);
    const untrustedRun = bookTransport(untrusted.asState());
    const untrustedSearches = new Searches(
      untrusted.asState(),
      untrustedRun.transport,
      undefined,
      async () => [bookGrant(untrustedTitle, 3)],
    );
    await untrustedSearches.run(untrustedRelease.id);
    assert.equal(untrustedRun.transfers.length, 0, "untrusted release must not auto-transfer");
    assert.equal(await untrusted.trustedSourceCount(), 0, "follow never grants trust");
    assert.equal((await untrusted.search(untrustedRelease.id))?.phase, "review");
    assert.match((await untrusted.search(untrustedRelease.id))?.summary ?? "", /Approve once/);
    assert.equal((await untrusted.steps()).length, 0);
    const untrustedDiscovery = (await untrusted.discoveries())[0];
    assert.equal(untrustedDiscovery?.accepted, false);
    assert.equal(untrustedDiscovery?.pack, false);
  });
});
test("ordinary and legacy requests never auto-enable acquisition", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "comic:ordinary",
      name: "Ordinary Pages",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 4,
    };
    await addTitle(db, title);
    await db.addTrusted("local|comic|local/Synthetic Press");
    const requests = new Requests(db.asState());
    const request = await confirm(requests, "Ordinary Pages");
    assert.deepEqual((await db.requests()).find((row) => row.id === request)?.units, [1, 2, 3]);
    assert.equal((await db.search(request))?.enabled, false, "ordinary confirmation stays discovery only");
    const continued = await ask(requests, "continue");
    assert.match(continued.text, /\+ monitor/);
    const continuedRequest = (await ask(requests, "yes")).request;
    assert.ok(continuedRequest);
    assert.deepEqual((await db.requests()).find((row) => row.id === continuedRequest)?.units, [4]);
    assert.equal((await db.follow("local", title.id))?.enabled, true);
    assert.equal(
      (await db.search(continuedRequest))?.enabled,
      false,
      "legacy chat continuation must not auto-enable acquisition",
    );

    const run = bookTransport(db.asState());
    const searches = new Searches(
      db.asState(),
      run.transport,
      undefined,
      async () => [bookGrant(title, 1), bookGrant(title, 2), bookGrant(title, 3)],
    );
    await searches.run(request);
    assert.equal(run.transfers.length, 0);
    assert.equal((await db.search(request))?.phase, "review");
    assert.match((await db.search(request))?.summary ?? "", /Discovery only.*\/acquire/);
    assert.match((await ask(requests, `/acquire ${request}`)).text, /Acquisition enabled/);
    assert.equal((await db.search(request))?.enabled, true);
    await searches.run(request);
    assert.equal(run.transfers.length, 1, "ordinary trusted request transfers only after /acquire");

    // Migration-seeded legacy monitor rows keep auto-acquire off.
    await db.seedMonitor({
      actor: "local",
      title: title.id,
      season: 1,
      state: "pending",
      status: "unknown",
      seen: [],
      complete: false,
      autoAcquire: false,
      packState: {},
      publicationFloor: null,
      futureOnly: false,
      checked: null,
      error: null,
    });
    assert.ok(await db.follow("local", title.id));
    await db.resetFollowChecked("local", title.id);
    await db.advance(2 * 3600000);
    const releases = new Releases(db.asState(), fetch, async () => [1, 2, 3, 4, 5]);
    assert.equal(await releases.checkBooks(), 1);
    const legacyRelease = (await db.requests()).find((row) => row.title === title.id && row.units.includes(5));
    assert.ok(legacyRelease);
    assert.equal(
      (await db.search(legacyRelease.id))?.enabled,
      false,
      "legacy monitor release remains disabled until explicit /acquire",
    );
    assert.match((await ask(requests, `/follow ${continuedRequest}`)).text, /Monitoring enabled/);
    assert.equal((await db.monitor("local", title.id))?.autoAcquire, true);
    assert.equal((await db.follow("local", title.id))?.checked, null);
    const explicitReleases = new Releases(db.asState(), fetch, async () => [1, 2, 3, 4, 5, 6]);
    assert.equal(await explicitReleases.checkBooks(), 1);
    const explicitRelease = (await db.requests()).find((row) => row.title === title.id && row.units.includes(6));
    assert.ok(explicitRelease);
    assert.equal((await db.search(explicitRelease.id))?.enabled, true);
  });
});
test("new follow baselines initial mixed-pack inventory then notices only new files across replay and restart", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:kagurabachi-monitor",
      name: "Kagurabachi Monitor",
      year: 2023,
      kind: "manga",
      aliases: [],
      released: 3,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const original = await confirm(requests, "Kagurabachi Monitor sample");
    assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 3]);
    assert.equal((await db.monitor("local", title.id))?.packState.mode, "follow");
    const packHistory = Array.from({ length: 55 }, (_, i) => 66 + i);
    let snapshot = {
      units: [1, 2, 3, ...packHistory],
      standalone: [1, 2, 3],
      pack: packHistory,
    };
    let calls = 0;
    const discovery = async () => {
      calls++;
      return {
        units: [...snapshot.units],
        standalone: [...snapshot.standalone],
        pack: [...snapshot.pack],
      };
    };
    let releases = new Releases(db.asState(), fetch, discovery);
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(calls, 1);
    assert.equal((await db.requests()).length, 1, "historical pack files must not be requested on upgrade");
    assert.deepEqual(
      ((await db.monitor("local", title.id))?.packState.packs as Record<string, number[]> | undefined)?.feed,
      packHistory,
    );
    assert.equal((await db.monitor("local", title.id))?.packState.cutoff, 120);
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 3]);
    assert.equal((await db.assets()).some((asset) => asset.title === title.id && asset.unit >= 66), false);

    // Replay of the same pack contents is silent.
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(calls, 2);
    assert.equal((await db.requests()).length, 1);
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 3]);

    // A process restart uses persisted state, not in-memory pack snapshots.
    const withNewChapter = [...packHistory, 121];
    snapshot = { units: withNewChapter, standalone: [], pack: withNewChapter };
    releases = new Releases(db.asState(), fetch, discovery);
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(calls, 3);
    assert.equal((await db.requests()).length, 2);
    assert.deepEqual((await db.requests())[1]?.units, [121], "only the newly listed chapter file is exact");
    assert.equal((await db.asset(title.id, 1, 121))?.state, "needs_source");
    assert.equal(await db.asset(title.id, 1, 120), undefined, "historical pack chapters stay baseline");
    assert.equal((await db.search((await db.requests())[1].id))?.enabled, true);
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 3, 121]);

    // The same chapter on a standalone listing and mixed pack is scheduled once.
    const both = [...packHistory, 121, 122];
    snapshot = { units: both, standalone: [122], pack: both };
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(calls, 4);
    assert.equal((await db.requests()).length, 3);
    assert.deepEqual((await db.requests())[2]?.units, [122]);
    assert.deepEqual(
      (await db.requests()).filter((entry) => entry.units.includes(122)).map((entry) => entry.units),
      [[122]],
    );

    // Replaying after restart remains idempotent.
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 3);
  });
});
test("incomplete pack detail keeps the upgrade baseline open until a successful scan", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:incomplete-pack",
      name: "Incomplete Pack",
      year: 2025,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const original = await confirm(requests, "Incomplete Pack sample");
    assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
    const historical = Array.from({ length: 55 }, (_, i) => 66 + i);
    let snapshot = {
      units: [1, 2],
      standalone: [1, 2],
      pack: [] as number[],
      pack_complete: false,
    };
    let calls = 0;
    const releases = new Releases(db.asState(), fetch, async () => {
      calls++;
      return { ...snapshot };
    });
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 1);
    assert.deepEqual((await db.monitor("local", title.id))?.packState.packs ?? {}, {});
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2]);

    snapshot = {
      units: [1, 2, ...historical],
      standalone: [1, 2],
      pack: historical,
      pack_complete: true,
    };
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(calls, 2);
    assert.equal((await db.requests()).length, 1, "historical pack contents stay baseline after a failed detail scan");
    assert.deepEqual(
      ((await db.monitor("local", title.id))?.packState.packs as Record<string, number[]> | undefined)?.feed,
      historical,
    );
    assert.equal((await db.monitor("local", title.id))?.packState.cutoff, 120);
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2]);
  });
});
test("new immutable pack key schedules only its new chapter across failed detail, replay and restart", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:pack-shift",
      name: "Pack Shift",
      year: 2025,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const original = await confirm(requests, "Pack Shift sample");
    assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
    const oldUnits = Array.from({ length: 64 }, (_, i) => 57 + i);
    const newUnits = Array.from({ length: 56 }, (_, i) => 66 + i);
    let snapshot: {
      units: number[];
      standalone: number[];
      pack: number[];
      packs: { key: string; units: number[]; complete: boolean }[];
      pack_complete: boolean;
      pack_next_cursor: number;
      pack_inventory: string[];
    } = {
      units: [1, 2, ...oldUnits],
      standalone: [1, 2],
      pack: oldUnits,
      packs: [{ key: "hash:old", units: oldUnits, complete: true }],
      pack_complete: true,
      pack_next_cursor: 0,
      pack_inventory: ["hash:old"],
    };
    let releases = new Releases(db.asState(), fetch, async () => structuredClone(snapshot));
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 1);
    assert.equal((await db.monitor("local", title.id))?.seen.includes(120), false);
    assert.equal((await db.monitor("local", title.id))?.packState.cutoff, 120);

    snapshot = {
      units: [1, 2],
      standalone: [1, 2],
      pack: [],
      packs: [{ key: "hash:new", units: [], complete: false }],
      pack_complete: false,
      pack_next_cursor: 0,
      pack_inventory: ["hash:new"],
    };
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 1);
    assert.equal((await db.monitor("local", title.id))?.seen.includes(121), false);
    assert.equal(
      Object.hasOwn((await db.monitor("local", title.id))?.packState.packs as object, "hash:new"),
      false,
    );

    snapshot = {
      units: [1, 2, ...newUnits],
      standalone: [],
      pack: newUnits,
      packs: [{ key: "hash:new", units: newUnits, complete: true }],
      pack_complete: true,
      pack_next_cursor: 0,
      pack_inventory: ["hash:new"],
    };
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 2);
    assert.deepEqual((await db.requests())[1]?.units, [121]);
    assert.equal((await db.asset(title.id, 1, 121))?.state, "needs_source");
    assert.equal(await db.asset(title.id, 1, 66), undefined);
    assert.equal((await db.monitor("local", title.id))?.seen.includes(121), true);

    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 2);
    releases = new Releases(db.asState(), fetch, async () => structuredClone(snapshot));
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 2);
    assert.deepEqual((await db.requests())[1]?.units, [121]);
  });
});
test("partial pack baselines keep per-pack membership and never lose a new pack-only chapter", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:partial-packs",
      name: "Partial Packs",
      year: 2025,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const original = await confirm(requests, "Partial Packs sample");
    assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
    const history = Array.from({ length: 55 }, (_, i) => 66 + i);
    let snapshot = {
      units: [1, 2, ...history],
      standalone: [1, 2],
      pack: history,
      packs: [
        { key: "hash:p1", units: history, complete: true },
        { key: "hash:p2", units: [] as number[], complete: false },
      ],
      pack_complete: false,
      pack_next_cursor: 1,
    };
    const cursors: (number | undefined)[] = [];
    const releases = new Releases(db.asState(), fetch, async (_title, _http, options) => {
      cursors.push(options?.pack_cursor);
      return structuredClone(snapshot);
    });
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(cursors, [0]);
    assert.equal((await db.requests()).length, 1, "partial baseline must not backfill historical pack files");
    assert.deepEqual(
      ((await db.monitor("local", title.id))?.packState.packs as Record<string, number[]>),
      { "hash:p1": history },
    );
    assert.equal((await db.monitor("local", title.id))?.packState.cursor, 1);

    // p1 gains a new file while p2 detail is still incomplete: notice 121 only.
    const withNew = [...history, 121];
    snapshot = {
      units: withNew,
      standalone: [],
      pack: withNew,
      packs: [
        { key: "hash:p1", units: withNew, complete: true },
        { key: "hash:p2", units: [], complete: false },
      ],
      pack_complete: false,
      pack_next_cursor: 0,
    };
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(cursors, [0, 1]);
    assert.equal((await db.requests()).length, 2);
    assert.deepEqual((await db.requests())[1]?.units, [121]);
    assert.equal((await db.asset(title.id, 1, 121))?.state, "needs_source");
    assert.equal(await db.asset(title.id, 1, 120), undefined);
    assert.deepEqual(
      ((await db.monitor("local", title.id))?.packState.packs as Record<string, number[]>),
      { "hash:p1": withNew },
    );

    // p2's first successful inspection baselines 200/201 without backfill; a
    // standalone copy of already-seen 121 does not duplicate a request.
    snapshot = {
      units: [121, 200, 201],
      standalone: [121],
      pack: [121, 200, 201],
      packs: [
        { key: "hash:p1", units: withNew, complete: true },
        { key: "hash:p2", units: [200, 201], complete: true },
      ],
      pack_complete: true,
      pack_next_cursor: 0,
    };
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 2);
    assert.equal(await db.asset(title.id, 1, 200), undefined);
    assert.deepEqual(
      ((await db.monitor("local", title.id))?.packState.packs as Record<string, number[]>),
      { "hash:p1": withNew, "hash:p2": [200, 201] },
    );

    // New files in a known pack are scheduled once even when one is also standalone.
    snapshot = {
      units: [121, 200, 201, 202, 203],
      standalone: [202],
      pack: [121, 200, 201, 202, 203],
      packs: [
        { key: "hash:p1", units: withNew, complete: true },
        { key: "hash:p2", units: [200, 201, 202, 203], complete: true },
      ],
      pack_complete: true,
      pack_next_cursor: 0,
    };
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 3);
    assert.deepEqual((await db.requests())[2]?.units, [202, 203]);
    assert.deepEqual(
      (await db.requests()).filter((entry) => entry.units.includes(202)).map((entry) => entry.units),
      [[202, 203]],
    );
  });
});
test("upgrade baselines pack-only history while noticing a new standalone chapter on first scan", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:lantern-monitor",
      name: "Lantern Monitor",
      year: 2026,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const original = await confirm(requests, "Lantern Monitor sample");
    assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
    const historical = Array.from({ length: 55 }, (_, i) => 66 + i);
    const snapshot = {
      units: [1, 2, ...historical, 121],
      standalone: [1, 2, 121],
      pack: [1, 2, ...historical, 121],
    };
    const releases = new Releases(db.asState(), fetch, async () => snapshot);
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await db.requests()).length, 2, "only the standalone new chapter is scheduled");
    assert.deepEqual((await db.requests())[1]?.units, [121]);
    assert.equal((await db.asset(title.id, 1, 121))?.state, "needs_source");
    assert.equal(await db.asset(title.id, 1, 66), undefined);
    assert.deepEqual((await db.monitor("local", title.id))?.seen, [1, 2, 121]);
    assert.deepEqual(
      ((await db.monitor("local", title.id))?.packState.packs as Record<string, number[]> | undefined)?.feed,
      [1, 2, ...historical, 121],
    );
  });
});
test("unqualified ongoing manga persists series intent, follows, and requests only chapter 1 through the verified endpoint", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:ongoing-endpoint",
      name: "Ongoing Endpoint",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const offer = await ask(requests, "Download Ongoing Endpoint");
    assert.match(offer.text, /1–143 \+ monitor/);
    const pending = await db.mangaIntent(`local|${title.id}|1`);
    assert.equal(pending?.scope, "series");
    assert.equal(pending?.status, "offered");
    assert.equal((await db.requests()).length, 0, "intent persists before sample or collection expansion");
    const accepted = await ask(requests, "yes");
    assert.ok(accepted.request);
    const request = (await db.requests()).find((row) => row.id === accepted.request);
    assert.deepEqual(request?.units, Array.from({ length: 143 }, (_, index) => index + 1));
    assert.equal((await db.assets()).filter((row) => row.title === title.id).length, 143);
    assert.ok(
      (await db.assets())
        .filter((row) => row.title === title.id)
        .every((row) => row.unit >= 1 && row.unit <= 143),
      "no speculative units beyond the verified endpoint are enqueued",
    );
    const follow = await db.follow("local", title.id);
    assert.equal(follow?.enabled, true);
    assert.deepEqual(follow?.requested, Array.from({ length: 143 }, (_, index) => index + 1));
    const monitor = await db.monitor("local", title.id);
    assert.equal(monitor?.state, "active");
    assert.equal(monitor?.autoAcquire, true);
    assert.deepEqual(monitor?.seen, []);
    assert.equal(monitor?.publicationFloor, 143);
    const confirmed = await db.mangaIntent(`local|${title.id}|1`);
    assert.equal(confirmed?.status, "confirmed");
    assert.equal(confirmed?.request, accepted.request);
  });
});
test("unqualified finished manga completes known chapters without follow or monitor", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:finished-endpoint",
      name: "Finished Endpoint",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: true,
      publication: { through: 3, finished: true, source: "mangabaka" },
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const offer = await ask(requests, "Download Finished Endpoint");
    assert.match(offer.text, /1–3/);
    assert.ok(!/\+ monitor/.test(offer.text));
    const accepted = await ask(requests, "yes");
    assert.ok(accepted.request);
    assert.deepEqual(
      (await db.requests()).find((row) => row.id === accepted.request)?.units,
      [1, 2, 3],
    );
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal(await db.monitor("local", title.id), undefined);
    const intent = await db.mangaIntent(`local|${title.id}|1`);
    assert.equal(intent?.scope, "series");
    assert.equal(intent?.status, "confirmed");
  });
});
test("manga explicit chapter, sample, latest and future-only scopes are distinguished", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "manga:scopes",
      name: "Scope Ledger",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());

    const chapterOffer = await ask(requests, "Download Scope Ledger chapter 12");
    assert.match(chapterOffer.text, /#12\b/);
    assert.ok(!/\+ monitor/.test(chapterOffer.text));
    assert.equal((await db.mangaIntent(`local|${title.id}|1`))?.scope, "chapter");
    const chapterAccepted = await ask(requests, "yes");
    assert.deepEqual(
      (await db.requests()).find((row) => row.id === chapterAccepted.request)?.units,
      [12],
    );
    assert.equal((await db.assets()).filter((row) => row.title === title.id).length, 1);

    const sampleOffer = await ask(requests, "Download Scope Ledger sample");
    assert.match(sampleOffer.text, /1–3/);
    assert.ok(!/\+ monitor/.test(sampleOffer.text));
    assert.equal((await db.mangaIntent(`local|${title.id}|1`))?.scope, "chapter");
    assert.equal((await db.mangaIntent(`local|${title.id}|1`))?.status, "confirmed");
    const sampleAccepted = await ask(requests, "yes");
    assert.deepEqual(
      (await db.requests()).find((row) => row.id === sampleAccepted.request)?.units,
      [1, 2, 3],
    );
    assert.equal((await db.mangaIntent(`local|${title.id}|1`))?.scope, "sample");

    const latestOffer = await ask(requests, "Download Scope Ledger latest chapter");
    assert.match(latestOffer.text, /#143\b/);
    assert.equal((await db.mangaIntent(`local|${title.id}|1`))?.scope, "sample");
    const latestAccepted = await ask(requests, "yes");
    assert.deepEqual(
      (await db.requests()).find((row) => row.id === latestAccepted.request)?.units,
      [143],
    );
    assert.equal((await db.mangaIntent(`local|${title.id}|1`))?.scope, "latest");

    const futureTitle: Title = {
      ...title,
      id: "manga:future-scope",
      name: "Future Scope",
    };
    await addTitle(db, futureTitle);
    const beforeFuture = (await db.requests()).length;
    const futureOffer = await ask(requests, "Download Future Scope future only");
    assert.match(futureOffer.text, /future chapters only \+ monitor/);
    assert.equal((await db.mangaIntent(`local|${futureTitle.id}|1`))?.scope, "future");
    const futureAccepted = await ask(requests, "yes");
    assert.equal(futureAccepted.request, undefined);
    assert.equal((await db.requests()).length, beforeFuture, "future-only enqueues no historical request");
    assert.equal((await db.follow("local", futureTitle.id))?.enabled, true);
    const monitor = await db.monitor("local", futureTitle.id);
    assert.equal(monitor?.state, "pending");
    assert.equal(monitor?.autoAcquire, true);
    assert.equal(monitor?.publicationFloor, 143);
    assert.equal(monitor?.futureOnly, true);
    assert.deepEqual(monitor?.seen, []);
    const intent = await db.mangaIntent(`local|${futureTitle.id}|1`);
    assert.equal(intent?.scope, "future");
    assert.equal(intent?.status, "confirmed");
  });
});
test("unresolved latest manga intent queues nothing and legacy offers are not reinterpreted", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const unresolved: Title = {
      id: "manga:unresolved-latest",
      name: "Unresolved Latest",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
    };
    const legacy: Title = {
      id: "manga:legacy-offer",
      name: "Legacy Offer",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
      released: 5,
    };
    await addTitle(db, unresolved);
    await addTitle(db, legacy);
    const requests = new Requests(db.asState());
    const reply = await ask(requests, "Download Unresolved Latest latest chapter");
    assert.match(reply.text, /latest chapter is unresolved/);
    assert.equal((await db.requests()).length, 0);
    assert.equal((await db.assets()).length, 0);
    assert.equal((await db.follows()).length, 0);
    const intent = await db.mangaIntent(`local|${unresolved.id}|1`);
    assert.equal(intent?.scope, "latest");
    assert.equal(intent?.status, "offered");

    await db.seedConversation("legacy", {
      current: legacy.id,
      season: 1,
      choices: [{ id: legacy.id, season: 1, units: [5], follow: false }],
    });
    const accepted = await ask(requests, "yes", "legacy");
    assert.ok(accepted.request);
    assert.deepEqual(
      (await db.requests()).find((row) => row.id === accepted.request)?.units,
      [5],
      "stored offers without manga intent metadata keep their confirmed units",
    );
    assert.equal(await db.hasMangaIntent(`legacy|${legacy.id}|1`), false);
    assert.equal((await db.follow("legacy", legacy.id))?.enabled, false);
    assert.equal(await db.monitor("legacy", legacy.id), undefined);
  });
});
test("ongoing comic continuation creates the same monitor as explicit /follow", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const continued: Title = {
      id: "comic:continue-a",
      name: "Harbor Alpha",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 5,
      finished: false,
    };
    const followed: Title = { ...continued, id: "comic:continue-b", name: "Harbor Beta" };
    await addTitle(db, continued);
    await addTitle(db, followed);
    const requests = new Requests(db.asState());
    const first = await confirm(requests, "Harbor Alpha comic");
    assert.deepEqual((await db.requests()).find((row) => row.id === first)?.units, [1, 2, 3]);
    assert.equal(await db.monitor("local", continued.id), undefined);
    const offer = await ask(requests, "continue");
    assert.match(offer.text, /#1–5 \+ monitor/);
    const second = (await ask(requests, "yes")).request;
    assert.ok(second);
    assert.deepEqual((await db.requests()).find((row) => row.id === second)?.units, [4, 5]);
    const continuedMonitor = await db.monitor("local", continued.id);
    assert.ok(continuedMonitor);
    assert.equal(continuedMonitor.state, "active");
    assert.equal(continuedMonitor.status, "ongoing");
    assert.deepEqual(continuedMonitor.seen, [1, 2, 3, 4, 5]);
    assert.equal(continuedMonitor.autoAcquire, true);
    assert.equal(continuedMonitor.complete, false);
    assert.deepEqual(continuedMonitor.packState, { mode: "follow" });
    assert.equal((await db.follow("local", continued.id))?.enabled, true);
    assert.equal((await db.follow("local", continued.id))?.checked, null);

    const other = await confirm(requests, "Harbor Beta comic");
    assert.ok(other);
    assert.match((await ask(requests, `/follow ${other}`)).text, /Monitoring enabled/);
    const followedMonitor = await db.monitor("local", followed.id);
    assert.ok(followedMonitor);
    const shape = (monitor: MonitorRow) => ({
      state: monitor.state,
      status: monitor.status,
      seen: monitor.seen,
      complete: monitor.complete,
      autoAcquire: monitor.autoAcquire,
      packState: monitor.packState,
      publicationFloor: monitor.publicationFloor,
      futureOnly: monitor.futureOnly,
    });
    assert.deepEqual(shape(continuedMonitor), shape(followedMonitor));
    assert.equal((await db.follow("local", followed.id))?.checked, null);
  });
});
test("comic continuation monitor keeps approval and exact-match rules", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "comic:continue-permissions",
      name: "Harbor Permissions",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
      finished: false,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const first = await confirm(requests, "Harbor Permissions comic");
    assert.ok(first);
    assert.match((await ask(requests, "continue")).text, /#1–2 \+ monitor/);
    assert.match((await ask(requests, "yes")).text, /Monitoring enabled/);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.equal((await db.monitor("local", title.id))?.autoAcquire, true);

    let feed = [1, 2];
    const releases = new Releases(db.asState(), fetch, async () => feed);
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    feed = [1, 2, 4];
    await db.advance(2 * 3600000);
    assert.equal(await releases.checkBooks(), 1);
    const releaseRequest = (await db.requests()).find((row) => row.units.includes(4));
    assert.ok(releaseRequest);
    assert.deepEqual(releaseRequest.units, [4], "only exact feed units, never inferred gap 3");
    assert.equal(await db.asset(title.id, 1, 3), undefined);
    assert.equal((await db.search(releaseRequest.id))?.enabled, true);
    assert.equal(await db.trustedSourceCount(), 0, "continuation never grants trust");
    assert.equal((await db.discoveries()).length, 0, "continuation never accepts a release");
    assert.equal(await db.sourceCount(), 0, "continuation never records sources");
    assert.equal(await db.stepCount(), 0, "continuation never creates acquisition steps");
    const run = bookTransport(db.asState());
    const searches = new Searches(
      db.asState(),
      run.transport,
      undefined,
      async () => [bookGrant(title, 4)],
    );
    await searches.run(releaseRequest.id);
    assert.equal(run.transfers.length, 0, "untrusted continuation release still requires approval");
    assert.equal((await db.search(releaseRequest.id))?.phase, "review");
    assert.equal((await db.steps()).length, 0);
  });
});
test("finished, one-shot, sample, single-issue and complete editions never gain a monitor", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const titles: Title[] = [
      {
        id: "comic:finished",
        name: "Finished Pages",
        year: 2024,
        kind: "comic",
        aliases: [],
        released: 3,
        finished: true,
      },
      {
        id: "comic:oneshot",
        name: "Single Pages",
        year: 2024,
        kind: "comic",
        aliases: [],
        released: 1,
        finished: true,
      },
      {
        id: "comic:ongoing",
        name: "Ongoing Pages",
        year: 2026,
        kind: "comic",
        aliases: [],
        released: 5,
        finished: false,
      },
      {
        id: "manga:finished-edition",
        name: "Finished Edition",
        year: 2024,
        kind: "manga",
        aliases: [],
        finished: true,
        publication: { through: 3, finished: true, source: "test" },
      },
      {
        id: "manga:ongoing-ledger",
        name: "Ongoing Ledger",
        year: 2026,
        kind: "manga",
        aliases: [],
        finished: false,
        publication: { through: 5, finished: false, source: "test" },
      },
    ];
    for (const title of titles) await addTitle(db, title);
    const requests = new Requests(db.asState());
    const cases: Array<[string, string]> = [
      ["Download Finished Pages comic", "comic:finished"],
      ["Download Single Pages comic", "comic:oneshot"],
      ["Download Ongoing Pages sample", "comic:ongoing"],
      ["Download Ongoing Pages issue 2", "comic:ongoing"],
      ["Download Finished Edition", "manga:finished-edition"],
      ["Download Ongoing Ledger sample", "manga:ongoing-ledger"],
    ];
    for (const [prompt, id] of cases) {
      const offer = await ask(requests, prompt);
      assert.match(offer.text, /Reply .* to confirm/, prompt);
      assert.ok(!/\+ monitor/.test(offer.text), prompt + " must not offer a monitor");
      const accepted = await ask(requests, "yes");
      assert.ok(accepted.request, prompt);
      assert.equal(await db.monitor("local", id), undefined, prompt + " must not create a monitor");
    }
    await ask(requests, "Download Finished Pages comic");
    await ask(requests, "yes");
    for (const prompt of ["continue", "complete the series"]) {
      const offer = await ask(requests, prompt);
      assert.match(offer.text, /Finished Pages/);
      assert.ok(!/\+ monitor/.test(offer.text), prompt + " must not offer a monitor");
      await ask(requests, "yes");
      assert.equal(await db.monitor("local", "comic:finished"), undefined);
    }
    assert.equal((await db.monitors()).length, 0);
  });
});
test("comic continuation monitor is idempotent, owner-scoped and respects unfollow", async () => {
  await withSchema(async (pgState) => {
    const db = new PgDB(pgState);
    const title: Title = {
      id: "comic:continue-idempotent",
      name: "Harbor Idempotent",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 5,
      finished: false,
    };
    await addTitle(db, title);
    const requests = new Requests(db.asState());
    const first = await confirm(requests, "Harbor Idempotent comic");
    assert.ok(first);
    assert.match((await ask(requests, "continue")).text, /#1–5 \+ monitor/);
    const confirmed = await requests.handle("local", "continue-confirm", "1");
    const second = confirmed.request;
    assert.ok(second);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.equal((await db.monitors()).length, 1);
    assert.deepEqual(await requests.handle("local", "continue-confirm", "1"), confirmed);
    assert.equal((await db.monitors()).length, 1);

    assert.match((await ask(requests, "continue")).text, /#1–5 \+ monitor/);
    const repeated = await ask(requests, "yes");
    assert.match(repeated.text, /Already requested/);
    assert.match(repeated.text, /Monitoring enabled/);
    assert.equal((await db.monitors()).length, 1);
    assert.equal((await db.monitor("local", title.id))?.state, "active");

    const other = "telegram:42";
    assert.ok(await confirm(requests, "Harbor Idempotent comic", other));
    assert.match((await ask(requests, "continue", other)).text, /#1–5 \+ monitor/);
    assert.ok((await ask(requests, "yes", other)).request);
    assert.equal((await db.monitors()).length, 2);
    assert.equal((await db.monitor(other, title.id))?.state, "active");
    assert.deepEqual((await db.monitor(other, title.id))?.seen, [1, 2, 3, 4, 5]);

    assert.match((await ask(requests, `/unfollow ${second}`)).text, /Stopped monitoring/);
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal((await db.monitor("local", title.id))?.state, "stopped");
    assert.equal((await db.monitor("local", title.id))?.autoAcquire, false);
    assert.equal((await db.monitor(other, title.id))?.state, "active");
    assert.deepEqual(await requests.handle("local", "continue-confirm", "1"), confirmed);
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal((await db.monitor("local", title.id))?.state, "stopped");

    const repeatDownload = await ask(requests, "Download Harbor Idempotent comic");
    assert.ok(!/\+ monitor/.test(repeatDownload.text));
    await ask(requests, "yes");
    assert.equal((await db.follow("local", title.id))?.enabled, false);
    assert.equal((await db.monitor("local", title.id))?.state, "stopped");

    assert.match((await ask(requests, `/follow ${second}`)).text, /Monitoring enabled/);
    assert.equal((await db.follow("local", title.id))?.enabled, true);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.equal((await db.monitor("local", title.id))?.autoAcquire, true);
    await ask(requests, `/unfollow ${second}`);
    assert.equal((await db.monitor("local", title.id))?.state, "stopped");
    assert.match((await ask(requests, "continue")).text, /#1–5 \+ monitor/);
    assert.match((await ask(requests, "yes")).text, /Monitoring enabled/);
    assert.equal((await db.follow("local", title.id))?.enabled, true);
    assert.equal((await db.monitor("local", title.id))?.state, "active");
    assert.equal((await db.monitor("local", title.id))?.autoAcquire, true);
    assert.equal((await db.monitors()).length, 2);
  });
});
