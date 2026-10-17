# Loan Eligibility Engine

This is a small system that answers one question for a lot of people at once: *which personal loans could each of these users realistically get?*

You upload a CSV of users. The system reads what Indian lenders actually publish on their websites, works out which loans each user qualifies for, and emails a representative sample of them their best options. It was built for the ClickPe engineering-intern assignment, and it runs for real on AWS.

The most important thing to know about it is a decision we made early: **we do the hard, expensive thinking once, on the lender side, and then matching users is just fast arithmetic.** The next section explains why.

- **Cloud:** AWS (ap-southeast-2), deployed only with the Serverless Framework v4.
- **Automation:** n8n 2.x in docker-compose on EC2, five workflows (A, B, C, S, E).
- **Data:** RDS Postgres 16. Matching runs as set-based SQL with bitmasks and uses no LLM.
- **Scale seen live:** 109,028 users, 8 products, 160,392 matches, 0 LLM calls during matching.

## Our approach in plain words

### The tempting design, and why we did not build it
The obvious way to build this is to put an LLM in the matching step. For every user, show the model their income, credit score and age, show it a lender's rules, and ask "does this person qualify?" It sounds smart and it needs no real engineering. It also falls apart quickly:

- **It does not scale.** With 109,028 users and 8 products that is 872,224 questions. Even at one second per call (a generous guess, before rate limits), that is about 10 days of waiting.
- **It is expensive and fragile.** Every call costs money and can time out or hit a quota, and a batch could fail halfway through.
- **It is not repeatable.** The same user could get a different answer tomorrow. For something that is supposed to be an eligibility decision, that is not acceptable.
- **It spends effort in the wrong place.** The lender's rules barely change from one user to the next, and there are only a handful of lenders. The user list is the huge, repetitive part.

### What we did instead: read the lenders once, then do arithmetic
We flipped it around. The slow, fuzzy, intelligent work happens **once per lender page**, in the crawler (workflow A). Its output is a clean, typed rule such as "minimum income 25,000, minimum credit score 700, age 21 to 60". After that, matching (workflow B) is plain SQL and bit operations. There is no AI call anywhere in matching.

So the intelligence is spent where there are *few* things (lender pages), and the cheap, exact, repeatable maths is spent where there are *many* things (users).

### How the crawler reads a page without wasting effort
Lender pages are messy: tables, marketing text, rates quoted in different formats, and sometimes two pages that disagree. Reading them reliably is a ladder, where each step is more capable and more expensive, and we only climb when the cheaper step could not decide:

1. **Skip it if nothing changed.** Before anything else, we hash the page. If the content is the same as last time (or the server answers "not modified"), we stop. Nothing downstream runs. A full no-change crawl of 10 sources made **0 embedding calls, 0 Gemini calls and 0 writes**, and took 18 s instead of 81 s for a run that read everything.
2. **Regex and table parsers (free and deterministic).** Most criteria are written in predictable ways, like "minimum net monthly income ₹25,000" or a rates table. Plain parsing handles these with no model at all.
3. **Embeddings, to understand meaning (cheap).** Some sentences do not match any pattern we wrote, for example a requirement phrased in an unusual way. Instead of writing a pattern for every possible wording, we turn each leftover sentence into an embedding (a list of numbers that captures what it *means*) and compare it against a small set of example sentences for each kind of rule (income, credit score, age, employment and so on). The closest category wins. Think of it as "this sentence is about the same thing as these income rules", without needing the exact words. One batched call handles all the leftovers on a page.
4. **Gemini, only to settle real disagreements (rare and checked).** If two sources contradict each other (for example an aggregator says one age limit and the lender says another), we ask Gemini to resolve it. We never trust its answer blindly. Every value it returns has to match a quote from the page, fall in a believable range and be one of the candidates we already found, otherwise it is thrown away. If the main model is rate-limited, a lighter fallback model answers, and in our live test all 4 conflicts were resolved and verified that way.
5. **Trust the source that should know best.** A lender's own page outranks an aggregator's summary of it, and every stored value keeps its source quote, so any number can be traced back to where it came from.

The result is that Gemini is the *last* resort, not the first, and we pay for it only when the page genuinely needs it.

### Why this is more efficient
| | LLM in the matching step | What we built |
|---|---|---|
| Where the AI runs | Once per user per product | Once per lender page, and only when the page changed |
| LLM calls for 109,028 users | up to 872,224 | **0** |
| Same input twice | May give different answers | Always the same answer |
| Adding more users | Cost and time grow with every user | Almost free, because users share classes |
| Product rules change | Re-ask everything | Only classes whose result changed are recomputed |
| Explaining a decision | "The model said so" | A stored rule, with the quote it came from |

This is also why the second half of the design works so well: because every product is now a clean set of numbers, we can group users who behave identically (workflow B's "equivalence classes") and match each group once. Section 3 shows the measured numbers.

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
Once products are clean typed rules, matching can be made very cheap. Naively, every user is checked against every product (users × products checks). Instead:

1. **Compile criteria at crawl time.** Workflow A turns each page into typed criteria (income, CIBIL, age, employment, rate range, fees), once per product change.
2. **Equivalence classes.** All thresholds any product uses become breakpoints. A user is reduced to four bucket ids plus employment, so many users share one *class*.
3. **Bitmasks.** Each product variant is one bit. A class mask is the AND of four precomputed lookups, with no join.
4. **Per-user diff.** The new mask is XOR-compared with the previous one, so unchanged users cost nothing.
5. **Offers per class, numbers per user.** Ranking happens once per class; each user's own EMI, APR (with 18% GST on the fee) and maximum amount come from one `INSERT … SELECT`.
6. **Zero LLM in matching.** LLMs are used only on the product side, where there are a handful of lender pages, never on the user side. See "Our approach in plain words" above.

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
