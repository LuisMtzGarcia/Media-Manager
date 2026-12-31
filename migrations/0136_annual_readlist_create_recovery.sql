-- Crash-recovery intent for managed Komga annual read-list creation.
-- Additive after frozen 0134/0135; safe to apply more than once.
CREATE TABLE IF NOT EXISTS komga_readlist_create(
  title text NOT NULL REFERENCES titles(id),
  season int NOT NULL DEFAULT 1 CHECK (season > 0),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 240),
  book_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(book_ids) = 'array'),
  token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (title, season, name)
);
