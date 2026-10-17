# Loan Eligibility Engine

This system takes a CSV of users and works out which personal loans each of them could realistically get. It reads what Indian lenders publish on their own websites, matches every user against those rules, and emails a representative sample of users their best options. It was built for the ClickPe engineering intern assignment and runs on AWS.

We made one decision early that shapes everything else. The expensive reading and interpretation happens once per lender page, and matching users afterwards is plain arithmetic in the database.

It runs in AWS ap-southeast-2 and is deployed only with the Serverless Framework v4. n8n 2.x runs five workflows (A, B, C, S and E) in docker-compose on an EC2 instance, and the data lives in RDS Postgres 16, where matching is set-based SQL with bitmasks. In the largest live run it matched 109,028 users against 8 products and wrote 160,392 matches, with 0 LLM calls during matching.

## Our approach

### Why there is no LLM in the matching step
The obvious design puts an LLM in matching: for every user, give the model their income, credit score and age along with a lender's rules, and ask whether they qualify. We considered it and decided against it for four reasons.

1. It does not scale. With 109,028 users and 8 products that is 872,224 questions. At one second per call, which is optimistic before rate limits, that is about 10 days.
2. Every call costs money and can time out or hit a quota, so a large batch could fail halfway through.
3. The same user could get a different answer tomorrow, which is a poor property for an eligibility decision.
4. The effort lands in the wrong place. A lender's rules are the same for every user, and there are only a handful of lenders. The user list is the large, repetitive part.

### Read each lender once, then do arithmetic
So the interpretation happens once per lender page, in the crawler (workflow A). Its output is a typed rule such as "minimum income 25,000, minimum credit score 700, age 21 to 60". Matching (workflow B) then runs on those numbers with SQL and bit operations, and makes no AI calls. The model is used where there are few things to read (lender pages), and exact, repeatable maths is used where there are many (users).

### How the crawler reads a page
Lender pages mix tables, marketing copy and rates written in different formats, and two pages about the same product sometimes disagree. The crawler works through a ladder of steps, each more capable and more expensive than the last, and moves to the next step only when the cheaper one could not decide.

1. If nothing changed, it stops. The crawler hashes each page, and if the content matches the last visit (or the server answers "not modified"), nothing downstream runs. A full crawl of 10 unchanged sources made 0 embedding calls, 0 Gemini calls and 0 writes, and took 18 s against 81 s for a run that read everything.
2. Regex and table parsers handle most criteria, because lenders tend to write them in predictable ways, like "minimum net monthly income ₹25,000" or a rates table. This step uses no model and always gives the same result.
3. Embeddings handle sentences that no pattern matched, such as a requirement worded in an unusual way. Each leftover sentence becomes an embedding, a list of numbers that represents its meaning, and is compared against a few example sentences for each kind of rule (income, credit score, age, employment and so on). The closest kind wins, so a sentence is recognised as an income rule even when it shares no words with our patterns. One batched call covers all the leftovers on a page.
4. Gemini settles contradictions, for example when an aggregator gives one age limit and the lender's page gives another. Its answer is accepted only if every value matches a quote from the page, falls in a believable range and is one of the candidates already found. If the main model is rate limited, a lighter model answers instead. In our live test, the lighter model resolved all 4 conflicts on one lender's pages and every answer passed these checks.
5. A lender's own page outranks an aggregator's summary of it. Every stored value keeps the quote it came from, so any number can be traced back to its source.

Gemini is therefore the last step, and it is paid for only when a page has a conflict the earlier steps could not settle.

### What this saves
| | LLM in the matching step | What we built |
|---|---|---|
| Where the AI runs | Once per user per product | Once per lender page, and only when the page changed |
| LLM calls for 109,028 users | up to 872,224 | **0** |
| Same input twice | May give different answers | Always the same answer |
| Adding more users | Cost and time grow with every user | Almost free, because users share classes |
| Product rules change | Re-ask everything | Only classes whose result changed are recomputed |
| Explaining a decision | "The model said so" | A stored rule, with the quote it came from |

Because every product ends up as a set of numbers, workflow B can also group users whose numbers fall in the same ranges into "equivalence classes" and match each class once. Section 3 has the measured results.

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

The five n8n workflows:

| Workflow | Trigger | What it does |
|---|---|---|
| A: Product Discovery | daily at 08:30 IST, or manually | Crawls lender pages, extracts products with the ladder above, stores versioned product variants, and starts B only if a product changed |
| B: Matching | signed webhook, or called by A or S | Groups users into equivalence classes, computes eligibility with bitmasks, writes personalised matches and starts C |
| C: Notification | called by B | Picks 5 representative users, renders their emails from templates, sends them through SES and records everyone else as dry-run |
| S: Startup Sweep | instance start, every 15 minutes, or manually | Re-runs matching for any batch whose webhook was missed |
| E: Error Handler | a failure in A, B, C or S | Records the failure in `workflow_errors` and sends one alert email |

