// Workflow A — Product Discovery. Node graph only; all logic is in n8n/lib (inlined at build time).
import { note } from "./notes.mjs";
const LIBS = ["html", "fetch", "rates", "criteria", "compile", "semantic", "gemini", "pipeline"];
// Credentials are referenced by name; deploy builds may also bind instance-specific ids (never committed).
let PG = { postgres: { id: "", name: "RDS loans" } };
let GEMINI = { httpHeaderAuth: { id: "", name: "Gemini API key" } };
const API = "https://generativelanguage.googleapis.com/v1beta/models";
// Readable layout for the canvas: [column, row] in grid units (row 0 = main path; +rows = side branches).
const GRID = { x: 240, y: 180 };
const LAYOUT = {
  "Every day 08:30 IST": [0, 0], "Run now": [0, 1], "Load sources": [1, 0], "Each source": [2, 0],
  "Fetch robots.txt": [3, 0], "Check robots": [4, 0], "Allowed?": [5, 0], "Record robots skip": [6, 2],
  "Fetch page": [6, 0], "Analyse page": [7, 0], "Route": [8, 0],
  "Move source": [9, -2], "Save rates": [9, -1], "Needs embeddings?": [9, 1],
  "Prepare embeddings": [10, 2], "Embed leftovers": [11, 2], "Classify by meaning": [12, 2],
  "Needs Gemini?": [13, 1], "Prepare Gemini": [14, 2], "Resolve with Gemini": [15, 2], "Resolve with Gemini (lite)": [16, 3],
  "Finalize products": [17, 1], "Save products": [18, 1], "Record fetch": [19, 0],
  "Finish run": [3, -3], "Products changed?": [4, -3], "Run Workflow B (product delta)": [5, -3],
};
const pos = (name) => { const [c, r] = LAYOUT[name] ?? [0, 5]; return [c * GRID.x, r * GRID.y]; };

const node = (name, type, typeVersion, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion, position: pos(name), parameters, ...extra });
const code = (inline, name, body) => node(name, "n8n-nodes-base.code", 2,
  { mode: "runOnceForEachItem", jsCode: `${inline(LIBS)}\n// ---- node body ----\n${body}` });
const pg = (name, query, param) => node(name, "n8n-nodes-base.postgres", 2.5,
  { operation: "executeQuery", query, options: param ? { queryReplacement: param } : {} }, { credentials: PG });
const cond = (expr) => ({ conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
  conditions: [{ id: "c1", leftValue: `={{ ${expr} }}`, rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
  combinator: "and" }, options: {} });
const iff = (name, expr) => node(name, "n8n-nodes-base.if", 2.2, cond(expr));
const geminiPost = (name, model, body) => node(name, "n8n-nodes-base.httpRequest", 4.2, {
  method: "POST", url: `${API}/${model}:generateContent`, authentication: "genericCredentialType",
  genericAuthType: "httpHeaderAuth", sendBody: true, specifyBody: "json", jsonBody: `={{ JSON.stringify(${body}) }}`,
  options: { timeout: 60000 } }, { credentials: GEMINI, retryOnFail: true, maxTries: 3, waitBetweenTries: 5000, onError: "continueErrorOutput" });
const route = (values) => ({ rules: { values: values.map((v) => ({ conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "strict", version: 2 },
  conditions: [{ id: v, leftValue: "={{ $json.action }}", rightValue: v, operator: { type: "string", operation: "equals" } }], combinator: "and" },
  renameOutput: true, outputKey: v })) }, options: {} });

