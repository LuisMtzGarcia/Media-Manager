import assert from "node:assert/strict";
import test from "node:test";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { localEntries, offerFile, installSamples, samples } from "../packages/core/local-offers";
import { Requests } from "../packages/core/requests";
import { generateBook } from "../packages/core/books";
import { catalog } from "../packages/core/catalog";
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
test("installed examples reach review with the normal search engine and no external indexers", () =>
  isolated(async (s) => {
    const storage = new Storage(),
      r = new Requests(s);
    const list = await installSamples(s, storage);
    assert.equal(list.length, 6);
    const d = new Discovery(s, async () => assert.fail("unexpected indexer request"));
    const engine = new Searches(s, new Acquisition(s, storage), d);
    for (const title of samples) {
      const ask = (msg: string) => r.handle("local", crypto.randomUUID(), msg);
      const offer = await ask("Download " + title.name);
      assert.match(offer.text, /to confirm/);
      const id = (await ask("yes")).request;
      assert.ok(id);
      await engine.run(id);
      const results = await ask("/results " + id);
      assert.match(results.text, /discovery only/);
      assert.match(results.text, /generated examples/);
      assert.equal(
        (await s.pool.query("select * from discoveries where request=$1", [id])).rowCount,
        title.kind === "manga" ? 3 : 1,
      );
    }
    const ask = async (msg: string) => (await r.handle("reader", crypto.randomUUID(), msg)).text;
    assert.match(await ask("Download Meteor Transmission episode 2"), /S1 #2/);
    await ask("yes");
    const id = (await ask("/searches")).match(/^([a-f0-9]{8}) · Meteor Transmission/)?.[1];
    assert.ok(id);
    const [pending] = (await s.pool.query("select id,units from requests where actor='reader'")).rows;
    assert.deepEqual(pending.units, [2]);
    await engine.run(pending.id);
    const key = (await ask("/results " + id)).match(/^([a-f0-9]{12}) · eligible/m)?.[1];
    assert.ok(key);
    assert.match(await ask("/why " + id + " " + key), /units 2/);
    assert.match(await ask("/approve " + id + " " + key), /Approved/);
    assert.match(await ask("/acquire " + id), /enabled/);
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
      const title = { ...original, id: "owned:" + kind + ":" + suffix, name: "Reef " + suffix };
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
