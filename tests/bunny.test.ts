import assert from "node:assert/strict";
import test from "node:test";
import { zipSync } from "fflate";
import { downloadBunny } from "../packages/core/bunny";
import type { Storage } from "../packages/core/storage";

const url = "https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4.zip";

const mp4 = Buffer.concat([
  Buffer.from("000000186674797069736f6d0000020069736f6d6d703432", "hex"),
  Buffer.alloc(1024, 0x5a),
]);

function bunnyZip(member = "BigBuckBunny_320x180.mp4", bytes: Uint8Array = mp4) {
  return Buffer.from(zipSync({ [member]: bytes }, { level: 0, mtime: new Date(2020, 0, 1) }));
}

function mockStorage(failVerify = false) {
  const events: string[] = [];
  const published: { parts: string[]; name: string; bytes: Buffer }[] = [];
  const storage: Pick<Storage, "verify" | "publish"> = {
    async verify() {
      events.push("verify");
      if (failVerify) throw Error("VOLUME_OFFLINE");
      return { free: 64 * 2 ** 30, total: 128 * 2 ** 30 };
    },
    async publish(parts, name, bytes) {
      events.push("publish");
      published.push({ parts: [...parts], name, bytes });
      return "published";
    },
  };
  return { storage, events, published };
}

function mockHttp(reply: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const http: typeof fetch = async (input, init) => {
    const target = String(input);
    calls.push({ url: target, init });
    return reply(target, init);
  };
  return { http, calls };
}

function assertFixedRequest(calls: { url: string; init?: RequestInit }[]) {
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, url);
  assert.equal(calls[0]?.init?.redirect, "error");
}

test("bunny download refuses network when volume verification fails", async () => {
  const { storage, events, published } = mockStorage(true);
  const { http, calls } = mockHttp(() => new Response(bunnyZip(), { status: 200 }));
  await assert.rejects(downloadBunny(storage, http));
  assert.equal(calls.length, 0);
  assert.equal(published.length, 0);
  assert.deepEqual(events, ["verify"]);
});

test("bunny download rejects HTTP failures and redirects without publishing", async () => {
  const responses: Array<() => Response> = [
    () => new Response("not found", { status: 404 }),
    () => new Response("unavailable", { status: 503 }),
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.invalid/BigBuckBunny_320x180.mp4.zip" },
      }),
  ];
  for (const response of responses) {
    const { storage, published } = mockStorage();
    const { http, calls } = mockHttp(response);
    await assert.rejects(downloadBunny(storage, http));
    assertFixedRequest(calls);
    assert.equal(published.length, 0);
  }
  const { storage, published } = mockStorage();
  const { http, calls } = mockHttp(() => Promise.reject(new TypeError("NETWORK_DOWN")));
  await assert.rejects(downloadBunny(storage, http));
  assertFixedRequest(calls);
  assert.equal(published.length, 0);
});

test("bunny download never publishes wrong or truncated content", async () => {
  const valid = bunnyZip();
  const half = valid.subarray(0, Math.floor(valid.length / 2));
  const body = "<html>maintenance</html>";
  const cases = [
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/html", "content-length": String(body.length) },
    }),
    new Response(bunnyZip("README.txt", Buffer.from("not the movie")), {
      status: 200,
      headers: { "content-type": "application/zip" },
    }),
    new Response(valid.subarray(0, valid.length - 10), {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-length": String(valid.length - 10),
      },
    }),
    new Response(half, {
      status: 200,
      headers: { "content-type": "application/zip", "content-length": String(valid.length) },
    }),
  ];
  for (const response of cases) {
    const { storage, published } = mockStorage();
    const { http, calls } = mockHttp(() => response);
    await assert.rejects(downloadBunny(storage, http));
    assertFixedRequest(calls);
    assert.equal(published.length, 0);
  }
});

test("bunny download rejects a synthetic ZIP that fails the pinned SHA256", async () => {
  const bytes = bunnyZip();
  const { storage, events, published } = mockStorage();
  const { http, calls } = mockHttp(
    () =>
      new Response(bytes, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(bytes.length) },
      }),
  );
  await assert.rejects(downloadBunny(storage, http));
  assertFixedRequest(calls);
  assert.ok(events.includes("verify"));
  assert.ok(!events.includes("publish"));
  assert.equal(published.length, 0);
});
