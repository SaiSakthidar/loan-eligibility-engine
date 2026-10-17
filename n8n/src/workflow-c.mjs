// Workflow C — Notifications. SQL picks the sample; JS renders; SES sends; SQL records.
import { note } from "./notes.mjs";
const LIBS = ["email"];
let PG = { postgres: { id: "", name: "RDS loans" } };
let AWS = { aws: { id: "", name: "AWS SES" } };
const GRID = { x: 250, y: 190 };
const LAYOUT = {
  "Called by Workflow B": [0, 0], "Run now": [0, 1], "Settings": [1, 0], "Pick recipients": [2, 0], "Build emails": [3, 0],
  "Has recipients?": [4, 0], "Each email": [5, 0], "Send email (SES)": [6, 1], "Wait 1 s (SES limit)": [7, 1], "Record sent": [8, 1], "Finish": [6, -1],
};
const pos = (name) => { const [c, r] = LAYOUT[name] ?? [0, 5]; return [c * GRID.x, r * GRID.y]; };
const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(name), parameters, ...extra });
const pg = (name, fn, alias, payload) => node(name, "n8n-nodes-base.postgres", 2.5,
  { operation: "executeQuery", query: `SELECT ${fn}($1::jsonb) AS ${alias}`, options: { queryReplacement: `={{ JSON.stringify(${payload}) }}` } },
  { credentials: PG });

export function workflowC({ inline = () => "", ids = {} } = {}) {
  PG = { postgres: { id: ids.postgres || "", name: "RDS loans" } };
  AWS = { aws: { id: ids.ses || "", name: "AWS SES" } };
  const from = ids.fromEmail || "sender@example.com", inboxes = ids.inboxes?.length ? ids.inboxes : ["inbox@example.com"];
  const nodes = [
    node("Called by Workflow B", "n8n-nodes-base.executeWorkflowTrigger", 1.1, { inputSource: "passthrough" }),
    node("Run now", "n8n-nodes-base.manualTrigger", 1, {}),
    node("Settings", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem",
      jsCode: `return { json: { sample_size: 5, from: ${JSON.stringify(from)}, inboxes: ${JSON.stringify(inboxes)} } };` }),
    pg("Pick recipients", "pick_notification_sample", "s", "{ sample_size: $json.sample_size }"),
    node("Build emails", "n8n-nodes-base.code", 2, { mode: "runOnceForAllItems", jsCode: `${inline(LIBS)}
const cfg = $('Settings').first().json;
const recipients = ($input.all()[0]?.json?.s?.recipients) || [];
if (!recipients.length) return [{ json: { empty: true } }];   // keep the run alive: a zero-item output would stop the branch
return recipients.map((r, i) => {
  const to = cfg.inboxes[i % cfg.inboxes.length];          // never the CSV address
  const mail = renderEmail(r, { to, demo: true });
  return { json: { user_id: r.user_id, variant: r.variant, from: cfg.from, to, subject: mail.subject, html: mail.html, text: mail.text } };
});` }),
    node("Has recipients?", "n8n-nodes-base.if", 2.2, {
      conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
        conditions: [{ id: "c1", leftValue: "={{ $json.empty !== true }}", rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
        combinator: "and" }, options: {} }),
    node("Each email", "n8n-nodes-base.splitInBatches", 3, { batchSize: 1, options: {} }),
    node("Send email (SES)", "n8n-nodes-base.awsSes", 1, {
      resource: "email", operation: "send", fromEmail: "={{ $json.from }}", toAddresses: "={{ [$json.to] }}",
      subject: "={{ $json.subject }}", body: "={{ $json.html }}", isBodyHtml: true, additionalFields: {} }, { credentials: AWS }),
    node("Wait 1 s (SES limit)", "n8n-nodes-base.wait", 1.1, { resume: "timeInterval", amount: 1, unit: "seconds" }),
    pg("Record sent", "record_notification", "r", "{ user_id: $('Each email').item.json.user_id, message_id: $('Send email (SES)').item.json.MessageId }"),
    { ...pg("Finish", "complete_notifications", "c", "{}"), executeOnce: true },   // the loop's done output carries every item
    note("Representative sample", "Five users, one per email variant, instead of mailing everyone. Everyone else is marked dry-run.", -40, -330),
    note("SES sandbox: 1 email per second", "Only verified inboxes can receive mail. The wait node keeps the send rate under the sandbox limit.", 1000, -330, 460),
    note("Idempotent", "Finish completes the batch once. A re-run does not email anyone twice.", 2000, -330, 360, 130),
  ];
  const edges = [
    ["Called by Workflow B", "Settings"], ["Run now", "Settings"], ["Settings", "Pick recipients"], ["Pick recipients", "Build emails"],
    ["Build emails", "Has recipients?"], ["Has recipients?", "Each email", 0], ["Has recipients?", "Finish", 1],
    ["Each email", "Finish", 0], ["Each email", "Send email (SES)", 1],
    ["Send email (SES)", "Wait 1 s (SES limit)"], ["Wait 1 s (SES limit)", "Record sent"], ["Record sent", "Each email"],
  ];
  const connections = {};
  for (const [f, t, out = 0] of edges) {
    const outs = (connections[f] ??= { main: [] }).main;
    while (outs.length <= out) outs.push([]);
    outs[out].push({ node: t, type: "main", index: 0 });
  }
  return { ...(ids.workflowC ? { id: ids.workflowC } : {}), name: "C — User Notification (SES)", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true, availableInMCP: true,
                       ...(ids.workflowE ? { errorWorkflow: ids.workflowE } : {}) } };
}
