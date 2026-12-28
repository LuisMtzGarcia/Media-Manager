import { stat } from "node:fs/promises";
import type { State } from "../../packages/core/state";
import {
  createPairingCode,
  listSessions,
  pruneWebState,
  revokeAllSessions,
  revokeSession,
} from "../../packages/core/web-auth";
import { WEB_OWNER_ACTOR } from "../../packages/core/owner-channels";
import { webOutboxStats } from "../../packages/core/web-outbox";
import { createWebChatServer } from "./web-chat-server";

const usage = `Media Manager web chat (off by default)
  web-chat start                 Start the loopback-only chat server
  web-chat status                Show sessions, push subscriptions and delivery state
  web-chat pair [label]          Create a one-time pairing code shown only on this PC
  web-chat devices               List paired devices
  web-chat revoke <id|--all>     Revoke one device session or all sessions`;

function formatDate(value: Date | string | null | undefined) {
  if (!value) return "-";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().replace(".000Z", "Z");
}

export async function webChatCommand(state: State, args: string[]): Promise<unknown> {
  const sub = (args[0] ?? "start").toLowerCase();
  if (sub === "start") {
    let server: Awaited<ReturnType<typeof createWebChatServer>>;
    try {
      server = await createWebChatServer({ state });
    } catch (error) {
      if (error instanceof Error && error.message.includes("WEB_CHAT_ORIGIN")) {
        console.error(
          "WEB_CHAT_ORIGIN is required: set WEB_CHAT_ORIGIN=https://<pc-tailnet-name> (for example https://pc.tailnet.ts.net) in .env or the environment.",
        );
        process.exitCode = 1;
        return undefined;
      }
      throw error;
    }
    console.log(`Web chat listening on loopback ${server.host}:${server.port}.`);
    await new Promise<void>((resolveStop) => {
      const stop = () => resolveStop();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    await server.close();
    return "Web chat stopped.";
  }
  if (sub === "pair") {
    const pairing = await createPairingCode(state);
    return [
      `Pairing code: ${pairing.code}`,
      `Expires: ${formatDate(pairing.expiresAt)} (${pairing.ttlMinutes} minutes, one use)`,
      "Enter it in the Media Manager web chat page on your phone. Do not share it.",
    ].join("\n");
  }
  if (sub === "devices") {
    const sessions = await listSessions(state, WEB_OWNER_ACTOR);
    if (!sessions.length) return "No paired devices.";
    const now = Date.now();
    return sessions
      .map((session) => {
        const expired = new Date(session.expires_at).getTime() <= now;
        const status = session.revoked_at ? "revoked" : expired ? "expired" : "active";
        return [
          session.id,
          session.label,
          status,
          `created ${formatDate(session.created_at)}`,
          `last seen ${formatDate(session.last_seen_at)}`,
          `expires ${formatDate(session.expires_at)}`,
        ].join(" | ");
      })
      .join("\n");
  }
  if (sub === "revoke") {
    const target = args[1];
    if (!target) return usage;
    if (target === "--all") {
      const count = await revokeAllSessions(state, WEB_OWNER_ACTOR);
      return `Revoked ${count} device session${count === 1 ? "" : "s"}.`;
    }
    const sessions = await listSessions(state, WEB_OWNER_ACTOR);
    const matches = sessions.filter((session) => session.id === target || session.id.startsWith(target));
    if (matches.length !== 1) return matches.length ? "Device id is ambiguous." : "No matching device.";
    const match = matches[0];
    if (!match) return "No matching device.";
    const revoked = await revokeSession(state, match.id);
    return revoked ? `Revoked device ${match.id}.` : "Device was already revoked.";
  }
  if (sub === "status") {
    await pruneWebState(state);
    const [channels, sessions, subscriptions, outbox, keys] = await Promise.all([
      state.pool.query(
        "select channel,count(*)::int count,count(*) filter (where revoked_at is null and verified)::int active from owner_channels group by channel order by channel",
      ),
      state.pool.query(
        `select count(*) filter (where revoked_at is null and expires_at>now())::int active,
                count(*) filter (where revoked_at is not null)::int revoked,
                count(*)::int total from web_sessions where actor=$1`,
        [WEB_OWNER_ACTOR],
      ),
      state.pool.query("select count(*)::int count from web_push_subscriptions where actor=$1", [
        WEB_OWNER_ACTOR,
      ]),
      webOutboxStats(state),
      stat(".runtime/web-push.json").then(() => true).catch(() => false),
    ]);
    return {
      channels: channels.rows,
      sessions: sessions.rows[0],
      pushSubscriptions: subscriptions.rows[0]?.count ?? 0,
      outbox,
      vapidKeysPresent: keys,
    };
  }
  return usage;
}
