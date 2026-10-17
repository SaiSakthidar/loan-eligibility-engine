import React, { useCallback, useEffect, useRef, useState } from "react";
import { getStatus, presign, sha256Hex, uploadToS3 } from "./api.js";
import { STATES, STATE_LABELS, TERMINAL, fmt, funnelBars, savings, seconds, shortId, stepStates } from "./format.js";

const RECENT_KEY = "clickpe.recent";
const readRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } };
const writeRecent = (list) => { try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 5))); } catch { /* storage may be blocked */ } };

function useBatch(batchId) {
  const [batch, setBatch] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!batchId) { setBatch(null); return undefined; }
    let stop = false;
    const started = Date.now();
    (async () => {
      while (!stop && Date.now() - started < 10 * 60 * 1000) {
        try {
          const b = await getStatus(batchId);
          if (stop) return;
          setBatch(b); setError("");
          if (TERMINAL.has(b.status)) return;
        } catch (e) { if (!stop) setError(e.message); }
        await new Promise((r) => setTimeout(r, 2000));
      }
    })();
    return () => { stop = true; };
  }, [batchId]);
  return { batch, error };
}

function Header() {
  return (
    <header className="hero">
      <div className="brand"><span className="logo">✓</span> Loan Eligibility Engine</div>
      <h1>From a CSV to a personalised offer, in one pipeline.</h1>
      <p className="sub">Upload your users. We store them, match every one against live lender criteria with bitmasks, and email a representative sample. Watch each stage happen.</p>
      <ol className="flow" aria-label="Pipeline">
        {["CSV", "S3", "SQS", "Ingest λ", "RDS", "n8n", "SES"].map((s, i, a) => (
          <li key={s}>{s}{i < a.length - 1 && <span className="arrow" aria-hidden="true">→</span>}</li>
        ))}
      </ol>
    </header>
  );
}

