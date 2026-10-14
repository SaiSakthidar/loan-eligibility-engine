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
    return 200, {
        "batch_id": str(batch.batch_id), "status": batch.status, "filename": batch.filename,
        "rows_total": batch.rows_total, "rows_valid": batch.rows_valid,
        "rows_rejected": batch.rows_rejected, "error": batch.error,
        "created_at": batch.created_at, "updated_at": batch.updated_at,
        "top_rejections": [{"reason": r, "count": n} for r, n in top],
    }


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    status, body = batch_status(get_conn(), (event.get("pathParameters") or {}).get("batch_id", ""))
    return json_response(status, body)
