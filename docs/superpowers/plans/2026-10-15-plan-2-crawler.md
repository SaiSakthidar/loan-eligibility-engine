# Plan 2: Workflow A (the crawler) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship n8n Workflow A. Each day it politely crawls the locked lender and aggregator pages, extracts rates and eligibility with deterministic parsers, escalates only the remaining ambiguity to Gemini (embeddings first, then the LLM for conflicts), and versions the results in RDS as bit-indexed product variants ready for Workflow B's bitmask matching.

**Architecture:**
- **Testable logic lives in plain JS files under `n8n/lib/`**, run by `node --test` against real saved pages. A build script inlines those files into the n8n Code nodes, so the workflow JSON is *generated from tested source*.
- **Persistence rules live in SQL functions**: one `jsonb` argument each, tested with pytest against local Postgres. n8n's Postgres nodes call them with a single parameter.
- **n8n orchestrates the rest:** fetching, branching, retries, the Gemini fallback, and the loop.

**Tech Stack:** n8n 2.43.5 (Code v2, HTTP Request v4.2, Postgres v2.5, IF v2.2, Switch v3.2, Loop Over Items v3); Node 20 `node:test`; PostgreSQL 16 with PL/pgSQL; pytest; Gemini REST API (`gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-embedding-2`).

**Spec:** `/home/sksai/Desktop/ClickPe/plan.md`. It's an amended in-progress design, so the plan includes its own spec-alignment step. The relevant sections are §3 (Products) and §5 Workflow A, including the "Sources locked" box and "Design refinements", plus §12.

## Global Constraints
- **Region and profile:** ap-southeast-2 only, AWS profile `clickpe`. Tests run with `export DOCKER_CONTEXT=default`.
- **Crawl politeness:**
  - Every page fetch is preceded by a robots.txt check for **that host**, and the result is honoured.
  - User-Agent: `ClickPeLoanEngineBot/1.0 (+https://github.com/SaiSakthidar/loan-eligibility-engine)`.
  - Sources are crawled sequentially, at most once a day.
- **Redirects are never followed automatically.** A 3xx response moves the source URL and waits for the next run.
- **Content hashes cover the cleaned text blocks, never the raw HTML.**
- **LLM order:** regex first, then embeddings, then the LLM. Gemini is only called for (a) embedding unclassified candidate sentences and (b) resolving field conflicts. **No user data is ever sent to Gemini.**
- **Gemini models:** primary `gemini-3.5-flash`, fallback `gemini-3.5-flash-lite`, embeddings `gemini-embedding-2`. Retry 503/429 3 times with a 5 s wait, then fall back.
- **Conservative compile:** minimums take the highest tied value and maximums the lowest. Unstated employment means salaried-only (`inferred`). Explicit exclusions always win.
- **Product identity:** `(lender_id, product_name, segment)`, with segment in `salaried | self_employed`. Each active variant owns a unique `bit_index` from 0 to 63.
- **SQL functions:** every function n8n calls takes **one `jsonb` argument** and returns `jsonb`.
- **Code node libraries:** files in `n8n/lib/` may `require` only Node built-ins (`crypto`) and sibling libs. Sibling `require` and `module.exports` lines are stripped when the build inlines them.
- **Never log or store PII** in crawler data. The crawler never touches `users`.

## Review Focus
1. **A source page that disappears** (404 or 410 for days) must not delete products immediately. They become inactive only after 3 missed runs. *Pinned in Task 2 (`finish_crawl_run`).*
2. **A page that changes only in its ads or timestamps** must not cause re-extraction or new product versions. *Pinned in Task 3 (hash over blocks) and Task 2 (unchanged hash means no version).*
3. **An extracted value that's out of range** (CIBIL 1000, a rate of 2%, age 150), whether from regex or Gemini, must be dropped, not stored. *Pinned in Task 5 (sanity checks) and Task 7 (Gemini answers verified).*
4. **A Gemini answer quoting text that isn't on the page, or choosing a value no candidate offered,** must be rejected, keeping the conservative compiled value. *Pinned in Task 7.*
5. **More than 64 active variants** must make `upsert_product_variants` fail loudly, not silently reuse a bit. *Pinned in Task 2.*

## File Structure
```
db/migrations/002_products.sql        lenders, crawl_sources, crawl_pages, lender_rates, loan_products(+versions), criteria, source_conflicts
db/migrations/003_seed_sources.sql    6 lenders + 10 crawl sources (core 3 + extras)
db/migrations/004_crawl_functions.sql crawl_targets, record_fetch, move_source, upsert_lender_rates, upsert_product_variants,
                                      finish_crawl_run, effective_products view
n8n/lib/html.js         decodeEntities, textOf, textBlocks, sectionedBlocks, tables
n8n/lib/rates.js        parseRate, parseFee, parseRateTable, parseKeyValueRates, parseRateProse
n8n/lib/criteria.js     classify(sentence, section), isCandidate, segmentOf
n8n/lib/compile.js      compileProduct(classified) → variants + conflicts; sanity ranges
n8n/lib/fetch.js        USER_AGENT, isAllowed(robotsTxt, url), contentHash(blocks), readResponse(...)
n8n/lib/semantic.js     PROTOTYPES, cosine, buildEmbedRequest, classifyByMeaning, dedupeNotes
n8n/lib/gemini.js       buildResolveRequest, applyResolution (quote + candidate verification)
n8n/lib/pipeline.js     checkRobots, analysePage, attachEmbeddings, prepareGemini, finalizeProducts (the Code node entry points)
n8n/src/workflow-a.mjs  Workflow A node graph (generated JSON source)
scripts/build_workflows.mjs   inline libs → n8n/workflows/A-crawler.json
tests/n8n/*.test.mjs    node:test suites (fixtures in tests/fixtures/crawl/*.html.gz)
tests/db/test_crawl_functions.py      pytest for 002–004
```

---

### Task 1: Align the spec, and add the product schema plus seeds

**Files:**
- Modify: `plan.md`. In §3 "Products (Workflow A)", replace the `loan_products` and `criteria` bullets, add `lender_rates`, and remove `embedding_cache`.
- Create: `db/migrations/002_products.sql`, `db/migrations/003_seed_sources.sql`, `tests/db/__init__.py`, `tests/db/test_product_schema.py`

**Interfaces:**
- Consumes: migration runner and `employment_status` enum (Plan 1).
- Produces:
  - Tables `lenders`, `crawl_sources`, `crawl_pages`, `lender_rates`, `loan_products`, `loan_product_versions`, `criteria`, `source_conflicts`.
  - Enums `lender_type`, `source_kind`, `criteria_confidence`.
  - Seeded lenders `HDFC Bank`, `ICICI Bank`, `Axis Bank`, `IIFL Finance`, `Aditya Birla Capital`, `Poonawalla Fincorp`, and 10 sources.

- [ ] **Step 1: Write the failing tests**

`tests/db/__init__.py`: empty file.

`tests/db/test_product_schema.py`:
```python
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
        conn.execute("INSERT INTO loan_products (lender_id, source_id, segment, product_name, bit_index) "
                     "SELECT lender_id, source_id, 'salaried', 'PL', 64 FROM crawl_sources")
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `export DOCKER_CONTEXT=default && make test`
Expected: FAIL. `test_product_tables_exist` fails its assertion, and `003_seed_sources.sql` is not found.

- [ ] **Step 3: Write the migrations**

`db/migrations/002_products.sql`:
```sql
CREATE TYPE lender_type AS ENUM ('bank', 'nbfc');
CREATE TYPE source_kind AS ENUM ('aggregator_rates', 'lender_rates', 'lender_eligibility');
CREATE TYPE criteria_confidence AS ENUM ('stated', 'inferred');

CREATE TABLE lenders (
  lender_id      SERIAL PRIMARY KEY,
  canonical_name TEXT NOT NULL UNIQUE,
  type           lender_type NOT NULL,
  aliases        TEXT[] NOT NULL DEFAULT '{}'      -- lower-case names used by aggregators
);

