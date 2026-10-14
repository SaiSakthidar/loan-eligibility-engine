# Plan 1: Foundation and Ingestion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deploy the AWS foundation (VPC, private RDS, SQS with a DLQ, S3, HTTP API, CloudFront UI, n8n on EC2) and a complete, tested CSV ingestion pipeline: presign → S3 → SQS → ingest Lambda → Postgres → signed webhook to n8n.

**Architecture:** Python 3.12 arm64 Lambdas sit in private VPC subnets with no NAT. They reach S3 through a gateway endpoint and n8n over its private IP. Ingestion streams the CSV, validates each row, COPYs the valid rows into a temp table, then upserts into `users` in one transaction. Batch state moves through conditional `UPDATE`s, so SQS redeliveries do nothing. Everything is deployed by one Serverless Framework v4 stack.

**Tech Stack:** Python 3.12, psycopg 3 (COPY), aws-lambda-powertools 3, boto3, pytest, PostgreSQL 16 (Docker locally, RDS 16.15 in AWS), Serverless Framework v4 with serverless-python-requirements, CloudFormation, Docker Compose (n8n), vanilla JS.

**Spec:** `/home/sksai/Desktop/ClickPe/plan.md` (§1–§4, §8, §9, §11 phases 1–2, §12).

**Plan series:** 1 Foundation and ingestion (this plan) → 2 Workflow A (the crawler) → 3 Workflow B (bitmask matching) → 4 Workflow C (notifications and SES) → 5 Operations, UI and docs (S, E, scheduler, live pipeline view, README, video). Each later plan is written after the previous one ships, so it can use what we learned.

## Global Constraints
- **AWS location:** all resources in **ap-southeast-2**, AWS profile **`clickpe`**. Never create Regional resources in another Region. CloudFront is global, and that's allowed.
- **Runtime:** Lambdas use **`python3.12`** on **`arm64`**. Locally, Python is 3.12.3 (`/usr/bin/python3.12`).
- **Database:** PostgreSQL **16**; RDS `EngineVersion: "16.15"`, `db.t4g.micro`.
- **No NAT Gateway.** Lambdas may call only S3 (via the gateway endpoint), RDS, and n8n's private IP. No other AWS API calls at runtime.
- **Secrets:** never in the repo. Lambdas get them as deploy-time environment variables from `${ssm:/clickpe/<stage>/...}`, RDS through `{{resolve:ssm-secure:...}}`, and the EC2 instance reads SSM at boot.
- **Never log PII** (names, emails, incomes, rows, or DB error details that may contain row values). Log IDs, counts, error types and SQLSTATEs only.
- **Batch state changes are conditional `UPDATE … WHERE status = …` statements.** Every handler must be safe to run twice.
- **Infrastructure as code is Serverless Framework v4 only.** No Terraform, no hand-made console resources (except the manual spikes in Task 15).
- **The webhook signature format** is `X-Timestamp: <unix seconds>` and `X-Signature: hex(HMAC-SHA256(secret, "<timestamp>." + raw_body))`. Plan 3's n8n verifier depends on this exact format.
- **Batch status values:** `pending | processing | ingested | matching | matched | notified | failed`.
- **Employment values:** `salaried | self_employed | business | unemployed | student`.

## Review Focus
Inputs the spec implies but doesn't spell out, most likely first. Each one has a pinning test in the task that owns the code.
1. **Indian number formats in income** (`"1,25,000"`, `"₹85,000"`) must be accepted as 125000 and 85000. *Pinned in Task 3.*
2. **Headers with different case or spacing, and extra columns** (`" User_ID"`, `"Credit_Score "`, an extra `city` column) must be accepted. *Pinned in Task 3 and Task 8.*
3. **Quoted fields with embedded commas or newlines** (`"Iyer, Shaurya"`) must parse as one field. *Pinned in Task 4.*
4. **A non-UTF-8 file (an Excel cp1252 export) or a malformed CSV** (a field over the csv size limit) must mark the batch `failed` with a clear reason, not retry into the DLQ. *Pinned in Task 8.*
5. **Re-uploading a file that previously failed** must reuse the batch, clear the old `ingest_errors`, and ingest cleanly. *Pinned in Task 5 and Task 8.*

## File Structure
```
pyproject.toml                 pytest/ruff config
requirements.txt               Lambda runtime deps (psycopg, powertools)
requirements-dev.txt           + pytest, boto3, cfn-lint, ruff
docker-compose.test.yml        local Postgres 16 for tests (port 55432)
Makefile                       venv/test/infra/deploy targets
package.json                   serverless v4 + serverless-python-requirements
serverless.yml                 functions, provider, includes resources/*.yml
resources/
  vpc.yml                      VPC, subnets, IGW, routes, S3 gateway endpoint
  security-groups.yml          Lambda / n8n / DB security groups
  rds.yml                      subnet group + Postgres instance
  storage.yml                  uploads bucket, artifacts bucket, UI bucket + CloudFront OAC
  sqs.yml                      ingest queue, DLQ, queue policy
  ec2-n8n.yml                  n8n role/profile/instance + UserData
  alarms.yml                   SNS alerts topic + DLQ alarm
  outputs.yml                  stack outputs used by the Makefile
scripts/
  bootstrap_secrets.sh         create SSM SecureStrings once
  synth.py                     synthetic CSV generator
db/migrations/001_ingestion.sql
src/common/db.py               lazy reusable connection
src/common/migrations.py       versioned migration runner
src/common/batches.py          upload_batches repository (state machine)
src/common/webhook.py          HMAC signing + POST with retries
src/common/http.py             API Gateway JSON helpers
src/ingest/validation.py       row validation/normalization
src/ingest/stream.py           hashing CSV reader
src/ingest/loader.py           COPY → stage → upsert users; ingest_errors
src/ingest/service.py          ingest_object orchestration
src/handlers/{migrate,ingest,presign,status}.py   thin Lambda entry points
n8n/docker-compose.yml, n8n/.env.example
ui/index.html, ui/app.js       upload page (config.js generated)
tests/...                      mirrors src/
```

---

### Task 1: Project scaffolding and a local test database

**Files:**
- Create: `pyproject.toml`, `requirements.txt`, `requirements-dev.txt`, `docker-compose.test.yml`, `Makefile`, `tests/__init__.py`, `tests/conftest.py`, `tests/test_smoke.py`

**Interfaces:**
- Produces: `make venv`, `make test-db-up`, `make test`, `make test-unit`, `make lint`. The `admin_url` pytest fixture (str), and the `db` marker auto-applied to DB tests.

- [ ] **Step 1: Create the config files**

`pyproject.toml`:
```toml
[project]
name = "loan-eligibility-engine"
version = "0.1.0"
requires-python = ">=3.12"

[tool.pytest.ini_options]
testpaths = ["tests"]
pythonpath = ["."]
markers = ["db: needs the local Postgres from `make test-db-up`"]
addopts = "-ra"

[tool.ruff]
line-length = 100
target-version = "py312"
```

`requirements.txt`:
```
psycopg[binary]>=3.2,<3.3
aws-lambda-powertools>=3.0,<4
```

`requirements-dev.txt`:
```
-r requirements.txt
pytest>=8,<9
boto3>=1.35
cfn-lint>=1.0
ruff>=0.6
```

`docker-compose.test.yml`:
```yaml
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: test
      POSTGRES_PASSWORD: test
      POSTGRES_DB: postgres
    ports: ["55432:5432"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U test"]
      interval: 2s
      retries: 15
```

`Makefile` (recipe lines are indented with a TAB):
```make
STAGE ?= dev
PROFILE ?= clickpe
REGION ?= ap-southeast-2
VENV ?= .venv
PY := $(VENV)/bin/python
TEST_ADMIN_URL ?= postgresql://test:test@localhost:55432/postgres

.PHONY: venv test test-unit test-db-up test-db-down lint

venv:
	python3.12 -m venv $(VENV) && $(VENV)/bin/pip install -q -r requirements-dev.txt

test-db-up:
	docker compose -f docker-compose.test.yml up -d --wait

test-db-down:
	docker compose -f docker-compose.test.yml down -v

test: test-db-up
	TEST_ADMIN_URL=$(TEST_ADMIN_URL) $(PY) -m pytest

test-unit:
	$(PY) -m pytest -m "not db"

lint:
	$(VENV)/bin/ruff check src scripts tests
```

- [ ] **Step 2: Write the smoke test**

`tests/__init__.py`: empty file.

`tests/conftest.py`:
```python
import os

import pytest

ADMIN_URL = os.environ.get("TEST_ADMIN_URL", "postgresql://test:test@localhost:55432/postgres")


@pytest.fixture(scope="session")
def admin_url() -> str:
    return ADMIN_URL
```

`tests/test_smoke.py`:
```python
import psycopg
import pytest


@pytest.mark.db
def test_local_postgres_is_reachable(admin_url):
    with psycopg.connect(admin_url) as conn:
        assert conn.execute("SELECT 1").fetchone() == (1,)
```

- [ ] **Step 3: Create the venv and run the test before the DB is up, to see it fail**

Run: `make venv && .venv/bin/python -m pytest tests/test_smoke.py -v`
Expected: FAIL with `psycopg.OperationalError` (connection refused on port 55432).

- [ ] **Step 4: Start Postgres and run the test again**

Run: `make test`
Expected: `1 passed`.

- [ ] **Step 5: Commit**

```bash
git add pyproject.toml requirements.txt requirements-dev.txt docker-compose.test.yml Makefile tests/
git commit -m "chore: python project scaffolding and local test postgres"
```

---

### Task 2: Database connection, migration runner, and the ingestion schema

**Files:**
- Create: `src/__init__.py`, `src/common/__init__.py`, `src/common/db.py`, `src/common/migrations.py`, `db/migrations/001_ingestion.sql`, `src/handlers/__init__.py`, `src/handlers/migrate.py`, `tests/common/__init__.py`, `tests/common/test_migrations.py`
- Modify: `tests/conftest.py` (full replacement below)

**Interfaces:**
- Produces:
  - `src.common.db.get_conn() -> psycopg.Connection` (autocommit, reused), and `conninfo_from_env() -> str`. It reads `DATABASE_URL`, or `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_SSLMODE`.
  - `src.common.migrations.apply_migrations(conn, migrations_dir=MIGRATIONS_DIR) -> list[str]`, which returns the versions applied.
  - Tables `upload_batches`, `ingest_errors`, `users`, and enums `batch_status` and `employment_status`.
  - Pytest fixtures `migrated_db_url` (session) and `conn` (per test; truncates every table).

- [ ] **Step 1: Write the failing tests**

Replace `tests/conftest.py` with:
```python
import os
from collections.abc import Iterator

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import make_conninfo

from src.common.migrations import apply_migrations

ADMIN_URL = os.environ.get("TEST_ADMIN_URL", "postgresql://test:test@localhost:55432/postgres")
TEST_DB = "loans_test"
DB_FIXTURES = {"conn", "migrated_db_url", "admin_url"}


def pytest_collection_modifyitems(items):
    for item in items:
        if DB_FIXTURES & set(getattr(item, "fixturenames", ())):
            item.add_marker(pytest.mark.db)


@pytest.fixture(scope="session")
def admin_url() -> str:
    return ADMIN_URL


@pytest.fixture(scope="session")
def migrated_db_url() -> str:
    with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
        admin.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(TEST_DB)))
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(TEST_DB)))
    url = make_conninfo(ADMIN_URL, dbname=TEST_DB)
    with psycopg.connect(url, autocommit=True) as conn:
        apply_migrations(conn)
    return url


@pytest.fixture
def conn(migrated_db_url) -> Iterator[psycopg.Connection]:
    with psycopg.connect(migrated_db_url, autocommit=True) as c:
        tables = [
            r[0]
            for r in c.execute(
                "SELECT tablename FROM pg_tables "
                "WHERE schemaname = 'public' AND tablename <> 'schema_migrations'"
            )
        ]
        if tables:
            c.execute(
                sql.SQL("TRUNCATE {} RESTART IDENTITY CASCADE").format(
                    sql.SQL(", ").join(map(sql.Identifier, tables))
                )
            )
        yield c
```

