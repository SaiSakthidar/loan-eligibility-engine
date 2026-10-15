import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lib } from "./helpers.mjs";

const { parseRate, parseFee, parseRateTable, parseKeyValueRates, parseRateProse } = lib("rates");
const { tables, textBlocks } = lib("html");

test("rate phrases", () => {
  assert.deepEqual(parseRate("9.99% p.a. to 24.00% p.a."), { rate_min: 9.99, rate_max: 24 });
  assert.deepEqual(parseRate("10.99% p.a. onwards"), { rate_min: 10.99, rate_max: null });
  assert.deepEqual(parseRate("Floating: Starting from 10.25% p.a. Fixed: Starting from 11.25% p.a."), { rate_min: 11.25, rate_max: null });
  assert.deepEqual(parseRate("12% - 28%(Fixed)"), { rate_min: 12, rate_max: 28 });
  assert.equal(parseRate("Up to 2% cashback"), null);  // Review Focus #3: 2% is not a loan rate
});

test("fee phrases", () => {
  assert.deepEqual(parseFee("Rs. 6,500 + GST"), { fee_pct: null, fee_flat: 6500, fee_plus_gst: true });
  assert.deepEqual(parseFee("Up to 2% of loan amount"), { fee_pct: 2, fee_flat: null, fee_plus_gst: false });
  assert.deepEqual(parseFee("0% to 3.5% of loan amount"), { fee_pct: 3.5, fee_flat: null, fee_plus_gst: false });
  assert.deepEqual(parseFee("Up to 4% (plus applicable Taxes)"), { fee_pct: 4, fee_flat: null, fee_plus_gst: true });
});

test("BankBazaar table → 13 lender rows with correct HDFC and PNB values", () => {
  const rows = parseRateTable(tables(fixture("bankbazaar"))[0]);
  assert.equal(rows.length, 13);
  const hdfc = rows.find((r) => r.lender === "HDFC Bank");
  assert.deepEqual({ ...hdfc, quote: undefined }, { lender: "HDFC Bank", rate_min: 9.99, rate_max: 24, fee_pct: null,
    fee_flat: 6500, fee_plus_gst: true, quote: undefined });
  assert.equal(rows.find((r) => r.lender === "Punjab National Bank").rate_min, 11.25);
});

test("Poonawalla key/value table", () => {
  const out = parseKeyValueRates(tables(fixture("poonawalla_rates")).flat());
  assert.equal(out.rate_min, 9.99);
  assert.equal(out.fee_pct, 4);
  assert.equal(out.fee_plus_gst, true);
});

test("prose rates skip worked examples", () => {
  assert.deepEqual({ ...parseRateProse(textBlocks(fixture("iifl_rates"))), quote: undefined },
                   { rate_min: 12, rate_max: 28, quote: undefined });
  assert.equal(parseRateProse(textBlocks(fixture("adityabirla_rates"))).rate_min, 10.99);
  assert.equal(parseRateProse(["Let's say you borrow at an interest rate of 15% for 2 years"]), null);
});
