// LLM rung of the ladder: resolve conflicting extracted values, then verify the answer against the page.
const { SANITY } = require("./compile.js");

const GEMINI_MODELS = { primary: "gemini-3.5-flash", fallback: "gemini-3.5-flash-lite" };
const norm = (s) => String(s).toLowerCase().replace(/[’‘]/g, "'").replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

function buildResolveRequest(lender, conflicts, pageText) {
  const prompt = [
    `You are checking personal-loan eligibility criteria published by ${lender}.`,
    "For each conflict below, choose the ONE candidate value that applies to the given applicant segment.",
    "Use only the page excerpt. Copy the exact supporting sentence from the excerpt into `quote`.",
    "If the excerpt does not decide it, omit that conflict.",
    "",
    "CONFLICTS:", JSON.stringify(conflicts),
    "",
    "PAGE EXCERPT:", pageText.slice(0, 12000),
  ].join("\n");
  return {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: { resolutions: { type: "ARRAY", items: { type: "OBJECT", required: ["segment", "field", "value", "quote"],
          properties: { segment: { type: "STRING" }, field: { type: "STRING" }, value: { type: "NUMBER" }, quote: { type: "STRING" } } } } },
        required: ["resolutions"],
      },
    },
  };
}

function parseResolutions(response) {
  try {
    const text = response?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    return JSON.parse(text).resolutions || [];
  } catch { return []; }
}

function applyResolution(compiled, conflicts, response, pageText) {
  const page = norm(pageText);
  const variants = JSON.parse(JSON.stringify(compiled.variants));   // n8n sandbox: avoid newer globals
  const rejected = [];
  let accepted = 0;
  for (const r of parseResolutions(response)) {
    const conflict = conflicts.find((c) => c.segment === r.segment && c.field === r.field);
    const variant = variants.find((v) => v.segment === r.segment);
    let reason = null;
    if (!conflict || !variant) reason = "unknown conflict";
    else if (!page.includes(norm(r.quote))) reason = "quote not found on page";
    else if (!(r.field in SANITY) || r.value < SANITY[r.field][0] || r.value > SANITY[r.field][1]) reason = "value out of range";
    else if (!conflict.candidates.some((c) => c.value === r.value)) reason = "value not among candidates";
    if (reason) { rejected.push({ segment: r.segment, field: r.field, reason }); continue; }
    variant.fields[r.field] = { value: r.value, confidence: "stated", quotes: [r.quote], resolved_by: "llm" };
    accepted += 1;
  }
  return { variants, accepted, rejected };
}

module.exports = { GEMINI_MODELS, buildResolveRequest, applyResolution };
