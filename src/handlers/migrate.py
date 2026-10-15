"""Run pending migrations inside the VPC: `serverless invoke -f migrate`. Also syncs the webhook secret into the database."""
import os

from aws_lambda_powertools import Logger

from src.common.config import sync_webhook_secret
from src.common.db import get_conn
from src.common.migrations import apply_migrations

logger = Logger()


@logger.inject_lambda_context
def handler(event, context):
    conn = get_conn()
    applied = apply_migrations(conn)
    secret = os.environ.get("WEBHOOK_SECRET")
    if secret:
        sync_webhook_secret(conn, secret)
    logger.info("migrations applied", extra={"applied": applied, "secret_synced": bool(secret)})
    return {"applied": applied, "secret_synced": bool(secret)}
