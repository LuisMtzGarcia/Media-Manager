import type { PoolClient } from "pg";
import type { State } from "../packages/core/state";
import type { Title } from "../packages/core/catalog";

// Test-only active titles seeded after migrate() in disposable schemas only.
// Reuse recognizable test names with distinct IDs. Retired demo rows stay retired.
export const FIXTURE_IDS = {
  signalHarbor: "readiness-signal-harbor",
  harborLights: "readiness-harbor-lights",
  paperComet: "readiness-paper-comet",
  superior2013: "readiness-superior-2013",
  superior2018: "readiness-superior-2018",
  superior2023: "readiness-superior-2023",
} as const;

export async function seedReadinessFixtures(state: State): Promise<void> {
  const titles: Title[] = [
    { id: FIXTURE_IDS.signalHarbor, name: "Signal Harbor", year: 2026, kind: "comic", aliases: ["signal harbour"], released: 5 },
    { id: FIXTURE_IDS.harborLights, name: "Harbor Lights", year: 2026, kind: "tv", aliases: [], seasons: [{ total: 9, released: 9 }, { total: 12, released: 4 }] },
    { id: FIXTURE_IDS.paperComet, name: "Paper Comet", year: 2026, kind: "manga", aliases: [], released: 7 },
    { id: FIXTURE_IDS.superior2013, name: "Superior Spider-Man", year: 2013, kind: "comic", aliases: ["The Superior Spider-Man"], released: 3 },
    { id: FIXTURE_IDS.superior2018, name: "Superior Spider-Man", year: 2018, kind: "comic", aliases: ["The Superior Spider-Man"], released: 3 },
    { id: FIXTURE_IDS.superior2023, name: "Superior Spider-Man", year: 2023, kind: "comic", aliases: ["The Superior Spider-Man"], released: 3 },
  ];
  await state.tx(async (db: PoolClient) => {
    for (const t of titles) await state.put(db, t);
  });
  // Pre-satisfy Harbor Lights season 1 (1-9) with valid evidence so a TV selection adds no search.
  await state.pool.query(
    "insert into assets(title,season,unit,state,hash) select $1,1,n,'available',$2||n from unnest($3::int[]) n on conflict do nothing",
    [FIXTURE_IDS.harborLights, "readiness-harbor-lights-", [1, 2, 3, 4, 5, 6, 7, 8, 9]],
  );
  await state.pool.query(
    "insert into sources(asset,hash,source_name,size_bytes,evidence) select a.id,a.hash,'readiness-fixture',1,'{}'::jsonb from assets a where a.title=$1 and a.season=1 and a.hash is not null on conflict do nothing",
    [FIXTURE_IDS.harborLights],
  );
}
