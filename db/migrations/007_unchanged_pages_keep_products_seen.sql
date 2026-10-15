-- Fix (found in live run #8): products of unchanged/304 pages were counted as missed crawls.
CREATE OR REPLACE FUNCTION record_fetch(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE previous text; changed boolean;
BEGIN
  SELECT content_hash INTO previous FROM crawl_pages WHERE source_id = (p->>'source_id')::int;
  changed := p->>'content_hash' IS NOT NULL AND p->>'content_hash' IS DISTINCT FROM previous;
  INSERT INTO crawl_pages AS c (source_id, http_status, outcome, etag, last_modified, content_hash,
                                last_crawled_at, last_changed_at, extraction_stats)
  VALUES ((p->>'source_id')::int, (p->>'http_status')::int, p->>'outcome', p->>'etag', p->>'last_modified',
          p->>'content_hash', now(), CASE WHEN changed THEN now() END, coalesce(p->'stats', '{}'))
  ON CONFLICT (source_id) DO UPDATE SET
    http_status = EXCLUDED.http_status, outcome = EXCLUDED.outcome,
    etag = coalesce(EXCLUDED.etag, c.etag), last_modified = coalesce(EXCLUDED.last_modified, c.last_modified),
    content_hash = coalesce(EXCLUDED.content_hash, c.content_hash), last_crawled_at = now(),
    last_changed_at = CASE WHEN changed THEN now() ELSE c.last_changed_at END,
    extraction_stats = EXCLUDED.extraction_stats;
  -- A successful fetch of an unchanged page still proves its products exist (live run #8 counted them as missed).
  IF p->>'outcome' IN ('unchanged', 'not_modified') THEN
    UPDATE loan_products SET last_seen_at = now(), missed_crawls = 0
     WHERE source_id = (p->>'source_id')::int AND is_active;
  END IF;
  RETURN jsonb_build_object('changed', changed);
END $$;
