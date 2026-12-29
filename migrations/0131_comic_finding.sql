-- Additive comic-finding metadata for collected editions, combined listings and
-- selected listings reused by the follow-up search. Safe to apply twice and
-- compatible with the previous version, which ignores the new columns/table.
ALTER TABLE comic_intake_choices ADD COLUMN IF NOT EXISTS format text;
ALTER TABLE comic_intake_choices ADD COLUMN IF NOT EXISTS listings jsonb;
CREATE TABLE IF NOT EXISTS comic_intake_listings(
  intake_id bigint NOT NULL REFERENCES comic_intakes(id),
  idx int NOT NULL,
  provider text NOT NULL,
  name text NOT NULL,
  series text NOT NULL,
  year int NOT NULL,
  ref text NOT NULL DEFAULT '',
  kind text NOT NULL,
  format text,
  issue int,
  issue_from int,
  issue_to int,
  created timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(intake_id, idx)
);

ALTER TABLE comic_intake_listings ADD COLUMN IF NOT EXISTS chosen boolean NOT NULL DEFAULT false;
