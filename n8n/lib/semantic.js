// Embedding rung of the ladder: leftover sentences regex could not classify → note vs noise.
const EMBED_MODEL = "models/gemini-embedding-2";
const PROTOTYPES = {
  needs_unknown_data: [
    "Applicants must have at least two years of work experience",
    "Self-employed applicants need two years of income tax returns",
    "The business should have been operational for at least three years",
    "You must have been with your current employer for at least six months",
    "Your existing EMIs and financial obligations affect eligibility",
    "Applicants must be graduates or hold a diploma",
    "You should have lived at your current residence for at least one year",
    "A co-applicant may be required for higher loan amounts",
  ],
  noise: [
    "Apply online in minutes and get instant approval",
    "Get the best personal loan offers with attractive interest rates",
    "Use our EMI calculator to plan your repayments",
    "Download the app to track your loan application",
    "Personal loans can be used for travel, weddings or medical emergencies",
    "Contact customer care for any queries",
  ],
};
const ORDER = [...PROTOTYPES.needs_unknown_data.map(() => "needs_unknown_data"), ...PROTOTYPES.noise.map(() => "noise")];

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const buildEmbedRequest = (sentences) => ({
  requests: [...PROTOTYPES.needs_unknown_data, ...PROTOTYPES.noise, ...sentences]
    .map((text) => ({ model: EMBED_MODEL, content: { parts: [{ text }] } })),
});

function classifyByMeaning(sentences, embedResponse, { minScore = 0.55, minMargin = 0.03 } = {}) {
  const vecs = embedResponse.embeddings.map((e) => e.values);
  const protos = vecs.slice(0, ORDER.length), mine = vecs.slice(ORDER.length);
  return sentences.map((text, i) => {
    const best = {};
    protos.forEach((p, j) => { const s = cosine(mine[i], p); best[ORDER[j]] = Math.max(best[ORDER[j]] ?? -1, s); });
    const unknown = best.needs_unknown_data, noise = best.noise;
    const category = unknown >= minScore && unknown - noise >= minMargin ? "needs_unknown_data" : "noise";
    return { text, category, score: Number(Math.max(unknown, noise).toFixed(3)), classified_by: "embedding" };
  });
}

function dedupeNotes(notes, vectors, threshold = 0.92) {
  const keep = [];
  notes.forEach((n, i) => { if (!keep.some((k) => cosine(vectors[k], vectors[i]) >= threshold)) keep.push(i); });
  return keep.map((i) => notes[i]);
}

module.exports = { EMBED_MODEL, PROTOTYPES, cosine, buildEmbedRequest, classifyByMeaning, dedupeNotes };
