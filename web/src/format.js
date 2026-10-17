// Pure helpers (no DOM, no React) so they can be tested with node --test.
export const STATES = ["pending", "processing", "ingested", "matching", "matched", "notified"];
export const TERMINAL = new Set(["notified", "failed"]);

export const STATE_LABELS = {
  pending: "Upload received", processing: "Reading rows", ingested: "Stored in database",
  matching: "Matching lenders", matched: "Matches ready", notified: "Emails sent",
};

export const fmt = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? "—" : Number(n).toLocaleString("en-IN"));

export const seconds = (ms) => `${(Number(ms) / 1000).toFixed(1)} s`;

// done / current / todo / failed for each pipeline step.
export function stepStates(status) {
  if (status === "failed") return STATES.map(() => "todo");
  const idx = STATES.indexOf(status);
  // A finished batch shows every step done, not "notified" still pulsing as current.
  return STATES.map((_, i) => (status === "notified" || i < idx ? "done" : i === idx ? "current" : "todo"));
}

// Bars for the funnel, widths on a log scale so 872,224 and 867 are both visible.
export function funnelBars(m) {
  if (!m) return [];
  const rows = [
    { key: "naive", label: "Naive pair checks", sub: "every user × every product", value: m.naive_pairs },
    { key: "class", label: "Class × product pairs", sub: "what we actually evaluated", value: m.class_pairs },
    { key: "mask", label: "Bitwise operations", sub: "AND of four lookups", value: m.mask_ops },
  ];
  const max = Math.log10(Math.max(2, ...rows.map((r) => Number(r.value) || 0)));
  return rows.map((r) => ({
    ...r, text: fmt(r.value),
    pct: Math.max(2, Math.round((Math.log10(Math.max(1, Number(r.value) || 0) + 1) / (max + 0.0001)) * 100)),
  }));
}

// Only claim a saving when there is one (a tiny batch can have more class pairs than users × products).
export function savings(m) {
  if (!m || !(Number(m.naive_pairs) > Number(m.class_pairs))) return null;
  const pct = (1 - Number(m.class_pairs) / Number(m.naive_pairs)) * 100;
  return `${pct.toFixed(pct >= 99 ? 2 : 1)}% fewer checks`;
}

export const shortId = (id) => (id ? String(id).slice(0, 8) : "");
