# Plan 4: Workflow C (notifications via SES) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline). Steps use checkbox (`- [ ]`) syntax.

**Goal:** After matching, email a **representative sample** of 5 users (one per email variant) to the test inboxes through the n8n **AWS SES node**, with an explainable, KFS-style email; everyone else is recorded as a `dry_run`. Unlock paths ("raise your CIBIL by 20 to unlock 2 more lenders") are computed here.

**Architecture:** SQL picks the sample, builds each recipient's data and computes unlock tips; a tested JS library renders the email (deterministic, **no LLM**); n8n loops over the sample, sends via SES with a 1 s wait (sandbox limit), records each send, then marks everyone else `dry_run` and the batch `notified`. B hands off to C through an Execute Workflow node.

**Spec:** `/home/sksai/Desktop/ClickPe/plan.md` §5 Workflow C, §7 (domain features).

## Global Constraints
- **CSV addresses are never emailed.** Real sends go only to the configured test inboxes, round-robin; the original address appears in the email body for transparency.
- **SES sandbox:** 200 emails/day, 1/second, verified recipients only. Sample size is 5; Wait 1 s between sends.
- **No LLM** anywhere in notification. Templates are deterministic.
- **Everything interpolated into HTML is escaped** (names come from the CSV; notes come from crawled web pages).
- **Idempotent:** a match with `notified_at` set is never emailed again; a second run with nothing unnotified sends nothing.
- **A failed send stops the workflow before dry-run marking**, so unsent users stay unnotified and are retried next run.
- **No commit trailers; few milestone commits.**

## Review Focus
1. A crawled note containing HTML (`<script>`, `<img onerror>`) or a name with `<` must not appear unescaped in the email. *Pinned: Task 2.*
2. Re-running C after everyone is notified sends zero emails. *Pinned: Task 1.*
3. A user with offers but no unlock tip, or a variant with no candidate user, must not break the sample. *Pinned: Tasks 1–2.*

---

### Task 1: SQL: unlock tips, sample picking, notification bookkeeping

**Files:**
- Create: `db/migrations/011_notifications.sql`, `tests/db/test_notifications.py`

**Interfaces:**
- Consumes: Plan 3's `matches`, `matching_products`, `user_segment`, the `world` test fixture and helpers.
- Produces (each `(p jsonb) → jsonb` unless noted): `unlock_tip(text) → jsonb`, `pick_notification_sample`, `record_notification`, `complete_notifications`, `reset_notifications()`.
- Sample recipient shape: `{user_id, name, email, variant, segment, offers:[{lender, lender_type, roles, est_rate, apr, ref_amount, emi, tenure_months, max_loan, confidence, reasons}], tip, notes:[...]}`; `tip` is `{dim, target, delta, n, lenders:[...]}` or null.

- [ ] **Step 1: Write the failing tests**

