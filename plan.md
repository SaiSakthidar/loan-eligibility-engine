# Loan Eligibility Engine: Design Spec and Plan

> This is the **main plan file** and the design spec. Status: all sections are drafted and awaiting your review (see §13). After approval, the step-by-step implementation plan is derived from it.
> Last consolidated: 2026-10-14.

## 0. Context
This is the ClickPe Engineering Intern assignment, due within 72 hours. The system:
1. Ingests a bulk user CSV.
2. Crawls public sites for Indian personal-loan products.
3. Matches users to products, with the logic in n8n.
4. Emails the matches through SES.

**Deliverables:**
- A private GitHub repo with 4 collaborators invited.
- `serverless.yml`, `docker-compose.yml`, and the n8n workflow JSONs.
- A README with an architecture diagram, setup and credentials, and design decisions (especially the Optimization Treasure Hunt).
- A 5–10 minute video.

**Rubric:** n8n design 30, backend code 30, cloud architecture 20, docs/video 20. The brief values "creative solutions that improve performance, reduce cost, and demonstrate a deeper understanding of the problem space", and says *you must understand what you built*. Every decision below carries its "why".

### Locked decisions
| Area | Decision |
|---|---|
| Deploy target | Real AWS, project `380142014528`, profile `clickpe`, Region **ap-southeast-2**, free plan with $100 credits |
| Infrastructure as code | **Serverless Framework only**, one stack (Terraform rejected because the brief requires `serverless.yml`) |
| Networking | VPC: private RDS, Lambdas in the VPC, S3 gateway endpoint, n8n on EC2 in a public subnet. **No NAT, no tunnel** |
| LLM | Gemini free tier, **product side only**: extraction, criteria classification, embeddings. **Zero LLM calls in matching** |
| Market | India: income in INR per month, CIBIL 300–900 |
| Matching engine | Cohort equivalence classes + **bitmask** eligibility + **XOR-diff** delta matching |
| Notifications | SES sandbox, **representative sample** of real sends to the Gmail `+aliases`, dry run for everyone else, KFS-style email |

### Facts from the data (`users.csv`, profiled)
- 10,000 rows. Columns: `user_id`, `name`, `email`, `monthly_income`, `credit_score`, `employment_status`, `age`.
- `user_id` values are unique UUIDs. **Emails are not unique: only 2,632 distinct values**, all `@example.com`.
- Income ₹25k–150k (median ₹87.5k). CIBIL 650–800 in steps of 5. Age 22–50.
- Employment has exactly 3 values: `Salaried` (3,389), `Self-Employed` (3,371), `Business` (3,240).
- Threshold-aware grouping (with example breakpoints) collapses **10,000 users into 216 classes**. Exact-value grouping gives 9,869.

### Facts from the crawl probe (2026-10-14)
- **BankBazaar** rate page: plain HTML, allowed by `robots.txt`. A table of 13 lenders with rate range and processing fee (e.g. HDFC 9.99–24%, ₹6,500 + GST; Kotak 10.99% onwards, up to 5%). **No eligibility data.**
- **Kotak, HDFC, ICICI, Axis** eligibility pages: plain HTML, with eligibility in tables or prose and mostly no rates. Kotak lists: salaried at an MNC or public/private limited company; age 21–60; income ₹25k with a Kotak salary account and ₹30k without; graduate; 1 year of experience; "CIBIL 750+ generally considered good".
- **SBI and Bajaj** returned 404 at the guessed URLs, so they need URL discovery.
- **No single page has both rates and eligibility.** Most banks give **no exact CIBIL cutoff**, and **most bank personal loans are salaried-only.**

## 1. Tech Stack
- **Lambdas:** Python 3.12 on arm64, Event Functions, On-Demand. Libraries: `boto3`, `psycopg` v3 (COPY), and Powertools (structured JSON logs, `batch_id` as a correlation ID, **PII redaction**).
- **AWS:**
  - S3: the uploads bucket and the static UI bucket.
  - SQS: the ingest queue and its DLQ.
  - API Gateway HTTP API.
  - RDS PostgreSQL 16 `db.t4g.micro`.
  - SES: sandbox mode, with a configuration set.
  - SSM Parameter Store: SecureStrings.
  - VPC: 2 private subnets, 1 public subnet, an S3 gateway endpoint.
  - EC2 `t4g.small`: n8n.
  - EventBridge Scheduler: EC2 start/stop.
  - CloudWatch: logs with 14-day retention, plus a DLQ alarm.
- **Infrastructure as code:** Serverless Framework v4 (`serverless login`, free for individuals).
  - `functions:` holds the Lambdas, routes, and the SQS trigger.
  - `resources:` is split into `resources/{vpc,security-groups,rds,ec2-n8n,s3,sqs,ses,ssm,scheduler,alarms}.yml` via `${file(...)}`.
  - Cross-references use `!Ref` and `!GetAtt`.
  - RDS has `DeletionPolicy: Snapshot`.
- **n8n:** `docker-compose.yml` runs n8n plus its own Postgres for n8n state, on EC2. UserData installs Docker and runs `docker compose up -d`. The env sets `NODE_FUNCTION_ALLOW_BUILTIN=crypto`, which the HMAC check needs.
- **Database logic:** versioned SQL migrations plus **named SQL functions**: `compile_product_masks()`, `assign_user_classes()`, `diff_class_eligibility()`, `fan_out_matches()`, `compute_unlock_paths()`. Each n8n Postgres node calls one clearly named function.
- **UI:** a single static `index.html` with vanilla JS. It handles upload, the live pipeline view, and an email preview of the sample. It's served over **HTTPS by CloudFront with OAC** from a private S3 bucket, because the browser's `crypto.subtle` hashing only works in secure contexts.