`tests/common/__init__.py`: empty file.

`tests/common/test_migrations.py`:
```python
from src.common.migrations import apply_migrations


def test_ingestion_tables_exist(conn):
    tables = {r[0] for r in conn.execute("SELECT tablename FROM pg_tables WHERE schemaname='public'")}
    assert {"schema_migrations", "upload_batches", "ingest_errors", "users"} <= tables


def test_reapplying_is_a_no_op(conn):
    assert apply_migrations(conn) == []


def test_migrations_apply_in_filename_order(conn, tmp_path):
    (tmp_path / "002_fill.sql").write_text("INSERT INTO mig_probe VALUES (1);")
    (tmp_path / "001_create.sql").write_text("CREATE TABLE mig_probe (id int);")
    try:
        assert apply_migrations(conn, tmp_path) == ["001_create", "002_fill"]
        assert conn.execute("SELECT id FROM mig_probe").fetchall() == [(1,)]
    finally:
        conn.execute("DROP TABLE IF EXISTS mig_probe")
        conn.execute("DELETE FROM schema_migrations WHERE version IN ('001_create','002_fill')")


def test_users_constraints_reject_out_of_range_credit(conn):
    import psycopg
    import pytest

    conn.execute(
        "INSERT INTO upload_batches (batch_id, filename, size_bytes, s3_key, file_sha256) "
        "VALUES ('00000000-0000-4000-8000-000000000001', 'a.csv', 1, 'uploads/x.csv', repeat('a', 64))"
    )
    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "INSERT INTO users (user_id, email, monthly_income, credit_score, employment_status, age, last_batch_id) "
            "VALUES ('u1', 'a@b.co', 1000, 950, 'salaried', 30, '00000000-0000-4000-8000-000000000001')"
        )
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `make test`
Expected: ERROR during collection, `ModuleNotFoundError: No module named 'src'`.

- [ ] **Step 3: Implement the connection helper, the runner and the schema**

`src/__init__.py`, `src/common/__init__.py`, `src/handlers/__init__.py`: empty files.

`src/common/db.py`:
```python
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
```

`src/common/migrations.py`:
```python
"""Apply versioned SQL migrations (db/migrations/NNN_name.sql) exactly once, in order."""
from pathlib import Path

import psycopg

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "db" / "migrations"
_LOCK_KEY = 727_001  # serializes concurrent migrate invocations


def apply_migrations(conn: psycopg.Connection, migrations_dir: Path = MIGRATIONS_DIR) -> list[str]:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        " version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())"
    )
    applied_now: list[str] = []
    with conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (_LOCK_KEY,))
        done = {r[0] for r in conn.execute("SELECT version FROM schema_migrations")}
        for path in sorted(migrations_dir.glob("*.sql")):
            if path.stem in done:
                continue
            conn.execute(path.read_text())  # no params → multiple statements allowed
            conn.execute("INSERT INTO schema_migrations (version) VALUES (%s)", (path.stem,))
            applied_now.append(path.stem)
    return applied_now
```

`db/migrations/001_ingestion.sql`:
```sql
CREATE TYPE batch_status AS ENUM
  ('pending', 'processing', 'ingested', 'matching', 'matched', 'notified', 'failed');
CREATE TYPE employment_status AS ENUM
  ('salaried', 'self_employed', 'business', 'unemployed', 'student');

