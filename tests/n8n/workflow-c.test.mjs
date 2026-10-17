import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { workflowBObject, workflowCObject } from "../../scripts/build_workflows.mjs";

const run = (wf, name, $json, refs = {}) => {
  const node = wf.nodes.find((n) => n.name === name);
  const ctx = { $json, $input: { all: () => [{ json: $json }] }, $: (r) => ({ item: { json: refs[r] }, first: () => ({ json: refs[r] }), all: () => [{ json: refs[r] }] }) };
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${node.parameters.jsCode}})()`, ctx)));
};

test("graph integrity and politeness", () => {
  const wf = workflowCObject();
  const names = new Set(wf.nodes.map((n) => n.name)), targets = new Set();
  for (const [from, outs] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), from);
    for (const b of outs.main) for (const c of b) { assert.ok(names.has(c.node), c.node); targets.add(c.node); }
  }
  assert.deepEqual(wf.nodes.filter((n) => !targets.has(n.name) && !/Trigger/i.test(n.type) && n.type !== "n8n-nodes-base.stickyNote").map((n) => n.name), []);
  const wait = wf.nodes.find((n) => n.type === "n8n-nodes-base.wait");
  assert.equal(wait.parameters.amount, 1);                                        // SES sandbox: 1 email per second
  const ses = wf.nodes.find((n) => n.type === "n8n-nodes-base.awsSes");
  assert.equal(ses.credentials.aws.name, "AWS SES");
  assert.equal(ses.onError, undefined);                                           // a failed send must stop the run (no dry-run marking)
});

test("Build emails: one item per recipient, inboxes round-robin, original address never a recipient", () => {
  const wf = workflowCObject({ fromEmail: "from@test.dev", inboxes: ["a@test.dev", "b@test.dev"] });
  const recips = [1, 2, 3].map((i) => ({ user_id: `u${i}`, name: `N${i}`, email: `n${i}@example.com`, variant: "rich", offers: [], notes: [], tip: null }));
  const settings = { Settings: { sample_size: 5, from: "from@test.dev", inboxes: ["a@test.dev", "b@test.dev"] } };   // output of the upstream node
  const items = run(wf, "Build emails", { s: { recipients: recips } }, settings);
  assert.deepEqual(items.map((i) => i.json.to), ["a@test.dev", "b@test.dev", "a@test.dev"]);
  assert.ok(items.every((i) => i.json.from === "from@test.dev" && i.json.html.includes("Demo routing") && i.json.user_id));
  assert.ok(items.every((i) => i.json.to !== "n1@example.com"));
});

test("Build emails: an empty sample emits one sentinel so the run still reaches Finish", () => {
  // A node that outputs zero items stops its branch in n8n; without the sentinel a batch with no offers never becomes 'notified'.
  const wf = workflowCObject();
  const settings = { Settings: { from: "f@t.dev", inboxes: ["a@t.dev"] } };
  assert.deepEqual(run(wf, "Build emails", { s: { recipients: [] } }, settings), [{ json: { empty: true } }]);
  const gate = wf.connections["Has recipients?"].main;
  assert.equal(gate[0][0].node, "Each email");    // true branch: send
  assert.equal(gate[1][0].node, "Finish");        // false branch: nothing to send, just complete
});

test("every postgres node calls one named function; Workflow B hands off to C", () => {
  for (const n of workflowCObject().nodes.filter((x) => x.type === "n8n-nodes-base.postgres")) {
    assert.equal(n.credentials.postgres.name, "RDS loans");
    assert.match(n.parameters.query, /^SELECT [a-z_]+\(\$1::jsonb\) AS [a-z]+$/);
  }
  const hand = workflowBObject({ workflowC: "cWF" }).nodes.find((n) => n.name === "Run Workflow C (notify)");
  assert.equal(hand.type, "n8n-nodes-base.executeWorkflow");
  assert.equal(hand.parameters.workflowId.value, "cWF");
});

test("SES node parameters match n8n 2.43.5's AwsSes node (verified in the container)", () => {
  const ses = workflowCObject().nodes.find((n) => n.type === "n8n-nodes-base.awsSes").parameters;
  assert.equal(ses.resource, "email");
  assert.equal(ses.operation, "send");
  assert.equal(ses.fromEmail, "={{ $json.from }}");
  assert.equal(ses.toAddresses, "={{ [$json.to] }}");
  assert.equal(ses.subject, "={{ $json.subject }}");
  assert.equal(ses.body, "={{ $json.html }}");          // the node's body parameter is `body`, not `message`
  assert.equal(ses.isBodyHtml, true);
  assert.equal(ses.message, undefined);
});

test("Finish runs once per run, not once per emailed user (live run #18 executed it 5 times)", () => {
  assert.equal(workflowCObject().nodes.find((n) => n.name === "Finish").executeOnce, true);
});
