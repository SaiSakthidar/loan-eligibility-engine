import psycopg
import pytest


@pytest.mark.db
def test_local_postgres_is_reachable(admin_url):
    with psycopg.connect(admin_url) as conn:
        assert conn.execute("SELECT 1").fetchone() == (1,)
