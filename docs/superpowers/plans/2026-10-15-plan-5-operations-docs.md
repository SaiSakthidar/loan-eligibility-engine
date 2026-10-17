# Plan 5: Operations, UI and Documentation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline). Steps use checkbox (`- [ ]`) syntax.

**Goal:** Finish the system: recovery (Workflow S) and alerting (Workflow E), the EC2 start/stop schedule, a UI that shows the matching funnel, readable canvases (sticky notes), and the documentation deliverables (README with architecture diagram, setup, design decisions).

**Spec:** `/home/sksai/Desktop/ClickPe/plan.md` §5 (Workflows S and E), §8 (cost), §10 (demo plan).

## Global Constraints
- Same as Plans 1–4: Serverless-only IaC; ap-southeast-2; no commit trailers; few milestone commits; lint deferred; no push unless asked.
- **The scheduler ships DISABLED by default** (`--param="schedulerState=ENABLED"` turns it on) so it can never cut off a working session.
- **Alerts go only to the verified test inbox** and never contain row data or secrets (workflow name, node, truncated message).
- **Every new SQL function takes one `jsonb` argument.**
- **Import order for n8n** (documented in the README): C, then B, then A, S, E, because n8n refuses to publish a workflow whose sub-workflow is unpublished, and importing over a published workflow deactivates it.

## Review Focus
1. Sweep must not race the ingest Lambda's own webhook: a batch is a candidate only after a 2-minute grace period. *Pinned: Task 1.*
2. A failure message must be truncated and must not leak row data into an email. *Pinned: Task 1.*
3. The scheduler must default to DISABLED. *Pinned: Task 3.*

---

### Task 1: Workflows S (startup sweep) and E (error handler)

**Files:**
- Create: `db/migrations/013_ops.sql`, `tests/db/test_ops.py`, `n8n/src/workflow-s.mjs`, `n8n/src/workflow-e.mjs`, `tests/n8n/workflow-se.test.mjs`
- Modify: `n8n/src/workflow-b.mjs` (the A-trigger input honours `mode`/`batch_id`), `n8n/src/workflow-{a,b,c}.mjs` (settings.errorWorkflow), `scripts/build_workflows.mjs` (build S and E; `--which s|e`), `tests/n8n/workflow-b.test.mjs`

**Interfaces:**
- SQL: `sweep_candidates(p jsonb) → {"batches": [uuid, ...]}` (batches `ingested` with no webhook sent for ≥ 2 min, or `matching` for ≥ 15 min); `record_workflow_error(p jsonb) → {"id": n}` storing `{workflow, execution_id, node, message}` in `workflow_errors` (message truncated to 500 characters).
- S: triggers **Instance started**, **Every 15 minutes**, **Run now** → Find stuck batches → one item per batch → Execute Workflow B (mode `each`, `{mode: "user_delta", batch_id}`).
- E: **Error Trigger** → Describe failure (Code) → Log failure (Postgres) → Send alert (SES).
- Deploy builds bind `workflowS`, `workflowE`; A, B, C, S get `settings.errorWorkflow = ids.workflowE` when it is set.