`tests/db/test_notifications.py`:
```python
from tests.db.test_matching import BATCH, add_product, add_users, call, run_pipeline, world  # noqa: F401 (world is a fixture)


def tip(world, uid):
    return world.execute("SELECT unlock_tip(%s)", (uid,)).fetchone()[0]


def test_unlock_tip_picks_the_change_that_unlocks_most_lenders(world):
    add_product(world, 0, lender="HDFC Bank", credit=720)
    add_product(world, 1, lender="ICICI Bank", credit=750)
    add_product(world, 2, lender="Axis Bank", income=90000, credit=700)
    add_users(world, [("a", 80000, 705, "salaried", 30), ("far", 80000, 600, "salaried", 30), ("self", 80000, 760, "self_employed", 30)])
    t = tip(world, "a")                       # +45 credit unlocks HDFC and ICICI; +10,000 income unlocks only Axis
    assert (t["dim"], t["target"], t["delta"], t["n"]) == ("credit", 750, 45, 2)
    assert t["lenders"] == ["HDFC Bank", "ICICI Bank"]
    far = tip(world, "far")                   # credit gap of 150 is not a realistic tip; income gap 10,000 for Axis needs credit too
    assert far is None
    assert tip(world, "self") is None         # wrong employment segment: nothing is one step away
    assert tip(world, "nobody") is None


def test_unlock_tip_can_suggest_income(world):
    add_product(world, 0, lender="Axis Bank", income=90000, credit=700)
    add_users(world, [("a", 80000, 720, "salaried", 30)])
    t = tip(world, "a")
    assert (t["dim"], t["target"], t["delta"], t["n"]) == ("income", 90000, 10000, 1)


def seeded_world(world):
    add_product(world, 0, lender="HDFC Bank", income=25000, credit=700, rate=(9.0, 15.0))   # bank: cheapest
    add_product(world, 1, lender="ICICI Bank", credit=700)                              # bank
    add_product(world, 2, lender="Axis Bank", rate=(12.0, 20.0))                        # bank: no credit floor → "most likely"
    add_product(world, 3, lender="IIFL Finance", segment="self_employed", credit=650)   # nbfc, self-employed
    add_product(world, 4, lender="Poonawalla Fincorp", credit=800)                      # nbfc: a near miss for 790
    add_users(world, [("s1", 90000, 750, "salaried", 30), ("s2", 60000, 790, "salaried", 35), ("s3", 70000, 760, "salaried", 40),
                      ("e1", 50000, 700, "self_employed", 35), ("b1", 400000, 780, "salaried", 45), ("x1", 90000, 800, "unemployed", 30)])
    run_pipeline(world)


def test_sample_has_one_user_per_variant_and_complete_data(world):
    seeded_world(world)
    out = call(world, "pick_notification_sample", {"sample_size": 5})["recipients"]
    assert len(out) == 5 and len({r["user_id"] for r in out}) == 5
    by_variant = {r["variant"]: r for r in out}
    assert set(by_variant) == {"rich", "unlock", "nbfc_only", "high_income", "mixed"}
    assert by_variant["unlock"]["tip"] is not None
    assert by_variant["nbfc_only"]["segment"] == "self_employed" and {o["lender_type"] for o in by_variant["nbfc_only"]["offers"]} == {"nbfc"}
    assert by_variant["high_income"]["user_id"] == "b1"
    assert all(r["offers"] and r["name"] and r["email"] for r in out)
    assert all(o["est_rate"] and o["emi"] and o["roles"] for r in out for o in r["offers"])


def test_bookkeeping_and_idempotency(world):  # Review Focus #2
    seeded_world(world)
    sample = call(world, "pick_notification_sample", {"sample_size": 5})["recipients"]
    first = sample[0]["user_id"]
    assert call(world, "record_notification", {"user_id": first, "message_id": "msg-1"}) == {"updated": len(sample[0]["offers"])}
    done = call(world, "complete_notifications", {})
    assert done["sent"] == 1 and done["dry_run"] > 0 and done["batches_notified"] == 1       # sent = users emailed, not match rows
    assert world.execute("SELECT notify_channel, ses_message_id FROM matches WHERE user_id=%s LIMIT 1", (first,)).fetchone() == ("ses", "msg-1")
    assert world.execute("SELECT count(*) FROM matches WHERE notified_at IS NULL").fetchone() == (0,)
    assert call(world, "pick_notification_sample", {"sample_size": 5})["recipients"] == []      # nothing left to send
    assert call(world, "complete_notifications", {}) == {"sent": done["sent"], "dry_run": 0, "batches_notified": 0}


def test_small_world_does_not_break_the_sample(world):  # Review Focus #3
    add_product(world, 0, lender="HDFC Bank", credit=700)
    add_users(world, [("only", 90000, 750, "salaried", 30)])
    run_pipeline(world)
    out = call(world, "pick_notification_sample", {"sample_size": 5})["recipients"]
    assert [r["user_id"] for r in out] == ["only"] and out[0]["tip"] is None
    assert call(world, "reset_notifications", {}) == {"reset": 0}
```

- [ ] **Step 2: Run to see it fail**

Run: `export DOCKER_CONTEXT=default && make test`
Expected: FAIL with `UndefinedFunction: unlock_tip`.

- [ ] **Step 3: Write the migration**

