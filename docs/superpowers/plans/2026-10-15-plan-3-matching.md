# Plan 3: Workflow B (bitmask cohort matching) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline). Steps use checkbox (`- [ ]`) syntax.

**Goal:** Match users to the crawled loan products with **zero LLM calls**: users collapse into equivalence classes, each product is one bit, class eligibility is `m_income & m_credit & m_age & m_employment`, and a per-user diff (XOR on the stored masks) decides who actually needs rewriting.

**Architecture:** All logic is PL/pgSQL and SQL (unit-tested in pytest against local Postgres). n8n only orchestrates: webhook → verify HMAC → start run → compile → assign classes → class eligibility → rank → fan out → finish. Workflow A hands changed products to B (`product_delta`).

**Tech Stack:** PostgreSQL 16 (pgcrypto, `width_bucket`, `bit_count`), n8n 2.43.5, pytest, node:test.

**Spec:** `/home/sksai/Desktop/ClickPe/plan.md` §5 Workflow B, §6 (the Treasure Hunt), §7 (domain features).

## Global Constraints
- **No LLM in matching.** `match_runs.llm_calls` stays 0.
- **Masks are `bigint`** (one bit per active product variant, `bit_index` 0–63).
- **Eligibility rule (the reference is `brute_force_matches()`):** `user_segment(employment) = product.segment` AND income ≥ `min_income` AND credit ≥ `credit_min` AND age ≥ `age_min` AND age ≤ `age_max_eff`, where `age_max_eff = LEAST(age_max, COALESCE(max_age_at_maturity, 60) − 1)`. Every optimization must equal it exactly.
- **Employment mapping (documented assumption):** salaried → salaried; self_employed and business → self_employed; unemployed and student → no product.
- **`class_key`** is a `bigint`: `income_bucket + 1000·credit_bucket + 1e6·age_bucket + 1e9·employment_bucket`.
- **Every function n8n calls takes one `jsonb` argument and returns `jsonb`.**
- **Notified matches are never deleted or reset.**
- **The webhook signature format is Plan 1's:** HMAC-SHA256 over `"<timestamp>." + compact sorted-key JSON body`, with a 5-minute timestamp window.
- **No commit trailers; few, milestone commits** (user preferences).

## Review Focus
1. A user who changes attributes in a later upload must be re-classed and re-matched. *Pinned: Task 1, `test_changed_user_attributes_are_rematched`.*
2. An empty product set, or products with no rates, must not crash and must produce no matches. *Pinned: Task 1.*
3. A signature replay with an old timestamp, or a body altered after signing, must be rejected. *Pinned: Task 1 `test_verify_webhook`.*
4. A rate-only change must re-rank without changing any eligibility bit. *Pinned: Task 1.*

---

### Task 1: Matching schema, functions and tests

**Files:**
- Create: `db/migrations/009_matching_schema.sql`, `db/migrations/010_matching_functions.sql`, `tests/db/test_matching.py`
- Modify: `tests/conftest.py` (do not truncate `domain_config`)

**Interfaces:**
- Produces functions (each `(p jsonb) → jsonb`): `verify_webhook`, `start_match_run`, `compile_product_masks`, `assign_user_classes`, `build_class_eligibility`, `rank_class_offers`, `fan_out_matches`, `finish_match_run`; plus `cfg(text)`, `emi_for`, `loan_terms(...)`, `user_segment`, view `matching_products`, `brute_force_matches()`.
- Tables: `app_config`, `domain_config`, `mask_compilations`, `dim_masks`, `user_class`, `class_eligibility`, `class_offers`, `match_runs`, `match_changes`, `matches`.

- [ ] **Step 1: Write the failing tests**

In `tests/conftest.py`, change the truncate query so config tables survive:
```python
                "WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations', 'domain_config')"
```

`tests/db/test_matching.py`:
```python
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
    assert (est_rate, tenure, max_loan, ref_amount) == (Decimal("15.00"), 60, Decimal("1750000"), Decimal("500000"))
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


def test_lossless_on_real_users_csv_with_live_like_products(world):
    live = [dict(income=25000, credit=720, age_min=21, age_max=60), dict(income=30000, credit=700, age_min=18, age_max=58),
            dict(segment="self_employed", income=30000, credit=700, age_min=23, maturity=65), dict(income=15000, maturity=60),
            dict(age_min=23, age_max=60, maturity=60), dict(segment="self_employed", age_min=25, age_max=60, maturity=65),
            dict(income=40000, credit=700, age_min=21, age_max=60), dict(income=25000, credit=700, age_min=21, age_max=60)]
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
    rid, fan = run_pipeline(world)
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
    rid, fan = run_pipeline(world)                      # no products at all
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
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `export DOCKER_CONTEXT=default && make test`
Expected: FAIL with `UndefinedTable` / `UndefinedFunction` (nothing from this task exists yet).

- [ ] **Step 3: Write the schema migration**

`db/migrations/009_matching_schema.sql`:
```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);   -- webhook_secret is synced here by the migrate Lambda (n8n 2.x blocks env access in Code nodes)

CREATE TABLE domain_config (
  key   TEXT PRIMARY KEY,
  value NUMERIC NOT NULL,
  note  TEXT NOT NULL
);
INSERT INTO domain_config VALUES
  ('foir_low',            0.40,   'FOIR for income < 50,000 (assumption: typical Indian lender range 40-50%)'),
  ('foir_mid',            0.50,   'FOIR for income 50,000-99,999'),
  ('foir_high',           0.55,   'FOIR for income >= 100,000'),
  ('income_multiple_cap', 20,     'Maximum loan as a multiple of monthly income'),
  ('max_tenure_months',   60,     'Longest tenure used in estimates'),
  ('min_tenure_months',   12,     'Shortest tenure; the applicant must be able to finish by the maturity age'),
  ('default_maturity_age',60,     'Used when a lender states no maximum age at maturity'),
  ('reference_loan',      500000, 'Illustrative loan amount for the EMI / APR figures'),
  ('rate_spread_default', 6,      'Assumed spread (pp) above the minimum when a lender publishes only "from X%"'),
  ('gst_pct',             18,     'GST applied to the processing fee');

