-- 0130: durable same-volume import moves.
-- Rollback notes: stop workers first. Files already moved remain at their
-- Library/Complete targets; nothing is copied back or deleted. The previous
-- release ignores import_moves and the moved_to columns and can still serve
-- already-published assets through assets.filename. It cannot re-run prepare
-- for a source whose Downloads/Complete copy was moved; restore that source
-- from backup before rolling back if a pre-publication retry is needed.
-- Dropping import_moves/moved_to is safe only after no open intents remain.
CREATE TABLE IF NOT EXISTS import_moves(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset uuid REFERENCES assets(id) ON DELETE SET NULL,
  source text NOT NULL,
  target text NOT NULL,
  size_bytes bigint NOT NULL CHECK(size_bytes > 0),
  sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'intent',
  error text,
  created timestamptz NOT NULL DEFAULT now(),
  updated timestamptz NOT NULL DEFAULT now(),
  UNIQUE(source,target)
);
CREATE INDEX IF NOT EXISTS import_moves_open ON import_moves(state,updated);
ALTER TABLE sources ADD COLUMN IF NOT EXISTS moved_to text;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS moved_at timestamptz;
ALTER TABLE post_transfers ADD COLUMN IF NOT EXISTS moved_to text;
ALTER TABLE acquisition_steps ADD COLUMN IF NOT EXISTS moved_to text;
-- Already-imported rows keep their original Downloads/Complete source name for
-- display, but point at the Library file so a later approved cleanup of extra
-- Complete copies cannot look like a missing source.
UPDATE sources s SET moved_to=a.filename, moved_at=coalesce(s.moved_at,now())
FROM assets a
WHERE s.asset=a.id AND s.moved_to IS NULL AND a.filename IS NOT NULL
  AND a.state IN ('available','published');
UPDATE post_transfers pt SET moved_to=a.filename
FROM assets a
WHERE pt.asset=a.id AND pt.moved_to IS NULL AND a.filename IS NOT NULL
  AND pt.state='handed';
UPDATE acquisition_steps st SET moved_to=a.filename
FROM assets a
WHERE st.asset=a.id AND st.moved_to IS NULL AND a.filename IS NOT NULL
  AND st.state='bound';
