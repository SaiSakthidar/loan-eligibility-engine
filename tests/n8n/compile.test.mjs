import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lib } from "./helpers.mjs";

const { sectionedBlocks } = lib("html");
const { classify, isCandidate } = lib("criteria");
const { compileProduct } = lib("compile");

const analyse = (name) => compileProduct(
  sectionedBlocks(fixture(name)).filter((b) => isCandidate(b.text)).map((b) => classify(b.text, b.section)));
const summary = (name) => Object.fromEntries(analyse(name).variants.map((v) =>
  [v.segment, Object.fromEntries(Object.entries(v.fields).map(([k, f]) => [k, f.value]))]));

test("HDFC: salaried only (explicit self-employed exclusion), 720 / ₹25,000 / 21-60", () => {
  assert.deepEqual(summary("hdfc"), { salaried: { credit_min: 720, income_min: 25000, age_min: 21, age_max: 60 } });
});

test("ICICI: two segments with segment-specific ages", () => {
  const s = summary("icici");
  assert.deepEqual(Object.keys(s).sort(), ["salaried", "self_employed"]);
  assert.equal(s.salaried.age_min, 18);
  assert.equal(s.self_employed.age_min, 23);
  assert.equal(s.self_employed.max_age_at_maturity, 65);
});

test("Axis: employer-type sentences ('Employees of the government sector…') → salaried, stated", () => {
  const { variants } = analyse("axis");
  assert.deepEqual(variants.map((v) => [v.segment, v.employment_confidence]), [["salaried", "stated"]]);
  assert.equal(variants[0].fields.max_age_at_maturity.value, 60);
});

test("Aditya Birla: self-employed excluded despite a 'Loan for Self-employed' product link", () => {
  assert.deepEqual(Object.keys(summary("adityabirla")), ["salaried"]);
});

test("IIFL: self-employed allowed; conflicting minimum ages are surfaced for resolution", () => {
  const { variants, conflicts } = analyse("iifl");
  assert.deepEqual(variants.map((v) => v.segment).sort(), ["salaried", "self_employed"]);
  const ageConflict = conflicts.find((c) => c.field === "age_min" && c.segment === "self_employed");
  assert.ok(ageConflict, "expected an age_min conflict for self_employed");
  assert.deepEqual([...new Set(ageConflict.candidates.map((c) => c.value))].sort(), [23, 25]);
});

test("out-of-range values never reach a variant (Review Focus #3)", () => {
  const out = compileProduct([classify("A credit score of 950 is required"), classify("Individuals aged 21 to 99 years")]);
  const fields = out.variants[0].fields;
  assert.equal(fields.credit_min, undefined);
  assert.equal(fields.age_max, undefined);
  assert.equal(fields.age_min.value, 21);
});
