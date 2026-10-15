// Polite fetching: robots.txt evaluation, content hashing, and response → action mapping.
const crypto = require("crypto");

const USER_AGENT = "ClickPeLoanEngineBot/1.0 (+https://github.com/SaiSakthidar/loan-eligibility-engine)";

function robotsGroups(txt) {
  const groups = [];
  let current = null, lastWasAgent = false;
  for (const raw of String(txt || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === "user-agent") {
      if (!lastWasAgent) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (current && (key === "allow" || key === "disallow")) current.rules.push({ allow: key === "allow", path: value });
    }
  }
  return groups;
}

// n8n 2.x's Code sandbox has no `URL` global, so URLs are handled with these small pure helpers.
const ORIGIN = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)/i;
function pathOf(url) {
  const rest = String(url).replace(ORIGIN, "").replace(/#.*$/, "");
  return rest.startsWith("/") ? rest : "/" + rest;
}
function resolveUrl(location, base) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) return location;
  const origin = (String(base).match(ORIGIN) || [""])[0];
  if (location.startsWith("//")) return origin.split(":")[0] + ":" + location;
  if (location.startsWith("/")) return origin + location;
  const dir = pathOf(base).replace(/[?#].*$/, "").replace(/[^/]*$/, "");
  return origin + dir + location;
}

function patternToRegex(path) {
  const escaped = path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp("^" + (escaped.endsWith("\\$") ? escaped.slice(0, -2) + "$" : escaped));
}

function isAllowed(robotsTxt, url, agent = USER_AGENT) {
  const groups = robotsGroups(robotsTxt);
  const token = agent.split("/")[0].toLowerCase();
  const group = groups.find((g) => g.agents.some((a) => a !== "*" && token.startsWith(a)))
             || groups.find((g) => g.agents.includes("*"));
  if (!group) return true;
  const target = pathOf(url);
  let best = null;
  for (const r of group.rules) {
    if (r.path === "") continue;                       // "Disallow:" with no path allows everything
    if (patternToRegex(r.path).test(target) && (!best || r.path.length > best.path.length
        || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return best ? best.allow : true;
}

const contentHash = (blocks) => crypto.createHash("sha256").update(blocks.join("\n")).digest("hex");

function readResponse(source, response) {
  const status = Number(response.statusCode);
  const headers = Object.fromEntries(Object.entries(response.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (status === 304) return { action: "not_modified" };
  if (status >= 300 && status < 400 && headers.location) {
    return { action: "moved", location: resolveUrl(headers.location, source.url) };
  }
  return status >= 200 && status < 300 ? { action: "ok" } : { action: "error" };
}

module.exports = { USER_AGENT, isAllowed, contentHash, readResponse, pathOf, resolveUrl };
