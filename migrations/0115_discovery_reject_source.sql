-- Distinguish automatic hard-failure rejections from explicit operator /reject.
-- /retry clears only automatic rejections so fixed candidates can be re-approved.
ALTER TABLE discoveries ADD COLUMN reject_source text CHECK (reject_source IN ('auto', 'user'));
UPDATE discoveries d SET reject_source = 'auto'
WHERE d.rejected AND EXISTS (
  SELECT 1 FROM search_log l
  WHERE l.request = d.request
    AND l.detail = 'Release ' || d.key || ' held. Evaluating alternatives.'
);
UPDATE discoveries SET reject_source = 'user' WHERE rejected AND reject_source IS NULL;
ALTER TABLE discoveries ADD CONSTRAINT discoveries_reject_source_consistent
  CHECK ((rejected AND reject_source IS NOT NULL) OR (NOT rejected AND reject_source IS NULL));
