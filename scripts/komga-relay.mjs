// Optional, explicit Komga LAN relay for one fixed private address.
// Binds only 192.168.1.108:25601 and accepts IPv4 peers in 192.168.1.0/24 only.
// Forwards every accepted connection to the fixed target 127.0.0.1:25601.
// No command-line overrides, environment overrides, fallback bind or fallback target.
// Handles errors and shuts down cleanly; changes no firewall, Komga or router settings.
import net from "node:net";
import { pathToFileURL } from "node:url";

export const RELAY = Object.freeze({
  bindAddress: "192.168.1.108",
  bindPort: 25601,
  peerNetwork: "192.168.1.0/24",
  targetAddress: "127.0.0.1",
  targetPort: 25601,
  connectTimeoutMs: 10000,
});

function parseIpv4(address) {
  if (typeof address !== "string") return null;
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

export function isAllowedPeer(address, family) {
  if (family !== "IPv4") return false;
  const octets = parseIpv4(address);
  if (octets === null) return false;
  const [first, second, third, host] = octets;
  return first === 192 && second === 168 && third === 1 && host >= 1 && host <= 254;
}

function errorCode(error) {
  if (error && typeof error === "object" && typeof error.code === "string") return error.code;
  if (error instanceof Error) return error.message;
  return "unknown error";
}

function safeDestroy(socket) {
  try {
    socket.destroy();
  } catch {
    // Cleanup errors are ignored while failing closed.
  }
}

export function createKomgaRelay({
  netModule = net,
  log = console,
  onFatal = () => {},
  connectTimeoutMs = RELAY.connectTimeoutMs,
} = {}) {
  const sockets = new Set();
  let closed = false;
  let fatalReported = false;

  function write(level, message) {
    const method = typeof log?.[level] === "function" ? log[level] : log?.log;
    if (typeof method === "function") method.call(log, message);
  }

  const server = netModule.createServer((client) => {
    handleClient(client);
  });

  function rejectClient(client, message) {
    try {
      client.on("error", () => {});
    } catch {
      // A socket that cannot take listeners is still destroyed.
    }
    safeDestroy(client);
    if (message) write("warn", message);
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const socket of sockets) safeDestroy(socket);
    sockets.clear();
    try {
      if (server.listening) server.close();
    } catch {
      // Closing a failed listener is safe.
    }
  }

  function fail(message) {
    if (fatalReported) return;
    fatalReported = true;
    write("error", message);
    close();
    onFatal(1);
  }

  function handleClient(client) {
    if (closed) {
      rejectClient(client);
      return;
    }

    let address;
    let family;
    try {
      address = client.remoteAddress;
      family = client.remoteFamily;
    } catch {
      rejectClient(client);
      return;
    }

    if (!isAllowedPeer(address, family)) {
      rejectClient(client, `Komga LAN relay rejected peer ${String(address)} (${String(family)}).`);
      return;
    }

    let upstream;
    try {
      upstream = netModule.connect({
        host: RELAY.targetAddress,
        port: RELAY.targetPort,
        family: 4,
      });
    } catch (error) {
      rejectClient(
        client,
        `Komga LAN relay could not reach ${RELAY.targetAddress}:${RELAY.targetPort} (${errorCode(error)}).`,
      );
      return;
    }

    sockets.add(client);
    sockets.add(upstream);
    let paired = true;
    let timer = null;

    const teardown = () => {
      if (!paired) return;
      paired = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      sockets.delete(client);
      sockets.delete(upstream);
      safeDestroy(client);
      safeDestroy(upstream);
    };

    const onError = (error) => {
      write("warn", `Komga LAN relay connection closed after error (${errorCode(error)}).`);
      teardown();
    };

    client.on("error", onError);
    upstream.on("error", onError);
    client.on("close", teardown);
    upstream.on("close", teardown);

    timer = setTimeout(() => {
      write(
        "warn",
        `Komga LAN relay target ${RELAY.targetAddress}:${RELAY.targetPort} did not connect in time.`,
      );
      teardown();
    }, connectTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    upstream.once("connect", () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!paired || closed) {
        teardown();
        return;
      }
      try {
        client.pipe(upstream);
        upstream.pipe(client);
      } catch (error) {
        write("warn", `Komga LAN relay could not pipe a connection (${errorCode(error)}).`);
        teardown();
      }
    });
  }

  server.on("error", (error) => {
    fail(`Komga LAN relay listener error on ${RELAY.bindAddress}:${RELAY.bindPort} (${errorCode(error)}).`);
  });

  server.listen({
    host: RELAY.bindAddress,
    port: RELAY.bindPort,
    exclusive: true,
  });

  return {
    server,
    close,
    get socketCount() {
      return sockets.size;
    },
  };
}

function run() {
  if (process.argv.length > 2) {
    console.error("Komga LAN relay does not accept arguments; bind and target are fixed.");
    process.exitCode = 1;
    return;
  }

  const relay = createKomgaRelay({
    onFatal: () => {
      process.exitCode = 1;
    },
  });

  relay.server.once("listening", () => {
    console.log(`Komga LAN relay listening on http://${RELAY.bindAddress}:${RELAY.bindPort}`);
    console.log(
      `Allowed peers: IPv4 ${RELAY.peerNetwork} only. Fixed target: http://${RELAY.targetAddress}:${RELAY.targetPort}`,
    );
    console.log("No firewall or Komga settings were changed. Press Ctrl+C to stop the relay.");
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping Komga LAN relay...");
    relay.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("SIGBREAK", stop);
}

const entry = process.argv[1];
if (typeof entry === "string" && import.meta.url === pathToFileURL(entry).href) {
  run();
}