`db/migrations/011_notifications.sql`:
```sql
-- The smallest realistic change that would unlock the most lenders for one user (credit +1..80, or income up to +50%).
CREATE FUNCTION unlock_tip(p_user text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE usr users; best jsonb;
BEGIN
  SELECT * INTO usr FROM users WHERE user_id = p_user;
  IF NOT FOUND THEN RETURN NULL; END IF;
  WITH prod AS (
    SELECT mp.product_id, l.canonical_name AS lender, mp.min_income, mp.credit_min,
           (user_segment(usr.employment_status) = mp.segment) AS seg_ok,
           ((mp.age_min IS NULL OR usr.age >= mp.age_min) AND usr.age <= mp.age_max_eff) AS age_ok,
           (mp.min_income IS NULL OR usr.monthly_income >= mp.min_income) AS inc_ok,
           (mp.credit_min IS NULL OR usr.credit_score >= mp.credit_min) AS cred_ok
      FROM matching_products mp
      JOIN loan_products lp ON lp.product_id = mp.product_id
      JOIN lenders l ON l.lender_id = lp.lender_id
  ), credit_c AS (
    SELECT 'credit'::text AS dim, t.credit_min::numeric AS target, (t.credit_min - usr.credit_score)::numeric AS delta,
           (SELECT jsonb_agg(DISTINCT x.lender) FROM prod x
             WHERE x.seg_ok AND x.age_ok AND x.inc_ok AND NOT x.cred_ok AND x.credit_min <= t.credit_min) AS lenders
      FROM (SELECT DISTINCT credit_min FROM prod WHERE seg_ok AND age_ok AND inc_ok AND NOT cred_ok) t
     WHERE t.credit_min - usr.credit_score BETWEEN 1 AND 80
  ), income_c AS (
    SELECT 'income'::text, t.min_income::numeric, (t.min_income - usr.monthly_income)::numeric,
           (SELECT jsonb_agg(DISTINCT x.lender) FROM prod x
             WHERE x.seg_ok AND x.age_ok AND x.cred_ok AND NOT x.inc_ok AND x.min_income <= t.min_income)
      FROM (SELECT DISTINCT min_income FROM prod WHERE seg_ok AND age_ok AND cred_ok AND NOT inc_ok) t
     WHERE t.min_income - usr.monthly_income > 0 AND t.min_income - usr.monthly_income <= usr.monthly_income * 0.5
  ), cands AS (SELECT * FROM credit_c UNION ALL SELECT * FROM income_c)
  SELECT jsonb_build_object('dim', dim, 'target', target, 'delta', delta, 'n', jsonb_array_length(lenders), 'lenders', lenders)
    INTO best FROM cands
   ORDER BY jsonb_array_length(lenders) DESC,
            delta / CASE dim WHEN 'credit' THEN 100 ELSE greatest(usr.monthly_income, 1) END
   LIMIT 1;
  RETURN best;
END $$;

CREATE FUNCTION pick_notification_sample(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  n int := coalesce((p->>'sample_size')::int, 5);
  variants text[] := ARRAY['nbfc_only', 'high_income', 'unlock', 'rich', 'mixed'];   -- most specific first: a user fits many variants and the first claims them
  picked text[] := '{}'; labels text[] := '{}'; v text; uid text; i int; result jsonb;
BEGIN
  FOR i IN 1 .. (array_length(variants, 1) + n) LOOP          -- first pass: one per variant; then fill with 'mixed'
    EXIT WHEN coalesce(array_length(picked, 1), 0) >= n;
    v := CASE WHEN i <= array_length(variants, 1) THEN variants[i] ELSE 'mixed' END;
    uid := NULL;
    WITH cand AS (
      SELECT m.user_id, count(*) AS offers, bool_and(l.type = 'nbfc') AS nbfc_only
        FROM matches m JOIN loan_products lp ON lp.product_id = m.product_id JOIN lenders l ON l.lender_id = lp.lender_id
       WHERE m.notified_at IS NULL GROUP BY m.user_id)
    SELECT c.user_id INTO uid FROM cand c JOIN users u ON u.user_id = c.user_id
     WHERE NOT (c.user_id = ANY (picked))
       AND CASE v WHEN 'rich'      THEN u.employment_status = 'salaried' AND c.offers >= 2   -- offers = distinct role winners (1-3)
                  WHEN 'unlock'    THEN c.user_id IN (SELECT user_id FROM cand ORDER BY user_id LIMIT 500) AND unlock_tip(c.user_id) IS NOT NULL
                  WHEN 'nbfc_only' THEN c.nbfc_only AND u.employment_status IN ('self_employed', 'business')
                  ELSE true END
     ORDER BY CASE v WHEN 'high_income' THEN -u.monthly_income WHEN 'rich' THEN -c.offers::numeric ELSE 0 END, c.user_id
     LIMIT 1;
    IF uid IS NOT NULL THEN picked := picked || uid; labels := labels || v; END IF;
  END LOOP;

  SELECT coalesce(jsonb_agg(r.j ORDER BY r.ord), '[]') INTO result FROM (
    SELECT s.ord, jsonb_build_object(
      'user_id', u.user_id, 'name', u.name, 'email', u.email, 'variant', labels[s.ord],
      'segment', user_segment(u.employment_status),
      'offers', (SELECT jsonb_agg(jsonb_build_object('lender', l.canonical_name, 'lender_type', l.type, 'roles', m.roles,
                   'est_rate', m.est_rate, 'apr', m.apr, 'ref_amount', m.ref_amount, 'emi', m.emi, 'tenure_months', m.tenure_months,
                   'max_loan', m.max_loan, 'confidence', m.confidence, 'reasons', m.reasons) ORDER BY m.apr, l.canonical_name)
                   FROM matches m JOIN loan_products lp ON lp.product_id = m.product_id JOIN lenders l ON l.lender_id = lp.lender_id
                  WHERE m.user_id = u.user_id AND m.notified_at IS NULL),
      'tip', unlock_tip(u.user_id),
      'notes', (SELECT coalesce(jsonb_agg(x.note ORDER BY x.note), '[]') FROM (
                  SELECT DISTINCT left(nt, 180) AS note
                    FROM matches m JOIN loan_products lp ON lp.product_id = m.product_id, jsonb_array_elements_text(lp.notes) nt
                   WHERE m.user_id = u.user_id AND m.notified_at IS NULL ORDER BY 1 LIMIT 4) x)) AS j
      FROM unnest(picked) WITH ORDINALITY AS s(uid, ord) JOIN users u ON u.user_id = s.uid) r;
  RETURN jsonb_build_object('recipients', result);
END $$;

CREATE FUNCTION record_notification(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c int;
BEGIN
  UPDATE matches SET notified_at = now(), notify_channel = 'ses', ses_message_id = p->>'message_id'
   WHERE user_id = p->>'user_id' AND notified_at IS NULL;
  GET DIAGNOSTICS c = ROW_COUNT;
  RETURN jsonb_build_object('updated', c);
END $$;

-- Everyone not emailed is recorded as a dry run; batches that were matched are now notified. Safe to run repeatedly.
CREATE FUNCTION complete_notifications(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE dry int; bn int; sent int;
BEGIN
  UPDATE matches SET notified_at = now(), notify_channel = 'dry_run' WHERE notified_at IS NULL;
  GET DIAGNOSTICS dry = ROW_COUNT;
  UPDATE upload_batches SET status = 'notified', updated_at = now() WHERE status = 'matched';
  GET DIAGNOSTICS bn = ROW_COUNT;
  SELECT count(*) INTO sent FROM matches WHERE notify_channel = 'ses';
  RETURN jsonb_build_object('sent', sent, 'dry_run', dry, 'batches_notified', bn);
END $$;

-- Demo helper: make everything look un-notified again so the pipeline can be shown from the matching stage.
CREATE FUNCTION reset_notifications(p jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c int;
BEGIN
  UPDATE matches SET notified_at = NULL, notify_channel = NULL, ses_message_id = NULL WHERE notified_at IS NOT NULL;
  GET DIAGNOSTICS c = ROW_COUNT;
  UPDATE upload_batches SET status = 'matched', updated_at = now() WHERE status = 'notified';
  RETURN jsonb_build_object('reset', c);
END $$;
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `make test`
Expected: all pass. If `test_sample_has_one_user_per_variant` picks the same user twice or misses a variant, debug the CASE conditions rather than loosening the assertions.

---

### Task 2: The email renderer

**Files:**
- Create: `n8n/lib/email.js`, `tests/n8n/email.test.mjs`

**Interfaces:**
- Produces: `renderEmail(recipient, { to, demo }) → { subject, html, text }`, `inr(n) → "₹17,50,000"`, `esc(s)`.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/email.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { renderEmail, inr, esc } = lib("email");
const offer = (over = {}) => ({ lender: "HDFC Bank", lender_type: "bank", roles: ["cheapest"], est_rate: 11.5, apr: 12.1, ref_amount: 500000,
  emi: 11000, tenure_months: 60, max_loan: 1750000, confidence: "strong", reasons: { income: "income 87000 vs minimum 25000" }, ...over });
const person = (over = {}) => ({ user_id: "u1", name: "Dhruv Iyengar", email: "dhruv@example.com", variant: "rich", segment: "salaried",
  offers: [offer()], tip: null, notes: ["At least 2 years of employment"], ...over });

test("Indian number grouping", () => {
  assert.equal(inr(1750000), "₹17,50,000");
  assert.equal(inr(125000), "₹1,25,000");
  assert.equal(inr(999), "₹999");
  assert.equal(inr(500000.4), "₹5,00,000");
});

test("escaping covers the five HTML metacharacters", () => {
  assert.equal(esc(`<a href="x">&'</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
});

