import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { workflowBObject, workflowObject } from "../../scripts/build_workflows.mjs";

const run = (wf, name, $json, refs = {}) => {
  const node = wf.nodes.find((n) => n.name === name);
  const ctx = { $json, $: (r) => ({ item: { json: refs[r] }, first: () => ({ json: refs[r] }) }) };
  // JSON round-trip: objects built inside the vm have a foreign Object prototype that deepStrictEqual rejects
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${node.parameters.jsCode}})()`, ctx).json));
};

test("graph: connections resolve, no orphans, one webhook /match", () => {
  const wf = workflowBObject();
  const names = new Set(wf.nodes.map((n) => n.name)), targets = new Set();
  for (const [from, outs] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), from);
    for (const b of outs.main) for (const c of b) { assert.ok(names.has(c.node), c.node); targets.add(c.node); }
  }
  assert.deepEqual(wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger|webhook/i.test(n.type) && n.type !== "n8n-nodes-base.stickyNote").map((n) => n.name), []);
  const hooks = wf.nodes.filter((n) => n.type === "n8n-nodes-base.webhook");
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].parameters.path, "match");
  assert.equal(hooks[0].parameters.responseMode, "onReceived");   // answer Lambda's 5 s timeout immediately
});

test("signed request is canonicalised exactly like Python's json.dumps(sort_keys, compact)", () => {
  const wf = workflowBObject();
  const out = run(wf, "Read signed request", { headers: { "x-signature": "abc", "x-timestamp": "1700000000" },
                                                 body: { mode: "product_delta", batch_id: "b-1" } });
  assert.equal(out.body, '{"batch_id":"b-1","mode":"product_delta"}');
  assert.deepEqual([out.signature, out.timestamp], ["abc", "1700000000"]);
});

test("input normalisation: webhook defaults to user_delta; hand-off is product_delta", () => {
  const wf = workflowBObject();
  const refs = { "Read signed request": { payload: { batch_id: "b-1" } } };
  assert.deepEqual(run(wf, "Input from webhook", {}, refs), { mode: "user_delta", batch_id: "b-1" });
  assert.deepEqual(run(wf, "Input from Workflow A", {}), { mode: "product_delta", batch_id: null });
});

test("all postgres nodes use the RDS credential and call one named function", () => {
  const pg = workflowBObject().nodes.filter((n) => n.type === "n8n-nodes-base.postgres");
  assert.ok(pg.length >= 8);
  for (const n of pg) {
    assert.equal(n.credentials.postgres.name, "RDS loans");
    assert.match(n.parameters.query, /^SELECT [a-z_]+\(\$1::jsonb\) AS [a-z]+$/);
  }
});

test("Workflow A hands changed products to Workflow B via Execute Workflow", () => {
  const generic = workflowObject();
  const handoff = generic.nodes.find((n) => n.name === "Run Workflow B (product delta)");
  assert.equal(handoff.type, "n8n-nodes-base.executeWorkflow");
  assert.equal(handoff.parameters.workflowId.value, "");
  assert.equal(workflowObject({ workflowB: "bWF" }).nodes.find((n) => n.name === "Run Workflow B (product delta)").parameters.workflowId.value, "bWF");
});
