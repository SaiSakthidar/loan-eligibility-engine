"""Postgres connection management for Lambda handlers.

One connection per execution environment, opened lazily and reused across
warm invocations. Autocommit is on; callers group multi-statement writes in
`conn.transaction()` so each change is atomic.
"""
import os

import psycopg
from psycopg.conninfo import make_conninfo

_conn: psycopg.Connection | None = None


def conninfo_from_env() -> str:
    if url := os.environ.get("DATABASE_URL"):
        return url
    return make_conninfo(
        host=os.environ["DB_HOST"],
        port=os.environ.get("DB_PORT", "5432"),
        dbname=os.environ["DB_NAME"],
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASSWORD"],
        sslmode=os.environ.get("DB_SSLMODE", "require"),
        connect_timeout="5",
    )


def get_conn() -> psycopg.Connection:
    global _conn
    if _conn is None or _conn.closed or _conn.broken:
        _conn = psycopg.connect(conninfo_from_env(), autocommit=True)
    return _conn
