// Workflow B — User–Loan Matching. n8n orchestrates; Postgres computes (see db/migrations/010_matching_functions.sql).
import { note } from "./notes.mjs";
let PG = { postgres: { id: "", name: "RDS loans" } };
const GRID = { x: 250, y: 190 };
const LAYOUT = {
  "Webhook /match": [0, 0], "Called by Workflow A": [0, 2], "Read signed request": [1, 0], "Verify signature": [2, 0],
  "Signature ok?": [3, 0], "Ignored (bad signature)": [4, -1], "Input from webhook": [4, 0], "Input from Workflow A": [4, 2],
  "Start run": [5, 1], "Run started?": [6, 1], "Skipped (nothing to do)": [7, 2], "Compile masks": [7, 1],
  "Assign classes": [8, 1], "Class eligibility": [9, 1], "Rank offers": [10, 1], "Fan out matches": [11, 1],
  "Finish run": [12, 1], "Run Workflow C (notify)": [13, 1],
};
const pos = (name) => { const [c, r] = LAYOUT[name] ?? [0, 5]; return [c * GRID.x, r * GRID.y]; };
const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(name), parameters, ...extra });
const code = (name, body) => node(name, "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: body });
const pg = (name, fn, alias, payload) => node(name, "n8n-nodes-base.postgres", 2.5,
  { operation: "executeQuery", query: `SELECT ${fn}($1::jsonb) AS ${alias}`, options: { queryReplacement: `={{ JSON.stringify(${payload}) }}` } },
  { credentials: PG });
const iff = (name, expr) => node(name, "n8n-nodes-base.if", 2.2, {
  conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
    conditions: [{ id: "c1", leftValue: `={{ ${expr} }}`, rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
    combinator: "and" }, options: {} });

const RUN = "$('Start run').first().json.r.run_id";
const CID = "$('Compile masks').first().json.c.compilation_id";
const BATCH = "$('Start run').first().json.r.batch_id";

export function workflowB({ ids = {} } = {}) {
  PG = { postgres: { id: ids.postgres || "", name: "RDS loans" } };
  const nodes = [
    node("Webhook /match", "n8n-nodes-base.webhook", 2, { httpMethod: "POST", path: "match", responseMode: "onReceived", options: {} },
         { webhookId: "clickpe-match" }),
    node("Called by Workflow A", "n8n-nodes-base.executeWorkflowTrigger", 1.1, { inputSource: "passthrough" }),
    code("Read signed request", [
      "// Canonical body = Python json.dumps(payload, separators=(',', ':'), sort_keys=True)",
      "const payload = $json.body || {};",
      "const sorted = Object.fromEntries(Object.entries(payload).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));",
      "const h = $json.headers || {};",
      "return { json: { signature: h['x-signature'] || '', timestamp: h['x-timestamp'] || '', body: JSON.stringify(sorted), payload } };"].join("\n")),
    pg("Verify signature", "verify_webhook", "v", "{ signature: $json.signature, timestamp: $json.timestamp, body: $json.body }"),
    iff("Signature ok?", "$json.v.ok === true"),
    node("Ignored (bad signature)", "n8n-nodes-base.noOp", 1, {}),
    code("Input from webhook", "const p = $('Read signed request').item.json.payload || {};\nreturn { json: { mode: p.mode || 'user_delta', batch_id: p.batch_id || null } };"),
    code("Input from Workflow A", "// A sends nothing (product change); S sends { mode: 'user_delta', batch_id }\nreturn { json: { mode: $json.mode || 'product_delta', batch_id: $json.batch_id || null } };"),
    pg("Start run", "start_match_run", "r", "{ mode: $json.mode, batch_id: $json.batch_id }"),
    iff("Run started?", "$json.r.run_id !== null"),
    node("Skipped (nothing to do)", "n8n-nodes-base.noOp", 1, {}),
    pg("Compile masks", "compile_product_masks", "c", `{ run_id: ${RUN} }`),
    pg("Assign classes", "assign_user_classes", "a", `{ run_id: ${RUN}, compilation_id: ${CID}, batch_id: ${BATCH} }`),
    pg("Class eligibility", "build_class_eligibility", "e", `{ run_id: ${RUN}, compilation_id: ${CID} }`),
    pg("Rank offers", "rank_class_offers", "o", `{ run_id: ${RUN}, compilation_id: ${CID} }`),
    pg("Fan out matches", "fan_out_matches", "f", `{ run_id: ${RUN}, compilation_id: ${CID} }`),
    pg("Finish run", "finish_match_run", "m", `{ run_id: ${RUN}, batch_id: ${BATCH} }`),
    node("Run Workflow C (notify)", "n8n-nodes-base.executeWorkflow", 1.2, {
      source: "database", workflowId: { __rl: true, mode: "id", value: ids.workflowC || "" },
      options: { waitForSubWorkflow: false } }),
    note("Cohorts, not users", "Users are grouped into equivalence classes by the product thresholds, so each class is matched once instead of once per user.", -40, -330),
    note("Bitmasks", "One bit per product variant. A class mask is the AND of its dimension masks, so matching is bit operations, not row-by-row checks. A brute-force reference proves the results are identical.", 1000, -330, 520),
    note("Per-user diff: only changed users are rewritten", "A user is written only when their mask differs from last time. Match runs record how much work was avoided.", 2200, -330, 460),
  ];
  const edges = [
    ["Webhook /match", "Read signed request"], ["Read signed request", "Verify signature"], ["Verify signature", "Signature ok?"],
    ["Signature ok?", "Input from webhook", 0], ["Signature ok?", "Ignored (bad signature)", 1],
    ["Called by Workflow A", "Input from Workflow A"], ["Input from webhook", "Start run"], ["Input from Workflow A", "Start run"],
    ["Start run", "Run started?"], ["Run started?", "Compile masks", 0], ["Run started?", "Skipped (nothing to do)", 1],
    ["Compile masks", "Assign classes"], ["Assign classes", "Class eligibility"], ["Class eligibility", "Rank offers"],
    ["Rank offers", "Fan out matches"], ["Fan out matches", "Finish run"], ["Finish run", "Run Workflow C (notify)"],
  ];
  const connections = {};
  for (const [from, to, out = 0] of edges) {
    const outs = (connections[from] ??= { main: [] }).main;
    while (outs.length <= out) outs.push([]);
    outs[out].push({ node: to, type: "main", index: 0 });
  }
  return { ...(ids.workflowB ? { id: ids.workflowB } : {}), name: "B — User–Loan Matching (bitmask cohorts)", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true, availableInMCP: true,
                       ...(ids.workflowE ? { errorWorkflow: ids.workflowE } : {}) } };
}
