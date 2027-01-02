-- Durable content rejections so a rejected release/hash is not downloaded again
-- for the same request or title/season. Additive only; /retry clears request rows.
CREATE TABLE IF NOT EXISTS content_rejections(
  id bigserial PRIMARY KEY,
  request uuid REFERENCES searches,
  title_id text NOT NULL,
  season int NOT NULL DEFAULT 1,
  provider text NOT NULL DEFAULT '',
  ref text NOT NULL DEFAULT '',
  release_name text NOT NULL DEFAULT '',
  info_hash text NOT NULL DEFAULT '',
  content_hash text,
  code text NOT NULL,
  reason text NOT NULL,
  created timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS content_rejections_request ON content_rejections(request);
CREATE INDEX IF NOT EXISTS content_rejections_title ON content_rejections(title_id, season);
CREATE INDEX IF NOT EXISTS content_rejections_hash ON content_rejections(content_hash) WHERE content_hash IS NOT NULL;
