-- Durable Telegram reply outbox. Replies are queued in the same transaction
-- that advances the Telegram offset, then delivered with per-actor retries.
-- IF NOT EXISTS keeps deployments that created the table inline compatible.
CREATE TABLE IF NOT EXISTS telegram_outbox(
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  mid text NOT NULL,
  update_id bigint NOT NULL,
  body text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed')),
  attempts int NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()),
  last_error text,
  created timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE(actor, mid)
);
CREATE INDEX IF NOT EXISTS telegram_outbox_pending ON telegram_outbox(state, next_attempt, id);
