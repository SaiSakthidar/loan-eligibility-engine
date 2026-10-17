// Hash → presign → direct S3 POST → poll status. crypto.subtle needs HTTPS (CloudFront) or localhost.
const STATES = ["pending", "processing", "ingested", "matching", "matched", "notified"];
const TERMINAL = new Set(["notified", "failed"]);
const $ = (id) => document.getElementById(id);
const api = (path) => `${window.API_BASE.replace(/\/$/, "")}${path}`;
let activeBatch = null; // only the latest upload may poll and render

async function sha256Hex(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Build DOM nodes with textContent: rejection reasons echo CSV values, so never use innerHTML.
function el(tag, text, className = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function render(batch) {
  const failed = batch.status === "failed";
  const idx = STATES.indexOf(batch.status);
  const pills = STATES.map((s, i) =>
    el("li", s, failed ? "" : i < idx ? "done" : i === idx ? "current" : ""));
  if (failed) pills.push(el("li", "failed", "failed"));
  $("states").replaceChildren(...pills);

  const rows = [["Rows", batch.rows_total], ["Valid", batch.rows_valid], ["Rejected", batch.rows_rejected]];
  $("counts").replaceChildren(...rows.map(([k, v]) => {
    const tr = document.createElement("tr");
    tr.append(el("td", k), el("td", String(v ?? "—")));
    return tr;
  }));
  $("rejections").replaceChildren(
    ...(batch.top_rejections || []).map((r) => el("li", `${r.count} × ${r.reason}`)));
  $("error").textContent = batch.error || "";

  const fmt = (n) => Number(n).toLocaleString("en-IN");
  const m = batch.matching;
  const lines = m ? [["Equivalence classes", fmt(m.classes)], ["Pair checks", `${fmt(m.naive_pairs)} → ${fmt(m.class_pairs)} (${fmt(m.mask_ops)} bitwise ops)`],
    ["Users rewritten", fmt(m.users_changed)], ["Matches written", fmt(m.matches_written)], ["LLM calls", fmt(m.llm_calls)],
    ["Time", `${(Number(m.ms) / 1000).toFixed(1)} s`]] : [["Matching", "Not matched yet"]];
  $("matching").replaceChildren(...lines.map(([k, v]) => {
    const tr = document.createElement("tr");
    tr.append(el("td", k), el("td", String(v)));
    return tr;
  }));
  const n = batch.notified;
  $("notified").textContent = n ? `${fmt(n.emailed_users)} emailed, ${fmt(n.dry_run_matches)} dry-run matches` : "";
}

async function poll(batchId) {
  activeBatch = batchId;
  const started = Date.now();
  while (activeBatch === batchId && Date.now() - started < 10 * 60 * 1000) {
    const res = await fetch(api(`/status/${batchId}`));
    const batch = await res.json();
    if (activeBatch !== batchId) return; // a newer upload took over while we waited
    if (!res.ok) throw new Error(batch.error || `status ${res.status}`);
    render(batch);
    if (TERMINAL.has(batch.status)) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function upload(file) {
  activeBatch = null; // stop any previous poll before starting a new upload
  $("error").textContent = "";
  $("message").textContent = "Hashing…";
  const sha256 = await sha256Hex(file);
  const res = await fetch(api("/upload-url"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename: file.name, size: file.size, sha256 }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `presign failed (${res.status})`);
  if (data.duplicate) {
    $("message").textContent = `Already uploaded — showing batch ${data.batch_id}`;
  } else {
    $("message").textContent = "Uploading…";
    const form = new FormData();
    Object.entries(data.upload.fields).forEach(([k, v]) => form.append(k, v));
    form.append("file", file); // must be the last field
    const up = await fetch(data.upload.url, { method: "POST", body: form });
    if (!up.ok) throw new Error(`S3 upload failed (${up.status})`);
    $("message").textContent = `Uploaded — batch ${data.batch_id}`;
  }
  await poll(data.batch_id);
}

$("file").addEventListener("change", () => { $("upload").disabled = !$("file").files.length; });
$("upload").addEventListener("click", () => {
  upload($("file").files[0]).catch((e) => { $("error").textContent = e.message; });
});