The request path is `CSV → S3 → SQS → ingest λ → RDS → HMAC webhook → B → C → SES`.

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

1. Install and run the tests locally.
   ```bash
   make venv
   npm install
   make test            # Python + JS suites against a local Postgres in Docker
   ```
2. Create the secrets once. They are random values and are never overwritten.
   ```bash
   make secrets         # /clickpe/dev/{db/password,webhook/secret,n8n/encryption_key,n8n/db_password}
   ```
3. Deploy the stack, create the schema and publish the UI.
   ```bash
   make deploy          # about 15 minutes the first time (RDS)
   make migrate         # applies db/migrations/*.sql and syncs the webhook secret
   make ui-deploy
   ```
   To turn on the EC2 start (08:00) and stop (23:00) schedule in Asia/Kolkata time, add `--param="schedulerState=ENABLED"` to `npx serverless deploy`. It is off by default so it cannot shut n8n down in the middle of a working session.
4. Copy the compose file to the instance and open n8n.
   ```bash
   make n8n-push
   make n8n-tunnel      # SSM port-forward; n8n is then at http://localhost:5678
   ```
   The n8n port is never public. Create the owner account on your first visit.
5. Create three credentials in n8n. The workflows refer to them by name, so the names must match exactly.

   | Name | Type | Values |
   |---|---|---|
   | `RDS loans` | Postgres | host from the stack output `DatabaseEndpoint`, database `loans`, user `loan_admin`, password from SSM `/clickpe/dev/db/password`, SSL on |
   | `Gemini API key` | Header Auth | header `x-goog-api-key`, value your Gemini key |
   | `AWS SES` | AWS | access key with `ses:SendEmail` and `ses:SendRawEmail`, region `ap-southeast-2` |

6. Verify the SES identities. The account is in the SES sandbox, so the sender and every recipient must be verified. We used one Gmail address plus its `+one` and `+two` aliases, and clicked each verification link.
7. Import the workflows from `n8n/workflows/` in the order C, B, A, S, E. Open the two *Run Workflow* nodes in A and S and pick workflow B, and in B pick workflow C. In each workflow's Settings tab, set *Error workflow* to E. Publish in the same order, C, B, A, S, E, because n8n will not publish a workflow whose sub-workflow is unpublished, and importing over a published workflow deactivates it.
8. Open the UI (stack output `UiUrl`) and upload a CSV. `make demo-csv SEED=3 ROWS=8000` makes a fresh one. Run workflow A once from n8n, then watch the batch move through `ingested → matching → matched → notified`.

The workflow JSON is generated from tested code, and `make workflows` rewrites `n8n/workflows/*.json`. Credentials and instance ids are never committed.

## 3. Design decisions

### The Optimization Treasure Hunt
Once products are typed rules, matching can be made very cheap. A naive matcher checks every user against every product. This one does the following instead.

1. Workflow A compiles each page into typed criteria (income, CIBIL score, age, employment, rate range, fees) once, when the product changes.
2. Every threshold that any product uses becomes a breakpoint, so a user reduces to four bucket ids plus an employment type. Many users share the same combination, which we call a class.
3. Each product variant is one bit. A class's eligibility mask is the AND of four precomputed lookups, with no join.
4. The new mask is compared with the previous one (XOR), so users whose result has not changed cost nothing.
5. Offers are ranked once per class. Each user's own EMI, APR (including 18% GST on the processing fee) and maximum amount are then written in a single `INSERT … SELECT`.
6. LLMs are used only on the product side, where there are a handful of lender pages, and never on the user side (see "Our approach" above).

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

The eligibility decision itself takes under 0.7 s for 109k users. Most of the time goes into writing 160k personalised rows. A product change recomputes only the affected classes: in the unit test, 203 users lost eligibility and 431 were rewritten, because classes whose offers were re-ranked are rewritten as well.

`brute_force_matches()` is a slow reference implementation that is easy to check by eye, and the tests require the bitmask result to equal it exactly.

### Ingestion
The browser uploads the CSV straight to S3 with a presigned POST, so the Lambda never handles the file. The S3 event goes to an SQS queue with a dead-letter queue, and the queue triggers the ingest Lambda.

Each file's `sha256` is stored, so uploading the same file again reports a duplicate. A batch moves through `pending → processing → ingested → matching → matched → notified | failed` only by conditional `UPDATE`s.

Rows stream through `COPY` into a temporary stage table. Bad rows go to `ingest_errors` with a reason, and the rest are upserted into `users` in one statement.

The webhook to n8n is signed with `HMAC-SHA256` over `"<timestamp>." + compact sorted JSON` and is valid for 5 minutes. A request with a bad signature goes to an *Ignored* branch and runs nothing.

