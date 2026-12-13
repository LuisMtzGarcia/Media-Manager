ALTER TABLE acquisition_steps ADD COLUMN revision int NOT NULL DEFAULT 0;
ALTER TABLE acquisition_steps ADD COLUMN failures int NOT NULL DEFAULT 0;
CREATE INDEX inactive_steps ON acquisition_steps(state,request);
