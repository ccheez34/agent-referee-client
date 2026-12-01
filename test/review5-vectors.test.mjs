// The review-5 vectors from the server's own code (5.0's 0723, review5-vectors.json f1e49a462ce2): every valid case
// passes verifySignature and verifyReviewOutcome with its own task and output; every bad case is refused by one of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifySignature, verifyReviewOutcome } from "../src/index.mjs";

const v = JSON.parse(await readFile(new URL("./fixtures/review5-vectors.json", import.meta.url), "utf8"));

test("review-5 vectors: 13 cases, the three valid ones pass, every bad one is caught", async () => {
  assert.equal(v.cases.length, 13);
  for (const c of v.cases) {
    const sig = await verifySignature(c.receipt, [v.public_key]);
    const out = await verifyReviewOutcome(c.receipt, { task: c.given.task, output: c.given.output });
    if (c.expect.ok) {
      assert.equal(sig, true, `${c.id}: signature`);
      assert.deepEqual(out.problems, [], `${c.id}: ${out.problems.join("; ")}`);
      assert.equal(c.receipt.payload.result.verdict, c.expect.verdict, c.id);
    } else {
      assert.ok(!sig || !out.ok, `${c.id} passed every check (${c.expect.reason})`);
      if (c.id !== "bad-signature") assert.equal(sig, true, `${c.id}: its signature is good; the outcome check must catch it`);
    }
  }
});

test("review-5: the client sends it to /review-5 and checks the answer; a wrong tier or pieces cost nothing", async () => {
  const { AgentReferee } = await import("../src/index.mjs");
  const valid = v.cases.find((c) => c.id === "valid-split");
  const sent = [];
  const fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    const r = valid.receipt;
    return new Response(JSON.stringify({ review_id: r.payload.review_id, tier: "review-5", result: r.payload.result, votes: r.payload.votes, receipt: r }), { status: 200 });
  };
  const ref = new AgentReferee({ url: "https://example.test", fetch, publicKeys: [v.public_key] });
  const out = await ref.review({ tier: "review-5", task: valid.given.task, output: valid.given.output });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].url.endsWith("/review-5"), sent[0].url);
  assert.equal(out.check.ok, true, out.check.problems?.join("; "));
  await assert.rejects(ref.review({ tier: "review-6", task: "t", output: "o" }), /tier must be one of/);
  await assert.rejects(ref.review({ tier: "review-5", task: "t", pieces: [{ text: "a" }] }), /pieces are for the multi-part tiers/);
  assert.equal(sent.length, 1, "nothing more was sent");
});

test("review-5: a unanimous flag that doesn't match the five votes is refused (no vector has one; made here)", async () => {
  const c = structuredClone(v.cases.find((x) => x.id === "valid-pass"));
  c.receipt.payload.result.unanimous = true; // 4 pass + 1 needs_changes is not unanimous
  const out = await verifyReviewOutcome(c.receipt, { task: c.given.task, output: c.given.output });
  assert.equal(out.ok, false);
  assert.ok(out.problems.some((p) => /unanimous/.test(p)), out.problems.join("; "));
});