test("a normal email shows offer figures, reasons, notes, the soft-check footer and demo routing", () => {
  const out = renderEmail(person(), { to: "inbox+one@gmail.com", demo: true });
  assert.match(out.subject, /^Dhruv, /);
  for (const needle of ["HDFC Bank", "11.5%", "12.1%", "₹11,000", "₹17,50,000", "60 months", "income 87000 vs minimum 25000",
                        "At least 2 years of employment", "No credit enquiry has been made", "Lowest cost", "Strong match",
                        "dhruv@example.com"]) {
    assert.ok(out.html.includes(needle), `html missing: ${needle}`);
    if (needle !== "Lowest cost" && needle !== "Strong match") assert.ok(out.text.includes(needle), `text missing: ${needle}`);
  }
  assert.ok(out.html.startsWith("<!doctype html>"));
});

test("crawled notes and CSV names cannot inject HTML (Review Focus #1)", () => {
  const out = renderEmail(person({ name: "<img src=x onerror=alert(1)>", notes: ["<script>alert(1)</script>", `"><svg onload=1>`] }), { to: "i@e.com" });
  assert.ok(!/<script|<img|<svg/.test(out.html), "raw tag leaked into html");
  assert.ok(out.html.includes("&lt;script&gt;"));
});

test("likely matches say the criteria were inferred; the unlock tip names lenders and the change", () => {
  const out = renderEmail(person({ offers: [offer({ confidence: "likely", roles: ["most_likely", "largest"] })],
    tip: { dim: "credit", target: 750, delta: 45, n: 2, lenders: ["ICICI Bank", "Axis Bank"] } }), { to: "i@e.com" });
  assert.match(out.html, /Likely match/);
  assert.match(out.html, /Best chance of approval/);
  assert.match(out.html, /Highest amount/);
  assert.match(out.text, /Raise your credit score by 45 points to 750 to unlock 2 more lenders: ICICI Bank, Axis Bank/);
  const income = renderEmail(person({ tip: { dim: "income", target: 90000, delta: 10000, n: 1, lenders: ["Axis Bank"] } }), { to: "i@e.com" });
  assert.match(income.text, /Raising your monthly income by ₹10,000 to ₹90,000 would unlock 1 more lender: Axis Bank/);
});

