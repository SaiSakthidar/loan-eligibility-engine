const base = () => (window.API_BASE || "").replace(/\/$/, "");

export async function sha256Hex(file) {
  // crypto.subtle needs HTTPS (CloudFront) or localhost.
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function json(res, what) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${what} failed (${res.status})`);
  return data;
}

export async function presign(file, sha256) {
  const res = await fetch(`${base()}/upload-url`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename: file.name, size: file.size, sha256 }),
  });
  return json(res, "presign");
}

export async function uploadToS3(upload, file, onProgress) {
  const form = new FormData();
  Object.entries(upload.fields).forEach(([k, v]) => form.append(k, v));
  form.append("file", file); // must be the last field
  await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", upload.url);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`S3 upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("S3 upload failed (network)"));
    xhr.send(form);
  });
}

export async function getStatus(batchId) {
  return json(await fetch(`${base()}/status/${batchId}`), "status");
}
