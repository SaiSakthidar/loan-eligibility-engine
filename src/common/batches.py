"""upload_batches repository. Every state change is a conditional UPDATE,
so duplicate SQS deliveries and retries are harmless no-ops."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import class_row

STALE_PROCESSING = "6 minutes"  # > ingest Lambda timeout (5 min)


@dataclass
class Batch:
    batch_id: UUID
    filename: str
    size_bytes: int
    s3_key: str
    file_sha256: str
    status: str
    rows_total: int | None
    rows_valid: int | None
    rows_rejected: int | None
    error: str | None
    webhook_sent_at: datetime | None
    created_at: datetime
    updated_at: datetime


_COLUMNS = ("batch_id, filename, size_bytes, s3_key, file_sha256, status, rows_total, rows_valid, "
            "rows_rejected, error, webhook_sent_at, created_at, updated_at")


def s3_key_for(batch_id: UUID | str) -> str:
    return f"uploads/{batch_id}.csv"


def create_or_get(conn: psycopg.Connection, *, filename: str, size_bytes: int,
                  file_sha256: str) -> tuple[Batch, bool]:
    """Return (batch, needs_upload). A failed or abandoned (stale processing) upload of the
    same file is reset and reused."""
    batch_id = uuid4()
    with conn.cursor(row_factory=class_row(Batch)) as cur:
        cur.execute(
            f"""
            INSERT INTO upload_batches (batch_id, filename, size_bytes, s3_key, file_sha256)
            VALUES (%(id)s, %(fn)s, %(size)s, %(key)s, %(sha)s)
            ON CONFLICT (file_sha256) DO UPDATE
               SET status = 'pending', error = NULL, filename = EXCLUDED.filename,
                   size_bytes = EXCLUDED.size_bytes, rows_total = NULL, rows_valid = NULL,
                   rows_rejected = NULL, webhook_sent_at = NULL, updated_at = now()
             WHERE upload_batches.status = 'failed'
                OR (upload_batches.status = 'processing'   -- retries exhausted (DLQ) or crashed
                    AND upload_batches.updated_at < now() - interval '{STALE_PROCESSING}')
            RETURNING {_COLUMNS}
            """,
            {"id": batch_id, "fn": filename, "size": size_bytes, "key": s3_key_for(batch_id),
             "sha": file_sha256},
        )
        created = cur.fetchone()
        if created is not None:
            return created, True
        cur.execute(f"SELECT {_COLUMNS} FROM upload_batches WHERE file_sha256 = %s", (file_sha256,))
        return cur.fetchone(), False


def get(conn: psycopg.Connection, batch_id: UUID | str) -> Batch | None:
    with conn.cursor(row_factory=class_row(Batch)) as cur:
        cur.execute(f"SELECT {_COLUMNS} FROM upload_batches WHERE batch_id = %s", (batch_id,))
        return cur.fetchone()


def claim_for_processing(conn: psycopg.Connection, batch_id: UUID | str) -> bool:
    cur = conn.execute(
        f"""UPDATE upload_batches SET status = 'processing', updated_at = now()
             WHERE batch_id = %s
               AND (status = 'pending'
                    OR (status = 'processing' AND updated_at < now() - interval '{STALE_PROCESSING}'))""",
        (batch_id,),
    )
    return cur.rowcount == 1


def mark_ingested(conn: psycopg.Connection, batch_id: UUID | str, *, total: int, valid: int,
                  rejected: int) -> bool:
    cur = conn.execute(
        """UPDATE upload_batches
              SET status = 'ingested', rows_total = %s, rows_valid = %s, rows_rejected = %s,
                  error = NULL, updated_at = now()
            WHERE batch_id = %s AND status = 'processing'""",
        (total, valid, rejected, batch_id),
    )
    return cur.rowcount == 1


def mark_failed(conn: psycopg.Connection, batch_id: UUID | str, reason: str) -> bool:
    cur = conn.execute(
        """UPDATE upload_batches SET status = 'failed', error = %s, updated_at = now()
            WHERE batch_id = %s AND status IN ('pending', 'processing')""",
        (reason[:500], batch_id),
    )
    return cur.rowcount == 1


def mark_webhook_sent(conn: psycopg.Connection, batch_id: UUID | str) -> None:
    conn.execute("UPDATE upload_batches SET webhook_sent_at = now(), updated_at = now() "
                 "WHERE batch_id = %s", (batch_id,))
