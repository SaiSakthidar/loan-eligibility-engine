from src.common import batches
from src.handlers.status import batch_status


def test_returns_counts_and_top_rejections(conn):
    batch, _ = batches.create_or_get(conn, filename="u.csv", size_bytes=1, file_sha256="e" * 64)
    for i, reason in enumerate(["invalid email", "invalid email", "age is not an integer"]):
        conn.execute("INSERT INTO ingest_errors VALUES (%s, %s, '{}', %s)", (batch.batch_id, i + 2, reason))
    status, body = batch_status(conn, str(batch.batch_id))
    assert status == 200 and body["status"] == "pending"
    assert body["top_rejections"] == [{"reason": "invalid email", "count": 2},
                                      {"reason": "age is not an integer", "count": 1}]


def test_bad_and_unknown_ids(conn):
    assert batch_status(conn, "nope") == (400, {"error": "batch_id must be a UUID"})
    assert batch_status(conn, "00000000-0000-4000-8000-000000000000") == (404, {"error": "batch not found"})
