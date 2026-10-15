CREATE FUNCTION cfg(k text) RETURNS numeric LANGUAGE sql STABLE AS $$ SELECT value FROM domain_config WHERE key = k $$;

CREATE FUNCTION emi_for(principal numeric, annual_rate numeric, months int) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN months <= 0 OR principal <= 0 THEN 0
              WHEN annual_rate <= 0 THEN principal / months
              ELSE principal * (annual_rate / 1200) / (1 - power(1 + annual_rate / 1200, -months)) END
$$;

CREATE FUNCTION loan_terms(income numeric, credit int, age int, rate_min numeric, rate_max numeric, fee_pct numeric,
                           fee_flat numeric, maturity int,
                           OUT est_rate numeric, OUT tenure_months int, OUT max_loan numeric, OUT ref_amount numeric,
                           OUT emi numeric, OUT apr numeric)
LANGUAGE plpgsql STABLE AS $$
DECLARE hi numeric; t numeric; mat int; foir numeric; r numeric; cap numeric; fee numeric;
BEGIN
  hi := COALESCE(rate_max, rate_min + cfg('rate_spread_default'));
  t := (850 - LEAST(GREATEST(credit, 650), 850)) / 200.0;        -- better credit → nearer the advertised minimum
  est_rate := round(rate_min + t * (hi - rate_min), 2);
  mat := COALESCE(maturity, cfg('default_maturity_age')::int);
  tenure_months := LEAST(cfg('max_tenure_months')::int, GREATEST(0, (mat - age) * 12));
  IF tenure_months < cfg('min_tenure_months') THEN
    tenure_months := NULL; est_rate := NULL; RETURN;               -- cannot finish before the maturity age
  END IF;
  foir := CASE WHEN income < 50000 THEN cfg('foir_low') WHEN income < 100000 THEN cfg('foir_mid') ELSE cfg('foir_high') END;
  r := est_rate / 1200;
  cap := income * foir * (1 - power(1 + r, -tenure_months)) / r;
  max_loan := floor(LEAST(cap, income * cfg('income_multiple_cap')) / 1000) * 1000;
  ref_amount := LEAST(max_loan, cfg('reference_loan'));
  emi := round(emi_for(ref_amount, est_rate, tenure_months));
  fee := COALESCE(fee_pct * ref_amount / 100, fee_flat, 0) * (1 + cfg('gst_pct') / 100);
  apr := round(est_rate + CASE WHEN ref_amount > 0 THEN (fee / ref_amount * 100) / (tenure_months / 12.0) ELSE 0 END, 2);
END $$;

CREATE FUNCTION user_segment(e employment_status) RETURNS employment_status LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE e WHEN 'salaried' THEN 'salaried'::employment_status
                WHEN 'self_employed' THEN 'self_employed'::employment_status
                WHEN 'business' THEN 'self_employed'::employment_status END
$$;

CREATE VIEW matching_products AS
SELECT p.product_id, p.bit_index, p.segment, p.min_income, p.credit_min, p.age_min,
       LEAST(COALESCE(p.age_max, 999),
             COALESCE(p.max_age_at_maturity, cfg('default_maturity_age')::int) - (cfg('min_tenure_months') / 12)::int) AS age_max_eff
  FROM loan_products p WHERE p.is_active AND p.bit_index IS NOT NULL;

-- The reference definition of eligibility. Every optimisation must equal this exactly (tests enforce it).
CREATE FUNCTION brute_force_matches() RETURNS TABLE (user_id text, product_id int) LANGUAGE sql STABLE AS $$
  SELECT u.user_id, p.product_id
    FROM users u JOIN matching_products p
      ON user_segment(u.employment_status) = p.segment
     AND (p.min_income IS NULL OR u.monthly_income >= p.min_income)
     AND (p.credit_min IS NULL OR u.credit_score >= p.credit_min)
     AND (p.age_min IS NULL OR u.age >= p.age_min)
     AND u.age <= p.age_max_eff
$$;

