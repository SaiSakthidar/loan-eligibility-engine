// Generate n8n workflow JSON from tested libraries: Code nodes get the libs inlined.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { workflowA } from "../n8n/src/workflow-a.mjs";

const LIB_DIR = new URL("../n8n/lib/", import.meta.url);

export function inlineLibs(names) {
  return names.map((name) => readFileSync(new URL(`${name}.js`, LIB_DIR), "utf8")
    .replace(/^const \{[^}]*\} = require\("\.\/[^"]+"\);\s*$/gm, "")
    .replace(/^module\.exports = [\s\S]*?;\s*$/gm, "")).join("\n");
}

export const workflowObject = () => workflowA({ inline: inlineLibs });

export function build() {
  const wf = workflowObject();
  mkdirSync(new URL("../n8n/workflows/", import.meta.url), { recursive: true });
  writeFileSync(new URL("../n8n/workflows/A-crawler.json", import.meta.url), JSON.stringify(wf, null, 2) + "\n");
  return wf;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) { build(); console.log("wrote n8n/workflows/A-crawler.json"); }
