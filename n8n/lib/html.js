// Readable text from raw HTML without a DOM: n8n Code nodes have no HTML parser available.
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", rupee: "₹" };
const DROP = /<(script|style|noscript|svg|nav|header|footer)\b[\s\S]*?<\/\1\s*>/gi;
const BLOCK = /<(p|li|td|th|h[1-4])\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const squash = (s) => s.replace(/\s+/g, " ").trim();
const textOf = (fragment) => squash(decodeEntities(fragment.replace(/<[^>]+>/g, " ")));

// Blocks of >= minWords words with their nearest preceding h1-h4 heading as `section`.
function sectionedBlocks(html, minWords = 3) {
  const body = html.replace(DROP, " ");
  const out = [], seen = new Set();
  let section = "";
  for (const m of body.matchAll(BLOCK)) {
    const text = textOf(m[2]);
    if (/^h[1-4]$/i.test(m[1])) section = text;
    if (text.split(" ").length >= minWords && !seen.has(text)) { seen.add(text); out.push({ text, section }); }
  }
  return out;
}

const textBlocks = (html, minWords = 3) => sectionedBlocks(html, minWords).map((b) => b.text);

function tables(html) {
  const body = html.replace(DROP, " ");
  return [...body.matchAll(/<table\b[\s\S]*?<\/table\s*>/gi)].map((t) =>
    [...t[0].matchAll(/<tr\b[\s\S]*?<\/tr\s*>/gi)]
      .map((tr) => [...tr[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]\s*>/gi)].map((c) => textOf(c[1])))
      .filter((row) => row.length));
}

module.exports = { decodeEntities, textOf, textBlocks, sectionedBlocks, tables };
