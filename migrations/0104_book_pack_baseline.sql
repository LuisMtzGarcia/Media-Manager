-- Existing active monitors baseline current mixed-pack file contents once.
-- Subsequent scans notice only newly listed chapter files and normal feed units.
ALTER TABLE book_monitors
  ADD COLUMN IF NOT EXISTS packs_baselined boolean NOT NULL DEFAULT false;