## 2. Architecture
```
UI (S3 static) ─HTTP API─▶ presign λ ─▶ S3 uploads/{batch_id}.csv
                                           │ ObjectCreated (uploads/*.csv)
                                           ▼
                                       SQS ingest-queue ──(3 fails)──▶ DLQ ─▶ CloudWatch alarm
                                           ▼
VPC ap-southeast-2 ┌───────────────────────────────────────────────────┐
  private subnets  │ ingest λ ──COPY→stage→upsert──▶ RDS Postgres       │
                   │   │  (S3 via free Gateway Endpoint)      ▲         │
                   │   └─HMAC webhook (private IP:5678)─┐     │         │
                   │ status λ ─────────────────────────────────┘         │
  public subnet    │      EC2 t4g.small: docker-compose n8n  ──┘         │
                   └───────────────────────────────┬───────────────────┘
                       n8n → internet: crawl sites, Gemini, SES → Gmail +aliases
EventBridge Scheduler ─▶ start/stop n8n EC2 (daily window)
```
**Components:**
1. **Presign Lambda** (`POST /upload-url`): validates the request, deduplicates by hash, creates the batch, and returns a presigned POST (see §4).
2. **Ingest Lambda** (SQS trigger): streams, validates, flags, loads, then calls the webhook (see §4).
3. **Status Lambda** (`GET /status/{batch_id}`): state, counts, top rejection reasons, funnel metrics, and the sample email previews.
4. **RDS:** the single source of truth. All writes are idempotent.
5. **n8n workflows:** A (crawl), B (match), C (notify), S (startup sweep), E (error handler). See §5.

**Why there's no NAT:** Lambdas never need the internet. S3 goes through the free gateway endpoint and n8n is reached over its private IP, which saves about $43/month. The private IP stays the same across EC2 stop/start. The n8n UI is reached by SSM port-forward, or opened to your IP only.

## 3. Data Model (PostgreSQL)
**Ingestion**
- `upload_batches`: `batch_id` UUID PK, `s3_key`, `file_sha256` UNIQUE, `status` ENUM(`pending`, `processing`, `ingested`, `matching`, `matched`, `notified`, `failed`), `rows_total`, `rows_valid`, `rows_rejected`, `error`, `webhook_sent_at`, `created_at`, `updated_at`.
- `ingest_errors`: `batch_id`, `row_num`, `raw` JSONB, `reason`.
- `users`: `user_id` TEXT PK, `name`, `email` (not unique), `monthly_income` NUMERIC(12,2), `credit_score` SMALLINT CHECK 300–900, `employment_status` ENUM(`salaried`, `self_employed`, `business`, `unemployed`, `student`), `age` SMALLINT, **`identity_cluster_size`** INT (how many `user_id`s share this email), `last_batch_id`, `updated_at`.

