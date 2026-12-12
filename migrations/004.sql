-- Requests are actor scoped, assets are shared. No searches for historical rows.
CREATE TABLE searches(
 request uuid PRIMARY KEY REFERENCES requests, phase text NOT NULL DEFAULT 'searching',
 due timestamptz NOT NULL DEFAULT now(), expires timestamptz NOT NULL DEFAULT now()+interval '30 days',
 attempt int NOT NULL DEFAULT 0, revision int NOT NULL DEFAULT 0, changed timestamptz NOT NULL DEFAULT now(),
 summary text NOT NULL DEFAULT '', next_alert timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX due_searches ON searches(due) WHERE phase IN ('searching','waiting','review','transferring');
CREATE TABLE discoveries(
 request uuid REFERENCES searches, key text NOT NULL, release jsonb NOT NULL, decision jsonb NOT NULL,
 attempt int NOT NULL, rejected boolean NOT NULL DEFAULT false, accepted boolean NOT NULL DEFAULT false,
 pack boolean NOT NULL DEFAULT false, PRIMARY KEY(request,key)
);
CREATE TABLE trusted_sources(
 actor text, kind text, identity text, PRIMARY KEY(actor,kind,identity)
);
CREATE TABLE search_log(
 id bigserial PRIMARY KEY, request uuid REFERENCES searches, happened timestamptz NOT NULL DEFAULT now(),
 code text NOT NULL, detail text NOT NULL
);
CREATE INDEX search_log_history ON search_log(request,id);
CREATE TABLE search_alerts(
 id bigserial PRIMARY KEY, request uuid REFERENCES searches, body text NOT NULL, due timestamptz DEFAULT now(), sent timestamptz
);
CREATE TABLE discovery_health(
 provider text PRIMARY KEY, failures int NOT NULL DEFAULT 0, paused_until timestamptz,
 last_success timestamptz, last_error text, version int DEFAULT 1
);
CREATE TABLE search_cache(
 cache_key text PRIMARY KEY, payload jsonb NOT NULL, expires timestamptz NOT NULL
);
CREATE TABLE acquisition_steps(
 asset uuid PRIMARY KEY REFERENCES assets, request uuid NOT NULL REFERENCES searches,
 key text NOT NULL, state text NOT NULL, progress bigint NOT NULL DEFAULT 0,
 changed timestamptz NOT NULL DEFAULT now(), error text,
 FOREIGN KEY(request,key) REFERENCES discoveries
);
CREATE INDEX search_steps ON acquisition_steps(request);
CREATE TABLE acquisition_budget(
 provider text, request uuid REFERENCES searches, day date, used int NOT NULL, PRIMARY KEY(provider,request,day)
);
