-- Every function n8n calls takes one jsonb argument: one Postgres-node parameter, no positional mix-ups.

CREATE FUNCTION crawl_targets()
RETURNS TABLE (source_id int, lender_id int, kind text, url text, origin text, etag text,
               last_modified text, content_hash text, run_started timestamptz, lender_name text)
LANGUAGE sql STABLE AS $$
  SELECT s.source_id, s.lender_id, s.kind::text, s.url,
         substring(s.url from '^(https?://[^/]+)'), p.etag, p.last_modified, p.content_hash, now(), l.canonical_name
    FROM crawl_sources s LEFT JOIN crawl_pages p USING (source_id) LEFT JOIN lenders l USING (lender_id)
   WHERE s.active
   ORDER BY s.authority, s.source_id;          -- aggregator first so lender pages can override its rates
$$;

CREATE FUNCTION record_fetch(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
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
  RETURN jsonb_build_object('changed', changed);
END $$;

CREATE FUNCTION move_source(p jsonb) RETURNS jsonb LANGUAGE sql AS $$
  WITH moved AS (
    UPDATE crawl_sources SET moved_from = url, url = p->>'url', updated_at = now()
     WHERE source_id = (p->>'source_id')::int AND url <> p->>'url'
    RETURNING 1)
  SELECT jsonb_build_object('moved', EXISTS (SELECT 1 FROM moved));
$$;

CREATE FUNCTION upsert_lender_rates(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE src crawl_sources; r jsonb; lid int; saved int := 0; unknown text[] := '{}';
BEGIN
  SELECT * INTO src FROM crawl_sources WHERE source_id = (p->>'source_id')::int;
  FOR r IN SELECT * FROM jsonb_array_elements(p->'rows') LOOP
    lid := coalesce(src.lender_id,
                    (SELECT lender_id FROM lenders WHERE lower(r->>'lender') = ANY (aliases)
                                                      OR lower(r->>'lender') = lower(canonical_name)));
    IF lid IS NULL THEN unknown := unknown || (r->>'lender'); CONTINUE; END IF;
    INSERT INTO lender_rates AS lr (lender_id, source_id, rate_min, rate_max, fee_pct, fee_flat, fee_plus_gst, quote, fetched_at)
    VALUES (lid, src.source_id, (r->>'rate_min')::numeric, (r->>'rate_max')::numeric, (r->>'fee_pct')::numeric,
            (r->>'fee_flat')::numeric, coalesce((r->>'fee_plus_gst')::boolean, false), r->>'quote', now())
    ON CONFLICT (lender_id, source_id) DO UPDATE SET
      rate_min = EXCLUDED.rate_min, rate_max = EXCLUDED.rate_max, fee_pct = EXCLUDED.fee_pct,
      fee_flat = EXCLUDED.fee_flat, fee_plus_gst = EXCLUDED.fee_plus_gst, quote = EXCLUDED.quote, fetched_at = now();
    saved := saved + 1;
  END LOOP;
  RETURN jsonb_build_object('saved', saved, 'unknown_lenders', to_jsonb(unknown));
END $$;

CREATE FUNCTION upsert_product_variants(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  src crawl_sources; v jsonb; f jsonb; existing loan_products; new_hash text; free_bit int;
  changed int[] := '{}'; unchanged int := 0; deactivated int[] := '{}'; seen int[] := '{}';
  pid int; diff text[]; field text;
  numeric_fields text[] := ARRAY['min_income', 'credit_min', 'age_min', 'age_max', 'max_age_at_maturity'];
BEGIN
  SELECT * INTO src FROM crawl_sources WHERE source_id = (p->>'source_id')::int;

  DELETE FROM criteria WHERE source_id = src.source_id;
  INSERT INTO criteria (source_id, position, text, section, category, classified_by, rules)
  SELECT src.source_id, ord::int, c->>'text', coalesce(c->>'section', ''), c->>'category', c->>'classified_by',
         coalesce(c->'rules', '[]')
    FROM jsonb_array_elements(coalesce(p->'criteria', '[]')) WITH ORDINALITY AS t(c, ord);

  FOR v IN SELECT * FROM jsonb_array_elements(p->'variants') LOOP
    f := v->'fields';
    new_hash := md5(jsonb_build_object('f', f, 'c', v->>'criteria_confidence', 'n', v->'notes')::text);
    SELECT * INTO existing FROM loan_products
     WHERE lender_id = src.lender_id AND product_name = v->>'product_name' AND segment = (v->>'segment')::employment_status;

    IF existing.product_id IS NOT NULL AND existing.content_hash = new_hash AND existing.is_active THEN
      UPDATE loan_products SET last_seen_at = now(), missed_crawls = 0 WHERE product_id = existing.product_id;
      unchanged := unchanged + 1; seen := seen || existing.product_id; CONTINUE;
    END IF;

    IF existing.product_id IS NULL OR existing.bit_index IS NULL THEN
      SELECT min(g) INTO free_bit FROM generate_series(0, 63) g
       WHERE g NOT IN (SELECT bit_index FROM loan_products WHERE bit_index IS NOT NULL);
      IF free_bit IS NULL THEN RAISE EXCEPTION 'no free bit_index: 64 active product variants already'; END IF;
    ELSE
      free_bit := existing.bit_index;
    END IF;

    INSERT INTO loan_products AS lp (lender_id, source_id, segment, product_name, bit_index, min_income, credit_min,
                                     age_min, age_max, max_age_at_maturity, criteria_confidence, provenance, notes,
                                     content_hash, is_active, missed_crawls, last_seen_at, updated_at)
    VALUES (src.lender_id, src.source_id, (v->>'segment')::employment_status, v->>'product_name', free_bit,
            (f->'income_min'->>'value')::numeric, (f->'credit_min'->>'value')::int, (f->'age_min'->>'value')::int,
            (f->'age_max'->>'value')::int, (f->'max_age_at_maturity'->>'value')::int,
            (v->>'criteria_confidence')::criteria_confidence,
            (SELECT coalesce(jsonb_object_agg(k, jsonb_build_object('quotes', val->'quotes', 'confidence', val->'confidence',
                                                                    'url', p->>'url', 'fetched_at', now())), '{}')
               FROM jsonb_each(f) AS e(k, val)),
            coalesce(v->'notes', '[]'), new_hash, true, 0, now(), now())
    ON CONFLICT (lender_id, product_name, segment) DO UPDATE SET
      source_id = EXCLUDED.source_id, bit_index = EXCLUDED.bit_index, min_income = EXCLUDED.min_income,
      credit_min = EXCLUDED.credit_min, age_min = EXCLUDED.age_min, age_max = EXCLUDED.age_max,
      max_age_at_maturity = EXCLUDED.max_age_at_maturity, criteria_confidence = EXCLUDED.criteria_confidence,
      provenance = EXCLUDED.provenance, notes = EXCLUDED.notes, content_hash = EXCLUDED.content_hash,
      is_active = true, missed_crawls = 0, last_seen_at = now(), updated_at = now()
    RETURNING product_id INTO pid;

    diff := '{}';
    IF existing.product_id IS NULL THEN diff := ARRAY['*'];
    ELSE
      FOREACH field IN ARRAY numeric_fields LOOP
        IF (to_jsonb(existing)->>field)::numeric IS DISTINCT FROM
           (f->(CASE field WHEN 'min_income' THEN 'income_min' ELSE field END)->>'value')::numeric
        THEN diff := diff || field; END IF;
      END LOOP;
      IF existing.criteria_confidence::text IS DISTINCT FROM v->>'criteria_confidence' THEN diff := diff || 'criteria_confidence'; END IF;
      IF existing.notes IS DISTINCT FROM coalesce(v->'notes', '[]') THEN diff := diff || 'notes'; END IF;
      IF NOT existing.is_active THEN diff := diff || 'is_active'; END IF;
    END IF;
    INSERT INTO loan_product_versions (product_id, version, snapshot, changed_fields)
    SELECT pid, coalesce(max(version), 0) + 1, (SELECT to_jsonb(lp) FROM loan_products lp WHERE product_id = pid), diff
      FROM loan_product_versions WHERE product_id = pid;
    changed := changed || pid; seen := seen || pid;
  END LOOP;

  -- A segment that vanished from a successfully parsed page is gone now (no grace period): free its bit.
  WITH gone AS (
    UPDATE loan_products SET is_active = false, bit_index = NULL, updated_at = now()
     WHERE source_id = src.source_id AND is_active AND NOT (product_id = ANY (seen))
    RETURNING product_id)
  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO deactivated FROM gone;

  RETURN jsonb_build_object('changed', to_jsonb(changed), 'unchanged', unchanged, 'deactivated', to_jsonb(deactivated));
END $$;

CREATE VIEW effective_products AS
SELECT lp.*, l.canonical_name AS lender_name, l.type AS lender_type,
       r.rate_min, r.rate_max, r.fee_pct, r.fee_flat, r.fee_plus_gst, r.authority AS rate_authority, r.quote AS rate_quote
  FROM loan_products lp
  JOIN lenders l USING (lender_id)
  LEFT JOIN LATERAL (
    SELECT lr.*, s.authority FROM lender_rates lr JOIN crawl_sources s USING (source_id)
     WHERE lr.lender_id = lp.lender_id ORDER BY s.authority DESC, lr.fetched_at DESC LIMIT 1) r ON true
 WHERE lp.is_active;

CREATE FUNCTION finish_crawl_run(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE started timestamptz := (p->>'run_started')::timestamptz; missed int[]; deactivated int[]; changed int[];
BEGIN
  WITH m AS (
    UPDATE loan_products SET missed_crawls = missed_crawls + 1
     WHERE is_active AND last_seen_at < started RETURNING product_id)
  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO missed FROM m;

  WITH d AS (
    UPDATE loan_products SET is_active = false, bit_index = NULL, updated_at = now()
     WHERE is_active AND missed_crawls >= 3 RETURNING product_id)
  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO deactivated FROM d;

  -- Rate disagreements between a lender's own page and the aggregator: own page wins; keep the evidence.
  DELETE FROM source_conflicts WHERE field = 'rate_min';
  INSERT INTO source_conflicts (lender_id, field, values, resolved_value, rule)
  SELECT lr.lender_id, 'rate_min',
         jsonb_agg(jsonb_build_object('source_id', lr.source_id, 'authority', s.authority, 'value', lr.rate_min) ORDER BY s.authority),
         (array_agg(lr.rate_min::text ORDER BY s.authority DESC))[1],
         'lender page (authority 2) beats aggregator (authority 1)'
    FROM lender_rates lr JOIN crawl_sources s USING (source_id)
   GROUP BY lr.lender_id HAVING count(DISTINCT lr.rate_min) > 1;

  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO changed
    FROM loan_products WHERE updated_at >= started;
  RETURN jsonb_build_object('missed', to_jsonb(missed), 'deactivated', to_jsonb(deactivated),
                            'changed_since_start', to_jsonb(changed));
END $$;
