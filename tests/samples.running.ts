import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import sharp from "sharp";
import { State, digest } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { grants } from "../packages/core/grants";
import { control } from "../packages/core/controls";
import { sample } from "../packages/core/catalog";
import { bounded } from "../packages/core/providers";
import { Storage, fileHash } from "../packages/core/storage";
import { installSamples, samples } from "../packages/core/local-offers";

// Opt-in only. Exercises the running worker against our actual local libraries.
// Only approve fresh digests for built-in examples. Do not alter conversation choices or standing trust.
test("live queues deliver locally generated manga, anime and movie samples", {
  timeout: 240000,
}, async (t) => {
  const state = new State(),
    storage = new Storage();
  try {
    const requests = new Requests(state);
    assert.ok(
      !(await grants()).some((g) => samples.some((s) => g.title === s.id)),
      "Sample ID already used by operator",
    );
    const entries = await installSamples(state, storage);
    const pending = new Map<string, string>();
    for (const title of samples) {
      const units = sample(title);
      const id = await state.tx(async (db) => {
        const [hit] = await state.search(db, "Download " + title.name);
        assert.equal(hit?.id, title.id);
        const existing = await db.query(
          "select id from requests where actor='local' and title=$1 and season=1 and units=$2::int[]",
          [title.id, units],
        );
        if (existing.rowCount) return existing.rows[0].id as string;
        const result = await requests.accept(db, "local", {
          id: title.id,
          season: 1,
          units,
          follow: false,
        });
        return result.request;
      });
      assert.ok(id);
      pending.set(title.id, id);
    }
    const deadline = Date.now() + 200000;
    while (pending.size && Date.now() < deadline) {
      for (const [title, id] of pending) {
        const row = (
          await state.pool.query(
            "select s.phase,s.attempt,s.enabled,r.notified,r.units from searches s join requests r on r.id=s.request where s.request=$1",
            [id],
          )
        ).rows[0];
        assert.ok(row, "Missing search for " + title);
        if (row.phase === "review" && !row.enabled) {
          const hits = (
            await state.pool.query(
              "select key,release from discoveries where request=$1 and attempt=$2",
              [id, row.attempt],
            )
          ).rows;
          const expected = entries
            .filter((g) => g.title === title && row.units.includes(g.unit))
            .map((g) => digest(JSON.stringify(g)))
            .sort();
          assert.deepEqual(hits.map((h) => h.release.grant).sort(), expected);
          await state.tx(async (db) => {
            for (const hit of hits) {
              assert.ok(!hit.release.extra);
              const msg = await control(db, "local", "/approve " + id + " " + hit.key);
              assert.match(msg, /Approved/);
            }
            assert.match(await control(db, "local", "/acquire " + id), /enabled/);
          });
          t.diagnostic(title + " approved " + expected.length + " exact local files");
        }
        if (row.phase === "complete" && row.notified) {
          const assets = (
            await state.pool.query(
              "select unit,filename,hash,report->>'remote' as remote from assets where title=$1 and season=1 and unit=any($2) and state='available' order by unit",
              [title, row.units],
            )
          ).rows;
          assert.equal(assets.length, row.units.length);
          for (const a of assets) {
            assert.equal(a.hash, entries.find((e) => e.title === title && e.unit === a.unit)?.sha256);
            await storage.verify();
            assert.equal(await fileHash(a.filename), a.hash);
            assert.match(a.remote, /^[a-z0-9-]+$/i);
            if (title === "sample:manga") {
              const auth = Buffer.from(
                "manager@localhost.invalid:" + process.env.KOMGA_PASSWORD,
              ).toString("base64");
              const image = await bounded(
                await fetch("http://127.0.0.1:25601/api/v1/books/" + a.remote + "/pages/1", {
                  headers: { Authorization: "Basic " + auth },
                  redirect: "error",
                  signal: AbortSignal.timeout(8000),
                }),
                2 ** 20,
              );
              assert.equal((await sharp(image).metadata()).width, 1200);
            } else {
              const res = await fetch(
                "http://127.0.0.1:18096/Videos/" + a.remote + "/stream?static=true",
                {
                  headers: {
                    Authorization: 'MediaBrowser Token="' + process.env.JELLY_KEY + '"',
                    Range: "bytes=0-63",
                  },
                  redirect: "error",
                  signal: AbortSignal.timeout(8000),
                },
              );
              assert.equal(res.status, 206);
              assert.equal((await bounded(res, 64)).readUInt32BE(), 0x1a45dfa3);
            }
          }
          assert.equal(
            (await state.pool.query("select * from notices where request=$1", [id])).rowCount,
            1,
          );
          t.diagnostic(title + " " + assets.length + " verified via media server, one notice");
          pending.delete(title);
        }
      }
      if (pending.size) await wait(1500);
    }
    assert.equal(pending.size, 0, "Incomplete: " + [...pending.keys()].join(", "));
  } finally {
    await state.close();
  }
});
