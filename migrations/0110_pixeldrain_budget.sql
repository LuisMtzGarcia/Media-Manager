-- Durable shared rolling byte budget for official PixelDrain downloads.
-- Rows hold bytes reserved or consumed for one stable transfer key until the
-- rolling 24-hour window expires. Reservation updates are serialized by the
-- budget module's PostgreSQL advisory transaction lock.
CREATE TABLE pixeldrain_budget(
  key text PRIMARY KEY CHECK (char_length(key) BETWEEN 1 AND 200),
  bytes bigint NOT NULL CHECK (bytes > 0),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pixeldrain_budget_expiry ON pixeldrain_budget(expires_at);
