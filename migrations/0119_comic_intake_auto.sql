-- Automatic one-time comic intake completion, durable unsure choices and expiry.
-- Additive and idempotent: safe on populated databases and safe to run twice.
ALTER TABLE comic_intakes ADD COLUMN IF NOT EXISTS classification text;
ALTER TABLE comic_intakes ADD COLUMN IF NOT EXISTS request uuid REFERENCES requests(id);
ALTER TABLE comic_intakes ADD COLUMN IF NOT EXISTS expires timestamptz NOT NULL DEFAULT now()+interval '30 days';
ALTER TABLE requests ADD COLUMN IF NOT EXISTS auto_approve boolean NOT NULL DEFAULT false;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS comic_intake bigint REFERENCES comic_intakes(id);
CREATE TABLE IF NOT EXISTS comic_intake_choices(
  intake_id bigint NOT NULL REFERENCES comic_intakes(id),
  idx int NOT NULL,
  provider text NOT NULL,
  name text NOT NULL,
  series text NOT NULL,
  year int,
  ref text NOT NULL DEFAULT '',
  kind text NOT NULL,
  issue int,
  issue_from int,
  issue_to int,
  created timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(intake_id, idx)
);
CREATE TABLE IF NOT EXISTS comic_intake_questions(
  intake_id bigint PRIMARY KEY REFERENCES comic_intakes(id),
  actor text NOT NULL,
  created timestamptz NOT NULL DEFAULT now(),
  asked_at timestamptz,
  ask_count int NOT NULL DEFAULT 0,
  mid text
);
ALTER TABLE comic_intake_questions ADD COLUMN IF NOT EXISTS asked_at timestamptz;
ALTER TABLE comic_intake_questions ADD COLUMN IF NOT EXISTS ask_count int NOT NULL DEFAULT 0;
ALTER TABLE comic_intake_questions ADD COLUMN IF NOT EXISTS mid text;
CREATE INDEX IF NOT EXISTS comic_intake_questions_actor
  ON comic_intake_questions(actor, created DESC, intake_id DESC);
-- Channel-neutral notices for actors without a push channel (local chat).
CREATE TABLE IF NOT EXISTS actor_notices(
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  mid text NOT NULL,
  body text NOT NULL,
  created timestamptz NOT NULL DEFAULT now(),
  delivered timestamptz,
  UNIQUE(actor, mid)
);
CREATE INDEX IF NOT EXISTS actor_notices_pending ON actor_notices(actor, delivered, id);
