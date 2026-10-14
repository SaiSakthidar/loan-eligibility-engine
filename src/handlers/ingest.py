"""SQS → ingest Lambda. Reports per-message failures so only failed messages retry."""
import json
import os
from functools import cache
from urllib.parse import unquote_plus

import boto3
from aws_lambda_powertools import Logger

from src.common.db import get_conn
from src.ingest.service import IngestSettings, ingest_object

logger = Logger()


@cache
def _s3():
    return boto3.client("s3")


@cache
def _settings() -> IngestSettings:
    return IngestSettings(webhook_url=os.environ.get("N8N_WEBHOOK_URL"),
                          webhook_secret=os.environ.get("WEBHOOK_SECRET"),
                          max_rows=int(os.environ.get("MAX_ROWS", "5000000")))


def s3_objects(body: dict) -> list[tuple[str, str]]:
    if body.get("Event") == "s3:TestEvent":
        return []
    return [(r["s3"]["bucket"]["name"], unquote_plus(r["s3"]["object"]["key"]))
            for r in body.get("Records", []) if r.get("eventName", "").startswith("ObjectCreated")]


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    failures = []
    for record in event.get("Records", []):
        try:
            for bucket, key in s3_objects(json.loads(record["body"])):
                outcome = ingest_object(get_conn(), _s3(), bucket, key, _settings())
                logger.info("ingest outcome", extra={"key": key, "outcome": outcome})
        except Exception as exc:  # noqa: BLE001 - report and let SQS retry this message
            # Never log the exception text: DB errors can echo row values (PII).
            logger.error("ingest failed; message will be retried",
                         extra={"error_type": type(exc).__name__,
                                "sqlstate": getattr(exc, "sqlstate", None)})
            failures.append({"itemIdentifier": record["messageId"]})
    return {"batchItemFailures": failures}
