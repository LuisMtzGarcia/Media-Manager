"use strict";
// The base preload blocks all global fetches and replaces BullMQ. Make one
// exception for authenticated library reads and explicit scans on our server.
const http = globalThis.fetch;
const kind = process.env.AUDIT_LIBRARY;
if (!process.env.READINESS_PG_PORT) throw Error("READINESS_PG_PORT_MISSING");
const { port, checkRoot } = require("./readiness-library-guard.cjs").guard(kind);
const deny = globalThis.fetch;
if (!globalThis.__READINESS_ISOLATION_ACTIVE__ || http === deny) throw Error("READINESS_NO_PRELOAD");
const komga = kind === "komga";
const key = komga ? process.env.KOMGA_PASSWORD : process.env.JELLY_KEY;
if (!key) throw Error("READINESS_CREDENTIAL_MISSING");
const auth = komga
  ? "Basic " + Buffer.from("manager@localhost.invalid:" + key).toString("base64")
  : 'MediaBrowser Token="' + key + '"';
const origin = komga ? "http://127.0.0.1:25601" : "http://127.0.0.1:18096";
globalThis.fetch = (resource, init) => {
  const u = new URL(String(resource));
  const get = komga
    ? /^\/api\/v1\/(libraries|books|series)(?:\/|$)/
    : /^\/(Library\/VirtualFolders|ScheduledTasks|Items)$/;
  const post = komga ? /^\/api\/v1\/libraries\/[A-Za-z0-9_-]+\/scan$/ : /^\/Library\/Refresh$/;
  const allowed =
    init?.method === "GET" ? get.test(u.pathname) : init?.method === "POST" && post.test(u.pathname);
  if (
    u.origin !== origin ||
    u.username ||
    u.password ||
    u.hash ||
    init?.headers?.Authorization !== auth ||
    init.redirect !== "error" ||
    !allowed
  )
    return deny(resource, init);
  checkRoot();
  u.port = String(port);
  return http(u, init);
};
globalThis.__READINESS_LIBRARY_ACTIVE__ = true;
