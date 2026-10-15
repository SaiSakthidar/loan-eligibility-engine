import json
from decimal import Decimal

import psycopg
import pytest

from src.common.migrations import MIGRATIONS_DIR


@pytest.fixture
def seeded(conn):
    conn.execute((MIGRATIONS_DIR / "003_seed_sources.sql").read_text())
    return conn


def call(conn, fn, payload):
    return conn.execute(f"SELECT {fn}(%s::jsonb)", (json.dumps(payload),)).fetchone()[0]


def source_id(conn, url_part):
    return conn.execute("SELECT source_id FROM crawl_sources WHERE url LIKE %s", (f"%{url_part}%",)).fetchone()[0]


def variant(segment="salaried", credit=720, income=25000):
    return {"segment": segment, "product_name": "Personal Loan", "criteria_confidence": "stated",
            "notes": ["At least 2 years of employment"],
            "fields": {"credit_min": {"value": credit, "confidence": "stated", "quotes": ["credit score of 720"]},
                       "income_min": {"value": income, "confidence": "stated", "quotes": ["₹25,000"]},
                       "age_min": {"value": 21, "confidence": "stated", "quotes": ["21 to 60"]},
                       "age_max": {"value": 60, "confidence": "stated", "quotes": ["21 to 60"]}}}


def test_crawl_targets_lists_active_sources_with_origin_and_lender(seeded):
    rows = seeded.execute("SELECT url, origin, lender_name FROM crawl_targets()").fetchall()
    assert len(rows) == 10
    assert ("https://www.hdfc.bank.in/personal-loan/eligibility-criteria", "https://www.hdfc.bank.in", "HDFC Bank") in rows
    assert rows[0][2] is None  # aggregator (authority 1) is crawled first


def test_record_fetch_reports_content_change_only_when_hash_differs(seeded):
    sid = source_id(seeded, "hdfc")
    base = {"source_id": sid, "http_status": 200, "outcome": "parsed", "etag": "e1", "last_modified": None, "stats": {}}
    assert call(seeded, "record_fetch", base | {"content_hash": "h1"}) == {"changed": True}
    assert call(seeded, "record_fetch", base | {"content_hash": "h1"}) == {"changed": False}  # Review Focus #2
    assert call(seeded, "record_fetch", base | {"content_hash": "h2"}) == {"changed": True}


def test_move_source_updates_url_and_keeps_history(seeded):
    sid = source_id(seeded, "axis")
    assert call(seeded, "move_source", {"source_id": sid, "url": "https://www.axis.bank.in/new"}) == {"moved": True}
    assert seeded.execute("SELECT url, moved_from FROM crawl_sources WHERE source_id=%s", (sid,)).fetchone() == (
        "https://www.axis.bank.in/new", "https://www.axis.bank.in/loans/personal-loan/eligibility-documentations")


def test_aggregator_rates_resolve_lenders_by_alias(seeded):
    sid = source_id(seeded, "bankbazaar")
    out = call(seeded, "upsert_lender_rates", {"source_id": sid, "rows": [
        {"lender": "HDFC Bank", "rate_min": 9.99, "rate_max": 24, "fee_pct": None, "fee_flat": 6500,
         "fee_plus_gst": True, "quote": "HDFC Bank | 9.99% p.a. to 24.00% p.a. | Rs. 6,500 + GST"},
        {"lender": "Bank of Maharashtra", "rate_min": 8.75, "rate_max": None, "fee_pct": 1, "fee_flat": None,
         "fee_plus_gst": False, "quote": "x"}]})
    assert out == {"saved": 1, "unknown_lenders": ["Bank of Maharashtra"]}


def test_lender_rates_page_uses_its_own_lender(seeded):
    sid = source_id(seeded, "iifl.com/personal-loans/interest")
    out = call(seeded, "upsert_lender_rates", {"source_id": sid, "rows": [
        {"rate_min": 12, "rate_max": 28, "quote": "Interest Rate 12% - 28%(Fixed)"}]})
    assert out["saved"] == 1


def test_upsert_variants_allocates_bits_and_versions_only_on_change(seeded):
    sid = source_id(seeded, "hdfc")
    first = call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant()], "criteria": []})
    assert len(first["changed"]) == 1
    pid = first["changed"][0]
    again = call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant()], "criteria": []})
    assert again == {"changed": [], "unchanged": 1, "deactivated": []}
    bumped = call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant(credit=750)], "criteria": []})
    assert bumped["changed"] == [pid]
    assert seeded.execute("SELECT credit_min, bit_index IS NOT NULL FROM loan_products WHERE product_id=%s", (pid,)).fetchone() == (750, True)
    assert seeded.execute("SELECT version, changed_fields FROM loan_product_versions WHERE product_id=%s ORDER BY version",
                          (pid,)).fetchall() == [(1, ["*"]), (2, ["credit_min"])]


def test_segment_dropped_from_a_parsed_page_is_deactivated_and_frees_its_bit(seeded):
    sid = source_id(seeded, "icici")
    both = call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "criteria": [],
                                                    "variants": [variant("salaried"), variant("self_employed")]})
    se_id = max(both["changed"])
    out = call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant("salaried")], "criteria": []})
    assert out["deactivated"] == [se_id]
    assert seeded.execute("SELECT is_active, bit_index FROM loan_products WHERE product_id=%s", (se_id,)).fetchone() == (False, None)


