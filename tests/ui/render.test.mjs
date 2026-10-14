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
