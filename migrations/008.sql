-- Keep the edition actually bound to a file separate from the current preferred edition.
ALTER TABLE sources ADD COLUMN edition_id text;
