import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "fflate";
import { State, digest } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { manifest } from "../packages/core/grants";
import { Acquisition } from "../packages/core/acquire";
import { Pipeline } from "../packages/core/worker";
import { catalog, type Title } from "../packages/core/catalog";
import { sampleClip } from "../packages/core/video";
import { generateBook } from "../packages/core/books";
import { Storage } from "../packages/core/storage";

test("confirmed comic, manga, film, TV, anime and anime film pass through review, authorization, preparation and real library scans", {
  timeout: 220000,
}, async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const s = new State(schema),
    storage = new Storage();
  const p = new Pipeline(s),
    r = new Requests(s);
  const dir = ["Downloads", "Complete"];
  try {
    await s.migrate();
    const ask = async (text: string) => await r.handle("local", crypto.randomUUID(), text);
    for (const [i, kind] of (
      ["comic", "manga", "movie", "tv", "anime", "animeMovie"] as const
    ).entries()) {
      const book = kind === "comic" || kind === "manga";
      const episode = kind === "tv" || kind === "anime";
      const title: Title = {
        id: "validation-" + kind,
        name: [
          "Harbor Sketches",
          "Signal Pages",
          "Midnight Test Pattern",
          "Coastal Test Signals",
          "Meteor Transmission",
          "Comet Test Pattern",
        ][i],
        year: 2026,
        kind,
        aliases: [],
        ...(episode ? { seasons: [{ total: 1, released: 1 }] } : { released: 1 }),
      };
      await s.tx((db) => s.put(db, title));
      const request = await ask("Download " + title.name);
      assert.match(request.text, /confirm/);
      const id = (await ask("yes")).request;
      assert.ok(id);
      let data: Buffer, sidecar: string | undefined;
      const archive = kind === "comic";
      let memberHash: string | undefined;
      if (book) {
        data = await generateBook({ ...catalog[kind === "manga" ? 1 : 0], name: title.name }, 1);
        if (archive) {
          memberHash = digest(data);
          data = Buffer.from(
            zipSync(
              { "001.cbz": data, "002.cbz": await generateBook({ ...catalog[0], name: title.name }, 2) },
              { level: 0, mtime: new Date(2020, 0, 1) },
            ),
          );
        }
      } else {
        data = (await sampleClip(storage, 1, 30 + i, kind.startsWith("anime") ? "jpn" : "eng")).bytes;
        const tracks = [];
        for (const language of ["en", "es-MX"]) {
          const body = Buffer.from(
            "1\n00:00:00,100 --> 00:00:02,400\n" +
              (language === "en" ? "Check one" : "Prueba uno") +
              "\n\n2\n00:00:03,000 --> 00:00:05,800\n" +
              (language === "en" ? "Check two" : "Prueba dos") +
              "\n",
          );
          const name = "check-" + digest(body) + ".srt";
          await storage.publish(dir, name, body);
          tracks.push({
            name,
            hash: digest(body),
            language,
            full: true,
            forced: false,
            verifiedDriftMs: 0,
          });
        }
        sidecar = "proof-" + digest(data) + ".json";
        await storage.publish(
          dir,
          sidecar,
          Buffer.from(JSON.stringify({ verifiedFor: digest(data), tracks })),
        );
      }
      const name = digest(data) + (archive ? ".zip" : book ? ".cbz" : ".mkv");
      await storage.publish(dir, name, data);
      const list = manifest([
        {
          title: title.id,
          kind,
          season: 1,
          unit: 1,
          name: title.name,
          authorized: true,
          year: title.year,
          bytes: data.length,
          sha256: digest(data),
          via: { type: "local", file: name },
          sidecar,
          ...(archive ? { archive: { format: "zip", member: "001.cbz", sha256: memberHash } } : {}),
        },
      ]);
      const engine = new Searches(s, new Acquisition(s, storage), undefined, async () => list);
      await engine.run(id);
      const key = (await s.pool.query("select key from discoveries where request=$1", [id])).rows[0].key;
      await ask("/approve " + id + " " + key);
      if (archive) await ask("/pack " + id + " " + key);
      await engine.run(id);
      assert.equal(
        (await s.pool.query("select * from acquisition_steps where request=$1", [id])).rowCount,
        0,
      );
      await ask("/acquire " + id);
      await engine.run(id);
      const asset = (await s.pool.query("select id,state from assets where title=$1", [title.id]))
        .rows[0];
      const step = (
        await s.pool.query("select state,error from acquisition_steps where request=$1", [id])
      ).rows[0];
      assert.equal(
        asset.state,
        "queued",
        kind + " " + JSON.stringify(step) + " " + (await ask("/history " + id)).text,
      );
      await p.process(asset.id);
      await p.deliver();
      await p.deliver();
      assert.equal((await s.pool.query("select * from notices where request=$1", [id])).rowCount, 1);
      assert.equal(
        (await s.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "complete",
      );
      console.log(kind, "verified");
    }
  } finally {
    await p.close();
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
