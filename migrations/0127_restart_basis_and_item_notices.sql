-- Record why a request was allowed to start automatically so a same-person
-- restart can restore it only for a still-current exact comic match.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS auto_approve_basis text;
UPDATE requests r SET auto_approve_basis='comic_exact'
FROM comic_intakes i
WHERE r.comic_intake=i.id
  AND i.classification='exact'
  AND i.request=r.id
  AND i.actor=r.actor
  AND r.auto_approve
  AND r.auto_approve_basis IS NULL;
