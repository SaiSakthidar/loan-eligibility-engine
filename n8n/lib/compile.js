// Classified sentences → product variants (one per employment segment) + conflicts for escalation.
const NOISE = /\b(tips?|boost|improve|increase|insurance|floater|child|calculator|blog|for instance|for example|let['’]s say|suppose|you can get|loans? (?:of|up to) ₹|loan amount)\b/i;
const SANITY = { credit_min: [300, 900], income_min: [1000, 10000000], age_min: [18, 80], age_max: [18, 80], max_age_at_maturity: [18, 80] };
const MIN_FIELDS = new Set(["credit_min", "income_min", "age_min"]);
const inRange = (field, v) => Number.isFinite(v) && v >= SANITY[field][0] && v <= SANITY[field][1];

function vote(rules, field) {
  const stated = rules.filter((r) => r.confidence === "stated"), pool = stated.length ? stated : rules;
  const counts = new Map();
  for (const r of pool) counts.set(r.value, (counts.get(r.value) || 0) + 1);
  const top = Math.max(...counts.values());
  const tied = [...counts].filter(([, n]) => n === top).map(([v]) => v);
  return { value: MIN_FIELDS.has(field) ? Math.max(...tied) : Math.min(...tied),
           confidence: stated.length ? "stated" : "inferred", quotes: [...new Set(pool.map((r) => r.quote))] };
}

function compileProduct(classified) {
  const kept = classified.filter((c) => c && !NOISE.test(c.quote));
  const rules = kept.filter((c) => c.category === "hard_rule")
    .flatMap((c) => c.rules.map((r) => ({ ...r, quote: c.quote })))
    .filter((r) => !(r.field in SANITY) || inRange(r.field, r.value));
  const notes = [...new Set(kept.flatMap((c) => c.notes))];
  const excluded = new Set(rules.filter((r) => r.field === "exclude_employment").map((r) => r.value));
  const allowed = new Set(rules.filter((r) => r.field === "allow_employment").flatMap((r) => r.value));
  const employmentStated = allowed.size > 0 || excluded.size > 0;
  if (allowed.size === 0) allowed.add("salaried");               // bank personal-loan norm when the page is silent
  for (const e of excluded) allowed.delete(e);

  const variants = [], conflicts = [];
  for (const segment of [...allowed].sort()) {
    const fields = {};
    for (const field of Object.keys(SANITY)) {
      const own = rules.filter((r) => r.field === field && r.segment === segment);
      const global = rules.filter((r) => r.field === field && !r.segment);
      const pick = own.length ? own : global;
      if (!pick.length) continue;
      fields[field] = vote(pick, field);
      const stated = pick.filter((r) => r.confidence === "stated");
      if (new Set(stated.map((r) => r.value)).size > 1) {
        conflicts.push({ segment, field, candidates: stated.map((r) => ({ value: r.value, quote: r.quote })) });
      }
    }
    const inferred = !employmentStated || Object.values(fields).some((f) => f.confidence === "inferred");
    variants.push({ segment, product_name: "Personal Loan", fields,
                    employment_confidence: employmentStated ? "stated" : "inferred",
                    criteria_confidence: inferred ? "inferred" : "stated", notes });
  }
  return { variants, conflicts };
}

module.exports = { compileProduct, NOISE, SANITY };
