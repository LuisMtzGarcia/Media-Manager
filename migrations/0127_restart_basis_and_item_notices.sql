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

-- One durable notice per item, kind, reason and requester. Existing held
-- items are recorded as already known so the first upgrade does not flood.
CREATE TABLE IF NOT EXISTS item_notices(
  asset uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  kind text NOT NULL,
  reason text NOT NULL,
  actor text NOT NULL,
  created timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(asset, kind, reason, actor)
);
INSERT INTO item_notices(asset, kind, reason, actor)
SELECT DISTINCT a.id, 'held', coalesce(a.last_error, 'UNKNOWN'), r.actor
FROM assets a
JOIN requests r ON r.title=a.title AND r.season=a.season AND a.unit=any(r.units)
WHERE a.state='held' AND r.actor IS NOT NULL AND r.actor<>''
ON CONFLICT DO NOTHING;
INSERT INTO item_notices(asset, kind, reason, actor)
SELECT DISTINCT a.id, 'retry', a.last_error, r.actor
FROM assets a
JOIN requests r ON r.title=a.title AND r.season=a.season AND a.unit=any(r.units)
WHERE a.state='retry' AND a.attempts>=4
  AND a.last_error IN ('SCAN_PENDING','KOMGA_HTTP','JELLY_HTTP')
  AND r.actor IS NOT NULL AND r.actor<>''
ON CONFLICT DO NOTHING;
