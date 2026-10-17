-- Operations: failure log (Workflow E) and the stuck-batch query (Workflow S).
CREATE TABLE workflow_errors (
  id            SERIAL PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  execution_id  TEXT,
  node          TEXT,
  message       TEXT NOT NULL,          -- truncated; never row data
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A batch needs a sweep when n8n never got its webhook (n8n was down: deferred) or a matching run died.
-- The 2-minute grace stops the sweep racing the ingest Lambda's own webhook call.
CREATE FUNCTION sweep_candidates(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('batches', coalesce(jsonb_agg(batch_id ORDER BY created_at), '[]'::jsonb))
    FROM upload_batches
   WHERE (status = 'ingested' AND webhook_sent_at IS NULL AND updated_at < now() - interval '2 minutes')
      OR (status = 'matching' AND updated_at < now() - interval '15 minutes')
$$;

CREATE FUNCTION record_workflow_error(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE rid int;
BEGIN
  INSERT INTO workflow_errors (workflow_name, execution_id, node, message)
  VALUES (left(coalesce(p->>'workflow', 'unknown'), 200), left(p->>'execution_id', 50), left(p->>'node', 200),
          left(coalesce(p->>'message', ''), 500))
  RETURNING id INTO rid;
  RETURN jsonb_build_object('id', rid);
END $$;
