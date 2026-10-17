import csv
import json
import random
import time
from decimal import Decimal
from pathlib import Path

import pytest

from scripts.synth import generate_rows
from src.common.migrations import MIGRATIONS_DIR
from src.common.webhook import sign
from src.ingest.loader import load_users
from src.ingest.validation import RowError, validate_row

BATCH = "00000000-0000-4000-8000-0000000000aa"
LENDERS = ["HDFC Bank", "ICICI Bank", "Axis Bank", "IIFL Finance", "Aditya Birla Capital", "Poonawalla Fincorp"]
USERS_CSV = Path(__file__).resolve().parents[2] / "users.csv"


def call(conn, fn, payload=None):
    return conn.execute(f"SELECT {fn}(%s::jsonb)", (json.dumps(payload or {}),)).fetchone()[0]


@pytest.fixture
def world(conn):
    conn.execute((MIGRATIONS_DIR / "003_seed_sources.sql").read_text())
    conn.execute("INSERT INTO upload_batches (batch_id, filename, size_bytes, s3_key, file_sha256, status) "
                 "VALUES (%s, 't.csv', 1, 'uploads/t.csv', repeat('a', 64), 'ingested')", (BATCH,))
    return conn


def add_product(conn, bit, lender=None, segment="salaried", income=None, credit=None, age_min=None, age_max=None,
                maturity=None, rate=(10.0, 20.0), fee_pct=2, confidence="stated"):
    lender = lender or LENDERS[bit % len(LENDERS)]
    lender_id, source_id = conn.execute(
        "SELECT l.lender_id, s.source_id FROM lenders l JOIN crawl_sources s USING (lender_id) "
        "WHERE l.canonical_name = %s AND s.kind = 'lender_eligibility'", (lender,)).fetchone()
    pid = conn.execute(
        "INSERT INTO loan_products (lender_id, source_id, segment, product_name, bit_index, min_income, credit_min, "
        "age_min, age_max, max_age_at_maturity, criteria_confidence, content_hash) "
        "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'h') RETURNING product_id",
        (lender_id, source_id, segment, f"PL{bit}", bit, income, credit, age_min, age_max, maturity, confidence)).fetchone()[0]
    conn.execute(
        "INSERT INTO lender_rates (lender_id, source_id, rate_min, rate_max, fee_pct, quote) VALUES (%s, %s, %s, %s, %s, 'q') "
        "ON CONFLICT (lender_id, source_id) DO UPDATE SET rate_min = EXCLUDED.rate_min, rate_max = EXCLUDED.rate_max",
        (lender_id, source_id, rate[0], rate[1], fee_pct))
    return pid


def add_users(conn, rows):  # (user_id, income, credit, employment, age)
    with conn.cursor() as cur:
        cur.executemany(
            "INSERT INTO users (user_id, name, email, monthly_income, credit_score, employment_status, age, last_batch_id) "
            "VALUES (%s, 'n', %s, %s, %s, %s, %s, %s)", [(u, f"{u}@e.com", i, c, e, a, BATCH) for u, i, c, e, a in rows])


def reset_batch(conn):
    conn.execute("UPDATE upload_batches SET status = 'ingested' WHERE batch_id = %s", (BATCH,))


def run_pipeline(conn, mode="user_delta"):
    batch = BATCH if mode == "user_delta" else None
    rid = call(conn, "start_match_run", {"mode": mode, "batch_id": batch})["run_id"]
    cid = call(conn, "compile_product_masks", {"run_id": rid})["compilation_id"]
    call(conn, "assign_user_classes", {"run_id": rid, "compilation_id": cid, "batch_id": batch})
    call(conn, "build_class_eligibility", {"run_id": rid, "compilation_id": cid})
    call(conn, "rank_class_offers", {"run_id": rid, "compilation_id": cid})
    fan = call(conn, "fan_out_matches", {"run_id": rid, "compilation_id": cid})
    call(conn, "finish_match_run", {"run_id": rid, "batch_id": batch})
    return rid, fan


def mask_pairs(conn):
    return set(conn.execute(
        "SELECT uc.user_id, p.product_id FROM user_class uc JOIN matching_products p "
        "ON (uc.mask & (1::bigint << p.bit_index)) <> 0").fetchall())


def brute_pairs(conn):
    return set(conn.execute("SELECT user_id, product_id FROM brute_force_matches()").fetchall())


def match_pairs(conn):
    return set(conn.execute("SELECT user_id, product_id FROM matches").fetchall())


