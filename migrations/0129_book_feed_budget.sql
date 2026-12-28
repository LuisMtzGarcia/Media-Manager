-- Durable shared hourly budget for book/comic monitor feed requests.
-- Additive and safe to run twice; old code ignores the table.
CREATE TABLE IF NOT EXISTS book_feed_budget(
  host text NOT NULL,
  window_start timestamptz NOT NULL,
  used int NOT NULL DEFAULT 0,
  PRIMARY KEY(host, window_start)
);
CREATE INDEX IF NOT EXISTS book_feed_budget_window ON book_feed_budget(window_start);