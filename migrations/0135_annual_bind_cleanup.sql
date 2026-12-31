-- Persisted cleanup records for unpublished annual bind temp/final artifacts.
-- Additive after frozen 0134; safe to apply more than once.
ALTER TABLE book_annuals
  ADD COLUMN IF NOT EXISTS bind_cleanup jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(bind_cleanup) = 'array');
