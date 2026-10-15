import { test } from "node:test";
import assert from "node:assert/strict";
import { lib } from "./helpers.mjs";

const { PROTOTYPES, EMBED_MODEL, buildEmbedRequest, classifyByMeaning, cosine, dedupeNotes } = lib("semantic");
const nProto = PROTOTYPES.needs_unknown_data.length + PROTOTYPES.noise.length;

test("cosine similarity", () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
});

test("embed request lists prototypes first, then sentences, for the embedding model", () => {
  const req = buildEmbedRequest(["Graduate or diploma required"]);
  assert.equal(req.requests.length, nProto + 1);
  assert.equal(req.requests[0].model, EMBED_MODEL);
  assert.equal(req.requests.at(-1).content.parts[0].text, "Graduate or diploma required");
});

test("each sentence takes its nearest category; weak or ambiguous matches are noise", () => {
  // Fake 2-D embedding space: x-axis = needs_unknown_data, y-axis = noise.
  const protoVecs = [...PROTOTYPES.needs_unknown_data.map(() => [1, 0]), ...PROTOTYPES.noise.map(() => [0, 1])];
  const response = { embeddings: [...protoVecs, [0.95, 0.1], [0.1, 0.9], [0.7, 0.7]].map((values) => ({ values })) };
  const out = classifyByMeaning(["Graduate or diploma", "Apply now!", "Ambiguous"], response);
  assert.deepEqual(out.map((o) => o.category), ["needs_unknown_data", "noise", "noise"]);
  assert.ok(out.every((o) => o.classified_by === "embedding"));
});

test("near-duplicate notes collapse to the first occurrence", () => {
  const notes = ["At least one year of work experience", "Minimum 1 year work experience", "Graduate degree required"];
  assert.deepEqual(dedupeNotes(notes, [[1, 0], [0.99, 0.05], [0, 1]]), ["At least one year of work experience", "Graduate degree required"]);
});