**Products (Workflow A)**
- `lenders`: `lender_id`, `canonical_name`, `type` ENUM(`bank`, `nbfc`), `aliases` TEXT[].
- `crawl_sources`: `source_id`, `lender_id` (nullable), `kind` ENUM(`aggregator_rates`, `lender_eligibility`), `url`, `discovered_via` ENUM(`seed`, `sitemap`), `authority` SMALLINT (a lender's own page outranks an aggregator), `active`.
- `crawl_pages`: `url` PK, `source_id`, `etag`, `last_modified`, `content_hash` (of the cleaned main content), `http_status`, `last_crawled_at`, `extraction_stats` JSONB.
- `loan_products`: one row per **(lender, product, employment segment)** variant: `product_id`, `lender_id`, `source_id`, `segment` (`salaried`|`self_employed`), `product_name`, **`bit_index`** SMALLINT UNIQUE (0–63, NULL when inactive), `min_income`, `credit_min`, `age_min`, `age_max`, `max_age_at_maturity`, `criteria_confidence` (`stated`|`inferred`), `provenance` JSONB (field → quotes, url, fetched_at), `notes` JSONB ("you'll also need"), `content_hash`, `is_active`, `missed_crawls`, `last_seen_at`. *(Refined in Plan 2: segments replace `allowed_employment`, and min/max columns replace range types. Rates moved to `lender_rates`.)*
- `lender_rates`: `lender_id`, `source_id`, `rate_min`, `rate_max`, `fee_pct`, `fee_flat`, `fee_plus_gst`, `quote`, `fetched_at`. The view `effective_products` takes the rate from the highest-authority source.
- `loan_product_versions`: `product_id`, `version`, `snapshot` JSONB, `changed_fields` TEXT[], `created_at`.
- `criteria`: per-source audit of every classified sentence: `source_id`, `position`, `text`, `section`, `category` (`hard_rule`|`needs_unknown_data`|`noise`), `classified_by` (`regex`|`embedding`|`llm`), `rules` JSONB.
- `source_conflicts`: `lender_id`, `field`, `values` JSONB, `resolved_value`, `rule`, `detected_at`.
- *(Dropped: `embedding_cache`. Pages are re-analysed only when their content hash changes, so embeddings are rare and no cache is needed.)*

**Matching (Workflow B)**
- `mask_compilations`: `compilation_id`, `breakpoints` JSONB (for income, credit and age), `product_bits` JSONB, `created_at`.
- `dim_masks`: `compilation_id`, `dim` ENUM(`income`, `credit`, `age`, `employment`), `bucket` SMALLINT, `mask` BIGINT.
- `user_class`: `user_id` PK, `class_key` INT (packs the 4 bucket IDs into one integer), `compilation_id`.
- `class_eligibility`: `compilation_id`, `class_key`, `mask` BIGINT, `prev_mask` BIGINT, `user_count`.
- `class_offers`: `run_id`, `class_key`, `product_id`, `role` ENUM(`cheapest`, `most_likely`, `largest`), `class_score`.
- `unlock_paths`: `compilation_id`, `class_key`, `dim`, `delta` (e.g. +20 CIBIL), `unlocked_mask`, `unlocked_count`.
- `matches`: PK (`user_id`, `product_id`), `role`, `est_rate`, `apr`, `emi`, `max_amount`, `tenure_months`, `reasons` JSONB, `confidence` ENUM(`strong`, `likely`), `run_id`, `created_at`, `notified_at`, `notify_channel` ENUM(`ses`, `dry_run`), `ses_message_id`.
- `match_runs`: `run_id`, `mode` ENUM(`user_delta`, `product_delta`), `batch_id`, `compilation_id`, `users_in_scope`, `classes`, `classes_changed`, `products`, `naive_pairs` (users × products), `mask_ops`, `matches_written`, `llm_calls` (always 0), `ms_per_stage` JSONB, `created_at`.

## 4. Ingestion Flow and Error Handling (approved)
**The state machine:** `pending → processing → ingested → matching → matched → notified`, or `failed` with a reason. Every transition is a **conditional `UPDATE … WHERE status = <expected>`**, so duplicate deliveries and retries do nothing.

1. **Presign Lambda.**
   - The browser sends `{filename, size, sha256}`, with the hash computed by `crypto.subtle`.
   - **If the hash was already uploaded** (and that batch didn't fail), it returns the existing batch.
   - **Otherwise** it inserts a `pending` batch and returns a **presigned POST** with `content-length-range` up to 100 MB, the content type, and a 5-minute expiry.
   - HTTP API throttling is 5 requests per second (burst 10), with CORS limited to the UI origin.
2. **S3 → SQS.**
   - Bucket: Block Public Access, SSE-S3, a CORS rule for POST, and a **7-day lifecycle on `uploads/`** (limits PII retention).
   - Queue: visibility timeout 30 minutes, `maxReceiveCount=3` then the DLQ (with an alarm), batch size 1, `ReportBatchItemFailures`. The handler ignores `s3:TestEvent`.
3. **Ingest Lambda** (5 minutes, 1024 MB, reserved concurrency 5):
   1. **Claim the batch** `pending → processing`. A batch stuck in `processing` for more than 6 minutes can be reclaimed.
   2. **Stream** the S3 body through `csv.DictReader` (constant memory), computing the SHA-256 as it goes. A mismatch fails the batch as `hash_mismatch`.
   3. **Check the header.** A missing column is a permanent failure with a clear reason.
   4. **Validate each row:** non-empty `user_id`; email format; income from 0 to ₹10M; CIBIL 300–900; age 18–100; employment through an **alias map** (`Self-Employed`, `self employed` and `SELF_EMPLOYED` all map to `self_employed`). Bad rows go to `ingest_errors` with a reason.
   5. **Load:** `COPY` into a TEMP staging table, then `INSERT … SELECT DISTINCT ON (user_id) … ON CONFLICT DO UPDATE` into `users`. Compute **`identity_cluster_size`** (rows sharing an email). All of this runs in **one transaction**.
   6. **Set the batch to `ingested`** with its counts.
   7. **Call the webhook:** POST `{batch_id}` with `X-Signature: HMAC-SHA256(secret, timestamp + body)` and `X-Timestamp`. 5-second timeout, 3 retries with backoff, then set `webhook_sent_at`. **If n8n is unreachable, the batch stays `ingested` and Workflow S picks it up later.** This isn't treated as an error.
4. **Errors:**
   - **Permanent** (bad header, empty file, hash mismatch, over the row limit): mark the batch `failed` and acknowledge the message.
   - **Transient** (DB, S3): raise, let SQS retry, then the DLQ and alarm.
   - **Webhook-only retries:** a retry that finds the batch already `ingested` only resends the webhook.
5. **Connections:** no RDS Proxy (it costs about $20/month or more; noted as the production path). Reserved concurrency stays well under `db.t4g.micro`'s roughly 80 connections. Each Lambda opens its connection outside the handler, so it's reused.
6. **Expected performance:** 10k rows in about 2–3 seconds; 100k in about 15–20 seconds. Files over about 2M rows would need byte-range chunking with fan-out (documented, not built).

## 5. n8n Workflows

### Workflow A: Product Discovery (the crawler)

> **Sources locked 2026-10-15 after live research** (robots.txt checked on the *final* URL; criteria quoted from the pages):
>
> | Source | Kind | Authority | Key facts |
> |---|---|---|---|
> | BankBazaar `personal-loan-interest-rate.html` | aggregator_rates | 1 | 13-lender rate and fee table (incl. HDFC, ICICI, Axis); parsed with no LLM |
> | HDFC `hdfc.bank.in/personal-loan/eligibility-criteria` | lender_eligibility | 2 | CIBIL 720; age 21–60; ₹25,000; 2 years employed; **"self-employed individuals are not eligible"** |
> | **IIFL Finance** `iifl.com/personal-loans/eligibility-criteria` + `.../interest-rates-and-charges` | lender_eligibility + lender_rates | 2 | **"Yes, self-employed individuals are eligible"**; minimum age 23 (salaried) or 25 (self-employed); maturity ≤ 60; rate "12% - 28% (Fixed)" |
> | Aditya Birla Capital `.../personal-loan/eligibility-criteria` + `.../interest-rates` | lender_eligibility + lender_rates | 2 | CIBIL 700; age 21/23–60 (62); income ₹20k–40k depending on city; **"does not offer loans to self-employed"** (the self-employed loan is a separate product); rates "from 10.99%" (prose) |
> | ICICI `icici.bank.in/.../eligibility` | lender_eligibility | 2 | CIBIL 700 preferred; age 18 (salaried) or 23 (self-employed) to 58; ₹30,000 |
> | Axis `axis.bank.in/.../eligibility-documentations` | lender_eligibility | 2 | CIBIL 750; ₹15,000; age at maturity ≤ 60 |
> | Poonawalla `.../eligibility-and-documents` + `.../interest-rates-and-charges` | lender_eligibility + lender_rates | 2 | CIBIL 700; age 21–60; ₹25,000; rate "9.99% p.a. onwards", fee "Up to 4% (plus taxes)" |
>
> The **core** sources are BankBazaar (rates), HDFC (a bank for salaried borrowers) and **IIFL (the NBFC covering self-employed borrowers)**. Research found that Aditya Birla's personal loan excludes self-employed applicants, and only ICICI and IIFL accept them. ICICI, Axis, Aditya Birla and Poonawalla are additional `crawl_sources` rows using the same generic extractor. **Rejected:** Kotak (robots.txt disallows the page after its move to `kotak.bank.in`), SMFG, Muthoot and L&T Finance (all disallowed by robots.txt), Bajaj and Tata Capital (no reachable eligibility page), IDFC and SBI (404s).
>
> **Design refinements from the research:**
> - **Generic block extraction.** Drop `script`, `style`, `nav`, `header` and `footer`, then keep `p`, `li`, `td`, `th` and `h1`–`h4` blocks of 3 or more words. Per-site CSS selectors would be brittle, and menu text otherwise produces false "self-employed" hits.
> - **No auto-following of redirects.** A 3xx response updates `crawl_sources.url` and is re-checked against robots.txt (banks are moving to `.bank.in`).
> - **The classifier detects negation and exclusions:** HDFC's "self-employed individuals are not eligible" and Aditya Birla's "does not offer loans to self-employed". Illustrative examples ("Let's say…", "For instance…") and tips or insurance text are filtered as noise. Range thresholds such as "₹20,000 to ₹40,000 depending on city" use the conservative bound, with a note.
> - **Products are split into per-employment segments** when criteria differ, for example ICICI-salaried (age 18+) and ICICI-self-employed (age 23+). Each segment gets its own bit.
> - **Rates live in `lender_rates`.** A lender's own page (authority 2) overrides the aggregator (authority 1), and disagreements are logged.
> - **Unstated employment means salaried-only, with `inferred` confidence** (the norm for bank personal loans), documented in the README.
> - **Gemini:** `gemini-3.5-flash`, falling back to `gemini-3.5-flash-lite`. Retry on 503/429. Embeddings use `gemini-embedding-2`.
Triggers: **Schedule** (daily, inside the EC2 window) and a **Manual** trigger.
1. **Load sources:** read `crawl_sources` (seed: BankBazaar rates, plus the Kotak, HDFC, ICICI and Axis eligibility pages, plus **one NBFC** such as Tata Capital or Bajaj Finserv).
2. **Discover pages (weekly):**
   - Fetch each lender's `sitemap.xml` and filter URLs matching `personal-loan` and `eligib`. New or moved pages update `crawl_sources` (`discovered_via='sitemap'`).
   - This repairs broken URLs like the SBI and Bajaj 404s automatically.
3. **Crawl politely:**
   - Check `robots.txt` (cached daily), and send an identifying User-Agent.
   - HTTP Request with `If-None-Match` and `If-Modified-Since`, a 20-second timeout, 2 retries, and 2 seconds between requests. **A 304 response means skip.**
4. **Clean the content:** an HTML node extracts the main content and a Code node normalizes it. The **hash covers the cleaned content, not the raw HTML**, because ads and timestamps would otherwise make every page look changed. If it's unchanged, skip.
5. **Extract, cheapest method first:**
   - **Tables** (BankBazaar rates, eligibility tables) are parsed by the HTML node or a Code node, with **no LLM**.
   - **Prose** goes to Gemini with a Structured Output Parser, which returns criteria sentences plus fields as `{value, quote}`.
6. **Merge duplicate criteria:** embed each criterion sentence (Gemini embeddings, cached by `text_hash`) and merge near-duplicates above a similarity threshold, keeping every quote. For example, Kotak's "one year of work experience" appears in both of its tables and becomes one criterion.
7. **Classify each criterion, cheapest method first:**
   1. **Regex** (employment, age, income ₹, `CIBIL \d{3}`, ITR or vintage, city).
   2. **Embedding similarity** against about 10 example sentences per category.
   3. **Gemini**, only when the top two categories are too close.

   The categories are `hard_rule` (it becomes a typed field), `needs_unknown_data` (it becomes a note), and `noise`. `classified_by` and `confidence` are recorded.
8. **Compile honestly:**
   - **Inferred cutoffs:** "750+ generally considered good" becomes `credit_range [750, 900]` with `criteria_confidence='inferred'`. No cutoff is ever invented without a source.
   - **Conditional segments:** "₹25k with a Kotak salary account, ₹30k otherwise" uses the **conservative** ₹30k for matching, and the other figure becomes a note.
   - **Age at maturity** becomes `max_age_at_maturity`.
9. **Check the evidence:** each quote must appear in the cleaned page text, and values must pass sanity ranges (CIBIL 300–900, rate 5–40%, income below ₹10M). If a check fails, the field is dropped and the issue logged.
10. **Match products across sources:** normalize lender names through `lenders.aliases`. An embedding tie-break handles lenders with several products.
11. **Merge sources:** for each field, the source with the **highest authority** wins (the lender's own page), then the **newest**. Disagreements are written to `source_conflicts`. Each field keeps its provenance.
12. **Upsert:**
    - `loan_products` gets a new row in `loan_product_versions` only when content changes.
    - A product gets a `bit_index` the first time it's seen.
    - A product is deactivated only after **3 missed crawls**.
    - `seed_products.sql` is the demo fallback.
13. **Score source quality:** per source, record freshness, field coverage, the share of fields extracted by each method, and the number of conflicts. These go into the README.
14. **Hand off:** if any product's eligibility or pricing fields changed, start **Execute Workflow B** with `{mode: 'product_delta', product_ids}`.

> **Live results (Plan 2, 2026-10-15)**
> - **Run #7 (first full run):**
>   - 4 rate pages saved (BankBazaar → HDFC, ICICI, Axis; IIFL, Aditya Birla and Poonawalla from their own pages).
>   - 8 product variants: HDFC salaried · ICICI salaried + self-employed · Axis · IIFL salaried + self-employed · Aditya Birla · Poonawalla.
>   - IIFL had 4 conflicts. The primary Gemini returned **429**, the **lite fallback** answered, and **4 of 4** resolutions were accepted after verification (self-employed age 25+, maturity 65, matching the page).
> - **Run #8 (unchanged content):** 10 of 10 sources skipped, with **0 embeddings, 0 Gemini calls, 0 writes**. 18 s against 81 s.
> - **Run #10 (IIFL forced to look changed):** Gemini primary 200 OK in 20.6 s, 5,272 tokens (served as `gemini-3.6-flash`), 4 of 4 verified resolutions.
> - **Bugs found live and fixed (each covered by a test):**
>   - The HTTP body is in n8n's `data` field, not `body`.
>   - n8n 2.x's Code sandbox has no `URL` or `structuredClone`.
>   - `Finish run` executed once per source; now `executeOnce`.
>   - Unchanged pages counted products as missed (migration 007).
>   - Quote wording changed the product hash (migration 008).
>   - Credential and workflow IDs are bound only in deploy builds.

### Workflow B: User–Loan Matching (bitmask cohorts)
Triggers: **Webhook** `POST /webhook/match` (responds 202 immediately) **or** an **Execute Workflow Trigger** (called from A or S).
1. **Verify the request (webhook path):** a Code node checks the HMAC over `timestamp + body`, and that the timestamp is less than 5 minutes old.
2. **Normalize the input:** `{mode, batch_id | product_ids}`.
3. **Take the lock:** `pg_advisory_xact_lock`, so concurrent runs take turns.
4. **Claim the batch (user mode):** `ingested → matching` (conditional).
5. **`compile_product_masks()`** (runs only when products changed since the last compilation):
   - Breakpoints = every threshold any active product uses. For ranges, use `lower` and `upper+1`.
   - For each dimension's bucket, a mask with the bits of the products that allow it. For example, `income bucket 3 → 0b1011…`.
   - The result is a new `compilation_id`.
6. **`assign_user_classes(scope)`:** `class_key` = the four bucket IDs, from `width_bucket` per dimension plus the employment ID. The scope is the batch's users, or **every user** when the breakpoints changed.
7. **`diff_class_eligibility()`:**
   - Each class's `mask = m_income & m_credit & m_age & m_emp`, which is **4 lookups and a bitwise AND, with no join**.
   - **XOR against `prev_mask`:** only classes where `mask # prev_mask <> 0` count as changed.
   - **A product change costs work proportional to how much eligibility changed.** A rate-only change touches only the ranking.
8. **Rank (a Code node, over classes, never users):** for each changed class and each eligible product, estimate:
   - the personal rate, by CIBIL position within the product's rate range;
   - the APR, including **18% GST on the processing fee**;
   - the EMI over the tenure the age allows;
   - the maximum amount from the FOIR (on the class's minimum income, to be conservative).

   Then **drop dominated offers** and choose a **variety top 3**: `cheapest` (lowest true cost), `most_likely` (largest margin over the thresholds), and `largest` (highest maximum amount). The result is written to `class_offers`.
9. **`fan_out_matches(run_id)`:** one `INSERT … SELECT … ON CONFLICT` joins users → `user_class` → `class_offers`, and computes **each user's exact** EMI, maximum amount, tenure and reasons from their own income and age. In product-delta mode it also deletes un-notified matches for lost bits (`prev_mask & ~mask`).
10. **`compute_unlock_paths()`:** for each class, `neighbour_mask & ~mask` for one bucket up in income and in credit, with `bit_count()` (e.g. "+20 CIBIL unlocks 3 lenders").
11. **Finish:** write `match_runs` (including the naive user × product pair count, for comparison), set the batch to `matched`, then **Execute Workflow C** with `{run_id}`.

**Principle: n8n orchestrates, Postgres computes.** n8n only ever handles class-level items (around 216) and products. All per-user work is single SQL statements, which keeps a 2 GB EC2 instance safe at 100k+ users.

> **Live results (Plan 3, 2026-10-15), RDS `db.t4g.micro`, 8 products, 109,028 users**
>
> | | Run 1: first match (all users) | Run 2: second batch, already matched |
> |---|---|---|
> | Users in scope | 109,028 | 99,027 |
> | Equivalence classes | **289** | 289 |
> | Naive pair checks (users × products) | **872,224** | 792,216 |
> | Class × product pairs evaluated | **2,312** | 2,312 |
> | Bitwise operations | **867** | 867 |
> | LLM calls | **0** | 0 |
> | Users rewritten | 109,028 | **0** |
> | Matches written | 160,392 (89,971 users, 82.5%) | **0** |
> | Stage time (ms) | assign 4,983 · eligibility 665 · rank 42 · compile 15 · **fan-out 24,398** | assign 2,609 · eligibility 231 · rank 63 · compile 22 · **fan-out 48** |
>
> - **The eligibility decision itself is nearly free** (under 0.7 s for 109k users). The time goes into *writing* 160k personalised match rows, each with its own EMI and loan estimate.
> - **A re-run with nothing to change rewrites nothing** (fan-out 48 ms instead of 24 s). This is the per-user mask comparison working on real data.
> - **A product change rewrites more than the users whose eligibility flipped:** classes whose offers re-rank rewrite too. In the unit test, 203 users lost eligibility and 431 users were rewritten. The accurate wording is "recomputes only the affected classes", not "only the flipped users".
> - **Security path verified live:** a bad signature goes to "Ignored" and nothing runs; a valid signature for an unknown batch goes to "Skipped".
> - **Webhook secret in RDS:** n8n 2.x blocks `$env` in Code nodes, so the HMAC secret is copied into `app_config` by the migrate Lambda (same trust boundary as the DB credentials).
> - **Not built yet:** unlock paths (moved to Plan 4, next to the email that uses them) and the live demo of a `product_delta` run (covered by tests).

### Workflow C: User Notification
Trigger: **Execute Workflow Trigger** `{run_id}`.
1. **Fetch the data:** for each user with un-notified matches, a `json_agg` of their top-3 offers, their class's best unlock path, and the product notes.
2. **Pick a representative sample:**
   - Choose one user for each email type, so the test inboxes show every variant:
     - **rich:** salaried, with 3 offers;
     - **unlock:** a near-miss with an unlock path;
     - **NBFC-only:** self-employed or business, matched only with NBFCs;
     - **high income:** the largest amounts;
     - **mixed:** a fifth user to fill the last slot.
   - The total is `NOTIFY_SAMPLE_SIZE=5`. Recipients go round-robin across `TEST_INBOX_ALIASES` (Gmail `+aliases`). **CSV addresses are never emailed.**
   - Everyone else gets `dry_run`.
3. **Render the email:** template-based and deterministic, with no LLM. Multipart HTML plus plain text:
   - A greeting by name.
   - Up to 3 **KFS-style offer cards**: lender, *estimated* rate, APR (with GST), EMI, "up to ₹X", tenure, why you qualify, and confidence ("Strong" or "Likely, criteria inferred").
   - One **unlock tip**.
   - A **"you'll also need" list** (e.g. 1 year of experience, ITRs for self-employed borrowers).
   - A footer: *"Pre-qualification only. No credit enquiry has been made. Applying to many lenders can lower your CIBIL score."* It also shows the demo routing (the original address).
4. **Send (SES):** Loop over the sample with the **AWS SES node** and a Wait of 1 second between sends (sandbox: 1 per second). Record `notified_at`, `notify_channel='ses'` and the `ses_message_id`.
5. **Record dry runs:** one bulk `UPDATE … FROM unnest(ids)` with `notify_channel='dry_run'`.
6. **Finish:** set the batch to `notified`. The status endpoint serves the sample's rendered HTML, so the UI can preview it.

> **Live results (Plan 4, 2026-10-15)**
> - **5 emails sent through the n8n AWS SES node** (SES sandbox, three verified addresses: the base inbox plus `+one` and `+two`), about 1 s apart, in a 13 s run. Five different users, each with their own offers: for example 3 offers for the richest salaried users, 1 for the IIFL-only self-employed user.
> - **Bookkeeping:** those 5 users' matches are marked `ses` with their SES message ids; the other **160,381 matches were recorded as dry runs**; both uploaded batches became `notified`.
> - **Idempotent:** a second run found nothing unnotified, so SES was never called, and the run still reached `Finish` (0.3 s).
> - **Sample variants (most specific first):** `nbfc_only`, `high_income`, `unlock`, `rich`, `mixed`.
> - **Unlock tips** are computed per sampled user (credit +1…80 or income up to +50%), picking the change that unlocks the most lenders.
> - **Found live and fixed (each with a test):**
>   - The real AWS SES node's parameters are `resource: "email"`, `body`, `fromEmail` (not `message`).
>   - `Finish` ran once per emailed user, so it is now `executeOnce`.
>   - The reported `sent` counted match rows instead of users (migration 012).
>   - An empty sample stopped the branch before `Finish`, so a sentinel item and a gate node were added.
> - **Not done:** HTML-only body (the SES node has one body field, so there is no plain-text part); unlock paths use per-user brute force for the sample only, not per-class masks.

### Workflow S: Startup Sweep
Triggers: the **n8n Trigger** "Instance started", plus a 15-minute **Schedule** as a safety net. It finds batches still `ingested` with `webhook_sent_at IS NULL`, or stuck in `matching` for more than 15 minutes, and runs **Execute Workflow B** for each.

### Workflow E: Error Handler
This is the n8n **Error Workflow** set on A, B, C and S. It marks the related batch `failed` with the workflow, node and message, then sends an alert email to you through SES.

> **Live results (Plan 5, 2026-10-17)**
> - **Deployed:** the stack update (EventBridge Scheduler start/stop, `DISABLED` by default), migration 013, the status Lambda and the UI. All five workflows (C, B, A, S, E) were imported and published; sub-workflow and error-workflow links were set with the n8n tools after import, because n8n's UI import assigns new workflow ids.
> - **S proven:** one batch was made to look un-webhooked (`webhook_sent_at = NULL`, `ingested`, 10 minutes old). S found it, B ran as a `user_delta` run for just that batch (1 user in scope, 289 classes, 0 users changed, 0 LLM calls), C found no new recipients and sent no email, and the batch returned to `notified`.
> - **E proven:** a deliberately failing production run of the scratch workflow triggered E automatically. E wrote `workflow_errors` row 1 (workflow, node, message only) and sent one SES alert.
> - **UI:** `GET /status/{batch}` now returns the Matching funnel (for the large batch: 872,224 naive pairs, 2,312 class pairs, 160,392 matches, 0 LLM calls) and the Notified counts.
> - **Found live:** UI import never keeps ids; the error workflow must be published before other workflows can name it; manual runs cannot fire an Error Trigger, and error workflows fire only for production executions.

## 6. The Treasure Hunt, in One Paragraph (for the README and the video)
*Naively, matching means users × products checks, plus an LLM call per pair: 1M calls for 100k users and 10 products. We avoid all of it:*
1. **We compile the products, not the users.** Eligibility text is turned into typed rules once, at crawl time. LLM work grows with the number of distinct criterion sentences (about 50), using a regex → embeddings → LLM ladder. Matching itself makes **zero LLM calls**.
2. **Equivalence classes:** users who fall on the same side of every threshold are interchangeable. 10,000 users become about 216 classes.
3. **Bitmasks:** each product is one bit, and per-dimension lookup tables turn class eligibility into `m_i & m_c & m_a & m_e`.
4. **XOR deltas:** a product change re-matches only the classes whose eligibility bits actually flipped. A rate-only change re-matches nobody.
5. **Push compute to the data:** n8n orchestrates about 216 items, and Postgres fans out to users in a single statement.
6. **Proof:** `match_runs` records naive pairs against mask operations against matches written. A test shows the results are **identical to brute-force matching**.

## 7. Domain Features (Indian personal lending)
- **How much a user can borrow:**
  - The **lowest of** three limits: the FOIR-based EMI capacity (FOIR tiered by income, assuming no existing EMIs, as the email states), an income multiple, and the product's maximum amount.
  - **Tenure is limited by age at maturity.**
- **Estimated personal rate:** the user's CIBIL position within the advertised range, always labelled as an *estimate*.
- **True cost:** APR including the processing fee with 18% GST.
- **A variety top 3:** cheapest, most likely to approve, and largest amount.
- **Unlock paths:** the smallest change that unlocks the most lenders.
- **Coverage gap and the NBFC fix:** most bank personal loans are salaried-only, and about 66% of users are self-employed or in business. An NBFC source closes the gap, and the README tells this story with the numbers.
- **Employment mapping (an assumption, stated in the README):** `Self-Employed` → SEP (self-employed professional) and `Business` → SENP (self-employed non-professional), wherever a product tells them apart.
- **Honest inferred cutoffs:** "Likely" confidence when a lender gives no explicit CIBIL cutoff.
- **Soft-check messaging:** pre-qualification only, and advice to apply to 1–2 lenders.
- **Duplicate-identity flag:** `identity_cluster_size` (7,368 rows share an email with another `user_id`) is shown in the data quality summary as a fraud or duplicate signal.
- **Privacy by design (India's DPDP Act 2023):**
  - The LLM never sees user data. Matching uses no LLM, and product classification never involves users.
  - Powertools redacts PII in logs.
  - Uploads expire after 7 days.
  - Raw rows are kept only in RDS.

## 8. Security and Cost
- **Network:** the RDS SG accepts 5432 only from the Lambda SG and the n8n SG. The n8n SG allows 5678 only from the Lambda SG, plus SSM. The n8n UI is not public.
- **Secrets:** SSM SecureStrings, created once with `make secrets`. Lambdas in the VPC have no route to the SSM or Secrets Manager APIs (no NAT), so Serverless **resolves the secrets at deploy time** into Lambda environment variables, which are encrypted at rest with KMS. RDS reads its master password through a CloudFormation `{{resolve:ssm-secure:…}}` dynamic reference. The n8n EC2 instance reads its secrets from SSM at boot, since it has internet access. Nothing secret lives in the repo.
- **IAM:** one shared, tightly scoped Lambda role (S3 on `uploads/*` only, plus the VPC ENI permissions). Per-function roles aren't built into Serverless v4, and the usual plugin isn't verified on v4, so the README documents this. The SES credential is limited to `ses:SendEmail` and `ses:SendRawEmail` on the verified identities.
- **Abuse protection:** HTTP API throttling, CORS, presigned POST limits. Auth is out of scope, and the README states the risk.
- **Cost** (live AWS list prices for ap-southeast-2, checked 2026-10-15). The project is on the new FREE plan: there are **no per-service free-tier allowances**, and usage is paid from credits ($140 remaining).
  - RDS `db.t4g.micro`: $0.025/hr, about $18.25/month, plus 20 GB gp3 at $2.76.
  - EC2 `t4g.small`: $0.0212/hr, about $15.48/month, plus EBS at $1.92 and a public IPv4 address at $3.65.
  - Lambda, SQS, SNS, CloudFront, the HTTP API, S3, logs and SSM come to a few cents in total.
  - **Total about $42/month if everything runs 24/7, or about $17 if both servers are stopped when idle.** The assignment window (about 3 days) costs roughly $4–5.
  - The **EventBridge Scheduler window** stops EC2 outside the crawl and demo hours. After submitting, run `serverless remove`; the RDS snapshot is kept.
  - The README includes this cost table.

## 9. Scope
**In:** everything in §2–§8, plus:
- `seed_products.sql`.
- A synthetic data generator (100k rows; CIBIL 550–850; some unemployed and student users; messy rows to exercise validation).
- A `Makefile` (`make deploy`, `make migrate`, `make seed`, `make synth`, `make test`).
- The README with a Mermaid diagram, and the video.

**Out (described in the README as future work):**
- Auth.
- RDS Proxy.
- Chunked ingest above about 2M rows.
- CI/CD.
- Unsubscribe links.
- No-match emails.
- Click tracking.
- Bounce/complaint suppression.
- Per-user email frequency limits.
- Selector-based self-repairing crawler.
- `bit varying` masks beyond 64 products.

## 10. Testing and Demo Plan (proposed: needs your review)
**Automated tests (`make test`, pytest plus a local Postgres in Docker):**
1. **Ingestion units:** header check, every row-validation rule, the employment alias map, HMAC signing, the presign deduplication logic.
2. **The key property test: losslessness.** On `users.csv` **and** the 100k synthetic file, the bitmask/cohort result must be **identical** to a brute-force per-user SQL match, checked with `EXCEPT` in both directions.
3. **XOR diff:**
   - Raising one product's income threshold must change exactly the classes expected.
   - A rate-only change must give **zero** eligibility changes and only re-rank.
4. **The new-breakpoint path:** a product with a new threshold must split the right classes, and losslessness must still hold.
5. **Crawler fixtures:** the saved probe HTML (BankBazaar, Kotak) must extract to the expected fields. A **fabricated quote must be rejected**. The Kotak duplicate criteria must merge into one. A 304 must skip the page.
6. **Domain maths:** the EMI formula, the FOIR tiers, the age-at-maturity tenure, and GST in the APR, checked against hand-computed cases.

**End-to-end on AWS:**
- Upload 10k, and check that the UI reaches `notified` and the 5 sample emails arrive.
- Re-upload the same file: nothing happens.
- Re-trigger B: no duplicate matches or emails.
- Stop EC2, upload (the batch waits), start EC2: Workflow S processes it.
- Send a malformed SQS message: it ends up in the DLQ and the alarm fires.
- Run the 100k synthetic file and record the timings in `match_runs`.

**Video (about 8 minutes):**
| Time | Segment |
|---|---|
| 0:00 | The problem, and the architecture diagram: why VPC, why no NAT, why SQS |
| 1:00 | **Live:** upload `users.csv` and watch the live pipeline view move through each state |
| 2:30 | Workflow A: the cheapest-first extraction ladder, the Kotak duplicate criteria, provenance, and inferred cutoffs |
| 4:00 | Workflow B: equivalence classes, bitmasks, XOR, with the `match_runs` numbers next to the naive pair count, and the brute-force comparison test |
| 6:00 | Workflow C: the representative sample, opening the 5 emails in Gmail and comparing the variants |
| 7:00 | Resilience (stop EC2, then Workflow S recovers), cost, and privacy by design |
| 7:45 | Wrap-up: design decisions and future work |

## 11. Build Order (about 50 h)
1. **Foundation (5 h):**
   - Repo, Makefile, `serverless.yml` plus the resource files, migrations, EC2 UserData with n8n.
   - **Spikes:** Lambda → n8n over the private IP; n8n → RDS; whether the project allows **SES credentials for n8n**; which Gemini model and embedding model to use, and their free-tier limits.
2. **Ingestion (7 h):** the presign, ingest and status Lambdas, a basic UI, the synthetic generator, and the duplicate-upload test.
3. **Workflow A (10 h):**
   - Seed sources and table parsing first, then the prose path through Gemini.
   - Then: merging duplicate criteria, the classification ladder, the evidence check, the merge across sources, and versions.
   - Then: sitemap discovery and polite crawling.
4. **Workflow B (8 h):** the SQL functions with their tests, the ranking Code node, fan-out, unlock paths, and the losslessness test.
5. **Workflow C (4 h):** verify the SES `+aliases`, the sample router, templates, sending, and dry-run handling.
6. **S, E and the scheduler (3 h).**
7. **UI (3 h):** the live pipeline view and the sample email previews.
8. **Hardening (4 h):** the full test suite, the 100k run, alarms, and log redaction.
9. **README and video (6 h):** then invite the collaborators and submit.

## 12. Risks and Open Questions
1. **SES credentials in n8n.** ✅ **Resolved (2026-10-15):** the project allows IAM users. `clickpe-n8n-ses` has an inline send-only policy (`ses:SendEmail` and `ses:SendRawEmail` on `arn:aws:ses:ap-southeast-2:380142014528:identity/*`). Its keys are in SSM at `/clickpe/dev/n8n/ses_access_key_id` and `/clickpe/dev/n8n/ses_secret_access_key`. Plan 4 uses n8n's native AWS SES node; the send-email Lambda fallback isn't needed. Alerts and SES test inbox: `testmailsaisk@gmail.com`.
2. **Gemini free-tier limits and model names.** ✅ **Resolved (2026-10-15).** The key is in SSM at `/clickpe/dev/gemini/api_key`, and 63 models are listed. Smoke tests on the free tier:
   - `gemini-3.5-flash` ✅ is the main extraction model.
   - `gemini-3.5-flash-lite` ✅ is the fallback.
   - `gemini-3.8-flash` and `gemini-flash-latest` returned 503 (high demand), and `gemini-2.5-flash` is closed to new users.
   - `gemini-embedding-2` ✅ for embeddings (3,072 dimensions).
   - Workflow A must retry on 503/429 and fall back to the lite model.
3. **NBFC crawlability.** Bajaj returned 404 at the guessed URL, and Tata Capital is untested. Sitemap discovery should find working URLs; otherwise, use seed rows for the NBFC product.
4. **n8n's "Instance started" trigger.** ✅ **Resolved (2026-10-15):** n8n 2.43.5's `n8nTrigger` node has the event **"Instance Started"** (`init`), alongside `activate` and `update`. Workflow S uses it, with the 15-minute schedule kept as a safety net.
5. **Mapping CSV employment to SEP/SENP** is an assumption, stated in the README.
6. **Class-level ranking:** offers are ranked using the class's minimum income, while each user gets their own exact amounts. Ranking could differ slightly when product caps cut in. This is accepted and documented.
7. **The first RDS deploy takes 10–15 minutes.** Later Lambda changes can use `serverless deploy function`.
8. **Domain constants** (FOIR tiers, income multiple, standard tenure for the APR comparison, the rate interpolation curve): keep them in one `domain_config` (SQL table or JSON). Each value carries a source note, typical market figures are used where no source is crawled, and the README labels them as assumptions.

## 13. Design Status
1. ✅ Architecture.
2. ✅ Data model, updated for the consolidated picks.
3. ✅ Ingestion flow and error handling.
4. ⏳ The n8n workflows. **A (crawler), B (matcher), C (notifier), S (sweep) and E (error handler) are built and live (Plans 2–5).**
5. ⏳ Testing and the demo plan. **New, needs your review.**

Next: once §5 and §10 are approved, write the step-by-step implementation plan.
