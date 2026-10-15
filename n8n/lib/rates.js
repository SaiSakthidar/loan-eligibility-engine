// Interest-rate and processing-fee phrases → numbers (aggregator tables and lender pages).
const RATE_RANGE = [5, 45];
const pctValues = (t) => [...t.matchAll(/(\d{1,2}(?:\.\d{1,2})?)\s*%/g)].map((m) => Number(m[1]));
const firstSentenceWithPct = (t) => (t.split(/(?<=\.)\s+/).find((s) => /\d\s*%/.test(s)) || t).trim();

function parseRate(text) {
  const t = text.replace(/\*/g, "");
  const pcts = pctValues(t).filter((v) => v >= RATE_RANGE[0] && v <= RATE_RANGE[1]);
  if (!pcts.length) return null;
  const rangeLike = /\bto\b|-|–/.test(t) && pcts.length >= 2;
  const fixed = t.match(/fixed[^%]*?(\d{1,2}(?:\.\d{1,2})?)\s*%/i);
  if (fixed && !rangeLike) return { rate_min: Number(fixed[1]), rate_max: null };   // personal loans are fixed-rate
  return { rate_min: Math.min(...pcts), rate_max: rangeLike ? Math.max(...pcts) : null };
}

function parseFee(text) {
  const t = text.replace(/\*/g, "");
  const gst = /\+\s*gst|plus (?:applicable )?(?:gst|taxes)/i.test(t);
  if (/\bnil\b|zero processing/i.test(t)) return { fee_pct: 0, fee_flat: null, fee_plus_gst: false };
  const pcts = pctValues(t).filter((v) => v <= 10);
  if (pcts.length) return { fee_pct: Math.max(...pcts), fee_flat: null, fee_plus_gst: gst };   // conservative: worst case
  const flat = t.match(/(?:rs\.?|₹|inr)\s?([\d,]{3,})/i);
  return flat ? { fee_pct: null, fee_flat: Number(flat[1].replace(/,/g, "")), fee_plus_gst: gst } : null;
}

function parseRateTable(rows) {
  const header = (rows[0] || []).map((c) => c.toLowerCase());
  const iLender = header.findIndex((c) => /bank|lender|name/.test(c));
  const iRate = header.findIndex((c) => /interest|rate/.test(c));
  const iFee = header.findIndex((c) => /processing|fee/.test(c));
  if (iLender < 0 || iRate < 0) return [];
  return rows.slice(1).map((r) => {
    const rate = parseRate(r[iRate] || "");
    if (!rate) return null;
    const fee = iFee >= 0 ? parseFee(r[iFee] || "") : null;
    return { lender: r[iLender], ...rate, ...(fee || { fee_pct: null, fee_flat: null, fee_plus_gst: false }),
             quote: r.join(" | ") };
  }).filter(Boolean);
}

function parseKeyValueRates(rows) {
  let rate = null, fee = null, quotes = [];
  for (const [key, value] of rows.filter((r) => r.length >= 2)) {
    if (!rate && /interest rate/i.test(key)) { rate = parseRate(value); if (rate) quotes.push(`${key} ${value}`); }
    if (!fee && /processing/i.test(key)) { fee = parseFee(value); if (fee) quotes.push(`${key} ${value}`); }
  }
  return rate ? { ...rate, ...(fee || { fee_pct: null, fee_flat: null, fee_plus_gst: false }), quote: quotes.join(" | ") } : null;
}

const EXAMPLE = /let['’]s say|for (?:instance|example)|suppose|calculate|total interest/i;
function parseRateProse(blocks) {
  for (const b of blocks) {
    if (EXAMPLE.test(b) || !/interest rate/i.test(b)) continue;
    const rate = parseRate(b);
    if (rate) return { ...rate, quote: firstSentenceWithPct(b) };
  }
  return null;
}

module.exports = { parseRate, parseFee, parseRateTable, parseKeyValueRates, parseRateProse };