CREATE TABLE crawl_sources (
  source_id      SERIAL PRIMARY KEY,
  lender_id      INT REFERENCES lenders,           -- NULL for aggregators
  kind           source_kind NOT NULL,
  url            TEXT NOT NULL UNIQUE,
  authority      SMALLINT NOT NULL CHECK (authority BETWEEN 1 AND 2),  -- lender page (2) beats aggregator (1)
  active         BOOLEAN NOT NULL DEFAULT true,
  moved_from     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE crawl_pages (
  source_id        INT PRIMARY KEY REFERENCES crawl_sources ON DELETE CASCADE,
  http_status      INT,
  outcome          TEXT NOT NULL,     -- parsed | unchanged | not_modified | moved | robots_disallowed | error
  etag             TEXT,
  last_modified    TEXT,
  content_hash     TEXT,
  last_crawled_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_changed_at  TIMESTAMPTZ,
  extraction_stats JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE lender_rates (
  lender_id    INT NOT NULL REFERENCES lenders,
  source_id    INT NOT NULL REFERENCES crawl_sources ON DELETE CASCADE,
  rate_min     NUMERIC(5,2) NOT NULL CHECK (rate_min BETWEEN 5 AND 45),
  rate_max     NUMERIC(5,2) CHECK (rate_max BETWEEN 5 AND 45),
  fee_pct      NUMERIC(5,2) CHECK (fee_pct BETWEEN 0 AND 10),
  fee_flat     NUMERIC(10,2) CHECK (fee_flat >= 0),
  fee_plus_gst BOOLEAN NOT NULL DEFAULT false,
  quote        TEXT NOT NULL,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (lender_id, source_id)
);

CREATE TABLE loan_products (
  product_id          SERIAL PRIMARY KEY,
  lender_id           INT NOT NULL REFERENCES lenders,
  source_id           INT NOT NULL REFERENCES crawl_sources,
  segment             employment_status NOT NULL,
  product_name        TEXT NOT NULL,
  bit_index           SMALLINT UNIQUE CHECK (bit_index BETWEEN 0 AND 63),
  min_income          NUMERIC(12,2) CHECK (min_income > 0),
  credit_min          SMALLINT CHECK (credit_min BETWEEN 300 AND 900),
  age_min             SMALLINT CHECK (age_min BETWEEN 18 AND 80),
  age_max             SMALLINT CHECK (age_max BETWEEN 18 AND 80),
  max_age_at_maturity SMALLINT CHECK (max_age_at_maturity BETWEEN 18 AND 80),
  criteria_confidence criteria_confidence NOT NULL,
  provenance          JSONB NOT NULL DEFAULT '{}',   -- field → {quote, url, fetched_at}
  notes               JSONB NOT NULL DEFAULT '[]',   -- "you'll also need" sentences
  content_hash        TEXT NOT NULL,
  is_active           BOOLEAN NOT NULL DEFAULT true,
  missed_crawls       INT NOT NULL DEFAULT 0,
  last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (lender_id, product_name, segment)
);

CREATE TABLE loan_product_versions (
  product_id     INT NOT NULL REFERENCES loan_products ON DELETE CASCADE,
  version        INT NOT NULL,
  snapshot       JSONB NOT NULL,
  changed_fields TEXT[] NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, version)
);

CREATE TABLE criteria (                     -- audit trail of every classified sentence per crawl
  source_id     INT NOT NULL REFERENCES crawl_sources ON DELETE CASCADE,
  position      INT NOT NULL,
  text          TEXT NOT NULL,
  section       TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL CHECK (category IN ('hard_rule', 'needs_unknown_data', 'noise')),
  classified_by TEXT NOT NULL CHECK (classified_by IN ('regex', 'embedding', 'llm')),
  rules         JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY (source_id, position)
);

CREATE TABLE source_conflicts (
  lender_id      INT NOT NULL REFERENCES lenders,
  field          TEXT NOT NULL,
  values         JSONB NOT NULL,           -- [{source_id, authority, value}]
  resolved_value TEXT NOT NULL,
  rule           TEXT NOT NULL,
  detected_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (lender_id, field)
);
```

`db/migrations/003_seed_sources.sql`:
```sql
-- Locked 2026-10-15 after live research (robots.txt checked on the final URL). See plan.md §5.
INSERT INTO lenders (canonical_name, type, aliases) VALUES
  ('HDFC Bank',            'bank', ARRAY['hdfc bank', 'hdfc']),
  ('ICICI Bank',           'bank', ARRAY['icici bank', 'icici']),
  ('Axis Bank',            'bank', ARRAY['axis bank', 'axis']),
  ('IIFL Finance',         'nbfc', ARRAY['iifl finance', 'iifl']),
  ('Aditya Birla Capital', 'nbfc', ARRAY['aditya birla capital', 'aditya birla finance', 'abcl']),
  ('Poonawalla Fincorp',   'nbfc', ARRAY['poonawalla fincorp', 'poonawalla'])
ON CONFLICT (canonical_name) DO NOTHING;

INSERT INTO crawl_sources (lender_id, kind, url, authority)
SELECT l.lender_id, s.kind::source_kind, s.url, s.authority
  FROM (VALUES
    (NULL,                   'aggregator_rates',   'https://www.bankbazaar.com/personal-loan-interest-rate.html', 1),
    ('HDFC Bank',            'lender_eligibility', 'https://www.hdfc.bank.in/personal-loan/eligibility-criteria', 2),
    ('IIFL Finance',         'lender_eligibility', 'https://www.iifl.com/personal-loans/eligibility-criteria', 2),
    ('IIFL Finance',         'lender_rates',       'https://www.iifl.com/personal-loans/interest-rates-and-charges', 2),
    ('ICICI Bank',           'lender_eligibility', 'https://www.icici.bank.in/personal-banking/loans/personal-loan/eligibility', 2),
    ('Axis Bank',            'lender_eligibility', 'https://www.axis.bank.in/loans/personal-loan/eligibility-documentations', 2),
    ('Aditya Birla Capital', 'lender_eligibility', 'https://www.adityabirlacapital.com/loans/personal-finance/personal-loan/eligibility-criteria', 2),
    ('Aditya Birla Capital', 'lender_rates',       'https://www.adityabirlacapital.com/loans/personal-finance/personal-loan/interest-rates', 2),
    ('Poonawalla Fincorp',   'lender_eligibility', 'https://poonawallafincorp.com/personal-loan/eligibility-and-documents', 2),
    ('Poonawalla Fincorp',   'lender_rates',       'https://poonawallafincorp.com/personal-loan/interest-rates-and-charges', 2)
  ) AS s(lender, kind, url, authority)
  LEFT JOIN lenders l ON l.canonical_name = s.lender
ON CONFLICT (url) DO NOTHING;
```

Update `plan.md` §3 "Products (Workflow A)":
- Replace the `loan_products` bullet with the columns in `002_products.sql`: `segment`, plus `min_income`, `credit_min`, `age_min`, `age_max` and `max_age_at_maturity` instead of range types or `allowed_employment`.
- Add a `lender_rates` bullet.
- Change the `criteria` bullet to the per-source audit table.
- Delete the `embedding_cache` bullet, and add: *"(dropped: pages are re-analysed only when their content hash changes, so embeddings are rare; no cache needed)"*.

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: all pass. That's the previous 101 plus 3 new, and the UI tests still pass.

- [ ] **Step 5: Commit**

```bash
git add db/migrations/002_products.sql db/migrations/003_seed_sources.sql tests/db plan.md
git commit -m "feat(db): product, rate and crawl-source schema with locked seed sources"
```

---

### Task 2: Crawl SQL functions

**Files:**
- Create: `db/migrations/004_crawl_functions.sql`, `tests/db/test_crawl_functions.py`

**Interfaces:**
- Consumes: Task 1 tables.
- Produces (each takes `p jsonb` and returns `jsonb`, except `crawl_targets`):
  - `crawl_targets()` RETURNS TABLE(`source_id int, lender_id int, kind text, url text, origin text, etag text, last_modified text, content_hash text, run_started timestamptz, lender_name text`).
  - `record_fetch(p)` with keys `{source_id, http_status, outcome, etag, last_modified, content_hash, stats}` → `{changed: bool}`.
  - `move_source(p)` with `{source_id, url}` → `{moved: bool}`.
  - `upsert_lender_rates(p)` with `{source_id, rows: [{lender?, rate_min, rate_max, fee_pct, fee_flat, fee_plus_gst, quote}]}` → `{saved: int, unknown_lenders: [text]}`.
  - `upsert_product_variants(p)` with `{source_id, url, variants: [{segment, product_name, fields: {f: {value, confidence, quotes}}, criteria_confidence, notes}], criteria: [{text, section, category, classified_by, rules}]}` → `{changed: [product_id], unchanged: int, deactivated: [product_id]}`.
  - `finish_crawl_run(p)` with `{run_started}` → `{missed: [product_id], deactivated: [product_id], changed_since_start: [product_id]}`.
  - View `effective_products`.

- [ ] **Step 1: Write the failing tests**

`tests/db/test_crawl_functions.py`:
```python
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
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `make test`
Expected: FAIL with `psycopg.errors.UndefinedFunction` (`crawl_targets`, `record_fetch` and the others don't exist).

- [ ] **Step 3: Write the functions**

`db/migrations/004_crawl_functions.sql`:
```sql
-- Every function n8n calls takes one jsonb argument: one Postgres-node parameter, no positional mix-ups.

CREATE FUNCTION crawl_targets()
RETURNS TABLE (source_id int, lender_id int, kind text, url text, origin text, etag text,
               last_modified text, content_hash text, run_started timestamptz, lender_name text)
LANGUAGE sql STABLE AS $$
  SELECT s.source_id, s.lender_id, s.kind::text, s.url,
         substring(s.url from '^(https?://[^/]+)'), p.etag, p.last_modified, p.content_hash, now(), l.canonical_name
    FROM crawl_sources s LEFT JOIN crawl_pages p USING (source_id) LEFT JOIN lenders l USING (lender_id)
   WHERE s.active
   ORDER BY s.authority, s.source_id;          -- aggregator first so lender pages can override its rates
$$;

CREATE FUNCTION record_fetch(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE previous text; changed boolean;
BEGIN
  SELECT content_hash INTO previous FROM crawl_pages WHERE source_id = (p->>'source_id')::int;
  changed := p->>'content_hash' IS NOT NULL AND p->>'content_hash' IS DISTINCT FROM previous;
  INSERT INTO crawl_pages AS c (source_id, http_status, outcome, etag, last_modified, content_hash,
                                last_crawled_at, last_changed_at, extraction_stats)
  VALUES ((p->>'source_id')::int, (p->>'http_status')::int, p->>'outcome', p->>'etag', p->>'last_modified',
          p->>'content_hash', now(), CASE WHEN changed THEN now() END, coalesce(p->'stats', '{}'))
  ON CONFLICT (source_id) DO UPDATE SET
    http_status = EXCLUDED.http_status, outcome = EXCLUDED.outcome,
    etag = coalesce(EXCLUDED.etag, c.etag), last_modified = coalesce(EXCLUDED.last_modified, c.last_modified),
    content_hash = coalesce(EXCLUDED.content_hash, c.content_hash), last_crawled_at = now(),
    last_changed_at = CASE WHEN changed THEN now() ELSE c.last_changed_at END,
    extraction_stats = EXCLUDED.extraction_stats;
  RETURN jsonb_build_object('changed', changed);
END $$;

CREATE FUNCTION move_source(p jsonb) RETURNS jsonb LANGUAGE sql AS $$
  WITH moved AS (
    UPDATE crawl_sources SET moved_from = url, url = p->>'url', updated_at = now()
     WHERE source_id = (p->>'source_id')::int AND url <> p->>'url'
    RETURNING 1)
  SELECT jsonb_build_object('moved', EXISTS (SELECT 1 FROM moved));
$$;

CREATE FUNCTION upsert_lender_rates(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE src crawl_sources; r jsonb; lid int; saved int := 0; unknown text[] := '{}';
BEGIN
  SELECT * INTO src FROM crawl_sources WHERE source_id = (p->>'source_id')::int;
  FOR r IN SELECT * FROM jsonb_array_elements(p->'rows') LOOP
    lid := coalesce(src.lender_id,
                    (SELECT lender_id FROM lenders WHERE lower(r->>'lender') = ANY (aliases)
                                                      OR lower(r->>'lender') = lower(canonical_name)));
    IF lid IS NULL THEN unknown := unknown || (r->>'lender'); CONTINUE; END IF;
    INSERT INTO lender_rates AS lr (lender_id, source_id, rate_min, rate_max, fee_pct, fee_flat, fee_plus_gst, quote, fetched_at)
    VALUES (lid, src.source_id, (r->>'rate_min')::numeric, (r->>'rate_max')::numeric, (r->>'fee_pct')::numeric,
            (r->>'fee_flat')::numeric, coalesce((r->>'fee_plus_gst')::boolean, false), r->>'quote', now())
    ON CONFLICT (lender_id, source_id) DO UPDATE SET
      rate_min = EXCLUDED.rate_min, rate_max = EXCLUDED.rate_max, fee_pct = EXCLUDED.fee_pct,
      fee_flat = EXCLUDED.fee_flat, fee_plus_gst = EXCLUDED.fee_plus_gst, quote = EXCLUDED.quote, fetched_at = now();
    saved := saved + 1;
  END LOOP;
  RETURN jsonb_build_object('saved', saved, 'unknown_lenders', to_jsonb(unknown));
END $$;

CREATE FUNCTION upsert_product_variants(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  src crawl_sources; v jsonb; f jsonb; existing loan_products; new_hash text; free_bit int;
  changed int[] := '{}'; unchanged int := 0; deactivated int[] := '{}'; seen int[] := '{}';
  pid int; diff text[]; field text;
  numeric_fields text[] := ARRAY['min_income', 'credit_min', 'age_min', 'age_max', 'max_age_at_maturity'];
BEGIN
  SELECT * INTO src FROM crawl_sources WHERE source_id = (p->>'source_id')::int;

  DELETE FROM criteria WHERE source_id = src.source_id;
  INSERT INTO criteria (source_id, position, text, section, category, classified_by, rules)
  SELECT src.source_id, ord::int, c->>'text', coalesce(c->>'section', ''), c->>'category', c->>'classified_by',
         coalesce(c->'rules', '[]')
    FROM jsonb_array_elements(coalesce(p->'criteria', '[]')) WITH ORDINALITY AS t(c, ord);

  FOR v IN SELECT * FROM jsonb_array_elements(p->'variants') LOOP
    f := v->'fields';
    new_hash := md5(jsonb_build_object('f', f, 'c', v->>'criteria_confidence', 'n', v->'notes')::text);
    SELECT * INTO existing FROM loan_products
     WHERE lender_id = src.lender_id AND product_name = v->>'product_name' AND segment = (v->>'segment')::employment_status;

    IF existing.product_id IS NOT NULL AND existing.content_hash = new_hash AND existing.is_active THEN
      UPDATE loan_products SET last_seen_at = now(), missed_crawls = 0 WHERE product_id = existing.product_id;
      unchanged := unchanged + 1; seen := seen || existing.product_id; CONTINUE;
    END IF;

    IF existing.product_id IS NULL OR existing.bit_index IS NULL THEN
      SELECT min(g) INTO free_bit FROM generate_series(0, 63) g
       WHERE g NOT IN (SELECT bit_index FROM loan_products WHERE bit_index IS NOT NULL);
      IF free_bit IS NULL THEN RAISE EXCEPTION 'no free bit_index: 64 active product variants already'; END IF;
    ELSE
      free_bit := existing.bit_index;
    END IF;

    INSERT INTO loan_products AS lp (lender_id, source_id, segment, product_name, bit_index, min_income, credit_min,
                                     age_min, age_max, max_age_at_maturity, criteria_confidence, provenance, notes,
                                     content_hash, is_active, missed_crawls, last_seen_at, updated_at)
    VALUES (src.lender_id, src.source_id, (v->>'segment')::employment_status, v->>'product_name', free_bit,
            (f->'income_min'->>'value')::numeric, (f->'credit_min'->>'value')::int, (f->'age_min'->>'value')::int,
            (f->'age_max'->>'value')::int, (f->'max_age_at_maturity'->>'value')::int,
            (v->>'criteria_confidence')::criteria_confidence,
            (SELECT coalesce(jsonb_object_agg(k, jsonb_build_object('quotes', val->'quotes', 'confidence', val->'confidence',
                                                                    'url', p->>'url', 'fetched_at', now())), '{}')
               FROM jsonb_each(f) AS e(k, val)),
            coalesce(v->'notes', '[]'), new_hash, true, 0, now(), now())
    ON CONFLICT (lender_id, product_name, segment) DO UPDATE SET
      source_id = EXCLUDED.source_id, bit_index = EXCLUDED.bit_index, min_income = EXCLUDED.min_income,
      credit_min = EXCLUDED.credit_min, age_min = EXCLUDED.age_min, age_max = EXCLUDED.age_max,
      max_age_at_maturity = EXCLUDED.max_age_at_maturity, criteria_confidence = EXCLUDED.criteria_confidence,
      provenance = EXCLUDED.provenance, notes = EXCLUDED.notes, content_hash = EXCLUDED.content_hash,
      is_active = true, missed_crawls = 0, last_seen_at = now(), updated_at = now()
    RETURNING product_id INTO pid;

    diff := '{}';
    IF existing.product_id IS NULL THEN diff := ARRAY['*'];
    ELSE
      FOREACH field IN ARRAY numeric_fields LOOP
        IF (to_jsonb(existing)->>field)::numeric IS DISTINCT FROM
           (f->(CASE field WHEN 'min_income' THEN 'income_min' ELSE field END)->>'value')::numeric
        THEN diff := diff || field; END IF;
      END LOOP;
      IF existing.criteria_confidence::text IS DISTINCT FROM v->>'criteria_confidence' THEN diff := diff || 'criteria_confidence'; END IF;
      IF existing.notes IS DISTINCT FROM coalesce(v->'notes', '[]') THEN diff := diff || 'notes'; END IF;
      IF NOT existing.is_active THEN diff := diff || 'is_active'; END IF;
    END IF;
    INSERT INTO loan_product_versions (product_id, version, snapshot, changed_fields)
    SELECT pid, coalesce(max(version), 0) + 1, (SELECT to_jsonb(lp) FROM loan_products lp WHERE product_id = pid), diff
      FROM loan_product_versions WHERE product_id = pid;
    changed := changed || pid; seen := seen || pid;
  END LOOP;

  -- A segment that vanished from a successfully parsed page is gone now (no grace period): free its bit.
  WITH gone AS (
    UPDATE loan_products SET is_active = false, bit_index = NULL, updated_at = now()
     WHERE source_id = src.source_id AND is_active AND NOT (product_id = ANY (seen))
    RETURNING product_id)
  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO deactivated FROM gone;

  RETURN jsonb_build_object('changed', to_jsonb(changed), 'unchanged', unchanged, 'deactivated', to_jsonb(deactivated));
END $$;

CREATE VIEW effective_products AS
SELECT lp.*, l.canonical_name AS lender_name, l.type AS lender_type,
       r.rate_min, r.rate_max, r.fee_pct, r.fee_flat, r.fee_plus_gst, r.authority AS rate_authority, r.quote AS rate_quote
  FROM loan_products lp
  JOIN lenders l USING (lender_id)
  LEFT JOIN LATERAL (
    SELECT lr.*, s.authority FROM lender_rates lr JOIN crawl_sources s USING (source_id)
     WHERE lr.lender_id = lp.lender_id ORDER BY s.authority DESC, lr.fetched_at DESC LIMIT 1) r ON true
 WHERE lp.is_active;

CREATE FUNCTION finish_crawl_run(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE started timestamptz := (p->>'run_started')::timestamptz; missed int[]; deactivated int[]; changed int[];
BEGIN
  WITH m AS (
    UPDATE loan_products SET missed_crawls = missed_crawls + 1
     WHERE is_active AND last_seen_at < started RETURNING product_id)
  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO missed FROM m;

  WITH d AS (
    UPDATE loan_products SET is_active = false, bit_index = NULL, updated_at = now()
     WHERE is_active AND missed_crawls >= 3 RETURNING product_id)
  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO deactivated FROM d;

  -- Rate disagreements between a lender's own page and the aggregator: own page wins; keep the evidence.
  DELETE FROM source_conflicts WHERE field = 'rate_min';
  INSERT INTO source_conflicts (lender_id, field, values, resolved_value, rule)
  SELECT lr.lender_id, 'rate_min',
         jsonb_agg(jsonb_build_object('source_id', lr.source_id, 'authority', s.authority, 'value', lr.rate_min) ORDER BY s.authority),
         (array_agg(lr.rate_min::text ORDER BY s.authority DESC))[1],
         'lender page (authority 2) beats aggregator (authority 1)'
    FROM lender_rates lr JOIN crawl_sources s USING (source_id)
   GROUP BY lr.lender_id HAVING count(DISTINCT lr.rate_min) > 1;

  SELECT coalesce(array_agg(product_id ORDER BY product_id), '{}') INTO changed
    FROM loan_products WHERE updated_at >= started;
  RETURN jsonb_build_object('missed', to_jsonb(missed), 'deactivated', to_jsonb(deactivated),
                            'changed_since_start', to_jsonb(changed));
END $$;
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: all pass (11 new tests).

- [ ] **Step 5: Commit**

```bash
git add db/migrations/004_crawl_functions.sql tests/db/test_crawl_functions.py
git commit -m "feat(db): crawl functions - fetch log, moves, rates, versioned bit-indexed variants, run finish"
```

---

### Task 3: HTML text blocks, tables and fetch helpers

**Files:**
- Create: `n8n/lib/html.js`, `n8n/lib/fetch.js`, `tests/n8n/helpers.mjs`, `tests/n8n/html.test.mjs`, `tests/n8n/fetch.test.mjs`
- Modify: `Makefile` (the `test` target also runs `node --test tests/n8n`)

**Interfaces:**
- Produces:
  - `html.js`: `decodeEntities(s)`, `textOf(fragment)`, `textBlocks(html, minWords=3) → string[]`, `sectionedBlocks(html, minWords=3) → [{text, section}]`, `tables(html) → string[][][]`.
  - `fetch.js`: `USER_AGENT`, `isAllowed(robotsTxt, url, agent=USER_AGENT) → boolean`, `contentHash(blocks) → hex`, `readResponse(source, response) → {action, location?}`, where `response` is n8n's full response `{statusCode, headers, body}` and `action` is one of `ok | not_modified | moved | error`.
  - `tests/n8n/helpers.mjs`: `fixture(name) → html string`, and `lib(name)` loading `n8n/lib/<name>.js`.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/helpers.mjs`:
```js
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export const fixture = (name) =>
  gunzipSync(readFileSync(new URL(`../fixtures/crawl/${name}.html.gz`, import.meta.url))).toString("utf8");
export const lib = (name) => require(`../../n8n/lib/${name}.js`);
```

`tests/n8n/html.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lib } from "./helpers.mjs";

const { decodeEntities, textBlocks, sectionedBlocks, tables } = lib("html");

test("decodes named, decimal and hex entities", () => {
  assert.equal(decodeEntities("Rs&nbsp;&amp;&#8377;&#x20B9;&rsquo;"), "Rs &₹₹’");
});

test("navigation, header and footer text is dropped", () => {
  const html = "<header><li>Self-Employed Business Loan menu</li></header><nav><p>Self Employed Banking menu</p></nav>"
    + "<main><p>Individuals aged 21 to 60 years</p></main><footer><p>Copyright Self Employed footer text</p></footer>";
  assert.deepEqual(textBlocks(html), ["Individuals aged 21 to 60 years"]);
});

test("HDFC page keeps the real criteria and no menu self-employed noise", () => {
  const blocks = textBlocks(fixture("hdfc"));
  assert.ok(blocks.includes("Individuals aged 21 to 60 years"));
  assert.ok(blocks.some((b) => b.startsWith("No, self-employed individuals are not eligible")));
  assert.ok(!blocks.some((b) => b.startsWith("Self-Employed View All")), "mega-menu text leaked");
});

test("blocks carry their nearest heading as section (headings under 3 words still set it)", () => {
  const html = "<h2>Self-employed</h2><li>Minimum age should be 25 years</li><h2>Salaried</h2><li>Minimum age is 23 years</li>";
  assert.deepEqual(sectionedBlocks(html), [
    { text: "Minimum age should be 25 years", section: "Self-employed" },
    { text: "Minimum age is 23 years", section: "Salaried" },
  ]);
});

test("BankBazaar rate table parses into 14 rows of 3 cells", () => {
  const [rates] = tables(fixture("bankbazaar"));
  assert.equal(rates.length, 14);
  assert.deepEqual(rates[0], ["Bank Name", "Interest Rate (p.a.)", "Processing Fee"]);
  assert.deepEqual(rates[2], ["HDFC Bank", "9.99% p.a. to 24.00% p.a.", "Rs. 6,500 + GST"]);
});
```

`tests/n8n/fetch.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { isAllowed, contentHash, readResponse, USER_AGENT } = lib("fetch");
const SRC = { source_id: 7, url: "https://www.kotak.com/en/personal-loan/eligibility.html" };

test("robots: Disallow under the * group blocks matching paths only", () => {
  const robots = "User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /myaccount\nDisallow: /*-partners.html\nAllow: /";
  assert.equal(isAllowed(robots, "https://x.com/personal-loan-interest-rate.html"), true);
  assert.equal(isAllowed(robots, "https://x.com/myaccount/login"), false);
  assert.equal(isAllowed(robots, "https://x.com/a/b-partners.html"), false);
});

test("robots: a specific group for our agent overrides *", () => {
  const robots = "User-agent: *\nAllow: /\n\nUser-agent: ClickPeLoanEngineBot\nDisallow: /loans/";
  assert.equal(isAllowed(robots, "https://x.com/loans/pl"), false);
});

test("robots: longest match wins between Allow and Disallow", () => {
  const robots = "User-agent: *\nDisallow: /loans/\nAllow: /loans/personal-loan/";
  assert.equal(isAllowed(robots, "https://x.com/loans/personal-loan/eligibility"), true);
  assert.equal(isAllowed(robots, "https://x.com/loans/home"), false);
});

test("robots: missing or empty robots.txt allows everything", () => {
  assert.equal(isAllowed("", "https://x.com/anything"), true);
  assert.equal(isAllowed(null, "https://x.com/anything"), true);
});

test("content hash depends on block text only (Review Focus #2)", () => {
  assert.equal(contentHash(["a", "b"]), contentHash(["a", "b"]));
  assert.notEqual(contentHash(["a", "b"]), contentHash(["a", "c"]));
  assert.match(contentHash(["a"]), /^[0-9a-f]{64}$/);
});

test("responses map to actions; redirects are never followed", () => {
  assert.deepEqual(readResponse(SRC, { statusCode: 200, headers: {}, body: "<p>x</p>" }), { action: "ok" });
  assert.deepEqual(readResponse(SRC, { statusCode: 304, headers: {} }), { action: "not_modified" });
  assert.deepEqual(readResponse(SRC, { statusCode: 301, headers: { location: "https://www.kotak.bank.in/en/pl/eligibility.html" } }),
                   { action: "moved", location: "https://www.kotak.bank.in/en/pl/eligibility.html" });
  assert.deepEqual(readResponse(SRC, { statusCode: 302, headers: { location: "/en/new.html" } }),
                   { action: "moved", location: "https://www.kotak.com/en/new.html" });
  assert.deepEqual(readResponse(SRC, { statusCode: 404, headers: {} }), { action: "error" });
});

test("user agent identifies the bot and links the repo", () => {
  assert.match(USER_AGENT, /^ClickPeLoanEngineBot\/1\.0 \(\+https:\/\/github\.com\//);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test tests/n8n`
Expected: FAIL with `Cannot find module '../../n8n/lib/html.js'`.

- [ ] **Step 3: Implement**

`n8n/lib/html.js`:
```js
// Readable text from raw HTML without a DOM: n8n Code nodes have no HTML parser available.
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", rupee: "₹" };
const DROP = /<(script|style|noscript|svg|nav|header|footer)\b[\s\S]*?<\/\1\s*>/gi;
const BLOCK = /<(p|li|td|th|h[1-4])\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const squash = (s) => s.replace(/\s+/g, " ").trim();
const textOf = (fragment) => squash(decodeEntities(fragment.replace(/<[^>]+>/g, " ")));

// Blocks of >= minWords words with their nearest preceding h1-h4 heading as `section`.
function sectionedBlocks(html, minWords = 3) {
  const body = html.replace(DROP, " ");
  const out = [], seen = new Set();
  let section = "";
  for (const m of body.matchAll(BLOCK)) {
    const text = textOf(m[2]);
    if (/^h[1-4]$/i.test(m[1])) section = text;
    if (text.split(" ").length >= minWords && !seen.has(text)) { seen.add(text); out.push({ text, section }); }
  }
  return out;
}

const textBlocks = (html, minWords = 3) => sectionedBlocks(html, minWords).map((b) => b.text);

function tables(html) {
  const body = html.replace(DROP, " ");
  return [...body.matchAll(/<table\b[\s\S]*?<\/table\s*>/gi)].map((t) =>
    [...t[0].matchAll(/<tr\b[\s\S]*?<\/tr\s*>/gi)]
      .map((tr) => [...tr[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]\s*>/gi)].map((c) => textOf(c[1])))
      .filter((row) => row.length));
}

module.exports = { decodeEntities, textOf, textBlocks, sectionedBlocks, tables };
```

`n8n/lib/fetch.js`:
```js
// Polite fetching: robots.txt evaluation, content hashing, and response → action mapping.
const crypto = require("crypto");

const USER_AGENT = "ClickPeLoanEngineBot/1.0 (+https://github.com/SaiSakthidar/loan-eligibility-engine)";

function robotsGroups(txt) {
  const groups = [];
  let current = null, lastWasAgent = false;
  for (const raw of String(txt || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === "user-agent") {
      if (!lastWasAgent) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (current && (key === "allow" || key === "disallow")) current.rules.push({ allow: key === "allow", path: value });
    }
  }
  return groups;
}

function patternToRegex(path) {
  const escaped = path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp("^" + (escaped.endsWith("\\$") ? escaped.slice(0, -2) + "$" : escaped));
}

function isAllowed(robotsTxt, url, agent = USER_AGENT) {
  const groups = robotsGroups(robotsTxt);
  const token = agent.split("/")[0].toLowerCase();
  const group = groups.find((g) => g.agents.some((a) => a !== "*" && token.startsWith(a)))
             || groups.find((g) => g.agents.includes("*"));
  if (!group) return true;
  const u = new URL(url), target = u.pathname + u.search;
  let best = null;
  for (const r of group.rules) {
    if (r.path === "") continue;                       // "Disallow:" with no path allows everything
    if (patternToRegex(r.path).test(target) && (!best || r.path.length > best.path.length
        || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return best ? best.allow : true;
}

const contentHash = (blocks) => crypto.createHash("sha256").update(blocks.join("\n")).digest("hex");

function readResponse(source, response) {
  const status = Number(response.statusCode);
  const headers = Object.fromEntries(Object.entries(response.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (status === 304) return { action: "not_modified" };
  if (status >= 300 && status < 400 && headers.location) {
    return { action: "moved", location: new URL(headers.location, source.url).toString() };
  }
  return status >= 200 && status < 300 ? { action: "ok" } : { action: "error" };
}

module.exports = { USER_AGENT, isAllowed, contentHash, readResponse };
```

Change the `test` target in `Makefile` so the n8n suite runs too:
```make
test: test-db-up
	TEST_ADMIN_URL=$(TEST_ADMIN_URL) $(PY) -m pytest
	node --test tests/ui tests/n8n
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `node --test tests/n8n`
Expected: `# pass 12`, `# fail 0`.

- [ ] **Step 5: Commit**

```bash
git add n8n/lib/html.js n8n/lib/fetch.js tests/n8n Makefile
git commit -m "feat(crawler): dom-free text blocks/tables and polite fetch helpers (robots, hash, redirects)"
```

---

### Task 4: Rate and fee parsers

**Files:**
- Create: `n8n/lib/rates.js`, `tests/n8n/rates.test.mjs`

**Interfaces:**
- Consumes: `tables` and `textBlocks` (Task 3), in tests.
- Produces:
  - `parseRate(text) → {rate_min, rate_max|null} | null`.
  - `parseFee(text) → {fee_pct|null, fee_flat|null, fee_plus_gst} | null`.
  - `parseRateTable(rows) → [{lender, rate_min, rate_max, fee_pct, fee_flat, fee_plus_gst, quote}]`.
  - `parseKeyValueRates(rows) → {rate_min, rate_max, fee_*, quote} | null`.
  - `parseRateProse(blocks) → {rate_min, rate_max, quote} | null`.
  - Rates outside 5–45% are ignored.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/rates.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lib } from "./helpers.mjs";

const { parseRate, parseFee, parseRateTable, parseKeyValueRates, parseRateProse } = lib("rates");
const { tables, textBlocks } = lib("html");

test("rate phrases", () => {
  assert.deepEqual(parseRate("9.99% p.a. to 24.00% p.a."), { rate_min: 9.99, rate_max: 24 });
  assert.deepEqual(parseRate("10.99% p.a. onwards"), { rate_min: 10.99, rate_max: null });
  assert.deepEqual(parseRate("Floating: Starting from 10.25% p.a. Fixed: Starting from 11.25% p.a."), { rate_min: 11.25, rate_max: null });
  assert.deepEqual(parseRate("12% - 28%(Fixed)"), { rate_min: 12, rate_max: 28 });
  assert.equal(parseRate("Up to 2% cashback"), null);  // Review Focus #3: 2% is not a loan rate
});

test("fee phrases", () => {
  assert.deepEqual(parseFee("Rs. 6,500 + GST"), { fee_pct: null, fee_flat: 6500, fee_plus_gst: true });
  assert.deepEqual(parseFee("Up to 2% of loan amount"), { fee_pct: 2, fee_flat: null, fee_plus_gst: false });
  assert.deepEqual(parseFee("0% to 3.5% of loan amount"), { fee_pct: 3.5, fee_flat: null, fee_plus_gst: false });
  assert.deepEqual(parseFee("Up to 4% (plus applicable Taxes)"), { fee_pct: 4, fee_flat: null, fee_plus_gst: true });
});

test("BankBazaar table → 13 lender rows with correct HDFC and PNB values", () => {
  const rows = parseRateTable(tables(fixture("bankbazaar"))[0]);
  assert.equal(rows.length, 13);
  const hdfc = rows.find((r) => r.lender === "HDFC Bank");
  assert.deepEqual({ ...hdfc, quote: undefined }, { lender: "HDFC Bank", rate_min: 9.99, rate_max: 24, fee_pct: null,
    fee_flat: 6500, fee_plus_gst: true, quote: undefined });
  assert.equal(rows.find((r) => r.lender === "Punjab National Bank").rate_min, 11.25);
});

test("Poonawalla key/value table", () => {
  const out = parseKeyValueRates(tables(fixture("poonawalla_rates")).flat());
  assert.equal(out.rate_min, 9.99);
  assert.equal(out.fee_pct, 4);
  assert.equal(out.fee_plus_gst, true);
});

test("prose rates skip worked examples", () => {
  assert.deepEqual({ ...parseRateProse(textBlocks(fixture("iifl_rates"))), quote: undefined },
                   { rate_min: 12, rate_max: 28, quote: undefined });
  assert.equal(parseRateProse(textBlocks(fixture("adityabirla_rates"))).rate_min, 10.99);
  assert.equal(parseRateProse(["Let's say you borrow at an interest rate of 15% for 2 years"]), null);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test tests/n8n/rates.test.mjs`
Expected: FAIL with `Cannot find module '../../n8n/lib/rates.js'`.

- [ ] **Step 3: Implement**

`n8n/lib/rates.js`:
```js
// Interest-rate and processing-fee phrases → numbers (aggregator tables and lender pages).
const RATE_RANGE = [5, 45];
const pctValues = (t) => [...t.matchAll(/(\d{1,2}(?:\.\d{1,2})?)\s*%/g)].map((m) => Number(m[1]));
const firstSentenceWithPct = (t) => (t.split(/(?<=\.)\s+/).find((s) => /\d\s*%/.test(s)) || t).trim();

function parseRate(text) {
  const t = text.replace(/\*/g, "");
  const pcts = pctValues(t).filter((v) => v >= RATE_RANGE[0] && v <= RATE_RANGE[1]);
  if (!pcts.length) return null;
  const rangeLike = /\bto\b|-|–/.test(t) && pcts.length >= 2;
  const fixed = t.match(/fixed[^%]*?(\d{1,2}(?:\.\d{1,2})?)\s*%/i);
  if (fixed && !rangeLike) return { rate_min: Number(fixed[1]), rate_max: null };   // personal loans are fixed-rate
  return { rate_min: Math.min(...pcts), rate_max: rangeLike ? Math.max(...pcts) : null };
}

function parseFee(text) {
  const t = text.replace(/\*/g, "");
  const gst = /\+\s*gst|plus (?:applicable )?(?:gst|taxes)/i.test(t);
  if (/\bnil\b|zero processing/i.test(t)) return { fee_pct: 0, fee_flat: null, fee_plus_gst: false };
  const pcts = pctValues(t).filter((v) => v <= 10);
  if (pcts.length) return { fee_pct: Math.max(...pcts), fee_flat: null, fee_plus_gst: gst };   // conservative: worst case
  const flat = t.match(/(?:rs\.?|₹|inr)\s?([\d,]{3,})/i);
  return flat ? { fee_pct: null, fee_flat: Number(flat[1].replace(/,/g, "")), fee_plus_gst: gst } : null;
}

function parseRateTable(rows) {
  const header = (rows[0] || []).map((c) => c.toLowerCase());
  const iLender = header.findIndex((c) => /bank|lender|name/.test(c));
  const iRate = header.findIndex((c) => /interest|rate/.test(c));
  const iFee = header.findIndex((c) => /processing|fee/.test(c));
  if (iLender < 0 || iRate < 0) return [];
  return rows.slice(1).map((r) => {
    const rate = parseRate(r[iRate] || "");
    if (!rate) return null;
    const fee = iFee >= 0 ? parseFee(r[iFee] || "") : null;
    return { lender: r[iLender], ...rate, ...(fee || { fee_pct: null, fee_flat: null, fee_plus_gst: false }),
             quote: r.join(" | ") };
  }).filter(Boolean);
}

function parseKeyValueRates(rows) {
  let rate = null, fee = null, quotes = [];
  for (const [key, value] of rows.filter((r) => r.length >= 2)) {
    if (!rate && /interest rate/i.test(key)) { rate = parseRate(value); if (rate) quotes.push(`${key} ${value}`); }
    if (!fee && /processing/i.test(key)) { fee = parseFee(value); if (fee) quotes.push(`${key} ${value}`); }
  }
  return rate ? { ...rate, ...(fee || { fee_pct: null, fee_flat: null, fee_plus_gst: false }), quote: quotes.join(" | ") } : null;
}

const EXAMPLE = /let['’]s say|for (?:instance|example)|suppose|calculate|total interest/i;
function parseRateProse(blocks) {
  for (const b of blocks) {
    if (EXAMPLE.test(b) || !/interest rate/i.test(b)) continue;
    const rate = parseRate(b);
    if (rate) return { ...rate, quote: firstSentenceWithPct(b) };
  }
  return null;
}

module.exports = { parseRate, parseFee, parseRateTable, parseKeyValueRates, parseRateProse };
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `node --test tests/n8n/rates.test.mjs`
Expected: `# pass 5`.

- [ ] **Step 5: Commit**

```bash
git add n8n/lib/rates.js tests/n8n/rates.test.mjs
git commit -m "feat(crawler): rate/fee parsers for aggregator tables, key/value tables and prose"
```

---

### Task 5: Criteria classifier and product compiler

**Files:**
- Create: `n8n/lib/criteria.js`, `n8n/lib/compile.js`, `tests/n8n/criteria.test.mjs`, `tests/n8n/compile.test.mjs`

**Interfaces:**
- Consumes: `sectionedBlocks` (Task 3), in tests.
- Produces:
  - `criteria.js`: `classify(sentence, section="") → {category: "hard_rule"|"needs_unknown_data", rules: [{field, value, confidence, segment?}], notes, quote, classified_by: "regex"} | null`; `isCandidate(text) → boolean`; `segmentOf(text) → "salaried"|"self_employed"|undefined`.
  - `compile.js`: `compileProduct(classified) → {variants: [{segment, product_name: "Personal Loan", fields: {f: {value, confidence, quotes}}, criteria_confidence, employment_confidence, notes}], conflicts: [{segment, field, candidates: [{value, quote}]}]}`; `SANITY` ranges; `NOISE`.
  - The field names `credit_min`, `income_min`, `age_min`, `age_max` and `max_age_at_maturity` match Task 2's SQL.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/criteria.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { classify, isCandidate } = lib("criteria");
const rules = (s, section) => classify(s, section)?.rules.map(({ field, value, confidence, segment }) =>
  [field, value, confidence, segment].filter((x) => x !== undefined));

test("credit score: stated vs inferred (soft wording)", () => {
  assert.deepEqual(rules("you need a minimum credit score of 720 to be eligible"), [["credit_min", 720, "stated"]]);
  assert.deepEqual(rules("A credit score of 700 or above is ideal for higher chances of loan approval"),
                   [["credit_min", 700, "inferred"]]);
});

test("age range, minimum/maximum, and age at maturity / end of tenure", () => {
  assert.deepEqual(rules("Individuals aged 21 to 60 years"), [["age_min", 21, "stated"], ["age_max", 60, "stated"]]);
  assert.deepEqual(rules("Maximum Age: 60 years, extendable to 62 years"), [["age_max", 60, "stated"]]);
  assert.deepEqual(rules("The maximum age at loan maturity should be 60 years."), [["max_age_at_maturity", 60, "stated"]]);
  assert.deepEqual(rules("Age: Minimum age is 23 years, maximum age at the end of the tenure is 65 years.", "Self-Employed"),
                   [["max_age_at_maturity", 65, "stated", "self_employed"], ["age_min", 23, "stated", "self_employed"]]);
});

test("per-employment minimum ages in one sentence (ICICI)", () => {
  assert.deepEqual(rules("Age requirement: Minimum 18 years for salaried applicants and 23 years for self-employed individuals."),
                   [["age_min", 18, "stated", "salaried"], ["age_min", 23, "stated", "self_employed"]]);
});

test("income: single value, and a range uses the conservative upper bound as inferred", () => {
  assert.deepEqual(rules("Those with a minimum net monthly income of ₹25,000."), [["income_min", 25000, "stated"]]);
  assert.deepEqual(rules("The minimum income starts from ₹20,000 and goes up to ₹40,000 depending on your city"),
                   [["income_min", 40000, "inferred"]]);
});

test("employment: explicit exclusion wins, explicit inclusion, employer types imply salaried", () => {
  assert.deepEqual(rules("No, self-employed individuals are not eligible for a Personal Loan. They can opt for a Business Loan."),
                   [["exclude_employment", "self_employed", "stated"]]);
  assert.deepEqual(rules("However, Aditya Birla Capital does not offer loans to self-employed individuals."),
                   [["exclude_employment", "self_employed", "stated"]]);
  assert.deepEqual(rules("Yes, self-employed individuals are eligible for personal loans if they fulfill certain criteria"),
                   [["allow_employment", ["salaried", "self_employed"], "stated"]]);
  assert.deepEqual(rules("Employees working in private limited companies and public sector undertakings"),
                   [["allow_employment", ["salaried"], "stated"]]);
});

test("criteria needing data we do not have become notes", () => {
  const c = classify("Applicants must possess at least one year of work experience.");
  assert.equal(c.category, "needs_unknown_data");
  assert.deepEqual(c.notes, ["Applicants must possess at least one year of work experience."]);
});

test("a page silent on employment defaults to salaried with inferred confidence", () => {
  const { compileProduct } = lib("compile");
  const { variants } = compileProduct([classify("Individuals aged 21 to 60 years")]);
  assert.deepEqual(variants.map((v) => [v.segment, v.employment_confidence, v.criteria_confidence]), [["salaried", "inferred", "inferred"]]);
});

test("non-criteria and questions are not candidates", () => {
  assert.equal(classify("Apply online in minutes and get instant approval"), null);
  assert.equal(isCandidate("Are self-employed individuals eligible for a Personal Loan?"), false);
  assert.equal(isCandidate("Individuals aged 21 to 60 years"), true);
});
```

`tests/n8n/compile.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lib } from "./helpers.mjs";

const { sectionedBlocks } = lib("html");
const { classify, isCandidate } = lib("criteria");
const { compileProduct } = lib("compile");

const analyse = (name) => compileProduct(
  sectionedBlocks(fixture(name)).filter((b) => isCandidate(b.text)).map((b) => classify(b.text, b.section)));
const summary = (name) => Object.fromEntries(analyse(name).variants.map((v) =>
  [v.segment, Object.fromEntries(Object.entries(v.fields).map(([k, f]) => [k, f.value]))]));

test("HDFC: salaried only (explicit self-employed exclusion), 720 / ₹25,000 / 21-60", () => {
  assert.deepEqual(summary("hdfc"), { salaried: { credit_min: 720, income_min: 25000, age_min: 21, age_max: 60 } });
});

test("ICICI: two segments with segment-specific ages", () => {
  const s = summary("icici");
  assert.deepEqual(Object.keys(s).sort(), ["salaried", "self_employed"]);
  assert.equal(s.salaried.age_min, 18);
  assert.equal(s.self_employed.age_min, 23);
  assert.equal(s.self_employed.max_age_at_maturity, 65);
});

test("Axis: employer-type sentences ('Employees of the government sector…') → salaried, stated", () => {
  const { variants } = analyse("axis");
  assert.deepEqual(variants.map((v) => [v.segment, v.employment_confidence]), [["salaried", "stated"]]);
  assert.equal(variants[0].fields.max_age_at_maturity.value, 60);
});

test("Aditya Birla: self-employed excluded despite a 'Loan for Self-employed' product link", () => {
  assert.deepEqual(Object.keys(summary("adityabirla")), ["salaried"]);
});

test("IIFL: self-employed allowed; conflicting minimum ages are surfaced for resolution", () => {
  const { variants, conflicts } = analyse("iifl");
  assert.deepEqual(variants.map((v) => v.segment).sort(), ["salaried", "self_employed"]);
  const ageConflict = conflicts.find((c) => c.field === "age_min" && c.segment === "self_employed");
  assert.ok(ageConflict, "expected an age_min conflict for self_employed");
  assert.deepEqual([...new Set(ageConflict.candidates.map((c) => c.value))].sort(), [23, 25]);
});

test("out-of-range values never reach a variant (Review Focus #3)", () => {
  const out = compileProduct([classify("A credit score of 950 is required"), classify("Individuals aged 21 to 99 years")]);
  const fields = out.variants[0].fields;
  assert.equal(fields.credit_min, undefined);
  assert.equal(fields.age_max, undefined);
  assert.equal(fields.age_min.value, 21);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test tests/n8n/criteria.test.mjs tests/n8n/compile.test.mjs`
Expected: FAIL with `Cannot find module '../../n8n/lib/criteria.js'`.

- [ ] **Step 3: Implement**

`n8n/lib/criteria.js`:
```js
// Regex-first classification of one eligibility sentence into typed rules.
const SOFT = /\b(prefer(?:red)?|ideal(?:ly)?|favou?rable|generally|around|typically|recommended|good|higher chances|improves?)\b/i;
const EXCLUDES_SE = /self[- ]employed[^.]*\b(?:are not|is not|not eligible|ineligible|cannot)\b|\b(?:does not|do not|doesn't) offer[^.]*self[- ]employed/i;
const ALLOWS_SE = /self[- ]employed[^.]*\b(?:are|is|may be|can be)\s+(?:also\s+)?eligible|salaried\s*(?:or|and|\/)\s*self[- ]employed|self[- ]employed\s*(?:or|and|\/)\s*salaried/i;
const SALARIED_EMPLOYER = /\b(MNC|private limited|public limited|public sector|PSU|government)\b/i;
const UNKNOWN_DATA = /work experience|years? (?:of )?(?:employment|in business)|employed for at least|business vintage|functioning business|\bITR\b|income tax return|current (?:job|employer|company)|residence stability|co-applicant|existing (?:obligations|EMIs?|debts?)|debt-to-income|FOIR/i;
const SIGNAL = /cibil|credit score|\bage\b|aged|years|income|salary|salaried|self[- ]employed|employ/i;
const num = (s) => Number(String(s).replace(/,/g, ""));

function segmentOf(text) {
  const se = /self[- ]employed/i.test(text), sal = /\bsalaried\b/i.test(text);
  return se && !sal ? "self_employed" : sal && !se ? "salaried" : undefined;
}

function classify(sentence, section = "") {
  const s = sentence, rules = [], seg = segmentOf(s) || segmentOf(section);
  const add = (field, value, confidence = "stated", segment = seg) =>
    rules.push(segment ? { field, value, confidence, segment } : { field, value, confidence });

  const credit = s.match(/(?:cibil|credit score)[^.]*?\b([3-9]\d\d)\b/i);
  if (credit) add("credit_min", num(credit[1]), SOFT.test(s) ? "inferred" : "stated", undefined);

  const maturity = s.match(/(?:age at (?:the time of )?(?:loan )?maturity|(?:age )?at the end of (?:the )?(?:loan )?tenure)[^.]*?(\d{2})/i);
  if (maturity) add("max_age_at_maturity", num(maturity[1]));

  const perSeg = [...s.matchAll(/(\d{2})\s*years?\s*for\s*(salaried|self[- ]employed)/gi)];
  for (const m of perSeg) add("age_min", num(m[1]), "stated", /self/i.test(m[2]) ? "self_employed" : "salaried");
  if (!perSeg.length) {
    const range = s.match(/\b(\d{2})\s*(?:years?)?\s*(?:to|-|–|and)\s*(?:the maximum age of\s*)?(\d{2})\s*years/i);
    if (range && /\bage|aged|years old/i.test(s) && !maturity) { add("age_min", num(range[1])); add("age_max", num(range[2])); }
    else {
      const min = s.match(/minimum age[^.]*?(\d{2})|age[^.]*?minimum[^.]*?(\d{2})|age (?:should be|of)\s*(\d{2})/i);
      if (min) add("age_min", num(min[1] || min[2] || min[3]));
      const max = !maturity && s.match(/maximum age[^.]*?(\d{2})/i);
      if (max) add("age_max", num(max[1]));
    }
  }

  const amounts = [...s.matchAll(/(?:income|salary)[^.₹]*?(?:₹|rs\.?|inr)\s?([\d,]{4,})(?:[^.₹]*?(?:to|up to|-)\s*(?:₹|rs\.?|inr)\s?([\d,]{4,}))?/gi)];
  if (amounts.length) {
    const values = amounts.flatMap((m) => [m[1], m[2]].filter(Boolean).map(num));
    add("income_min", Math.max(...values), values.length > 1 ? "inferred" : "stated");
  }

  if (EXCLUDES_SE.test(s)) add("exclude_employment", "self_employed", "stated", undefined);
  else if (ALLOWS_SE.test(s)) add("allow_employment", ["salaried", "self_employed"], "stated", undefined);
  else if (SALARIED_EMPLOYER.test(s) && /employ/i.test(s)) add("allow_employment", ["salaried"], "stated", undefined);

  const notes = UNKNOWN_DATA.test(s) ? [s] : [];
  const category = rules.length ? "hard_rule" : notes.length ? "needs_unknown_data" : null;
  return category && { category, rules, notes, quote: s, section, classified_by: "regex" };
}

const isCandidate = (text) => SIGNAL.test(text) && text.length <= 400 && !text.trim().endsWith("?");

module.exports = { classify, isCandidate, segmentOf };
```

`n8n/lib/compile.js`:
```js
// Classified sentences → product variants (one per employment segment) + conflicts for escalation.
const NOISE = /\b(tips?|boost|improve|increase|insurance|floater|child|calculator|blog|for instance|for example|let['’]s say|suppose|you can get|loans? (?:of|up to) ₹|loan amount)\b/i;
const SANITY = { credit_min: [300, 900], income_min: [1000, 10000000], age_min: [18, 80], age_max: [18, 80], max_age_at_maturity: [18, 80] };
const MIN_FIELDS = new Set(["credit_min", "income_min", "age_min"]);
const inRange = (field, v) => Number.isFinite(v) && v >= SANITY[field][0] && v <= SANITY[field][1];

function vote(rules, field) {
  const stated = rules.filter((r) => r.confidence === "stated"), pool = stated.length ? stated : rules;
  const counts = new Map();
  for (const r of pool) counts.set(r.value, (counts.get(r.value) || 0) + 1);
  const top = Math.max(...counts.values());
  const tied = [...counts].filter(([, n]) => n === top).map(([v]) => v);
  return { value: MIN_FIELDS.has(field) ? Math.max(...tied) : Math.min(...tied),
           confidence: stated.length ? "stated" : "inferred", quotes: [...new Set(pool.map((r) => r.quote))] };
}

function compileProduct(classified) {
  const kept = classified.filter((c) => c && !NOISE.test(c.quote));
  const rules = kept.filter((c) => c.category === "hard_rule")
    .flatMap((c) => c.rules.map((r) => ({ ...r, quote: c.quote })))
    .filter((r) => !(r.field in SANITY) || inRange(r.field, r.value));
  const notes = [...new Set(kept.flatMap((c) => c.notes))];
  const excluded = new Set(rules.filter((r) => r.field === "exclude_employment").map((r) => r.value));
  const allowed = new Set(rules.filter((r) => r.field === "allow_employment").flatMap((r) => r.value));
  const employmentStated = allowed.size > 0 || excluded.size > 0;
  if (allowed.size === 0) allowed.add("salaried");               // bank personal-loan norm when the page is silent
  for (const e of excluded) allowed.delete(e);

  const variants = [], conflicts = [];
  for (const segment of [...allowed].sort()) {
    const fields = {};
    for (const field of Object.keys(SANITY)) {
      const own = rules.filter((r) => r.field === field && r.segment === segment);
      const global = rules.filter((r) => r.field === field && !r.segment);
      const pick = own.length ? own : global;
      if (!pick.length) continue;
      fields[field] = vote(pick, field);
      const stated = pick.filter((r) => r.confidence === "stated");
      if (new Set(stated.map((r) => r.value)).size > 1) {
        conflicts.push({ segment, field, candidates: stated.map((r) => ({ value: r.value, quote: r.quote })) });
      }
    }
    const inferred = !employmentStated || Object.values(fields).some((f) => f.confidence === "inferred");
    variants.push({ segment, product_name: "Personal Loan", fields,
                    employment_confidence: employmentStated ? "stated" : "inferred",
                    criteria_confidence: inferred ? "inferred" : "stated", notes });
  }
  return { variants, conflicts };
}

module.exports = { compileProduct, NOISE, SANITY };
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `node --test tests/n8n/criteria.test.mjs tests/n8n/compile.test.mjs`
Expected: all pass. If a fixture assertion fails, print that fixture's `analyse(name)` output and fix the **regex** (not the expectation), unless the page text proves the expectation wrong. In that case, ledger a ruling that quotes the page.

- [ ] **Step 5: Commit**

```bash
git add n8n/lib/criteria.js n8n/lib/compile.js tests/n8n/criteria.test.mjs tests/n8n/compile.test.mjs
git commit -m "feat(crawler): regex criteria classifier and conservative segment compiler with conflict detection"
```

---

### Task 6: Embedding classification of leftover sentences

**Files:**
- Create: `n8n/lib/semantic.js`, `tests/n8n/semantic.test.mjs`

**Interfaces:**
- Produces:
  - `PROTOTYPES: {needs_unknown_data: string[], noise: string[]}`.
  - `EMBED_MODEL = "models/gemini-embedding-2"`.
  - `buildEmbedRequest(sentences: string[]) → {requests: [...]}` (the Gemini `batchEmbedContents` body). Prototypes come first, then the sentences.
  - `classifyByMeaning(sentences, embedResponse, {minScore=0.55, minMargin=0.03}) → [{text, category, score, classified_by: "embedding"}]`. The category is `needs_unknown_data` or `noise`. A low score or a small margin means `noise`.
  - `cosine(a, b)`.
  - `dedupeNotes(notes, vectors, threshold=0.92) → string[]`.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/semantic.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { PROTOTYPES, EMBED_MODEL, buildEmbedRequest, classifyByMeaning, cosine, dedupeNotes } = lib("semantic");
const nProto = PROTOTYPES.needs_unknown_data.length + PROTOTYPES.noise.length;

test("cosine similarity", () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
});

test("embed request lists prototypes first, then sentences, for the embedding model", () => {
  const req = buildEmbedRequest(["Graduate or diploma required"]);
  assert.equal(req.requests.length, nProto + 1);
  assert.equal(req.requests[0].model, EMBED_MODEL);
  assert.equal(req.requests.at(-1).content.parts[0].text, "Graduate or diploma required");
});

test("each sentence takes its nearest category; weak or ambiguous matches are noise", () => {
  // Fake 2-D embedding space: x-axis = needs_unknown_data, y-axis = noise.
  const protoVecs = [...PROTOTYPES.needs_unknown_data.map(() => [1, 0]), ...PROTOTYPES.noise.map(() => [0, 1])];
  const response = { embeddings: [...protoVecs, [0.95, 0.1], [0.1, 0.9], [0.7, 0.7]].map((values) => ({ values })) };
  const out = classifyByMeaning(["Graduate or diploma", "Apply now!", "Ambiguous"], response);
  assert.deepEqual(out.map((o) => o.category), ["needs_unknown_data", "noise", "noise"]);
  assert.ok(out.every((o) => o.classified_by === "embedding"));
});

test("near-duplicate notes collapse to the first occurrence", () => {
  const notes = ["At least one year of work experience", "Minimum 1 year work experience", "Graduate degree required"];
  assert.deepEqual(dedupeNotes(notes, [[1, 0], [0.99, 0.05], [0, 1]]), ["At least one year of work experience", "Graduate degree required"]);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test tests/n8n/semantic.test.mjs`
Expected: FAIL with `Cannot find module '../../n8n/lib/semantic.js'`.

- [ ] **Step 3: Implement**

`n8n/lib/semantic.js`:
```js
// Embedding rung of the ladder: leftover sentences regex could not classify → note vs noise.
const EMBED_MODEL = "models/gemini-embedding-2";
const PROTOTYPES = {
  needs_unknown_data: [
    "Applicants must have at least two years of work experience",
    "Self-employed applicants need two years of income tax returns",
    "The business should have been operational for at least three years",
    "You must have been with your current employer for at least six months",
    "Your existing EMIs and financial obligations affect eligibility",
    "Applicants must be graduates or hold a diploma",
    "You should have lived at your current residence for at least one year",
    "A co-applicant may be required for higher loan amounts",
  ],
  noise: [
    "Apply online in minutes and get instant approval",
    "Get the best personal loan offers with attractive interest rates",
    "Use our EMI calculator to plan your repayments",
    "Download the app to track your loan application",
    "Personal loans can be used for travel, weddings or medical emergencies",
    "Contact customer care for any queries",
  ],
};
const ORDER = [...PROTOTYPES.needs_unknown_data.map(() => "needs_unknown_data"), ...PROTOTYPES.noise.map(() => "noise")];

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const buildEmbedRequest = (sentences) => ({
  requests: [...PROTOTYPES.needs_unknown_data, ...PROTOTYPES.noise, ...sentences]
    .map((text) => ({ model: EMBED_MODEL, content: { parts: [{ text }] } })),
});

function classifyByMeaning(sentences, embedResponse, { minScore = 0.55, minMargin = 0.03 } = {}) {
  const vecs = embedResponse.embeddings.map((e) => e.values);
  const protos = vecs.slice(0, ORDER.length), mine = vecs.slice(ORDER.length);
  return sentences.map((text, i) => {
    const best = {};
    protos.forEach((p, j) => { const s = cosine(mine[i], p); best[ORDER[j]] = Math.max(best[ORDER[j]] ?? -1, s); });
    const unknown = best.needs_unknown_data, noise = best.noise;
    const category = unknown >= minScore && unknown - noise >= minMargin ? "needs_unknown_data" : "noise";
    return { text, category, score: Number(Math.max(unknown, noise).toFixed(3)), classified_by: "embedding" };
  });
}

function dedupeNotes(notes, vectors, threshold = 0.92) {
  const keep = [];
  notes.forEach((n, i) => { if (!keep.some((k) => cosine(vectors[k], vectors[i]) >= threshold)) keep.push(i); });
  return keep.map((i) => notes[i]);
}

module.exports = { EMBED_MODEL, PROTOTYPES, cosine, buildEmbedRequest, classifyByMeaning, dedupeNotes };
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `node --test tests/n8n/semantic.test.mjs`
Expected: `# pass 4`.

- [ ] **Step 5: Commit**

```bash
git add n8n/lib/semantic.js tests/n8n/semantic.test.mjs
git commit -m "feat(crawler): embedding rung - prototype nearest-category classification and note dedupe"
```

---

### Task 7: Gemini conflict resolution with verification

**Files:**
- Create: `n8n/lib/gemini.js`, `tests/n8n/gemini.test.mjs`

**Interfaces:**
- Consumes: `compileProduct`'s `variants` and `conflicts` shapes (Task 5), and `SANITY` (Task 5).
- Produces:
  - `GEMINI_MODELS = {primary: "gemini-3.5-flash", fallback: "gemini-3.5-flash-lite"}`.
  - `buildResolveRequest(lender, conflicts, sections)` → a Gemini `generateContent` body using `responseMimeType: "application/json"` and a `responseSchema` of `{resolutions: [{segment, field, value, quote}]}`.
  - `applyResolution(compiled, conflicts, response, pageText) → {variants, accepted: n, rejected: [{segment, field, reason}]}`. An accepted resolution sets `fields[field] = {value, confidence: "stated", quotes: [quote], resolved_by: "llm"}`.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/gemini.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { GEMINI_MODELS, buildResolveRequest, applyResolution } = lib("gemini");
const PAGE = "Self-employed Your minimum age at the time of application should be 25 years. Salaried Your minimum age at the time of application should be 23 years";
const compiled = { variants: [{ segment: "self_employed", fields: { age_min: { value: 25, confidence: "stated", quotes: [] } } }] };
const conflicts = [{ segment: "self_employed", field: "age_min", candidates: [
  { value: 23, quote: "Your minimum age at the time of application should be 23 years" },
  { value: 25, quote: "Your minimum age at the time of application should be 25 years" }] }];
const reply = (resolutions) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ resolutions }) }] } }] });

