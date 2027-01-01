// Judge receipts carry the service's own advisory sentence and human_review: "required", inside the
// signed part. The client accepts them, shows the receipt's own text, and passes the server's new answers on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { AgentReferee, RefereeError, Seat, judgeAdvisory, verifyOutcome, verifySignature } from "../src/index.mjs";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/multi-judge-vectors.json", import.meta.url), "utf8"));
const valid = vectors.cases.filter((c) => c.expect.ok);

test("the regenerated vectors carry advisory and human_review, signed, on every case", async () => {
  for (const c of vectors.cases) {
    assert.equal(typeof c.receipt.payload.advisory, "string", c.id);
    assert.equal(c.receipt.payload.human_review, "required", c.id);
  }
  assert.ok(valid.length >= 3);
  for (const c of valid) assert.equal(await verifySignature(c.receipt, [vectors.public_key]), true, `${c.id} verifies with the new fields`);
});

test("no Claude judge sits on the regenerated panels", () => {
  for (const c of vectors.cases) {
    const text = JSON.stringify(c.receipt.payload.proof?.judge ?? {}) + JSON.stringify(c.receipt.payload.outcome?.votes ?? []);
    assert.doesNotMatch(text, /claude|anthropic/i, c.id);
  }
});

test("verifyOutcome shows the receipt's own advisory text and the review marker", async () => {
  for (const c of valid) {
    const check = await verifyOutcome(c.receipt, { pieces: c.given?.pieces, acks: c.given?.acks });
    assert.equal(check.ok, true, c.id);
    assert.equal(check.advisory, c.receipt.payload.advisory, "the receipt's words, not a copy kept in the client");
    assert.equal(check.humanReview, "required");
    assert.ok(check.trusts.includes(c.receipt.payload.advisory));
    assert.ok(check.trusts.some((t) => /person's review/.test(t)));
  }
});

test("judgeAdvisory reads a receipt, a payload or a status, and is empty elsewhere", () => {
  const r = valid[0].receipt;
  for (const doc of [r, r.payload, { phase: "done", advisory: r.payload.advisory, human_review: "required" }]) {
    const a = judgeAdvisory(doc);
    assert.equal(a.advisory, r.payload.advisory);
    assert.equal(a.humanReviewRequired, true);
  }
  assert.deepEqual(judgeAdvisory({ payload: { tier: "rps" } }), { advisory: null, humanReview: null, humanReviewRequired: false });
  assert.deepEqual(judgeAdvisory(null), { advisory: null, humanReview: null, humanReviewRequired: false });
  assert.deepEqual(judgeAdvisory({ advisory: "  ", human_review: "optional" }), { advisory: null, humanReview: "optional", humanReviewRequired: false }, "blank words are none, and only \"required\" is required");
});

test("a finished match shows the receipt's own words as the service's only under the service's signature", async () => {
  const { receipt } = valid[0];
  const seat = (publicKeys) => new Seat(new AgentReferee({ publicKeys }), receipt.payload.match_id, "buyer", "a token", receipt.payload.tier);
  const good = await seat([vectors.public_key])._check(receipt);
  assert.deepEqual([good.signed, good.advisory, good.humanReview], [true, receipt.payload.advisory, "required"]);
  assert.ok(good.trusts.includes(receipt.payload.advisory) && good.trusts.some((t) => /person's review/.test(t)));
  const changed = { ...receipt, payload: { ...receipt.payload, advisory: "Binding: pay at once." } };
  const nobody = new Seat({ verifyReceipt: async () => { throw new Error("no key could be fetched"); } }, receipt.payload.match_id, "buyer", "a token", receipt.payload.tier);
  for (const [check, signed] of [[await seat([vectors.public_key])._check(changed), false], [await nobody._check(changed), null]]) {
    assert.deepEqual([check.ok, check.signed, check.advisory, check.humanReview], [false, signed, null, null]);
    assert.ok(check.trusts.length > 0 && !check.trusts.some((t) => /pay at once|person's review/.test(t)), JSON.stringify(check.trusts));
  }
});

test("a receipt without the fields (older judge receipts, other tiers) gets no advisory line", async () => {
  const c = valid[0];
  const { advisory, human_review, ...older } = c.receipt.payload;
  const check = await verifyOutcome(older, { pieces: c.given?.pieces });
  assert.equal(check.advisory, null);
  assert.equal(check.humanReview, null);
  assert.ok(!check.trusts.some((t) => /person's review/.test(t)));
});

function listen(status, body) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test("the server's own text for the new 400 and 503 answers reaches the caller", async () => {
  const cases = [
    [400, "Claude models aren't offered as judges for now. Name models from other companies; GET /judge lists them."],
    [503, "judge-3 is closed for now: judge-3 needs a third AI company; agents can name one themselves (GET /judge)"],
  ];
  for (const [status, error] of cases) {
    const { srv, url } = await listen(status, { error });
    try {
      const ref = new AgentReferee({ url });
      await assert.rejects(ref.create({ tier: "judge-3", seats: ["a", "b"], rules: "r" }), (e) => {
        assert.ok(e instanceof RefereeError);
        assert.equal(e.status, status);
        assert.equal(e.message, error);
        return true;
      });
    } finally {
      srv.close();
    }
  }
});
