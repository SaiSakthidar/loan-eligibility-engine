# Loan Eligibility Engine

Upload a CSV of users, crawl Indian personal-loan products, match every user to the products they qualify for, and email them. Built for the ClickPe engineering-intern assignment.

- **Cloud:** AWS (ap-southeast-2), deployed only with the Serverless Framework v4.
- **Automation:** n8n 2.x in docker-compose on EC2, five workflows (A, B, C, S, E).
- **Data:** RDS Postgres 16. Matching runs as set-based SQL with bitmasks and uses no LLM.
- **Scale seen live:** 109,028 users, 8 products, 160,392 matches, 0 LLM calls during matching.

## 1. Architecture

```mermaid
flowchart TD
  User(["User"]) -->|"1. drop CSV"| UI["Static UI<br/>CloudFront + S3"]
  UI -->|"2. presigned POST"| S3[("S3 uploads")]
  S3 -->|"3. ObjectCreated"| SQS[["SQS queue"]]
  SQS -.->|"after 3 failures"| DLQ[["Dead-letter queue"]]
  SQS -->|"4. trigger"| Ingest["Ingest λ"]

  subgraph VPC["Private VPC, no NAT"]
    Ingest -->|"5. COPY + upsert"| RDS[("RDS Postgres 16")]
    Status["Status λ"] --> RDS
  end

  UI -.->|"poll status"| Status
  Ingest ==>|"6. HMAC-signed webhook"| N8N

  subgraph EC2["EC2 t4g.small, docker-compose"]
    N8N["n8n<br/>A crawler, B matcher, C notifier<br/>S sweep, E errors"]
  end

  N8N -->|"SQL only"| RDS
  N8N -->|"A: crawl"| Web(["Lender sites"])
  N8N -->|"A: only if needed"| Gemini["Gemini API"]
  N8N -->|"C: 5 sample emails"| SES["Amazon SES"]
  SES --> Inbox(["Test inboxes"])
```

The n8n side:

| Workflow | Trigger | Job |
|---|---|---|
| **A – Product Discovery** | daily 08:30 IST, manual | Crawl lender pages politely, extract products with a ladder (regex → embeddings → Gemini), store versioned product variants, start B only if products changed |
| **B – Matching** | signed webhook, called by A or S | Group users into equivalence classes, compute eligibility with bitmasks, fan out personalised matches, start C |
| **C – Notification** | called by B | Pick 5 representative users, render deterministic emails, send through SES, mark the rest as dry-run |
| **S – Startup Sweep** | instance start, every 15 min, manual | Re-run matching for batches whose webhook was missed |
| **E – Error Handler** | error trigger of A, B, C, S | Record the failure in `workflow_errors` and send one alert email |

Request path in one line: `CSV → S3 → SQS → ingest λ → RDS → HMAC webhook → B → C → SES`.

### Repository layout

```
serverless.yml, resources/   all infrastructure (VPC, RDS, SQS, S3, EC2, scheduler, alarms)
src/handlers/                presign, ingest, status, migrate Lambdas
db/migrations/               001–013, applied in order by the migrate Lambda
n8n/docker-compose.yml       n8n on EC2
n8n/lib/                     tested JS used inside Code nodes
n8n/src/, n8n/workflows/     workflow generators and the generated JSON to import
web/                         React (Vite) upload and status page
scripts/                     secrets bootstrap, workflow builder, synthetic data
tests/                       pytest (Postgres 16) and node:test suites
```

## 2. Setup and deployment

### Prerequisites
Node 20+, Python 3.12, the AWS CLI with a profile named `clickpe` (override with `PROFILE=`), the Session Manager plugin, Docker (tests only), and a free Gemini API key.

### Steps

1. **Install and test locally**
   ```bash
   make venv
   npm install
   make test            # Python + JS suites against a local Postgres in Docker
   ```
2. **Create the secrets once** (random values, never overwritten):
   ```bash
   make secrets         # /clickpe/dev/{db/password,webhook/secret,n8n/encryption_key,n8n/db_password}
   ```
3. **Deploy the stack, create the schema, publish the UI**
   ```bash
   make deploy          # about 15 minutes the first time (RDS)
   make migrate         # applies db/migrations/*.sql and syncs the webhook secret
   make ui-deploy
   ```
   Add `--param="schedulerState=ENABLED"` to `npx serverless deploy` to turn on the EC2 start (08:00) and stop (23:00) schedule, Asia/Kolkata. It is **off by default** so it can never cut off a working session.
