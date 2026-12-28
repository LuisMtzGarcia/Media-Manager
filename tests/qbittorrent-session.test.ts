import test from "node:test";
import assert from "node:assert/strict";
import timersPromises = require("node:timers/promises");
import { QBittorrent } from "../packages/core/transfer";
import type { Storage } from "../packages/core/storage";

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

const ORIGIN = "http://127.0.0.1:8081";
const PASSWORD = "synthetic-managed-password-0123456789";
const HASH = "b".repeat(40);
const MAGNET = "magnet:?xt=urn:btih:" + "c".repeat(40);
const storage = {
  dir: async () => "managed",
  verify: async () => ({ free: 2 ** 40 }),
} as unknown as Storage;

function parseRequest(url: string, init?: RequestInit) {
  const target = new URL(url);
  const headers = new Headers(init?.headers);
  const cookie = headers.get("cookie");
  return {
    url,
    origin: target.origin,
    path: target.pathname,
    method: init?.method ?? "GET",
    cookie,
    sid: cookie?.startsWith("SID=") ? cookie.slice(4) : undefined,
    originHeader: headers.get("origin"),
    referer: headers.get("referer"),
    redirect: init?.redirect,
    signal: init?.signal,
    body: init?.body,
  };
}
type Parsed = ReturnType<typeof parseRequest>;
type SyntheticFile = { name: string; index: number; size: number; priority: number };
type FakeState = {
  validSid: string;
  sidSequence: number;
  present: boolean;
  downloadState: string;
  files: SyntheticFile[];
  applied: { add: number; priorities: { id: string; priority: string }[]; start: number; stop: number };
  logins: Parsed[];
  calls: Parsed[];
};

function fakeQb(
  options: {
    sid?: string;
    state?: string;
    files?: SyntheticFile[];
    present?: boolean;
    beforeLogin?: (req: Parsed, state: FakeState) => Promise<void> | void;
    onLogin?: (req: Parsed, state: FakeState) => Promise<Response | undefined> | Response | undefined;
    onCall?: (
      req: Parsed,
      route: string,
      state: FakeState,
    ) => Promise<Response | undefined> | Response | undefined;
  } = {},
) {
  const state: FakeState = {
    validSid: options.sid ?? "sid-old",
    sidSequence: 0,
    present: options.present ?? true,
    downloadState: options.state ?? "stoppedDL",
    files: structuredClone(
      options.files ?? [
        { name: "0.mkv", index: 0, size: 10, priority: 0 },
        { name: "1.mkv", index: 1, size: 10, priority: 0 },
      ],
    ),
    applied: { add: 0, priorities: [], start: 0, stop: 0 },
    logins: [],
    calls: [],
  };
  const http: typeof fetch = async (input, init) => {
    const req = parseRequest(String(input), init);
    if (req.origin !== ORIGIN) throw Error("NON_MANAGED_ORIGIN");
    if (req.path === "/api/v2/auth/login") {
      state.logins.push(req);
      await options.beforeLogin?.(req, state);
      const override = await options.onLogin?.(req, state);
      if (override) return override;
      const form = req.body as URLSearchParams;
      if (
        req.method !== "POST" ||
        req.redirect !== "error" ||
        req.originHeader !== ORIGIN ||
        req.referer !== ORIGIN + "/" ||
        form.get("username") !== "media-manager" ||
        form.get("password") !== PASSWORD
      )
        return new Response("Fails.", { status: 200 });
      const sid = `sid-${++state.sidSequence}`;
      state.validSid = sid;
      return new Response("Ok.", {
        headers: { "set-cookie": `SID=${sid}; HttpOnly; Path=/` },
      });
    }
    state.calls.push(req);
    const route = req.path.replace("/api/v2/torrents/", "");
    const override = await options.onCall?.(req, route, state);
    if (override) return override;
    if (req.originHeader !== ORIGIN || req.redirect !== "error" || req.sid !== state.validSid)
      return new Response("Forbidden", { status: 403 });
    if (route === "info")
      return Response.json(
        state.present
          ? [{ hash: HASH, tags: "media-manager", save_path: "managed", state: state.downloadState }]
          : [],
      );
    if (route === "files") return Response.json(structuredClone(state.files));
    if (route === "filePrio") {
      const form = req.body as URLSearchParams;
      const id = form.get("id") ?? "";
      const priority = form.get("priority") ?? "";
      state.applied.priorities.push({ id, priority });
      const ids = id.split("|").map(Number);
      state.files = state.files.map((file) =>
        ids.includes(file.index) ? { ...file, priority: Number(priority) } : file,
      );
      return new Response("Ok.");
    }
    if (route === "start") {
      state.applied.start++;
      state.downloadState = "downloading";
      return new Response("Ok.");
    }
    if (route === "stop") {
      state.applied.stop++;
      state.downloadState = "stoppedDL";
      return new Response("Ok.");
    }
    if (route === "add") {
      state.applied.add++;
      state.present = true;
      return new Response("Ok.");
    }
    throw Error(`UNEXPECTED_ROUTE:${route}`);
  };
  return { http, state };
}

