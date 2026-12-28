-- Durable comic discovery intakes, independent of metadata success.
-- An intake only records title + scope; it grants no download permission.
CREATE TABLE IF NOT EXISTS comic_intakes(
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  title_text text NOT NULL,
  normalized text NOT NULL,
  scope jsonb NOT NULL,
  scope_hash text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','ready','failed','ambiguous')),
  attempts int NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  last_error text,
  lease_token text,
  lease_until timestamptz,
  created timestamptz NOT NULL DEFAULT now(),
  updated timestamptz NOT NULL DEFAULT now(),
  UNIQUE(actor, normalized, scope_hash)
);
CREATE INDEX IF NOT EXISTS comic_intakes_due ON comic_intakes(state, next_attempt, id);
-- Pre-confirmation discovery budget keyed by intake, not by a search UUID.
CREATE TABLE IF NOT EXISTS comic_intake_budget(
  provider text NOT NULL,
  intake_id bigint NOT NULL REFERENCES comic_intakes(id),
  day date NOT NULL,
  used int NOT NULL,
  PRIMARY KEY(provider, intake_id, day)
);
-- Exactly one durable evidence row per intake; PK makes replay idempotent.
-- Only sanitized provider data (path ref, name, year) is stored.
CREATE TABLE IF NOT EXISTS comic_intake_discoveries(
  intake_id bigint PRIMARY KEY REFERENCES comic_intakes(id),
  provider text NOT NULL,
  name text NOT NULL,
  year int,
  ref text NOT NULL DEFAULT '',
  query text NOT NULL DEFAULT '',
  created timestamptz NOT NULL DEFAULT now()
);
