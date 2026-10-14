from src.common import batches

SHA = "a" * 64


def new(conn, sha=SHA):
    return batches.create_or_get(conn, filename="users.csv", size_bytes=10, file_sha256=sha)


def test_new_file_creates_pending_batch_needing_upload(conn):
    batch, needs_upload = new(conn)
    assert needs_upload and batch.status == "pending"
    assert batch.s3_key == f"uploads/{batch.batch_id}.csv"


def test_same_file_returns_existing_batch(conn):
    first, _ = new(conn)
    again, needs_upload = new(conn)
    assert not needs_upload and again.batch_id == first.batch_id


def test_previously_failed_file_is_reset_and_reused(conn):  # Review Focus #5
    first, _ = new(conn)
    assert batches.claim_for_processing(conn, first.batch_id)
    assert batches.mark_failed(conn, first.batch_id, "hash_mismatch")
    again, needs_upload = new(conn)
    assert needs_upload and again.batch_id == first.batch_id
    assert again.status == "pending" and again.error is None


def test_claim_is_exclusive(conn):
    batch, _ = new(conn)
    assert batches.claim_for_processing(conn, batch.batch_id) is True
    assert batches.claim_for_processing(conn, batch.batch_id) is False


def test_stale_processing_batch_can_be_reclaimed(conn):
    batch, _ = new(conn)
    batches.claim_for_processing(conn, batch.batch_id)
    conn.execute("UPDATE upload_batches SET updated_at = now() - interval '7 minutes' WHERE batch_id=%s",
                 (batch.batch_id,))
    assert batches.claim_for_processing(conn, batch.batch_id) is True


def test_mark_ingested_records_counts_and_failed_cannot_override(conn):
    batch, _ = new(conn)
    batches.claim_for_processing(conn, batch.batch_id)
    assert batches.mark_ingested(conn, batch.batch_id, total=4, valid=3, rejected=1)
    assert batches.mark_failed(conn, batch.batch_id, "late failure") is False
    got = batches.get(conn, batch.batch_id)
    assert (got.status, got.rows_total, got.rows_valid, got.rows_rejected) == ("ingested", 4, 3, 1)


def test_mark_webhook_sent_sets_timestamp(conn):
    batch, _ = new(conn)
    batches.mark_webhook_sent(conn, batch.batch_id)
    assert batches.get(conn, batch.batch_id).webhook_sent_at is not None


def test_get_unknown_returns_none(conn):
    assert batches.get(conn, "00000000-0000-4000-8000-000000000000") is None


def test_batch_stuck_in_processing_can_be_uploaded_again(conn):  # Final review #2: DLQ'd batch
    first, _ = new(conn)
    batches.claim_for_processing(conn, first.batch_id)
    conn.execute("UPDATE upload_batches SET updated_at = now() - interval '7 minutes' WHERE batch_id=%s",
                 (first.batch_id,))
    again, needs_upload = new(conn)
    assert needs_upload and again.batch_id == first.batch_id and again.status == "pending"


def test_recent_processing_batch_is_not_reset(conn):
    first, _ = new(conn)
    batches.claim_for_processing(conn, first.batch_id)
    again, needs_upload = new(conn)
    assert not needs_upload and again.status == "processing"
