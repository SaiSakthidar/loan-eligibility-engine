def test_product_tables_exist(conn):
    tables = {r[0] for r in conn.execute("SELECT tablename FROM pg_tables WHERE schemaname='public'")}
    assert {"lenders", "crawl_sources", "crawl_pages", "lender_rates", "loan_products",
            "loan_product_versions", "criteria", "source_conflicts"} <= tables


def test_seeded_sources_cover_core_and_extras(conn):
    # conftest truncates tables per test, so re-run the seed migration's SQL directly
    from src.common.migrations import MIGRATIONS_DIR
    conn.execute((MIGRATIONS_DIR / "003_seed_sources.sql").read_text())
    rows = conn.execute(
        "SELECT coalesce(l.canonical_name, '(aggregator)'), s.kind::text, s.authority FROM crawl_sources s "
        "LEFT JOIN lenders l USING (lender_id) ORDER BY 1, 2").fetchall()
    assert ("(aggregator)", "aggregator_rates", 1) in rows
    assert ("HDFC Bank", "lender_eligibility", 2) in rows
    assert ("IIFL Finance", "lender_eligibility", 2) in rows and ("IIFL Finance", "lender_rates", 2) in rows
    assert len(rows) == 10


def test_bit_index_is_unique_and_bounded(conn):
    import psycopg
    import pytest
    conn.execute("INSERT INTO lenders (canonical_name, type) VALUES ('L', 'bank')")
    conn.execute("INSERT INTO crawl_sources (lender_id, kind, url, authority) "
                 "SELECT lender_id, 'lender_eligibility', 'https://x/e', 2 FROM lenders")
    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute("INSERT INTO loan_products (lender_id, source_id, segment, product_name, bit_index, criteria_confidence, content_hash) "
                     "SELECT lender_id, source_id, 'salaried', 'PL', 64, 'stated', 'h' FROM crawl_sources")


def test_reset_migration_clears_crawl_results_but_keeps_sources(conn):
    from src.common.migrations import MIGRATIONS_DIR
    conn.execute((MIGRATIONS_DIR / "003_seed_sources.sql").read_text())
    conn.execute("""INSERT INTO crawl_pages (source_id, outcome) SELECT source_id, 'parsed' FROM crawl_sources LIMIT 1""")
    conn.execute((MIGRATIONS_DIR / "006_reset_broken_crawl_run.sql").read_text())
    assert conn.execute("SELECT (SELECT count(*) FROM crawl_pages), (SELECT count(*) FROM crawl_sources)").fetchone() == (0, 10)