test("models and request shape (JSON mode, schema, no user data)", () => {
  assert.deepEqual(GEMINI_MODELS, { primary: "gemini-3.5-flash", fallback: "gemini-3.5-flash-lite" });
  const req = buildResolveRequest("IIFL Finance", conflicts, PAGE);
  assert.equal(req.generationConfig.responseMimeType, "application/json");
  assert.ok(req.generationConfig.responseSchema.properties.resolutions);
  assert.match(req.contents[0].parts[0].text, /IIFL Finance/);
  assert.doesNotMatch(JSON.stringify(req), /@example\.com|user_id/);
});

test("accepts a resolution that picks a candidate and quotes the page", () => {
  const out = applyResolution(compiled, conflicts, reply([{ segment: "self_employed", field: "age_min", value: 25,
    quote: "Your minimum age at the time of application should be 25 years" }]), PAGE);
  assert.equal(out.accepted, 1);
  assert.deepEqual(out.variants[0].fields.age_min.resolved_by, "llm");
});

test("rejects invented quotes, non-candidate values and out-of-range values (Review Focus #4)", () => {
  const bad = applyResolution(compiled, conflicts, reply([
    { segment: "self_employed", field: "age_min", value: 25, quote: "minimum age is twenty-five for everyone" },
    { segment: "self_employed", field: "age_min", value: 30, quote: "Your minimum age at the time of application should be 25 years" },
    { segment: "self_employed", field: "age_min", value: 150, quote: "should be 25 years" }]), PAGE);
  assert.equal(bad.accepted, 0);
  assert.deepEqual(bad.rejected.map((r) => r.reason), ["quote not found on page", "value not among candidates", "value out of range"]);
  assert.equal(bad.variants[0].fields.age_min.value, 25);   // conservative compiled value kept
});