test("missing optional pieces do not break the email (Review Focus #3)", () => {
  const out = renderEmail({ name: null, email: "x@y.z", offers: [], tip: null, notes: [] }, { to: "i@e.com" });
  assert.match(out.subject, /^Hello, /);
  assert.ok(out.html.includes("No credit enquiry has been made"));
  assert.ok(!out.html.includes("undefined") && !out.html.includes("null"));
});

test("library only needs plain JS (n8n's sandbox has no Intl-dependent formatting or URL)", () => {
  const src = lib("email").renderEmail.toString() + lib("email").inr.toString();
  assert.ok(!/toLocaleString|Intl\.|new URL/.test(src));
});
```

- [ ] **Step 2: Run to see it fail**

Run: `node --test tests/n8n/email.test.mjs`
Expected: FAIL with `Cannot find module '../../n8n/lib/email.js'`.

- [ ] **Step 3: Implement**

`n8n/lib/email.js`:
```js
// Deterministic, escaped email rendering. No LLM, no Intl/URL (n8n's Code sandbox is minimal).
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function inr(n) {
  const s = String(Math.round(Number(n)));
  if (s.length <= 3) return "₹" + s;
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return "₹" + rest + "," + s.slice(-3);
}

const ROLE = { cheapest: "Lowest cost", most_likely: "Best chance of approval", largest: "Highest amount" };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function tipLine(tip) {
  if (!tip) return "";
  const names = (tip.lenders || []).join(", ");
  const more = `${plural(tip.n, "more lender")}: ${names}`;
  return tip.dim === "credit"
    ? `Raise your credit score by ${Math.round(tip.delta)} points to ${Math.round(tip.target)} to unlock ${more}.`
    : `Raising your monthly income by ${inr(tip.delta)} to ${inr(tip.target)} would unlock ${more}.`;
}