CREATE TABLE mask_compilations (
  compilation_id SERIAL PRIMARY KEY,
  signature      TEXT NOT NULL UNIQUE,
  breakpoints    JSONB NOT NULL,
  product_bits   JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE dim_masks (
  compilation_id INT NOT NULL REFERENCES mask_compilations ON DELETE CASCADE,
  dim            TEXT NOT NULL CHECK (dim IN ('income', 'credit', 'age', 'employment')),
  bucket         INT NOT NULL,
  mask           BIGINT NOT NULL,
  PRIMARY KEY (compilation_id, dim, bucket)
);

CREATE TABLE user_class (            -- mask / offers_hash hold the *previous* result until fan-out rewrites them
  user_id        TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  class_key      BIGINT NOT NULL,
  compilation_id INT NOT NULL REFERENCES mask_compilations,
  mask           BIGINT,
  offers_hash    TEXT
);
CREATE INDEX user_class_compilation ON user_class (compilation_id, class_key);

CREATE TABLE class_eligibility (
  compilation_id INT NOT NULL REFERENCES mask_compilations ON DELETE CASCADE,
  class_key      BIGINT NOT NULL,
  mask           BIGINT NOT NULL,
  user_count     INT NOT NULL,
  rep_income     NUMERIC NOT NULL,     -- conservative representatives: lowest income and credit, oldest age
  rep_credit     INT NOT NULL,
  rep_age        INT NOT NULL,
  offers_hash    TEXT,
  PRIMARY KEY (compilation_id, class_key)
);

CREATE TABLE match_runs (
  run_id          SERIAL PRIMARY KEY,
  mode            TEXT NOT NULL CHECK (mode IN ('user_delta', 'product_delta')),
  batch_id        UUID,
  compilation_id  INT,
  users_in_scope  INT,
  classes         INT,
  products        INT,
  naive_pairs     BIGINT,              -- what a per-user brute force would evaluate
  class_pairs     INT,                 -- class x product pairs evaluated by mask lookups
  mask_ops        INT,                 -- 3 bitwise ANDs per class
  users_changed   INT,
  classes_changed INT,
  bits_gained     BIGINT,
  bits_lost       BIGINT,
  matches_written INT,
  matches_deleted INT,
  llm_calls       INT NOT NULL DEFAULT 0,
  ms_per_stage    JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ
);

CREATE TABLE class_offers (
  run_id        INT NOT NULL REFERENCES match_runs ON DELETE CASCADE,
  class_key     BIGINT NOT NULL,
  product_id    INT NOT NULL REFERENCES loan_products,
  roles         TEXT[] NOT NULL,        -- cheapest | most_likely | largest
  est_rate      NUMERIC(5,2) NOT NULL,
  apr           NUMERIC(5,2) NOT NULL,
  max_loan      NUMERIC(12,0) NOT NULL,
  tenure_months SMALLINT NOT NULL,
  PRIMARY KEY (run_id, class_key, product_id)
);

CREATE TABLE match_changes (            -- audit of what each run rewrote (old vs new eligibility mask)
  run_id    INT NOT NULL REFERENCES match_runs ON DELETE CASCADE,
  user_id   TEXT NOT NULL,
  class_key BIGINT NOT NULL,
  old_mask  BIGINT,
  new_mask  BIGINT NOT NULL,
  new_hash  TEXT,
  PRIMARY KEY (run_id, user_id)
);

CREATE TABLE matches (
  user_id       TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  product_id    INT NOT NULL REFERENCES loan_products,
  roles         TEXT[] NOT NULL,
  est_rate      NUMERIC(5,2) NOT NULL,
  apr           NUMERIC(5,2) NOT NULL,
  ref_amount    NUMERIC(12,0) NOT NULL,
  emi           NUMERIC(12,0) NOT NULL,
  tenure_months SMALLINT NOT NULL,
  max_loan      NUMERIC(12,0) NOT NULL,
  reasons       JSONB NOT NULL DEFAULT '{}',
  confidence    TEXT NOT NULL CHECK (confidence IN ('strong', 'likely')),
  run_id        INT REFERENCES match_runs,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  notified_at   TIMESTAMPTZ,
  notify_channel TEXT CHECK (notify_channel IN ('ses', 'dry_run')),
  ses_message_id TEXT,
  PRIMARY KEY (user_id, product_id)
);
CREATE INDEX matches_unnotified ON matches (user_id) WHERE notified_at IS NULL;
```

- [ ] **Step 4: Write the functions migration**

`db/migrations/010_matching_functions.sql`:
```sql
CREATE FUNCTION cfg(k text) RETURNS numeric LANGUAGE sql STABLE AS $$ SELECT value FROM domain_config WHERE key = k $$;

CREATE FUNCTION emi_for(principal numeric, annual_rate numeric, months int) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN months <= 0 OR principal <= 0 THEN 0
              WHEN annual_rate <= 0 THEN principal / months
              ELSE principal * (annual_rate / 1200) / (1 - power(1 + annual_rate / 1200, -months)) END
$$;

CREATE FUNCTION loan_terms(income numeric, credit int, age int, rate_min numeric, rate_max numeric, fee_pct numeric,
                           fee_flat numeric, maturity int,
                           OUT est_rate numeric, OUT tenure_months int, OUT max_loan numeric, OUT ref_amount numeric,
                           OUT emi numeric, OUT apr numeric)
LANGUAGE plpgsql STABLE AS $$
DECLARE hi numeric; t numeric; mat int; foir numeric; r numeric; cap numeric; fee numeric;
BEGIN
  hi := COALESCE(rate_max, rate_min + cfg('rate_spread_default'));
  t := (850 - LEAST(GREATEST(credit, 650), 850)) / 200.0;        -- better credit → nearer the advertised minimum
  est_rate := round(rate_min + t * (hi - rate_min), 2);
  mat := COALESCE(maturity, cfg('default_maturity_age')::int);
  tenure_months := LEAST(cfg('max_tenure_months')::int, GREATEST(0, (mat - age) * 12));
  IF tenure_months < cfg('min_tenure_months') THEN
    tenure_months := NULL; est_rate := NULL; RETURN;               -- cannot finish before the maturity age
  END IF;
  foir := CASE WHEN income < 50000 THEN cfg('foir_low') WHEN income < 100000 THEN cfg('foir_mid') ELSE cfg('foir_high') END;
  r := est_rate / 1200;
  cap := income * foir * (1 - power(1 + r, -tenure_months)) / r;
  max_loan := floor(LEAST(cap, income * cfg('income_multiple_cap')) / 1000) * 1000;
  ref_amount := LEAST(max_loan, cfg('reference_loan'));
  emi := round(emi_for(ref_amount, est_rate, tenure_months));
  fee := COALESCE(fee_pct * ref_amount / 100, fee_flat, 0) * (1 + cfg('gst_pct') / 100);
  apr := round(est_rate + CASE WHEN ref_amount > 0 THEN (fee / ref_amount * 100) / (tenure_months / 12.0) ELSE 0 END, 2);
END $$;

CREATE FUNCTION user_segment(e employment_status) RETURNS employment_status LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE e WHEN 'salaried' THEN 'salaried'::employment_status
                WHEN 'self_employed' THEN 'self_employed'::employment_status
                WHEN 'business' THEN 'self_employed'::employment_status END
$$;

CREATE VIEW matching_products AS
SELECT p.product_id, p.bit_index, p.segment, p.min_income, p.credit_min, p.age_min,
       LEAST(COALESCE(p.age_max, 999),
             COALESCE(p.max_age_at_maturity, cfg('default_maturity_age')::int) - (cfg('min_tenure_months') / 12)::int) AS age_max_eff
  FROM loan_products p WHERE p.is_active AND p.bit_index IS NOT NULL;

-- The reference definition of eligibility. Every optimisation must equal this exactly (tests enforce it).
CREATE FUNCTION brute_force_matches() RETURNS TABLE (user_id text, product_id int) LANGUAGE sql STABLE AS $$
  SELECT u.user_id, p.product_id
    FROM users u JOIN matching_products p
      ON user_segment(u.employment_status) = p.segment
     AND (p.min_income IS NULL OR u.monthly_income >= p.min_income)
     AND (p.credit_min IS NULL OR u.credit_score >= p.credit_min)
     AND (p.age_min IS NULL OR u.age >= p.age_min)
     AND u.age <= p.age_max_eff
$$;

CREATE FUNCTION record_stage(rid int, stage text, started timestamptz) RETURNS void LANGUAGE sql AS $$
  UPDATE match_runs SET ms_per_stage = ms_per_stage || jsonb_build_object(stage, round(extract(epoch FROM clock_timestamp() - started) * 1000))
   WHERE run_id = rid
$$;

CREATE FUNCTION verify_webhook(p jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE secret text; expected text;
BEGIN
  SELECT value INTO secret FROM app_config WHERE key = 'webhook_secret';
  IF secret IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'no secret configured'); END IF;
  IF coalesce(p->>'signature', '') = '' OR coalesce(p->>'timestamp', '') !~ '^[0-9]{9,11}$' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'malformed headers');
  END IF;
  IF abs(extract(epoch FROM now()) - (p->>'timestamp')::numeric) > 300 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'stale timestamp');
  END IF;
  expected := encode(hmac((p->>'timestamp') || '.' || coalesce(p->>'body', ''), secret, 'sha256'), 'hex');
  RETURN jsonb_build_object('ok', expected = (p->>'signature'),
                            'reason', CASE WHEN expected = (p->>'signature') THEN 'ok' ELSE 'bad signature' END);
