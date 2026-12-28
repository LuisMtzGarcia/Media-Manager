import type { State } from "./state";

export type PostAlertState = "working" | "held" | "handed";

const ACTIONS: Record<string, string> = {
  RIGHTS_REVIEW:
    "re-confirm the exact staged movie with /stage ID KEY CONFIRM, or correct approval, trust, acquisition or pack consent, then retry.",
  SUBTITLE_REVIEW: "repair English and Latin American Spanish subtitle evidence, then retry.",
  STALE_EVIDENCE: "repair subtitle evidence bound to the exact file, then retry.",
  IDENTITY_REVIEW: "correct the release identity or select another result, then retry.",
  QUALITY_REVIEW: "review the measured quality or select another release, then retry.",
  DV_REVIEW: "review video compatibility or select another release, then retry.",
  AUDIO_REVIEW: "review audio compatibility or select another release, then retry.",
  DUPLICATE: "identical content already exists; no further action is needed.",
  CONFLICT: "resolve the asset conflict, then retry.",
  CHECKSUM: "restore the staged bytes or re-stage, then retry.",
  VOLUME_OFFLINE: "reconnect the verified storage volume, then retry.",
  LOW_SPACE: "free verified storage space, then retry.",
  CROSS_VOLUME: "source and library are on different volumes; no copy was made.",
  MOVE_BOTH_EXIST: "both the source and target files exist; resolve them manually before retry.",
  MOVE_MISSING: "neither the source nor target file exists; restore the staged file before retry.",
  MOVE_TARGET_MISMATCH: "the target file does not match the verified source; resolve it manually.",
  TORRENT_SEEDING: "the torrent is still seeding; waiting for it to stop before moving.",
  TORRENT_PACK_PENDING: "another selected file in this torrent pack is still downloading.",
};

function safeRequest(request: string) {
  return /^[0-9a-f-]{8,36}$/i.test(request) ? request.slice(0, 8) : "request";
}

function safeCode(code: string | null | undefined) {
  return typeof code === "string" && /^[A-Z_]{3,40}$/.test(code) ? code : "REVIEW";
}

export function postAlertBody(
  request: string,
  state: PostAlertState,
  code?: string | null,
  options?: {
    subtitlesPending?: boolean;
    audioPreference?: string;
    subtitleLanguages?: readonly string[];
  },
) {
  const id = safeRequest(request);
  if (state === "handed") {
    const audioNote = options?.audioPreference
      ? " Audio preference: " + options.audioPreference.slice(0, 180)
      : "";
    const languages = options?.subtitleLanguages;
    const subtitleNote =
      languages?.length && !languages.includes("es")
        ? "subtitles pending for English and will be sought later."
        : "subtitles pending for English and Spanish and will be sought later.";
    return (
      id +
      (options?.subtitlesPending
        ? " · Post-transfer checks passed · handed off for library import; " +
          subtitleNote +
          " Not yet available in the library; library scan and availability notice are still pending."
        : " · Post-transfer verification passed · handed off for library import. Not yet available in the library; library scan and availability notice are still pending.") +
      audioNote
    );
  }
  if (state === "held") {
    const safe = safeCode(code);
    return (
      id +
      " · Post-transfer verification held · " +
      safe +
      ". Action: " +
      (ACTIONS[safe] ?? "review the request, repair the issue, then retry.")
    );
  }
  return (
    id +
    " · Post-transfer verification working. Staged files are not yet in the library; a hold or handoff will follow."
  );
}

export async function dismissPostAlerts(
  state: State,
  asset: string,
  keep?: { state: PostAlertState; code: string | null },
) {
  if (!keep) {
    await state.pool.query("update search_alerts set sent=now() where asset=$1 and sent is null", [
      asset,
    ]);
    return;
  }
  await state.pool.query(
    "update search_alerts set sent=now() where asset=$1 and sent is null and (post_state is null or post_state<>$2 or coalesce(error_code,'')<>coalesce($3,''))",
    [asset, keep.state, keep.code],
  );
}

export async function insertPostAlert(
  state: State,
  asset: string,
  request: string,
  kind: PostAlertState,
  code: string | null = null,
  subtitlesPending = false,
  audioPreference?: string,
  subtitleLanguages?: readonly string[],
) {
  await state.pool.query(
    `insert into search_alerts(request,body,asset,post_revision,post_state,error_code,due)
     select pt.request,$2,pt.asset,pt.revision,pt.state,pt.error,clock_timestamp()
     from post_transfers pt
     join searches s on s.request=pt.request
     join requests r on r.id=pt.request
     where pt.asset=$1 and pt.request=$3 and pt.state=$4
       and coalesce(pt.error,'')=coalesce($5,'')
       and s.revision=pt.revision
       and s.phase not in ('cancelled','expired')
       and r.actor is not null and r.actor<>''
     on conflict do nothing`,
    [
      asset,
      postAlertBody(request, kind, code, { subtitlesPending, audioPreference, subtitleLanguages }),
      request,
      kind,
      code,
    ],
  );
}

export async function suppressStalePostAlerts(state: State) {
  await state.pool.query(
    `update search_alerts a set sent=now()
     where a.asset is not null and a.sent is null
       and not exists (
         select 1 from post_transfers pt
         join searches s on s.request=pt.request
         join requests r on r.id=pt.request
         where pt.asset=a.asset and pt.request=a.request
           and pt.revision=a.post_revision and pt.state=a.post_state
           and coalesce(pt.error,'')=coalesce(a.error_code,'')
           and s.revision=pt.revision
           and s.phase not in ('cancelled','expired')
           and r.actor is not null and r.actor<>''
       )`,
  );
}