test("an error or empty response keeps the compiled values", () => {
  const out = applyResolution(compiled, conflicts, { error: { message: "UNAVAILABLE" } }, PAGE);
  assert.equal(out.accepted, 0);
  assert.equal(out.variants[0].fields.age_min.value, 25);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test tests/n8n/gemini.test.mjs`
Expected: FAIL with `Cannot find module '../../n8n/lib/gemini.js'`.

- [ ] **Step 3: Implement**

`n8n/lib/gemini.js`:
```js
// LLM rung of the ladder: resolve conflicting extracted values, then verify the answer against the page.
const { SANITY } = require("./compile.js");

const GEMINI_MODELS = { primary: "gemini-3.5-flash", fallback: "gemini-3.5-flash-lite" };
const norm = (s) => String(s).toLowerCase().replace(/[’‘]/g, "'").replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

function buildResolveRequest(lender, conflicts, pageText) {
  const prompt = [
    `You are checking personal-loan eligibility criteria published by ${lender}.`,
    "For each conflict below, choose the ONE candidate value that applies to the given applicant segment.",
    "Use only the page excerpt. Copy the exact supporting sentence from the excerpt into `quote`.",
    "If the excerpt does not decide it, omit that conflict.",
    "",
    "CONFLICTS:", JSON.stringify(conflicts),
    "",
    "PAGE EXCERPT:", pageText.slice(0, 12000),
  ].join("\n");
  return {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: { resolutions: { type: "ARRAY", items: { type: "OBJECT", required: ["segment", "field", "value", "quote"],
          properties: { segment: { type: "STRING" }, field: { type: "STRING" }, value: { type: "NUMBER" }, quote: { type: "STRING" } } } } },
        required: ["resolutions"],
      },
    },
  };
}

