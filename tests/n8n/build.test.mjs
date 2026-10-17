import { test } from "node:test";
import assert from "node:assert/strict";
import { inlineLibs, workflowObject } from "../../scripts/build_workflows.mjs";

const LIBS = ["html", "fetch", "rates", "criteria", "compile", "semantic", "gemini", "pipeline"];

test("inlined code has no sibling requires or exports and still parses", () => {
  const code = inlineLibs(LIBS);
  assert.doesNotMatch(code, /require\("\.\//);
  assert.doesNotMatch(code, /module\.exports/);
  assert.match(code, /require\("crypto"\)/);
  assert.doesNotThrow(() => new Function("$json", "$", code + "\nreturn typeof analysePage;"));
});

test("workflow graph: every connection targets an existing node; only triggers lack inputs", () => {
  const wf = workflowObject();
  const names = new Set(wf.nodes.map((n) => n.name));
  const targets = new Set();
  for (const [from, outs] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), `unknown source ${from}`);
    for (const branch of outs.main) for (const c of branch) { assert.ok(names.has(c.node), `unknown target ${c.node}`); targets.add(c.node); }
  }
  const orphans = wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger/.test(n.type) && n.type !== "n8n-nodes-base.stickyNote").map((n) => n.name);
  assert.deepEqual(orphans, []);
});

test("politeness and safety settings are present", () => {
  const wf = workflowObject();
  const page = wf.nodes.find((n) => n.name === "Fetch page");
  assert.equal(page.parameters.options.redirect.redirect.followRedirects, false);
  assert.equal(page.parameters.options.response.response.fullResponse, true);
  const gemini = wf.nodes.find((n) => n.name === "Resolve with Gemini");
  assert.equal(gemini.onError, "continueErrorOutput");
  assert.match(gemini.parameters.url, /gemini-3\.5-flash:generateContent$/);
  assert.match(wf.nodes.find((n) => n.name === "Resolve with Gemini (lite)").parameters.url, /gemini-3\.5-flash-lite:/);
  assert.ok(wf.nodes.filter((n) => n.type === "n8n-nodes-base.postgres").every((n) => n.credentials.postgres.name === "RDS loans"));
});

test("every node has a deliberate, unique canvas position", () => {
  const wf = workflowObject();
  const spots = wf.nodes.map((n) => n.position.join(","));
  assert.equal(new Set(spots).size, spots.length, "two nodes overlap");
  assert.ok(wf.nodes.every((n) => n.position[1] !== 5 * 180), "a node fell back to the default spot");
});

// Runs a generated Code node's jsCode the way n8n does: $json is the previous node's output, $() resolves paired items.
import vm from "node:vm";
import { createRequire } from "node:module";
import { fixture } from "./helpers.mjs";
const nodeRequire = createRequire(import.meta.url);
function runCodeNode(name, $json, refs) {
  const node = workflowObject().nodes.find((n) => n.name === name);
  // Mirrors n8n 2.x's task-runner sandbox: NO `URL` global (verified live: "URL is not defined").
  const ctx = { require: nodeRequire, $json,
                $: (ref) => ({ item: { json: refs[ref] }, first: () => ({ json: refs[ref] }) }) };
  return vm.runInNewContext(`(function(){${node.parameters.jsCode}})()`, ctx).json;
}
// n8n HTTP Request v4 with fullResponse + responseFormat "text" puts the body under `data` (HttpRequestV3.node.js:764).
const n8nText = (statusCode, text, headers = {}) => ({ statusCode, headers, statusMessage: "OK", data: text });
const SOURCE = { source_id: 2, lender_id: 1, kind: "lender_eligibility", url: "https://www.hdfc.bank.in/personal-loan/eligibility-criteria",
                 content_hash: null, lender_name: "HDFC Bank" };

test("Check robots reads n8n's text response shape and honours Disallow", () => {
  const out = runCodeNode("Check robots", n8nText(200, "User-agent: *\nDisallow: /personal-loan/"), { "Each source": SOURCE });
  assert.equal(out.allowed, false);
});

test("Analyse page reads n8n's text response shape (real HDFC page)", () => {
  const out = runCodeNode("Analyse page", n8nText(200, fixture("hdfc"), { etag: "W/1" }), { "Each source": SOURCE });
  assert.equal(out.action, "eligibility");
  assert.equal(out.analysis.compiled.variants[0].fields.credit_min.value, 720);
});

test("deploy builds can bind instance-specific workflow and credential ids; committed builds stay generic", async () => {
  const { workflowA } = await import("../../n8n/src/workflow-a.mjs");
  const generic = workflowObject();
  assert.equal(generic.id, undefined);
  assert.equal(generic.nodes.find((n) => n.name === "Load sources").credentials.postgres.id, "");
  const bound = workflowA({ inline: () => "", ids: { workflow: "wf1", postgres: "pg1", gemini: "gm1" } });
  assert.equal(bound.id, "wf1");
  assert.equal(bound.nodes.find((n) => n.name === "Load sources").credentials.postgres.id, "pg1");
  assert.equal(bound.nodes.find((n) => n.name === "Resolve with Gemini").credentials.httpHeaderAuth.id, "gm1");
});

test("workflow stays reachable over n8n's MCP after a CLI re-import", () => {
  assert.equal(workflowObject().settings.availableInMCP, true);
});

test("run finalisation executes once per run, not once per source (Review Focus #1)", () => {
  // Loop Over Items' "done" output emits every source item; without executeOnce, finish_crawl_run ran 10× per crawl
  // and a single bad day would add 10 missed crawls (deactivating after one run instead of three).
  const finish = workflowObject().nodes.find((n) => n.name === "Finish run");
  assert.equal(finish.executeOnce, true);
});

import { workflowBObject, workflowCObject, workflowEObject, workflowSObject } from "../../scripts/build_workflows.mjs";

test("every workflow carries explanatory sticky notes that stay out of the graph", () => {
  const all = { A: workflowObject(), B: workflowBObject(), C: workflowCObject(), S: workflowSObject(), E: workflowEObject() };
  for (const [key, wf] of Object.entries(all)) {
    const notes = wf.nodes.filter((n) => n.type === "n8n-nodes-base.stickyNote");
    assert.ok(notes.length >= 2, `${key} needs at least two notes`);
    assert.ok(notes.every((n) => n.parameters.content.length > 20 && n.parameters.width >= 300 && n.parameters.height >= 80), key);
    assert.ok(notes.every((n) => !(n.name in wf.connections)), `${key}: a note was wired into the graph`);
    assert.equal(new Set(wf.nodes.map((n) => n.name)).size, wf.nodes.length, `${key}: duplicate node names`);
  }
});
