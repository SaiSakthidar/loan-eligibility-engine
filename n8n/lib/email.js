// Deterministic, escaped email rendering. No LLM, no Intl/URL (n8n's Code sandbox is minimal).
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function inr(n) {
  const s = String(Math.round(Number(n)));
  if (s.length <= 3) return "₹" + s;
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return "₹" + rest + "," + s.slice(-3);
}

const ROLE = { cheapest: "Lowest cost", most_likely: "Best chance of approval", largest: "Highest amount" };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function tipLine(tip) {
  if (!tip) return "";
  const names = (tip.lenders || []).join(", ");
  const more = `${plural(tip.n, "more lender")}: ${names}`;
  return tip.dim === "credit"
    ? `Raise your credit score by ${Math.round(tip.delta)} points to ${Math.round(tip.target)} to unlock ${more}.`
    : `Raising your monthly income by ${inr(tip.delta)} to ${inr(tip.target)} would unlock ${more}.`;
}

function renderEmail(r, { to, demo = false } = {}) {
  const first = String(r.name || "").trim().split(/\s+/)[0] || "";
  const offers = r.offers || [], notes = (r.notes || []).slice(0, 4), tip = tipLine(r.tip);
  const subject = `${first || "Hello"}, ${offers.length ? `you may qualify for ${plural(offers.length, "personal loan offer")}` : "an update on personal loan options"}`;
  const disclaimer = "This is a pre-qualification estimate, not an offer of credit. No credit enquiry has been made. "
    + "Applying to many lenders can lower your CIBIL score, so apply to one or two.";
  const routing = demo && r.email ? `Demo routing: this email was addressed to ${r.email} but delivered to the test inbox ${to}.` : "";

  const card = (o) => {
    const badges = (o.roles || []).map((x) => ROLE[x]).filter(Boolean);
    const conf = o.confidence === "strong" ? "Strong match" : "Likely match (criteria inferred from the lender's page)";
    const why = Object.values(o.reasons || {}).map((x) => `<li>${esc(x)}</li>`).join("");
    return `<div style="border:1px solid #e5e7eb;border-radius:10px;padding:14px;margin:12px 0">
<div style="font-size:17px;font-weight:600">${esc(o.lender)} ${badges.map((b) => `<span style="background:#dbeafe;border-radius:99px;padding:2px 8px;font-size:12px;margin-left:6px">${esc(b)}</span>`).join("")}</div>
<table style="margin-top:8px;border-collapse:collapse"><tr><td style="padding:2px 14px 2px 0">Estimated rate</td><td><b>${esc(o.est_rate)}%</b> (APR ${esc(o.apr)}% incl. fees &amp; GST)</td></tr>
<tr><td style="padding:2px 14px 2px 0">EMI</td><td><b>${inr(o.emi)}</b> on ${inr(o.ref_amount)} over ${esc(o.tenure_months)} months</td></tr>
<tr><td style="padding:2px 14px 2px 0">You may be eligible for</td><td>up to <b>${inr(o.max_loan)}</b></td></tr></table>
<div style="font-size:13px;color:#4b5563;margin-top:6px">${esc(conf)}</div>${why ? `<ul style="margin:6px 0 0 18px;font-size:13px">${why}</ul>` : ""}</div>`;
  };

  const html = `<!doctype html><html><body style="font-family:system-ui,Arial,sans-serif;max-width:620px;margin:0 auto;color:#1f2937">
<h2>${esc(subject)}</h2>
${offers.length ? offers.map(card).join("") : "<p>We could not find a lender whose published criteria you meet right now.</p>"}
${tip ? `<p style="background:#ecfdf5;border-radius:8px;padding:10px"><b>Tip:</b> ${esc(tip)}</p>` : ""}
${notes.length ? `<p><b>Before you apply, keep ready:</b></p><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
<p style="font-size:12px;color:#6b7280">${esc(disclaimer)}</p>${routing ? `<p style="font-size:12px;color:#6b7280">${esc(routing)}</p>` : ""}
</body></html>`;

  const text = [subject, "",
    ...offers.map((o) => `${o.lender}: est. rate ${o.est_rate}% (APR ${o.apr}% incl. fees & GST), EMI ${inr(o.emi)} on ${inr(o.ref_amount)} over ${o.tenure_months} months, up to ${inr(o.max_loan)}. ${Object.values(o.reasons || {}).join("; ")}`),
    ...(tip ? ["", "Tip: " + tip] : []), ...(notes.length ? ["", "Before you apply, keep ready:", ...notes.map((n) => "- " + n)] : []),
    "", disclaimer, ...(routing ? [routing] : [])].join("\n");
  return { subject, html, text };
}

module.exports = { esc, inr, renderEmail };
