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
