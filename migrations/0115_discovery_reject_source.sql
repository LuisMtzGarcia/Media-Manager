-- Distinguish automatic hard-failure rejections from explicit operator /reject.
-- /retry clears only automatic rejections so fixed candidates can be re-approved.
ALTER TABLE discoveries ADD COLUMN reject_source text CHECK (reject_source IN ('auto', 'user'));
UPDATE discoveries SET reject_source = 'user' WHERE rejected;
ALTER TABLE discoveries ADD CONSTRAINT discoveries_reject_source_consistent
  CHECK ((rejected AND reject_source IS NOT NULL) OR (NOT rejected AND reject_source IS NULL));
