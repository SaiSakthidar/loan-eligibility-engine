import hashlib
import io

import pytest
from botocore.exceptions import ClientError

from src.common import batches
from src.ingest import service
from src.ingest.service import IngestSettings, ingest_object

HEADER = "user_id,name,email,monthly_income,credit_score,employment_status,age\n"
GOOD_ROWS = ("u1,Asha,asha@example.com,50000,720,Salaried,30\n"
             'u2,"Iyer, Shaurya",s@example.com,"1,25,000",705,Self-Employed,43\n'
             "u3,Ravi,r@example.com,38000,765,Business,36\n")
BAD_ROW = "u4,Bad,bad@example.com,40000,1000,Salaried,29\n"
NO_WEBHOOK = IngestSettings(webhook_url=None, webhook_secret=None)


class FakeS3:
    def __init__(self, objects: dict[str, bytes]):
        self.objects = objects

    def get_object(self, Bucket, Key):
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey", "Message": "missing"}}, "GetObject")
        return {"Body": io.BytesIO(self.objects[Key])}


def staged(conn, data: bytes, declared_sha: str | None = None):
    batch, _ = batches.create_or_get(conn, filename="u.csv", size_bytes=max(1, len(data)),
                                     file_sha256=declared_sha or hashlib.sha256(data).hexdigest())
    return batch, FakeS3({batch.s3_key: data})


def test_happy_path_loads_valid_rows_and_records_rejections(conn):
    batch, s3 = staged(conn, (HEADER + GOOD_ROWS + BAD_ROW).encode())
    assert ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK) == "deferred"
    got = batches.get(conn, batch.batch_id)
    assert (got.status, got.rows_total, got.rows_valid, got.rows_rejected) == ("ingested", 4, 3, 1)
    assert conn.execute("SELECT count(*) FROM users").fetchone() == (3,)
    assert conn.execute("SELECT reason FROM ingest_errors").fetchone() == ("credit_score out of range [300, 900]",)


def test_webhook_success_marks_sent(conn, monkeypatch):
    calls = []
    monkeypatch.setattr(service.webhook, "post_signed", lambda url, secret, payload, **kw: calls.append(payload) or True)
    batch, s3 = staged(conn, (HEADER + GOOD_ROWS).encode())
    settings = IngestSettings(webhook_url="http://n8n/webhook/match", webhook_secret="s")
    assert ingest_object(conn, s3, "bkt", batch.s3_key, settings) == "notified"
    assert calls == [{"batch_id": str(batch.batch_id)}]
    assert batches.get(conn, batch.batch_id).webhook_sent_at is not None


def test_redelivery_after_notify_is_skipped(conn, monkeypatch):
    monkeypatch.setattr(service.webhook, "post_signed", lambda *a, **k: True)
    batch, s3 = staged(conn, (HEADER + GOOD_ROWS).encode())
    settings = IngestSettings(webhook_url="http://n8n", webhook_secret="s")
    ingest_object(conn, s3, "bkt", batch.s3_key, settings)
    assert ingest_object(conn, s3, "bkt", batch.s3_key, settings) == "skipped"


def test_redelivery_with_pending_webhook_only_notifies(conn, monkeypatch):
    batch, s3 = staged(conn, (HEADER + GOOD_ROWS).encode())
    ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK)  # n8n down → deferred
    monkeypatch.setattr(service.loader, "load_users", lambda *a: pytest.fail("must not reload"))
    monkeypatch.setattr(service.webhook, "post_signed", lambda *a, **k: True)
    settings = IngestSettings(webhook_url="http://n8n", webhook_secret="s")
    assert ingest_object(conn, s3, "bkt", batch.s3_key, settings) == "notified"


def test_hash_mismatch_fails_and_rolls_back(conn):
    batch, s3 = staged(conn, (HEADER + GOOD_ROWS).encode(), declared_sha="f" * 64)
    assert ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK) == "failed"
    assert batches.get(conn, batch.batch_id).error.startswith("hash_mismatch")
    assert conn.execute("SELECT count(*) FROM users").fetchone() == (0,)


