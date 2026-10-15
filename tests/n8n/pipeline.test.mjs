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
