import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export const fixture = (name) =>
  gunzipSync(readFileSync(new URL(`../fixtures/crawl/${name}.html.gz`, import.meta.url))).toString("utf8");
export const lib = (name) => require(`../../n8n/lib/${name}.js`);
