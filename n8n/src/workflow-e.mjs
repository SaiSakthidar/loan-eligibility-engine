// Workflow E — Error handler. Set as the error workflow of A, B, C and S: log the failure and mail a short, safe alert.
import { note } from "./notes.mjs";
let PG = { postgres: { id: "", name: "RDS loans" } };
let AWS = { aws: { id: "", name: "AWS SES" } };
const GRID = { x: 260, y: 190 };
const LAYOUT = { "Error Trigger": [0, 0], "Describe failure": [1, 0], "Log failure": [2, 0], "Send alert (SES)": [3, 0] };
const pos = (name) => { const [c, r] = LAYOUT[name] ?? [0, 5]; return [c * GRID.x, r * GRID.y]; };
const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(name), parameters, ...extra });

export function workflowE({ ids = {} } = {}) {
  PG = { postgres: { id: ids.postgres || "", name: "RDS loans" } };
  AWS = { aws: { id: ids.ses || "", name: "AWS SES" } };
  const from = ids.fromEmail || "sender@example.com", inbox = (ids.inboxes && ids.inboxes[0]) || "inbox@example.com";
  const nodes = [
    node("Error Trigger", "n8n-nodes-base.errorTrigger", 1, {}),
    node("Describe failure", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: [
      "// Only workflow, node and a truncated message: never the stack, never row data.",
      "const wf = ($json.workflow && $json.workflow.name) || 'unknown workflow';",
      "const ex = $json.execution || {};",
      "const node = ex.lastNodeExecuted || 'unknown node';",
      "const message = String((ex.error && ex.error.message) || 'no message').slice(0, 500);",
      "const subject = `[Loan engine] ${wf} failed at \"${node}\"`;",
      "const text = `Workflow: ${wf}\\nNode: ${node}\\nExecution: ${ex.id || 'n/a'}\\nError: ${message}`;",
      "return { json: { workflow: wf, execution_id: String(ex.id || ''), node, message, subject, text } };"].join("\n") }),
    node("Log failure", "n8n-nodes-base.postgres", 2.5, { operation: "executeQuery", query: "SELECT record_workflow_error($1::jsonb) AS r",
      options: { queryReplacement: "={{ JSON.stringify({ workflow: $json.workflow, execution_id: $json.execution_id, node: $json.node, message: $json.message }) }}" } },
      { credentials: PG }),
    node("Send alert (SES)", "n8n-nodes-base.awsSes", 1, { resource: "email", operation: "send", fromEmail: from, toAddresses: [inbox],
      subject: "={{ $('Describe failure').item.json.subject }}", body: "={{ $('Describe failure').item.json.text }}",
      isBodyHtml: false, additionalFields: {} }, { credentials: AWS }),
    note("Failure alerts", "Set as the error workflow of A, B, C and S. It records the failure and sends one alert.", -40, -330, 460),
    note("Privacy", "The alert holds the workflow name, node and a message cut to 500 characters. No row data, no secrets, no stack trace.", 700, -330, 460),
  ];
  const edges = [["Error Trigger", "Describe failure"], ["Describe failure", "Log failure"], ["Log failure", "Send alert (SES)"]];
  const connections = {};
  for (const [f, t] of edges) (connections[f] ??= { main: [[]] }).main[0].push({ node: t, type: "main", index: 0 });
  return { ...(ids.workflowE ? { id: ids.workflowE } : {}), name: "E — Error Handler", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true, availableInMCP: true } };
}