END $$;

CREATE FUNCTION start_match_run(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE m text := coalesce(p->>'mode', 'user_delta'); bid uuid := nullif(p->>'batch_id', '')::uuid; rid int;
BEGIN
  IF m = 'user_delta' THEN
    UPDATE upload_batches SET status = 'matching', updated_at = now()
     WHERE batch_id = bid AND (status = 'ingested' OR (status = 'matching' AND updated_at < now() - interval '15 minutes'));
    IF NOT FOUND THEN
      RETURN jsonb_build_object('run_id', NULL, 'skipped', true, 'reason', 'batch is not waiting for matching');
    END IF;
  END IF;
  INSERT INTO match_runs (mode, batch_id) VALUES (m, bid) RETURNING run_id INTO rid;
  RETURN jsonb_build_object('run_id', rid, 'skipped', false, 'mode', m, 'batch_id', bid);
END $$;

CREATE FUNCTION compile_product_masks(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp();
  inc numeric[]; cred numeric[]; agebp numeric[]; sig text; cid int; is_new boolean := false;
  n_inc int; n_cred int; n_age int;
BEGIN
  SELECT coalesce(array_agg(DISTINCT min_income ORDER BY min_income), '{}') INTO inc FROM matching_products WHERE min_income IS NOT NULL;
  SELECT coalesce(array_agg(DISTINCT credit_min::numeric ORDER BY credit_min::numeric), '{}') INTO cred FROM matching_products WHERE credit_min IS NOT NULL;
  SELECT coalesce(array_agg(DISTINCT b ORDER BY b), '{}') INTO agebp FROM (
      SELECT age_min::numeric AS b FROM matching_products WHERE age_min IS NOT NULL
      UNION SELECT (age_max_eff + 1)::numeric FROM matching_products WHERE age_max_eff < 999) s;
  sig := md5(jsonb_build_object('inc', inc, 'cred', cred, 'age', agebp,
        'prod', (SELECT coalesce(jsonb_agg(jsonb_build_array(bit_index, segment, min_income, credit_min, age_min, age_max_eff)
                                           ORDER BY bit_index), '[]') FROM matching_products))::text);
  SELECT compilation_id INTO cid FROM mask_compilations WHERE signature = sig;
  IF cid IS NULL THEN
    is_new := true;
    n_inc := coalesce(array_length(inc, 1), 0); n_cred := coalesce(array_length(cred, 1), 0); n_age := coalesce(array_length(agebp, 1), 0);
    INSERT INTO mask_compilations (signature, breakpoints, product_bits)
    VALUES (sig, jsonb_build_object('income', inc, 'credit', cred, 'age', agebp),
            (SELECT coalesce(jsonb_object_agg(product_id::text, bit_index), '{}') FROM matching_products))
    RETURNING compilation_id INTO cid;

    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'income', b, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                        WHERE mp.min_income IS NULL OR (b >= 1 AND inc[b] >= mp.min_income)), 0)
      FROM generate_series(0, n_inc) b;
    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'credit', b, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                        WHERE mp.credit_min IS NULL OR (b >= 1 AND cred[b] >= mp.credit_min)), 0)
      FROM generate_series(0, n_cred) b;
    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'age', b, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                     WHERE (mp.age_min IS NULL OR (b >= 1 AND agebp[b] >= mp.age_min))
                                       AND (mp.age_max_eff >= 999 OR (b < n_age AND agebp[b + 1] - 1 <= mp.age_max_eff))), 0)
      FROM generate_series(0, n_age) b;
    INSERT INTO dim_masks (compilation_id, dim, bucket, mask)
    SELECT cid, 'employment', e, coalesce((SELECT bit_or(1::bigint << mp.bit_index) FROM matching_products mp
                                            WHERE mp.segment = CASE e WHEN 0 THEN 'salaried'::employment_status
                                                                      WHEN 1 THEN 'self_employed'::employment_status END), 0)
      FROM generate_series(0, 2) e;
  END IF;
  UPDATE match_runs SET compilation_id = cid WHERE run_id = rid;
  PERFORM record_stage(rid, 'compile', started);
  RETURN jsonb_build_object('compilation_id', cid, 'is_new', is_new);
