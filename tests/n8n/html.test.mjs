import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lib } from "./helpers.mjs";

const { decodeEntities, textBlocks, sectionedBlocks, tables } = lib("html");

test("decodes named, decimal and hex entities", () => {
  assert.equal(decodeEntities("Rs&nbsp;&amp;&#8377;&#x20B9;&rsquo;"), "Rs &₹₹’");
});

test("navigation, header and footer text is dropped", () => {
  const html = "<header><li>Self-Employed Business Loan menu</li></header><nav><p>Self Employed Banking menu</p></nav>"
    + "<main><p>Individuals aged 21 to 60 years</p></main><footer><p>Copyright Self Employed footer text</p></footer>";
  assert.deepEqual(textBlocks(html), ["Individuals aged 21 to 60 years"]);
});

test("HDFC page keeps the real criteria and no menu self-employed noise", () => {
  const blocks = textBlocks(fixture("hdfc"));
  assert.ok(blocks.includes("Individuals aged 21 to 60 years"));
  assert.ok(blocks.some((b) => b.startsWith("No, self-employed individuals are not eligible")));
  assert.ok(!blocks.some((b) => b.startsWith("Self-Employed View All")), "mega-menu text leaked");
});

test("blocks carry their nearest heading as section (headings under 3 words still set it)", () => {
  const html = "<h2>Self-employed</h2><li>Minimum age should be 25 years</li><h2>Salaried</h2><li>Minimum age is 23 years</li>";
  assert.deepEqual(sectionedBlocks(html), [
    { text: "Minimum age should be 25 years", section: "Self-employed" },
    { text: "Minimum age is 23 years", section: "Salaried" },
  ]);
});

test("BankBazaar rate table parses into 14 rows of 3 cells", () => {
  const [rates] = tables(fixture("bankbazaar"));
  assert.equal(rates.length, 14);
  assert.deepEqual(rates[0], ["Bank Name", "Interest Rate (p.a.)", "Processing Fee"]);
  assert.deepEqual(rates[2], ["HDFC Bank", "9.99% p.a. to 24.00% p.a.", "Rs. 6,500 + GST"]);
});
