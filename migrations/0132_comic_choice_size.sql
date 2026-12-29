-- Additive choice size metadata for numbered comic listing questions.
ALTER TABLE comic_intake_choices ADD COLUMN IF NOT EXISTS size_bytes bigint;