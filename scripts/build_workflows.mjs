// Generate n8n workflow JSON from tested libraries: Code nodes get the libs inlined.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { workflowA } from "../n8n/src/workflow-a.mjs";
import { workflowB } from "../n8n/src/workflow-b.mjs";

const LIB_DIR = new URL("../n8n/lib/", import.meta.url);

export function inlineLibs(names) {
  return names.map((name) => readFileSync(new URL(`${name}.js`, LIB_DIR), "utf8")
    .replace(/^const \{[^}]*\} = require\("\.\/[^"]+"\);\s*$/gm, "")
    .replace(/^module\.exports = [\s\S]*?;\s*$/gm, "")).join("\n");
}

export const workflowObject = (ids = {}) => workflowA({ inline: inlineLibs, ids });
export const workflowBObject = (ids = {}) => workflowB({ ids });

export function build() {
  const wf = workflowObject();
  mkdirSync(new URL("../n8n/workflows/", import.meta.url), { recursive: true });
  writeFileSync(new URL("../n8n/workflows/A-crawler.json", import.meta.url), JSON.stringify(wf, null, 2) + "\n");
  writeFileSync(new URL("../n8n/workflows/B-matcher.json", import.meta.url), JSON.stringify(workflowBObject(), null, 2) + "\n");
  return wf;
}

// `node scripts/build_workflows.mjs --deploy OUT.json` binds ids from N8N_WORKFLOW_A_ID / N8N_CRED_POSTGRES_ID /
// N8N_CRED_GEMINI_ID for an in-place CLI import. The committed file is always the generic build.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const deployIdx = process.argv.indexOf("--deploy");
  if (deployIdx > 0) {
    const ids = { workflow: process.env.N8N_WORKFLOW_A_ID, workflowB: process.env.N8N_WORKFLOW_B_ID,
                  postgres: process.env.N8N_CRED_POSTGRES_ID, gemini: process.env.N8N_CRED_GEMINI_ID };
    const which = process.argv.includes("--which") ? process.argv[process.argv.indexOf("--which") + 1] : "a";
    writeFileSync(process.argv[deployIdx + 1], JSON.stringify(which === "b" ? workflowBObject(ids) : workflowObject(ids), null, 2) + "\n");
    console.log(`wrote deploy build ${process.argv[deployIdx + 1]}`);
  } else { build(); console.log("wrote n8n/workflows/A-crawler.json"); }
}
