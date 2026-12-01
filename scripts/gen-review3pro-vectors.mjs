// review-3-pro vectors, adapted by 3.0 from gen-review5-vectors.mjs (server 06a62fb): three top models from three
// companies, a verdict by 2 of 3, else split. The fixture in this repo was made with it at server ce556b7. Same method:
// computed by the server's own code so the JS and Python clients and the MCP are tested against the same bytes. Run
// again whenever the format changes, from the server repo's root (it imports ../src/*.ts), with this file copied
// into the server's scripts/ folder:
//
//   node --experimental-strip-types scripts/gen-review3pro-vectors.mjs test/fixtures/review3pro-vectors.json
//
// Every receipt is signed with a throwaway key made for this run (its public key is in the file). Each case says what a
// verifier given that receipt plus the listed task and output must conclude: ok, or not ok and why.
//
// review-3-pro is like review-3 here: if any reviewer fails, the whole review fails (502, nothing charged) and no receipt
// is made, so a receipt with two votes is always a bad receipt.
import { writeFile } from "node:fs/promises";

const rv = await import("../src/review.ts");
const { sha256Hex } = await import("../src/logic.ts");
const { signReceipt } = await import("../src/receipt.ts");

const outPath = process.argv[2] ?? "test/fixtures/review3pro-vectors.json";
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const b64 = (b) => Buffer.from(b).toString("base64");
const SIGNING_KEY = b64(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
const PUBLIC_KEY = b64(await crypto.subtle.exportKey("raw", kp.publicKey));
const sign = (payload) => signReceipt(payload, SIGNING_KEY, PUBLIC_KEY);

const task = "Review the handoff: every fact must match the code, and every open item must be listed.";
const output = "What's live: version 0114e273.\r\nOpen items: review-5 (team-only), the price look by Wed Dec 2. 漢字 😀";
const commitment = await rv.reviewCommitment("review-3-pro", {}); // the shipped default three
const models = commitment.models;
const vote = (i, verdict) => ({ reviewer: i + 1, model: models[i], verdict, confidence: "high", issues: verdict === "pass" ? [] : [`A problem reviewer ${i + 1} found.`], reasoning: "Short reasoning." });
const make = (verdicts, extra = {}) =>
  rv.reviewPayload({ tier: "review-3-pro", input: { task, output, title: "Handoff v6" }, commitment, votes: verdicts.map((v, i) => vote(i, v)), network: "base", id: "b5c4d3e2f1a0b5c4d3e2f1a0", now: new Date("2026-11-28T15:00:00.000Z"), ...extra });

const cases = [];
const add = async (id, what, payload, given, expect) => cases.push({ id, what, given, receipt: await sign(payload), expect });
const given = { task, output };

// ---------- valid: a pass, a not-pass, a split (3.0's ask) ----------
const pass = await make(["pass", "needs_changes", "pass"], { payer: "0x00000000000000000000000000000000000000a1" });
await add("valid-pass", "A paid receipt: 2 pass and 1 needs_changes; the verdict is pass (2 of 3).", pass, given, { ok: true, verdict: "pass" });
const fail = await make(["fail", "pass", "fail"], { funding: "team" });
await add("valid-fail", "A team-allowance receipt (funding team, payer null): 2 fail and 1 pass; the verdict is fail.", fail, given, { ok: true, verdict: "fail" });
const split = await make(["pass", "needs_changes", "fail"], { payer: "0x00000000000000000000000000000000000000a1" });
await add("valid-split", "A paid receipt: 1 pass, 1 needs_changes, 1 fail; no verdict has 2 votes, so split.", split, given, { ok: true, verdict: "split" });

// ---------- the verifier's inputs don't match ----------
await add("wrong-output", "The verifier holds a different output (a changed line ending).", pass, { task, output: output.replace("\r\n", "\n") }, { ok: false, reason: "output_sha256 differs" });
await add("wrong-task", "A different task.", pass, { task: task + " ", output }, { ok: false, reason: "task_sha256 differs" });

// ---------- signed, but inconsistent (what a client must catch even with a good signature) ----------
await add("bad-verdict", "Signed, but result.verdict doesn't follow from the three votes.", { ...split, result: { ...split.result, verdict: "pass" } }, given, { ok: false, reason: "verdict doesn't recompute" });
const t = { ...pass.result.tally, pass: pass.result.tally.pass - 1, fail: 1 };
await add("bad-tally", "Signed, but the tally doesn't count the votes.", { ...pass, result: { ...pass.result, tally: t } }, given, { ok: false, reason: "tally doesn't recompute" });
await add("two-votes", "Signed, but two votes and two models: the server never signs fewer than three.", { ...pass, votes: pass.votes.slice(0, 2), reviewers: { ...pass.reviewers, models: models.slice(0, 2) } }, given, { ok: false, reason: "expected 3 votes" });
await add("votes-models-differ", "Signed, but votes[2].model isn't reviewers.models[2].", { ...pass, votes: pass.votes.map((v, i) => (i === 2 ? { ...v, model: "qwen/qwen3.8-max-0902" } : v)) }, given, { ok: false, reason: "vote model differs from reviewers.models" });
const two = ["claude-fable-5-2", "claude-opus-5-5", models[2]];
await add("same-company", "Signed, but two reviewers from one company (Anthropic twice).", { ...pass, reviewers: { ...pass.reviewers, models: two }, votes: pass.votes.map((v, i) => ({ ...v, model: two[i] })) }, given, { ok: false, reason: "reviewers not from three companies" });
await add("wrong-rule", "Signed, but decision_rule isn't majority.", { ...pass, reviewers: { ...pass.reviewers, decision_rule: "single" } }, given, { ok: false, reason: "review-3-pro takes the majority rule" });
await add("tier-review-5", "Three votes, but tier says review-5.", { ...pass, tier: "review-5" }, given, { ok: false, reason: "expected 5 votes for review-5" });

// ---------- bad signature ----------
const tampered = await sign(split);
tampered.payload = { ...tampered.payload, result: { ...tampered.payload.result, verdict: "pass" } };
cases.push({ id: "bad-signature", what: "The payload was changed after signing.", given, receipt: tampered, expect: { ok: false, reason: "signature" } });

await writeFile(
  outPath,
  JSON.stringify(
    {
      generated_by: "3.0's gen-review3pro-vectors.mjs (adapted from agent-referee-server scripts/gen-review5-vectors.mjs at 06a62fb)",
      tier: "review-3-pro",
      public_key: PUBLIC_KEY,
      task_sha256: await sha256Hex(task),
      output_sha256: await sha256Hex(output),
      notes: [
        "Verify the signature (Ed25519 over canonical JSON of payload) against public_key.",
        "Then: type review, tier review-3-pro; format_version as on review-3 (unchanged); reviewers.decision_rule majority; exactly 3 models in reviewers.models from 3 companies (the part before '/', and 'anthropic' for claude-*), and exactly 3 votes whose models match reviewers.models in order; task_sha256 and output_sha256 match (sha256 hex of the UTF-8 text, exactly as sent); the tally counts the votes over pass, needs_changes, fail, cannot_assess; the verdict is the one with 2 or more votes, else split; unanimous is true only when all three agree.",
        "The server never signs fewer than three votes: a failed reviewer fails the whole review (502, nothing charged), with no receipt.",
        "Each case's expect.reason is a hint for test names, not text a client must print.",
      ],
      cases,
    },
    null,
    2,
  ) + "\n",
);
console.log(`wrote ${cases.length} cases to ${outPath}`);