function parseResolutions(response) {
  try {
    const text = response?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    return JSON.parse(text).resolutions || [];
  } catch { return []; }
}

function applyResolution(compiled, conflicts, response, pageText) {
  const page = norm(pageText);
  const variants = structuredClone(compiled.variants);
  const rejected = [];
  let accepted = 0;
  for (const r of parseResolutions(response)) {
    const conflict = conflicts.find((c) => c.segment === r.segment && c.field === r.field);
    const variant = variants.find((v) => v.segment === r.segment);
    let reason = null;
    if (!conflict || !variant) reason = "unknown conflict";
    else if (!page.includes(norm(r.quote))) reason = "quote not found on page";
    else if (!(r.field in SANITY) || r.value < SANITY[r.field][0] || r.value > SANITY[r.field][1]) reason = "value out of range";
    else if (!conflict.candidates.some((c) => c.value === r.value)) reason = "value not among candidates";
    if (reason) { rejected.push({ segment: r.segment, field: r.field, reason }); continue; }
    variant.fields[r.field] = { value: r.value, confidence: "stated", quotes: [r.quote], resolved_by: "llm" };
    accepted += 1;
  }
  return { variants, accepted, rejected };
}

module.exports = { GEMINI_MODELS, buildResolveRequest, applyResolution };
```

Check order: unknown conflict, then quote, then sanity range, then candidate membership. Impossible values are reported as out of range even when they also aren't candidates.

- [ ] **Step 4: Run the tests to see them pass**

Run: `node --test tests/n8n/gemini.test.mjs`
Expected: `# pass 4`.

