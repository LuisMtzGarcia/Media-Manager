-- Persist the provider publication status distinctly from monitor lifecycle state.
-- finished and cancelled stop polling; hiatus and unknown keep polling without
-- ever being declared finished.
ALTER TABLE book_monitors
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'unknown'
  CHECK (status IN ('finished', 'cancelled', 'hiatus', 'ongoing', 'unknown'));

UPDATE book_monitors m
SET status = CASE
  WHEN t.data->>'status' IN ('finished', 'cancelled', 'hiatus', 'ongoing', 'unknown')
    THEN t.data->>'status'
  WHEN t.data->>'finished' = 'true' THEN 'finished'
  WHEN t.data->>'finished' = 'false' THEN 'ongoing'
  ELSE 'unknown'
END
FROM titles t
WHERE t.id = m.title;
