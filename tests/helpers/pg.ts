// Disposable PostgreSQL schemas for isolated tests. Every data connection uses
// a generated test_* search_path; cleanup always drops only that owned schema.
import { State } from "../../packages/core/state";

export function generatedSchema() {
  return "test_" + crypto.randomUUID().replaceAll("-", "");
}

export async function dropOwnedSchema(admin: State, schema: string, created: boolean) {
  if (!created) return;
  if (!/^test_[a-f0-9]{32}$/.test(schema)) throw Error("REFUSE_DROP_SCHEMA");
  await admin.pool.query("drop schema if exists " + schema + " cascade");
}

export async function withSchema<T>(fn: (state: State, schema: string) => Promise<T>): Promise<T> {
  const schema = generatedSchema();
  // The control pool needs no application tables; its unused search_path avoids
  // resolving unqualified names against public.
  const admin = new State(generatedSchema());
  let created = false;
  let state: State | undefined;
  try {
    await admin.pool.query("create schema " + schema);
    created = true;
    state = new State(schema);
    await state.migrate();
    return await fn(state, schema);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await dropOwnedSchema(admin, schema, created);
      } finally {
        await admin.close();
      }
    }
  }
}