function syntheticCredentials(password = PASSWORD) {
  let calls = 0;
  return {
    readPassword: async () => {
      calls++;
      return password;
    },
    get calls() {
      return calls;
    },
  };
}

async function withSid<T>(sid: string | undefined, fn: () => Promise<T>) {
  const old = process.env.QBIT_SID;
  if (sid === undefined) delete process.env.QBIT_SID;
  else process.env.QBIT_SID = sid;
  try {
    return await fn();
  } finally {
    if (old === undefined) delete process.env.QBIT_SID;
    else process.env.QBIT_SID = old;
  }
}

test("recovers a stale managed session for reads and retries a rejected add once", async () => {
  await withSid("sid-stale", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({ sid: "sid-current" });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    const managed = await qb.managed(storage, HASH);
    assert.equal(managed.t.hash, HASH);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(fake.state.validSid, "sid-1");
    assert.equal(process.env.QBIT_SID, "sid-1");
    assert.equal(creds.calls, 1);
    const login = fake.state.logins[0];
    assert.equal(login.path, "/api/v2/auth/login");
    assert.equal(login.method, "POST");
    assert.equal(login.origin, ORIGIN);
    assert.equal(login.originHeader, ORIGIN);
    assert.equal(login.referer, ORIGIN + "/");
    assert.equal(login.redirect, "error");
    assert.equal((login.body as URLSearchParams).get("username"), "media-manager");
    assert.equal((login.body as URLSearchParams).get("password"), PASSWORD);
    assert.deepEqual(
      fake.state.calls.map((call) => call.sid),
      ["sid-stale", "sid-1", "sid-1"],
    );
  });
  await withSid("sid-stale", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({ sid: "sid-current" });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    await qb.stage(storage, MAGNET);
    const adds = fake.state.calls.filter((call) => call.path.endsWith("/add"));
    assert.equal(adds.length, 2);
    assert.equal(adds[0].sid, "sid-stale");
    assert.equal(adds[1].sid, "sid-1");
    assert.equal(fake.state.applied.add, 1);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(process.env.QBIT_SID, "sid-1");
    for (const req of [...fake.state.logins, ...fake.state.calls]) {
      assert.equal(req.origin, ORIGIN);
      assert.equal(req.redirect, "error");
    }
  });
});

