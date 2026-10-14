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
