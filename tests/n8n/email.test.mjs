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
