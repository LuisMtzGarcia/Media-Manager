-- Per-actor local display marker for completion notices.
-- Additive and idempotent; older code keeps working without reading it.
CREATE TABLE IF NOT EXISTS actor_display(
  actor text PRIMARY KEY,
  displayed_through timestamptz NOT NULL DEFAULT now(),
  last_request uuid
);
ALTER TABLE actor_display ADD COLUMN IF NOT EXISTS last_request uuid;
-- First upgrade starts at migration time and never replays old history.
INSERT INTO actor_display(actor, displayed_through)
SELECT DISTINCT actor, now() FROM requests
ON CONFLICT (actor) DO NOTHING;
INSERT INTO actor_display(actor, displayed_through) VALUES ('local', now())
ON CONFLICT (actor) DO NOTHING;
