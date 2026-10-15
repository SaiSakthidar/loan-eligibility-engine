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
