// Preload: retarget hardcoded 15432 Pool to READINESS_PG_PORT; block fetch and
// replace BullMQ with a close-only fake (Pipeline opens live Redis 16379).
const Module = require("node:module");
const pg = require("pg");
const target = Number(process.env.READINESS_PG_PORT);
if (!Number.isInteger(target) || target < 20000 || target > 65535 || [8080, 15432, 16379].includes(target)) throw Error("READINESS_PG_PORT_MISSING");
class IsolatedPool extends pg.Pool {
  constructor(config) {
    if (config?.host === "127.0.0.1" && config.port === 15432) config = { ...config, port: target };
    super(config);
  }
}
pg.Pool = IsolatedPool;
class FakeQueue {
  on() { return this; }
  async close() {}
  async add() { throw Error("READINESS_QUEUE_BLOCKED"); }
  async upsertJobScheduler() { throw Error("READINESS_QUEUE_BLOCKED"); }
  async getActiveCount() { throw Error("READINESS_QUEUE_BLOCKED"); }
  async getWaitingCount() { throw Error("READINESS_QUEUE_BLOCKED"); }
}
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === "bullmq") return { Queue: FakeQueue, Worker: FakeQueue };
  return origLoad.call(this, req, ...rest);
};
globalThis.fetch = async () => { throw Error("READINESS_NETWORK_BLOCKED"); };
globalThis.__READINESS_ISOLATION_ACTIVE__ = true;
globalThis.__READINESS_PG_PORT__ = target;
module.exports = { IsolatedPool };
