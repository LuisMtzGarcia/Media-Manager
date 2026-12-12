CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE titles(id text PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE aliases(title text REFERENCES titles, name text NOT NULL, PRIMARY KEY(title,name));
CREATE INDEX fuzzy ON aliases USING gin(name gin_trgm_ops);
CREATE TABLE conversations(actor text PRIMARY KEY, context jsonb NOT NULL DEFAULT '{}');
CREATE TABLE messages(actor text, mid text, reply jsonb NOT NULL, PRIMARY KEY(actor,mid));
CREATE TABLE follows(actor text, title text REFERENCES titles, season int, enabled boolean NOT NULL DEFAULT false,
 requested int[] NOT NULL DEFAULT '{}', downloaded int[] NOT NULL DEFAULT '{}', watched int[] NOT NULL DEFAULT '{}',
 checked timestamptz, PRIMARY KEY(actor,title,season));
CREATE TABLE assets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text REFERENCES titles, season int NOT NULL,
 unit int NOT NULL, state text NOT NULL DEFAULT 'queued', attempts int NOT NULL DEFAULT 0, retry_at timestamptz DEFAULT now(),
 bytes bigint NOT NULL DEFAULT 0, hash text, filename text, report jsonb, changed timestamptz DEFAULT now(),
 UNIQUE(title,season,unit));
CREATE TABLE requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor text NOT NULL, title text REFERENCES titles,
 season int NOT NULL, units int[] NOT NULL, created timestamptz DEFAULT now(), notified boolean NOT NULL DEFAULT false);
CREATE TABLE events(id bigserial PRIMARY KEY, trace uuid, code text NOT NULL, provider text,
 duration integer, happened timestamptz NOT NULL DEFAULT now());
CREATE INDEX trace_events ON events(trace,id);
CREATE INDEX pending_assets ON assets(state,retry_at);
CREATE TABLE offsets(channel text PRIMARY KEY, pointer bigint NOT NULL);
CREATE TABLE notices(request uuid PRIMARY KEY REFERENCES requests, body text NOT NULL, sent timestamptz DEFAULT now());
