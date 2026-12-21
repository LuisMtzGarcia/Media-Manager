-- Owner-scoped baseline and seen units for opt-in ongoing manga and comic monitoring.
-- Finished and stopped monitors remain stored as finite state and are not scanned again.
CREATE TABLE book_monitors(
  actor text NOT NULL,
  title text NOT NULL REFERENCES titles,
  season int NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'stopped', 'finished')),
  seen int[] NOT NULL DEFAULT '{}',
  complete boolean NOT NULL DEFAULT false,
  auto_acquire boolean NOT NULL DEFAULT false,
  checked timestamptz,
  error text,
  PRIMARY KEY(actor, title, season)
);
-- Existing followed books enter the safe first-scan baseline instead of generic backfill.
INSERT INTO book_monitors(actor, title, season)
SELECT f.actor, f.title, f.season
FROM follows f JOIN titles t ON t.id = f.title
WHERE t.data->>'kind' IN ('comic', 'manga')
ON CONFLICT(actor, title, season) DO NOTHING;
