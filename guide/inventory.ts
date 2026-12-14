import { State } from "../packages/core/state";

// Aggregate only. Do not return titles, paths, hashes, request IDs or provider data.
async function audit() {
  const { pool } = new State();
  try {
    const db = await pool.connect();
    try {
      await db.query("begin read only");
      await db.query("set local statement_timeout='4s'");
      const result = await db.query(`
        with inventory as (
          select case when t.data->>'kind' in ('movie','tv','anime','animeMovie','comic','manga')
             then t.data->>'kind' else 'other' end as kind,
             a.title,a.season,t.data, p.id as parent, p.report,
             p.hash is not null and p.filename is not null and p.report is not null as evidence
          from assets a join titles t on a.title=t.id
          left join assets p on p.id=coalesce(a.covered_by,a.id)
            and p.title=a.title and p.season=a.season and p.state='available'
          where a.state='available'
        )
        select kind, count(*)::int as units,
          count(distinct parent)::int as files,
          count(distinct (title,season)) filter(where kind in ('tv','anime'))::int as seasons,
          count(distinct (title,season)) filter(where kind in ('tv','anime') and season>0
            and data->'seasons'->(season-1)->>'total' is not null)::int as known_totals,
          count(*) filter(where not evidence)::int as missing_evidence,
          count(distinct parent) filter(where report ?& array['width','height','pq','duration'])::int as video_reports,
          count(distinct parent) filter(where report->>'pq'='true')::int as pq,
          count(distinct parent) filter(where report->>'width' in ('3840','4096')
            and report->>'height'='2160')::int as full_2160,
          count(distinct parent) filter(where report ? 'pages')::int as page_counts,
          count(distinct title) filter(where data->'artwork'->>0 is not null)::int as art_refs,
          count(distinct title) filter(where data ?| array['genres','genre'])::int as genre_fields
        from inventory group by kind order by kind
      `);
      console.table(result.rows);
    } finally {
      try {
        await db.query("rollback");
      } finally {
        db.release();
      }
    }
  } finally {
    await pool.end();
  }
}
audit().catch(() => {
  console.error("Could not check local inventory. Verify the local database and environment.");
  process.exitCode = 1;
});
