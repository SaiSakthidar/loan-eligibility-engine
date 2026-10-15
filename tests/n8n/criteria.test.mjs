import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { classify, isCandidate } = lib("criteria");
const rules = (s, section) => classify(s, section)?.rules.map(({ field, value, confidence, segment }) =>
  [field, value, confidence, segment].filter((x) => x !== undefined));

test("credit score: stated vs inferred (soft wording)", () => {
  assert.deepEqual(rules("you need a minimum credit score of 720 to be eligible"), [["credit_min", 720, "stated"]]);
  assert.deepEqual(rules("A credit score of 700 or above is ideal for higher chances of loan approval"),
                   [["credit_min", 700, "inferred"]]);
});

test("age range, minimum/maximum, and age at maturity / end of tenure", () => {
  assert.deepEqual(rules("Individuals aged 21 to 60 years"), [["age_min", 21, "stated"], ["age_max", 60, "stated"]]);
  assert.deepEqual(rules("Maximum Age: 60 years, extendable to 62 years"), [["age_max", 60, "stated"]]);
  assert.deepEqual(rules("The maximum age at loan maturity should be 60 years."), [["max_age_at_maturity", 60, "stated"]]);
  assert.deepEqual(rules("Age: Minimum age is 23 years, maximum age at the end of the tenure is 65 years.", "Self-Employed"),
                   [["max_age_at_maturity", 65, "stated", "self_employed"], ["age_min", 23, "stated", "self_employed"]]);
});

test("per-employment minimum ages in one sentence (ICICI)", () => {
  assert.deepEqual(rules("Age requirement: Minimum 18 years for salaried applicants and 23 years for self-employed individuals."),
                   [["age_min", 18, "stated", "salaried"], ["age_min", 23, "stated", "self_employed"]]);
});

test("income: single value, and a range uses the conservative upper bound as inferred", () => {
  assert.deepEqual(rules("Those with a minimum net monthly income of ₹25,000."), [["income_min", 25000, "stated"]]);
  assert.deepEqual(rules("The minimum income starts from ₹20,000 and goes up to ₹40,000 depending on your city"),
                   [["income_min", 40000, "inferred"]]);
});

test("employment: explicit exclusion wins, explicit inclusion, employer types imply salaried", () => {
  assert.deepEqual(rules("No, self-employed individuals are not eligible for a Personal Loan. They can opt for a Business Loan."),
                   [["exclude_employment", "self_employed", "stated"]]);
  assert.deepEqual(rules("However, Aditya Birla Capital does not offer loans to self-employed individuals."),
                   [["exclude_employment", "self_employed", "stated"]]);
  assert.deepEqual(rules("Yes, self-employed individuals are eligible for personal loans if they fulfill certain criteria"),
                   [["allow_employment", ["salaried", "self_employed"], "stated"]]);
  assert.deepEqual(rules("Employees working in private limited companies and public sector undertakings"),
                   [["allow_employment", ["salaried"], "stated"]]);
});

test("criteria needing data we do not have become notes", () => {
  const c = classify("Applicants must possess at least one year of work experience.");
  assert.equal(c.category, "needs_unknown_data");
  assert.deepEqual(c.notes, ["Applicants must possess at least one year of work experience."]);
});

test("a page silent on employment defaults to salaried with inferred confidence", () => {
  const { compileProduct } = lib("compile");
  const { variants } = compileProduct([classify("Individuals aged 21 to 60 years")]);
  assert.deepEqual(variants.map((v) => [v.segment, v.employment_confidence, v.criteria_confidence]), [["salaried", "inferred", "inferred"]]);
});

test("non-criteria and questions are not candidates", () => {
  assert.equal(classify("Apply online in minutes and get instant approval"), null);
  assert.equal(isCandidate("Are self-employed individuals eligible for a Personal Loan?"), false);
  assert.equal(isCandidate("Individuals aged 21 to 60 years"), true);
});

test("rules marked unsegmented stay unsegmented inside a segment-specific sentence", () => {
  // Regression: passing `undefined` re-triggered the `segment = seg` default and leaked the sentence's segment.
  assert.deepEqual(rules("Self-employed applicants need a credit score of 750"), [["credit_min", 750, "stated"]]);
});