END $$;

CREATE FUNCTION assign_user_classes(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; bid uuid := nullif(p->>'batch_id', '')::uuid;
  inc numeric[]; cred numeric[]; agebp numeric[]; n int; started timestamptz := clock_timestamp();
BEGIN
  SELECT array(SELECT e::numeric FROM jsonb_array_elements_text(breakpoints->'income') e),
         array(SELECT e::numeric FROM jsonb_array_elements_text(breakpoints->'credit') e),
         array(SELECT e::numeric FROM jsonb_array_elements_text(breakpoints->'age') e)
    INTO inc, cred, agebp FROM mask_compilations WHERE compilation_id = cid;

  WITH scope AS (          -- new/changed users, plus everyone when the breakpoints changed (stale compilation)
    SELECT u.* FROM users u LEFT JOIN user_class uc USING (user_id)
     WHERE uc.user_id IS NULL OR uc.compilation_id <> cid OR u.last_batch_id = bid
  ), ins AS (
    INSERT INTO user_class (user_id, class_key, compilation_id)
    SELECT s.user_id,
           (CASE WHEN cardinality(inc) = 0 THEN 0 ELSE width_bucket(s.monthly_income, inc) END)::bigint
         + 1000::bigint * (CASE WHEN cardinality(cred) = 0 THEN 0 ELSE width_bucket(s.credit_score::numeric, cred) END)
         + 1000000::bigint * (CASE WHEN cardinality(agebp) = 0 THEN 0 ELSE width_bucket(s.age::numeric, agebp) END)
         + 1000000000::bigint * (CASE user_segment(s.employment_status) WHEN 'salaried' THEN 0 WHEN 'self_employed' THEN 1 ELSE 2 END),
           cid
      FROM scope s
    ON CONFLICT (user_id) DO UPDATE SET class_key = EXCLUDED.class_key, compilation_id = EXCLUDED.compilation_id
    RETURNING 1)
  SELECT count(*) INTO n FROM ins;
  UPDATE match_runs SET users_in_scope = n WHERE run_id = rid;
  PERFORM record_stage(rid, 'assign', started);
  RETURN jsonb_build_object('assigned', n);
END $$;

CREATE FUNCTION build_class_eligibility(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp();
        v_classes int; v_products int;
BEGIN
  DELETE FROM class_eligibility WHERE compilation_id = cid;
  INSERT INTO class_eligibility (compilation_id, class_key, mask, user_count, rep_income, rep_credit, rep_age)
  SELECT cid, g.class_key, mi.mask & mc.mask & ma.mask & me.mask, g.n, g.min_income, g.min_credit, g.max_age
    FROM (SELECT uc.class_key, count(*)::int AS n, min(u.monthly_income) AS min_income,
                 min(u.credit_score)::int AS min_credit, max(u.age)::int AS max_age
            FROM user_class uc JOIN users u USING (user_id) WHERE uc.compilation_id = cid GROUP BY uc.class_key) g
    JOIN dim_masks mi ON mi.compilation_id = cid AND mi.dim = 'income'     AND mi.bucket = g.class_key % 1000
    JOIN dim_masks mc ON mc.compilation_id = cid AND mc.dim = 'credit'     AND mc.bucket = (g.class_key / 1000) % 1000
    JOIN dim_masks ma ON ma.compilation_id = cid AND ma.dim = 'age'        AND ma.bucket = (g.class_key / 1000000) % 1000
    JOIN dim_masks me ON me.compilation_id = cid AND me.dim = 'employment' AND me.bucket = g.class_key / 1000000000;
  SELECT count(*) INTO v_classes FROM class_eligibility WHERE compilation_id = cid;
  SELECT count(*) INTO v_products FROM matching_products;
  UPDATE match_runs SET classes = v_classes, products = v_products, class_pairs = v_classes * v_products, mask_ops = v_classes * 3
   WHERE run_id = rid;
  PERFORM record_stage(rid, 'eligibility', started);
  RETURN jsonb_build_object('classes', v_classes, 'products', v_products);
END $$;

CREATE FUNCTION rank_class_offers(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp(); n int;
BEGIN
  DELETE FROM class_offers WHERE run_id = rid;
  WITH elig AS (
    SELECT ce.class_key, ep.product_id, ep.credit_min, ce.rep_credit, t.est_rate, t.apr, t.max_loan, t.tenure_months
      FROM class_eligibility ce
      JOIN effective_products ep ON (ce.mask & (1::bigint << ep.bit_index)) <> 0 AND ep.rate_min IS NOT NULL
      CROSS JOIN LATERAL loan_terms(ce.rep_income, ce.rep_credit, ce.rep_age, ep.rate_min, ep.rate_max, ep.fee_pct, ep.fee_flat,
                                    ep.max_age_at_maturity) t
     WHERE ce.compilation_id = cid AND ce.mask <> 0 AND t.tenure_months IS NOT NULL
  ), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY class_key ORDER BY apr, product_id) AS r_cheap,
              row_number() OVER (PARTITION BY class_key ORDER BY (rep_credit - coalesce(credit_min, 300)) DESC, apr, product_id) AS r_likely,
              row_number() OVER (PARTITION BY class_key ORDER BY max_loan DESC, apr, product_id) AS r_large
      FROM elig)
  INSERT INTO class_offers (run_id, class_key, product_id, roles, est_rate, apr, max_loan, tenure_months)
  SELECT rid, class_key, product_id,
         array_remove(ARRAY[CASE WHEN r_cheap = 1 THEN 'cheapest' END, CASE WHEN r_likely = 1 THEN 'most_likely' END,
                            CASE WHEN r_large = 1 THEN 'largest' END], NULL),
         est_rate, apr, max_loan, tenure_months
    FROM ranked WHERE r_cheap = 1 OR r_likely = 1 OR r_large = 1;
  GET DIAGNOSTICS n = ROW_COUNT;

  UPDATE class_eligibility ce SET offers_hash = (
    SELECT md5(coalesce(string_agg(co.product_id || ':' || array_to_string(co.roles, '+') || ':' || co.est_rate || ':' || co.apr || ':' || co.max_loan,
                                   ',' ORDER BY co.product_id), ''))
      FROM class_offers co WHERE co.run_id = rid AND co.class_key = ce.class_key)
   WHERE ce.compilation_id = cid;
  PERFORM record_stage(rid, 'rank', started);
  RETURN jsonb_build_object('offers', n);
END $$;

CREATE FUNCTION fan_out_matches(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  cid int := (p->>'compilation_id')::int; rid int := (p->>'run_id')::int; started timestamptz := clock_timestamp();
  v_changed int; v_classes int; v_gained bigint; v_lost bigint; v_written int; v_deleted int;
BEGIN
  INSERT INTO match_changes (run_id, user_id, class_key, old_mask, new_mask, new_hash)
  SELECT rid, uc.user_id, uc.class_key, uc.mask, ce.mask, ce.offers_hash
    FROM user_class uc JOIN class_eligibility ce ON ce.compilation_id = uc.compilation_id AND ce.class_key = uc.class_key
   WHERE uc.compilation_id = cid AND (uc.mask IS DISTINCT FROM ce.mask OR uc.offers_hash IS DISTINCT FROM ce.offers_hash);
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  SELECT count(DISTINCT class_key),
         coalesce(sum(bit_count((new_mask & ~coalesce(old_mask, 0))::bit(64))), 0),
         coalesce(sum(bit_count((coalesce(old_mask, 0) & ~new_mask)::bit(64))), 0)
    INTO v_classes, v_gained, v_lost FROM match_changes WHERE run_id = rid;

  WITH d AS (DELETE FROM matches m USING match_changes c
              WHERE c.run_id = rid AND m.user_id = c.user_id AND m.notified_at IS NULL RETURNING 1)
  SELECT count(*) INTO v_deleted FROM d;

  WITH ins AS (
    INSERT INTO matches AS m (user_id, product_id, roles, est_rate, apr, ref_amount, emi, tenure_months, max_loan, reasons, confidence, run_id)
    SELECT c.user_id, co.product_id, co.roles, t.est_rate, t.apr, t.ref_amount, t.emi, t.tenure_months, t.max_loan,
           jsonb_strip_nulls(jsonb_build_object(
             'income', CASE WHEN ep.min_income IS NOT NULL THEN format('income %s vs minimum %s', u.monthly_income::int, ep.min_income::int) END,
             'credit', CASE WHEN ep.credit_min IS NOT NULL THEN format('credit score %s vs minimum %s', u.credit_score, ep.credit_min) END,
             'age',    format('age %s', u.age))),
           CASE ep.criteria_confidence WHEN 'stated' THEN 'strong' ELSE 'likely' END, rid
      FROM match_changes c
      JOIN users u ON u.user_id = c.user_id
      JOIN class_offers co ON co.run_id = rid AND co.class_key = c.class_key
      JOIN effective_products ep ON ep.product_id = co.product_id
      CROSS JOIN LATERAL loan_terms(u.monthly_income, u.credit_score, u.age, ep.rate_min, ep.rate_max, ep.fee_pct, ep.fee_flat,
                                    ep.max_age_at_maturity) t
     WHERE c.run_id = rid AND t.tenure_months IS NOT NULL
    ON CONFLICT (user_id, product_id) DO UPDATE SET
      roles = EXCLUDED.roles, est_rate = EXCLUDED.est_rate, apr = EXCLUDED.apr, ref_amount = EXCLUDED.ref_amount,
      emi = EXCLUDED.emi, tenure_months = EXCLUDED.tenure_months, max_loan = EXCLUDED.max_loan,
      reasons = EXCLUDED.reasons, confidence = EXCLUDED.confidence, run_id = EXCLUDED.run_id
    RETURNING 1)
  SELECT count(*) INTO v_written FROM ins;

  UPDATE user_class uc SET mask = c.new_mask, offers_hash = c.new_hash
    FROM match_changes c WHERE c.run_id = rid AND uc.user_id = c.user_id;
  DELETE FROM match_changes WHERE run_id < rid - 5;
  UPDATE match_runs SET users_changed = v_changed, classes_changed = v_classes, bits_gained = v_gained, bits_lost = v_lost,
                        matches_written = v_written, matches_deleted = v_deleted WHERE run_id = rid;
  PERFORM record_stage(rid, 'fan_out', started);
  RETURN jsonb_build_object('users_changed', v_changed, 'classes_changed', v_classes, 'bits_gained', v_gained, 'bits_lost', v_lost,
                            'matches_written', v_written, 'matches_deleted', v_deleted);
END $$;

CREATE FUNCTION finish_match_run(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE rid int := (p->>'run_id')::int; bid uuid := nullif(p->>'batch_id', '')::uuid; r match_runs;
BEGIN
  SELECT * INTO r FROM match_runs WHERE run_id = rid;
  UPDATE match_runs SET finished_at = now(),
         naive_pairs = (CASE r.mode WHEN 'user_delta' THEN coalesce(r.users_in_scope, 0) ELSE (SELECT count(*) FROM users) END) * coalesce(r.products, 0)
   WHERE run_id = rid;
  UPDATE upload_batches SET status = 'matched', updated_at = now() WHERE batch_id = bid AND status = 'matching';
  RETURN (SELECT to_jsonb(m) - 'ms_per_stage' FROM match_runs m WHERE run_id = rid);
END $$;
```

- [ ] **Step 5: Run the tests to see them pass**

Run: `export DOCKER_CONTEXT=default && make test`
Expected: all Python and JS suites pass. If `test_lossless_*` reports a pair mismatch, print the first differing pair and fix the **bucket/mask logic**, never the test.

- [ ] **Step 6: Commit** (milestone commit, no trailer)

```bash
git add db/migrations/009_matching_schema.sql db/migrations/010_matching_functions.sql tests/db/test_matching.py tests/conftest.py
git commit -m "feat(db): bitmask cohort matching - schema, functions, brute-force equality and delta tests"
```

---

### Task 2: Sync the webhook secret into the database

**Files:**
- Create: `src/common/config.py`, `tests/common/test_config.py`
- Modify: `src/handlers/migrate.py`, `serverless.yml` (migrate function environment)

**Interfaces:**
- Produces: `config.sync_webhook_secret(conn, secret: str) -> None`.

- [ ] **Step 1: Write the failing test**

`tests/common/test_config.py`:
```python
from src.common.config import sync_webhook_secret


def test_sync_inserts_then_updates_in_place(conn):
    sync_webhook_secret(conn, "one")
    sync_webhook_secret(conn, "two")
    assert conn.execute("SELECT value FROM app_config WHERE key = 'webhook_secret'").fetchall() == [("two",)]
```

- [ ] **Step 2: Run to see it fail**, then implement

Run: `.venv/bin/python -m pytest tests/common/test_config.py -q` → FAIL (`ModuleNotFoundError: src.common.config`).

`src/common/config.py`:
```python
"""Runtime configuration that must live in the database (n8n 2.x blocks env access in Code nodes)."""
import psycopg


def sync_webhook_secret(conn: psycopg.Connection, secret: str) -> None:
    conn.execute(
        "INSERT INTO app_config (key, value) VALUES ('webhook_secret', %s) "
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", (secret,))
```

In `src/handlers/migrate.py`, replace the handler body with:
```python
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
```
In `serverless.yml`, under `functions: migrate:` add:
```yaml
    environment:
      WEBHOOK_SECRET: ${ssm:/clickpe/${sls:stage}/webhook/secret}
```

- [ ] **Step 3: Run the full suite**

Run: `make test` → Expected: all pass.

(No separate commit; this is committed with Task 3.)

---

### Task 3: Workflow B generator, and the A → B hand-off

**Files:**
- Create: `n8n/src/workflow-b.mjs`, `tests/n8n/workflow-b.test.mjs`
- Modify: `n8n/src/workflow-a.mjs` (hand-off node), `scripts/build_workflows.mjs` (build B; `--which a|b`)

**Interfaces:**
- Produces: `workflowB({ inline, ids }) → n8n workflow` with triggers **Webhook /match** (signed) and **Called by Workflow A**; the A build's last node becomes **Run Workflow B (product delta)**, an Execute Workflow node bound to `ids.workflowB`.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/workflow-b.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { workflowBObject, workflowObject } from "../../scripts/build_workflows.mjs";

const run = (wf, name, $json, refs = {}) => {
  const node = wf.nodes.find((n) => n.name === name);
  const ctx = { $json, $: (r) => ({ item: { json: refs[r] }, first: () => ({ json: refs[r] }) }) };
  // JSON round-trip: objects built inside the vm have a foreign Object prototype that deepStrictEqual rejects
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${node.parameters.jsCode}})()`, ctx).json));
};

