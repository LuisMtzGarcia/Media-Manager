-- Per-monitor mixed-pack membership progress and bounded scan cursor.
-- Existing active monitors start empty and baseline each pack on its first
-- successful detail inspection without masking later newly listed chapters.
ALTER TABLE book_monitors
  ADD COLUMN IF NOT EXISTS pack_state jsonb NOT NULL DEFAULT '{}'::jsonb;
