from src.common import batches
from src.handlers.status import batch_status
from tests.db.test_matching import world  # noqa: F401 (a fixture)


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


def test_status_reports_the_matching_funnel_and_notification_counts(world):  # noqa: F811
    from tests.db.test_matching import BATCH, add_product, add_users, run_pipeline
    add_product(world, 0, income=25000, credit=700)
    add_users(world, [("a", 90000, 750, "salaried", 30), ("b", 90000, 650, "salaried", 30)])
    code, before = batch_status(world, BATCH)
    assert code == 200 and before["matching"] is None
    assert before["notified"] == {"emailed_users": 0, "dry_run_matches": 0}
    run_pipeline(world)
    world.execute("UPDATE matches SET notified_at = now(), notify_channel = 'ses', ses_message_id = 'm1' WHERE user_id = 'a'")
    world.execute("UPDATE matches SET notified_at = now(), notify_channel = 'dry_run' WHERE user_id <> 'a'")
    _, after = batch_status(world, BATCH)
    m = after["matching"]
    assert (m["users_in_scope"], m["products"], m["llm_calls"]) == (2, 1, 0)
    assert m["classes"] >= 1 and m["mask_ops"] == m["classes"] * 3 and m["class_pairs"] == m["classes"]
    assert m["naive_pairs"] == 2 and isinstance(m["ms"], (int, float))
    assert after["notified"] == {"emailed_users": 1, "dry_run_matches": 0}   # user b has no offer (credit 650 < 700)