- [ ] **Step 5: Commit**

```bash
git add n8n/lib/gemini.js tests/n8n/gemini.test.mjs
git commit -m "feat(crawler): gemini conflict resolution with quote, range and candidate verification"
```

---

### Task 8: The pipeline entry points (what each Code node calls)

**Files:**
- Create: `n8n/lib/pipeline.js`, `tests/n8n/pipeline.test.mjs`

**Interfaces:**
- Consumes: all of Tasks 3–7.
- Produces. These are the Code node entry points: each takes plain JSON and returns plain JSON.
  - `checkRobots(source, robotsText) → {...source, allowed, record?}`. When `allowed` is false, `record` is the `record_fetch` payload with outcome `robots_disallowed`.
  - `analysePage(source, response)` returns `{source, action, fetch, page_kind, rates?, analysis?}`:
    - `action` is one of `moved | record_only | save_rates | eligibility`.
    - `fetch` is the `record_fetch` payload.
    - `rates` is the `upsert_lender_rates` payload.
    - `analysis` is `{compiled, conflicts, classified, unclassified: string[], pageText}`.
  - `needsEmbeddings(a) → boolean`; `embedRequest(a)`.
  - `attachMeaning(a, embedResponse) → a` with the `needs_unknown_data` notes merged and deduplicated.
  - `needsGemini(a) → boolean`; `geminiRequest(a, lenderName)`.
  - `finalizeProducts(a, geminiResponse|null) → {save: <upsert_product_variants payload>, stats}`.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/pipeline.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lib } from "./helpers.mjs";

const P = lib("pipeline");
const src = (over) => ({ source_id: 1, lender_id: 1, kind: "lender_eligibility", url: "https://www.hdfc.bank.in/pl",
  content_hash: null, ...over });
const ok = (body) => ({ statusCode: 200, headers: { etag: "W/1" }, body });

