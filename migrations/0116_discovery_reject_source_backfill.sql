-- Re-run the 0115 reject_source backfill with the actual journal detail format.
-- search_log records "Release <request8> <key12> held. Evaluating alternatives."
-- for hard-failure rejections, so 0115's full-key match missed every row.
UPDATE discoveries d
SET reject_source = 'auto'
WHERE d.rejected
  AND d.reject_source IS DISTINCT FROM 'auto'
  AND EXISTS (
    SELECT 1 FROM search_log l
    WHERE l.request = d.request
      AND l.detail = 'Release ' || left(d.request::text, 8) || ' ' || left(d.key, 12) || ' held. Evaluating alternatives.'
  );