test("graph: connections resolve, no orphans, one webhook /match", () => {
  const wf = workflowBObject();
  const names = new Set(wf.nodes.map((n) => n.name)), targets = new Set();
  for (const [from, outs] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), from);
    for (const b of outs.main) for (const c of b) { assert.ok(names.has(c.node), c.node); targets.add(c.node); }
  }
  assert.deepEqual(wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger|webhook/i.test(n.type)).map((n) => n.name), []);
  const hooks = wf.nodes.filter((n) => n.type === "n8n-nodes-base.webhook");
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].parameters.path, "match");
  assert.equal(hooks[0].parameters.responseMode, "onReceived");   // answer Lambda's 5 s timeout immediately
});

test("signed request is canonicalised exactly like Python's json.dumps(sort_keys, compact)", () => {
  const wf = workflowBObject();
  const out = run(wf, "Read signed request", { headers: { "x-signature": "abc", "x-timestamp": "1700000000" },
                                                 body: { mode: "product_delta", batch_id: "b-1" } });
  assert.equal(out.body, '{"batch_id":"b-1","mode":"product_delta"}');
  assert.deepEqual([out.signature, out.timestamp], ["abc", "1700000000"]);
});

test("input normalisation: webhook defaults to user_delta; hand-off is product_delta", () => {
  const wf = workflowBObject();
  const refs = { "Read signed request": { payload: { batch_id: "b-1" } } };
  assert.deepEqual(run(wf, "Input from webhook", {}, refs), { mode: "user_delta", batch_id: "b-1" });
  assert.deepEqual(run(wf, "Input from Workflow A", {}), { mode: "product_delta", batch_id: null });
});

