-- Fix (live run #10): new versions were created when only citation wording changed.
CREATE OR REPLACE FUNCTION upsert_product_variants(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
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
    -- Hash values + confidence only: quote wording (e.g. a re-phrased Gemini citation) is provenance, not content.
    new_hash := md5(jsonb_build_object(
      'f', (SELECT coalesce(jsonb_object_agg(k, jsonb_build_object('v', val->'value', 'c', val->'confidence')), '{}') FROM jsonb_each(f) AS e(k, val)),
      'c', v->>'criteria_confidence', 'n', v->'notes')::text);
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