function renderEmail(r, { to, demo = false } = {}) {
  const first = String(r.name || "").trim().split(/\s+/)[0] || "";
  const offers = r.offers || [], notes = (r.notes || []).slice(0, 4), tip = tipLine(r.tip);
  const subject = `${first || "Hello"}, ${offers.length ? `you may qualify for ${plural(offers.length, "personal loan offer")}` : "an update on personal loan options"}`;
  const disclaimer = "This is a pre-qualification estimate, not an offer of credit. No credit enquiry has been made. "
    + "Applying to many lenders can lower your CIBIL score, so apply to one or two.";
  const routing = demo && r.email ? `Demo routing: this email was addressed to ${r.email} but delivered to the test inbox ${to}.` : "";

  const card = (o) => {
    const badges = (o.roles || []).map((x) => ROLE[x]).filter(Boolean);
    const conf = o.confidence === "strong" ? "Strong match" : "Likely match (criteria inferred from the lender's page)";
    const why = Object.values(o.reasons || {}).map((x) => `<li>${esc(x)}</li>`).join("");
    return `<div style="border:1px solid #e5e7eb;border-radius:10px;padding:14px;margin:12px 0">
<div style="font-size:17px;font-weight:600">${esc(o.lender)} ${badges.map((b) => `<span style="background:#dbeafe;border-radius:99px;padding:2px 8px;font-size:12px;margin-left:6px">${esc(b)}</span>`).join("")}</div>
<table style="margin-top:8px;border-collapse:collapse"><tr><td style="padding:2px 14px 2px 0">Estimated rate</td><td><b>${esc(o.est_rate)}%</b> (APR ${esc(o.apr)}% incl. fees &amp; GST)</td></tr>
<tr><td style="padding:2px 14px 2px 0">EMI</td><td><b>${inr(o.emi)}</b> on ${inr(o.ref_amount)} over ${esc(o.tenure_months)} months</td></tr>
<tr><td style="padding:2px 14px 2px 0">You may be eligible for</td><td>up to <b>${inr(o.max_loan)}</b></td></tr></table>
<div style="font-size:13px;color:#4b5563;margin-top:6px">${esc(conf)}</div>${why ? `<ul style="margin:6px 0 0 18px;font-size:13px">${why}</ul>` : ""}</div>`;
  };

  const html = `<!doctype html><html><body style="font-family:system-ui,Arial,sans-serif;max-width:620px;margin:0 auto;color:#1f2937">
<h2>${esc(subject)}</h2>
${offers.length ? offers.map(card).join("") : "<p>We could not find a lender whose published criteria you meet right now.</p>"}
${tip ? `<p style="background:#ecfdf5;border-radius:8px;padding:10px"><b>Tip:</b> ${esc(tip)}</p>` : ""}
${notes.length ? `<p><b>Before you apply, keep ready:</b></p><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
<p style="font-size:12px;color:#6b7280">${esc(disclaimer)}</p>${routing ? `<p style="font-size:12px;color:#6b7280">${esc(routing)}</p>` : ""}
</body></html>`;

  const text = [subject, "",
    ...offers.map((o) => `${o.lender}: est. rate ${o.est_rate}% (APR ${o.apr}% incl. fees & GST), EMI ${inr(o.emi)} on ${inr(o.ref_amount)} over ${o.tenure_months} months, up to ${inr(o.max_loan)}. ${Object.values(o.reasons || {}).join("; ")}`),
    ...(tip ? ["", "Tip: " + tip] : []), ...(notes.length ? ["", "Before you apply, keep ready:", ...notes.map((n) => "- " + n)] : []),
    "", disclaimer, ...(routing ? [routing] : [])].join("\n");
  return { subject, html, text };
}

module.exports = { esc, inr, renderEmail };
```

- [ ] **Step 4: Run to see it pass**

Run: `node --test tests/n8n/email.test.mjs` → Expected: all pass.

(Tasks 1–2 and 3 are committed together after Task 3.)

---

### Task 3: Workflow C generator and the B → C hand-off

**Files:**
- Create: `n8n/src/workflow-c.mjs`, `tests/n8n/workflow-c.test.mjs`
- Modify: `n8n/src/workflow-b.mjs` (hand-off), `scripts/build_workflows.mjs` (build C; `--which a|b|c`)

**Interfaces:**
- Consumes: Task 1 functions, Task 2 `renderEmail`; credential names **`RDS loans`** (Postgres) and **`AWS SES`** (type `aws`).
- Produces: `workflowC({ inline, ids })` with triggers **Called by Workflow B** and **Run now**; deploy builds bind `ids.ses`, `ids.fromEmail`, `ids.inboxes`, `ids.workflowC`.

- [ ] **Step 1: Write the failing tests**

`tests/n8n/workflow-c.test.mjs`:
```js
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { workflowBObject, workflowCObject } from "../../scripts/build_workflows.mjs";

const run = (wf, name, $json, refs = {}) => {
  const node = wf.nodes.find((n) => n.name === name);
  const ctx = { $json, $input: { all: () => [{ json: $json }] }, $: (r) => ({ item: { json: refs[r] }, first: () => ({ json: refs[r] }), all: () => [{ json: refs[r] }] }) };
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${node.parameters.jsCode}})()`, ctx)));
};

test("graph integrity and politeness", () => {
  const wf = workflowCObject();
  const names = new Set(wf.nodes.map((n) => n.name)), targets = new Set();
  for (const [from, outs] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), from);
    for (const b of outs.main) for (const c of b) { assert.ok(names.has(c.node), c.node); targets.add(c.node); }
  }
  assert.deepEqual(wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger/i.test(n.type)).map((n) => n.name), []);
  const wait = wf.nodes.find((n) => n.type === "n8n-nodes-base.wait");
  assert.equal(wait.parameters.amount, 1);                                        // SES sandbox: 1 email per second
  const ses = wf.nodes.find((n) => n.type === "n8n-nodes-base.awsSes");
  assert.equal(ses.credentials.aws.name, "AWS SES");
  assert.equal(ses.onError, undefined);                                           // a failed send must stop the run (no dry-run marking)
});

test("Build emails: one item per recipient, inboxes round-robin, original address never a recipient", () => {
  const wf = workflowCObject({ fromEmail: "from@test.dev", inboxes: ["a@test.dev", "b@test.dev"] });
  const recips = [1, 2, 3].map((i) => ({ user_id: `u${i}`, name: `N${i}`, email: `n${i}@example.com`, variant: "rich", offers: [], notes: [], tip: null }));
  const settings = { Settings: { sample_size: 5, from: "from@test.dev", inboxes: ["a@test.dev", "b@test.dev"] } };   // output of the upstream node
  const items = run(wf, "Build emails", { s: { recipients: recips } }, settings);
  assert.deepEqual(items.map((i) => i.json.to), ["a@test.dev", "b@test.dev", "a@test.dev"]);
  assert.ok(items.every((i) => i.json.from === "from@test.dev" && i.json.html.includes("Demo routing") && i.json.user_id));
  assert.ok(items.every((i) => i.json.to !== "n1@example.com"));
});