test("robots disallow produces a skip record", () => {
  const out = P.checkRobots(src(), "User-agent: *\nDisallow: /pl");
  assert.equal(out.allowed, false);
  assert.equal(out.record.outcome, "robots_disallowed");
});

test("unchanged content is recorded without re-analysis (Review Focus #2)", () => {
  const first = P.analysePage(src(), ok(fixture("hdfc")));
  const again = P.analysePage(src({ content_hash: first.fetch.content_hash }), ok(fixture("hdfc")));
  assert.equal(again.action, "record_only");
  assert.equal(again.fetch.outcome, "unchanged");
});

test("redirects become moves; 304 and errors are record-only", () => {
  assert.equal(P.analysePage(src(), { statusCode: 301, headers: { location: "https://x.bank.in/pl" } }).action, "moved");
  assert.equal(P.analysePage(src(), { statusCode: 304, headers: {} }).fetch.outcome, "not_modified");
  assert.equal(P.analysePage(src(), { statusCode: 500, headers: {} }).fetch.outcome, "error");
});

test("aggregator page → rates payload for 13 lenders", () => {
  const out = P.analysePage(src({ kind: "aggregator_rates", lender_id: null }), ok(fixture("bankbazaar")));
  assert.equal(out.action, "save_rates");
  assert.equal(out.rates.rows.length, 13);
});

test("lender rate page (prose) → one rates row", () => {
  const out = P.analysePage(src({ kind: "lender_rates" }), ok(fixture("iifl_rates")));
  assert.equal(out.rates.rows[0].rate_min, 12);
});

test("eligibility page end-to-end without network: HDFC needs no LLM", () => {
  const a = P.analysePage(src(), ok(fixture("hdfc")));
  assert.equal(a.action, "eligibility");
  assert.equal(P.needsGemini(a), false);
  const { save } = P.finalizeProducts(a, null);
  assert.equal(save.variants.length, 1);
  assert.equal(save.variants[0].fields.credit_min.value, 720);
  assert.ok(save.criteria.length > 5);
});

test("IIFL needs Gemini for its conflict and the request carries no user data", () => {
  const a = P.analysePage(src({ url: "https://www.iifl.com/pl" }), ok(fixture("iifl")));
  assert.equal(P.needsGemini(a), true);
  assert.doesNotMatch(JSON.stringify(P.geminiRequest(a, "IIFL Finance")), /@example\.com/);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test tests/n8n/pipeline.test.mjs`
Expected: FAIL with `Cannot find module '../../n8n/lib/pipeline.js'`.

- [ ] **Step 3: Implement**

`n8n/lib/pipeline.js`:
```js
// Code-node entry points. Each takes and returns plain JSON so n8n wiring stays trivial.
const { sectionedBlocks, tables } = require("./html.js");
const { isAllowed, contentHash, readResponse } = require("./fetch.js");
const { parseRateTable, parseKeyValueRates, parseRateProse } = require("./rates.js");
const { classify, isCandidate } = require("./criteria.js");
const { compileProduct } = require("./compile.js");
const { buildEmbedRequest, classifyByMeaning, dedupeNotes } = require("./semantic.js");
const { buildResolveRequest, applyResolution } = require("./gemini.js");

const record = (source, response, outcome, hash = null, stats = {}) => ({
  source_id: source.source_id, http_status: response ? Number(response.statusCode) : null, outcome,
  etag: response?.headers?.etag ?? null, last_modified: response?.headers?.["last-modified"] ?? null,
  content_hash: hash, stats,
});

function checkRobots(source, robotsText) {
  const allowed = isAllowed(robotsText, source.url);
  return allowed ? { ...source, allowed } : { ...source, allowed, record: record(source, null, "robots_disallowed") };
}

function analysePage(source, response) {
  const r = readResponse(source, response);
  if (r.action === "moved") return { source, action: "moved", move: { source_id: source.source_id, url: r.location },
                                     fetch: record(source, response, "moved") };
  if (r.action !== "ok") return { source, action: "record_only",
                                  fetch: record(source, response, r.action === "not_modified" ? "not_modified" : "error") };

  const html = String(response.body || "");
  const blocks = sectionedBlocks(html);
  const hash = contentHash(blocks.map((b) => b.text));
  if (hash === source.content_hash) return { source, action: "record_only", fetch: record(source, response, "unchanged", hash) };

  if (source.kind !== "lender_eligibility") {
    const tbls = tables(html);
    const rows = source.kind === "aggregator_rates"
      ? tbls.map(parseRateTable).find((rws) => rws.length) || []
      : [parseKeyValueRates(tbls.flat()) || parseRateProse(blocks.map((b) => b.text))].filter(Boolean);
    const outcome = rows.length ? "parsed" : "error";
    return { source, action: rows.length ? "save_rates" : "record_only", rates: { source_id: source.source_id, rows },
             fetch: record(source, response, outcome, hash, { rate_rows: rows.length }) };
  }

  const candidates = blocks.filter((b) => isCandidate(b.text));
  const classified = candidates.map((b) => classify(b.text, b.section));
  const unclassified = candidates.filter((_, i) => !classified[i]).map((b) => b.text);
  const { variants, conflicts } = compileProduct(classified);
  return {
    source, action: "eligibility",
    analysis: { compiled: { variants }, conflicts, classified: classified.filter(Boolean), unclassified,
                pageText: blocks.map((b) => `${b.section} ${b.text}`).join("\n") },
    fetch: record(source, response, "parsed", hash, { blocks: blocks.length, candidates: candidates.length,
                                                       regex: classified.filter(Boolean).length,
                                                       unclassified: unclassified.length, conflicts: conflicts.length }),
  };
}

const needsEmbeddings = (a) => a.analysis.unclassified.length > 0;
const embedRequest = (a) => buildEmbedRequest(a.analysis.unclassified);

function attachMeaning(a, embedResponse) {
  const meaning = classifyByMeaning(a.analysis.unclassified, embedResponse);
  const offset = embedResponse.embeddings.length - a.analysis.unclassified.length;
  const vectors = embedResponse.embeddings.slice(offset).map((e) => e.values);
  const newNotes = meaning.filter((m) => m.category === "needs_unknown_data").map((m) => m.text);
  const noteVectors = newNotes.map((t) => vectors[a.analysis.unclassified.indexOf(t)]);
  const deduped = dedupeNotes(newNotes, noteVectors);
  const variants = a.analysis.compiled.variants.map((v) => ({ ...v, notes: [...new Set([...v.notes, ...deduped])] }));
  return { ...a, analysis: { ...a.analysis, compiled: { variants }, meaning } };
}

const needsGemini = (a) => a.analysis.conflicts.length > 0;
const geminiRequest = (a, lenderName) => buildResolveRequest(lenderName, a.analysis.conflicts, a.analysis.pageText);

function finalizeProducts(a, geminiResponse) {
  const resolved = geminiResponse && needsGemini(a)
    ? applyResolution(a.analysis.compiled, a.analysis.conflicts, geminiResponse, a.analysis.pageText)
    : { variants: a.analysis.compiled.variants, accepted: 0, rejected: [] };
  const criteria = [
    ...a.analysis.classified.map((c) => ({ text: c.quote, section: c.section || "", category: c.category,
                                          classified_by: "regex", rules: c.rules })),
    ...(a.analysis.meaning || []).map((m) => ({ text: m.text, section: "", category: m.category,
                                               classified_by: "embedding", rules: [] })),
  ];
  return {
    save: { source_id: a.source.source_id, url: a.source.url, variants: resolved.variants, criteria },
    stats: { ...a.fetch.stats, llm_accepted: resolved.accepted, llm_rejected: resolved.rejected.length },
  };
}

module.exports = { checkRobots, analysePage, needsEmbeddings, embedRequest, attachMeaning, needsGemini,
                   geminiRequest, finalizeProducts };
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `node --test tests/n8n`
Expected: all n8n suites pass (Tasks 3–8).

- [ ] **Step 5: Commit**

```bash
git add n8n/lib/pipeline.js tests/n8n/pipeline.test.mjs
git commit -m "feat(crawler): code-node pipeline entry points composing the ladder end-to-end"
```

---

### Task 9: Generate the Workflow A JSON from the tested libraries

**Files:**
- Create: `n8n/src/workflow-a.mjs`, `scripts/build_workflows.mjs`, `tests/n8n/build.test.mjs`
- Generated (committed): `n8n/workflows/A-crawler.json`
- Modify: `Makefile` (add a `workflows` target)

**Interfaces:**
- Consumes: `n8n/lib/*.js` (Tasks 3–8).
- Produces:
  - `inlineLibs(names) → string`. It concatenates the libs and strips sibling `require` and `module.exports` lines.
  - `workflowA({inline}) → n8n workflow object`.
  - `build() → object`. It writes `n8n/workflows/A-crawler.json`.
  - Credential names the user creates in n8n: **`RDS loans`** (Postgres) and **`Gemini API key`** (Header Auth, header `x-goog-api-key`).

- [ ] **Step 1: Write the failing tests**

`tests/n8n/build.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { inlineLibs, workflowObject } from "../../scripts/build_workflows.mjs";

const LIBS = ["html", "fetch", "rates", "criteria", "compile", "semantic", "gemini", "pipeline"];

test("inlined code has no sibling requires or exports and still parses", () => {
  const code = inlineLibs(LIBS);
  assert.doesNotMatch(code, /require\("\.\//);
  assert.doesNotMatch(code, /module\.exports/);
  assert.match(code, /require\("crypto"\)/);
  assert.doesNotThrow(() => new Function("$json", "$", code + "\nreturn typeof analysePage;"));
});

test("workflow graph: every connection targets an existing node; only triggers lack inputs", () => {
  const wf = workflowObject();
  const names = new Set(wf.nodes.map((n) => n.name));
  const targets = new Set();
  for (const [from, outs] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), `unknown source ${from}`);
    for (const branch of outs.main) for (const c of branch) { assert.ok(names.has(c.node), `unknown target ${c.node}`); targets.add(c.node); }
  }
  const orphans = wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger/.test(n.type)).map((n) => n.name);
  assert.deepEqual(orphans, []);
});

test("politeness and safety settings are present", () => {
  const wf = workflowObject();
  const page = wf.nodes.find((n) => n.name === "Fetch page");
  assert.equal(page.parameters.options.redirect.redirect.followRedirects, false);
  assert.equal(page.parameters.options.response.response.fullResponse, true);
  const gemini = wf.nodes.find((n) => n.name === "Resolve with Gemini");
  assert.equal(gemini.onError, "continueErrorOutput");
  assert.match(gemini.parameters.url, /gemini-3\.5-flash:generateContent$/);
  assert.match(wf.nodes.find((n) => n.name === "Resolve with Gemini (lite)").parameters.url, /gemini-3\.5-flash-lite:/);
  assert.ok(wf.nodes.filter((n) => n.type === "n8n-nodes-base.postgres").every((n) => n.credentials.postgres.name === "RDS loans"));
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test tests/n8n/build.test.mjs`
Expected: FAIL with `Cannot find module '../../scripts/build_workflows.mjs'`.

- [ ] **Step 3: Implement the builder and the graph**

`scripts/build_workflows.mjs`:
```js
// Generate n8n workflow JSON from tested libraries: Code nodes get the libs inlined.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { workflowA } from "../n8n/src/workflow-a.mjs";

const LIB_DIR = new URL("../n8n/lib/", import.meta.url);

export function inlineLibs(names) {
  return names.map((name) => readFileSync(new URL(`${name}.js`, LIB_DIR), "utf8")
    .replace(/^const \{[^}]*\} = require\("\.\/[^"]+"\);\s*$/gm, "")
    .replace(/^module\.exports = [\s\S]*?;\s*$/gm, "")).join("\n");
}

export const workflowObject = () => workflowA({ inline: inlineLibs });

export function build() {
  const wf = workflowObject();
  mkdirSync(new URL("../n8n/workflows/", import.meta.url), { recursive: true });
  writeFileSync(new URL("../n8n/workflows/A-crawler.json", import.meta.url), JSON.stringify(wf, null, 2) + "\n");
  return wf;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) { build(); console.log("wrote n8n/workflows/A-crawler.json"); }
```

`n8n/src/workflow-a.mjs`:
```js
// Workflow A — Product Discovery. Node graph only; all logic is in n8n/lib (inlined at build time).
const LIBS = ["html", "fetch", "rates", "criteria", "compile", "semantic", "gemini", "pipeline"];
const PG = { postgres: { id: "", name: "RDS loans" } };
const GEMINI = { httpHeaderAuth: { id: "", name: "Gemini API key" } };
const API = "https://generativelanguage.googleapis.com/v1beta/models";
let x = 0;
const pos = () => [(x += 260), 0];

const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(), parameters, ...extra });
const code = (inline, name, body) => node(name, "n8n-nodes-base.code", 2,
  { mode: "runOnceForEachItem", jsCode: `${inline(LIBS)}\n// ---- node body ----\n${body}` });
const pg = (name, query, param) => node(name, "n8n-nodes-base.postgres", 2.5,
  { operation: "executeQuery", query, options: param ? { queryReplacement: param } : {} }, { credentials: PG });
const cond = (expr) => ({ conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
  conditions: [{ id: "c1", leftValue: `={{ ${expr} }}`, rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
  combinator: "and" }, options: {} });
const iff = (name, expr) => node(name, "n8n-nodes-base.if", 2.2, cond(expr));
const geminiPost = (name, model, body) => node(name, "n8n-nodes-base.httpRequest", 4.2, {
  method: "POST", url: `${API}/${model}:generateContent`, authentication: "genericCredentialType",
  genericAuthType: "httpHeaderAuth", sendBody: true, specifyBody: "json", jsonBody: `={{ JSON.stringify(${body}) }}`,
  options: { timeout: 60000 } }, { credentials: GEMINI, retryOnFail: true, maxTries: 3, waitBetweenTries: 5000, onError: "continueErrorOutput" });
const route = (values) => ({ rules: { values: values.map((v) => ({ conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "strict", version: 2 },
  conditions: [{ id: v, leftValue: "={{ $json.action }}", rightValue: v, operator: { type: "string", operation: "equals" } }], combinator: "and" },
  renameOutput: true, outputKey: v })) }, options: {} });

export function workflowA({ inline }) {
  x = 0;
  const nodes = [
    node("Every day 08:30 IST", "n8n-nodes-base.scheduleTrigger", 1.2, { rule: { interval: [{ field: "cronExpression", expression: "30 8 * * *" }] } }),
    node("Run now", "n8n-nodes-base.manualTrigger", 1, {}),
    pg("Load sources", "SELECT * FROM crawl_targets()"),
    node("Each source", "n8n-nodes-base.splitInBatches", 3, { batchSize: 1, options: {} }),
    node("Fetch robots.txt", "n8n-nodes-base.httpRequest", 4.2, { method: "GET", url: "={{ $json.origin }}/robots.txt",
      sendHeaders: true, headerParameters: { parameters: [{ name: "User-Agent", value: "ClickPeLoanEngineBot/1.0 (+https://github.com/SaiSakthidar/loan-eligibility-engine)" }] },
      options: { timeout: 10000, response: { response: { fullResponse: true, neverError: true, responseFormat: "text" } } } }),
    code(inline, "Check robots", "const src = $('Each source').item.json;\nreturn { json: checkRobots(src, $json.statusCode === 200 ? $json.body : '') };"),
    iff("Allowed?", "$json.allowed"),
    pg("Record robots skip", "SELECT record_fetch($1::jsonb)", "={{ JSON.stringify($json.record) }}"),
    node("Fetch page", "n8n-nodes-base.httpRequest", 4.2, { method: "GET", url: "={{ $('Each source').item.json.url }}",
      sendHeaders: true, headerParameters: { parameters: [
        { name: "User-Agent", value: "ClickPeLoanEngineBot/1.0 (+https://github.com/SaiSakthidar/loan-eligibility-engine)" },
        { name: "If-None-Match", value: "={{ $('Each source').item.json.etag || '' }}" },
        { name: "If-Modified-Since", value: "={{ $('Each source').item.json.last_modified || '' }}" }] },
      options: { timeout: 20000, redirect: { redirect: { followRedirects: false } },
                 response: { response: { fullResponse: true, neverError: true, responseFormat: "text" } } } },
      { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 }),
    code(inline, "Analyse page", "return { json: analysePage($('Each source').item.json, $json) };"),
    node("Route", "n8n-nodes-base.switch", 3.2, route(["moved", "record_only", "save_rates", "eligibility"])),
    pg("Move source", "SELECT move_source($1::jsonb)", "={{ JSON.stringify($('Analyse page').item.json.move) }}"),
    pg("Save rates", "SELECT upsert_lender_rates($1::jsonb)", "={{ JSON.stringify($('Analyse page').item.json.rates) }}"),
    iff("Needs embeddings?", "$json.analysis.unclassified.length > 0"),
    node("Embed leftovers", "n8n-nodes-base.httpRequest", 4.2, { method: "POST", url: `${API}/gemini-embedding-2:batchEmbedContents`,
      authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth", sendBody: true, specifyBody: "json",
      jsonBody: "={{ JSON.stringify($json.embed_request) }}", options: { timeout: 60000 } },
      { credentials: GEMINI, retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 }),
    code(inline, "Prepare embeddings", "return { json: { ...$json, embed_request: embedRequest($json) } };"),
    code(inline, "Classify by meaning", "const a = $('Prepare embeddings').item.json;\nreturn { json: attachMeaning(a, $json) };"),
    iff("Needs Gemini?", "$json.analysis.conflicts.length > 0"),
    code(inline, "Prepare Gemini", "return { json: { ...$json, gemini_request: geminiRequest($json, $json.source.lender_name || 'the lender') } };"),
    geminiPost("Resolve with Gemini", "gemini-3.5-flash", "$json.gemini_request"),
    geminiPost("Resolve with Gemini (lite)", "gemini-3.5-flash-lite", "$('Prepare Gemini').item.json.gemini_request"),
    code(inline, "Finalize products", [
      "const fromGemini = $json.candidates !== undefined || $json.error !== undefined;",
      "const a = fromGemini ? $('Prepare Gemini').item.json : $json;",
      "return { json: finalizeProducts(a, fromGemini ? $json : null) };"].join("\n")),
    pg("Save products", "SELECT upsert_product_variants($1::jsonb)", "={{ JSON.stringify($json.save) }}"),
    pg("Record fetch", "SELECT record_fetch($1::jsonb)",
       "={{ JSON.stringify({ ...$('Analyse page').item.json.fetch, stats: $('Analyse page').item.json.fetch.stats }) }}"),
    pg("Finish run", "SELECT finish_crawl_run($1::jsonb) AS result", "={{ JSON.stringify({ run_started: $('Load sources').first().json.run_started }) }}"),
    iff("Products changed?", "$json.result.changed_since_start.length > 0"),
    node("Hand off to Workflow B (Plan 3)", "n8n-nodes-base.noOp", 1, {}),
  ];
  const link = (from, to, out = 0) => ({ from, to, out });
  const edges = [
    link("Every day 08:30 IST", "Load sources"), link("Run now", "Load sources"), link("Load sources", "Each source"),
    link("Each source", "Finish run", 0), link("Each source", "Fetch robots.txt", 1),
    link("Fetch robots.txt", "Check robots"), link("Check robots", "Allowed?"),
    link("Allowed?", "Fetch page", 0), link("Allowed?", "Record robots skip", 1), link("Record robots skip", "Each source"),
    link("Fetch page", "Analyse page"), link("Analyse page", "Route"),
    link("Route", "Move source", 0), link("Route", "Record fetch", 1), link("Route", "Save rates", 2), link("Route", "Needs embeddings?", 3),
    link("Move source", "Record fetch"), link("Save rates", "Record fetch"),
    link("Needs embeddings?", "Prepare embeddings", 0), link("Needs embeddings?", "Needs Gemini?", 1),
    link("Prepare embeddings", "Embed leftovers"), link("Embed leftovers", "Classify by meaning"), link("Classify by meaning", "Needs Gemini?"),
    link("Needs Gemini?", "Prepare Gemini", 0), link("Needs Gemini?", "Finalize products", 1),
    link("Prepare Gemini", "Resolve with Gemini"), link("Resolve with Gemini", "Finalize products", 0),
    link("Resolve with Gemini", "Resolve with Gemini (lite)", 1), link("Resolve with Gemini (lite)", "Finalize products", 0),
    link("Resolve with Gemini (lite)", "Finalize products", 1),
    link("Finalize products", "Save products"), link("Save products", "Record fetch"), link("Record fetch", "Each source"),
    link("Finish run", "Products changed?"), link("Products changed?", "Hand off to Workflow B (Plan 3)", 0),
  ];
  const connections = {};
  for (const e of edges) {
    const outs = (connections[e.from] ??= { main: [] }).main;
    while (outs.length <= e.out) outs.push([]);
    outs[e.out].push({ node: e.to, type: "main", index: 0 });
  }
  return { name: "A — Product Discovery (crawler)", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true } };
}
```

`Prepare Gemini` reads `$json.source.lender_name`, which `crawl_targets()` provides (Task 2). `analysePage` passes `source` through unchanged.

Add the build target to `Makefile`, and add `workflows` to `.PHONY`:
```make
workflows:
	node scripts/build_workflows.mjs
