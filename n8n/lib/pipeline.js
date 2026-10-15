// Code-node entry points. Each takes and returns plain JSON so n8n wiring stays trivial.
const { sectionedBlocks, tables } = require("./html.js");
const { isAllowed, contentHash, readResponse } = require("./fetch.js");
const { parseRateTable, parseKeyValueRates, parseRateProse } = require("./rates.js");
const { classify, isCandidate } = require("./criteria.js");
const { compileProduct } = require("./compile.js");
const { buildEmbedRequest, classifyByMeaning, dedupeNotes } = require("./semantic.js");
const { buildResolveRequest, applyResolution } = require("./gemini.js");

const record = (source, response, outcome, hash = null, stats = {}) => ({
  source_id: source.source_id, http_status: response ? Number(response.statusCode) : null, outcome,
  etag: response?.headers?.etag ?? null, last_modified: response?.headers?.["last-modified"] ?? null,
  content_hash: hash, stats,
});

// n8n's HTTP Request node (fullResponse + text) stores the body under `data` (outputPropertyName), not `body`.
const responseOf = (json) => ({ statusCode: json.statusCode, headers: json.headers || {}, body: json.data ?? json.body ?? "" });

function checkRobots(source, robotsText) {
  const allowed = isAllowed(robotsText, source.url);
  return allowed ? { ...source, allowed } : { ...source, allowed, record: record(source, null, "robots_disallowed") };
}

function analysePage(source, response) {
  const r = readResponse(source, response);
  if (r.action === "moved") return { source, action: "moved", move: { source_id: source.source_id, url: r.location },
                                     fetch: record(source, response, "moved") };
  if (r.action !== "ok") return { source, action: "record_only",
                                  fetch: record(source, response, r.action === "not_modified" ? "not_modified" : "error") };

  const html = String(response.body || "");
  const blocks = sectionedBlocks(html);
  const hash = contentHash(blocks.map((b) => b.text));
  if (hash === source.content_hash) return { source, action: "record_only", fetch: record(source, response, "unchanged", hash) };

  if (source.kind !== "lender_eligibility") {
    const tbls = tables(html);
    const rows = source.kind === "aggregator_rates"
      ? tbls.map(parseRateTable).find((rws) => rws.length) || []
      : [parseKeyValueRates(tbls.flat()) || parseRateProse(blocks.map((b) => b.text))].filter(Boolean);
    const outcome = rows.length ? "parsed" : "error";
    return { source, action: rows.length ? "save_rates" : "record_only", rates: { source_id: source.source_id, rows },
             fetch: record(source, response, outcome, hash, { rate_rows: rows.length }) };
  }

  const candidates = blocks.filter((b) => isCandidate(b.text));
  const classified = candidates.map((b) => classify(b.text, b.section));
  const unclassified = candidates.filter((_, i) => !classified[i]).map((b) => b.text);
  const { variants, conflicts } = compileProduct(classified);
  return {
    source, action: "eligibility",
    analysis: { compiled: { variants }, conflicts, classified: classified.filter(Boolean), unclassified,
                pageText: blocks.map((b) => `${b.section} ${b.text}`).join("\n") },
    fetch: record(source, response, "parsed", hash, { blocks: blocks.length, candidates: candidates.length,
                                                       regex: classified.filter(Boolean).length,
                                                       unclassified: unclassified.length, conflicts: conflicts.length }),
  };
}

const needsEmbeddings = (a) => a.analysis.unclassified.length > 0;
const embedRequest = (a) => buildEmbedRequest(a.analysis.unclassified);

function attachMeaning(a, embedResponse) {
  const meaning = classifyByMeaning(a.analysis.unclassified, embedResponse);
  const offset = embedResponse.embeddings.length - a.analysis.unclassified.length;
  const vectors = embedResponse.embeddings.slice(offset).map((e) => e.values);
  const newNotes = meaning.filter((m) => m.category === "needs_unknown_data").map((m) => m.text);
  const noteVectors = newNotes.map((t) => vectors[a.analysis.unclassified.indexOf(t)]);
  const deduped = dedupeNotes(newNotes, noteVectors);
  const variants = a.analysis.compiled.variants.map((v) => ({ ...v, notes: [...new Set([...v.notes, ...deduped])] }));
  return { ...a, analysis: { ...a.analysis, compiled: { variants }, meaning } };
}

const needsGemini = (a) => a.analysis.conflicts.length > 0;
const geminiRequest = (a, lenderName) => buildResolveRequest(lenderName, a.analysis.conflicts, a.analysis.pageText);

function finalizeProducts(a, geminiResponse) {
  const resolved = geminiResponse && needsGemini(a)
    ? applyResolution(a.analysis.compiled, a.analysis.conflicts, geminiResponse, a.analysis.pageText)
    : { variants: a.analysis.compiled.variants, accepted: 0, rejected: [] };
  const criteria = [
    ...a.analysis.classified.map((c) => ({ text: c.quote, section: c.section || "", category: c.category,
                                          classified_by: "regex", rules: c.rules })),
    ...(a.analysis.meaning || []).map((m) => ({ text: m.text, section: "", category: m.category,
                                               classified_by: "embedding", rules: [] })),
  ];
  return {
    save: { source_id: a.source.source_id, url: a.source.url, variants: resolved.variants, criteria },
    stats: { ...a.fetch.stats, llm_accepted: resolved.accepted, llm_rejected: resolved.rejected.length },
  };
}

module.exports = { responseOf, checkRobots, analysePage, needsEmbeddings, embedRequest, attachMeaning, needsGemini,
                   geminiRequest, finalizeProducts };
