"""Bulk-load validated rows: COPY into a temp stage table, then one set-based upsert.

COPY is the fastest Postgres load path but cannot upsert, so we stage first.
The caller owns the transaction so load + error rows + batch status commit together.
"""
from collections.abc import Iterable, Sequence
from uuid import UUID

import psycopg
from psycopg.pq import TransactionStatus
from psycopg.types.json import Jsonb

from src.ingest.validation import UserRow

_UPSERT = """
INSERT INTO users (user_id, name, email, monthly_income, credit_score, employment_status, age,
                   last_batch_id, updated_at)
SELECT DISTINCT ON (user_id)
       user_id, name, email, monthly_income, credit_score,
       employment_status::employment_status, age, %(batch_id)s, now()
  FROM users_stage
 ORDER BY user_id, row_num DESC            -- last occurrence in the file wins
ON CONFLICT (user_id) DO UPDATE
   SET name = EXCLUDED.name, email = EXCLUDED.email, monthly_income = EXCLUDED.monthly_income,
       credit_score = EXCLUDED.credit_score, employment_status = EXCLUDED.employment_status,
       age = EXCLUDED.age, last_batch_id = EXCLUDED.last_batch_id, updated_at = now()
"""

# Emails whose cluster size can change: the staged ones plus the ones staged users are leaving.
_TOUCHED_EMAILS = """
CREATE TEMP TABLE touched_emails ON COMMIT DROP AS
SELECT email FROM users_stage
UNION
SELECT u.email FROM users u JOIN users_stage s USING (user_id)
"""

_CLUSTER_SIZES = """
UPDATE users u SET identity_cluster_size = c.n
  FROM (SELECT email, count(*) AS n FROM users
         WHERE email IN (SELECT email FROM touched_emails) GROUP BY email) c
 WHERE u.email = c.email AND u.identity_cluster_size IS DISTINCT FROM c.n
"""

_LOAD_LOCK = 727_002  # concurrent batches would each miss the other's uncommitted rows


def load_users(conn: psycopg.Connection, batch_id: UUID, rows: Iterable[tuple[int, UserRow]]) -> int:
    if conn.info.transaction_status == TransactionStatus.IDLE:
        raise RuntimeError("load_users must run inside conn.transaction()")
    conn.execute("SELECT pg_advisory_xact_lock(%s)", (_LOAD_LOCK,))
    conn.execute(
        "CREATE TEMP TABLE users_stage (row_num INT, user_id TEXT, name TEXT, email TEXT,"
        " monthly_income NUMERIC(12,2), credit_score SMALLINT, employment_status TEXT, age SMALLINT)"
        " ON COMMIT DROP"
    )
    with conn.cursor() as cur:
        with cur.copy("COPY users_stage (row_num, user_id, name, email, monthly_income, credit_score,"
                      " employment_status, age) FROM STDIN") as copy:
            for row_num, r in rows:
                copy.write_row((row_num, r.user_id, r.name, r.email, r.monthly_income,
                                r.credit_score, r.employment_status, r.age))
        cur.execute(_TOUCHED_EMAILS)
        cur.execute(_UPSERT, {"batch_id": batch_id})
        upserted = cur.rowcount
        cur.execute(_CLUSTER_SIZES)
    return upserted


def record_errors(conn: psycopg.Connection, batch_id: UUID,
                  errors: Sequence[tuple[int, dict, str]]) -> None:
    if not errors:
        return
    with conn.cursor() as cur, cur.copy(
            "COPY ingest_errors (batch_id, row_num, raw, reason) FROM STDIN") as copy:
        for row_num, raw, reason in errors:
            copy.write_row((batch_id, row_num, Jsonb(raw), reason))
