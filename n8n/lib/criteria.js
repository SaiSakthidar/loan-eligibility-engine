// Regex-first classification of one eligibility sentence into typed rules.
const SOFT = /\b(prefer(?:red)?|ideal(?:ly)?|favou?rable|generally|around|typically|recommended|good|higher chances|improves?)\b/i;
const EXCLUDES_SE = /self[- ]employed[^.]*\b(?:are not|is not|not eligible|ineligible|cannot)\b|\b(?:does not|do not|doesn't) offer[^.]*self[- ]employed/i;
const ALLOWS_SE = /self[- ]employed[^.]*\b(?:are|is|may be|can be)\s+(?:also\s+)?eligible|salaried\s*(?:or|and|\/)\s*self[- ]employed|self[- ]employed\s*(?:or|and|\/)\s*salaried/i;
const SALARIED_EMPLOYER = /\b(MNC|private limited|public limited|public sector|PSU|government)\b/i;
const UNKNOWN_DATA = /work experience|years? (?:of )?(?:employment|in business)|employed for at least|business vintage|functioning business|\bITR\b|income tax return|current (?:job|employer|company)|residence stability|co-applicant|existing (?:obligations|EMIs?|debts?)|debt-to-income|FOIR/i;
const SIGNAL = /cibil|credit score|\bage\b|aged|years|income|salary|salaried|self[- ]employed|employ/i;
const num = (s) => Number(String(s).replace(/,/g, ""));

function segmentOf(text) {
  const se = /self[- ]employed/i.test(text), sal = /\bsalaried\b/i.test(text);
  return se && !sal ? "self_employed" : sal && !se ? "salaried" : undefined;
}

function classify(sentence, section = "") {
  const s = sentence, rules = [], seg = segmentOf(s) || segmentOf(section);
  // segment: omitted → sentence segment; null → explicitly unsegmented (a passed `undefined` would re-trigger the default)
  const add = (field, value, confidence = "stated", segment = seg) =>
    rules.push(segment ? { field, value, confidence, segment } : { field, value, confidence });

  const credit = s.match(/(?:cibil|credit score)[^.]*?\b([3-9]\d\d)\b/i);
  if (credit) add("credit_min", num(credit[1]), SOFT.test(s) ? "inferred" : "stated", null);

  const maturity = s.match(/(?:age at (?:the time of )?(?:loan )?maturity|(?:age )?at the end of (?:the )?(?:loan )?tenure)[^.]*?(\d{2})/i);
  if (maturity) add("max_age_at_maturity", num(maturity[1]));

  const perSeg = [...s.matchAll(/(\d{2})\s*years?\s*for\s*(salaried|self[- ]employed)/gi)];
  for (const m of perSeg) add("age_min", num(m[1]), "stated", /self/i.test(m[2]) ? "self_employed" : "salaried");
  if (!perSeg.length) {
    const range = s.match(/\b(\d{2})\s*(?:years?)?\s*(?:to|-|–|and)\s*(?:the maximum age of\s*)?(\d{2})\s*years/i);
    if (range && /\bage|aged|years old/i.test(s) && !maturity) { add("age_min", num(range[1])); add("age_max", num(range[2])); }
    else {
      const min = s.match(/minimum age[^.]*?(\d{2})|age[^.]*?minimum[^.]*?(\d{2})|age (?:should be|of)\s*(\d{2})/i);
      if (min) add("age_min", num(min[1] || min[2] || min[3]));
      const max = !maturity && s.match(/maximum age[^.]*?(\d{2})/i);
      if (max) add("age_max", num(max[1]));
    }
  }

  const amounts = [...s.matchAll(/(?:income|salary)[^.₹]*?(?:₹|rs\.?|inr)\s?([\d,]{4,})(?:[^.₹]*?(?:to|up to|-)\s*(?:₹|rs\.?|inr)\s?([\d,]{4,}))?/gi)];
  if (amounts.length) {
    const values = amounts.flatMap((m) => [m[1], m[2]].filter(Boolean).map(num));
    add("income_min", Math.max(...values), values.length > 1 ? "inferred" : "stated");
  }

  if (EXCLUDES_SE.test(s)) add("exclude_employment", "self_employed", "stated", null);
  else if (ALLOWS_SE.test(s)) add("allow_employment", ["salaried", "self_employed"], "stated", null);
  else if (SALARIED_EMPLOYER.test(s) && /employ/i.test(s)) add("allow_employment", ["salaried"], "stated", null);

  const notes = UNKNOWN_DATA.test(s) ? [s] : [];
  const category = rules.length ? "hard_rule" : notes.length ? "needs_unknown_data" : null;
  return category && { category, rules, notes, quote: s, section, classified_by: "regex" };
}

const isCandidate = (text) => SIGNAL.test(text) && text.length <= 400 && !text.trim().endsWith("?");

module.exports = { classify, isCandidate, segmentOf };
