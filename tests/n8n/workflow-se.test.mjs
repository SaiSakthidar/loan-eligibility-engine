import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { workflowBObject, workflowCObject, workflowEObject, workflowObject, workflowSObject } from "../../scripts/build_workflows.mjs";

const run = (wf, name, $json, refs = {}, mode = "each") => {
  const node = wf.nodes.find((n) => n.name === name);
  const ctx = { $json, $input: { all: () => [{ json: $json }] }, $: (r) => ({ item: { json: refs[r] }, first: () => ({ json: refs[r] }) }) };
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${node.parameters.jsCode}})()`, ctx)));
};
const integrity = (wf) => {
  const names = new Set(wf.nodes.map((n) => n.name)), targets = new Set();
  for (const [from, outs] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), from);
    for (const b of outs.main) for (const c of b) { assert.ok(names.has(c.node), c.node); targets.add(c.node); }
  }
  assert.deepEqual(wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger/i.test(n.type) && n.type !== "n8n-nodes-base.stickyNote").map((n) => n.name), []);
};

test("S: three triggers, one stuck-batch query, one item per batch, B called once per batch", () => {
  const wf = workflowSObject({ workflowB: "bWF" });
  integrity(wf);
  const triggers = wf.nodes.filter((n) => /Trigger/i.test(n.type)).map((n) => n.type).sort();
  assert.deepEqual(triggers, ["n8n-nodes-base.manualTrigger", "n8n-nodes-base.n8nTrigger", "n8n-nodes-base.scheduleTrigger"]);
  assert.deepEqual(wf.nodes.find((n) => n.type.endsWith("n8nTrigger")).parameters.events, ["init"]);   // "Instance Started"
  const items = run(wf, "One item per batch", { s: { batches: ["b1", "b2"] } });
  assert.deepEqual(items.map((i) => i.json), [{ mode: "user_delta", batch_id: "b1" }, { mode: "user_delta", batch_id: "b2" }]);
  assert.deepEqual(run(wf, "One item per batch", { s: { batches: [] } }), []);
  const call = wf.nodes.find((n) => n.type === "n8n-nodes-base.executeWorkflow");
  assert.equal(call.parameters.workflowId.value, "bWF");
  assert.equal(call.parameters.mode, "each");
});

test("E: error trigger, safe alert text, logged, mailed", () => {
  const wf = workflowEObject({ fromEmail: "from@test.dev", inboxes: ["a@test.dev"] });
  integrity(wf);
  assert.ok(wf.nodes.some((n) => n.type === "n8n-nodes-base.errorTrigger"));
  const out = run(wf, "Describe failure", { workflow: { name: "B — Matching" }, execution: { id: "42", lastNodeExecuted: "Fan out matches",
    error: { message: "boom ".repeat(300), stack: "SECRET STACK" } } });
  assert.equal(out.length, undefined);
  assert.equal(out.json.workflow, "B — Matching");
  assert.equal(out.json.node, "Fan out matches");
  assert.ok(out.json.message.length <= 500 && !JSON.stringify(out).includes("SECRET STACK"));
  assert.match(out.json.subject, /B — Matching failed/);
  const ses = wf.nodes.find((n) => n.type === "n8n-nodes-base.awsSes");
  assert.equal(ses.parameters.resource, "email");
  assert.equal(ses.credentials.aws.name, "AWS SES");
});

test("A, B, C and S report failures to E when it is configured; E does not report to itself", () => {
  const ids = { workflowE: "eWF", workflowB: "bWF", workflowC: "cWF" };
  for (const wf of [workflowObject(ids), workflowBObject(ids), workflowCObject(ids), workflowSObject(ids)]) {
    assert.equal(wf.settings.errorWorkflow, "eWF", wf.name);
  }
  assert.equal(workflowEObject(ids).settings.errorWorkflow, undefined);
  assert.equal(workflowObject().settings.errorWorkflow, undefined);              // generic committed builds stay id-free
});

test("B accepts mode and batch_id from a calling workflow (S sends user_delta); A's hand-off still defaults to product_delta", () => {
  const wf = workflowBObject();
  assert.deepEqual(run(wf, "Input from Workflow A", { mode: "user_delta", batch_id: "b-9" }), { json: { mode: "user_delta", batch_id: "b-9" } });
  assert.deepEqual(run(wf, "Input from Workflow A", {}), { json: { mode: "product_delta", batch_id: null } });
});
