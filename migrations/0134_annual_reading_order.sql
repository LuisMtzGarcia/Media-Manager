-- Linked annual records with explicit reading anchors. Additive only: older
-- versions ignore this table and each statement is safe to apply twice.
CREATE TABLE IF NOT EXISTS annual_records(
  id text PRIMARY KEY,
  parent_title text NOT NULL REFERENCES titles(id),
  annual_number int NOT NULL CHECK (annual_number > 0 AND annual_number <= 100000),
  year int NOT NULL CHECK (year >= 1800 AND year <= 2200),
  after_issue int CHECK (after_issue IS NULL OR after_issue > 0),
  before_issue int CHECK (before_issue IS NULL OR before_issue > 0),
  required boolean NOT NULL DEFAULT true,
  order_rank int CHECK (order_rank IS NULL OR order_rank > 0),
  sort_key numeric(12,6) CHECK (sort_key IS NULL OR (sort_key >= 0 AND sort_key <= 1000000)),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'cancelled', 'stopped')),
  release_date date,
  edition_id text,
  file_hash text CHECK (file_hash IS NULL OR file_hash ~ '^[a-f0-9]{64}$'),
  file_name text,
  source text NOT NULL CHECK (length(btrim(source)) BETWEEN 1 AND 240),
  provenance jsonb NOT NULL DEFAULT '{}'::jsonb,
  created timestamptz NOT NULL DEFAULT now(),
  updated timestamptz NOT NULL DEFAULT now(),
  CHECK (
    after_issue IS NULL OR
    before_issue IS NULL OR
    before_issue = after_issue + 1
  ),
  CONSTRAINT annual_records_identity_unique UNIQUE(parent_title, year, annual_number)
);
CREATE UNIQUE INDEX IF NOT EXISTS annual_records_file_hash_unique
  ON annual_records(file_hash) WHERE file_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS annual_records_file_name_unique
  ON annual_records(parent_title, file_name) WHERE file_name IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS annual_records_edition_unique
  ON annual_records(parent_title, edition_id) WHERE edition_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS annual_records_series_order
  ON annual_records(parent_title, sort_key, annual_number, id);
