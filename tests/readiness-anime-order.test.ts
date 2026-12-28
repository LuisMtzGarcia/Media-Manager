import assert from "node:assert/strict";
import test from "node:test";
import { Discovery } from "../packages/core/discovery";

const hash = "a".repeat(40);
const target = {
  data: {
    id: "test-anime-movie",
    name: "Amber Meridian",
    year: 2024,
    kind: "animeMovie" as const,
    aliases: [],
  },
  season: 1,
  units: [1],
};
const fakeState = { pool: { query: async () => ({ rows: [], rowCount: 0 }) } } as never;
const nyaaBody = `<rss><channel><title>Nyaa</title><item><title>Amber Meridian 2024 1080p</title><guid>https://nyaa.si/view/1</guid><nyaa:infoHash>${hash}</nyaa:infoHash><nyaa:categoryId>1_2</nyaa:categoryId><nyaa:seeders>5</nyaa:seeders><nyaa:size>1 GiB</nyaa:size></item></channel></rss>`;
const prowlarrBody = (title: string, withHash = false) =>
  JSON.stringify([
    {
      indexerId: 7,
      guid: "https://1337x.to/torrent/1/Amber-Meridian-2024-1080p/",
      title,
      indexer: "1337x",
      size: 123,
      seeders: 4,
      ...(withHash ? { infoHash: hash } : {}),
      downloadUrl: "http://127.0.0.1:9696/7/download?apikey=k&link=l",
    },
  ]);

async function runCollect(opts: {
  key?: string | null;
  prowlarr?: string;
  hashMode?: "magnet" | "none" | "bad";
  failProwlarr?: boolean;
  failDirectory?: boolean;
}) {
  const calls: string[] = [];
  const oldKey = process.env.PROWLARR_KEY;
  if (opts.key === null) delete process.env.PROWLARR_KEY;
  else process.env.PROWLARR_KEY = opts.key ?? "k";
  delete process.env.BRAVE_SEARCH_KEY;
  try {
    const d = new Discovery(fakeState);
    d.fetchPage = async (_req, provider, _url, parse) => {
      calls.push(provider);
      if (provider === "prowlarr-directory" && opts.failDirectory) throw Error("LAYOUT_CHANGED");
      if (provider === "prowlarr-directory")
        return parse(
          JSON.stringify([
            { id: 7, protocol: "torrent", enable: true, name: "1337x" },
            { id: 8, protocol: "torrent", enable: true, name: "Nyaa.si" },
          ]),
        );
      if (provider === "prowlarr" || provider === "nyaa-via-prowlarr") {
        if (opts.failProwlarr) throw Error("PROVIDER_HTTP");
        return parse(opts.prowlarr ?? prowlarrBody("Amber Meridian 2024 1080p"));
      }
      if (provider.startsWith("nyaa")) {
        if (provider.endsWith("-detail")) return [];
        return parse(nyaaBody);
      }
      return parse("[]");
    };
    (d as unknown as { http: typeof fetch }).http = async () => {
      if (opts.hashMode === "none") return new Response(null, { status: 200 });
      if (opts.hashMode === "bad")
        return new Response(null, { status: 301, headers: { location: "magnet:?xt=urn:btih:zz" } });
      return new Response(null, {
        status: 301,
        headers: { location: "magnet:?xt=urn:btih:" + "A".repeat(40) + "&dn=x" },
      });
    };
    const result = await d.collect(crypto.randomUUID(), target as never, async () => true);
    return { calls, result };
  } finally {
    if (oldKey === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = oldKey;
  }
}

test("animeMovie: usable 1337x hit skips direct Nyaa", async () => {
  const { calls, result } = await runCollect({});
  assert.ok(calls.includes("prowlarr"));
  assert.equal(
    calls.some((c) => c.startsWith("nyaa")),
    false,
    calls.join(","),
  );
  assert.ok(result.hits.some((h) => h.provider === "prowlarr" && h.infoHash === hash));
});
test("animeMovie: wrong-year 1337x falls back to direct Nyaa", async () => {
  const { calls, result } = await runCollect({ prowlarr: prowlarrBody("Amber Meridian 2023 1080p") });
  assert.equal(calls.filter((c) => c === "prowlarr-directory").length, 1, calls.join(","));
  assert.ok(calls.includes("prowlarr"));
  assert.ok(
    calls.some((c) => c.startsWith("nyaa-rss")),
    calls.join(","),
  );
  assert.ok(result.hits.some((h) => h.provider === "nyaa"));
});
test("animeMovie: empty 1337x falls back to direct Nyaa", async () => {
  const { calls } = await runCollect({ prowlarr: "[]" });
  assert.ok(
    calls.some((c) => c.startsWith("nyaa-rss")),
    calls.join(","),
  );
});
test("animeMovie: missing hash falls back to direct Nyaa", async () => {
  const { calls } = await runCollect({ hashMode: "none" });
  assert.ok(
    calls.some((c) => c.startsWith("nyaa-rss")),
    calls.join(","),
  );
});
test("animeMovie: Prowlarr error falls back to direct Nyaa", async () => {
  const { calls } = await runCollect({ failProwlarr: true });
  assert.ok(
    calls.some((c) => c.startsWith("nyaa-rss")),
    calls.join(","),
  );
});
test("animeMovie: a failed indexer directory is fetched once, then direct Nyaa", async () => {
  const { calls } = await runCollect({ failDirectory: true });
  assert.equal(calls.filter((c) => c === "prowlarr-directory").length, 1, calls.join(","));
  assert.ok(
    calls.some((c) => c.startsWith("nyaa-rss")),
    calls.join(","),
  );
});
test("animeMovie: missing Prowlarr config uses direct Nyaa only", async () => {
  const { calls } = await runCollect({ key: null });
  assert.equal(calls.includes("prowlarr"), false, calls.join(","));
  assert.ok(
    calls.some((c) => c.startsWith("nyaa-rss")),
    calls.join(","),
  );
});
