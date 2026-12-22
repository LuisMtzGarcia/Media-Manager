import test from "node:test";
import assert from "node:assert/strict";
import { OpenSubtitles } from "../packages/core/sync";
import type { Storage } from "../packages/core/storage";
test("subtitle download rejects untrusted links with UNSAFE_LINK", async () => {
  const bad = new OpenSubtitles("test", "fake", async () =>
    Response.json({ link: "https://other.invalid/credential" }),
  );
  await assert.rejects(bad.get({} as Storage, 1, 300), /UNSAFE_LINK/);
});