def test_loan_terms_maths(world):
    t = world.execute("SELECT * FROM loan_terms(87500, 750, 36, 10, 20, 2, NULL, NULL)").fetchone()
    est_rate, tenure, max_loan, ref_amount, emi, apr = t
    assert (est_rate, tenure, max_loan, ref_amount) == (Decimal("15.00"), 60, Decimal(1750000), Decimal(500000))
    r = 15 / 1200
    assert abs(emi - round(500000 * r / (1 - (1 + r) ** -60))) <= 1
    assert apr == Decimal("15.47")          # 15 + (2% * 1.18 GST) / 5 years
    assert world.execute("SELECT tenure_months FROM loan_terms(87500, 750, 59, 10, 20, 2, NULL, NULL)").fetchone()[0] == 12
    assert world.execute("SELECT tenure_months FROM loan_terms(87500, 750, 60, 10, 20, 2, NULL, NULL)").fetchone()[0] is None


def test_verify_webhook(world):  # Review Focus #3
    world.execute("INSERT INTO app_config (key, value) VALUES ('webhook_secret', 's3cret')")
    body, ts = '{"batch_id":"b1"}', str(int(time.time()))
    good = {"signature": sign("s3cret", ts, body.encode()), "timestamp": ts, "body": body}
    assert call(world, "verify_webhook", good)["ok"] is True
    assert call(world, "verify_webhook", good | {"body": '{"batch_id":"b2"}'}) == {"ok": False, "reason": "bad signature"}
    old = str(int(time.time()) - 1000)
    assert call(world, "verify_webhook", {"signature": sign("s3cret", old, body.encode()), "timestamp": old, "body": body}) == {
        "ok": False, "reason": "stale timestamp"}
    assert call(world, "verify_webhook", {"signature": "x", "timestamp": "abc", "body": body})["reason"] == "malformed headers"


def test_masks_and_matches_hand_computed(world):
    add_product(world, 0, income=25000, credit=720, age_min=21, age_max=60)            # eff age 21..59
    add_product(world, 1, income=40000, credit=700, age_min=23)                        # eff age 23..59
    add_product(world, 2, segment="self_employed", credit=700, age_min=25, maturity=65)  # eff age 25..64
    add_users(world, [("u1", 30000, 730, "salaried", 30), ("u2", 90000, 705, "salaried", 30),
                      ("u3", 90000, 750, "salaried", 22), ("u4", 90000, 750, "salaried", 45),
                      ("u5", 20000, 710, "self_employed", 30), ("u6", 20000, 710, "business", 30),
                      ("u7", 90000, 800, "unemployed", 30), ("u8", 90000, 750, "salaried", 60),
                      ("u9", 20000, 690, "self_employed", 40)])
    run_pipeline(world)
    bit_of = {pid: b for pid, b in world.execute("SELECT product_id, bit_index FROM loan_products")}
    got = {}
    for u, pid in mask_pairs(world):
        got.setdefault(u, set()).add(bit_of[pid])
    assert got == {"u1": {0}, "u2": {1}, "u3": {0}, "u4": {0, 1}, "u5": {2}, "u6": {2}}
    assert mask_pairs(world) == brute_pairs(world)
    assert match_pairs(world) <= mask_pairs(world) and {u for u, _ in match_pairs(world)} == set(got)


def test_lossless_equals_brute_force_on_random_edge_world(world):
    rng = random.Random(11)
    for bit in range(6):
        add_product(world, bit, segment=rng.choice(["salaried", "self_employed"]),
                    income=rng.choice([None, 15000, 25000, 40000]), credit=rng.choice([None, 650, 700, 720, 750]),
                    age_min=rng.choice([None, 21, 23, 25]), age_max=rng.choice([None, 58, 60]), maturity=rng.choice([None, 60, 65]))
    edge = lambda *vals: rng.choice(vals + (None,))
    rows = []
    for i in range(3000):
        rows.append((f"r{i}", edge(14999, 15000, 24999, 25000, 39999, 40000) or rng.randint(8000, 150000),
                     edge(649, 650, 699, 700, 719, 720, 749, 750) or rng.randint(550, 850),
                     rng.choice(["salaried", "self_employed", "business", "unemployed", "student"]),
                     edge(20, 21, 22, 23, 24, 25, 57, 58, 59, 60, 61, 64, 65, 66) or rng.randint(21, 66)))
    add_users(world, rows)
    run_pipeline(world)
    assert mask_pairs(world) == brute_pairs(world)


