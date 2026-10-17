// node --test tests/ui — runs ui/app.js against a minimal fake DOM (no browser needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

class FakeElement {
  constructor(tag = "div") { this.tag = tag; this.children = []; this.textContent = ""; this.className = ""; this._html = ""; }
  set innerHTML(v) { this._html = v; this.children = []; }
  get innerHTML() { return this._html; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this._html = ""; this.children = nodes; }
  addEventListener() {}
}

function loadApp() {
  const elements = {};
  const document = {
    getElementById: (id) => (elements[id] ??= new FakeElement()),
    createElement: (tag) => new FakeElement(tag),
  };
  const ctx = { window: { API_BASE: "https://api" }, document, crypto: {}, fetch: async () => ({}),
                setTimeout, console };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL("../../ui/app.js", import.meta.url), "utf8"), ctx);
  return { render: ctx.render, elements };
}

const allMarkup = (el) => el._html + el.children.map(allMarkup).join("");
const allText = (el) => el.textContent + el.children.map(allText).join("");

test("server-supplied rejection reasons are rendered as text, never as markup", () => {
  const { render, elements } = loadApp();
  const evil = "unknown employment_status '<img src=x onerror=alert(1)>'";
  render({ status: "ingested", rows_total: 1, rows_valid: 0, rows_rejected: 1, error: null,
           top_rejections: [{ reason: evil, count: 1 }] });
  assert.ok(!allMarkup(elements.rejections).includes("<img"), "reason was injected as HTML");
  assert.ok(allText(elements.rejections).includes(evil), "reason text missing");
});

test("pipeline states mark done, current and failed", () => {
  const { render, elements } = loadApp();
  render({ status: "ingested", top_rejections: [] });
  const cls = elements.states.children.map((li) => `${li.textContent}:${li.className}`);
  assert.deepEqual(cls.slice(0, 4), ["pending:done", "processing:done", "ingested:current", "matching:"]);
});

test("the matching panel shows the funnel with Indian grouping, and says so when matching has not run", () => {
  const { render, elements } = loadApp();
  render({ status: "matched", top_rejections: [], notified: { emailed_users: 5, dry_run_matches: 160381 },
           matching: { classes: 289, products: 8, naive_pairs: 872224, class_pairs: 2312, mask_ops: 867, users_in_scope: 109028,
                       users_changed: 109028, matches_written: 160392, llm_calls: 0, ms: 30123 } });
  const text = allText(elements.matching);
  for (const needle of ["289", "8,72,224", "2,312", "867", "1,60,392", "0", "30.1 s"]) assert.ok(text.includes(needle), `missing ${needle}`);
  assert.match(allText(elements.notified), /5 emailed/);
  render({ status: "ingested", top_rejections: [], matching: null, notified: { emailed_users: 0, dry_run_matches: 0 } });
  assert.match(allText(elements.matching), /Not matched yet/);
});

test("server-supplied numbers cannot inject markup into the matching panel", () => {
  const { render, elements } = loadApp();
  render({ status: "matched", top_rejections: [], notified: null,
           matching: { classes: "<img src=x onerror=1>", products: 1, naive_pairs: 1, class_pairs: 1, mask_ops: 1, users_in_scope: 1,
                       users_changed: 1, matches_written: 1, llm_calls: 0, ms: 1 } });
  assert.ok(!allMarkup(elements.matching).includes("<img"));
});
