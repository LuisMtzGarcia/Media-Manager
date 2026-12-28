-- Private web chat: owner channels, pairing codes, sessions, push subscriptions
-- and durable per-device web delivery state. Additive and safe to run twice.
CREATE TABLE IF NOT EXISTS owner_channels(
  actor text PRIMARY KEY,
  channel text NOT NULL CHECK (channel IN ('telegram','web')),
  verified boolean NOT NULL DEFAULT false,
  approval_rights boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  show_titles boolean NOT NULL DEFAULT false,
  created timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz
);
-- Existing Telegram actors keep their current one-time video approval behavior.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM requests WHERE actor ~ '^telegram:[0-9]+$')
     OR EXISTS (SELECT 1 FROM telegram_outbox WHERE actor ~ '^telegram:[0-9]+$') THEN
    INSERT INTO owner_channels(actor,channel,verified,approval_rights,verified_at)
    SELECT DISTINCT actor,'telegram',true,true,now() FROM (
      SELECT actor FROM requests WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM conversations WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM messages WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM telegram_outbox WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM follows WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM trusted_sources WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM actor_notices WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM book_monitors WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM manga_intents WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM comic_intakes WHERE actor ~ '^telegram:[0-9]+$'
      UNION SELECT actor FROM progress WHERE actor ~ '^telegram:[0-9]+$'
    ) existing ON CONFLICT(actor) DO NOTHING;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS web_pairing_codes(
  id bigserial PRIMARY KEY,
  code_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS web_pairing_codes_expiry ON web_pairing_codes(expires_at);
CREATE TABLE IF NOT EXISTS web_sessions(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor text NOT NULL REFERENCES owner_channels(actor) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  label text NOT NULL DEFAULT 'Phone',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS web_sessions_actor ON web_sessions(actor);
CREATE TABLE IF NOT EXISTS web_push_subscriptions(
  id bigserial PRIMARY KEY,
  actor text NOT NULL REFERENCES owner_channels(actor) ON DELETE CASCADE,
  session_id uuid NOT NULL UNIQUE REFERENCES web_sessions(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  failure_count int NOT NULL DEFAULT 0,
  last_success_at timestamptz
);
CREATE TABLE IF NOT EXISTS web_outbox(
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  mid text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in','out')),
  body text NOT NULL,
  request uuid,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','failed')),
  attempts int NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()),
  last_error text,
  lease_until timestamptz,
  created timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE(actor, mid, direction)
);
CREATE INDEX IF NOT EXISTS web_outbox_pending ON web_outbox(actor, state, next_attempt, id);
CREATE INDEX IF NOT EXISTS web_outbox_history ON web_outbox(actor, id);
CREATE TABLE IF NOT EXISTS web_deliveries(
  outbox_id bigint NOT NULL REFERENCES web_outbox(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES web_sessions(id) ON DELETE CASCADE,
  live_delivered_at timestamptz,
  push_state text NOT NULL DEFAULT 'pending' CHECK (push_state IN ('pending','sending','sent','skipped','failed')),
  push_attempts int NOT NULL DEFAULT 0,
  push_next_attempt timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()),
  push_lease_until timestamptz,
  push_sent_at timestamptz,
  PRIMARY KEY(outbox_id, session_id)
);
CREATE INDEX IF NOT EXISTS web_deliveries_push ON web_deliveries(push_state, push_next_attempt, outbox_id);
CREATE OR REPLACE FUNCTION web_outbox_require_session() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM web_sessions s JOIN owner_channels oc ON oc.actor=s.actor
    WHERE s.actor=NEW.actor AND s.revoked_at IS NULL AND s.expires_at>now()
      AND oc.verified AND oc.revoked_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS web_outbox_session_guard ON web_outbox;
CREATE TRIGGER web_outbox_session_guard BEFORE INSERT ON web_outbox
FOR EACH ROW EXECUTE FUNCTION web_outbox_require_session();
