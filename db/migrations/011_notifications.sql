-- The smallest realistic change that would unlock the most lenders for one user (credit +1..80, or income up to +50%).
CREATE FUNCTION unlock_tip(p_user text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE usr users; best jsonb;
BEGIN
  SELECT * INTO usr FROM users WHERE user_id = p_user;
  IF NOT FOUND THEN RETURN NULL; END IF;
  WITH prod AS (
    SELECT mp.product_id, l.canonical_name AS lender, mp.min_income, mp.credit_min,
           (user_segment(usr.employment_status) = mp.segment) AS seg_ok,
           ((mp.age_min IS NULL OR usr.age >= mp.age_min) AND usr.age <= mp.age_max_eff) AS age_ok,
           (mp.min_income IS NULL OR usr.monthly_income >= mp.min_income) AS inc_ok,
           (mp.credit_min IS NULL OR usr.credit_score >= mp.credit_min) AS cred_ok
      FROM matching_products mp
      JOIN loan_products lp ON lp.product_id = mp.product_id
      JOIN lenders l ON l.lender_id = lp.lender_id
  ), credit_c AS (
    SELECT 'credit'::text AS dim, t.credit_min::numeric AS target, (t.credit_min - usr.credit_score)::numeric AS delta,
           (SELECT jsonb_agg(DISTINCT x.lender) FROM prod x
             WHERE x.seg_ok AND x.age_ok AND x.inc_ok AND NOT x.cred_ok AND x.credit_min <= t.credit_min) AS lenders
      FROM (SELECT DISTINCT credit_min FROM prod WHERE seg_ok AND age_ok AND inc_ok AND NOT cred_ok) t
     WHERE t.credit_min - usr.credit_score BETWEEN 1 AND 80
  ), income_c AS (
    SELECT 'income'::text, t.min_income::numeric, (t.min_income - usr.monthly_income)::numeric,
           (SELECT jsonb_agg(DISTINCT x.lender) FROM prod x
             WHERE x.seg_ok AND x.age_ok AND x.cred_ok AND NOT x.inc_ok AND x.min_income <= t.min_income)
      FROM (SELECT DISTINCT min_income FROM prod WHERE seg_ok AND age_ok AND cred_ok AND NOT inc_ok) t
     WHERE t.min_income - usr.monthly_income > 0 AND t.min_income - usr.monthly_income <= usr.monthly_income * 0.5
  ), cands AS (SELECT * FROM credit_c UNION ALL SELECT * FROM income_c)
  SELECT jsonb_build_object('dim', dim, 'target', target, 'delta', delta, 'n', jsonb_array_length(lenders), 'lenders', lenders)
    INTO best FROM cands
   ORDER BY jsonb_array_length(lenders) DESC,
            delta / CASE dim WHEN 'credit' THEN 100 ELSE greatest(usr.monthly_income, 1) END
   LIMIT 1;
  RETURN best;
END $$;

CREATE FUNCTION pick_notification_sample(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  n int := coalesce((p->>'sample_size')::int, 5);
  variants text[] := ARRAY['nbfc_only', 'high_income', 'unlock', 'rich', 'mixed'];   -- most specific first: a user fits many variants and the first claims them
  picked text[] := '{}'; labels text[] := '{}'; v text; uid text; i int; result jsonb;
BEGIN
  FOR i IN 1 .. (array_length(variants, 1) + n) LOOP          -- first pass: one per variant; then fill with 'mixed'
    EXIT WHEN coalesce(array_length(picked, 1), 0) >= n;
    v := CASE WHEN i <= array_length(variants, 1) THEN variants[i] ELSE 'mixed' END;
    uid := NULL;
    WITH cand AS (
      SELECT m.user_id, count(*) AS offers, bool_and(l.type = 'nbfc') AS nbfc_only
        FROM matches m JOIN loan_products lp ON lp.product_id = m.product_id JOIN lenders l ON l.lender_id = lp.lender_id
       WHERE m.notified_at IS NULL GROUP BY m.user_id)
    SELECT c.user_id INTO uid FROM cand c JOIN users u ON u.user_id = c.user_id
     WHERE NOT (c.user_id = ANY (picked))
       AND CASE v WHEN 'rich'      THEN u.employment_status = 'salaried' AND c.offers >= 2   -- offers = distinct role winners (1-3)
                  WHEN 'unlock'    THEN c.user_id IN (SELECT user_id FROM cand ORDER BY user_id LIMIT 500) AND unlock_tip(c.user_id) IS NOT NULL
                  WHEN 'nbfc_only' THEN c.nbfc_only AND u.employment_status IN ('self_employed', 'business')
                  ELSE true END
     ORDER BY CASE v WHEN 'high_income' THEN -u.monthly_income WHEN 'rich' THEN -c.offers::numeric ELSE 0 END, c.user_id
     LIMIT 1;
    IF uid IS NOT NULL THEN picked := picked || uid; labels := labels || v; END IF;
  END LOOP;

  SELECT coalesce(jsonb_agg(r.j ORDER BY r.ord), '[]') INTO result FROM (
    SELECT s.ord, jsonb_build_object(
      'user_id', u.user_id, 'name', u.name, 'email', u.email, 'variant', labels[s.ord],
      'segment', user_segment(u.employment_status),
      'offers', (SELECT jsonb_agg(jsonb_build_object('lender', l.canonical_name, 'lender_type', l.type, 'roles', m.roles,
                   'est_rate', m.est_rate, 'apr', m.apr, 'ref_amount', m.ref_amount, 'emi', m.emi, 'tenure_months', m.tenure_months,
                   'max_loan', m.max_loan, 'confidence', m.confidence, 'reasons', m.reasons) ORDER BY m.apr, l.canonical_name)
                   FROM matches m JOIN loan_products lp ON lp.product_id = m.product_id JOIN lenders l ON l.lender_id = lp.lender_id
                  WHERE m.user_id = u.user_id AND m.notified_at IS NULL),
      'tip', unlock_tip(u.user_id),
      'notes', (SELECT coalesce(jsonb_agg(x.note ORDER BY x.note), '[]') FROM (
                  SELECT DISTINCT left(nt, 180) AS note
                    FROM matches m JOIN loan_products lp ON lp.product_id = m.product_id, jsonb_array_elements_text(lp.notes) nt
                   WHERE m.user_id = u.user_id AND m.notified_at IS NULL ORDER BY 1 LIMIT 4) x)) AS j
      FROM unnest(picked) WITH ORDINALITY AS s(uid, ord) JOIN users u ON u.user_id = s.uid) r;
  RETURN jsonb_build_object('recipients', result);
END $$;

CREATE FUNCTION record_notification(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c int;
BEGIN
  UPDATE matches SET notified_at = now(), notify_channel = 'ses', ses_message_id = p->>'message_id'
   WHERE user_id = p->>'user_id' AND notified_at IS NULL;
  GET DIAGNOSTICS c = ROW_COUNT;
  RETURN jsonb_build_object('updated', c);
END $$;

-- Everyone not emailed is recorded as a dry run; batches that were matched are now notified. Safe to run repeatedly.
CREATE FUNCTION complete_notifications(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE dry int; bn int; sent int;
BEGIN
  UPDATE matches SET notified_at = now(), notify_channel = 'dry_run' WHERE notified_at IS NULL;
  GET DIAGNOSTICS dry = ROW_COUNT;
  UPDATE upload_batches SET status = 'notified', updated_at = now() WHERE status = 'matched';
  GET DIAGNOSTICS bn = ROW_COUNT;
  SELECT count(*) INTO sent FROM matches WHERE notify_channel = 'ses';
  RETURN jsonb_build_object('sent', sent, 'dry_run', dry, 'batches_notified', bn);
END $$;

-- Demo helper: make everything look un-notified again so the pipeline can be shown from the matching stage.
CREATE FUNCTION reset_notifications(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c int;
BEGIN
  UPDATE matches SET notified_at = NULL, notify_channel = NULL, ses_message_id = NULL WHERE notified_at IS NOT NULL;
  GET DIAGNOSTICS c = ROW_COUNT;
  UPDATE upload_batches SET status = 'matched', updated_at = now() WHERE status = 'notified';
  RETURN jsonb_build_object('reset', c);
END $$;
