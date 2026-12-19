-- Durable evidence for autonomous verification of completed pre-staged selections.
CREATE TABLE post_transfers(
  asset uuid PRIMARY KEY REFERENCES assets,
  request uuid NOT NULL REFERENCES searches,
  key text NOT NULL,
  revision int NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  path text,
  file_index int,
  bytes bigint,
  hash text,
  evidence jsonb,
  error text,
  attempts int NOT NULL DEFAULT 0,
  changed timestamptz NOT NULL DEFAULT now(),
  measured_at timestamptz,
  handed_at timestamptz,
  FOREIGN KEY(request,key) REFERENCES discoveries(request,key)
);
CREATE INDEX post_transfer_open ON post_transfers(state,changed);