```

- [ ] **Step 4: Run the tests and the build**

Run: `node --test tests/n8n && make workflows && python3 -m json.tool n8n/workflows/A-crawler.json > /dev/null && echo valid`
Expected: all n8n suites pass, then `wrote n8n/workflows/A-crawler.json`, then `valid`.
Run: `make test`
Expected: all Python and JS suites pass.

- [ ] **Step 5: Commit**

```bash
git add n8n/src scripts/build_workflows.mjs tests/n8n/build.test.mjs n8n/workflows/A-crawler.json Makefile
git commit -m "feat(n8n): generate Workflow A from tested libs (robots → fetch → analyse → ladder → save)"
```

---

### Task 10: Live run on AWS

> **Stop and ask the user before Step 1.** It deploys new migrations to RDS (which can't be rolled back automatically) and makes real HTTP requests to the 10 crawl sources plus Gemini.

**Files:**
- Modify: `plan.md` §5 Workflow A (results box) and §13 (status)

**Interfaces:**
- Consumes: the running stack from Plan 1 (RDS and EC2 started), the `RDS loans` credential, and SSM `/clickpe/dev/gemini/api_key`.
- Produces: populated `loan_products`, `lender_rates`, `criteria` and `crawl_pages`, plus measured numbers for the README.

- [ ] **Step 1: Deploy the migrations**

Run: `export PATH="$HOME/.local/bin:$PATH" && npx serverless deploy function -f migrate --stage dev && make migrate`
Expected: `{"applied": ["002_products", "003_seed_sources", "004_crawl_functions"]}`.

- [ ] **Step 2: Create the Gemini credential in n8n (the user does this in the UI)**

Run `make n8n-tunnel`, then open http://localhost:5678.
1. Go to **Credentials → Create → Header Auth**.
2. Name it exactly **`Gemini API key`**, with Header Name `x-goog-api-key`.
3. For the value, the user runs this themselves and pastes the result:
   `aws ssm get-parameter --name /clickpe/dev/gemini/api_key --with-decryption --query Parameter.Value --output text --profile clickpe --region ap-southeast-2`

- [ ] **Step 3: Import Workflow A and fix whatever the import shows**

1. In n8n, go to **Workflows → Import from file** and pick `n8n/workflows/A-crawler.json`.
2. Open each Postgres node and each Gemini or Embed node, and confirm the credentials are bound (**RDS loans**, **Gemini API key**).
3. If n8n flags a parameter (node-version drift in 2.43.5), fix it in `n8n/src/workflow-a.mjs`, run `make workflows`, and re-import. Ledger each fix as a `Ruling:` line.

- [ ] **Step 4: First run, then check it**

Click **Execute workflow** on **Run now**.
Expected: the run completes. Then check it with the `scratch – db check` workflow's Postgres node, or a new one:
```sql
SELECT l.canonical_name, p.segment, p.credit_min, p.min_income, p.age_min, p.age_max, p.max_age_at_maturity,
       p.criteria_confidence, p.bit_index, e.rate_min, e.rate_max, e.rate_authority
  FROM loan_products p JOIN lenders l USING (lender_id) LEFT JOIN effective_products e USING (product_id)
 WHERE p.is_active ORDER BY 1, 2;
```
Expected:
- At least **HDFC salaried** (720 / 25000 / 21–60), **IIFL salaried + self_employed**, and **ICICI salaried + self_employed**.
- Every row has a `bit_index`.
- HDFC and ICICI rates come from BankBazaar (authority 1) unless their own page provided them.
- IIFL's rate is 12–28 (authority 2).

```sql
SELECT s.url, c.outcome, c.http_status, c.extraction_stats FROM crawl_sources s JOIN crawl_pages c USING (source_id) ORDER BY 1;
```
Expected:
- 10 rows, all `parsed` (or `error` with a reason, in which case ledger it).
- IIFL's eligibility stats show `conflicts ≥ 1` and `llm_accepted ≥ 0`.

- [ ] **Step 5: Second run shows the hash and ETag skips**

Execute again.
Expected:
- Every page records `unchanged` or `not_modified`.
- No new rows in `loan_product_versions`. Check with `SELECT count(*) FROM loan_product_versions` before and after.
- No Gemini call happens (check the n8n execution: the Gemini nodes never ran).

- [ ] **Step 6: Record the results, export, and commit**

1. In `plan.md` §5 Workflow A, add a results box: the counts from Step 4, which pages needed embeddings or Gemini, and any rulings.
2. Export the workflow from n8n (it now has credentials bound) to `n8n/workflows/A-crawler.exported.json`. Credentials are referenced by name only, so it contains no secrets. Commit it alongside the generated file.

```bash
git add plan.md n8n/workflows/A-crawler.exported.json
git commit -m "docs: record Workflow A live-run results"
```
