import assert from "node:assert/strict";
import test from "node:test";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { localEntries, offerFile, installSamples, samples } from "../packages/core/local-offers";
import { Requests } from "../packages/core/requests";
import { generateBook } from "../packages/core/books";
import { normalizeBook } from "../packages/core/book-normalize";
import { catalog } from "../packages/core/catalog";
import { Releases } from "../packages/core/releases";
import { Searches } from "../packages/core/search";
import { Acquisition } from "../packages/core/acquire";
import { Discovery } from "../packages/core/discovery";

async function isolated(run: (s: State) => Promise<void>) {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const s = new State(schema);
  try {
    await s.migrate();
    await run(s);
  } finally {
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
}
test("a local release stays scoped to one request, validates identity and requires approval", () =>
  isolated(async (s) => {
    const title = {
      ...catalog[1],
      id: "label:owned",
      name: "Reef Garden",
      released: 1,
      generated: false,
      finished: true,
      publication: { through: 1, finished: true, source: "test" },
    };
    await s.tx((db) => s.put(db, title));
    const r = new Requests(s),
      storage = new Storage();
    const ask = (msg: string, actor = "local") => r.handle(actor, crypto.randomUUID(), msg);
    await ask("Download Reef Garden manga");
    const id = (await ask("yes")).request;
    assert.ok(id);
    await ask("Download Reef Garden manga", "other");
    const other = (await ask("yes", "other")).request;
    assert.ok(other);
    const file = async (name: string) => {
      const bytes = await generateBook({ ...catalog[1], name }, 1),
        leaf = digest(bytes) + ".cbz";
      await storage.publish(["Downloads", "Complete"], leaf, bytes);
      return leaf;
    };
    const correct = await file(title.name);
    await assert.rejects(offerFile(s, storage, id, 2, correct), /NO_PENDING_SEARCH/);
    await assert.rejects(offerFile(s, storage, id, 1, await file("Other Title")), /BAD_METADATA/);
    const offered = await offerFile(s, storage, id.slice(0, 8), 1, correct);
    assert.equal(offered.request, id);
    await offerFile(s, storage, id, 1, correct);
    assert.equal(
      (await s.pool.query("select revision from searches where request=$1", [id])).rows[0].revision,
      1,
    );
    assert.equal((await localEntries(s, id, title.id)).length, 1);
    assert.equal((await localEntries(s, other, title.id)).length, 0);
    const discovery = new Discovery(s, async () => assert.fail("unexpected external request"));
    const engine = new Searches(s, new Acquisition(s, storage), discovery);
    await engine.run(id);
    const key = (await s.pool.query("select key from discoveries where request=$1", [id])).rows[0].key;
    await ask("/acquire " + id);
    await engine.run(id);
    assert.equal((await s.pool.query("select * from sources")).rowCount, 0);
    assert.match((await ask("/trust " + id + " " + key)).text, /Unknown issuer/);
    await ask("/approve " + id + " " + key);
    await engine.run(id);
    assert.equal((await s.pool.query("select * from sources")).rowCount, 1);
  }));
test("retired examples stay refused while owned local offers reach review with no external indexers", () =>
  isolated(async (s) => {
    const storage = new Storage(),
      r = new Requests(s);
    const fixtures = await installSamples(s, storage);
    assert.equal(fixtures.length, 6);
    const d = new Discovery(s, async () => assert.fail("unexpected indexer request"));
    const engine = new Searches(s, new Acquisition(s, storage), d);
    const ask = (msg: string, actor = "local") => r.handle(actor, crypto.randomUUID(), msg);
    for (const title of samples) {
      const refused = await ask("Download " + title.name);
      assert.doesNotMatch(refused.text, /to confirm/);
      assert.equal(
        (await s.pool.query("select * from requests where title=$1", [title.id])).rowCount,
        0,
      );
    }
    const owned = [
      {
        ...samples[0],
        id: "owned:manga:signal-pages",
        finished: true,
        publication: { through: 3, finished: true, source: "test" },
      },
      { ...samples[1], id: "owned:anime:meteor-transmission" },
      { ...samples[2], id: "owned:movie:midnight-test-pattern" },
    ].map(({ retired: _retired, ...title }) => title);
    await s.tx(async (db) => {
      for (const title of owned) await s.put(db, title);
    });
    for (const title of owned) {
      const offer = await ask("Download " + title.name);
      assert.match(offer.text, /to confirm/);
      const id = (await ask("yes")).request;
      assert.ok(id);
      const units = (
        await s.pool.query("select units from requests where id=$1", [id])
      ).rows[0].units as number[];
      const sampleId = "sample:" + title.kind;
      for (const unit of units) {
        const fixture = fixtures.find((g) => g.title === sampleId && g.unit === unit);
        assert.ok(fixture && fixture.via.type === "local");
        await offerFile(s, storage, id, unit, fixture.via.file, fixture.sidecar);
      }
      await engine.run(id);
      const results = await ask("/results " + id);
      assert.match(results.text, /discovery only/);
      assert.match(results.text, /local/);
      assert.equal(
        (await s.pool.query("select * from discoveries where request=$1", [id])).rowCount,
        units.length,
      );
    }
    assert.match((await ask("Download Meteor Transmission episode 2", "reader")).text, /S1 #2/);
    await ask("yes", "reader");
    const id = (await ask("/searches", "reader")).text.match(
      /^([a-f0-9]{8}) · Meteor Transmission/,
    )?.[1];
    assert.ok(id);
    const [pending] = (await s.pool.query("select id,units from requests where actor='reader'")).rows;
    assert.deepEqual(pending.units, [2]);
    const episode = fixtures.find((g) => g.title === "sample:anime" && g.unit === 2);
    assert.ok(episode && episode.via.type === "local");
    await offerFile(s, storage, pending.id, 2, episode.via.file, episode.sidecar);
    await engine.run(pending.id);
    const key = (await ask("/results " + id, "reader")).text.match(
      /^([a-f0-9]{12}) · eligible/m,
    )?.[1];
    assert.ok(key);
    assert.match((await ask("/why " + id + " " + key, "reader")).text, /units 2/);
    assert.match((await ask("/approve " + id + " " + key, "reader")).text, /Approved/);
    assert.match((await ask("/acquire " + id, "reader")).text, /enabled/);
    assert.equal((await s.pool.query("select * from acquisition_steps")).rowCount, 0);
  }));

test("owned movie offers import with missing or unverified subtitles while anime requires subtitles and Japanese audio", () =>
  isolated(async (s) => {
    const storage = new Storage(),
      r = new Requests(s);
    const fixtures = await installSamples(s, storage);
    const clip = (kind: "anime" | "movie") => {
      const g = fixtures.find((g) => g.kind === kind && g.unit === 1);
      assert.ok(g && g.via.type === "local" && g.sidecar);
      return { file: g.via.file, proof: g.sidecar, sha256: g.sha256 };
    };
    const movie = clip("movie");
    const anime = clip("anime");
    const own = async (kind: "movie" | "anime", suffix: string) => {
      const original = samples.find((t) => t.kind === kind);
      assert.ok(original);
      const { retired: _retired, ...base } = original;
      const title = { ...base, id: "owned:" + kind + ":" + suffix, name: "Reef " + suffix };
      const reply = await s.tx(async (db) => {
        await s.put(db, title);
        return r.accept(db, "owner", { id: title.id, season: 1, units: [1], follow: false });
      });
      assert.ok(reply.request);
      return { title, request: reply.request };
    };

    const movieMissing = await own("movie", "missing");
    const missingOffer = await offerFile(s, storage, movieMissing.request, 1, movie.file);
    assert.equal(missingOffer.sha256, movie.sha256);
    const missingEntries = await localEntries(s, movieMissing.request, movieMissing.title.id);
    assert.equal(missingEntries.length, 1);
    assert.equal(missingEntries[0].sidecar, undefined);

    const movieStale = await own("movie", "stale");
    const staleOffer = await offerFile(s, storage, movieStale.request, 1, movie.file, anime.proof);
    assert.equal(staleOffer.sha256, movie.sha256);
    const staleEntries = await localEntries(s, movieStale.request, movieStale.title.id);
    assert.equal(staleEntries.length, 1);
    assert.equal(staleEntries[0].sidecar, undefined);

    const animeOwned = await own("anime", "required");
    await assert.rejects(offerFile(s, storage, animeOwned.request, 1, anime.file), /BAD_MANIFEST/);
    await assert.rejects(
      offerFile(s, storage, animeOwned.request, 1, movie.file, movie.proof),
      /AUDIO_REVIEW/,
    );
    await assert.rejects(
      offerFile(s, storage, animeOwned.request, 1, anime.file, movie.proof),
      /STALE_EVIDENCE/,
    );
    assert.deepEqual(await localEntries(s, animeOwned.request, animeOwned.title.id), []);
    const animeOffer = await offerFile(s, storage, animeOwned.request, 1, anime.file, anime.proof);
    assert.equal(animeOffer.sha256, anime.sha256);
    assert.equal((await localEntries(s, animeOwned.request, animeOwned.title.id)).length, 1);
  }));

test("verified English volume offers cover requested chapters, require pack and bind as a volume", () =>
  isolated(async (s) => {
    const storage = new Storage();
    const title = {
      ...catalog[1],
      id: "mangabaka:owned-volume",
      name: "Reef Garden",
      year: 2000,
      kind: "manga" as const,
      aliases: [],
      generated: false,
    };
    await s.tx((db) => s.put(db, title));
    await new Releases(s).importFeed([
      {
        title: title.id,
        editions: [
          {
            id: "viz-en-v01",
            format: "volume",
            volume: 1,
            language: "en",
            quality: 90,
            start: 1,
            end: 8,
            released: "2003-05-01",
          },
        ],
      },
    ]);
    const r = new Requests(s);
    const request = await s
      .tx((db) =>
        r.accept(db, "owner", { id: title.id, season: 1, units: [1, 2, 3], follow: false }),
      )
      .then((reply) => reply.request as string);
    assert.ok(request);
    const generated = await generateBook(
      { ...catalog[1], id: "demo-manga", name: title.name, year: title.year, generated: true },
      1,
    );
    const data = await normalizeBook(generated, title, 1, true);
    const leaf = digest(data) + ".cbz";
    await storage.publish(["Downloads", "Complete"], leaf, data);
    await assert.rejects(offerFile(s, storage, request, 1, leaf), /VOLUME_MANIFEST_REQUIRED/);
    await assert.rejects(
      offerFile(s, storage, request, 1, leaf, "volume-unknown"),
      /VOLUME_REQUIRED/,
    );
    const offered = await offerFile(s, storage, request, 1, leaf, "volume-viz-en-v01");
    assert.equal(offered.sha256, digest(data));
    const [entry] = await localEntries(s, request, title.id);
    assert.equal(entry.sidecar, "volume-viz-en-v01");
    const engine = new Searches(
      s,
      new Acquisition(s, storage),
      new Discovery(s, async () => assert.fail("unexpected external request")),
    );
    const ask = (msg: string) => r.handle("owner", crypto.randomUUID(), msg);
    await engine.run(request);
    const key = (await s.pool.query("select key from discoveries where request=$1", [request]))
      .rows[0].key;
    assert.match((await ask("/results " + request)).text, /To allow extras use \/pack/);
    await ask("/pack " + request + " " + key);
    await engine.run(request);
    assert.match((await ask("/results " + request)).text, /Approve once with \/approve/);
    await ask("/approve " + request + " " + key);
    await engine.run(request);
    assert.match((await ask("/results " + request)).text, /\/acquire/);
    await ask("/acquire " + request);
    await engine.run(request);
    const source = (
      await s.pool.query(
        "select asset,volume_number,edition_id,s.hash from sources s where s.asset in (select id from assets where title=$1 and unit=1)",
        [title.id],
      )
    ).rows[0];
    assert.equal(source.volume_number, 1);
    assert.equal(source.edition_id, "viz-en-v01");
    assert.equal(source.hash, digest(data));
    const states = (
      await s.pool.query("select unit,state,covered_by from assets where title=$1 order by unit", [
        title.id,
      ])
    ).rows;
    assert.deepEqual(
      states.map((row) => [row.unit, row.state]),
      [
        [1, "queued"],
        [2, "covered"],
        [3, "covered"],
        [4, "covered"],
        [5, "covered"],
        [6, "covered"],
        [7, "covered"],
        [8, "covered"],
      ],
    );
    assert.ok(states.slice(1).every((row) => row.covered_by === source.asset));
  }));
