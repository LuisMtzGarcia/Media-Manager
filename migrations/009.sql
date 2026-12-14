-- Only generated samples are global. Owner-supplied files are scoped to the original request.
CREATE TABLE local_offers(
  key text PRIMARY KEY,
  title text NOT NULL REFERENCES titles,
  request uuid REFERENCES searches(request),
  entry jsonb NOT NULL,
  created timestamptz NOT NULL DEFAULT now(),
  CHECK(entry->'via'->>'type'='local' AND entry->>'title'=title),
  CHECK(request IS NOT NULL OR title IN ('sample:manga','sample:anime','sample:movie'))
);
CREATE INDEX local_offer_lookup ON local_offers(title,request);
