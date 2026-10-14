"""POST /upload-url → dedupe by sha256, create batch, return a size-limited presigned POST."""
import os
import re
from functools import cache

import boto3
from aws_lambda_powertools import Logger
from botocore.config import Config

from src.common import batches
from src.common.db import get_conn
from src.common.http import BadRequest, json_response, parse_json_body

logger = Logger()
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_BYTES", str(100 * 1024 * 1024)))
URL_EXPIRY_SECONDS = 300
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")


def make_s3_client(region: str):
    """S3 client pinned to the regional endpoint. Presigned URLs on the global endpoint
    (bucket.s3.amazonaws.com) get a 307 redirect for non-us-east-1 buckets."""
    return boto3.client("s3", region_name=region, endpoint_url=f"https://s3.{region}.amazonaws.com",
                        config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}))


@cache
def _s3():
    return make_s3_client(os.environ["AWS_REGION"])


def create_upload(conn, s3, bucket: str, body: dict) -> tuple[int, dict]:
    filename = str(body.get("filename", ""))
    size, sha = body.get("size"), str(body.get("sha256", ""))
    if not filename.lower().endswith(".csv"):
        return 400, {"error": "filename must end with .csv"}
    if not isinstance(size, int) or not 1 <= size <= MAX_UPLOAD_BYTES:
        return 400, {"error": f"size must be between 1 and {MAX_UPLOAD_BYTES} bytes"}
    if not _SHA_RE.match(sha):
        return 400, {"error": "sha256 must be 64 lowercase hex characters"}

    batch, needs_upload = batches.create_or_get(conn, filename=filename[:255], size_bytes=size,
                                                file_sha256=sha)
    # A pending batch never received its file (closed tab, failed POST): hand out a fresh URL
    # for the same batch. If two uploads ever land, the ingest claim makes the second a no-op.
    if not needs_upload and batch.status != "pending":
        return 200, {"batch_id": str(batch.batch_id), "duplicate": True, "status": batch.status}
    post = s3.generate_presigned_post(
        Bucket=bucket, Key=batch.s3_key, Fields={"Content-Type": "text/csv"},
        Conditions=[{"Content-Type": "text/csv"}, ["content-length-range", 1, MAX_UPLOAD_BYTES]],
        ExpiresIn=URL_EXPIRY_SECONDS,
    )
    return 201, {"batch_id": str(batch.batch_id), "duplicate": False,
                 "upload": {"url": post["url"], "fields": post["fields"]}}


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    try:
        status, body = create_upload(get_conn(), _s3(), os.environ["UPLOAD_BUCKET"],
                                     parse_json_body(event))
    except BadRequest as exc:
        status, body = 400, {"error": str(exc)}
    logger.info("presign", extra={"status": status, "batch_id": body.get("batch_id")})
    return json_response(status, body)
