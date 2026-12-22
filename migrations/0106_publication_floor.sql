-- Persist the verified publication floor and future-only scope separately from
-- seen feed evidence and pack historical cutoffs.
ALTER TABLE book_monitors
  ADD COLUMN IF NOT EXISTS publication_floor int,
  ADD COLUMN IF NOT EXISTS future_only boolean NOT NULL DEFAULT false;