function Dropzone({ onFile, busy, message, progress }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  const pick = (files) => files && files[0] && onFile(files[0]);
  return (
    <section className="card">
      <div
        className={`drop ${over ? "over" : ""} ${busy ? "busy" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); if (!busy) pick(e.dataTransfer.files); }}
        onClick={() => !busy && input.current.click()}
        role="button" tabIndex={0}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !busy && input.current.click()}
      >
        <div className="drop-icon" aria-hidden="true">⇪</div>
        <strong>{busy ? message : "Drop a users CSV here, or click to choose"}</strong>
        <span className="hint">{busy ? "Hang on, this takes a moment" : "user_id, name, email, monthly_income, credit_score, employment_status, age, city…"}</span>
        {progress !== null && <div className="bar"><div className="bar-fill" style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
        <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={(e) => pick(e.target.files)} />
      </div>
    </section>
  );
}

function Stepper({ status }) {
  const states = stepStates(status);
  const failed = status === "failed";
  return (
    <ol className="stepper" aria-label="Batch progress">
      {STATES.map((s, i) => (
        <li key={s} className={states[i]}>
          <span className="dot">{states[i] === "done" ? "✓" : i + 1}</span>
          <span className="step-label">{STATE_LABELS[s]}</span>
        </li>
      ))}
      {failed && <li className="failed"><span className="dot">!</span><span className="step-label">Failed</span></li>}
    </ol>
  );
}

const Stat = ({ label, value, tone }) => (
  <div className={`stat ${tone || ""}`}><div className="stat-value">{value}</div><div className="stat-label">{label}</div></div>
);

function Funnel({ matching, status }) {
  if (!matching) {
    return <p className="muted">{status === "matching" ? "Matching in progress…" : "Not matched yet."}</p>;
  }
  const bars = funnelBars(matching);
  const saved = savings(matching);
  return (
    <div>
      <div className="funnel-head">
        <span>{fmt(matching.classes)} equivalence classes · {fmt(matching.products)} products · {fmt(matching.users_in_scope)} users in scope</span>
        {saved && <span className="chip good">{saved}</span>}
      </div>
      {bars.map((b) => (
        <div className="frow" key={b.key}>
          <div className="flabel"><strong>{b.label}</strong><span>{b.sub}</span></div>
          <div className="ftrack"><div className={`ffill ${b.key}`} style={{ width: `${b.pct}%` }} /></div>
          <div className="fvalue">{b.text}</div>
        </div>
      ))}
      <div className="stats small">
        <Stat label="Users rewritten" value={fmt(matching.users_changed)} />
        <Stat label="Matches written" value={fmt(matching.matches_written)} />
        <Stat label="LLM calls" value={fmt(matching.llm_calls)} tone="good" />
        <Stat label="Matching time" value={seconds(matching.ms)} />
      </div>
    </div>
  );
}

function Results({ batch, error }) {
  const rej = batch.top_rejections || [];
  const n = batch.notified;
  return (
    <>
      <section className="card">
        <div className="card-head"><h2>Pipeline</h2><code title={batch.batch_id}>batch {shortId(batch.batch_id)}</code></div>
        <Stepper status={batch.status} />
        {(batch.error || error) && <p className="error">{batch.error || error}</p>}
        <div className="stats">
          <Stat label="Rows" value={fmt(batch.rows_total)} />
          <Stat label="Valid" value={fmt(batch.rows_valid)} tone="good" />
          <Stat label="Rejected" value={fmt(batch.rows_rejected)} tone={Number(batch.rows_rejected) ? "warn" : ""} />
        </div>
        {rej.length > 0 && (
          <details className="rejections">
            <summary>Why rows were rejected</summary>
            <ul>{rej.map((r) => <li key={r.reason}><b>{fmt(r.count)}</b> × {r.reason}</li>)}</ul>
          </details>
        )}
      </section>

      <section className="card">
        <div className="card-head"><h2>Matching funnel</h2><span className="muted">users are grouped into classes; each class is matched once</span></div>
        <Funnel matching={batch.matching} status={batch.status} />
      </section>

      <section className="card">
        <div className="card-head"><h2>Notifications</h2><span className="muted">SES sandbox · test inboxes only</span></div>
        {n ? (
          <div className="stats">
            <Stat label="Emails sent" value={fmt(n.emailed_users)} tone="good" />
            <Stat label="Matches recorded as dry-run" value={fmt(n.dry_run_matches)} />
          </div>
        ) : <p className="muted">No notifications yet.</p>}
      </section>
    </>
  );
}

export default function App() {
  const [batchId, setBatchId] = useState(null);
  const [phase, setPhase] = useState({ busy: false, message: "", progress: null });
  const [uploadError, setUploadError] = useState("");
  const [recent, setRecent] = useState(readRecent);
  const { batch, error } = useBatch(batchId);

  const remember = useCallback((id, name) => {
    setRecent((prev) => { const next = [{ id, name }, ...prev.filter((r) => r.id !== id)]; writeRecent(next); return next.slice(0, 5); });
  }, []);

  const onFile = useCallback(async (file) => {
    setUploadError(""); setBatchId(null);
    try {
      setPhase({ busy: true, message: "Hashing file…", progress: null });
      const sha = await sha256Hex(file);
      setPhase({ busy: true, message: "Requesting upload…", progress: null });
      const data = await presign(file, sha);
      if (!data.duplicate) {
        setPhase({ busy: true, message: `Uploading ${file.name}…`, progress: 0 });
        await uploadToS3(data.upload, file, (p) => setPhase((s) => ({ ...s, progress: p })));
      }
      remember(data.batch_id, file.name);
      setBatchId(data.batch_id);
      setPhase({ busy: false, message: data.duplicate ? "Already uploaded — showing the existing batch." : "Uploaded.", progress: null });
    } catch (e) {
      setUploadError(e.message);
      setPhase({ busy: false, message: "", progress: null });
    }
  }, [remember]);

  return (
    <main>
      <Header />
      <Dropzone onFile={onFile} busy={phase.busy} message={phase.message} progress={phase.progress} />
      {uploadError && <p className="error banner">{uploadError}</p>}
      {!phase.busy && phase.message && <p className="note">{phase.message}</p>}
      {recent.length > 0 && (
        <div className="recent">
          <span className="muted">Recent:</span>
          {recent.map((r) => (
            <button key={r.id} className={`chip btn ${r.id === batchId ? "active" : ""}`} onClick={() => setBatchId(r.id)} title={r.id}>
              {r.name} · {shortId(r.id)}
            </button>
          ))}
        </div>
      )}
      {batch ? <Results batch={batch} error={error} /> : batchId && <p className="note">Loading batch…</p>}
      <footer>Pre-qualification only. Rates are estimates. Built with Serverless, RDS Postgres, n8n and SES.</footer>
    </main>
  );
}
