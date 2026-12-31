-- Linked comic annual records with explicit reading anchors and one-copy facts.
-- Additive only after 0133: older versions ignore these tables and every
-- statement is safe to apply twice.
CREATE TABLE IF NOT EXISTS book_annuals(
  annual_id text PRIMARY KEY,
  parent_title text NOT NULL REFERENCES titles(id),
  annual_number int NOT NULL CHECK (annual_number BETWEEN 1 AND 100000),
  year int NOT NULL CHECK (year BETWEEN 1800 AND 2100),
  after_issue int CHECK (after_issue IS NULL OR after_issue BETWEEN 1 AND 100000),
  before_issue int CHECK (before_issue IS NULL OR before_issue BETWEEN 1 AND 100000),
  required boolean NOT NULL DEFAULT false,
  order_rank int CHECK (order_rank IS NULL OR order_rank BETWEEN 1 AND 100000),
  sort_key numeric(12,6) CHECK (sort_key IS NULL OR (sort_key > 0 AND sort_key <= 1000000)),
  placement_locked boolean NOT NULL DEFAULT false,
  placement_key numeric(12,6) CHECK (placement_key IS NULL OR (placement_key > 0 AND placement_key <= 1000000)),
  label text CHECK (label IS NULL OR length(btrim(label)) BETWEEN 1 AND 120),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'cancelled', 'stopped')),
  release_date date,
  edition_id text,
  hash text CHECK (hash IS NULL OR hash ~ '^[a-f0-9]{64}$'),
  filename text CHECK (filename IS NULL OR length(btrim(filename)) BETWEEN 1 AND 1024),
  komga_book_id text,
  bind_token text,
  bind_cleanup jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(bind_cleanup) = 'array'),
  komga_number_sort numeric(12,6) CHECK (komga_number_sort IS NULL OR (komga_number_sort > 0 AND komga_number_sort <= 1000000)),
  komga_number_sort_locked boolean NOT NULL DEFAULT false,
  last_error text,
  source text NOT NULL CHECK (length(btrim(source)) BETWEEN 1 AND 240),
  provenance jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (parent_title, edition_id) REFERENCES editions(title, id),
  CHECK (after_issue IS NULL OR before_issue IS NULL OR before_issue = after_issue + 1),
  CONSTRAINT book_annuals_identity_unique UNIQUE(parent_title, year, annual_number)
);
ALTER TABLE book_annuals
  ADD COLUMN IF NOT EXISTS bind_cleanup jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS book_annuals_hash_unique
  ON book_annuals(hash) WHERE hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS book_annuals_filename_unique
  ON book_annuals(parent_title, lower(btrim(filename))) WHERE filename IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS book_annuals_edition_unique
  ON book_annuals(parent_title, edition_id) WHERE edition_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS book_annuals_sort_unique
  ON book_annuals(parent_title, sort_key) WHERE sort_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS book_annuals_parent_order
  ON book_annuals(parent_title, sort_key, annual_number, annual_id);

-- Persistent retry tombstones for remote read lists created just before a
-- failed/aborted local tracking insert or failed compensation delete.
CREATE TABLE IF NOT EXISTS komga_readlist_cleanup(
  title text NOT NULL REFERENCES titles(id),
  season int NOT NULL DEFAULT 1 CHECK (season > 0),
  name text NOT NULL,
  komga_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (komga_id)
);

-- Managed ordered Komga read-list bookkeeping. Titles without annuals never
-- create a row or touch Komga read lists.
CREATE TABLE IF NOT EXISTS komga_readlists(
  title text NOT NULL REFERENCES titles(id),
  season int NOT NULL DEFAULT 1 CHECK (season > 0),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 240),
  komga_id text,
  book_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  synced_at timestamptz,
  PRIMARY KEY (title, season, name)
);