test("Build emails: an empty sample emits one sentinel so the run still reaches Finish", () => {
  // A node that outputs zero items stops its branch in n8n; without the sentinel a batch with no offers never becomes 'notified'.
  const wf = workflowCObject();
  const settings = { Settings: { from: "f@t.dev", inboxes: ["a@t.dev"] } };
  assert.deepEqual(run(wf, "Build emails", { s: { recipients: [] } }, settings), [{ json: { empty: true } }]);
  const gate = wf.connections["Has recipients?"].main;
  assert.equal(gate[0][0].node, "Each email");    // true branch: send
  assert.equal(gate[1][0].node, "Finish");        // false branch: nothing to send, just complete
});

test("every postgres node calls one named function; Workflow B hands off to C", () => {
  for (const n of workflowCObject().nodes.filter((x) => x.type === "n8n-nodes-base.postgres")) {
    assert.equal(n.credentials.postgres.name, "RDS loans");
    assert.match(n.parameters.query, /^SELECT [a-z_]+\(\$1::jsonb\) AS [a-z]+$/);
  }
  const hand = workflowBObject({ workflowC: "cWF" }).nodes.find((n) => n.name === "Run Workflow C (notify)");
  assert.equal(hand.type, "n8n-nodes-base.executeWorkflow");
  assert.equal(hand.parameters.workflowId.value, "cWF");
});
```

- [ ] **Step 2: Run to see it fail**, then implement

Run: `node --test tests/n8n/workflow-c.test.mjs` → FAIL (`workflowCObject` not exported).

`n8n/src/workflow-c.mjs` (the AWS SES node's exact parameter names are verified against the container in Task 4, Step 2; adjust `sesParams` there if n8n 2.43.5 differs):
```js
// Workflow C — Notifications. SQL picks the sample; JS renders; SES sends; SQL records.
const LIBS = ["email"];
let PG = { postgres: { id: "", name: "RDS loans" } };
let AWS = { aws: { id: "", name: "AWS SES" } };
const GRID = { x: 250, y: 190 };
const LAYOUT = {
  "Called by Workflow B": [0, 0], "Run now": [0, 1], "Settings": [1, 0], "Pick recipients": [2, 0], "Build emails": [3, 0],
  "Has recipients?": [4, 0], "Each email": [5, 0], "Send email (SES)": [6, 1], "Wait 1 s (SES limit)": [7, 1], "Record sent": [8, 1], "Finish": [6, -1],
};
const pos = (name) => { const [c, r] = LAYOUT[name] ?? [0, 5]; return [c * GRID.x, r * GRID.y]; };
const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(name), parameters, ...extra });
const pg = (name, fn, alias, payload) => node(name, "n8n-nodes-base.postgres", 2.5,
  { operation: "executeQuery", query: `SELECT ${fn}($1::jsonb) AS ${alias}`, options: { queryReplacement: `={{ JSON.stringify(${payload}) }}` } },
  { credentials: PG });

