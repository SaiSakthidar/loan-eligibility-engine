// Generate n8n workflow JSON from tested libraries: Code nodes get the libs inlined.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { workflowA } from "../n8n/src/workflow-a.mjs";
import { workflowB } from "../n8n/src/workflow-b.mjs";
import { workflowC } from "../n8n/src/workflow-c.mjs";
import { workflowS } from "../n8n/src/workflow-s.mjs";
import { workflowE } from "../n8n/src/workflow-e.mjs";

const LIB_DIR = new URL("../n8n/lib/", import.meta.url);

export function inlineLibs(names) {
  return names.map((name) => readFileSync(new URL(`${name}.js`, LIB_DIR), "utf8")
    .replace(/^const \{[^}]*\} = require\("\.\/[^"]+"\);\s*$/gm, "")
    .replace(/^module\.exports = [\s\S]*?;\s*$/gm, "")).join("\n");
}

export const workflowObject = (ids = {}) => workflowA({ inline: inlineLibs, ids });
export const workflowBObject = (ids = {}) => workflowB({ ids });
export const workflowCObject = (ids = {}) => workflowC({ inline: inlineLibs, ids });
export const workflowSObject = (ids = {}) => workflowS({ ids });
export const workflowEObject = (ids = {}) => workflowE({ ids });

export function build() {
  const wf = workflowObject();
  mkdirSync(new URL("../n8n/workflows/", import.meta.url), { recursive: true });
  writeFileSync(new URL("../n8n/workflows/A-crawler.json", import.meta.url), JSON.stringify(wf, null, 2) + "\n");
  writeFileSync(new URL("../n8n/workflows/B-matcher.json", import.meta.url), JSON.stringify(workflowBObject(), null, 2) + "\n");
  writeFileSync(new URL("../n8n/workflows/C-notifier.json", import.meta.url), JSON.stringify(workflowCObject(), null, 2) + "\n");
  writeFileSync(new URL("../n8n/workflows/S-sweep.json", import.meta.url), JSON.stringify(workflowSObject(), null, 2) + "\n");
  writeFileSync(new URL("../n8n/workflows/E-errors.json", import.meta.url), JSON.stringify(workflowEObject(), null, 2) + "\n");
  return wf;
}

// `node scripts/build_workflows.mjs --deploy OUT.json` binds ids from N8N_WORKFLOW_A_ID / N8N_CRED_POSTGRES_ID /
// N8N_CRED_GEMINI_ID for an in-place CLI import. The committed file is always the generic build.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const deployIdx = process.argv.indexOf("--deploy");
  if (deployIdx > 0) {
    const ids = { workflow: process.env.N8N_WORKFLOW_A_ID, workflowB: process.env.N8N_WORKFLOW_B_ID,
                  workflowC: process.env.N8N_WORKFLOW_C_ID, workflowS: process.env.N8N_WORKFLOW_S_ID,
                  workflowE: process.env.N8N_WORKFLOW_E_ID, postgres: process.env.N8N_CRED_POSTGRES_ID,
                  gemini: process.env.N8N_CRED_GEMINI_ID, ses: process.env.N8N_CRED_SES_ID,
                  fromEmail: process.env.N8N_FROM_EMAIL, inboxes: (process.env.N8N_TEST_INBOXES || "").split(",").filter(Boolean) };
    const which = process.argv.includes("--which") ? process.argv[process.argv.indexOf("--which") + 1] : "a";
    writeFileSync(process.argv[deployIdx + 1], JSON.stringify(which === "b" ? workflowBObject(ids) : which === "c" ? workflowCObject(ids) : which === "s" ? workflowSObject(ids) : which === "e" ? workflowEObject(ids) : workflowObject(ids), null, 2) + "\n");
    console.log(`wrote deploy build ${process.argv[deployIdx + 1]}`);
  } else { build(); console.log("wrote n8n/workflows/A-crawler.json"); }
}
