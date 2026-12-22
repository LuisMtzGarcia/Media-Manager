-- Provenance for sourced, versioned verified edition mappings.
CREATE TABLE IF NOT EXISTS verified_edition_provenance(
  title text NOT NULL,
  edition_id text NOT NULL,
  source_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('publisher', 'chapter-list')),
  publisher text NOT NULL,
  url text NOT NULL,
  checked date NOT NULL,
  catalog_version int NOT NULL CHECK (catalog_version > 0),
  imported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(title, edition_id, source_id),
  FOREIGN KEY(title, edition_id) REFERENCES editions(title, id) ON DELETE CASCADE
);
