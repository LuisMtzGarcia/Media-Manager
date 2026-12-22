-- Owner-scoped manga request scope persisted before sample/collection expansion.
-- Legacy requests and offers without a row keep their existing behavior; this
-- table does not rewrite historical requests, follows, or other media intents.
CREATE TABLE IF NOT EXISTS manga_intents(
  actor text NOT NULL,
  title text NOT NULL REFERENCES titles(id),
  season int NOT NULL CHECK (season > 0),
  scope text NOT NULL CHECK (scope IN ('series', 'chapter', 'sample', 'latest', 'future')),
  chapter int,
  status text NOT NULL DEFAULT 'offered' CHECK (status IN ('offered', 'confirmed', 'cancelled')),
  request uuid REFERENCES requests(id),
  created timestamptz NOT NULL DEFAULT now(),
  updated timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(actor, title, season),
  CHECK ((scope = 'chapter') = (chapter IS NOT NULL)),
  CHECK (chapter IS NULL OR chapter > 0)
);
