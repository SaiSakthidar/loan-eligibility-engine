import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { GEMINI_MODELS, buildResolveRequest, applyResolution } = lib("gemini");
const PAGE = "Self-employed Your minimum age at the time of application should be 25 years. Salaried Your minimum age at the time of application should be 23 years";
const compiled = { variants: [{ segment: "self_employed", fields: { age_min: { value: 25, confidence: "stated", quotes: [] } } }] };
const conflicts = [{ segment: "self_employed", field: "age_min", candidates: [
  { value: 23, quote: "Your minimum age at the time of application should be 23 years" },
  { value: 25, quote: "Your minimum age at the time of application should be 25 years" }] }];
const reply = (resolutions) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ resolutions }) }] } }] });

test("models and request shape (JSON mode, schema, no user data)", () => {
  assert.deepEqual(GEMINI_MODELS, { primary: "gemini-3.5-flash", fallback: "gemini-3.5-flash-lite" });
  const req = buildResolveRequest("IIFL Finance", conflicts, PAGE);
  assert.equal(req.generationConfig.responseMimeType, "application/json");
  assert.ok(req.generationConfig.responseSchema.properties.resolutions);
  assert.match(req.contents[0].parts[0].text, /IIFL Finance/);
  assert.doesNotMatch(JSON.stringify(req), /@example\.com|user_id/);
});

test("accepts a resolution that picks a candidate and quotes the page", () => {
  const out = applyResolution(compiled, conflicts, reply([{ segment: "self_employed", field: "age_min", value: 25,
    quote: "Your minimum age at the time of application should be 25 years" }]), PAGE);
  assert.equal(out.accepted, 1);
  assert.deepEqual(out.variants[0].fields.age_min.resolved_by, "llm");
});

test("rejects invented quotes, non-candidate values and out-of-range values (Review Focus #4)", () => {
  const bad = applyResolution(compiled, conflicts, reply([
    { segment: "self_employed", field: "age_min", value: 25, quote: "minimum age is twenty-five for everyone" },
    { segment: "self_employed", field: "age_min", value: 30, quote: "Your minimum age at the time of application should be 25 years" },
    { segment: "self_employed", field: "age_min", value: 150, quote: "should be 25 years" }]), PAGE);
  assert.equal(bad.accepted, 0);
  assert.deepEqual(bad.rejected.map((r) => r.reason), ["quote not found on page", "value not among candidates", "value out of range"]);
  assert.equal(bad.variants[0].fields.age_min.value, 25);   // conservative compiled value kept
});

test("an error or empty response keeps the compiled values", () => {
  const out = applyResolution(compiled, conflicts, { error: { message: "UNAVAILABLE" } }, PAGE);
  assert.equal(out.accepted, 0);
  assert.equal(out.variants[0].fields.age_min.value, 25);
});