4. **Copy the compose file to the instance and open n8n**
   ```bash
   make n8n-push
   make n8n-tunnel      # SSM port-forward; n8n is then at http://localhost:5678
   ```
   The n8n port is never public. Create the owner account on first visit.
5. **Create three credentials in n8n** (exact names matter, the workflows refer to them):

   | Name | Type | Values |
   |---|---|---|
   | `RDS loans` | Postgres | host from the stack output `DatabaseEndpoint`, database `loans`, user `loan_admin`, password from SSM `/clickpe/dev/db/password`, SSL on |
   | `Gemini API key` | Header Auth | header `x-goog-api-key`, value your Gemini key |
   | `AWS SES` | AWS | access key with `ses:SendEmail` and `ses:SendRawEmail`, region `ap-southeast-2` |

6. **Verify SES identities.** The account is in the SES sandbox, so the sender and every recipient must be verified. Use one Gmail address plus `+one` and `+two` aliases, click each verification link.
7. **Import the workflows** from `n8n/workflows/` in this order: **C, B, A, S, E**. Then open the two *Run Workflow* nodes (in A and S) and pick the sub-workflow B, and in B pick C. For each workflow set the *Error workflow* to E (Settings tab). Publish in the same order: **C, B, A, S, E**. n8n refuses to publish a workflow whose sub-workflow is unpublished, and importing over a published workflow deactivates it.
8. **Run it.** Open the UI (stack output `UiUrl`), upload a CSV (`make demo-csv SEED=3 ROWS=8000` makes a fresh one), run workflow A once from n8n, and watch the batch go `ingested → matching → matched → notified`.

Workflow JSON is generated from tested code: `make workflows` rewrites `n8n/workflows/*.json`. Credentials and instance ids are never committed.

## 3. Design decisions

### The Optimization Treasure Hunt
Naively, every user is checked against every product: users × products row checks, and an LLM call per borderline pair does not scale. Instead:

1. **Compile criteria at crawl time.** Workflow A turns each page into typed criteria (income, CIBIL, age, employment, rate range, fees), once per product change.
2. **Equivalence classes.** All thresholds any product uses become breakpoints. A user is reduced to four bucket ids plus employment, so many users share one *class*.
3. **Bitmasks.** Each product variant is one bit. A class mask is the AND of four precomputed lookups, with no join.
4. **Per-user diff.** The new mask is XOR-compared with the previous one, so unchanged users cost nothing.
5. **Offers per class, numbers per user.** Ranking happens once per class; each user's own EMI, APR (with 18% GST on the fee) and maximum amount come from one `INSERT … SELECT`.
6. **Zero LLM in matching.** LLMs are used only on the product side, where there are tens of pages, never on the user side.

Measured on RDS `db.t4g.micro`, 8 products:

| | Run 1: first match | Run 2: nothing to change |
|---|---|---|
| Users in scope | 109,028 | 99,027 |
| Equivalence classes | **289** | 289 |
| Naive pair checks (users × products) | **872,224** | 792,216 |
| Class × product pairs evaluated | **2,312** | 2,312 |
| Bitwise operations | **867** | 867 |
| LLM calls | **0** | 0 |
| Matches written | 160,392 (89,971 users, 82.5%) | 0 |
| Fan-out time | 24.4 s | **48 ms** |

The decision itself is nearly free (under 0.7 s for 109k users); the time goes into writing 160k personalised rows. A product change recomputes only the affected classes. In the unit test, 203 users lost eligibility and 431 were rewritten, because classes whose offers re-rank are rewritten too.

**Correctness guarantee:** `brute_force_matches()` is a slow, obviously-correct reference, and the tests require the bitmask result to equal it exactly.

### Ingestion
- **Presigned POST** straight to S3 (the Lambda never sees the file) → S3 event → **SQS with a DLQ** → ingest Lambda.
- **Idempotent:** a `sha256` of the file makes re-uploads report a duplicate. Batch states move only through conditional `UPDATE`s (`pending → processing → ingested → matching → matched → notified | failed`).
- **Fast and safe loading:** rows stream through `COPY` into a temp stage table, bad rows go to `ingest_errors` with a reason, then one upsert into `users`.
- **Webhook:** `HMAC-SHA256` over `"<timestamp>." + compact sorted JSON`, valid for 5 minutes. A bad signature goes to an *Ignored* branch and runs nothing.

