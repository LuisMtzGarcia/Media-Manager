-- Durable delivery lease and alert request linkage for the Telegram outbox.
-- Additive and safe to run twice.
ALTER TABLE telegram_outbox ADD COLUMN IF NOT EXISTS lease_until timestamptz;
ALTER TABLE telegram_outbox ADD COLUMN IF NOT EXISTS request uuid;
CREATE INDEX IF NOT EXISTS telegram_outbox_lease ON telegram_outbox(state, next_attempt, id);
