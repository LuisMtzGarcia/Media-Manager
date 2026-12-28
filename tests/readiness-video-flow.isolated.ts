import assert from "node:assert/strict";
import test from "node:test";
import { runF1 } from "./readiness-video-flow-f1";
import { runF2 } from "./readiness-video-flow-f2";
import { runT1 } from "./readiness-video-flow-t1";
import { runT2 } from "./readiness-video-flow-t2";

const globals = globalThis as typeof globalThis & {
  __READINESS_ISOLATION_ACTIVE__?: boolean;
  __READINESS_PG_PORT__?: number;
  __READINESS_LIBRARY_ACTIVE__?: boolean;
};
assert.equal(globals.__READINESS_ISOLATION_ACTIVE__, true);
assert.ok(Number.isSafeInteger(globals.__READINESS_PG_PORT__));
assert.ok(globals.__READINESS_PG_PORT__! >= 20000 && globals.__READINESS_PG_PORT__! <= 65535);
assert.equal(process.env.AUDIT_LIBRARY, "jellyfin");
assert.equal(globals.__READINESS_LIBRARY_ACTIVE__, true);

test(
  "F1 movie found on 1337x, wrong actor rejected, owner approves, transfer, verification, publication and Jellyfin import with pending subtitles",
  { timeout: 180000 },
  () => runF1(),
);
test(
  "F2 anime film misses 1337x, falls back to Nyaa, requires Japanese audio and refuses a release without it",
  { timeout: 240000 },
  () => runF2(),
);
test(
  "T1 few episodes then whole season reuses stable ids and hashes, transfers only missing files and does not request the next season",
  { timeout: 180000 },
  () => runT1(),
);
test(
  "T2 followed weekly show gets one new episode after a missed interval, overlapping polls create one request, gated then one import",
  { timeout: 180000 },
  () => runT2(),
);