export function workflowA({ inline, ids = {} }) {
  PG = { postgres: { id: ids.postgres || "", name: "RDS loans" } };
  GEMINI = { httpHeaderAuth: { id: ids.gemini || "", name: "Gemini API key" } };
  const nodes = [
    node("Every day 08:30 IST", "n8n-nodes-base.scheduleTrigger", 1.2, { rule: { interval: [{ field: "cronExpression", expression: "30 8 * * *" }] } }),
    node("Run now", "n8n-nodes-base.manualTrigger", 1, {}),
    pg("Load sources", "SELECT * FROM crawl_targets()"),
    node("Each source", "n8n-nodes-base.splitInBatches", 3, { batchSize: 1, options: {} }),
    node("Fetch robots.txt", "n8n-nodes-base.httpRequest", 4.2, { method: "GET", url: "={{ $json.origin }}/robots.txt",
      sendHeaders: true, headerParameters: { parameters: [{ name: "User-Agent", value: "ClickPeLoanEngineBot/1.0 (+https://github.com/SaiSakthidar/loan-eligibility-engine)" }] },
      options: { timeout: 10000, response: { response: { fullResponse: true, neverError: true, responseFormat: "text" } } } }),
    code(inline, "Check robots", "const src = $('Each source').item.json;\nconst robots = responseOf($json);\nreturn { json: checkRobots(src, robots.statusCode === 200 ? robots.body : '') };"),
    iff("Allowed?", "$json.allowed"),
    pg("Record robots skip", "SELECT record_fetch($1::jsonb)", "={{ JSON.stringify($json.record) }}"),
    node("Fetch page", "n8n-nodes-base.httpRequest", 4.2, { method: "GET", url: "={{ $('Each source').item.json.url }}",
      sendHeaders: true, headerParameters: { parameters: [
        { name: "User-Agent", value: "ClickPeLoanEngineBot/1.0 (+https://github.com/SaiSakthidar/loan-eligibility-engine)" },
        { name: "If-None-Match", value: "={{ $('Each source').item.json.etag || '' }}" },
        { name: "If-Modified-Since", value: "={{ $('Each source').item.json.last_modified || '' }}" }] },
      options: { timeout: 20000, redirect: { redirect: { followRedirects: false } },
                 response: { response: { fullResponse: true, neverError: true, responseFormat: "text" } } } },
      { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 }),
    code(inline, "Analyse page", "return { json: analysePage($('Each source').item.json, responseOf($json)) };"),
    node("Route", "n8n-nodes-base.switch", 3.2, route(["moved", "record_only", "save_rates", "eligibility"])),
    pg("Move source", "SELECT move_source($1::jsonb)", "={{ JSON.stringify($('Analyse page').item.json.move) }}"),
    pg("Save rates", "SELECT upsert_lender_rates($1::jsonb)", "={{ JSON.stringify($('Analyse page').item.json.rates) }}"),
    iff("Needs embeddings?", "$json.analysis.unclassified.length > 0"),
    node("Embed leftovers", "n8n-nodes-base.httpRequest", 4.2, { method: "POST", url: `${API}/gemini-embedding-2:batchEmbedContents`,
      authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth", sendBody: true, specifyBody: "json",
      jsonBody: "={{ JSON.stringify($json.embed_request) }}", options: { timeout: 60000 } },
      { credentials: GEMINI, retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 }),
    code(inline, "Prepare embeddings", "return { json: { ...$json, embed_request: embedRequest($json) } };"),
    code(inline, "Classify by meaning", "const a = $('Prepare embeddings').item.json;\nreturn { json: attachMeaning(a, $json) };"),
    iff("Needs Gemini?", "$json.analysis.conflicts.length > 0"),
    code(inline, "Prepare Gemini", "return { json: { ...$json, gemini_request: geminiRequest($json, $json.source.lender_name || 'the lender') } };"),
    geminiPost("Resolve with Gemini", "gemini-3.5-flash", "$json.gemini_request"),
    geminiPost("Resolve with Gemini (lite)", "gemini-3.5-flash-lite", "$('Prepare Gemini').item.json.gemini_request"),
    code(inline, "Finalize products", [
      "const fromGemini = $json.candidates !== undefined || $json.error !== undefined;",
      "const a = fromGemini ? $('Prepare Gemini').item.json : $json;",
      "return { json: finalizeProducts(a, fromGemini ? $json : null) };"].join("\n")),
    pg("Save products", "SELECT upsert_product_variants($1::jsonb)", "={{ JSON.stringify($json.save) }}"),
    pg("Record fetch", "SELECT record_fetch($1::jsonb)",
       "={{ JSON.stringify({ ...$('Analyse page').item.json.fetch, stats: $('Analyse page').item.json.fetch.stats }) }}"),
    { ...pg("Finish run", "SELECT finish_crawl_run($1::jsonb) AS result", "={{ JSON.stringify({ run_started: $('Load sources').first().json.run_started }) }}"),
      executeOnce: true },   // the loop's "done" output carries every source item
    iff("Products changed?", "$json.result.changed_since_start.length > 0"),
    node("Run Workflow B (product delta)", "n8n-nodes-base.executeWorkflow", 1.2, {
      source: "database", workflowId: { __rl: true, mode: "id", value: ids.workflowB || "" },
      options: { waitForSubWorkflow: false } }),
    note("1 · Politeness", "Each source is fetched at most once per run, robots.txt is checked first, and unchanged pages (same content hash) are skipped.", -40, -330),
    note("2 · The ladder: regex → embeddings → Gemini", "Cheap, deterministic extraction first. Embeddings classify sections by meaning. Gemini runs only when needed, and every value it returns is verified against the page text.", 1100, -330, 520),
    note("3 · Hand-off", "Only a product change starts Workflow B. Pages that did not change cost nothing downstream.", 2300, -330, 360, 130),
  ];
  const link = (from, to, out = 0) => ({ from, to, out });
  const edges = [
    link("Every day 08:30 IST", "Load sources"), link("Run now", "Load sources"), link("Load sources", "Each source"),
    link("Each source", "Finish run", 0), link("Each source", "Fetch robots.txt", 1),
    link("Fetch robots.txt", "Check robots"), link("Check robots", "Allowed?"),
    link("Allowed?", "Fetch page", 0), link("Allowed?", "Record robots skip", 1), link("Record robots skip", "Each source"),
    link("Fetch page", "Analyse page"), link("Analyse page", "Route"),
    link("Route", "Move source", 0), link("Route", "Record fetch", 1), link("Route", "Save rates", 2), link("Route", "Needs embeddings?", 3),
    link("Move source", "Record fetch"), link("Save rates", "Record fetch"),
    link("Needs embeddings?", "Prepare embeddings", 0), link("Needs embeddings?", "Needs Gemini?", 1),
    link("Prepare embeddings", "Embed leftovers"), link("Embed leftovers", "Classify by meaning"), link("Classify by meaning", "Needs Gemini?"),
    link("Needs Gemini?", "Prepare Gemini", 0), link("Needs Gemini?", "Finalize products", 1),
    link("Prepare Gemini", "Resolve with Gemini"), link("Resolve with Gemini", "Finalize products", 0),
    link("Resolve with Gemini", "Resolve with Gemini (lite)", 1), link("Resolve with Gemini (lite)", "Finalize products", 0),
    link("Resolve with Gemini (lite)", "Finalize products", 1),
    link("Finalize products", "Save products"), link("Save products", "Record fetch"), link("Record fetch", "Each source"),
    link("Finish run", "Products changed?"), link("Products changed?", "Run Workflow B (product delta)", 0),
  ];
  const connections = {};
  for (const e of edges) {
    const outs = (connections[e.from] ??= { main: [] }).main;
    while (outs.length <= e.out) outs.push([]);
    outs[e.out].push({ node: e.to, type: "main", index: 0 });
  }
  return { ...(ids.workflow ? { id: ids.workflow } : {}), name: "A — Product Discovery (crawler)", nodes, connections,
           settings: { executionOrder: "v1", timezone: "Asia/Kolkata", saveManualExecutions: true, availableInMCP: true,
                       ...(ids.workflowE ? { errorWorkflow: ids.workflowE } : {}) } };
}
