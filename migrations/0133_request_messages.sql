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
-- Every request that existed before the update is already known for ready
-- messages too, even if it was still downloading and finishes later.
INSERT INTO request_messages(actor, topic, kind, mid, body, request, state)
SELECT 'system', 'baseline:ready:' || r.id, 'baseline', 'reqmsg_baseline', 'baseline', r.id, 'active'
FROM requests r
ON CONFLICT(actor, topic) DO NOTHING;
