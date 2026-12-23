-- Retire generated placeholders, built-in sample titles and the xkcd sampler.
-- Publication refuses retired titles (including retries after a scan).
UPDATE titles SET data = data || '{"retired":true}'::jsonb
WHERE id IN (
  'demo',
  'demo-manga',
  'demo-tv',
  'sample:anime',
  'sample:manga',
  'sample:movie',
  'xkcd:sample'
);
