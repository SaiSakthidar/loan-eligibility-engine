import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { isAllowed, contentHash, readResponse, USER_AGENT } = lib("fetch");
const SRC = { source_id: 7, url: "https://www.kotak.com/en/personal-loan/eligibility.html" };

test("robots: Disallow under the * group blocks matching paths only", () => {
  const robots = "User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /myaccount\nDisallow: /*-partners.html\nAllow: /";
  assert.equal(isAllowed(robots, "https://x.com/personal-loan-interest-rate.html"), true);
  assert.equal(isAllowed(robots, "https://x.com/myaccount/login"), false);
  assert.equal(isAllowed(robots, "https://x.com/a/b-partners.html"), false);
});

test("robots: a specific group for our agent overrides *", () => {
  const robots = "User-agent: *\nAllow: /\n\nUser-agent: ClickPeLoanEngineBot\nDisallow: /loans/";
  assert.equal(isAllowed(robots, "https://x.com/loans/pl"), false);
});

test("robots: longest match wins between Allow and Disallow", () => {
  const robots = "User-agent: *\nDisallow: /loans/\nAllow: /loans/personal-loan/";
  assert.equal(isAllowed(robots, "https://x.com/loans/personal-loan/eligibility"), true);
  assert.equal(isAllowed(robots, "https://x.com/loans/home"), false);
});

test("robots: missing or empty robots.txt allows everything", () => {
  assert.equal(isAllowed("", "https://x.com/anything"), true);
  assert.equal(isAllowed(null, "https://x.com/anything"), true);
});

test("content hash depends on block text only (Review Focus #2)", () => {
  assert.equal(contentHash(["a", "b"]), contentHash(["a", "b"]));
  assert.notEqual(contentHash(["a", "b"]), contentHash(["a", "c"]));
  assert.match(contentHash(["a"]), /^[0-9a-f]{64}$/);
});

test("responses map to actions; redirects are never followed", () => {
  assert.deepEqual(readResponse(SRC, { statusCode: 200, headers: {}, body: "<p>x</p>" }), { action: "ok" });
  assert.deepEqual(readResponse(SRC, { statusCode: 304, headers: {} }), { action: "not_modified" });
  assert.deepEqual(readResponse(SRC, { statusCode: 301, headers: { location: "https://www.kotak.bank.in/en/pl/eligibility.html" } }),
                   { action: "moved", location: "https://www.kotak.bank.in/en/pl/eligibility.html" });
  assert.deepEqual(readResponse(SRC, { statusCode: 302, headers: { location: "/en/new.html" } }),
                   { action: "moved", location: "https://www.kotak.com/en/new.html" });
  assert.deepEqual(readResponse(SRC, { statusCode: 404, headers: {} }), { action: "error" });
});

test("user agent identifies the bot and links the repo", () => {
  assert.match(USER_AGENT, /^ClickPeLoanEngineBot\/1\.0 \(\+https:\/\/github\.com\//);
});

test("url helpers work without the URL global (n8n's sandbox lacks it)", () => {
  const { pathOf, resolveUrl } = lib("fetch");
  assert.equal(pathOf("https://x.com/loans/pl?x=1#frag"), "/loans/pl?x=1");
  assert.equal(pathOf("https://x.com"), "/");
  assert.equal(resolveUrl("/en/new.html", "https://www.kotak.com/en/a/b.html"), "https://www.kotak.com/en/new.html");
  assert.equal(resolveUrl("https://other.in/p", "https://x.com/a"), "https://other.in/p");
  assert.equal(resolveUrl("c.html", "https://x.com/a/b.html"), "https://x.com/a/c.html");
});
