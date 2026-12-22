-- Append-only compact measured quality evidence keyed by policy/version and
-- exact verified artifact hash. Old profiles are never updated or compared
-- across policy versions.
CREATE TABLE IF NOT EXISTS manga_quality_profiles(
  policy text NOT NULL,
  profile_hash text NOT NULL,
  file_sha256 text NOT NULL,
  title text NOT NULL REFERENCES titles(id),
  unit int NOT NULL CHECK (unit > 0),
  units int[] NOT NULL,
  edition_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('full', 'sample', 'volume')),
  status text NOT NULL CHECK (status IN ('measured', 'review')),
  confidence text NOT NULL CHECK (confidence IN ('high', 'medium', 'low', 'none')),
  score int CHECK (score IS NULL OR (score >= 0 AND score <= 10000)),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(policy, profile_hash, file_sha256, title, edition_id)
);
CREATE INDEX IF NOT EXISTS manga_quality_profiles_lookup
  ON manga_quality_profiles(title, unit, edition_id, file_sha256);
