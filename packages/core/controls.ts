import type { PoolClient } from "pg";
import { identity, type Hit, type Verdict } from "./selection";
import type { State } from "./state";

export const instructions =
  "Use /lookup movie, /lookup manga or /lookup anime followed by a title. Use /searches, /results ID [page], /history ID, /why ID KEY, /template ID KEY UNIT, /approve ID KEY, /trust ID KEY, /revoke ID KEY, /pack ID KEY, /reject ID KEY, /retry ID, /cancel ID, /acquire ID or /providers. Use the request ID or its first 8 characters.";
export const command =
  /^\/(searches|results|history|why|template|approve|trust|revoke|pack|reject|retry|cancel|acquire|providers)(?:\s|$)/i;
export async function journal(db: PoolClient, id: string, code: string, detail: string, alert = false) {
  await db.query("insert into search_log(request,code,detail) values($1,$2,$3)", [
    id,
    code,
    detail.slice(0, 600),
  ]);
  if (alert)
    await db.query("insert into search_alerts(request,body) values($1,$2)", [
      id,
      id.slice(0, 8) + " · " + detail.slice(0, 950),
    ]);
}
export function describe(
  row: {
    release: Hit;
    decision: Omit<Verdict, "hit">;
    rejected: boolean;
    accepted: boolean;
    pack: boolean;
  },
  long = false,
) {
  const h = row.release,
    d = row.decision;
  return [
    d.key.slice(0, 12),
    row.rejected ? "rejected" : d.outcome,
    h.name.slice(0, long ? 200 : 80),
    identity(h) ?? h.origin ?? h.provider,
    h.bytes ? h.bytes + " bytes" : "size unknown",
    h.volume ? "volume " + h.volume.number + " · chapters " + h.volume.first + "–" + h.volume.last : "",
    h.extra ? (row.pack ? "pack allowed" : "extras need /pack") : "",
    row.accepted ? "approved once" : "",
    ...d.reasons.slice(0, long ? 8 : 2),
    ...(long
      ? [
          "units " + d.units.slice(0, 20).join(","),
          "quality " + d.quality,
          h.seeds !== undefined ? h.seeds + " seeders" : "",
          h.infoHash ? "hash " + h.infoHash : "",
          h.ref.slice(0, 180),
          ...(h.mirrors ?? []),
          ...(h.files ?? []).slice(0, 8),
        ]
      : []),
  ]
    .filter(Boolean)
    .join(" · ")
    .slice(0, long ? 2900 : 380);
}
export async function control(db: PoolClient, actor: string, input: string): Promise<string> {
  const [op, id = "", key = ""] = input.toLowerCase().split(/\s+/);
  if (op === "/providers") {
    const rows = await db.query(
      "select provider,last_success,last_error,paused_until from discovery_health order by provider",
    );
    return (
      rows.rows
        .map(
          (x) =>
            x.provider +
            " · " +
            (x.last_error ?? "ok") +
            " · " +
            (x.paused_until ?? x.last_success ?? ""),
        )
        .join("\n") || "No provider checks yet."
    );
  }
  const list = op === "/searches";
  if (!list && !/^[a-f0-9-]{8,36}$/.test(id)) return instructions;
  const searches = await db.query(
    "select s.*,r.actor,r.season,r.title,r.units,t.data->>'year' as catalog_year,t.data->>'name' name,t.data->>'kind' kind from searches s join requests r on r.id=s.request join titles t on t.id=r.title where r.actor=$1 and s.request::text like $2 order by s.changed desc limit 15 for update of s",
    [actor, list ? "%" : id + "%"],
  );
  if (list)
    return (
      searches.rows
        .map(
          (r) =>
            r.request.slice(0, 8) + " · " + r.name + " · " + r.phase + " · " + r.summary.slice(0, 100),
        )
        .join("\n") || "No searches yet."
    );
  if (searches.rowCount !== 1) return "Use a unique request ID from /searches.";
  const s = searches.rows[0],
    request = s.request;
  if (op === "/history" || op === "/results") {
    const offset = /^\d{1,4}$/.test(key) ? Math.max(0, Number(key) - 1) * 6 : 0;
    if (op === "/history") {
      const events = await db.query(
        "select code,detail from search_log where request=$1 order by id desc limit 6 offset $2",
        [request, offset],
      );
      return (
        events.rows.map((e) => e.code + " · " + e.detail.slice(0, 450)).join("\n") ||
        "No events on this page."
      );
    }
    const result = await db.query(
      "select * from discoveries where request=$1 and attempt=$2 order by priority,key limit 6 offset $3",
      [request, s.attempt, offset],
    );
    const steps = await db.query(
      "select state,progress,error from acquisition_steps where request=$1 order by asset limit 6",
      [request],
    );
    return [
      s.name + " · " + s.phase + (s.enabled ? " · acquisition enabled" : " · discovery only"),
      s.summary,
      ...steps.rows.map((a) => [a.state, a.progress + " bytes", a.error].filter(Boolean).join(" · ")),
      ...result.rows.map((r) => describe(r)),
    ].join("\n");
  }
  const terminal = ["cancelled", "complete", "processing", "expired"].includes(s.phase);
  if (op === "/cancel") {
    if (terminal) return "Search is already closed.";
    await db.query(
      "update searches set phase='cancelled',summary='Search cancelled',revision=revision+1,changed=now() where request=$1",
      [request],
    );
    await db.query("update search_alerts set sent=now() where request=$1 and sent is null", [request]);
    await journal(db, request, "CANCELLED", "Search cancelled. Existing files remain intact.");
    return "Search cancelled. Active managed transfers will stop. Already imported files remain.";
  }
  const refresh = async (message: string, scan = false) => {
    await db.query(
      "update searches set phase=$2,due=now(),changed=now(),revision=revision+1,summary=$3,expires=case when expires<=now() then now()+interval '30 days' else expires end where request=$1",
      [request, scan ? "searching" : "transferring", message],
    );
    await journal(db, request, "REVIEW", message);
    return message;
  };
  if (op === "/retry" && s.phase !== "complete") return refresh("Search queued again.", true);
  if (op === "/acquire" && !terminal) {
    await db.query("update searches set enabled=true where request=$1", [request]);
    return refresh(
      "Acquisition enabled for this request only. Source and pack approvals still apply.",
      !s.attempt,
    );
  }
  if (!/^[0-9a-f]{12,24}$/.test(key)) return instructions;
  const options = await db.query(
    "select * from discoveries where request=$1 and key like $2 and (attempt=$3 or $4) limit 2",
    [request, key + "%", s.attempt, op === "/revoke"],
  );
  if (options.rowCount !== 1) return "Result unavailable. Refresh /results before selecting.";
  const row = options.rows[0],
    source = identity(row.release);
  if (op === "/why") return describe(row, true);
  if (op === "/template") {
    const unit = Number(input.split(/\s+/)[3]);
    if (!s.units.includes(unit))
      return "Choose one requested unit from " + s.units.slice(0, 20).join(", ") + ".";
    if (row.rejected || row.decision.outcome === "reject" || row.release.grant)
      return "Choose an unbound, compatible search result.";
    const h: Hit = row.release;
    const pixel = h.mirrors?.find((m) => m.startsWith("pixeldrain:"))?.split(":")[1];
    const book = ["comic", "manga"].includes(s.kind);
    const via = h.infoHash
      ? { type: "torrent", hash: h.infoHash, index: null, path: "" }
      : pixel && book
        ? { type: "pixeldrain", ids: [pixel] }
        : { type: "local", file: "" };
    return (
      "Unverified draft only. Verify rights, title, unit, issuer, exact bytes and SHA-256 before adding to .runtime/sources.json and running /retry " +
      id +
      (book
        ? ""
        : ". Video drafts require the sidecar to name the .json file holding measured English + Spanish subtitle evidence") +
      ".\n" +
      JSON.stringify(
        {
          title: s.title,
          year: Number(s.catalog_year),
          kind: s.kind,
          season: s.season,
          unit,
          name: h.name.slice(0, 120),
          authorized: false,
          bytes: null,
          sha256: "",
          via,
          ...(book ? {} : { sidecar: "subtitle-proof.json" }),
        },
        null,
        2,
      )
    );
  }
  if (op === "/revoke" && source) {
    await db.query("delete from trusted_sources where actor=$1 and kind=$2 and identity=$3", [
      actor,
      s.kind,
      source,
    ]);
    await journal(db, request, "REVOKED", source);
    return "Revoked " + source + " for " + s.kind + ".";
  }
  if (terminal) return "Search closed. Retry before changing a selection.";
  if (op === "/reject") {
    await db.query(
      "update discoveries set rejected=true,accepted=false,pack=false where request=$1 and key=$2",
      [request, row.key],
    );
    return refresh("Rejected " + key + ".");
  }
  if (row.rejected || row.decision.outcome === "reject") return "Incompatible or rejected release.";
  if (!row.release.grant)
    return "Discovery only. Verify permissions and add this release to the local sources manifest before selection.";
  if (op === "/trust" && !source)
    return "Unknown issuer. Only one-time approval is available with /approve " + id + " " + key + ".";
  if (op === "/trust" && source) {
    await db.query("insert into trusted_sources values($1,$2,$3) on conflict do nothing", [
      actor,
      s.kind,
      source,
    ]);
    return refresh("Trusted " + source + " for " + s.kind + ".");
  }
  if (op === "/pack" && row.release.extra && row.release.bytes) {
    await db.query("update discoveries set pack=true where request=$1 and key=$2", [request, row.key]);
    return refresh("Allowed the entire " + row.release.bytes + " byte archive for this request.");
  }
  if (op === "/approve") {
    await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
      request,
      row.key,
    ]);
    return refresh("Approved " + key + " once.");
  }
  return instructions;
}
export async function deliverAlerts(
  state: State,
  send: (actor: string, body: string, id: string) => Promise<void>,
) {
  const rows = await state.pool.query(
    "select a.id from search_alerts a join requests r on r.id=a.request where r.actor like 'telegram:%' and sent is null and due<=now() order by a.id limit 10",
  );
  for (const { id } of rows.rows)
    await state
      .tx(async (db) => {
        const row = (
          await db.query(
            "select a.*,r.actor from search_alerts a join requests r on r.id=a.request where a.id=$1 and sent is null and due<=now() for update of a skip locked",
            [id],
          )
        ).rows[0];
        if (!row) return;
        await send(row.actor, row.body, row.request);
        await db.query("update search_alerts set sent=now() where id=$1", [id]);
      })
      .catch(async () => {
        await state.pool.query("update search_alerts set due=now()+interval '1 minute' where id=$1", [
          id,
        ]);
      });
}
