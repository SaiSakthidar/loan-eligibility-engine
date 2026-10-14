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
