-- Durable Telegram token rejection state for diagnostics and one-time logging.
-- Additive and idempotent; older code keeps running without reading it.
CREATE TABLE IF NOT EXISTS telegram_state(
  id int PRIMARY KEY CHECK (id=1),
  token_rejected boolean NOT NULL DEFAULT false,
  changed timestamptz NOT NULL DEFAULT now()
);
INSERT INTO telegram_state(id) VALUES (1) ON CONFLICT (id) DO NOTHING;