CREATE TABLE upload_batches (
  batch_id        UUID PRIMARY KEY,
  filename        TEXT NOT NULL,
  size_bytes      BIGINT NOT NULL CHECK (size_bytes > 0),
  s3_key          TEXT NOT NULL UNIQUE,
  file_sha256     CHAR(64) NOT NULL UNIQUE,
  status          batch_status NOT NULL DEFAULT 'pending',
  rows_total      INT,
  rows_valid      INT,
  rows_rejected   INT,
  error           TEXT,
  webhook_sent_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Workflow S sweeps batches whose webhook never reached n8n.
CREATE INDEX upload_batches_webhook_pending ON upload_batches (updated_at)
  WHERE status = 'ingested' AND webhook_sent_at IS NULL;

CREATE TABLE ingest_errors (
  batch_id UUID NOT NULL REFERENCES upload_batches ON DELETE CASCADE,
  row_num  INT  NOT NULL,
  raw      JSONB NOT NULL,
  reason   TEXT NOT NULL,
  PRIMARY KEY (batch_id, row_num)
);

CREATE TABLE users (
  user_id               TEXT PRIMARY KEY,
  name                  TEXT,
  email                 TEXT NOT NULL,
  monthly_income        NUMERIC(12,2) NOT NULL CHECK (monthly_income > 0),
  credit_score          SMALLINT NOT NULL CHECK (credit_score BETWEEN 300 AND 900),
  employment_status     employment_status NOT NULL,
  age                   SMALLINT NOT NULL CHECK (age BETWEEN 18 AND 100),
  identity_cluster_size INT NOT NULL DEFAULT 1,   -- user_ids sharing this email
  last_batch_id         UUID NOT NULL REFERENCES upload_batches,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX users_last_batch ON users (last_batch_id);
CREATE INDEX users_email ON users (email);
```

`src/handlers/migrate.py`:
```python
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
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: `5 passed` (the smoke test plus 4).

- [ ] **Step 5: Commit**

```bash
git add src db tests
git commit -m "feat: migration runner and ingestion schema"
```

---

### Task 3: Row validation and normalization

**Files:**
- Create: `src/ingest/__init__.py`, `src/ingest/validation.py`, `tests/ingest/__init__.py`, `tests/ingest/test_validation.py`

**Interfaces:**
- Produces:
  - `REQUIRED_COLUMNS: tuple[str, ...]`.
  - `missing_columns(fieldnames: Sequence[str] | None) -> list[str]`.
  - `normalize_employment(raw: str) -> str | None`.
  - `validate_row(raw: Mapping[str | None, str | None]) -> UserRow`, which raises `RowError(reason)`.
  - `UserRow(user_id: str, name: str | None, email: str, monthly_income: Decimal, credit_score: int, employment_status: str, age: int)`.

- [ ] **Step 1: Write the failing tests**

`tests/ingest/__init__.py`: empty file.

`tests/ingest/test_validation.py`:
```python
from decimal import Decimal

import pytest

from src.ingest.validation import RowError, missing_columns, normalize_employment, validate_row

GOOD = {
    "user_id": "b35de23e-755f-4c6a-81d8-f7dd99ce53ef",
    "name": "Dhruv Iyengar",
    "email": "Dhruv.Iyengar@Example.com",
    "monthly_income": "131000",
    "credit_score": "725",
    "employment_status": "Self-Employed",
    "age": "37",
}


def test_valid_row_from_sample_csv_is_normalized():
    row = validate_row(GOOD)
    assert row.user_id == GOOD["user_id"]
    assert row.email == "dhruv.iyengar@example.com"
    assert row.monthly_income == Decimal("131000.00")
    assert (row.credit_score, row.employment_status, row.age) == (725, "self_employed", 37)


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("Salaried", "salaried"), ("SALARIED", "salaried"), ("Self-Employed", "self_employed"),
        ("self employed", "self_employed"), ("SELF_EMPLOYED", "self_employed"),
        ("SelfEmployed", "self_employed"), ("Business", "business"), ("business owner", "business"),
        ("Unemployed", "unemployed"), ("Student", "student"), ("Retired", None), ("", None),
    ],
)
def test_employment_aliases(raw, expected):
    assert normalize_employment(raw) == expected


@pytest.mark.parametrize("income, expected", [("1,25,000", "125000.00"), ("₹85,000", "85000.00"),
                                               (" 40000.5 ", "40000.50")])
def test_indian_number_formats_are_accepted(income, expected):  # Review Focus #1
    assert validate_row({**GOOD, "monthly_income": income}).monthly_income == Decimal(expected)


def test_header_case_whitespace_and_extra_columns_are_tolerated():  # Review Focus #2
    raw = {f"  {k.upper()} ": v for k, v in GOOD.items()} | {"city": "Pune", None: ["overflow"]}
    assert validate_row(raw).user_id == GOOD["user_id"]


@pytest.mark.parametrize(
    "field, value, reason",
    [
        ("user_id", "  ", "missing user_id"),
        ("user_id", "x" * 65, "user_id longer than 64 characters"),
        ("email", "not-an-email", "invalid email"),
        ("monthly_income", "abc", "monthly_income is not a number"),
        ("monthly_income", "0", "monthly_income out of range (0, 10,000,000]"),
        ("monthly_income", "10000001", "monthly_income out of range (0, 10,000,000]"),
        ("monthly_income", "NaN", "monthly_income out of range (0, 10,000,000]"),
        ("credit_score", "1000", "credit_score out of range [300, 900]"),
        ("credit_score", "7.5", "credit_score is not an integer"),
        ("age", "17", "age out of range [18, 100]"),
        ("age", "abc", "age is not an integer"),
        ("employment_status", "Retired", "unknown employment_status 'Retired'"),
    ],
)
def test_invalid_rows_raise_with_reason(field, value, reason):
    with pytest.raises(RowError) as exc:
        validate_row({**GOOD, field: value})
    assert str(exc.value) == reason


def test_blank_name_becomes_none_and_long_name_is_truncated():
    assert validate_row({**GOOD, "name": "  "}).name is None
    assert len(validate_row({**GOOD, "name": "n" * 300}).name) == 200


def test_missing_columns_reports_required_only():
    assert missing_columns(["user_id", "name", "email"]) == [
        "monthly_income", "credit_score", "employment_status", "age"]
    assert missing_columns([" User_ID", "EMAIL", "monthly_income", "credit_score",
                            "employment_status", "age"]) == []
    assert missing_columns(None) == list(
        ("user_id", "email", "monthly_income", "credit_score", "employment_status", "age"))
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `.venv/bin/python -m pytest tests/ingest/test_validation.py -v`
Expected: FAIL, `ModuleNotFoundError: No module named 'src.ingest'`.

- [ ] **Step 3: Implement**

`src/ingest/__init__.py`: empty file.

`src/ingest/validation.py`:
```python
"""Validate and normalize one CSV row into a UserRow.

The rules mirror the users-table CHECK constraints, so a row that passes here
cannot be rejected by the database.
"""
from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

REQUIRED_COLUMNS = ("user_id", "email", "monthly_income", "credit_score", "employment_status", "age")
MAX_INCOME = Decimal("10000000")
MAX_USER_ID = 64
MAX_NAME = 200
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_EMPLOYMENT_ALIASES = {
    "salaried": "salaried",
    "salaried employee": "salaried",
    "self employed": "self_employed",
    "selfemployed": "self_employed",
    "self employed professional": "self_employed",
    "business": "business",
    "business owner": "business",
    "unemployed": "unemployed",
    "student": "student",
}


class RowError(ValueError):
    """A row that cannot be ingested; str(error) is the stored reason."""


@dataclass(frozen=True, slots=True)
class UserRow:
    user_id: str
    name: str | None
    email: str
    monthly_income: Decimal
    credit_score: int
    employment_status: str
    age: int


def missing_columns(fieldnames: Sequence[str] | None) -> list[str]:
    present = {f.strip().lower() for f in (fieldnames or []) if f}
    return [c for c in REQUIRED_COLUMNS if c not in present]


def normalize_employment(raw: str) -> str | None:
    key = re.sub(r"[\s_\-]+", " ", raw.strip().lower())
    return _EMPLOYMENT_ALIASES.get(key) or _EMPLOYMENT_ALIASES.get(key.replace(" ", ""))


def validate_row(raw: Mapping[str | None, str | None]) -> UserRow:
    row = {k.strip().lower(): (v or "").strip() for k, v in raw.items() if isinstance(k, str)}

    user_id = row.get("user_id", "")
    if not user_id:
        raise RowError("missing user_id")
    if len(user_id) > MAX_USER_ID:
        raise RowError(f"user_id longer than {MAX_USER_ID} characters")

    email = row.get("email", "").lower()
    if not _EMAIL_RE.match(email):
        raise RowError("invalid email")

    income = _parse_income(row.get("monthly_income", ""))
    credit = _parse_int(row.get("credit_score", ""), "credit_score", 300, 900)
    age = _parse_int(row.get("age", ""), "age", 18, 100)

    raw_employment = row.get("employment_status", "")
    employment = normalize_employment(raw_employment)
    if employment is None:
        raise RowError(f"unknown employment_status '{raw_employment}'")

    name = row.get("name") or None
    return UserRow(user_id, name[:MAX_NAME] if name else None, email, income, credit, employment, age)


def _parse_income(value: str) -> Decimal:
    cleaned = value.replace(",", "").replace("₹", "").strip()
    try:
        income = Decimal(cleaned)
    except InvalidOperation:
        raise RowError("monthly_income is not a number") from None
    if not income.is_finite() or income <= 0 or income > MAX_INCOME:
        raise RowError("monthly_income out of range (0, 10,000,000]")
    return income.quantize(Decimal("0.01"))


def _parse_int(value: str, field: str, lo: int, hi: int) -> int:
    try:
        n = int(value)
    except ValueError:
        raise RowError(f"{field} is not an integer") from None
    if not lo <= n <= hi:
        raise RowError(f"{field} out of range [{lo}, {hi}]")
    return n
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `.venv/bin/python -m pytest tests/ingest/test_validation.py -v`
Expected: all pass (31 tests).

- [ ] **Step 5: Commit**

```bash
git add src/ingest tests/ingest
git commit -m "feat: csv row validation with indian number formats and employment aliases"
```

---

### Task 4: A CSV reader that hashes while streaming

**Files:**
- Create: `src/ingest/stream.py`, `tests/ingest/test_stream.py`

**Interfaces:**
- Produces: `HashingReader(raw)`, which wraps any object with `.read(n) -> bytes` (for example a botocore `StreamingBody`) and has `.hexdigest() -> str`; and `open_csv(reader: HashingReader) -> csv.DictReader`, which decodes UTF-8 and strips a BOM. The digest covers every byte once the DictReader is exhausted.

- [ ] **Step 1: Write the failing tests**

`tests/ingest/test_stream.py`:
```python
import hashlib
import io

from src.ingest.stream import HashingReader, open_csv


class TrickleBody:
    """Mimics a network body that returns at most 7 bytes per read."""

    def __init__(self, data: bytes):
        self._buf = io.BytesIO(data)

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(min(n, 7) if n and n > 0 else 7)


def test_digest_covers_every_byte_and_rows_parse():
    data = "user_id,name\r\nu1,Asha\r\nu2,Ravi\r\n".encode()
    reader = HashingReader(TrickleBody(data))
    rows = list(open_csv(reader))
    assert [r["user_id"] for r in rows] == ["u1", "u2"]
    assert reader.hexdigest() == hashlib.sha256(data).hexdigest()


def test_utf8_bom_is_stripped_from_header():
    data = "﻿user_id,name\nu1,Asha\n".encode()
    assert open_csv(HashingReader(io.BytesIO(data))).fieldnames == ["user_id", "name"]


def test_quoted_fields_with_commas_and_newlines():  # Review Focus #3
    data = b'user_id,name\nu1,"Iyer, Shaurya"\nu2,"line one\nline two"\n'
    rows = list(open_csv(HashingReader(io.BytesIO(data))))
    assert rows[0]["name"] == "Iyer, Shaurya"
    assert rows[1]["name"] == "line one\nline two"
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `.venv/bin/python -m pytest tests/ingest/test_stream.py -v`
Expected: FAIL, `ModuleNotFoundError: No module named 'src.ingest.stream'`.

- [ ] **Step 3: Implement**

`src/ingest/stream.py`:
```python
"""Read a binary stream as CSV text while hashing every byte (constant memory)."""
import csv
import hashlib
import io


class HashingReader(io.RawIOBase):
    def __init__(self, raw):
        self._raw = raw
        self._sha = hashlib.sha256()

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        data = self._raw.read(len(buffer))
        n = len(data)
        buffer[:n] = data
        self._sha.update(data)
        return n

    def hexdigest(self) -> str:
        return self._sha.hexdigest()


def open_csv(reader: HashingReader) -> csv.DictReader:
    text = io.TextIOWrapper(io.BufferedReader(reader, buffer_size=1 << 20),
                            encoding="utf-8-sig", newline="")
    return csv.DictReader(text)
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `.venv/bin/python -m pytest tests/ingest/test_stream.py -v`
Expected: `3 passed`.

- [ ] **Step 5: Commit**

```bash
git add src/ingest/stream.py tests/ingest/test_stream.py
git commit -m "feat: hashing streaming csv reader"
```

---

### Task 5: The batch state machine repository

**Files:**
- Create: `src/common/batches.py`, `tests/common/test_batches.py`

**Interfaces:**
- Consumes: the `conn` fixture and the `upload_batches` table (Task 2).
- Produces:
  - `Batch` dataclass with fields `batch_id: UUID, filename, size_bytes, s3_key, file_sha256, status, rows_total, rows_valid, rows_rejected, error, webhook_sent_at, created_at, updated_at`.
  - `s3_key_for(batch_id) -> str`.
  - `create_or_get(conn, *, filename, size_bytes, file_sha256) -> tuple[Batch, bool]`, where the bool means *needs upload*.
  - `get(conn, batch_id) -> Batch | None`.
  - `claim_for_processing(conn, batch_id) -> bool`.
  - `mark_ingested(conn, batch_id, *, total, valid, rejected) -> bool`.
  - `mark_failed(conn, batch_id, reason) -> bool`.
  - `mark_webhook_sent(conn, batch_id) -> None`.

- [ ] **Step 1: Write the failing tests**

`tests/common/test_batches.py`:
```python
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
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `make test`
Expected: FAIL, `ImportError: cannot import name 'batches'`.

- [ ] **Step 3: Implement**

`src/common/batches.py`:
```python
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
    """Return (batch, needs_upload). A failed upload of the same file is reset and reused."""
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
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: all pass (8 new tests).

- [ ] **Step 5: Commit**

```bash
git add src/common/batches.py tests/common/test_batches.py
git commit -m "feat: upload batch state machine with conditional transitions"
```

---

### Task 6: User loader (COPY into a stage table, then upsert) and rejected-row storage

**Files:**
- Create: `src/ingest/loader.py`, `tests/ingest/test_loader.py`

**Interfaces:**
- Consumes: `UserRow` (Task 3) and `batches.create_or_get` (Task 5).
- Produces:
  - `load_users(conn, batch_id, rows: Iterable[tuple[int, UserRow]]) -> int`, which returns the upserted count. It **must** run inside `conn.transaction()`.
  - `record_errors(conn, batch_id, errors: Sequence[tuple[int, dict, str]]) -> None`.

- [ ] **Step 1: Write the failing tests**

`tests/ingest/test_loader.py`:
```python
from decimal import Decimal

import pytest

from src.common import batches
from src.ingest.loader import load_users, record_errors
from src.ingest.validation import UserRow


def user(uid, email="a@example.com", income="50000", score=720, emp="salaried", age=30, name="A"):
    return UserRow(uid, name, email, Decimal(income), score, emp, age)


def make_batch(conn, sha="b" * 64):
    return batches.create_or_get(conn, filename="u.csv", size_bytes=1, file_sha256=sha)[0].batch_id


def test_load_upserts_rows_and_tags_batch(conn):
    bid = make_batch(conn)
    with conn.transaction():
        n = load_users(conn, bid, [(2, user("u1")), (3, user("u2", email="b@example.com"))])
    assert n == 2
    assert conn.execute("SELECT count(*) FROM users WHERE last_batch_id=%s", (bid,)).fetchone() == (2,)


def test_duplicate_user_id_in_file_keeps_last_row(conn):
    bid = make_batch(conn)
    with conn.transaction():
        load_users(conn, bid, [(2, user("u1", income="10000")), (3, user("u1", income="99000"))])
    assert conn.execute("SELECT monthly_income FROM users WHERE user_id='u1'").fetchone() == (Decimal("99000.00"),)


def test_reload_in_new_batch_updates_existing_user(conn):
    b1, b2 = make_batch(conn, "c" * 64), make_batch(conn, "d" * 64)
    with conn.transaction():
        load_users(conn, b1, [(2, user("u1", score=650))])
    with conn.transaction():
        load_users(conn, b2, [(2, user("u1", score=800))])
    assert conn.execute("SELECT credit_score, last_batch_id FROM users").fetchone() == (800, b2)


def test_identity_cluster_size_counts_shared_emails(conn):
    bid = make_batch(conn)
    with conn.transaction():
        load_users(conn, bid, [(2, user("u1", email="x@example.com")), (3, user("u2", email="x@example.com")),
                               (4, user("u3", email="y@example.com"))])
    sizes = dict(conn.execute("SELECT user_id, identity_cluster_size FROM users").fetchall())
    assert sizes == {"u1": 2, "u2": 2, "u3": 1}


def test_record_errors_stores_raw_and_reason(conn):
    bid = make_batch(conn)
    record_errors(conn, bid, [(5, {"user_id": "u9", "age": "abc"}, "age is not an integer")])
    assert conn.execute("SELECT row_num, raw->>'age', reason FROM ingest_errors").fetchone() == (
        5, "abc", "age is not an integer")


def test_load_outside_transaction_is_rejected(conn):
    with pytest.raises(RuntimeError, match="inside conn.transaction"):
        load_users(conn, make_batch(conn), [])
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `make test`
Expected: FAIL, `ModuleNotFoundError: No module named 'src.ingest.loader'`.

- [ ] **Step 3: Implement**

`src/ingest/loader.py`:
```python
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

_CLUSTER_SIZES = """
UPDATE users u SET identity_cluster_size = c.n
  FROM (SELECT email, count(*) AS n FROM users
         WHERE email IN (SELECT email FROM users_stage) GROUP BY email) c
 WHERE u.email = c.email AND u.identity_cluster_size IS DISTINCT FROM c.n
"""


def load_users(conn: psycopg.Connection, batch_id: UUID, rows: Iterable[tuple[int, UserRow]]) -> int:
    if conn.info.transaction_status == TransactionStatus.IDLE:
        raise RuntimeError("load_users must run inside conn.transaction()")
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
        cur.execute(_UPSERT, {"batch_id": batch_id})
        upserted = cur.rowcount
        cur.execute(_CLUSTER_SIZES)
    return upserted


def record_errors(conn: psycopg.Connection, batch_id: UUID,
                  errors: Sequence[tuple[int, dict, str]]) -> None:
    if not errors:
        return
    with conn.cursor() as cur:
        with cur.copy("COPY ingest_errors (batch_id, row_num, raw, reason) FROM STDIN") as copy:
            for row_num, raw, reason in errors:
                copy.write_row((batch_id, row_num, Jsonb(raw), reason))
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: all pass (6 new tests).

- [ ] **Step 5: Commit**

```bash
git add src/ingest/loader.py tests/ingest/test_loader.py
git commit -m "feat: copy-staged user upsert with identity cluster sizes"
```

---

### Task 7: HMAC-signed webhook client

**Files:**
- Create: `src/common/webhook.py`, `tests/common/test_webhook.py`

**Interfaces:**
- Produces:
  - `sign(secret: str, timestamp: str, body: bytes) -> str`.
  - `post_signed(url, secret, payload: dict, *, timeout=5.0, attempts=3, backoff=1.0, sleep=time.sleep, now=time.time) -> bool`.
  - The constants `SIGNATURE_HEADER = "X-Signature"` and `TIMESTAMP_HEADER = "X-Timestamp"`.
  - The body is compact JSON with sorted keys. The signature is `hex(HMAC-SHA256(secret, f"{timestamp}." + body))`.

- [ ] **Step 1: Write the failing tests**

`tests/common/test_webhook.py`:
```python
import hashlib
import hmac
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from src.common.webhook import post_signed, sign

SECRET = "s3cret"


@pytest.fixture
def server():
    """Local HTTP server; `responses` is a list of status codes to return in order."""
    state = {"responses": [200], "received": []}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            state["received"].append((dict(self.headers), body))
            code = state["responses"].pop(0) if len(state["responses"]) > 1 else state["responses"][0]
            self.send_response(code)
            self.end_headers()

        def log_message(self, *args):
            pass

    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    state["url"] = f"http://127.0.0.1:{httpd.server_port}/webhook/match"
    yield state
    httpd.shutdown()


def test_sign_matches_documented_format():
    expected = hmac.new(b"k", b"1700000000.{}", hashlib.sha256).hexdigest()
    assert sign("k", "1700000000", b"{}") == expected


def test_success_sends_verifiable_signature(server):
    assert post_signed(server["url"], SECRET, {"batch_id": "b1"}, now=lambda: 1700000000)
    headers, body = server["received"][0]
    assert json.loads(body) == {"batch_id": "b1"}
    assert headers["X-Timestamp"] == "1700000000"
    assert headers["X-Signature"] == sign(SECRET, "1700000000", body)


def test_server_error_is_retried_then_succeeds(server):
    server["responses"] = [500, 200]
    sleeps = []
    assert post_signed(server["url"], SECRET, {"batch_id": "b1"}, sleep=sleeps.append)
    assert len(server["received"]) == 2 and sleeps == [1.0]


def test_client_error_is_not_retried(server):
    server["responses"] = [401]
    assert post_signed(server["url"], SECRET, {"batch_id": "b1"}, sleep=lambda s: None) is False
    assert len(server["received"]) == 1


def test_unreachable_host_gives_up_after_attempts():
    sleeps = []
    assert post_signed("http://127.0.0.1:9/none", SECRET, {}, timeout=0.5, sleep=sleeps.append) is False
    assert sleeps == [1.0, 2.0]
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `.venv/bin/python -m pytest tests/common/test_webhook.py -v`
Expected: FAIL, `ModuleNotFoundError: No module named 'src.common.webhook'`.

- [ ] **Step 3: Implement**

`src/common/webhook.py`:
```python
"""POST a JSON payload signed with HMAC-SHA256 over "<timestamp>.<body>".

The n8n Workflow B verifier recomputes the same signature and rejects
timestamps older than 5 minutes (replay protection).
"""
import hashlib
import hmac
import json
import time
import urllib.error
import urllib.request
from collections.abc import Callable

SIGNATURE_HEADER = "X-Signature"
TIMESTAMP_HEADER = "X-Timestamp"


def sign(secret: str, timestamp: str, body: bytes) -> str:
    return hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()


def post_signed(url: str, secret: str, payload: dict, *, timeout: float = 5.0, attempts: int = 3,
                backoff: float = 1.0, sleep: Callable[[float], None] = time.sleep,
                now: Callable[[], float] = time.time) -> bool:
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
    for attempt in range(1, attempts + 1):
        timestamp = str(int(now()))
        request = urllib.request.Request(
            url, data=body, method="POST",
            headers={"Content-Type": "application/json", TIMESTAMP_HEADER: timestamp,
                     SIGNATURE_HEADER: sign(secret, timestamp, body)},
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                if 200 <= response.status < 300:
                    return True
        except urllib.error.HTTPError as exc:
            if 400 <= exc.code < 500:
                return False  # bad signature / unknown path: retrying cannot help
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        if attempt < attempts:
            sleep(backoff * 2 ** (attempt - 1))
    return False
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `.venv/bin/python -m pytest tests/common/test_webhook.py -v`
Expected: `5 passed`.

- [ ] **Step 5: Commit**

```bash
git add src/common/webhook.py tests/common/test_webhook.py
git commit -m "feat: hmac-signed webhook client with bounded retries"
```

---

### Task 8: Ingest orchestration and the SQS Lambda handler

**Files:**
- Create: `src/ingest/service.py`, `src/handlers/ingest.py`, `tests/ingest/test_service.py`, `tests/handlers/__init__.py`, `tests/handlers/test_ingest_handler.py`

**Interfaces:**
- Consumes: `batches.*` (Task 5), `HashingReader` and `open_csv` (Task 4), `validate_row`, `missing_columns` and `RowError` (Task 3), `load_users` and `record_errors` (Task 6), `post_signed` (Task 7).
- Produces:
  - `IngestSettings(webhook_url: str | None, webhook_secret: str | None, max_rows: int = 5_000_000, max_error_rows: int = 1000)`.
  - `batch_id_from_key(key: str) -> UUID | None`.
  - `ingest_object(conn, s3, bucket, key, settings) -> str`, returning one of `ignored | skipped | failed | notified | deferred`.
  - `src.handlers.ingest.handler(event, context) -> {"batchItemFailures": [...]}`.
  - `src.handlers.ingest.s3_objects(body: dict) -> list[tuple[str, str]]`.

- [ ] **Step 1: Write the failing service tests**

`tests/ingest/test_service.py`:
```python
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
    data = (" User_ID,NAME,Email,Monthly_Income,Credit_Score ,employment_status,age,city\n"
            "u1,Asha,a@example.com,50000,720,Salaried,30,Pune\n").encode()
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
```

- [ ] **Step 2: Write the failing handler tests**

`tests/handlers/__init__.py`: empty file.

`tests/handlers/test_ingest_handler.py`:
```python
import json
from types import SimpleNamespace

from src.handlers import ingest

CTX = SimpleNamespace(function_name="ingest", memory_limit_in_mb=1024, aws_request_id="req-1",
                      invoked_function_arn="arn:aws:lambda:ap-southeast-2:000000000000:function:ingest")


def sqs_event(*bodies):
    return {"Records": [{"messageId": f"m{i}", "body": json.dumps(b)} for i, b in enumerate(bodies)]}


S3_BODY = {"Records": [{"eventName": "ObjectCreated:Post",
                        "s3": {"bucket": {"name": "bkt"},
                               "object": {"key": "uploads/my+file%2C1.csv"}}}]}


def test_s3_test_event_is_ignored():
    assert ingest.s3_objects({"Event": "s3:TestEvent"}) == []


def test_keys_are_url_decoded():
    assert ingest.s3_objects(S3_BODY) == [("bkt", "uploads/my file,1.csv")]


def test_failures_are_reported_per_message(monkeypatch):
    def fake_ingest(conn, s3, bucket, key, settings):
        raise RuntimeError("db down")

    monkeypatch.setattr(ingest, "get_conn", lambda: object())
    monkeypatch.setattr(ingest, "_s3", lambda: object())
    monkeypatch.setattr(ingest, "ingest_object", fake_ingest)
    result = ingest.handler(sqs_event({"Event": "s3:TestEvent"}, S3_BODY), CTX)
    assert result == {"batchItemFailures": [{"itemIdentifier": "m1"}]}
```

- [ ] **Step 3: Run the tests to see them fail**

Run: `make test`
Expected: FAIL, `ModuleNotFoundError: No module named 'src.ingest.service'`.

- [ ] **Step 4: Implement the service**

`src/ingest/service.py`:
```python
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
                stats.errors.append((record_num, {k: v for k, v in raw.items() if isinstance(k, str)},
                                     str(exc)))
            continue
        stats.valid += 1
        yield record_num, row


def _notify(conn, batch_id: UUID, settings: IngestSettings) -> str:
    """Tell n8n to start matching. Unreachable n8n is 'deferred': Workflow S sweeps it later."""
    if not (settings.webhook_url and settings.webhook_secret):
        return "deferred"
    if webhook.post_signed(settings.webhook_url, settings.webhook_secret, {"batch_id": str(batch_id)}):
        batches.mark_webhook_sent(conn, batch_id)
        return "notified"
    return "deferred"
```

- [ ] **Step 5: Implement the handler**

`src/handlers/ingest.py`:
```python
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
```

- [ ] **Step 6: Run the tests to see them pass**

Run: `make test`
Expected: all pass (19 new tests).

- [ ] **Step 7: Commit**

```bash
git add src/ingest/service.py src/handlers/ingest.py tests/ingest/test_service.py tests/handlers
git commit -m "feat: ingest orchestration with permanent/transient error split and sqs handler"
```

---

### Task 9: Presign handler and HTTP helpers

**Files:**
- Create: `src/common/http.py`, `src/handlers/presign.py`, `tests/handlers/test_presign.py`

**Interfaces:**
- Consumes: `batches.create_or_get` (Task 5).
- Produces:
  - `json_response(status: int, body: dict) -> dict` and `parse_json_body(event) -> dict` (raises `BadRequest`).
  - `presign.create_upload(conn, s3, bucket, body: dict) -> tuple[int, dict]`.
  - `presign.handler(event, context)`.
  - Response 201: `{"batch_id", "duplicate": false, "upload": {"url", "fields"}}`. Response 200: `{"batch_id", "duplicate": true, "status"}`. Response 400: `{"error"}`.

- [ ] **Step 1: Write the failing tests**

`tests/handlers/test_presign.py`:
```python
import base64
import json

import boto3
import pytest

from src.common.http import BadRequest, parse_json_body
from src.handlers.presign import create_upload

SHA = "ab" * 32


@pytest.fixture
def s3():
    # Presigned POSTs are signed locally; no network call happens.
    return boto3.client("s3", region_name="ap-southeast-2", aws_access_key_id="AKIDEXAMPLE",
                        aws_secret_access_key="secret")


def body(**over):
    return {"filename": "users.csv", "size": 993191, "sha256": SHA} | over


def test_new_upload_returns_presigned_post_with_size_limit(conn, s3):
    status, resp = create_upload(conn, s3, "uploads-bkt", body())
    assert status == 201 and resp["duplicate"] is False
    fields = resp["upload"]["fields"]
    assert fields["key"] == f"uploads/{resp['batch_id']}.csv"
    assert fields["Content-Type"] == "text/csv"
    policy = json.loads(base64.b64decode(fields["policy"]))
    assert ["content-length-range", 1, 100 * 1024 * 1024] in policy["conditions"]


def test_same_file_is_reported_as_duplicate(conn, s3):
    _, first = create_upload(conn, s3, "uploads-bkt", body())
    status, again = create_upload(conn, s3, "uploads-bkt", body())
    assert status == 200 and again == {"batch_id": first["batch_id"], "duplicate": True, "status": "pending"}


@pytest.mark.parametrize("over, message", [
    ({"filename": "users.xlsx"}, "filename must end with .csv"),
    ({"size": 0}, "size must be between 1 and 104857600 bytes"),
    ({"size": 104857601}, "size must be between 1 and 104857600 bytes"),
    ({"sha256": "XYZ"}, "sha256 must be 64 lowercase hex characters"),
])
def test_invalid_requests_are_rejected(conn, s3, over, message):
    assert create_upload(conn, s3, "uploads-bkt", body(**over)) == (400, {"error": message})


def test_parse_json_body_handles_base64_and_rejects_garbage():
    raw = base64.b64encode(b'{"a": 1}').decode()
    assert parse_json_body({"body": raw, "isBase64Encoded": True}) == {"a": 1}
    with pytest.raises(BadRequest):
        parse_json_body({"body": "not json"})
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `make test`
Expected: FAIL, `ModuleNotFoundError: No module named 'src.common.http'`.

- [ ] **Step 3: Implement**

`src/common/http.py`:
```python
"""Tiny helpers for API Gateway HTTP API (payload v2) Lambda handlers."""
import base64
import json
from datetime import datetime
from decimal import Decimal
from uuid import UUID


class BadRequest(ValueError):
    pass


def _default(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, (UUID, Decimal)):
        return str(value)
    raise TypeError(f"not JSON serializable: {type(value).__name__}")


def json_response(status: int, body: dict) -> dict:
    return {"statusCode": status, "headers": {"Content-Type": "application/json"},
            "body": json.dumps(body, default=_default)}


def parse_json_body(event: dict) -> dict:
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        raise BadRequest("request body must be JSON") from None
    if not isinstance(parsed, dict):
        raise BadRequest("request body must be a JSON object")
    return parsed
```

`src/handlers/presign.py`:
```python
"""POST /upload-url → dedupe by sha256, create batch, return a size-limited presigned POST."""
import os
import re
from functools import cache

import boto3
from aws_lambda_powertools import Logger

from src.common import batches
from src.common.db import get_conn
from src.common.http import BadRequest, json_response, parse_json_body

logger = Logger()
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_BYTES", str(100 * 1024 * 1024)))
URL_EXPIRY_SECONDS = 300
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")


@cache
def _s3():
    return boto3.client("s3")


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
    if not needs_upload:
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
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: all pass (7 new tests).

- [ ] **Step 5: Commit**

```bash
git add src/common/http.py src/handlers/presign.py tests/handlers/test_presign.py
git commit -m "feat: presign endpoint with sha256 dedupe and size-limited presigned post"
```

---

### Task 10: Status handler

**Files:**
- Create: `src/handlers/status.py`, `tests/handlers/test_status.py`

**Interfaces:**
- Consumes: `batches.get` (Task 5), `json_response` (Task 9), the `ingest_errors` table.
- Produces:
  - `status.batch_status(conn, batch_id: str) -> tuple[int, dict]`, returning 200 with `{batch_id, status, filename, rows_total, rows_valid, rows_rejected, error, created_at, updated_at, top_rejections: [{reason, count}]}`, or 400 / 404 with `{"error"}`.
  - `status.handler`.
  - Plans 3 to 5 extend the 200 body with funnel metrics and previews.

- [ ] **Step 1: Write the failing tests**

`tests/handlers/test_status.py`:
```python
from src.common import batches
from src.handlers.status import batch_status


def test_returns_counts_and_top_rejections(conn):
    batch, _ = batches.create_or_get(conn, filename="u.csv", size_bytes=1, file_sha256="e" * 64)
    for i, reason in enumerate(["invalid email", "invalid email", "age is not an integer"]):
        conn.execute("INSERT INTO ingest_errors VALUES (%s, %s, '{}', %s)", (batch.batch_id, i + 2, reason))
    status, body = batch_status(conn, str(batch.batch_id))
    assert status == 200 and body["status"] == "pending"
    assert body["top_rejections"] == [{"reason": "invalid email", "count": 2},
                                      {"reason": "age is not an integer", "count": 1}]


def test_bad_and_unknown_ids(conn):
    assert batch_status(conn, "nope") == (400, {"error": "batch_id must be a UUID"})
    assert batch_status(conn, "00000000-0000-4000-8000-000000000000") == (404, {"error": "batch not found"})
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `make test`
Expected: FAIL, `ModuleNotFoundError: No module named 'src.handlers.status'`.

- [ ] **Step 3: Implement**

`src/handlers/status.py`:
```python
"""GET /status/{batch_id} → batch state, counts and the most common rejection reasons."""
from uuid import UUID

from aws_lambda_powertools import Logger

from src.common import batches
from src.common.db import get_conn
from src.common.http import json_response

logger = Logger()


def batch_status(conn, batch_id: str) -> tuple[int, dict]:
    try:
        bid = UUID(batch_id)
    except ValueError:
        return 400, {"error": "batch_id must be a UUID"}
    batch = batches.get(conn, bid)
    if batch is None:
        return 404, {"error": "batch not found"}
    top = conn.execute(
        "SELECT reason, count(*) FROM ingest_errors WHERE batch_id = %s "
        "GROUP BY reason ORDER BY count(*) DESC, reason LIMIT 5", (bid,)).fetchall()
    return 200, {
        "batch_id": str(batch.batch_id), "status": batch.status, "filename": batch.filename,
        "rows_total": batch.rows_total, "rows_valid": batch.rows_valid,
        "rows_rejected": batch.rows_rejected, "error": batch.error,
        "created_at": batch.created_at, "updated_at": batch.updated_at,
        "top_rejections": [{"reason": r, "count": n} for r, n in top],
    }


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    status, body = batch_status(get_conn(), (event.get("pathParameters") or {}).get("batch_id", ""))
    return json_response(status, body)
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: all pass (2 new tests).

- [ ] **Step 5: Commit**

```bash
git add src/handlers/status.py tests/handlers/test_status.py
git commit -m "feat: batch status endpoint with top rejection reasons"
```

---

### Task 11: Synthetic data generator

**Files:**
- Create: `scripts/__init__.py`, `scripts/synth.py`, `tests/scripts/__init__.py`, `tests/scripts/test_synth.py`
- Modify: `Makefile` (add a `synth` target)

**Interfaces:**
- Consumes: `validate_row` and `REQUIRED_COLUMNS` (Task 3).
- Produces:
  - `generate_rows(n: int, seed: int = 7, messy_rate: float = 0.01) -> Iterator[dict[str, str]]`.
  - `HEADER: list[str]`.
  - The CLI: `python scripts/synth.py --rows N --seed S --messy-rate R --out PATH`.

- [ ] **Step 1: Write the failing tests**

`tests/scripts/__init__.py`: empty file.

`tests/scripts/test_synth.py`:
```python
import csv

from scripts.synth import HEADER, generate_rows, main
from src.ingest.validation import REQUIRED_COLUMNS, RowError, validate_row


def test_header_covers_required_columns():
    assert set(REQUIRED_COLUMNS) <= set(HEADER) and "name" in HEADER


def test_clean_rows_all_validate_and_cover_wider_ranges():
    rows = list(generate_rows(5000, seed=1, messy_rate=0))
    parsed = [validate_row(r) for r in rows]
    assert min(p.credit_score for p in parsed) < 650 and max(p.credit_score for p in parsed) > 800
    assert {"unemployed", "student"} <= {p.employment_status for p in parsed}


def test_generation_is_deterministic():
    assert list(generate_rows(50, seed=3)) == list(generate_rows(50, seed=3))


def test_messy_rows_include_rejects():
    rejected = 0
    for row in generate_rows(2000, seed=2, messy_rate=0.05):
        try:
            validate_row(row)
        except RowError:
            rejected += 1
    assert 30 <= rejected <= 150


def test_cli_writes_csv(tmp_path):
    out = tmp_path / "u.csv"
    main(["--rows", "10", "--out", str(out)])
    with out.open(newline="") as f:
        assert len(list(csv.DictReader(f))) == 10
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `.venv/bin/python -m pytest tests/scripts -v`
Expected: FAIL, `ModuleNotFoundError: No module named 'scripts.synth'`.

- [ ] **Step 3: Implement**

`scripts/__init__.py`: empty file.

`scripts/synth.py`:
```python
"""Generate a synthetic users CSV for scale tests.

    python scripts/synth.py --rows 100000 --out synthetic/users_100k.csv

Wider ranges than the sample (CIBIL 550-850, unemployed/student users) so the
eligibility filters visibly bite; `--messy-rate` injects rows that must be rejected.
"""
import argparse
import csv
import random
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path

HEADER = ["user_id", "name", "email", "monthly_income", "credit_score", "employment_status", "age"]
_FIRST = ["Aarav", "Ananya", "Dhruv", "Diya", "Ishaan", "Kavya", "Rohan", "Saanvi", "Tara", "Vihaan"]
_LAST = ["Iyer", "Khan", "Pandey", "Sharma", "Reddy", "Nair", "Gupta", "Das", "Mehta", "Rao"]
_EMPLOYMENT = [("Salaried", 35), ("Self-Employed", 30), ("Business", 28), ("Unemployed", 4), ("Student", 3)]
_MESS = ["blank_email", "credit_out_of_range", "age_not_number", "unknown_employment", "negative_income"]


def _clean_row(rng: random.Random) -> dict[str, str]:
    first, last = rng.choice(_FIRST), rng.choice(_LAST)
    employment = rng.choices([e for e, _ in _EMPLOYMENT], weights=[w for _, w in _EMPLOYMENT])[0]
    income = int(min(500_000, max(8_000, rng.lognormvariate(11.1, 0.55))) // 1000 * 1000)
    credit = int(min(850, max(550, rng.gauss(720, 60))) // 5 * 5)
    income_text = f"{income:,}" if rng.random() < 0.1 else str(income)  # some comma-grouped values
    return {
        "user_id": str(uuid.UUID(int=rng.getrandbits(128), version=4)),
        "name": f"{first} {last}",
        "email": f"{first}.{last}{rng.randint(1, 999)}@example.com".lower(),
        "monthly_income": income_text,
        "credit_score": str(credit),
        "employment_status": employment,
        "age": str(rng.randint(21, 65)),
    }


def _make_messy(row: dict[str, str], kind: str) -> dict[str, str]:
    return row | {
        "blank_email": {"email": ""},
        "credit_out_of_range": {"credit_score": "1000"},
        "age_not_number": {"age": "abc"},
        "unknown_employment": {"employment_status": "Retired"},
        "negative_income": {"monthly_income": "-5000"},
    }[kind]


def generate_rows(n: int, seed: int = 7, messy_rate: float = 0.01) -> Iterator[dict[str, str]]:
    rng = random.Random(seed)
    for _ in range(n):
        row = _clean_row(rng)
        if rng.random() < messy_rate:
            row = _make_messy(row, rng.choice(_MESS))
        yield row


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rows", type=int, required=True)
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--messy-rate", type=float, default=0.01)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=HEADER)
        writer.writeheader()
        writer.writerows(generate_rows(args.rows, args.seed, args.messy_rate))


if __name__ == "__main__":
    main(sys.argv[1:])
```

Add to `Makefile`, and also add `synth` to the `.PHONY` line:
```make
synth:
	$(PY) scripts/synth.py --rows 100000 --out synthetic/users_100k.csv
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `.venv/bin/python -m pytest tests/scripts -v && make synth && wc -l synthetic/users_100k.csv`
Expected: `5 passed`; `100001 synthetic/users_100k.csv`.

- [ ] **Step 5: Commit**

```bash
git add scripts tests/scripts Makefile
git commit -m "feat: deterministic synthetic users generator with messy rows"
```

---

### Task 12: Infrastructure as code (the Serverless stack)

**Files:**
- Create: `package.json`, `serverless.yml`, `resources/vpc.yml`, `resources/security-groups.yml`, `resources/rds.yml`, `resources/storage.yml`, `resources/sqs.yml`, `resources/ec2-n8n.yml`, `resources/alarms.yml`, `resources/outputs.yml`, `scripts/bootstrap_secrets.sh`
- Modify: `Makefile` (infrastructure targets)

**Interfaces:**
- Consumes: handler paths `src/handlers/{presign,status,ingest,migrate}.handler`; the migrations in `db/migrations/`; `n8n/docker-compose.yml` (Task 13), uploaded to the artifacts bucket.
- Produces:
  - Stack `clickpe-loan-engine-<stage>`.
  - Outputs `HttpApiUrl`, `UploadBucketName`, `ArtifactsBucketName`, `UiBucketName`, `UiUrl`, `UiDistributionId`, `N8nInstanceId`, `N8nPrivateIp`, `DatabaseEndpoint`, `IngestDlqUrl`.
  - SSM parameters `/clickpe/<stage>/{db/password, webhook/secret, n8n/encryption_key, n8n/db_password}`.
  - Make targets `secrets`, `package`, `validate`, `deploy`, `migrate`, `n8n-push`, `ui-deploy`, `n8n-tunnel`.

- [ ] **Step 1: Write the Node manifest and the secrets bootstrap script**

`package.json`:
```json
{
  "name": "loan-eligibility-engine",
  "private": true,
  "devDependencies": {
    "serverless": "^4",
    "serverless-python-requirements": "^6"
  }
}
```

`scripts/bootstrap_secrets.sh` (then `chmod +x scripts/bootstrap_secrets.sh`):
```bash
#!/usr/bin/env bash
# Create the stage's SecureString parameters once. Never overwrites existing values.
set -euo pipefail
STAGE="${STAGE:-dev}"; PROFILE="${PROFILE:-clickpe}"; REGION="${REGION:-ap-southeast-2}"

put_if_missing() {
  local name="/clickpe/${STAGE}/$1"
  if aws ssm get-parameter --name "$name" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
    echo "exists:  $name"
  else
    aws ssm put-parameter --name "$name" --type SecureString --value "$(openssl rand -hex 24)" \
      --profile "$PROFILE" --region "$REGION" >/dev/null
    echo "created: $name"
  fi
}

put_if_missing db/password
put_if_missing webhook/secret
put_if_missing n8n/encryption_key
put_if_missing n8n/db_password
```

- [ ] **Step 2: Write `serverless.yml`**

```yaml
service: clickpe-loan-engine
frameworkVersion: "4"

plugins:
  - serverless-python-requirements

custom:
  dbUser: loan_admin
  pythonRequirements:
    slim: true
    # Cross-install arm64 wheels from an x86_64 host without Docker.
    pipCmdExtraArgs:
      - --platform
      - manylinux2014_aarch64
      - --only-binary=:all:
      - --python-version
      - "3.12"
      - --implementation
      - cp

provider:
  name: aws
  runtime: python3.12
  architecture: arm64
  region: ap-southeast-2
  profile: clickpe
  stage: ${opt:stage, 'dev'}
  memorySize: 512
  timeout: 29
  logRetentionInDays: 14
  vpc:
    securityGroupIds:
      - !GetAtt LambdaSecurityGroup.GroupId
    subnetIds:
      - !Ref PrivateSubnetA
      - !Ref PrivateSubnetB
  environment:
    DB_HOST: !GetAtt Database.Endpoint.Address
    DB_PORT: "5432"
    DB_NAME: loans
    DB_USER: ${self:custom.dbUser}
    DB_PASSWORD: ${ssm:/clickpe/${sls:stage}/db/password}
    UPLOAD_BUCKET: !Ref UploadBucket
    POWERTOOLS_SERVICE_NAME: loan-engine
    POWERTOOLS_LOG_LEVEL: INFO
  iam:
    role:
      statements:
        - Effect: Allow
          Action: [s3:GetObject, s3:PutObject]
          Resource: !Sub "${UploadBucket.Arn}/uploads/*"

package:
  patterns:
    - "!**"
    - "src/**"
    - "db/migrations/**"
    - "!**/__pycache__/**"

functions:
  presign:
    handler: src/handlers/presign.handler
    reservedConcurrency: 2
    events:
      - httpApi: { method: POST, path: /upload-url }
  status:
    handler: src/handlers/status.handler
    reservedConcurrency: 2
    events:
      - httpApi: { method: GET, path: "/status/{batch_id}" }
  ingest:
    handler: src/handlers/ingest.handler
    timeout: 300
    memorySize: 1024
    reservedConcurrency: 5
    environment:
      N8N_WEBHOOK_URL: !Sub "http://${N8nInstance.PrivateIp}:5678/webhook/match"
      WEBHOOK_SECRET: ${ssm:/clickpe/${sls:stage}/webhook/secret}
    events:
      - sqs:
          arn: !GetAtt IngestQueue.Arn
          batchSize: 1
          functionResponseType: ReportBatchItemFailures
  migrate:
    handler: src/handlers/migrate.handler
    timeout: 120
    reservedConcurrency: 1

resources:
  - ${file(resources/vpc.yml)}
  - ${file(resources/security-groups.yml)}
  - ${file(resources/rds.yml)}
  - ${file(resources/storage.yml)}
  - ${file(resources/sqs.yml)}
  - ${file(resources/ec2-n8n.yml)}
  - ${file(resources/alarms.yml)}
  - ${file(resources/outputs.yml)}
  - extensions:
      HttpApi:
        Properties:
          CorsConfiguration:
            AllowOrigins:
              - !Sub "https://${UiDistribution.DomainName}"
              - http://localhost:8000
            AllowMethods: [GET, POST, OPTIONS]
            AllowHeaders: [content-type]
            MaxAge: 600
      HttpApiStage:
        Properties:
          DefaultRouteSettings:
            ThrottlingBurstLimit: 10
            ThrottlingRateLimit: 5
```

- [ ] **Step 3: Write the network resources**

`resources/vpc.yml`:
```yaml
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: 10.20.0.0/16
      EnableDnsSupport: true
      EnableDnsHostnames: true
      Tags: [{ Key: Name, Value: !Sub "${AWS::StackName}-vpc" }]
  InternetGateway:
    Type: AWS::EC2::InternetGateway
  VpcGatewayAttachment:
    Type: AWS::EC2::VPCGatewayAttachment
    Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref InternetGateway }
  PublicSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      CidrBlock: 10.20.0.0/24
      AvailabilityZone: !Select [0, !GetAZs ""]
      MapPublicIpOnLaunch: true
      Tags: [{ Key: Name, Value: !Sub "${AWS::StackName}-public" }]
  PrivateSubnetA:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      CidrBlock: 10.20.10.0/24
      AvailabilityZone: !Select [0, !GetAZs ""]
      Tags: [{ Key: Name, Value: !Sub "${AWS::StackName}-private-a" }]
  PrivateSubnetB:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      CidrBlock: 10.20.11.0/24
      AvailabilityZone: !Select [1, !GetAZs ""]
      Tags: [{ Key: Name, Value: !Sub "${AWS::StackName}-private-b" }]
  PublicRouteTable:
    Type: AWS::EC2::RouteTable
    Properties: { VpcId: !Ref Vpc }
  PublicDefaultRoute:
    Type: AWS::EC2::Route
    DependsOn: VpcGatewayAttachment
    Properties:
      RouteTableId: !Ref PublicRouteTable
      DestinationCidrBlock: 0.0.0.0/0
      GatewayId: !Ref InternetGateway
  PublicSubnetRoutes:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties: { SubnetId: !Ref PublicSubnet, RouteTableId: !Ref PublicRouteTable }
  PrivateRouteTable:   # deliberately no default route: no NAT, no internet
    Type: AWS::EC2::RouteTable
    Properties: { VpcId: !Ref Vpc }
  PrivateSubnetARoutes:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties: { SubnetId: !Ref PrivateSubnetA, RouteTableId: !Ref PrivateRouteTable }
  PrivateSubnetBRoutes:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties: { SubnetId: !Ref PrivateSubnetB, RouteTableId: !Ref PrivateRouteTable }
  S3GatewayEndpoint:   # free; lets private Lambdas read uploads without NAT
    Type: AWS::EC2::VPCEndpoint
    Properties:
      VpcId: !Ref Vpc
      ServiceName: !Sub "com.amazonaws.${AWS::Region}.s3"
      VpcEndpointType: Gateway
      RouteTableIds: [!Ref PrivateRouteTable]
```

`resources/security-groups.yml`:
```yaml
Resources:
  LambdaSecurityGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: Loan engine Lambdas (no inbound)
      VpcId: !Ref Vpc
  N8nSecurityGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: n8n host - webhook from Lambdas only, admin via SSM
      VpcId: !Ref Vpc
      SecurityGroupIngress:
        - IpProtocol: tcp
          FromPort: 5678
          ToPort: 5678
          SourceSecurityGroupId: !GetAtt LambdaSecurityGroup.GroupId
          Description: Ingest webhook
  DatabaseSecurityGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: RDS - Lambdas and n8n only
      VpcId: !Ref Vpc
      SecurityGroupIngress:
        - IpProtocol: tcp
          FromPort: 5432
          ToPort: 5432
          SourceSecurityGroupId: !GetAtt LambdaSecurityGroup.GroupId
          Description: Lambdas
        - IpProtocol: tcp
          FromPort: 5432
          ToPort: 5432
          SourceSecurityGroupId: !GetAtt N8nSecurityGroup.GroupId
          Description: n8n
```

- [ ] **Step 4: Write the data and storage resources**

`resources/rds.yml`:
```yaml
Resources:
  DbSubnetGroup:
    Type: AWS::RDS::DBSubnetGroup
    Properties:
      DBSubnetGroupDescription: Private subnets for the loan engine database
      SubnetIds: [!Ref PrivateSubnetA, !Ref PrivateSubnetB]
  Database:
    Type: AWS::RDS::DBInstance
    DeletionPolicy: Snapshot
    UpdateReplacePolicy: Snapshot
    Properties:
      Engine: postgres
      EngineVersion: "16.15"
      DBInstanceClass: db.t4g.micro
      AllocatedStorage: "20"
      StorageType: gp3
      StorageEncrypted: true
      DBName: loans
      MasterUsername: ${self:custom.dbUser}
      MasterUserPassword: "{{resolve:ssm-secure:/clickpe/${sls:stage}/db/password}}"
      DBSubnetGroupName: !Ref DbSubnetGroup
      VPCSecurityGroups: [!GetAtt DatabaseSecurityGroup.GroupId]
      PubliclyAccessible: false
      MultiAZ: false
      BackupRetentionPeriod: 1
      AutoMinorVersionUpgrade: true
```

`resources/storage.yml`:
```yaml
Resources:
  UploadBucket:
    Type: AWS::S3::Bucket
    DependsOn: IngestQueuePolicy
    Properties:
      BucketName: !Sub "${AWS::StackName}-uploads-${AWS::AccountId}"
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true
      BucketEncryption:
        ServerSideEncryptionConfiguration:
          - ServerSideEncryptionByDefault: { SSEAlgorithm: AES256 }
      LifecycleConfiguration:
        Rules:
          - Id: expire-uploads   # limits PII retention
            Status: Enabled
            Prefix: uploads/
            ExpirationInDays: 7
      CorsConfiguration:
        CorsRules:
          - AllowedMethods: [POST]
            AllowedOrigins:
              - !Sub "https://${UiDistribution.DomainName}"
              - http://localhost:8000
            AllowedHeaders: ["*"]
            MaxAge: 600
      NotificationConfiguration:
        QueueConfigurations:
          - Event: s3:ObjectCreated:*
            Queue: !GetAtt IngestQueue.Arn
            Filter:
              S3Key:
                Rules:
                  - { Name: prefix, Value: uploads/ }
                  - { Name: suffix, Value: .csv }

  ArtifactsBucket:   # n8n docker-compose.yml lives here; EC2 pulls it at boot
    Type: AWS::S3::Bucket
    Properties:
      BucketName: !Sub "${AWS::StackName}-artifacts-${AWS::AccountId}"
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true
      BucketEncryption:
        ServerSideEncryptionConfiguration:
          - ServerSideEncryptionByDefault: { SSEAlgorithm: AES256 }

  UiBucket:   # private; served only through CloudFront (HTTPS is required for crypto.subtle)
    Type: AWS::S3::Bucket
    Properties:
      BucketName: !Sub "${AWS::StackName}-ui-${AWS::AccountId}"
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true
  UiOriginAccessControl:
    Type: AWS::CloudFront::OriginAccessControl
    Properties:
      OriginAccessControlConfig:
        Name: !Sub "${AWS::StackName}-ui-oac"
        OriginAccessControlOriginType: s3
        SigningBehavior: always
        SigningProtocol: sigv4
  UiDistribution:
    Type: AWS::CloudFront::Distribution
    Properties:
      DistributionConfig:
        Enabled: true
        DefaultRootObject: index.html
        PriceClass: PriceClass_200
        Origins:
          - Id: ui
            DomainName: !GetAtt UiBucket.RegionalDomainName
            OriginAccessControlId: !GetAtt UiOriginAccessControl.Id
            S3OriginConfig: { OriginAccessIdentity: "" }
        DefaultCacheBehavior:
          TargetOriginId: ui
          ViewerProtocolPolicy: redirect-to-https
          CachePolicyId: 4135ea2d-6df8-44a3-9df3-4b5a84be39ad   # Managed-CachingDisabled (UI changes often)
  UiBucketPolicy:
    Type: AWS::S3::BucketPolicy
    Properties:
      Bucket: !Ref UiBucket
      PolicyDocument:
        Statement:
          - Effect: Allow
            Principal: { Service: cloudfront.amazonaws.com }
            Action: s3:GetObject
            Resource: !Sub "${UiBucket.Arn}/*"
            Condition:
              StringEquals:
                AWS:SourceArn: !Sub "arn:aws:cloudfront::${AWS::AccountId}:distribution/${UiDistribution}"
```

`resources/sqs.yml`:
```yaml
Resources:
  IngestDlq:
    Type: AWS::SQS::Queue
    Properties:
      MessageRetentionPeriod: 1209600
      SqsManagedSseEnabled: true
  IngestQueue:
    Type: AWS::SQS::Queue
    Properties:
      VisibilityTimeout: 1800          # 6 × ingest Lambda timeout (AWS guidance)
      SqsManagedSseEnabled: true
      RedrivePolicy:
        deadLetterTargetArn: !GetAtt IngestDlq.Arn
        maxReceiveCount: 3
  IngestQueuePolicy:
    Type: AWS::SQS::QueuePolicy
    Properties:
      Queues: [!Ref IngestQueue]
      PolicyDocument:
        Statement:
          - Effect: Allow
            Principal: { Service: s3.amazonaws.com }
            Action: sqs:SendMessage
            Resource: !GetAtt IngestQueue.Arn
            Condition:
              ArnLike:
                aws:SourceArn: !Sub "arn:aws:s3:::${AWS::StackName}-uploads-${AWS::AccountId}"
              StringEquals:
                aws:SourceAccount: !Ref AWS::AccountId
```

- [ ] **Step 5: Write the n8n host, the alarms and the outputs**

`resources/ec2-n8n.yml`:
```yaml
Resources:
  N8nRole:
    Type: AWS::IAM::Role
    Properties:
      AssumeRolePolicyDocument:
        Statement:
          - Effect: Allow
            Principal: { Service: ec2.amazonaws.com }
            Action: sts:AssumeRole
      ManagedPolicyArns:
        - arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
      Policies:
        - PolicyName: n8n-bootstrap
          PolicyDocument:
            Statement:
              - Effect: Allow
                Action: s3:GetObject
                Resource: !Sub "${ArtifactsBucket.Arn}/n8n/*"
              - Effect: Allow
                Action: ssm:GetParameter
                Resource: !Sub "arn:aws:ssm:${AWS::Region}:${AWS::AccountId}:parameter/clickpe/${sls:stage}/n8n/*"
  N8nInstanceProfile:
    Type: AWS::IAM::InstanceProfile
    Properties: { Roles: [!Ref N8nRole] }
  N8nInstance:
    Type: AWS::EC2::Instance
    Properties:
      ImageId: "{{resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64}}"
      InstanceType: t4g.small
      SubnetId: !Ref PublicSubnet
      SecurityGroupIds: [!GetAtt N8nSecurityGroup.GroupId]
      IamInstanceProfile: !Ref N8nInstanceProfile
      MetadataOptions: { HttpTokens: required }
      BlockDeviceMappings:
        - DeviceName: /dev/xvda
          Ebs: { VolumeSize: 20, VolumeType: gp3, Encrypted: true }
      Tags: [{ Key: Name, Value: !Sub "${AWS::StackName}-n8n" }]
      UserData:
        Fn::Base64: !Sub
          - |
            #!/bin/bash
            set -euxo pipefail
            dnf install -y docker
            systemctl enable --now docker
            mkdir -p /usr/local/lib/docker/cli-plugins
            curl -fsSL https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-aarch64 \
              -o /usr/local/lib/docker/cli-plugins/docker-compose
            chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
            mkdir -p /opt/n8n && cd /opt/n8n
            # `make n8n-push` uploads the compose file; wait for it on first boot.
            for i in $(seq 1 180); do
              aws s3 cp s3://${Bucket}/n8n/docker-compose.yml docker-compose.yml && break
              sleep 10
            done
            param() { aws ssm get-parameter --region ${AWS::Region} --with-decryption --name "$1" --query Parameter.Value --output text; }
            TOKEN=$(curl -s -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 300")
            PRIVATE_IP=$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/local-ipv4)
            umask 077
            cat > .env <<ENV
            N8N_ENCRYPTION_KEY=$(param /clickpe/${Stage}/n8n/encryption_key)
            N8N_DB_PASSWORD=$(param /clickpe/${Stage}/n8n/db_password)
            N8N_PRIVATE_IP=$PRIVATE_IP
            ENV
            docker compose up -d
          - Bucket: !Ref ArtifactsBucket
            Stage: ${sls:stage}
```

`resources/alarms.yml`:
```yaml
Resources:
  AlertsTopic:
    Type: AWS::SNS::Topic
    Properties:
      KmsMasterKeyId: alias/aws/sns
  IngestDlqAlarm:
    Type: AWS::CloudWatch::Alarm
    Properties:
      AlarmDescription: An upload failed ingestion 3 times and landed in the DLQ
      Namespace: AWS/SQS
      MetricName: ApproximateNumberOfMessagesVisible
      Dimensions: [{ Name: QueueName, Value: !GetAtt IngestDlq.QueueName }]
      Statistic: Maximum
      Period: 300
      EvaluationPeriods: 1
      Threshold: 0
      ComparisonOperator: GreaterThanThreshold
      TreatMissingData: notBreaching
      AlarmActions: [!Ref AlertsTopic]
```

`resources/outputs.yml`:
```yaml
Outputs:
  UploadBucketName: { Value: !Ref UploadBucket }
  ArtifactsBucketName: { Value: !Ref ArtifactsBucket }
  UiBucketName: { Value: !Ref UiBucket }
  UiDistributionId: { Value: !Ref UiDistribution }
  UiUrl: { Value: !Sub "https://${UiDistribution.DomainName}" }
  N8nInstanceId: { Value: !Ref N8nInstance }
  N8nPrivateIp: { Value: !GetAtt N8nInstance.PrivateIp }
  DatabaseEndpoint: { Value: !GetAtt Database.Endpoint.Address }
  IngestDlqUrl: { Value: !Ref IngestDlq }
  AlertsTopicArn: { Value: !Ref AlertsTopic }
```
(Serverless adds `HttpApiUrl` automatically.)

- [ ] **Step 6: Add the infrastructure targets to the Makefile**

Append to `Makefile`, and add the new targets to `.PHONY`:
```make
SLS := npx serverless
STACK := clickpe-loan-engine-$(STAGE)
AWS := aws --profile $(PROFILE) --region $(REGION)
output = $(shell $(AWS) cloudformation describe-stacks --stack-name $(STACK) \
           --query "Stacks[0].Outputs[?OutputKey=='$(1)'].OutputValue" --output text)

secrets:
	STAGE=$(STAGE) PROFILE=$(PROFILE) REGION=$(REGION) scripts/bootstrap_secrets.sh

package:
	$(SLS) package --stage $(STAGE)

validate: package
	$(VENV)/bin/cfn-lint .serverless/cloudformation-template-update-stack.json

deploy:
	$(SLS) deploy --stage $(STAGE)

migrate:
	$(SLS) invoke --stage $(STAGE) -f migrate

n8n-push:
	$(AWS) s3 cp n8n/docker-compose.yml s3://$(call output,ArtifactsBucketName)/n8n/docker-compose.yml

ui-deploy:
	printf 'window.API_BASE = "%s";\n' "$(call output,HttpApiUrl)" > ui/config.js
	$(AWS) s3 sync ui/ s3://$(call output,UiBucketName)/ --delete

n8n-tunnel:
	$(AWS) ssm start-session --target $(call output,N8nInstanceId) \
	  --document-name AWS-StartPortForwardingSession \
	  --parameters '{"portNumber":["5678"],"localPortNumber":["5678"]}'
```

- [ ] **Step 7: Install the tools, create the secrets, and validate the template**

These steps make AWS changes (free SSM parameters only); confirm with the user before running them.
Run: `npm install`
Run: `npx serverless login` *(interactive, so the user runs it with `! npx serverless login`)*
Run: `make secrets`
Expected: `created: /clickpe/dev/db/password` and 3 more lines like it.
Run: `make validate`
Expected: `serverless package` succeeds. `cfn-lint` exits 0, or with warnings only (W-codes). Fix any E-codes before continuing.
Run: `unzip -l .serverless/clickpe-loan-engine.zip | grep -E "psycopg_binary.*aarch64|src/handlers/ingest.py|db/migrations/001"`
Expected: all three appear, which confirms that arm64 wheels, the handlers and the migrations are packaged.

- [ ] **Step 8: Commit**

```bash
git add package.json package-lock.json serverless.yml resources scripts/bootstrap_secrets.sh Makefile
git commit -m "feat: serverless stack - vpc without nat, private rds, sqs+dlq, s3, cloudfront ui, n8n ec2"
```

---

### Task 13: n8n Docker Compose

**Files:**
- Create: `n8n/docker-compose.yml`, `n8n/.env.example`

**Interfaces:**
- Consumes: `.env` keys `N8N_ENCRYPTION_KEY`, `N8N_DB_PASSWORD` and `N8N_PRIVATE_IP`, written by the EC2 UserData (Task 12).
- Produces: n8n on port 5678, production webhooks at `http://<private-ip>:5678/webhook/<path>`, and `NODE_FUNCTION_ALLOW_BUILTIN=crypto` (Plan 3's HMAC verifier needs it).

- [ ] **Step 1: Find the current stable n8n version to pin**

Run: `docker run --rm docker.n8n.io/n8nio/n8n:stable --version`
Expected: a version string such as `1.x.y` or `2.x.y`. Use it as `<VERSION>` below; don't use a floating tag in the file.

- [ ] **Step 2: Write the compose file and the env example**

`n8n/docker-compose.yml` (replace `<VERSION>` with the version from Step 1):
```yaml
services:
  n8n-db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: n8n
      POSTGRES_PASSWORD: ${N8N_DB_PASSWORD}
      POSTGRES_DB: n8n
    volumes: [n8n-db:/var/lib/postgresql/data]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U n8n"]
      interval: 5s
      retries: 10

  n8n:
    image: docker.n8n.io/n8nio/n8n:<VERSION>
    restart: unless-stopped
    depends_on:
      n8n-db: { condition: service_healthy }
    ports: ["5678:5678"]
    environment:
      DB_TYPE: postgresdb
      DB_POSTGRESDB_HOST: n8n-db
      DB_POSTGRESDB_DATABASE: n8n
      DB_POSTGRESDB_USER: n8n
      DB_POSTGRESDB_PASSWORD: ${N8N_DB_PASSWORD}
      N8N_ENCRYPTION_KEY: ${N8N_ENCRYPTION_KEY}
      WEBHOOK_URL: http://${N8N_PRIVATE_IP}:5678/
      GENERIC_TIMEZONE: Asia/Kolkata
      TZ: Asia/Kolkata
      NODE_FUNCTION_ALLOW_BUILTIN: crypto
      N8N_SECURE_COOKIE: "false"        # UI is reached via SSM port-forward on http://localhost
      N8N_DIAGNOSTICS_ENABLED: "false"
      EXECUTIONS_DATA_PRUNE: "true"
      EXECUTIONS_DATA_MAX_AGE: "168"
    volumes: [n8n-data:/home/node/.n8n]

volumes:
  n8n-db: {}
  n8n-data: {}
```

`n8n/.env.example`:
```
# Written by EC2 UserData from SSM on the real host. For a local trial, copy to n8n/.env.
N8N_ENCRYPTION_KEY=local-dev-only-change-me
N8N_DB_PASSWORD=local-dev-only-change-me
N8N_PRIVATE_IP=127.0.0.1
```

- [ ] **Step 3: Check that the compose file parses and boots locally**

Run: `cp n8n/.env.example n8n/.env && docker compose -f n8n/docker-compose.yml --env-file n8n/.env up -d --wait && curl -s -o /dev/null -w '%{http_code}\n' http://localhost:5678/healthz`
Expected: `200`.
Run: `docker compose -f n8n/docker-compose.yml --env-file n8n/.env down -v && rm n8n/.env`

- [ ] **Step 4: Commit**

```bash
git add n8n/docker-compose.yml n8n/.env.example
git commit -m "feat: pinned n8n docker-compose with postgres state"
```

---

### Task 14: Upload UI

**Files:**
- Create: `ui/index.html`, `ui/app.js`
- Modify: `.gitignore` (add `ui/config.js`)

**Interfaces:**
- Consumes: `POST /upload-url` (Task 9), `GET /status/{batch_id}` (Task 10), and `window.API_BASE` from `ui/config.js` (written by `make ui-deploy`).
- Produces: a page that hashes, uploads and polls. Plan 5 adds the animated pipeline view and the email previews to it.

- [ ] **Step 1: Write the page**

`ui/index.html`:
```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Loan Eligibility Engine — Upload</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 3rem auto; padding: 0 1rem; color: #1f2937; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.5rem; }
    ol.states { display: flex; gap: .5rem; list-style: none; padding: 0; flex-wrap: wrap; }
    ol.states li { padding: .25rem .6rem; border-radius: 999px; background: #f3f4f6; font-size: .85rem; }
    ol.states li.done { background: #d1fae5; } ol.states li.current { background: #2563eb; color: #fff; }
    ol.states li.failed { background: #fee2e2; color: #991b1b; }
    #error { color: #b91c1c; } table { border-collapse: collapse; } td { padding: .2rem .8rem .2rem 0; }
  </style>
</head>
<body>
  <h1>Upload users CSV</h1>
  <div class="card">
    <input type="file" id="file" accept=".csv,text/csv">
    <button id="upload" disabled>Upload</button>
    <p id="message"></p><p id="error"></p>
    <ol class="states" id="states"></ol>
    <table id="counts"></table>
    <ul id="rejections"></ul>
  </div>
  <script src="config.js"></script>
  <script src="app.js"></script>
</body>
</html>
```

`ui/app.js`:
```js
// Hash → presign → direct S3 POST → poll status. crypto.subtle needs HTTPS (CloudFront) or localhost.
const STATES = ["pending", "processing", "ingested", "matching", "matched", "notified"];
const TERMINAL = new Set(["notified", "failed"]);
const $ = (id) => document.getElementById(id);
const api = (path) => `${window.API_BASE.replace(/\/$/, "")}${path}`;

async function sha256Hex(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function render(batch) {
  const failed = batch.status === "failed";
  const idx = STATES.indexOf(batch.status);
  $("states").innerHTML = STATES.map((s, i) => {
    const cls = failed ? "" : i < idx ? "done" : i === idx ? "current" : "";
    return `<li class="${cls}">${s}</li>`;
  }).join("") + (failed ? `<li class="failed">failed</li>` : "");
  const rows = [["Rows", batch.rows_total], ["Valid", batch.rows_valid], ["Rejected", batch.rows_rejected]];
  $("counts").innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v ?? "—"}</td></tr>`).join("");
  $("rejections").innerHTML = (batch.top_rejections || [])
    .map((r) => `<li>${r.count} × ${r.reason}</li>`).join("");
  $("error").textContent = batch.error || "";
}

async function poll(batchId) {
  const started = Date.now();
  while (Date.now() - started < 10 * 60 * 1000) {
    const res = await fetch(api(`/status/${batchId}`));
    const batch = await res.json();
    if (!res.ok) throw new Error(batch.error || `status ${res.status}`);
    render(batch);
    if (TERMINAL.has(batch.status)) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function upload(file) {
  $("error").textContent = "";
  $("message").textContent = "Hashing…";
  const sha256 = await sha256Hex(file);
  const res = await fetch(api("/upload-url"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename: file.name, size: file.size, sha256 }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `presign failed (${res.status})`);
  if (data.duplicate) {
    $("message").textContent = `Already uploaded — showing batch ${data.batch_id}`;
  } else {
    $("message").textContent = "Uploading…";
    const form = new FormData();
    Object.entries(data.upload.fields).forEach(([k, v]) => form.append(k, v));
    form.append("file", file); // must be the last field
    const up = await fetch(data.upload.url, { method: "POST", body: form });
    if (!up.ok) throw new Error(`S3 upload failed (${up.status})`);
    $("message").textContent = `Uploaded — batch ${data.batch_id}`;
  }
  await poll(data.batch_id);
}

$("file").addEventListener("change", () => { $("upload").disabled = !$("file").files.length; });
$("upload").addEventListener("click", () => {
  upload($("file").files[0]).catch((e) => { $("error").textContent = e.message; });
});
```

Add `ui/config.js` to `.gitignore` under "Local data / artifacts".

- [ ] **Step 2: Smoke-test it locally against a stub API**

Run: `printf 'window.API_BASE = "http://localhost:9999";\n' > ui/config.js && (cd ui && python3 -m http.server 8000)`, then open `http://localhost:8000` in a browser.
Expected: the page renders. Choosing `users.csv` and clicking Upload shows "Hashing…", then an error `Failed to fetch`, because no API exists yet. The full check happens in Task 15. Stop the server with Ctrl-C.

- [ ] **Step 3: Commit**

```bash
git add ui/index.html ui/app.js .gitignore
git commit -m "feat: upload ui with client-side sha256, presigned post and status polling"
```

---

### Task 15: Deploy, end-to-end checks, and Phase 1 spikes

> **⚠️ Stop and ask the user before Step 1.** This creates billable resources: RDS, EC2 plus its public IPv4 address, and CloudFront. They're paid from the project's $100 in credits, at about $15–20/month if everything runs 24/7. RDS takes 10–15 minutes to create.

**Files:**
- Modify: `plan.md` §12 (record the spike outcomes) and §13 (status).

**Interfaces:**
- Consumes: everything above.
- Produces: a running stack, verified ingestion, and recorded answers to spec risks #1, #2 and #4, which Plans 2–5 depend on.

- [ ] **Step 1: Deploy, then push the compose file, migrate, and deploy the UI**

Run: `make deploy`
Expected: `✔ Service deployed`, listing the HttpApiUrl and the 4 functions.
Run: `make n8n-push && make migrate`
Expected: migrate returns `{"applied": ["001_ingestion"]}`.
Run: `make ui-deploy`
Expected: `upload: ui/index.html`, `app.js` and `config.js` are uploaded.

- [ ] **Step 2: Open n8n and create the webhook stub**

Install the SSM plugin once: `curl -fsSL https://s3.amazonaws.com/session-manager-downloads/plugin/latest/ubuntu_64bit/session-manager-plugin.deb -o /tmp/smp.deb && sudo dpkg -i /tmp/smp.deb`
Run: `make n8n-tunnel` (leave it running), then open `http://localhost:5678` and create the owner account.
1. Create the workflow **"B — Matcher (stub)"**: a **Webhook** node with method `POST`, path `match`, and Respond set to `Immediately`, followed by a **No Operation** node. Then **Activate** it.
2. Create the credential **Postgres "RDS loans"**:
   - Host: the `DatabaseEndpoint` output.
   - Database: `loans`. User: `loan_admin`.
   - Password: the output of `aws ssm get-parameter --name /clickpe/dev/db/password --with-decryption --query Parameter.Value --output text --profile clickpe --region ap-southeast-2`.
   - SSL: `require`.
3. Add a temporary Postgres node running `SELECT count(*) FROM users` and execute it.

Expected: it returns `0`. **This proves n8n → RDS works.**

- [ ] **Step 3: End-to-end with `users.csv`**

Open the `UiUrl` output in the browser and upload `users.csv`.
Expected:
- The status moves `pending → processing → ingested` within about 10 seconds, with Rows 10000 / Valid 10000 / Rejected 0.
- An n8n execution of the stub workflow appears. **This proves Lambda → n8n over the private IP works.**
- `SELECT webhook_sent_at IS NOT NULL FROM upload_batches` returns `true`.

- [ ] **Step 4: Duplicate upload and scale check**

Upload `users.csv` again.
Expected: "Already uploaded — showing batch …", with no new ingestion.
Upload `synthetic/users_100k.csv`.
Expected: the batch reaches `ingested` with about 1,000 rejections in the top-reasons list, and the CloudWatch log for ingest shows a duration under 60 seconds. Record the duration in `plan.md` §4.

- [ ] **Step 5: Check the DLQ wiring (configuration only)**

The real retry path takes 3 × 30 minutes, so here we only check the configuration.
Run: `aws sqs get-queue-attributes --queue-url $(aws cloudformation describe-stacks --stack-name clickpe-loan-engine-dev --query "Stacks[0].Outputs[?OutputKey=='IngestDlqUrl'].OutputValue" --output text --profile clickpe --region ap-southeast-2) --attribute-names All --profile clickpe --region ap-southeast-2`
Expected: the attributes print. Then check that the main queue's `RedrivePolicy` shows `maxReceiveCount: 3`.
Subscribe the user to alarms: `aws sns subscribe --topic-arn <AlertsTopicArn output> --protocol email --notification-endpoint <user's email> --profile clickpe --region ap-southeast-2`, then confirm the email that arrives.

- [ ] **Step 6: Spike on SES credentials for n8n (spec risk #1)**

Ask the user before running this; it creates an IAM user.
Run: `aws iam create-user --user-name clickpe-n8n-ses --profile clickpe`
- **If it succeeds:** attach an inline policy allowing `ses:SendEmail` and `ses:SendRawEmail` on `*`, then create an access key. Store the access key and secret as SSM SecureStrings at `/clickpe/dev/n8n/ses_access_key_id` and `/clickpe/dev/n8n/ses_secret_access_key`. In `plan.md` §12 #1, record "IAM user allowed".
- **If it's AccessDenied:** in `plan.md` §12 #1, record "blocked — Plan 4 uses a send-email Lambda".

- [ ] **Step 7: Spike on Gemini (spec risk #2)**

Ask the user for their Gemini API key and store it with `aws ssm put-parameter --name /clickpe/dev/gemini/api_key --type SecureString --value <key> --profile clickpe --region ap-southeast-2`.
Run: `curl -s "https://generativelanguage.googleapis.com/v1beta/models?key=$(aws ssm get-parameter --name /clickpe/dev/gemini/api_key --with-decryption --query Parameter.Value --output text --profile clickpe --region ap-southeast-2)" | python3 -c "import json,sys; [print(m['name'], m.get('supportedGenerationMethods')) for m in json.load(sys.stdin)['models']]"`
Expected: the list of models. In `plan.md` §12 #2, record the newest **flash** model that supports `generateContent` and the **embedding** model that supports `embedContent`.

- [ ] **Step 8: Check the "Instance started" trigger (spec risk #4)**

In the n8n UI, add an **n8n Trigger** node and look at its events.
Expected: "Instance started" (or something equivalent) is listed. Record the result in `plan.md` §12 #4.

- [ ] **Step 9: Stop EC2 to save credits, and commit**

Run: `aws ec2 stop-instances --instance-ids $(aws cloudformation describe-stacks --stack-name clickpe-loan-engine-dev --query "Stacks[0].Outputs[?OutputKey=='N8nInstanceId'].OutputValue" --output text --profile clickpe --region ap-southeast-2) --profile clickpe --region ap-southeast-2`
Ask the user whether to keep RDS running (about $0 under the free tier) or stop it too (`aws rds stop-db-instance`; it auto-starts after 7 days).
In `plan.md` §13, mark Plan 1 complete.
```bash
git add plan.md
git commit -m "docs: record plan 1 deployment results and spike outcomes"
```
