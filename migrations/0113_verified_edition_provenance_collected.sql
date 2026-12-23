-- Allow verified provenance to cite a collected edition as its source role,
-- alongside the existing publisher and chapter-list roles.
ALTER TABLE verified_edition_provenance
  DROP CONSTRAINT verified_edition_provenance_role_check;
ALTER TABLE verified_edition_provenance
  ADD CONSTRAINT verified_edition_provenance_role_check
  CHECK (role IN ('publisher', 'chapter-list', 'collected-edition'));
