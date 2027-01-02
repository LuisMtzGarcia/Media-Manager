-- Recover legacy transfer steps that were permanently failed and auto-rejected
-- for a transient provider HTTP error. Data-only and idempotent: once recovered
-- the step is planned again and the discovery is no longer auto-rejected, so a
-- reapply changes nothing. Terminal, expired, content-rejected, user-rejected
-- and already-covered rows are left untouched.
WITH eligible AS (
  SELECT a.asset, a.request, a.key
  FROM acquisition_steps a
  JOIN searches s ON s.request = a.request
  JOIN assets ast ON ast.id = a.asset
  JOIN discoveries d ON d.request = a.request AND d.key = a.key
  JOIN requests r ON r.id = a.request
  WHERE a.state = 'failed'
    AND a.error IN ('PROVIDER_HTTP', 'PROVIDER_HTTP_5XX')
    AND ast.state = 'needs_source'
    AND s.phase IN ('waiting', 'searching', 'transferring', 'review')
    AND s.expires > now()
    AND NOT EXISTS (
      SELECT 1 FROM search_log l
      WHERE l.request = s.request AND l.code = 'ACQUISITION_DISABLED'
    )
    AND d.reject_source IS DISTINCT FROM 'user'
    AND coalesce(d.decision->>'outcome', '') <> 'reject'
    AND NOT EXISTS (
      SELECT 1 FROM search_log rv
      WHERE rv.request = d.request AND rv.code = 'REVOKED'
        AND (
          rv.detail = d.key
          OR (
            coalesce(d.release->>'issuer', '') <> ''
            AND rv.detail = coalesce(d.release->>'provider', '') || '/' || (d.release->>'issuer')
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM content_rejections cr
      WHERE (
        cr.request = d.request
        OR (cr.title_id = r.title AND cr.season = r.season)
      )
      AND (
        (
          coalesce(d.release->>'infoHash', '') <> ''
          AND cr.provider = coalesce(d.release->>'provider', '')
          AND cr.info_hash = d.release->>'infoHash'
        )
        OR (
          coalesce(d.release->>'ref', '') <> ''
          AND cr.provider = coalesce(d.release->>'provider', '')
          AND cr.ref = d.release->>'ref'
        )
        OR (
          coalesce(cr.content_hash, '') <> ''
          AND coalesce(d.release->>'sha256', '') <> ''
          AND lower(d.release->>'sha256') = lower(cr.content_hash)
        )
        OR (
          cr.request = d.request
          AND coalesce(d.release->>'ref', '') = ''
          AND coalesce(d.release->>'infoHash', '') = ''
          AND coalesce(d.release->>'name', '') <> ''
          AND cr.provider = coalesce(d.release->>'provider', '')
          AND cr.release_name = d.release->>'name'
          AND coalesce(cr.ref, '') = ''
          AND coalesce(cr.info_hash, '') = ''
        )
      )
    )
),
recovered_steps AS (
  UPDATE acquisition_steps a
  SET state = 'planned',
      error = NULL,
      failures = 0,
      progress = 0,
      changed = now(),
      progress_at = now()
  FROM eligible e
  WHERE a.asset = e.asset
    AND a.request = e.request
    AND a.key = e.key
    AND a.state = 'failed'
    AND a.error IN ('PROVIDER_HTTP', 'PROVIDER_HTTP_5XX')
  RETURNING a.request
),
recovered_discoveries AS (
  UPDATE discoveries d
  SET rejected = false,
      reject_source = NULL,
      accepted = true,
      priority = CASE WHEN d.priority >= 1000 THEN d.priority - 1000 ELSE d.priority END
  FROM eligible e
  WHERE d.request = e.request
    AND d.key = e.key
    AND d.rejected
    AND d.reject_source = 'auto'
  RETURNING d.request
),
recovered_searches AS (
  UPDATE searches s
  SET phase = 'transferring',
      due = now(),
      summary = 'Retrying after temporary provider failure',
      changed = now()
  WHERE s.request IN (SELECT request FROM recovered_steps)
    AND s.phase IN ('waiting', 'searching', 'transferring', 'review')
    AND s.expires > now()
  RETURNING s.request
)
INSERT INTO search_log(request, code, detail)
SELECT DISTINCT request,
       'PROVIDER_HTTP_RECOVERY',
       'Recovered a step that was previously failed for a temporary provider HTTP error; retrying.'
FROM recovered_steps;