test("coalesces concurrent renewals into one loopback login", async () => {
  await withSid("sid-stale", async () => {
    const creds = syntheticCredentials();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fake = fakeQb({
      sid: "sid-current",
      async beforeLogin() {
        markStarted();
        await gate;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    const a = qb.managed(storage, HASH);
    const b = qb.managed(storage, HASH);
    await started;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fake.state.logins.length, 1);
    assert.equal(fake.state.calls.filter((call) => call.path.endsWith("/info")).length, 2);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.files.length, 2);
    assert.equal(rb.files.length, 2);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(creds.calls, 1);
    assert.equal(process.env.QBIT_SID, "sid-1");
    assert.deepEqual(
      fake.state.calls.filter((call) => call.path.endsWith("/info")).map((call) => call.sid),
      ["sid-stale", "sid-stale", "sid-1", "sid-1"],
    );
  });
});

test("handles a stale 403 after another request renewed without logging in again", async () => {
  await withSid("sid-stale", async () => {
    const creds = syntheticCredentials();
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let infoCount = 0;
    const fake = fakeQb({
      sid: "sid-current",
      async onCall(_req, route) {
        if (route === "info") {
          infoCount++;
          if (infoCount === 1) return new Response("Forbidden", { status: 403 });
          if (infoCount === 2) {
            await staleGate;
            return new Response("Forbidden", { status: 403 });
          }
        }
        return undefined;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    const a = qb.managed(storage, HASH);
    const b = qb.managed(storage, HASH);
    await a;
    assert.equal(fake.state.logins.length, 1);
    assert.equal(process.env.QBIT_SID, "sid-1");
    releaseStale();
    const rb = await b;
    assert.equal(rb.t.hash, HASH);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(creds.calls, 1);
    const infoCalls = fake.state.calls.filter((call) => call.path.endsWith("/info"));
    assert.equal(infoCalls.length, 4);
    assert.equal(infoCalls[1].sid, "sid-stale");
    assert.equal(infoCalls[2].sid, "sid-1");
    assert.equal(infoCalls[3].sid, "sid-1");
  });
});

test("bounds renewal to one login and one retry per definitive rejection", async () => {
  await withSid("sid-stale", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({
      sid: "sid-current",
      onCall(_req, route) {
        if (route === "info") return new Response("Forbidden", { status: 403 });
        return undefined;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    await assert.rejects(qb.managed(storage, HASH), /QBIT_AUTH/);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(fake.state.calls.filter((call) => call.path.endsWith("/info")).length, 2);
    assert.equal(creds.calls, 1);
    assert.equal(process.env.QBIT_SID, "sid-1");
  });
  const makeOversized = () =>
    new Response("x".repeat(5000), {
      status: 200,
      headers: { "set-cookie": "SID=oversized" },
    });
  const makeRedirected = () => {
    const response = new Response("Ok.", {
      status: 303,
      headers: { "set-cookie": "SID=redirected", location: "http://192.0.2.81:8081/" },
    });
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
  const makeForeign = () => {
    const response = new Response("Ok.", {
      status: 200,
      headers: { "set-cookie": "SID=foreign" },
    });
    Object.defineProperty(response, "url", { value: "http://192.0.2.81:8081/api/v2/auth/login" });
    return response;
  };
  const variants: [string, (req: Parsed) => Response | undefined][] = [
    ["fails body", () => new Response("Fails.", { status: 200 })],
    ["missing cookie", () => new Response("Ok.", { status: 200 })],
    ["http error", () => new Response("secret-ish upstream body", { status: 500 })],
    ["oversized body", makeOversized],
    ["redirected response", makeRedirected],
    ["foreign response", makeForeign],
  ];
  for (const [name, onLogin] of variants) {
    await withSid("sid-stale", async () => {
      const creds = syntheticCredentials();
      const fake = fakeQb({ sid: "sid-current", onLogin });
      const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
      let caught: unknown;
      try {
        await qb.managed(storage, HASH);
        assert.fail(name);
      } catch (error) {
        caught = error;
      }
      assert.match(String(caught), /QBIT_AUTH/, name);
      assert.doesNotMatch(String(caught), new RegExp(PASSWORD), name);
      assert.doesNotMatch(String(caught), /sid-stale|sid-current|sid-/, name);
      assert.doesNotMatch(String(caught), /secret-ish/, name);
      assert.equal(fake.state.logins.length, 1, name);
      assert.equal(fake.state.calls.length, 1, name);
      assert.equal(fake.state.validSid, "sid-current", name);
      assert.equal(process.env.QBIT_SID, "sid-stale", name);
      assert.equal(creds.calls, 1, name);
    });
  }
  await withSid("sid-stale", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({
      sid: "sid-current",
      onLogin: (req) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = req.signal;
          if (!signal) return reject(Error("MISSING_SIGNAL"));
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    const qb = new QBittorrent(fake.http, {
      readPassword: creds.readPassword,
      timeoutMs: 25,
    });
    const started = Date.now();
    await assert.rejects(qb.managed(storage, HASH), /QBIT_AUTH/);
    assert.ok(Date.now() - started < 2000);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(fake.state.calls.length, 1);
    assert.equal(process.env.QBIT_SID, "sid-stale");
  });
  for (const [name, readPassword] of [
    ["read failure", async () => Promise.reject(Error("ENOENT synthetic"))],
    ["empty password", async () => "   "],
    ["oversized password", async () => "x".repeat(5000)],
  ] as const) {
    await withSid("sid-stale", async () => {
      const fake = fakeQb({ sid: "sid-current" });
      const qb = new QBittorrent(fake.http, { readPassword });
      let caught: unknown;
      try {
        await qb.managed(storage, HASH);
        assert.fail(name);
      } catch (error) {
        caught = error;
      }
      assert.match(String(caught), /QBIT_CONFIG/, name);
      assert.doesNotMatch(String(caught), /ENOENT|x{8}/, name);
      assert.equal(fake.state.logins.length, 0, name);
      assert.equal(fake.state.calls.length, 1, name);
      assert.equal(process.env.QBIT_SID, "sid-stale", name);
    });
  }
  await withSid(undefined, async () => {
    let fetches = 0;
    let passwords = 0;
    const qb = new QBittorrent(
      async () => {
        fetches++;
        return new Response("Ok.");
      },
      {
        readPassword: async () => {
          passwords++;
          return PASSWORD;
        },
      },
    );
    await assert.rejects(qb.managed(storage, HASH), /QBIT_CONFIG/);
    assert.equal(fetches, 0);
    assert.equal(passwords, 0);
  });
});

test("never replays mutations on ambiguous failures or treats non-403 as auth", async () => {
  const variants: [string, (req: Parsed) => Promise<Response> | Response, RegExp][] = [
    ["network", () => Promise.reject(Error("SYNTHETIC_NETWORK")), /SYNTHETIC_NETWORK/],
    ["401", () => new Response("Unauthorized", { status: 401 }), /PROVIDER_HTTP/],
    ["429", () => new Response("Busy", { status: 429 }), /RATE_LIMIT/],
    ["500", () => new Response("Error", { status: 500 }), /PROVIDER_HTTP/],
  ];
  for (const [name, response, code] of variants) {
    await withSid("sid-stale", async () => {
      const creds = syntheticCredentials();
      const fake = fakeQb({
        sid: "sid-current",
        onCall: (req, route) => (route === "add" ? response(req) : undefined),
      });
      const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
      let caught: unknown;
      try {
        await qb.stage(storage, MAGNET);
        assert.fail(name);
      } catch (error) {
        caught = error;
      }
      assert.match(String(caught), code, name);
      assert.equal(fake.state.calls.filter((call) => call.path.endsWith("/add")).length, 1, name);
      assert.equal(fake.state.applied.add, 0, name);
      assert.equal(fake.state.logins.length, 0, name);
      assert.equal(creds.calls, 0, name);
      assert.equal(process.env.QBIT_SID, "sid-stale", name);
    });
  }
  await withSid("sid-stale", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({
      sid: "sid-current",
      onCall: (req, route) => {
        if (route !== "add") return undefined;
        return new Promise<Response>((_resolve, reject) => {
          const signal = req.signal;
          if (!signal) return reject(Error("MISSING_SIGNAL"));
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const qb = new QBittorrent(fake.http, {
      readPassword: creds.readPassword,
      timeoutMs: 25,
    });
    const started = Date.now();
    let caught: unknown;
    try {
      await qb.stage(storage, MAGNET);
      assert.fail("timeout");
    } catch (error) {
      caught = error;
    }
    assert.ok(Date.now() - started < 2000);
    assert.match(String(caught), /TimeoutError|aborted/i);
    assert.equal(fake.state.calls.filter((call) => call.path.endsWith("/add")).length, 1);
    assert.equal(fake.state.applied.add, 0);
    assert.equal(fake.state.logins.length, 0);
    assert.equal(creds.calls, 0);
    assert.equal(process.env.QBIT_SID, "sid-stale");
  });
});

test("renews only from the managed loopback origin and without disclosing credentials", async () => {
  const notManaged = (kind: "redirected" | "foreign") => {
    const response = new Response("Forbidden", { status: 403 });
    if (kind === "redirected") Object.defineProperty(response, "redirected", { value: true });
    else
      Object.defineProperty(response, "url", {
        value: "http://192.0.2.81:8081/api/v2/torrents/info",
      });
    return response;
  };
  for (const kind of ["redirected", "foreign"] as const) {
    await withSid("sid-stale", async () => {
      const creds = syntheticCredentials();
      const fake = fakeQb({
        sid: "sid-current",
        onCall: (_req, route) => (route === "info" ? notManaged(kind) : undefined),
      });
      const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
      await assert.rejects(qb.managed(storage, HASH), /PROVIDER_HTTP/, kind);
      assert.equal(fake.state.logins.length, 0, kind);
      assert.equal(fake.state.calls.length, 1, kind);
      assert.equal(creds.calls, 0, kind);
      assert.equal(process.env.QBIT_SID, "sid-stale", kind);
    });
  }
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({ sid: "sid-old" });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    await qb.managed(storage, HASH);
    assert.equal(fake.state.logins.length, 0);
    assert.equal(creds.calls, 0);
  });
  await withSid("sid-stale", async () => {
    const fake = fakeQb({ sid: "sid-current" });
    const wrong = "synthetic-wrong-password";
    const qb = new QBittorrent(fake.http, { readPassword: async () => wrong });
    let caught: unknown;
    try {
      await qb.managed(storage, HASH);
      assert.fail("wrong password");
    } catch (error) {
      caught = error;
    }
    assert.match(String(caught), /QBIT_AUTH/);
    assert.doesNotMatch(String(caught), new RegExp(wrong));
    assert.doesNotMatch(String(caught), /sid-stale|sid-current|sid-/);
    assert.equal(process.env.QBIT_SID, "sid-stale");
  });
});

test("start selects multiple episode indexes and keeps previously selected episodes active", async () => {
  const files: SyntheticFile[] = [
    { name: "E01.mkv", index: 0, size: 10, priority: 1 },
    { name: "E02.mkv", index: 1, size: 10, priority: 0 },
    { name: "E03.mkv", index: 2, size: 10, priority: 0 },
    { name: "E02.srt", index: 3, size: 1, priority: 0 },
  ];
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({ sid: "sid-old", state: "stoppedUP", files });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    await qb.start(storage, HASH, [0, 1]);
    assert.deepEqual(fake.state.applied.priorities, [
      { id: "2|3", priority: "0" },
      { id: "0|1", priority: "1" },
    ]);
    assert.equal(fake.state.applied.start, 1);
    assert.deepEqual(
      fake.state.files.map((file) => [file.index, file.priority]),
      [
        [0, 1],
        [1, 1],
        [2, 0],
        [3, 0],
      ],
    );
  });
});

test("start retries once and preserves caller authorization and selection gates", async () => {
  const files: SyntheticFile[] = [
    { name: "0.mkv", index: 0, size: 10, priority: 0 },
    { name: "1.mkv", index: 1, size: 10, priority: 0 },
  ];
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    let startAttempts = 0;
    const fake = fakeQb({
      sid: "sid-old",
      files,
      onCall(_req, route) {
        if (route === "start" && ++startAttempts === 1)
          return new Response("Forbidden", { status: 403 });
        return undefined;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    let activeCalls = 0;
    await qb.start(storage, HASH, [1], async () => {
      activeCalls++;
      return true;
    });
    assert.equal(fake.state.applied.start, 1);
    assert.deepEqual(fake.state.applied.priorities, [
      { id: "0", priority: "0" },
      { id: "1", priority: "1" },
    ]);
    assert.equal(fake.state.calls.filter((call) => call.path.endsWith("/start")).length, 2);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(fake.state.validSid, "sid-1");
    assert.equal(process.env.QBIT_SID, "sid-1");
    assert.equal(activeCalls, 2);
  });
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    let startAttempts = 0;
    const fake = fakeQb({
      sid: "sid-old",
      files,
      onCall(_req, route) {
        if (route === "start" && ++startAttempts === 1)
          return new Response("Forbidden", { status: 403 });
        return undefined;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    let activeCalls = 0;
    await assert.rejects(
      qb.start(storage, HASH, [1], async () => {
        activeCalls++;
        return activeCalls === 1;
      }),
      /SEARCH_CHANGED/,
    );
    assert.equal(fake.state.applied.start, 0);
    assert.equal(fake.state.calls.filter((call) => call.path.endsWith("/start")).length, 1);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(activeCalls, 2);
  });
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    let fileAttempts = 0;
    const fake = fakeQb({
      sid: "sid-old",
      files,
      onCall(_req, route) {
        if (route === "filePrio" && ++fileAttempts === 1)
          return new Response("Forbidden", { status: 403 });
        return undefined;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    let activeCalls = 0;
    await assert.rejects(
      qb.start(storage, HASH, [1], async () => {
        activeCalls++;
        return false;
      }),
      /SEARCH_CHANGED/,
    );
    assert.equal(fake.state.applied.priorities.length, 0);
    assert.equal(fake.state.applied.start, 0);
    assert.equal(fake.state.calls.filter((call) => call.path.endsWith("/filePrio")).length, 1);
    assert.equal(fake.state.logins.length, 1);
    assert.equal(activeCalls, 1);
  });
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({ sid: "sid-old", state: "downloading", files });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    await assert.rejects(qb.start(storage, HASH, [1]), /STOP_REQUIRED/);
    assert.equal(fake.state.applied.priorities.length, 0);
    assert.equal(fake.state.applied.start, 0);
    assert.equal(fake.state.logins.length, 0);
    assert.equal(creds.calls, 0);
  });
});

test("start treats slow resume-data checking as pending and still fails closed on wrong selection", async (t) => {
  const waits: number[] = [];
  const restoreWait = replaceProperty(timersPromises, "setTimeout", (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  });
  t.after(restoreWait);
  const files: SyntheticFile[] = [
    { name: "0.mkv", index: 0, size: 10, priority: 0 },
    { name: "1.mkv", index: 1, size: 10, priority: 0 },
  ];
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({
      sid: "sid-old",
      state: "stoppedDL",
      files,
      onCall(_req, route, state) {
        if (route === "filePrio") state.downloadState = "checkingResumeData";
        return undefined;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    assert.equal(await qb.start(storage, HASH, [1]), "pending");
    assert.equal(fake.state.applied.start, 0);
    assert.equal(waits.length, 20);
  });
  await withSid("sid-old", async () => {
    const creds = syntheticCredentials();
    const fake = fakeQb({
      sid: "sid-old",
      state: "stoppedDL",
      files,
      onCall(_req, route) {
        if (route === "filePrio") return new Response("Ok.");
        return undefined;
      },
    });
    const qb = new QBittorrent(fake.http, { readPassword: creds.readPassword });
    await assert.rejects(qb.start(storage, HASH, [1]), /SELECTION_NOT_CONFIRMED/);
    assert.equal(fake.state.applied.start, 0);
  });
});
