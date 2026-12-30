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
