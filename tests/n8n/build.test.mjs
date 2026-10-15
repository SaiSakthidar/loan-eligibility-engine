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
  const orphans = wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger/.test(n.type)).map((n) => n.name);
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