- [ ] **Step 1: Write the failing tests** (SQL candidates and grace period; truncation; generator graphs; E's Code node output; B honouring `mode`/`batch_id` from S).
- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement** the migration and the two generators; wire the build script.
- [ ] **Step 4: Run all suites green.**

---

### Task 2: Funnel in the status API and UI, and demo CSVs

**Files:**
- Modify: `src/handlers/status.py`, `tests/handlers/test_status.py`, `ui/app.js`, `ui/index.html`, `tests/ui/render.test.mjs`, `Makefile` (`demo-csv`, `demo-reset`)
- Create: `scripts/demo_csv.py` is not needed: `make demo-csv` calls `scripts/synth.py` with a seed and row count.

**Interfaces:**
- `GET /status/{batch_id}` adds `matching` (`{classes, products, naive_pairs, class_pairs, mask_ops, users_in_scope, users_changed, matches_written, llm_calls, ms}` of the batch's latest finished run, or `null`) and `notified` (`{emailed_users, dry_run_matches}` for that batch's users).
- UI shows a "Matching" panel (classes, pairs avoided, LLM calls, time) and a "Notified" line, drawn with `textContent`.
- `make demo-csv SEED=2 ROWS=5000` writes `synthetic/demo_2.csv`; `make demo-reset` resets notification state through a signed no-op is **not** needed: it prints the one-line SQL via the scratch workflow instead (documented).

- [ ] **Step 1: Write failing tests** (status includes `matching`/`notified` for a matched batch and nulls before matching; UI renders the panel and escapes server text).
- [ ] **Step 2: Implement; run suites.**

---

### Task 3: EC2 start/stop schedule

**Files:**
- Create: `resources/scheduler.yml`
- Modify: `serverless.yml` (include the file; `custom.schedulerState`), `tests/infra/test_templates.py`, `resources/outputs.yml`

**Interfaces:**
- `AWS::Scheduler::Schedule` start at 08:00 and stop at 23:00 Asia/Kolkata, targeting `arn:aws:scheduler:::aws-sdk:ec2:startInstances` / `stopInstances` with `{"InstanceIds": ["<n8n instance>"]}`; role limited to those two actions on that instance. State defaults to `DISABLED`.

- [ ] **Step 1: Write failing infra tests** (state defaults to DISABLED; schedules use the Kolkata timezone; the role cannot do anything but start/stop).
- [ ] **Step 2: Implement; run suites.**

---

### Task 4: Sticky notes on the canvases

**Files:**
- Modify: `n8n/src/workflow-{a,b,c,s,e}.mjs`, `tests/n8n/build.test.mjs`

**Interfaces:**
- Each workflow gets 2–4 `n8n-nodes-base.stickyNote` nodes (stage labels such as "1 · Politeness", "2 · The ladder: regex → embeddings → Gemini", "Per-user diff: only changed users are rewritten", "SES sandbox: 1 email per second").
- Notes carry no secrets and do not participate in connections.

- [ ] **Step 1: Write the failing test** (each workflow has ≥ 2 sticky notes with non-empty content and none is connected).
- [ ] **Step 2: Implement; run suites.**

---

### Task 5: README and documentation

**Files:**
- Create: `README.md`
- Modify: `plan.md` (status), `.gitignore` if needed

**README sections (all required by the brief):**
1. **Overview and architecture diagram** (Mermaid, rendered by GitHub): upload → S3 → SQS → ingest → RDS → webhook → n8n (A, B, C, S, E) → SES; the VPC boundary; EventBridge Scheduler.
2. **Setup and deployment:** prerequisites; AWS sign-in; `make secrets`; `make deploy`; `make migrate`; start n8n (SSM tunnel); create the three credentials in n8n (**RDS loans** Postgres, **Gemini API key** Header Auth `x-goog-api-key`, **AWS SES**); verify SES identities; import the five workflow JSONs in the documented order and pick sub-workflows in the two "Run Workflow" nodes; publish order; the optional deploy-build tooling; running the demo.
3. **Design decisions:** the Optimization Treasure Hunt (with the measured numbers), ingestion design, crawling strategy (ladder, provenance, politeness), notification design, security and privacy, trade-offs (webhook secret in RDS, no NAT, CloudFront UI, stack policy).
4. **Testing** (what is covered; the brute-force equality guarantee), **cost** (measured table), **troubleshooting** (clock skew, deactivation on import, sub-workflow publish order), **limits and future work**, **demo script** (the video outline).

- [ ] **Step 1: Write the README with real numbers from `plan.md`'s live-results boxes.**
- [ ] **Step 2: Check every command and path in it exists** (a script greps the Makefile targets and file paths the README mentions).

---

### Task 6: Live verification and the single commit

> **Stop and ask before Step 1:** it deploys a stack update (scheduler resources, disabled), applies migration 013, redeploys the status Lambda and the UI, and imports S and E into n8n.

- [ ] **Step 1:** `make deploy`, `make migrate`, `make ui-deploy`; confirm the scheduler resources exist with `State: DISABLED`.
- [ ] **Step 2:** Import C, B, A, S, E (deploy builds); publish in order; confirm all five are active.
- [ ] **Step 3: Prove S live:** make one batch look un-notified-by-webhook (`webhook_sent_at = NULL`, `status = 'ingested'`, `updated_at` older than 2 minutes) and run S: it re-matches that batch through B.
- [ ] **Step 4: Prove E live:** run E manually (Error Trigger sample data): one alert email arrives and one `workflow_errors` row exists.
- [ ] **Step 5: Check the UI** shows the Matching panel for a batch.
- [ ] **Step 6:** Record results in `plan.md`, update the ledger, one commit (no push).
