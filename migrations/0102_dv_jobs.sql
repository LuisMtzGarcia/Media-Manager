-- Durable Dolby Vision conversion jobs and audit events.
-- Only private staging candidates are produced: no publication, replacement or source removal.
CREATE TABLE dv_jobs(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key text NOT NULL UNIQUE,
  source_path text NOT NULL,
  source_hash text NOT NULL,
  recipe_hash text NOT NULL,
  recipe jsonb NOT NULL,
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN (
    'proposed', 'approved', 'running', 'converted', 'verifying',
    'verified', 'quarantined', 'failed', 'interrupted'
  )),
  profile text NOT NULL,
  layer text NOT NULL,
  eligible boolean NOT NULL,
  losses jsonb NOT NULL,
  tools jsonb NOT NULL,
  inspection jsonb NOT NULL,
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  work_dir text,
  candidate_path text,
  output_hash text,
  verification jsonb,
  error text,
  approval jsonb,
  approved_at timestamptz,
  verified_at timestamptz,
  lease_token uuid,
  lease_expires timestamptz,
  created timestamptz NOT NULL DEFAULT now(),
  changed timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dv_jobs_open ON dv_jobs(state, changed);
CREATE TABLE dv_job_events(
  id bigserial PRIMARY KEY,
  job uuid NOT NULL REFERENCES dv_jobs(id),
  attempt int NOT NULL DEFAULT 0,
  state text NOT NULL,
  detail jsonb,
  happened timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dv_job_events_job ON dv_job_events(job, id);
