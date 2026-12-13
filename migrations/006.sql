ALTER TABLE searches ADD COLUMN enabled boolean NOT NULL DEFAULT false;
ALTER TABLE discoveries ADD COLUMN priority int NOT NULL DEFAULT 0;
ALTER TABLE acquisition_steps ADD COLUMN progress_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX acquisition_outbox ON search_alerts(due) WHERE sent IS NULL;