CREATE FUNCTION record_stage(rid int, stage text, started timestamptz) RETURNS void LANGUAGE sql AS $$
  UPDATE match_runs SET ms_per_stage = ms_per_stage || jsonb_build_object(stage, round(extract(epoch FROM clock_timestamp() - started) * 1000))
   WHERE run_id = rid
$$;

CREATE FUNCTION verify_webhook(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE secret text; expected text;
BEGIN
  SELECT value INTO secret FROM app_config WHERE key = 'webhook_secret';
  IF secret IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'no secret configured'); END IF;
  IF coalesce(p->>'signature', '') = '' OR coalesce(p->>'timestamp', '') !~ '^[0-9]{9,11}$' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'malformed headers');
  END IF;
  IF abs(extract(epoch FROM now()) - (p->>'timestamp')::numeric) > 300 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale timestamp');
  END IF;
  expected := encode(hmac((p->>'timestamp') || '.' || coalesce(p->>'body', ''), secret, 'sha256'), 'hex');
  RETURN jsonb_build_object('ok', expected = (p->>'signature'),
                            'reason', CASE WHEN expected = (p->>'signature') THEN 'ok' ELSE 'bad signature' END);
END $$;

CREATE FUNCTION start_match_run(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE m text := coalesce(p->>'mode', 'user_delta'); bid uuid := nullif(p->>'batch_id', '')::uuid; rid int;
BEGIN
  IF m = 'user_delta' THEN
    UPDATE upload_batches SET status = 'matching', updated_at = now()
     WHERE batch_id = bid AND (status = 'ingested' OR (status = 'matching' AND updated_at < now() - interval '15 minutes'));
    IF NOT FOUND THEN
      RETURN jsonb_build_object('run_id', NULL, 'skipped', true, 'reason', 'batch is not waiting for matching');
    END IF;
  END IF;
  INSERT INTO match_runs (mode, batch_id) VALUES (m, bid) RETURNING run_id INTO rid;
  RETURN jsonb_build_object('run_id', rid, 'skipped', false, 'mode', m, 'batch_id', bid);
END $$;

CREATE FUNCTION compile_product_masks(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp();
  inc numeric[]; cred numeric[]; agebp numeric[]; sig text; cid int; is_new boolean := false;
  n_inc int; n_cred int; n_age int;
BEGIN
  SELECT coalesce(array_agg(DISTINCT min_income ORDER BY min_income), '{}') INTO inc FROM matching_products WHERE min_income IS NOT NULL;
  SELECT coalesce(array_agg(DISTINCT credit_min::numeric ORDER BY credit_min::numeric), '{}') INTO cred FROM matching_products WHERE credit_min IS NOT NULL;
  SELECT coalesce(array_agg(DISTINCT b ORDER BY b), '{}') INTO agebp FROM (
      SELECT age_min::numeric AS b FROM matching_products WHERE age_min IS NOT NULL
      UNION SELECT (age_max_eff + 1)::numeric FROM matching_products WHERE age_max_eff < 999) s;
  sig := md5(jsonb_build_object('inc', inc, 'cred', cred, 'age', agebp,
        'prod', (SELECT coalesce(jsonb_agg(jsonb_build_array(bit_index, segment, min_income, credit_min, age_min, age_max_eff)
                                           ORDER BY bit_index), '[]') FROM matching_products))::text);
  SELECT compilation_id INTO cid FROM mask_compilations WHERE signature = sig;
  IF cid IS NULL THEN
    is_new := true;
    n_inc := coalesce(array_length(inc, 1), 0); n_cred := coalesce(array_length(cred, 1), 0); n_age := coalesce(array_length(agebp, 1), 0);
    INSERT INTO mask_compilations (signature, breakpoints, product_bits)
    VALUES (sig, jsonb_build_object('income', inc, 'credit', cred, 'age', agebp),
            (SELECT coalesce(jsonb_object_agg(product_id::text, bit_index), '{}') FROM matching_products))
    RETURNING compilation_id INTO cid;

    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'income', b, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                        WHERE mp.min_income IS NULL OR (b >= 1 AND inc[b] >= mp.min_income)), 0)
      FROM generate_series(0, n_inc) b;
    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'credit', b, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                        WHERE mp.credit_min IS NULL OR (b >= 1 AND cred[b] >= mp.credit_min)), 0)
      FROM generate_series(0, n_cred) b;
    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'age', b, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                     WHERE (mp.age_min IS NULL OR (b >= 1 AND agebp[b] >= mp.age_min))
                                       AND (mp.age_max_eff >= 999 OR (b < n_age AND agebp[b + 1] - 1 <= mp.age_max_eff))), 0)
      FROM generate_series(0, n_age) b;
    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'employment', e, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                            WHERE mp.segment = CASE e WHEN 0 THEN 'salaried'::employment_status
                                                                      WHEN 1 THEN 'self_employed'::employment_status END), 0)
      FROM generate_series(0, 2) e;
  END IF;
  UPDATE match_runs SET compilation_id = cid WHERE run_id = rid;
  PERFORM record_stage(rid, 'compile', started);
  RETURN jsonb_build_object('compilation_id', cid, 'is_new', is_new);