test("all postgres nodes use the RDS credential and call one named function", () => {
  const pg = workflowBObject().nodes.filter((n) => n.type === "n8n-nodes-base.postgres");
  assert.ok(pg.length >= 8);
  for (const n of pg) {
    assert.equal(n.credentials.postgres.name, "RDS loans");
    assert.match(n.parameters.query, /^SELECT [a-z_]+\(\$1::jsonb\) AS [a-z]+$/);
  }
});

test("Workflow A hands changed products to Workflow B via Execute Workflow", () => {
  const generic = workflowObject();
  const handoff = generic.nodes.find((n) => n.name === "Run Workflow B (product delta)");
  assert.equal(handoff.type, "n8n-nodes-base.executeWorkflow");
  assert.equal(handoff.parameters.workflowId.value, "");
  assert.equal(workflowObject({ workflowB: "bWF" }).nodes.find((n) => n.name === "Run Workflow B (product delta)").parameters.workflowId.value, "bWF");
});
```

- [ ] **Step 2: Run to see it fail**

Run: `node --test tests/n8n/workflow-b.test.mjs`
Expected: FAIL (`workflowBObject` is not exported).

- [ ] **Step 3: Implement**

`n8n/src/workflow-b.mjs`:
```js
// Workflow B — User–Loan Matching. n8n orchestrates; Postgres computes (see db/migrations/010_matching_functions.sql).
let PG = { postgres: { id: "", name: "RDS loans" } };
const GRID = { x: 250, y: 190 };
const LAYOUT = {
  "Webhook /match": [0, 0], "Called by Workflow A": [0, 2], "Read signed request": [1, 0], "Verify signature": [2, 0],
  "Signature ok?": [3, 0], "Ignored (bad signature)": [4, -1], "Input from webhook": [4, 0], "Input from Workflow A": [4, 2],
  "Start run": [5, 1], "Run started?": [6, 1], "Skipped (nothing to do)": [7, 2], "Compile masks": [7, 1],
  "Assign classes": [8, 1], "Class eligibility": [9, 1], "Rank offers": [10, 1], "Fan out matches": [11, 1],
  "Finish run": [12, 1], "Notify users (Plan 4)": [13, 1],
};
const pos = (name) => { const [c, r] = LAYOUT[name] ?? [0, 5]; return [c * GRID.x, r * GRID.y]; };
const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(name), parameters, ...extra });
const code = (name, body) => node(name, "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: body });
const pg = (name, fn, alias, payload) => node(name, "n8n-nodes-base.postgres", 2.5,
  { operation: "executeQuery", query: `SELECT ${fn}($1::jsonb) AS ${alias}`, options: { queryReplacement: `={{ JSON.stringify(${payload}) }}` } },
  { credentials: PG });
const iff = (name, expr) => node(name, "n8n-nodes-base.if", 2.2, {
  conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
    conditions: [{ id: "c1", leftValue: `={{ ${expr} }}`, rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
    combinator: "and" }, options: {} });

const RUN = "$('Start run').first().json.r.run_id";
const CID = "$('Compile masks').first().json.c.compilation_id";
const BATCH = "$('Start run').first().json.r.batch_id";

export function workflowB({ ids = {} } = {}) {
  PG = { postgres: { id: ids.postgres || "", name: "RDS loans" } };
  const nodes = [
    node("Webhook /match", "n8n-nodes-base.webhook", 2, { httpMethod: "POST", path: "match", responseMode: "onReceived", options: {} },
         { webhookId: "clickpe-match" }),
    node("Called by Workflow A", "n8n-nodes-base.executeWorkflowTrigger", 1.1, { inputSource: "passthrough" }),
    code("Read signed request", [
      "// Canonical body = Python json.dumps(payload, separators=(',', ':'), sort_keys=True)",
      "const payload = $json.body || {};",
      "const sorted = Object.fromEntries(Object.entries(payload).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));",
      "const h = $json.headers || {};",
      "return { json: { signature: h['x-signature'] || '', timestamp: h['x-timestamp'] || '', body: JSON.stringify(sorted), payload } };"].join("\n")),
    pg("Verify signature", "verify_webhook", "v", "{ signature: $json.signature, timestamp: $json.timestamp, body: $json.body }"),
    iff("Signature ok?", "$json.v.ok === true"),
    node("Ignored (bad signature)", "n8n-nodes-base.noOp", 1, {}),
    code("Input from webhook", "const p = $('Read signed request').item.json.payload || {};\nreturn { json: { mode: p.mode || 'user_delta', batch_id: p.batch_id || null } };"),
    code("Input from Workflow A", "return { json: { mode: 'product_delta', batch_id: null } };"),
    pg("Start run", "start_match_run", "r", "{ mode: $json.mode, batch_id: $json.batch_id }"),
    iff("Run started?", "$json.r.run_id !== null"),
    node("Skipped (nothing to do)", "n8n-nodes-base.noOp", 1, {}),
    pg("Compile masks", "compile_product_masks", "c", `{ run_id: ${RUN} }`),
    pg("Assign classes", "assign_user_classes", "a", `{ run_id: ${RUN}, compilation_id: ${CID}, batch_id: ${BATCH} }`),
    pg("Class eligibility", "build_class_eligibility", "e", `{ run_id: ${RUN}, compilation_id: ${CID} }`),
    pg("Rank offers", "rank_class_offers", "o", `{ run_id: ${RUN}, compilation_id: ${CID} }`),
    pg("Fan out matches", "fan_out_matches", "f", `{ run_id: ${RUN}, compilation_id: ${CID} }`),
    pg("Finish run", "finish_match_run", "m", `{ run_id: ${RUN}, batch_id: ${BATCH} }`),
    node("Notify users (Plan 4)", "n8n-nodes-base.noOp", 1, {}),
  ];
  const edges = [
    ["Webhook /match", "Read signed request"], ["Read signed request", "Verify signature"], ["Verify signature", "Signature ok?"],
    ["Signature ok?", "Input from webhook", 0], ["Signature ok?", "Ignored (bad signature)", 1],
    ["Called by Workflow A", "Input from Workflow A"], ["Input from webhook", "Start run"], ["Input from Workflow A", "Start run"],
    ["Start run", "Run started?"], ["Run started?", "Compile masks", 0], ["Run started?", "Skipped (nothing to do)", 1],
    ["Compile masks", "Assign classes"], ["Assign classes", "Class eligibility"], ["Class eligibility", "Rank offers"],
    ["Rank offers", "Fan out matches"], ["Fan out matches", "Finish run"], ["Finish run", "Notify users (Plan 4)"],
  ];
  const connections = {};
  for (const [from, to, out = 0] of edges) {
    const outs = (connections[from] ??= { main: [] }).main;
    while (outs.length <= out) outs.push([]);
    outs[out].push({ node: to, type: "main", index: 0 });
  }
  return { ...(ids.workflowB ? { id: ids.workflowB } : {}), name: "B — User–Loan Matching (bitmask cohorts)", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true, availableInMCP: true } };
}
```

In `n8n/src/workflow-a.mjs`, replace the last NoOp node:
```js
    node("Hand off to Workflow B (Plan 3)", "n8n-nodes-base.noOp", 1, {}),
```
with:
```js
    node("Run Workflow B (product delta)", "n8n-nodes-base.executeWorkflow", 1.2, {
      source: "database", workflowId: { __rl: true, mode: "id", value: ids.workflowB || "" },
      options: { waitForSubWorkflow: false } }),
```
and rename the edge target (`link("Products changed?", "Hand off to Workflow B (Plan 3)", 0)` → `"Run Workflow B (product delta)"`) and the `LAYOUT` key (`"Hand off to Workflow B (Plan 3)"` → `"Run Workflow B (product delta)"`). Update the earlier test in `tests/n8n/build.test.mjs` only if it references the old name.

In `scripts/build_workflows.mjs`: import `workflowB`; add
```js
export const workflowBObject = (ids = {}) => workflowB({ ids });
```
make `workflowObject(ids = {})` pass `ids` through to `workflowA`, and write both files in `build()`:
```js
writeFileSync(new URL("../n8n/workflows/B-matcher.json", import.meta.url), JSON.stringify(workflowBObject(), null, 2) + "\n");
```
Extend the `--deploy` CLI: `--which a|b` (default `a`), reading `N8N_WORKFLOW_B_ID` into `ids.workflowB`; for `b` write `workflowBObject(ids)`.

- [ ] **Step 4: Run all tests and build**

Run: `make workflows && make test`
Expected: `wrote` both workflow files; all suites pass.

- [ ] **Step 5: Commit** (milestone commit, no trailer)

```bash
git add src/common/config.py src/handlers/migrate.py serverless.yml tests/common/test_config.py n8n/src scripts/build_workflows.mjs tests/n8n n8n/workflows
git commit -m "feat(n8n): Workflow B (signed webhook → bitmask matching) and A→B hand-off; sync webhook secret to db"
```

---

### Task 4: Live run and the Treasure Hunt numbers

> **Stop and ask before Step 1.** It applies migrations 009–010 to RDS (forward-only), redeploys the migrate Lambda, replaces the stub webhook workflow, and writes about 100k match rows.

**Files:**
- Modify: `plan.md` (results box under Workflow B; Design Status)

- [ ] **Step 1: Deploy and migrate**

Run: `npx serverless deploy function -f migrate --stage dev && make migrate`
Expected: `"applied": ["009_matching_schema", "010_matching_functions"]` and `"secret_synced": true`.

- [ ] **Step 2: Import Workflow B and A (in place) and enable B**

Use the deploy builds bound to the instance's ids (`N8N_WORKFLOW_B_ID=bMatcherClickPe01`, credential ids as for A), upload them to the artifacts bucket, and `n8n import:workflow` them via SSM. Archive the old stub workflow ("B — Matcher (stub)") so its `/match` path frees up, then publish B.

- [ ] **Step 3: Match the two ingested batches through the real signed webhook**

Compute the signature locally from SSM (never print the secret) and POST it to the webhook. First the 10,000-user batch, then the 100,000-user batch.
Expected: both batches reach `matched`.

- [ ] **Step 4: Read the numbers**

```sql
SELECT run_id, mode, users_in_scope, classes, products, naive_pairs, class_pairs, mask_ops, users_changed,
       bits_gained, bits_lost, matches_written, llm_calls, ms_per_stage
  FROM match_runs ORDER BY run_id;
SELECT count(*) AS matches, count(DISTINCT user_id) AS users_with_offers FROM matches;
```
Record the funnel (users → classes, naive pairs → mask operations) and per-stage milliseconds.

- [ ] **Step 5: Prove the delta behaviour live**

Raise one product's `min_income` in SQL, then trigger a `product_delta` run. Expect `users_changed` to equal the users whose eligibility flipped, and a rate-only change to report `bits_gained = bits_lost = 0`.

- [ ] **Step 6: Record and commit**

Add a results box under Workflow B in `plan.md` with the numbers and mark Plan 3 done in Design Status, then one commit:
```bash
git add plan.md
git commit -m "docs: record Workflow B live results (Treasure Hunt numbers)"
```
