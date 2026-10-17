"""GET /status/{batch_id} → batch state, counts and the most common rejection reasons."""
from uuid import UUID

from aws_lambda_powertools import Logger

from src.common import batches
from src.common.db import get_conn
from src.common.http import json_response

logger = Logger()


def batch_status(conn, batch_id: str) -> tuple[int, dict]:
    try:
        bid = UUID(batch_id)
    except ValueError:
        return 400, {"error": "batch_id must be a UUID"}
    batch = batches.get(conn, bid)
    if batch is None:
        return 404, {"error": "batch not found"}
    top = conn.execute(
        "SELECT reason, count(*) FROM ingest_errors WHERE batch_id = %s "
        "GROUP BY reason ORDER BY count(*) DESC, reason LIMIT 5", (bid,)).fetchall()
    run = conn.execute(
        "SELECT classes, products, naive_pairs, class_pairs, mask_ops, users_in_scope, users_changed, matches_written, llm_calls, ms_per_stage "
        "FROM match_runs WHERE batch_id = %s AND mode = 'user_delta' AND finished_at IS NOT NULL ORDER BY run_id DESC LIMIT 1", (bid,)).fetchone()
    matching = None
    if run is not None:
        keys = ("classes", "products", "naive_pairs", "class_pairs", "mask_ops", "users_in_scope", "users_changed", "matches_written", "llm_calls")
        matching = dict(zip(keys, run[:9])) | {"ms": sum(run[9].values())}
    emailed, dry = conn.execute(
        "SELECT count(DISTINCT m.user_id) FILTER (WHERE m.notify_channel = 'ses'), count(*) FILTER (WHERE m.notify_channel = 'dry_run') "
        "FROM matches m JOIN users u ON u.user_id = m.user_id WHERE u.last_batch_id = %s", (bid,)).fetchone()
    return 200, {
        "batch_id": str(batch.batch_id), "status": batch.status, "filename": batch.filename,
        "rows_total": batch.rows_total, "rows_valid": batch.rows_valid,
        "rows_rejected": batch.rows_rejected, "error": batch.error,
        "created_at": batch.created_at, "updated_at": batch.updated_at,
        "top_rejections": [{"reason": r, "count": n} for r, n in top],
        "matching": matching, "notified": {"emailed_users": emailed, "dry_run_matches": dry},
    }


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    status, body = batch_status(get_conn(), (event.get("pathParameters") or {}).get("batch_id", ""))
    return json_response(status, body)
