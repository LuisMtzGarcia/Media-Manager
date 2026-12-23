-- Durable explicit season-pack file selections per torrent hash. A fresh
-- qBittorrent add defaults every file to priority 1; only selections recorded
-- here (or explicitly applied later) may accumulate onto the wanted set.
CREATE TABLE IF NOT EXISTS season_pack_selections(
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{40}$'),
  file_index integer NOT NULL CHECK (file_index >= 0),
  created timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (hash, file_index)
);
