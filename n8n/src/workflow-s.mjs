// Workflow S — Startup Sweep. After n8n (re)starts, and every 15 minutes, re-run matching for batches whose webhook never arrived.
import { note } from "./notes.mjs";
let PG = { postgres: { id: "", name: "RDS loans" } };
const GRID = { x: 260, y: 190 };
const LAYOUT = {
  "Instance started": [0, 0], "Every 15 minutes": [0, 1], "Run now": [0, 2], "Find stuck batches": [1, 1],
  "One item per batch": [2, 1], "Run Workflow B (one batch)": [3, 1],
};
const pos = (name) => { const [c, r] = LAYOUT[name] ?? [0, 5]; return [c * GRID.x, r * GRID.y]; };
const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(name), parameters, ...extra });

export function workflowS({ ids = {} } = {}) {
  PG = { postgres: { id: ids.postgres || "", name: "RDS loans" } };
  const nodes = [
    node("Instance started", "n8n-nodes-base.n8nTrigger", 1, { events: ["init"] }),
    node("Every 15 minutes", "n8n-nodes-base.scheduleTrigger", 1.2, { rule: { interval: [{ field: "minutes", minutesInterval: 15 }] } }),
    node("Run now", "n8n-nodes-base.manualTrigger", 1, {}),
    node("Find stuck batches", "n8n-nodes-base.postgres", 2.5,
         { operation: "executeQuery", query: "SELECT sweep_candidates($1::jsonb) AS s", options: { queryReplacement: "={{ JSON.stringify({}) }}" } },
         { credentials: PG }),
    node("One item per batch", "n8n-nodes-base.code", 2, { mode: "runOnceForAllItems",
      jsCode: "const batches = ($input.all()[0]?.json?.s?.batches) || [];\n// zero batches → zero items → the run simply ends\nreturn batches.map((b) => ({ json: { mode: 'user_delta', batch_id: b } }));" }),
    node("Run Workflow B (one batch)", "n8n-nodes-base.executeWorkflow", 1.2, {
      source: "database", workflowId: { __rl: true, mode: "id", value: ids.workflowB || "" }, mode: "each",
      options: { waitForSubWorkflow: true } }),
    note("Why a sweep", "If the ingest Lambda's webhook was missed (n8n was stopped, a timeout), the batch would sit unmatched forever. This workflow finds those batches and re-runs matching.", -40, -330, 460),
    note("Three triggers", "On instance start, every 15 minutes, or by hand. A 2-minute grace period stops it racing the normal webhook.", 700, -330, 460),
  ];
  const edges = [["Instance started", "Find stuck batches"], ["Every 15 minutes", "Find stuck batches"], ["Run now", "Find stuck batches"],
                 ["Find stuck batches", "One item per batch"], ["One item per batch", "Run Workflow B (one batch)"]];
  const connections = {};
  for (const [f, t] of edges) (connections[f] ??= { main: [[]] }).main[0].push({ node: t, type: "main", index: 0 });
  return { ...(ids.workflowS ? { id: ids.workflowS } : {}), name: "S — Startup Sweep", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true, availableInMCP: true,
                       ...(ids.workflowE ? { errorWorkflow: ids.workflowE } : {}) } };
}