### Crawling
The crawler honours robots.txt, fetches each source at most once per run and skips pages whose content hash is unchanged. It extracts criteria with regex first, then embeddings, then Gemini for whatever remains, and checks every value Gemini returns against the page (quote, range and candidate list). When the main model returns a 429, the lite model answers.

Every field keeps its source quote, and a lender's own page outranks an aggregator. Each product has `salaried` and `self_employed` variants, each with a stable bit index from 0 to 63 and a version number.

### Notifications
Five users, one for each email variant (`nbfc_only`, `high_income`, `unlock`, `rich`, `mixed`), are emailed at verified test inboxes. The addresses in the CSV are never emailed, and everyone else's matches are recorded as `dry_run`.

The emails come from templates with escaped values. Each one has offer cards in the style of a Key Fact Statement (KFS), an unlock tip such as "+20 CIBIL unlocks 3 lenders", and a footer saying the offers are pre-qualification only. A second run finds nobody left to notify and never calls SES.

### Security and privacy
RDS and the Lambdas sit in private subnets with no NAT gateway, and reach S3 through a free gateway endpoint. RDS accepts connections on 5432 only from the Lambda and n8n security groups, and the n8n UI is reachable only through an SSM port-forward.

Secrets are SSM SecureStrings and none are in the repo. Error alerts contain only the workflow name, the node and a message cut to 500 characters. A CloudFormation stack policy forbids replacing or deleting the database and the n8n instance.

### Trade-offs
- n8n 2.x blocks `$env` in Code nodes, so the webhook secret is copied into an `app_config` table. It sits inside the same trust boundary as the database credentials.
- Without a NAT gateway the bill stays low, but Lambdas cannot call external APIs. That work runs in n8n instead.
- All Lambdas share one role, because Serverless v4 has no built-in per-function roles. The role is scoped to `uploads/*` and VPC networking.
- The UI has no authentication, since it is a demo surface. Upload size and request rates are limited.
- The emails are HTML only, because the SES node has a single body field.

## 4. Testing, cost and troubleshooting

### Testing
`make test` runs about 140 Python tests against a real Postgres 16 and 84 JS tests. They cover the schema, crawl functions, matching, notification bookkeeping, the sweep and error handlers, the stack safety guards, the Lambdas, the UI helpers and the shape of every generated workflow. The most important test checks that bitmask matching equals the brute-force reference.

### Cost (ap-southeast-2, list prices)
| Item | Running 24/7 | Stopped when idle |
|---|---|---|
| RDS `db.t4g.micro` + 20 GB | about $21/month | storage only |
| EC2 `t4g.small` + EBS + IPv4 | about $21/month | EBS and IPv4 only |
| Lambda, SQS, S3, CloudFront, SSM, logs | cents | cents |
| **Total** | **about $42/month** | **about $17/month** |

The three-day assignment window costs roughly $4 to $5. Stop RDS and EC2 when they are not in use. After submission, `npx serverless remove --stage dev` deletes the stack and keeps a final RDS snapshot.

### Troubleshooting
- If AWS sign-in fails or you see `ExpiredToken`, check the system clock. A few hours of clock skew is enough to break sign-in.
- If a workflow is inactive after an import, that is because importing over a published workflow deactivates it. Publish again in the order C, B, A, S, E.
- If n8n says a sub-workflow is not published, publish the called workflow first.
- If a Lambda environment change does not take effect, note that `serverless deploy function` does not apply environment changes. Run `make deploy`.
- If a call that used to work suddenly returns Access Denied, check whether a spend limit has paused the project (AWS Settings > Billing).
- If no emails arrive, the sender or the recipient is probably not verified in SES. Also check the spam folder: mail sent through SES from a Gmail address often lands there.

### Limits and future work
Only a handful of lenders are crawled, and the rates are estimates, not offers. The email sample is five users by design. Next steps we would take: authentication on the UI, per-function IAM roles, a plain-text email part, a verified sending domain with DKIM, and tracking true APR across lenders over time.

## 5. Demo script (about 8 minutes)
1. Architecture (1 min): walk through the diagram above.
2. Upload (1 min): run `make demo-csv`, upload the file in the UI and watch the batch status change.
3. Workflow A (2 min): show the ladder on the canvas, a run where unchanged pages are skipped, and a Gemini fallback.
4. Workflow B (2 min): show the `match_runs` numbers, with 289 classes instead of 872,224 pair checks, 0 LLM calls, and a rerun that rewrites nothing.
5. Workflow C (1 min): open the five different emails in the inbox, then the funnel panel in the UI.
6. Resilience (1 min): show workflow S catching a missed webhook and workflow E sending an alert, then the cost table and the privacy choices.
