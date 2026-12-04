// review-5x3 and review-5x3-max receipts (review-multi-v1), checked against vectors made by the server's own receipt code
// (test/fixtures/review-5x3-vectors.json, from scripts/gen-5x3-vectors.mjs run on agent-referee-server's src/multipart.ts:
// each failing vector is the service's own payload with one rule broken, then signed, so the signature checks out and
// only that rule can fail it).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AgentReferee, verifyReviewOutcome, verifySignature } from "../src/index.mjs";

const vx = JSON.parse(readFileSync(new URL("./fixtures/review-5x3-vectors.json", import.meta.url), "utf8"));
const keys = [vx.public_key];
const check = async (c, opts = { task: c.given.task, pieces: c.given.pieces }) => {
  const signed = await verifySignature(c.receipt, keys);
  const r = await verifyReviewOutcome(c.receipt, opts);
  return { ok: signed && r.ok, signed, problems: r.problems };
};

test("every review-5x3 vector gives the expected result", async () => {
  assert.equal(vx.cases.length, 17);
  for (const c of vx.cases) {
    const r = await check(c);
    assert.equal(r.ok, c.expect.ok, `${c.id}: ${JSON.stringify(r.problems)}`);
    assert.equal(r.signed, true, `${c.id}: every vector is signed with the run's key`);
    if (c.expect.ok) {
      assert.deepEqual(r.problems, []);
      assert.equal(c.receipt.payload.result.verdict, c.expect.verdict);
    }
  }
});

test("each failing review-5x3 vector fails for its own reason", async () => {
  const want = {
    "four-votes": /Expected 5 reviewer votes/,
    "same-company": /five different AI companies/,
    "efforts-on-5x3": /A review-5x3 receipt records no reviewer efforts/,
    "max-without-efforts": /records each reviewer's effort/,
    "max-effort-missing": /effort recorded for .* is missing or malformed/,
    "max-effort-bad-level": /effort recorded for .* is missing or malformed/,
    "wrong-verdict": /the verdict should be/,
    "two-pieces": /lists 3 pieces; this one lists 2/,
    "not-majority": /decided by majority; this receipt names another rule/,
    "wrong-tally": /The vote tally doesn't match the votes/,
    "wrong-unanimous": /unanimous flag doesn't match the votes/,
    "max-effort-bad-max-tokens": /effort recorded for .* is missing or malformed/,
    "max-effort-off-panel": /reviewers\.efforts names a model that isn't on the panel/,
  };
  // Every failing vector has its reason here, so a new one can't be added without one.
  assert.deepEqual(vx.cases.filter((c) => !c.expect.ok).map((c) => c.id).sort(), Object.keys(want).sort());
  for (const [id, re] of Object.entries(want)) {
    const c = vx.cases.find((x) => x.id === id);
    const r = await check(c);
    assert.ok(r.problems.some((m) => re.test(m)), `${id}: ${JSON.stringify(r.problems)}`);
  }
});

test("the tier asked for must match: a review-5x3 receipt isn't a review-5x3-max", async () => {
  const c = vx.cases.find((x) => x.id === "valid-5x3");
  const r = await verifyReviewOutcome(c.receipt, { task: c.given.task, pieces: c.given.pieces, tier: "review-5x3-max" });
  assert.ok(r.problems.includes("This review is review-5x3, not review-5x3-max."));
  const ok = await verifyReviewOutcome(c.receipt, { task: c.given.task, pieces: c.given.pieces, tier: "review-5x3" });
  assert.deepEqual(ok.problems, []);
});

test("review() takes the new tiers with exactly 3 pieces and refuses output, before sending", async () => {
  let sent = 0;
  const ref = new AgentReferee({ url: "https://example.invalid", fetch: async () => { sent++; throw new Error("not reached"); }, publicKeys: keys });
  for (const tier of ["review-5x3", "review-5x3-max"]) {
    await assert.rejects(ref.review({ tier, task: "t".repeat(20), output: "x" }), /takes the work as pieces/);
    await assert.rejects(ref.review({ tier, task: "t".repeat(20), pieces: [{ text: "a" }, { text: "b" }] }), /exactly 3 pieces/);
  }
  assert.equal(sent, 0);
});

test("review-5x3-max: more bad answer rooms and an effort off the panel, each named (payloads edited offline, beside the signed vectors)", async () => {
  // verifyReviewOutcome takes a receipt or its bare payload (src/index.mjs: `receipt?.payload ?? receipt`); signatures are
  // verifySignature's, checked on the signed vectors above.
  const c = vx.cases.find((x) => x.id === "valid-5x3-max");
  const opts = { task: c.given.task, pieces: c.given.pieces };
  const m0 = c.receipt.payload.reviewers.models[0];
  for (const bad of [0, -5, 1.5, "24000", null]) {
    const p = structuredClone(c.receipt.payload);
    p.reviewers.efforts[m0].max_tokens = bad;
    const r = await verifyReviewOutcome(p, opts);
    assert.ok(r.problems.some((m) => /effort recorded for .* is missing or malformed/.test(m)), `max_tokens ${bad}: ${JSON.stringify(r.problems)}`);
  }
  const p = structuredClone(c.receipt.payload);
  p.reviewers.efforts["someone/else"] = { level: "high", max_tokens: 24000 };
  const r = await verifyReviewOutcome(p, opts);
  assert.ok(r.problems.includes("reviewers.efforts names a model that isn't on the panel."), JSON.stringify(r.problems));
  const fine = await verifyReviewOutcome(structuredClone(c.receipt.payload), opts);
  assert.deepEqual(fine.problems, []);
});
