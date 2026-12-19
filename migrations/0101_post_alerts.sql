-- Owner-scoped, deduplicated outbox rows for post-transfer verification progress.
ALTER TABLE search_alerts ADD COLUMN asset uuid REFERENCES assets;
ALTER TABLE search_alerts ADD COLUMN post_revision int;
ALTER TABLE search_alerts ADD COLUMN post_state text;
ALTER TABLE search_alerts ADD COLUMN error_code text;
CREATE UNIQUE INDEX post_alert_once ON search_alerts(
  request, asset, post_revision, post_state, coalesce(error_code, '')
) WHERE asset IS NOT NULL;