def test_out_of_range_field_is_rejected(seeded):  # Review Focus #3 (DB backstop)
    sid = source_id(seeded, "hdfc")
    with pytest.raises(psycopg.errors.CheckViolation):
        call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "criteria": [], "variants": [variant(credit=1000)]})


def test_more_than_64_variants_fails_loudly(seeded):  # Review Focus #5
    seeded.execute("""INSERT INTO lenders (canonical_name, type) SELECT 'L' || g, 'bank' FROM generate_series(1, 33) g""")
    seeded.execute("""INSERT INTO crawl_sources (lender_id, kind, url, authority)
                      SELECT lender_id, 'lender_eligibility', 'https://x/' || lender_id, 2 FROM lenders WHERE canonical_name LIKE 'L%'""")
    sids = [r[0] for r in seeded.execute("SELECT source_id FROM crawl_sources WHERE url LIKE 'https://x/%' ORDER BY 1")]
    for sid in sids[:32]:
        call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "criteria": [],
                                                 "variants": [variant("salaried"), variant("self_employed")]})
    with pytest.raises(psycopg.errors.RaiseException, match="no free bit_index"):
        call(seeded, "upsert_product_variants", {"source_id": sids[32], "url": "u", "variants": [variant()], "criteria": []})


def test_finish_run_deactivates_only_after_three_misses(seeded):  # Review Focus #1
    sid = source_id(seeded, "hdfc")
    pid = call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant()], "criteria": []})["changed"][0]
    for expected_missed in (1, 2):
        start = seeded.execute("SELECT now() + interval '1 second'").fetchone()[0]
        out = call(seeded, "finish_crawl_run", {"run_started": start.isoformat()})
        assert out["missed"] == [pid] and out["deactivated"] == []
    start = seeded.execute("SELECT now() + interval '1 second'").fetchone()[0]
    assert call(seeded, "finish_crawl_run", {"run_started": start.isoformat()})["deactivated"] == [pid]


def test_effective_products_prefers_lender_rates_and_logs_conflict(seeded):
    hdfc_elig, bb = source_id(seeded, "hdfc"), source_id(seeded, "bankbazaar")
    call(seeded, "upsert_product_variants", {"source_id": hdfc_elig, "url": "u", "variants": [variant()], "criteria": []})
    call(seeded, "upsert_lender_rates", {"source_id": bb, "rows": [{"lender": "HDFC Bank", "rate_min": 9.99, "rate_max": 24, "quote": "q"}]})
    seeded.execute("""INSERT INTO lender_rates (lender_id, source_id, rate_min, rate_max, quote)
                      SELECT lender_id, %s, 10.85, 24, 'own page' FROM lenders WHERE canonical_name='HDFC Bank'""", (hdfc_elig,))
    start = seeded.execute("SELECT now() - interval '1 hour'").fetchone()[0]
    call(seeded, "finish_crawl_run", {"run_started": start.isoformat()})
    assert seeded.execute("SELECT rate_min, rate_authority FROM effective_products").fetchone() == (Decimal("10.85"), 2)
    assert seeded.execute("SELECT field, resolved_value, rule FROM source_conflicts").fetchone() == (
        "rate_min", "10.85", "lender page (authority 2) beats aggregator (authority 1)")


@pytest.mark.parametrize("outcome", ["unchanged", "not_modified"])
def test_unchanged_page_keeps_its_products_seen(seeded, outcome):
    # Live run #8: every page unchanged → all 8 products counted as missed (would deactivate after 3 quiet days).
    sid = source_id(seeded, "hdfc")
    pid = call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant()], "criteria": []})["changed"][0]
    start = seeded.execute("SELECT now() + interval '1 second'").fetchone()[0]
    seeded.execute("SELECT pg_sleep(1.1)")
    call(seeded, "record_fetch", {"source_id": sid, "http_status": 200, "outcome": outcome, "content_hash": None, "stats": {}})
    assert call(seeded, "finish_crawl_run", {"run_started": start.isoformat()})["missed"] == []
    assert pid  # product still active


def test_failed_fetch_does_not_count_as_seen(seeded):
    sid = source_id(seeded, "hdfc")
    call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant()], "criteria": []})
    start = seeded.execute("SELECT now() + interval '1 second'").fetchone()[0]
    seeded.execute("SELECT pg_sleep(1.1)")
    call(seeded, "record_fetch", {"source_id": sid, "http_status": 503, "outcome": "error", "content_hash": None, "stats": {}})
    assert len(call(seeded, "finish_crawl_run", {"run_started": start.isoformat()})["missed"]) == 1


def test_new_quote_wording_with_same_values_is_not_a_new_version(seeded):
    # Live run #10: Gemini quoted a different sentence for identical values → spurious version.
    sid = source_id(seeded, "hdfc")
    call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [variant()], "criteria": []})
    reworded = variant(); reworded["fields"]["credit_min"]["quotes"] = ["a different sentence saying 720"]
    assert call(seeded, "upsert_product_variants", {"source_id": sid, "url": "u", "variants": [reworded], "criteria": []})["unchanged"] == 1