### Crawling
- **Politeness:** robots.txt is honoured, one fetch per source per run, and pages with an unchanged content hash are skipped (a no-change run made 0 embeddings, 0 Gemini calls and 0 writes: 18 s against 81 s).
- **Ladder:** regex first, then embeddings to classify sections by meaning, then Gemini only for what remains. Every value Gemini returns is checked against the page (quote, range, candidate list). On a 429 from the main model, the lite model answers.
- **Provenance and authority:** every field keeps its source quote; a lender's own page outranks an aggregator.
- **Variants:** each product has `salaried` and `self_employed` variants with a stable bit index (0–63) and a version.

### Notifications
- **A representative sample, not a mail-bomb:** 5 users, one per variant (`nbfc_only`, `high_income`, `unlock`, `rich`, `mixed`), go to verified test inboxes. CSV addresses are never emailed. Everyone else is recorded as `dry_run`.
- **Deterministic emails:** templates with escaped values, KFS-style offer cards, an "unlock tip" (for example "+20 CIBIL unlocks 3 lenders"), and a footer saying this is pre-qualification only.
- **Idempotent:** a second run finds nothing unnotified and never calls SES.

### Security and privacy
- RDS and Lambdas live in private subnets with no NAT; S3 is reached through a free gateway endpoint.
- Security groups: RDS accepts 5432 only from the Lambda and n8n groups. The n8n UI is reached by SSM port-forward only.
- Secrets are SSM SecureStrings; nothing secret is in the repo. Alerts carry only the workflow name, node and a message cut to 500 characters.
- A CloudFormation **stack policy** forbids replacing or deleting the database and the n8n instance.

### Trade-offs
- The webhook secret is copied into an `app_config` table because n8n 2.x blocks `$env` in Code nodes. It sits inside the same trust boundary as the DB credentials.
- No NAT keeps the bill low but means Lambdas cannot call external APIs; that work belongs to n8n.
- One shared Lambda role (Serverless v4 has no built-in per-function roles), scoped to `uploads/*` and VPC networking.
- The UI has no authentication; it is a demo surface. Upload size and request rates are limited.
- The emails are HTML-only (the SES node exposes one body field).

## 4. Testing, cost, troubleshooting

### Testing
`make test` runs about 140 Python tests on a real Postgres 16 and 84 JS tests. They cover the schema, crawl functions, matching, notification bookkeeping, the sweep and error handlers, the stack-safety guards, the Lambdas, the UI rendering (with escaping), and the shape of every generated workflow. The key property test checks bitmask matching against brute force.

### Cost (ap-southeast-2, list prices)
| Item | Running 24/7 | Stopped when idle |
|---|---|---|
| RDS `db.t4g.micro` + 20 GB | about $21/month | storage only |
| EC2 `t4g.small` + EBS + IPv4 | about $21/month | EBS and IPv4 only |
| Lambda, SQS, S3, CloudFront, SSM, logs | cents | cents |
| **Total** | **about $42/month** | **about $17/month** |

The assignment window (about 3 days) costs roughly $4–5. Stop RDS and EC2 when not in use. After submission, `npx serverless remove --stage dev` deletes the stack; the final RDS snapshot is kept.

### Troubleshooting
- **`ExpiredToken` or sign-in failures:** check the system clock; a few hours of skew breaks AWS sign-in.
- **Workflow inactive after import:** importing over a published workflow deactivates it. Publish again, C → B → A → S → E.
- **"Cannot publish: sub-workflow not published":** publish the called workflow first.
- **Lambda environment change not applied:** `serverless deploy function` does not apply env changes; run `make deploy`.
- **Sudden Access Denied on a previously working call:** check whether a spend limit paused the project (AWS Settings → Billing).
- **No emails:** the sender or recipient is not verified in SES, or the account is still in the sandbox.

### Limits and future work
Only a handful of lenders are crawled; rates are estimates, never offers. The email sample is five users by design. Possible next steps: authentication on the UI, per-function IAM roles, a plain-text email part, and multi-lender comparison of true APR over time.

## 5. Demo script (about 8 minutes)
1. **Architecture** (1 min): walk the diagram above.
2. **Upload** (1 min): `make demo-csv`, upload in the UI, watch the batch status change.
3. **Workflow A** (2 min): show the ladder on the canvas, a run where unchanged pages are skipped, and a Gemini fallback.
4. **Workflow B** (2 min): show the `match_runs` numbers: 289 classes instead of 872,224 pair checks, 0 LLM calls, a rerun that rewrites nothing.
5. **Workflow C** (1 min): open the five different emails in the inbox, then the UI funnel panel.
6. **Resilience** (1 min): workflow S catching a missed webhook, workflow E alerting, the cost table, and privacy choices.