export function workflowC({ inline = () => "", ids = {} } = {}) {
  PG = { postgres: { id: ids.postgres || "", name: "RDS loans" } };
  AWS = { aws: { id: ids.ses || "", name: "AWS SES" } };
  const from = ids.fromEmail || "sender@example.com", inboxes = ids.inboxes?.length ? ids.inboxes : ["inbox@example.com"];
  const nodes = [
    node("Called by Workflow B", "n8n-nodes-base.executeWorkflowTrigger", 1.1, { inputSource: "passthrough" }),
    node("Run now", "n8n-nodes-base.manualTrigger", 1, {}),
    node("Settings", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem",
      jsCode: `return { json: { sample_size: 5, from: ${JSON.stringify(from)}, inboxes: ${JSON.stringify(inboxes)} } };` }),
    pg("Pick recipients", "pick_notification_sample", "s", "{ sample_size: $json.sample_size }"),
    node("Build emails", "n8n-nodes-base.code", 2, { mode: "runOnceForAllItems", jsCode: `${inline(LIBS)}
const cfg = $('Settings').first().json;
const recipients = ($input.all()[0]?.json?.s?.recipients) || [];
if (!recipients.length) return [{ json: { empty: true } }];   // keep the run alive: a zero-item output would stop the branch
return recipients.map((r, i) => {
  const to = cfg.inboxes[i % cfg.inboxes.length];          // never the CSV address
  const mail = renderEmail(r, { to, demo: true });
  return { json: { user_id: r.user_id, variant: r.variant, from: cfg.from, to, subject: mail.subject, html: mail.html, text: mail.text } };
});` }),
    node("Has recipients?", "n8n-nodes-base.if", 2.2, {
      conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
        conditions: [{ id: "c1", leftValue: "={{ $json.empty !== true }}", rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
        combinator: "and" }, options: {} }),
    node("Each email", "n8n-nodes-base.splitInBatches", 3, { batchSize: 1, options: {} }),
    node("Send email (SES)", "n8n-nodes-base.awsSes", 1, {
      resource: "email", operation: "send", fromEmail: "={{ $json.from }}", toAddresses: "={{ [$json.to] }}",
      subject: "={{ $json.subject }}", body: "={{ $json.html }}", isBodyHtml: true, additionalFields: {} }, { credentials: AWS }),
    node("Wait 1 s (SES limit)", "n8n-nodes-base.wait", 1.1, { resume: "timeInterval", amount: 1, unit: "seconds" }),
    pg("Record sent", "record_notification", "r", "{ user_id: $('Each email').item.json.user_id, message_id: $('Send email (SES)').item.json.MessageId }"),
    { ...pg("Finish", "complete_notifications", "c", "{}"), executeOnce: true },   // the loop's done output carries every item
  ];
  const edges = [
    ["Called by Workflow B", "Settings"], ["Run now", "Settings"], ["Settings", "Pick recipients"], ["Pick recipients", "Build emails"],
    ["Build emails", "Has recipients?"], ["Has recipients?", "Each email", 0], ["Has recipients?", "Finish", 1],
    ["Each email", "Finish", 0], ["Each email", "Send email (SES)", 1],
    ["Send email (SES)", "Wait 1 s (SES limit)"], ["Wait 1 s (SES limit)", "Record sent"], ["Record sent", "Each email"],
  ];
  const connections = {};
  for (const [f, t, out = 0] of edges) {
    const outs = (connections[f] ??= { main: [] }).main;
    while (outs.length <= out) outs.push([]);
    outs[out].push({ node: t, type: "main", index: 0 });
  }
  return { ...(ids.workflowC ? { id: ids.workflowC } : {}), name: "C — User Notification (SES)", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true, availableInMCP: true } };
}
```
> Note: with an empty sample, "Build emails" emits a single `{empty: true}` sentinel (a zero-item output would stop the branch in n8n). "Has recipients?" then routes straight to `Finish`.

In `n8n/src/workflow-b.mjs`, replace the `Notify users (Plan 4)` NoOp with:
```js
    node("Run Workflow C (notify)", "n8n-nodes-base.executeWorkflow", 1.2, {
      source: "database", workflowId: { __rl: true, mode: "id", value: ids.workflowC || "" },
      options: { waitForSubWorkflow: false } }),
```
(and the matching edge target and `LAYOUT` key).

In `scripts/build_workflows.mjs`: import `workflowC`; export `workflowCObject = (ids = {}) => workflowC({ inline: inlineLibs, ids })`; pass `ids` through `workflowBObject`; write `C-notifier.json` in `build()`; extend `--which a|b|c`, reading `N8N_WORKFLOW_C_ID`, `N8N_CRED_SES_ID`, `N8N_FROM_EMAIL`, `N8N_TEST_INBOXES` (comma-separated).

- [ ] **Step 3: Run everything, build, commit**

Run: `make workflows && make test`
Expected: all suites pass.

```bash
git add db/migrations/011_notifications.sql tests/db/test_notifications.py n8n/lib/email.js tests/n8n/email.test.mjs n8n/src scripts/build_workflows.mjs tests/n8n/workflow-c.test.mjs n8n/workflows docs/superpowers/plans/2026-10-15-plan-4-notifications.md
git commit -m "feat: Workflow C - representative-sample notifications via SES with unlock tips and KFS-style email"
```

---

### Task 4: Live run: the email arrives

> **Stop and ask before Step 2.** It creates an n8n credential from the SES keys in SSM (read on the n8n host, never through chat) and sends real emails to your test inbox.

- [ ] **Step 1: Apply the migration**

Run: `npx serverless deploy function -f migrate --stage dev && make migrate` → `"applied": ["011_notifications"]`.

- [ ] **Step 2: Verify the SES node's parameter names, then create the `AWS SES` credential on the n8n host**

Inspect `AwsSes.node.js` in the container, align `sesParams` if needed (with a test), then build the credential JSON on the host from `/clickpe/dev/n8n/ses_*`, `docker cp` it in, `n8n import:credentials`, and delete the temp file.

- [ ] **Step 3: Confirm the identities are verified, then import C and B and run C**

`GetEmailIdentity` must show all three `VerificationStatus: SUCCESS`. Import deploy builds for B and C (bound ids, sender and inboxes), then run C through MCP ("Run now").
Expected: 5 emails sent, `matches` shows 5 users with `notify_channel = 'ses'` and a message id, everyone else `dry_run`, batches `notified`.

- [ ] **Step 4: Look at the emails**

Open the inbox: five emails, five variants. Check one in full.

- [ ] **Step 5: Record and commit**

Add a results box under Workflow C in `plan.md`, mark Plan 4 done, one commit.
