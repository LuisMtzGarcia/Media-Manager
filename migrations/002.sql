-- Retire incorrect seed lookup keys without deleting historical requests.
UPDATE titles SET data=data||'{"retired":true}'::jsonb
WHERE (id='tmdb:72710' AND data->>'year'='1986') OR id='superior-2019';
ALTER TABLE requests ADD COLUMN next_notice timestamptz NOT NULL DEFAULT now();
ALTER TABLE requests ADD COLUMN notice_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX pending_notices ON requests(next_notice) WHERE NOT notified;
ALTER TABLE assets ADD COLUMN last_error text;
CREATE UNIQUE INDEX distinct_asset_content ON assets(hash) WHERE hash IS NOT NULL;
CREATE TABLE sources(
 asset uuid PRIMARY KEY REFERENCES assets(id), hash text NOT NULL UNIQUE,
 source_name text NOT NULL, size_bytes bigint NOT NULL,
 evidence jsonb NOT NULL, approved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE progress(
 actor text NOT NULL, title text REFERENCES titles, season int NOT NULL,
 unit int NOT NULL, position int NOT NULL CHECK(position>=0), completed boolean NOT NULL,
 PRIMARY KEY(actor,title,season,unit)
);
