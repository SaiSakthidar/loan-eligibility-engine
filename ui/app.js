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

function render(batch) {
  const failed = batch.status === "failed";
  const idx = STATES.indexOf(batch.status);
  $("states").innerHTML = STATES.map((s, i) => {
    const cls = failed ? "" : i < idx ? "done" : i === idx ? "current" : "";
    return `<li class="${cls}">${s}</li>`;
  }).join("") + (failed ? `<li class="failed">failed</li>` : "");
  const rows = [["Rows", batch.rows_total], ["Valid", batch.rows_valid], ["Rejected", batch.rows_rejected]];
  $("counts").innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v ?? "—"}</td></tr>`).join("");
  $("rejections").innerHTML = (batch.top_rejections || [])
    .map((r) => `<li>${r.count} × ${r.reason}</li>`).join("");
  $("error").textContent = batch.error || "";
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
