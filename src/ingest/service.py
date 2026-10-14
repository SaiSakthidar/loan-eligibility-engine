"""Ingest one uploaded CSV: claim batch → stream + validate → COPY/upsert → notify n8n.

Permanent problems (bad file) mark the batch failed and return normally so SQS does
not retry. Transient problems (DB/S3 outages) raise, letting SQS retry → DLQ.
"""
from __future__ import annotations

import csv
import re
from collections.abc import Iterator
from dataclasses import dataclass, field
from uuid import UUID

from botocore.exceptions import ClientError

from src.common import batches, webhook
from src.ingest import loader
from src.ingest.stream import HashingReader, open_csv
from src.ingest.validation import RowError, UserRow, missing_columns, validate_row

_KEY_RE = re.compile(
    r"^uploads/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.csv$")


class PermanentIngestError(Exception):
    """The file itself is unusable; retrying cannot help."""


@dataclass(frozen=True)
class IngestSettings:
    webhook_url: str | None
    webhook_secret: str | None
    max_rows: int = 5_000_000
    max_error_rows: int = 1000


@dataclass
class IngestStats:
    total: int = 0
    valid: int = 0
    rejected: int = 0
    errors: list[tuple[int, dict, str]] = field(default_factory=list)


def batch_id_from_key(key: str) -> UUID | None:
    match = _KEY_RE.match(key)
    return UUID(match.group(1)) if match else None


def ingest_object(conn, s3, bucket: str, key: str, settings: IngestSettings) -> str:
    batch_id = batch_id_from_key(key)
    batch = batches.get(conn, batch_id) if batch_id else None
    if batch is None:
        return "ignored"
    if batch.status == "ingested":
        return _notify(conn, batch_id, settings) if batch.webhook_sent_at is None else "skipped"
    if not batches.claim_for_processing(conn, batch_id):
        return "skipped"

    try:
        body = s3.get_object(Bucket=bucket, Key=key)["Body"]
    except ClientError as exc:
        if exc.response["Error"]["Code"] in ("NoSuchKey", "404"):
            batches.mark_failed(conn, batch_id, "uploaded object not found")
            return "failed"
        raise

    stats = IngestStats()
    hashing = HashingReader(body)
    try:
        with conn.transaction():
            conn.execute("DELETE FROM ingest_errors WHERE batch_id = %s", (batch_id,))
            loader.load_users(conn, batch_id, _validated_rows(open_csv(hashing), stats, settings))
            if stats.total == 0:
                raise PermanentIngestError("file has a header but no data rows")
            if hashing.hexdigest() != batch.file_sha256:
                raise PermanentIngestError("hash_mismatch: uploaded file differs from the declared sha256")
            loader.record_errors(conn, batch_id, stats.errors)
            batches.mark_ingested(conn, batch_id, total=stats.total, valid=stats.valid,
                                  rejected=stats.rejected)
    except PermanentIngestError as exc:
        batches.mark_failed(conn, batch_id, str(exc))
        return "failed"
    except UnicodeDecodeError:
        batches.mark_failed(conn, batch_id, "file is not valid UTF-8")
        return "failed"
    except csv.Error as exc:
        batches.mark_failed(conn, batch_id, f"malformed CSV: {exc}")
        return "failed"
    return _notify(conn, batch_id, settings)


def _validated_rows(reader: csv.DictReader, stats: IngestStats,
                    settings: IngestSettings) -> Iterator[tuple[int, UserRow]]:
    if reader.fieldnames is None:
        raise PermanentIngestError("empty file")
    if missing := missing_columns(reader.fieldnames):
        raise PermanentIngestError(f"missing required column(s): {', '.join(missing)}")
    for record_num, raw in enumerate(reader, start=2):  # record 1 is the header
        stats.total += 1
        if stats.total > settings.max_rows:
            raise PermanentIngestError(f"file exceeds {settings.max_rows} rows")
        try:
            row = validate_row(raw)
        except RowError as exc:
            stats.rejected += 1
            if len(stats.errors) < settings.max_error_rows:
                stats.errors.append((record_num, _storable(raw), str(exc)))
            continue
        stats.valid += 1
        yield record_num, row


def _storable(raw: dict) -> dict:
    """Rejected-row copy safe for JSONB: string keys only, NUL bytes removed."""
    return {k: v.replace("\x00", "") if isinstance(v, str) else v
            for k, v in raw.items() if isinstance(k, str)}


def _notify(conn, batch_id: UUID, settings: IngestSettings) -> str:
    """Tell n8n to start matching. Unreachable n8n is 'deferred': Workflow S sweeps it later."""
    if not (settings.webhook_url and settings.webhook_secret):
        return "deferred"
    if webhook.post_signed(settings.webhook_url, settings.webhook_secret, {"batch_id": str(batch_id)}):
        batches.mark_webhook_sent(conn, batch_id)
        return "notified"
    return "deferred"