END $$;

CREATE FUNCTION assign_user_classes(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; bid uuid := nullif(p->>'batch_id', '')::uuid;
  inc numeric[]; cred numeric[]; agebp numeric[]; n int; started timestamptz := clock_timestamp();
BEGIN
  SELECT array(SELECT e::numeric FROM jsonb_array_elements_text(breakpoints->'income') e),
         array(SELECT e::numeric FROM jsonb_array_elements_text(breakpoints->'credit') e),
         array(SELECT e::numeric FROM jsonb_array_elements_text(breakpoints->'age') e)
    INTO inc, cred, agebp FROM mask_compilations WHERE compilation_id = cid;

  WITH scope AS (          -- new/changed users, plus everyone when the breakpoints changed (stale compilation)
    SELECT u.* FROM users u LEFT JOIN user_class uc USING (user_id)
     WHERE uc.user_id IS NULL OR uc.compilation_id <> cid OR u.last_batch_id = bid
  ), ins AS (
    INSERT INTO user_class (user_id, class_key, compilation_id)
    SELECT s.user_id,
           (CASE WHEN cardinality(inc) = 0 THEN 0 ELSE width_bucket(s.monthly_income, inc) END)::bigint
         + 1000::bigint * (CASE WHEN cardinality(cred) = 0 THEN 0 ELSE width_bucket(s.credit_score::numeric, cred) END)
         + 1000000::bigint * (CASE WHEN cardinality(agebp) = 0 THEN 0 ELSE width_bucket(s.age::numeric, agebp) END)
         + 1000000000::bigint * (CASE user_segment(s.employment_status) WHEN 'salaried' THEN 0 WHEN 'self_employed' THEN 1 ELSE 2 END),
           cid
      FROM scope s
    ON CONFLICT (user_id) DO UPDATE SET class_key = EXCLUDED.class_key, compilation_id = EXCLUDED.compilation_id
    RETURNING 1)
  SELECT count(*) INTO n FROM ins;
  UPDATE match_runs SET users_in_scope = n WHERE run_id = rid;
  PERFORM record_stage(rid, 'assign', started);
  RETURN jsonb_build_object('assigned', n);
END $$;

CREATE FUNCTION build_class_eligibility(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp();
        v_classes int; v_products int;
BEGIN
  DELETE FROM class_eligibility WHERE compilation_id = cid;
  INSERT INTO class_eligibility (compilation_id, class_key, mask, user_count, rep_income, rep_credit, rep_age)
  SELECT cid, g.class_key, mi.mask & mc.mask & ma.mask & me.mask, g.n, g.min_income, g.min_credit, g.max_age
    FROM (SELECT uc.class_key, count(*)::int AS n, min(u.monthly_income) AS min_income,
                 min(u.credit_score)::int AS min_credit, max(u.age)::int AS max_age
            FROM user_class uc JOIN users u USING (user_id) WHERE uc.compilation_id = cid GROUP BY uc.class_key) g
    JOIN dim_masks mi ON mi.compilation_id = cid AND mi.dim = 'income'     AND mi.bucket = g.class_key % 1000
    JOIN dim_masks mc ON mc.compilation_id = cid AND mc.dim = 'credit'     AND mc.bucket = (g.class_key / 1000) % 1000
    JOIN dim_masks ma ON ma.compilation_id = cid AND ma.dim = 'age'        AND ma.bucket = (g.class_key / 1000000) % 1000
    JOIN dim_masks me ON me.compilation_id = cid AND me.dim = 'employment' AND me.bucket = g.class_key / 1000000000;
  SELECT count(*) INTO v_classes FROM class_eligibility WHERE compilation_id = cid;
  SELECT count(*) INTO v_products FROM matching_products;
  UPDATE match_runs SET classes = v_classes, products = v_products, class_pairs = v_classes * v_products, mask_ops = v_classes * 3
   WHERE run_id = rid;
  PERFORM record_stage(rid, 'eligibility', started);
  RETURN jsonb_build_object('classes', v_classes, 'products', v_products);
END $$;

CREATE FUNCTION rank_class_offers(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp(); n int;
BEGIN
  DELETE FROM class_offers WHERE run_id = rid;
  WITH elig AS (
    SELECT ce.class_key, ep.product_id, ep.credit_min, ce.rep_credit, t.est_rate, t.apr, t.max_loan, t.tenure_months
      FROM class_eligibility ce
      JOIN effective_products ep ON (ce.mask & (1::bigint << ep.bit_index)) <> 0 AND ep.rate_min IS NOT NULL
      CROSS JOIN LATERAL loan_terms(ce.rep_income, ce.rep_credit, ce.rep_age, ep.rate_min, ep.rate_max, ep.fee_pct, ep.fee_flat,
                                    ep.max_age_at_maturity) t
     WHERE ce.compilation_id = cid AND ce.mask <> 0 AND t.tenure_months IS NOT NULL
  ), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY class_key ORDER BY apr, product_id) AS r_cheap,
              row_number() OVER (PARTITION BY class_key ORDER BY (rep_credit - coalesce(credit_min, 300)) DESC, apr, product_id) AS r_likely,
              row_number() OVER (PARTITION BY class_key ORDER BY max_loan DESC, apr, product_id) AS r_large
      FROM elig)
  INSERT INTO class_offers (run_id, class_key, product_id, roles, est_rate, apr, max_loan, tenure_months)
  SELECT rid, class_key, product_id,
         array_remove(ARRAY[CASE WHEN r_cheap = 1 THEN 'cheapest' END, CASE WHEN r_likely = 1 THEN 'most_likely' END,
                            CASE WHEN r_large = 1 THEN 'largest' END], NULL),
         est_rate, apr, max_loan, tenure_months
    FROM ranked WHERE r_cheap = 1 OR r_likely = 1 OR r_large = 1;
  GET DIAGNOSTICS n = ROW_COUNT;

  UPDATE class_eligibility ce SET offers_hash = (
    SELECT md5(coalesce(string_agg(co.product_id || ':' || array_to_string(co.roles, '+') || ':' || co.est_rate || ':' || co.apr || ':' || co.max_loan,
                                   ',' ORDER BY co.product_id), ''))
      FROM class_offers co WHERE co.run_id = rid AND co.class_key = ce.class_key)
   WHERE ce.compilation_id = cid;
  PERFORM record_stage(rid, 'rank', started);
  RETURN jsonb_build_object('offers', n);
END $$;

CREATE FUNCTION fan_out_matches(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp();
  v_changed int; v_classes int; v_gained bigint; v_lost bigint; v_written int; v_deleted int;
BEGIN
  INSERT INTO match_changes (run_id, user_id, class_key, old_mask, new_mask, new_hash)
  SELECT rid, uc.user_id, uc.class_key, uc.mask, ce.mask, ce.offers_hash
    FROM user_class uc JOIN class_eligibility ce ON ce.compilation_id = uc.compilation_id AND ce.class_key = uc.class_key
   WHERE uc.compilation_id = cid AND (uc.mask IS DISTINCT FROM ce.mask OR uc.offers_hash IS DISTINCT FROM ce.offers_hash);
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  SELECT count(DISTINCT class_key),
         coalesce(sum(bit_count((new_mask & ~coalesce(old_mask, 0))::bit(64))), 0),
         coalesce(sum(bit_count((coalesce(old_mask, 0) & ~new_mask)::bit(64))), 0)
    INTO v_classes, v_gained, v_lost FROM match_changes WHERE run_id = rid;

  WITH d AS (DELETE FROM matches m USING match_changes c
              WHERE c.run_id = rid AND m.user_id = c.user_id AND m.notified_at IS NULL RETURNING 1)
  SELECT count(*) INTO v_deleted FROM d;

  WITH ins AS (
    INSERT INTO matches AS m (user_id, product_id, roles, est_rate, apr, ref_amount, emi, tenure_months, max_loan, reasons, confidence, run_id)
    SELECT c.user_id, co.product_id, co.roles, t.est_rate, t.apr, t.ref_amount, t.emi, t.tenure_months, t.max_loan,
           jsonb_strip_nulls(jsonb_build_object(
             'income', CASE WHEN ep.min_income IS NOT NULL THEN format('income %s vs minimum %s', u.monthly_income::int, ep.min_income::int) END,
             'credit', CASE WHEN ep.credit_min IS NOT NULL THEN format('credit score %s vs minimum %s', u.credit_score, ep.credit_min) END,
             'age',    format('age %s', u.age))),
           CASE ep.criteria_confidence WHEN 'stated' THEN 'strong' ELSE 'likely' END, rid
      FROM match_changes c
      JOIN users u ON u.user_id = c.user_id
      JOIN class_offers co ON co.run_id = rid AND co.class_key = c.class_key
      JOIN effective_products ep ON ep.product_id = co.product_id
      CROSS JOIN LATERAL loan_terms(u.monthly_income, u.credit_score, u.age, ep.rate_min, ep.rate_max, ep.fee_pct, ep.fee_flat,
                                    ep.max_age_at_maturity) t
     WHERE c.run_id = rid AND t.tenure_months IS NOT NULL
    ON CONFLICT (user_id, product_id) DO UPDATE SET
      roles = EXCLUDED.roles, est_rate = EXCLUDED.est_rate, apr = EXCLUDED.apr, ref_amount = EXCLUDED.ref_amount,
      emi = EXCLUDED.emi, tenure_months = EXCLUDED.tenure_months, max_loan = EXCLUDED.max_loan,
      reasons = EXCLUDED.reasons, confidence = EXCLUDED.confidence, run_id = EXCLUDED.run_id
    RETURNING 1)
  SELECT count(*) INTO v_written FROM ins;

  UPDATE user_class uc SET mask = c.new_mask, offers_hash = c.new_hash
    FROM match_changes c WHERE c.run_id = rid AND uc.user_id = c.user_id;
  DELETE FROM match_changes WHERE run_id < rid - 5;
  UPDATE match_runs SET users_changed = v_changed, classes_changed = v_classes, bits_gained = v_gained, bits_lost = v_lost,
                        matches_written = v_written, matches_deleted = v_deleted WHERE run_id = rid;
  PERFORM record_stage(rid, 'fan_out', started);
  RETURN jsonb_build_object('users_changed', v_changed, 'classes_changed', v_classes, 'bits_gained', v_gained, 'bits_lost', v_lost,
                            'matches_written', v_written, 'matches_deleted', v_deleted);
END $$;

CREATE FUNCTION finish_match_run(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE rid int := (p->>'run_id')::int; bid uuid := nullif(p->>'batch_id', '')::uuid; r match_runs;
BEGIN
  SELECT * INTO r FROM match_runs WHERE run_id = rid;
  UPDATE match_runs SET finished_at = now(),
         naive_pairs = (CASE r.mode WHEN 'user_delta' THEN coalesce(r.users_in_scope, 0) ELSE (SELECT count(*) FROM users) END) * coalesce(r.products, 0)
   WHERE run_id = rid;
  UPDATE upload_batches SET status = 'matched', updated_at = now() WHERE batch_id = bid AND status = 'matching';
  RETURN (SELECT to_jsonb(m) - 'ms_per_stage' FROM match_runs m WHERE run_id = rid);
END $$;