@pytest.mark.parametrize("data, reason", [
    (b"", "empty file"),
    (HEADER.encode(), "file has a header but no data rows"),
    (b"user_id,email\nu1,a@b.co\n", "missing required column(s): monthly_income, credit_score, employment_status, age"),
    ("user_id,name,email,monthly_income,credit_score,employment_status,age\nu1,Zoë,z@e.co,5000,700,Salaried,30\n".encode("cp1252"),
     "file is not valid UTF-8"),  # Review Focus #4
    ((HEADER + 'u1,"' + "x" * 200_000 + '",a@b.co,1,700,Salaried,30\n').encode(),
     "malformed CSV"),  # Review Focus #4: field larger than csv.field_size_limit
])
def test_permanent_errors_fail_the_batch(conn, data, reason):
    batch, s3 = staged(conn, data)
    assert ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK) == "failed"
    assert batches.get(conn, batch.batch_id).error.startswith(reason)


def test_header_variants_and_extra_columns_ingest(conn):  # Review Focus #2
    data = (b" User_ID,NAME,Email,Monthly_Income,Credit_Score ,employment_status,age,city\n"
            b"u1,Asha,a@example.com,50000,720,Salaried,30,Pune\n")
    batch, s3 = staged(conn, data)
    assert ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK) == "deferred"
    assert conn.execute("SELECT user_id FROM users").fetchone() == ("u1",)


def test_missing_object_fails(conn):
    batch, _ = staged(conn, (HEADER + GOOD_ROWS).encode())
    assert ingest_object(conn, FakeS3({}), "bkt", batch.s3_key, NO_WEBHOOK) == "failed"
    assert batches.get(conn, batch.batch_id).error == "uploaded object not found"


def test_reupload_after_failure_clears_old_errors(conn):  # Review Focus #5
    data = (HEADER + GOOD_ROWS + BAD_ROW).encode()
    batch, s3 = staged(conn, data, declared_sha="f" * 64)
    ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK)  # fails on hash
    conn.execute("INSERT INTO ingest_errors VALUES (%s, 5, '{}', 'stale')", (batch.batch_id,))
    conn.execute("UPDATE upload_batches SET file_sha256=%s WHERE batch_id=%s",
                 (hashlib.sha256(data).hexdigest(), batch.batch_id))
    again, needs_upload = batches.create_or_get(conn, filename="u.csv", size_bytes=len(data),
                                                file_sha256=hashlib.sha256(data).hexdigest())
    assert needs_upload and again.batch_id == batch.batch_id
    assert ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK) == "deferred"
    assert conn.execute("SELECT reason FROM ingest_errors").fetchall() == [("credit_score out of range [300, 900]",)]


@pytest.mark.parametrize("key", ["uploads/not-a-uuid.csv", "other/x.csv",
                                 "uploads/00000000-0000-4000-8000-000000000009.csv"])
def test_unknown_keys_are_ignored(conn, key):
    assert ingest_object(conn, FakeS3({}), "bkt", key, NO_WEBHOOK) == "ignored"


def test_nul_bytes_reject_rows_instead_of_poisoning_the_batch(conn):  # Final review #1
    data = (HEADER + "u1,As\x00ha,a@example.com,50000,720,Salaried,30\n"
            "u2,Bad\x00,b@example.com,40000,1000,Salaried,29\n"
            "u3,Ravi,r@example.com,38000,765,Business,36\n").encode()
    batch, s3 = staged(conn, data)
    assert ingest_object(conn, s3, "bkt", batch.s3_key, NO_WEBHOOK) == "deferred"
    got = batches.get(conn, batch.batch_id)
    assert (got.status, got.rows_valid, got.rows_rejected) == ("ingested", 1, 2)
    assert conn.execute("SELECT count(*) FROM ingest_errors WHERE reason = 'value contains a NUL byte'"
                        ).fetchone() == (2,)
