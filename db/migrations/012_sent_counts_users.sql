-- Fix (live run #18): `sent` counted match rows (11) instead of users emailed (5).
CREATE OR REPLACE FUNCTION complete_notifications(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE dry int; bn int; sent int;
BEGIN
  UPDATE matches SET notified_at = now(), notify_channel = 'dry_run' WHERE notified_at IS NULL;
  GET DIAGNOSTICS dry = ROW_COUNT;
  UPDATE upload_batches SET status = 'notified', updated_at = now() WHERE status = 'matched';
  GET DIAGNOSTICS bn = ROW_COUNT;
  SELECT count(DISTINCT user_id) INTO sent FROM matches WHERE notify_channel = 'ses';
  RETURN jsonb_build_object('sent', sent, 'dry_run', dry, 'batches_notified', bn);
END $$;
