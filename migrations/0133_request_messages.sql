-- Durable user-facing request messages. Additive and safe to run twice.
-- One row per person and logical topic; the outbox row is replaced in place
-- while pending so restarts and repeated failures never send twice.
CREATE TABLE IF NOT EXISTS request_messages(
  actor text NOT NULL,
  topic text NOT NULL,
  kind text NOT NULL,
  mid text NOT NULL,
  body text NOT NULL,
  request uuid,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'superseded')),
  created timestamptz NOT NULL DEFAULT now(),
  updated timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(actor, topic)
);
CREATE INDEX IF NOT EXISTS request_messages_request ON request_messages(request);
CREATE INDEX IF NOT EXISTS request_messages_mid ON request_messages(actor, mid);
-- Record the upgrade time so the first daily summary counts only news since
-- the update, and mark requests already present as known so the first start
-- sends no late started, setback or ready messages for them.
INSERT INTO request_messages(actor, topic, kind, mid, body, state)
VALUES ('system', 'baseline:0133', 'baseline', 'reqmsg_baseline', 'baseline', 'active')
ON CONFLICT(actor, topic) DO NOTHING;
INSERT INTO request_messages(actor, topic, kind, mid, body, request, state)
SELECT r.actor, 'request:' || r.id || ':progress', 'baseline', 'reqmsg_baseline', 'baseline', r.id, 'active'
FROM requests r
WHERE r.actor IS NOT NULL AND r.actor <> ''
ON CONFLICT(actor, topic) DO NOTHING;
INSERT INTO request_messages(actor, topic, kind, mid, body, request, state)
SELECT DISTINCT r.actor,
       'ready:' || r.actor || ':' || r.title || ':' || r.season || ':' || f.file_key,
       'baseline', 'reqmsg_baseline', 'baseline', r.id, 'active'
FROM requests r
JOIN searches s ON s.request = r.id
CROSS JOIN LATERAL (
  SELECT coalesce(
    string_agg(DISTINCT coalesce(a.covered_by::text, a.id::text), ',' ORDER BY coalesce(a.covered_by::text, a.id::text)),
    ''
  ) AS file_key
  FROM assets a
  WHERE a.title = r.title AND a.season = r.season AND a.unit = ANY(r.units) AND a.state = 'available'
) f
WHERE s.phase = 'complete' AND r.actor IS NOT NULL AND r.actor <> ''
ON CONFLICT(actor, topic) DO NOTHING;