@pytest.mark.skipif(not USERS_CSV.exists(), reason="the assignment's users.csv is not in the repo; place it in the repo root to run this test")
def test_lossless_on_real_users_csv_with_live_like_products(world):
    live = [{"income": 25000, "credit": 720, "age_min": 21, "age_max": 60}, {"income": 30000, "credit": 700, "age_min": 18, "age_max": 58},
            {"segment": "self_employed", "income": 30000, "credit": 700, "age_min": 23, "maturity": 65}, {"income": 15000, "maturity": 60},
            {"age_min": 23, "age_max": 60, "maturity": 60}, {"segment": "self_employed", "age_min": 25, "age_max": 60, "maturity": 65},
            {"income": 40000, "credit": 700, "age_min": 21, "age_max": 60}, {"income": 25000, "credit": 700, "age_min": 21, "age_max": 60}]
    for bit, kw in enumerate(live):
        add_product(world, bit, **kw)
    rows = []
    with USERS_CSV.open(newline="", encoding="utf-8-sig") as f:
        for n, raw in enumerate(csv.DictReader(f), start=2):
            rows.append((n, validate_row(raw)))
    with world.transaction():
        load_users(world, BATCH, rows)
    synth = []
    for n, raw in enumerate(generate_rows(5000, seed=3, messy_rate=0), start=100000):
        try:
            synth.append((n, validate_row(raw)))
        except RowError:
            pass
    with world.transaction():
        load_users(world, BATCH, synth)
    rid, _fan = run_pipeline(world)
    assert mask_pairs(world) == brute_pairs(world)
    run = world.execute("SELECT classes, products, naive_pairs, class_pairs, mask_ops, llm_calls FROM match_runs WHERE run_id=%s", (rid,)).fetchone()
    total_users = world.execute("SELECT count(*) FROM users").fetchone()[0]
    assert run[0] < 600 and run[1] == 8 and run[5] == 0          # classes, products, llm_calls
    assert run[2] == total_users * 8 and total_users > 14000      # naive pairs = users x products
    assert run[3] == run[0] * run[1] and run[4] == run[0] * 3


def test_threshold_change_flips_only_affected_users_and_rate_change_flips_no_bits(world):  # Review Focus #4
    add_product(world, 0, income=25000, credit=720, age_min=21, age_max=60)
    add_product(world, 1, income=40000, credit=700, age_min=23)
    rng = random.Random(5)
    add_users(world, [(f"x{i}", rng.randint(15000, 90000), rng.randint(650, 800), "salaried", rng.randint(21, 58)) for i in range(800)])
    run_pipeline(world)
    before = brute_pairs(world)
    world.execute("UPDATE loan_products SET min_income = 60000 WHERE bit_index = 0")
    _, fan = run_pipeline(world, "product_delta")
    after = brute_pairs(world)
    assert mask_pairs(world) == after and fan["bits_lost"] == len(before - after) > 0 and fan["bits_gained"] == 0
    flipped = {u for u, _ in before ^ after}
    changed_users = {r[0] for r in world.execute("SELECT user_id FROM match_changes WHERE old_mask IS DISTINCT FROM new_mask")}
    assert flipped <= changed_users and fan["users_changed"] >= len(flipped)   # classes whose offers re-rank also rewrite
    world.execute("UPDATE lender_rates SET rate_min = rate_min + 1, rate_max = rate_max + 1")
    _, fan2 = run_pipeline(world, "product_delta")
    assert fan2["bits_gained"] == 0 and fan2["bits_lost"] == 0 and fan2["users_changed"] > 0
    assert mask_pairs(world) == brute_pairs(world) == after


def test_changed_user_attributes_are_rematched(world):  # Review Focus #1
    add_product(world, 0, income=50000, credit=700, age_min=21, age_max=60)
    add_users(world, [("a", 20000, 720, "salaried", 30)])
    run_pipeline(world)
    assert match_pairs(world) == set()
    world.execute("UPDATE users SET monthly_income = 80000 WHERE user_id = 'a'")   # a later upload raised the income
    reset_batch(world)
    run_pipeline(world)
    assert len(match_pairs(world)) == 1


def test_notified_matches_survive_and_empty_catalogue_is_safe(world):  # Review Focus #2
    add_users(world, [("a", 80000, 750, "salaried", 30)])
    _rid, fan = run_pipeline(world)                      # no products at all
    assert match_pairs(world) == set() and fan["matches_written"] == 0
    add_product(world, 0, income=25000)
    reset_batch(world)
    run_pipeline(world)
    world.execute("UPDATE matches SET notified_at = now(), notify_channel = 'dry_run'")
    world.execute("UPDATE lender_rates SET rate_min = 9, rate_max = 18")
    run_pipeline(world, "product_delta")
    assert world.execute("SELECT notified_at IS NOT NULL, est_rate FROM matches").fetchone()[0] is True
    # a product without any published rate is never offered
    world.execute("DELETE FROM lender_rates")
    world.execute("UPDATE user_class SET offers_hash = NULL")
    run_pipeline(world, "product_delta")
    assert world.execute("SELECT count(*) FROM matches WHERE notified_at IS NULL").fetchone() == (0,)
