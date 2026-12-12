CREATE TABLE editions (
 title text REFERENCES titles, id text, format text NOT NULL, language text NOT NULL, quality int NOT NULL,
 first_unit int NOT NULL, last_unit int NOT NULL, released date NOT NULL, volume_number int,
 PRIMARY KEY(title,id), CHECK (first_unit>0 AND first_unit<=last_unit)
);
CREATE TABLE reading_order (
 title text REFERENCES titles, unit int NOT NULL, edition text NOT NULL,
 PRIMARY KEY(title,unit), FOREIGN KEY(title,edition) REFERENCES editions(title,id)
);
CREATE TABLE release_checks (
 title text REFERENCES titles, season int, checked timestamptz NOT NULL, state text NOT NULL,
 PRIMARY KEY(title,season)
);
ALTER TABLE assets ADD COLUMN covered_by uuid REFERENCES assets;
CREATE INDEX covered_assets ON assets(covered_by);
ALTER TABLE sources ADD COLUMN volume_number int;
