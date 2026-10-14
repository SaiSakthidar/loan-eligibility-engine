"""Run pending migrations inside the VPC: `serverless invoke -f migrate`."""
from aws_lambda_powertools import Logger

from src.common.db import get_conn
from src.common.migrations import apply_migrations

logger = Logger()


@logger.inject_lambda_context
def handler(event, context):
    applied = apply_migrations(get_conn())
    logger.info("migrations applied", extra={"applied": applied})
    return {"applied": applied}
