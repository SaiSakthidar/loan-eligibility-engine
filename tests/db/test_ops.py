import json

from tests.db.test_matching import BATCH, call, world  # noqa: F401 (world is a fixture)


def candidates(conn):
    return call(conn, "sweep_candidates", {})["batches"]


def set_batch(conn, status, minutes_old, webhook_sent=False):
    conn.execute("UPDATE upload_batches SET status = %s, webhook_sent_at = CASE WHEN %s THEN now() END, "
                 "updated_at = now() - make_interval(mins => %s) WHERE batch_id = %s", (status, webhook_sent, minutes_old, BATCH))


def test_ingested_batch_without_webhook_becomes_a_candidate_after_the_grace_period(world):  # Review Focus #1
    set_batch(world, "ingested", 0)
    assert candidates(world) == []                       # the ingest Lambda is probably still sending its own webhook
    set_batch(world, "ingested", 3)
    assert candidates(world) == [BATCH]


def test_batches_that_were_notified_or_are_being_matched_are_left_alone(world):
    set_batch(world, "ingested", 30, webhook_sent=True)
    assert candidates(world) == []                       # n8n received the webhook; B owns it
    set_batch(world, "matching", 5)
    assert candidates(world) == []                       # a run in progress
    set_batch(world, "matching", 20)
    assert candidates(world) == [BATCH]                  # a run that died
    set_batch(world, "matched", 99)
    assert candidates(world) == []


def test_error_log_truncates_long_messages_and_keeps_only_safe_fields(world):  # Review Focus #2
    out = call(world, "record_workflow_error", {"workflow": "B", "execution_id": "7", "node": "Fan out matches",
                                                "message": "x" * 2000, "row": {"email": "leak@example.com"}})
    assert out["id"] == 1
    wf, node, msg = world.execute("SELECT workflow_name, node, message FROM workflow_errors").fetchone()
    assert (wf, node) == ("B", "Fan out matches") and len(msg) == 500
    assert "leak@example.com" not in json.dumps(world.execute("SELECT to_jsonb(w) FROM workflow_errors w").fetchone()[0])
