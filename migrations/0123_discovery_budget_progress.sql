-- Shared daily discovery budget, per-request unit rotation progress, and
-- compatibility aliases for titles whose stored normalized form predates
-- treating the multiplication sign as x. Safe to run more than once.
CREATE TABLE IF NOT EXISTS discovery_shared_budget(
  provider text NOT NULL,
  day date NOT NULL,
  used int NOT NULL DEFAULT 0,
  PRIMARY KEY(provider, day)
);
CREATE TABLE IF NOT EXISTS discovery_unit_progress(
  request uuid PRIMARY KEY REFERENCES searches,
  searched int[] NOT NULL DEFAULT '{}',
  general_done boolean NOT NULL DEFAULT false,
  updated timestamptz NOT NULL DEFAULT now()
);
WITH sources AS (
  SELECT t.id AS title, s.value AS source
  FROM titles t
  CROSS JOIN LATERAL jsonb_array_elements_text(
    jsonb_build_array(t.data->>'name') || coalesce(t.data->'aliases', '[]'::jsonb)
  ) AS s(value)
  WHERE s.value LIKE '%' || U&'\00D7' || '%'
),
normalized AS (
  SELECT DISTINCT title,
    regexp_replace(
      replace(replace(lower(normalize(source, NFKD)), U&'\00D7', 'x'), '&', 'and'),
      '[^[:alnum:]]', '', 'g'
    ) AS name
  FROM sources
)
INSERT INTO aliases(title, name)
SELECT title, name FROM normalized WHERE name <> ''
ON CONFLICT DO NOTHING;
