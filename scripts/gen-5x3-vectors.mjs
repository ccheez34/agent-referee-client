// review-5x3 and review-5x3-max vectors, by 3.0 on the pattern of gen-review3pro-vectors.mjs: computed by the server's
// own code (src/multipart.ts; the fixture's payloads are identical to a run on agent-referee-server main c948972, Dec 4) so the clients and the MCP are tested
// against the same bytes. The fixture in this repo was made with it on Dec 4. Run again whenever the format changes,
// from a folder beside the server repo as the import path below says, or edit `srv` to point at its src/:
//
//   node gen-5x3-vectors.mjs test/fixtures/review-5x3-vectors.json
//
import { writeFile } from "node:fs/promises";
const srv = new URL("../../../agent-referee-server/src/", import.meta.url);
const mp = await import(new URL("multipart.ts", srv));
const { sha256Hex } = await import(new URL("logic.ts", srv));
const { signReceipt } = await import(new URL("receipt.ts", srv));

const outPath = process.argv[2] ?? "review-5x3-vectors.json";
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const b64 = (b) => Buffer.from(b).toString("base64");
const SIGNING_KEY = b64(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
const PUBLIC_KEY = b64(await crypto.subtle.exportKey("raw", kp.publicKey));
const sign = (payload) => signReceipt(payload, SIGNING_KEY, PUBLIC_KEY);

const task = "Review the three parts of the change: every claim must match the code, and the tests must cover each refusal.";
const pieces = [
  { name: "code", text: "export const add = (a, b) => a + b;\n" },
  { name: "tests", text: "assert.equal(add(1, 2), 3);\r\n" },
  { text: "Notes: 漢字 and 😀 count as UTF-16 code units." },
];
const env = {};
async function make(tier, verdicts, mutate) {
  const commitment = await mp.multi5Commitment(tier, env);
  const models = commitment.models;
  const votes = verdicts.map((v, i) => ({ reviewer: i + 1, model: models[i], verdict: v, confidence: "high", issues: v === "pass" ? [] : [`[piece 1] problem from reviewer ${i + 1}`], reasoning: "Short reasoning.", issues_dropped: i === 0 ? 1 : 0 }));
  let payload = await mp.multiReviewPayload({ tier, input: { task, pieces, title: "5x3 vector" }, commitment, votes, funding: "team", id: "f1e2d3c4b5a6f1e2d3c4b5a6", now: new Date("2026-12-04T22:00:00.000Z") });
  if (mutate) payload = mutate(structuredClone(payload));
  return payload;
}
const cases = [];
const add = async (id, what, payload, expect) => cases.push({ id, what, given: { task, pieces }, receipt: await sign(payload), expect });

const P = ["pass", "pass", "pass", "needs_changes", "pass"];
await add("valid-5x3", "review-5x3, 4 of 5 pass", await make("review-5x3", P), { ok: true, verdict: "pass" });
await add("valid-5x3-max", "review-5x3-max, 4 of 5 pass, efforts for every model", await make("review-5x3-max", P), { ok: true, verdict: "pass" });
await add("split-5x3", "review-5x3, 2 pass, 2 needs_changes, 1 fail: split", await make("review-5x3", ["pass", "pass", "needs_changes", "needs_changes", "fail"]), { ok: true, verdict: "split" });
await add("majority-3-of-5", "review-5x3, 3 needs_changes of 5", await make("review-5x3", ["needs_changes", "pass", "needs_changes", "pass", "needs_changes"]), { ok: true, verdict: "needs_changes" });
await add("four-votes", "review-5x3 with one vote and its model removed", await make("review-5x3", P, (p) => { p.votes.pop(); p.reviewers.models.pop(); return p; }), { ok: false });
await add("same-company", "review-5x3 whose fifth model is from the first one's company", await make("review-5x3", P, (p) => { p.reviewers.models[4] = p.reviewers.models[0] + "-copy"; p.votes[4].model = p.reviewers.models[4]; return p; }), { ok: false });
await add("efforts-on-5x3", "review-5x3 that names efforts (only max does)", await make("review-5x3", P, (p) => { p.reviewers.efforts = Object.fromEntries(p.reviewers.models.map((m) => [m, { level: "high", max_tokens: 16000 }])); return p; }), { ok: false });
await add("max-without-efforts", "review-5x3-max with no efforts", await make("review-5x3-max", P, (p) => { delete p.reviewers.efforts; return p; }), { ok: false });
await add("max-effort-missing", "review-5x3-max with one model's effort missing", await make("review-5x3-max", P, (p) => { delete p.reviewers.efforts[p.reviewers.models[2]]; return p; }), { ok: false });
await add("max-effort-bad-level", "review-5x3-max with a level that isn't low, medium or high", await make("review-5x3-max", P, (p) => { p.reviewers.efforts[p.reviewers.models[1]].level = "max"; return p; }), { ok: false });
await add("wrong-verdict", "review-5x3 whose verdict doesn't follow the votes", await make("review-5x3", P, (p) => { p.result.verdict = "needs_changes"; return p; }), { ok: false });
await add("two-pieces", "review-5x3 listing two pieces", await make("review-5x3", P, (p) => { p.pieces.pop(); return p; }), { ok: false });
await add("not-majority", "review-5x3 naming a decision rule other than majority", await make("review-5x3", P, (p) => { p.reviewers.decision_rule = "unanimous"; return p; }), { ok: false });
await add("wrong-tally", "review-5x3 whose tally doesn't count its votes (3 pass, 2 needs_changes for a 4-1 vote)", await make("review-5x3", P, (p) => { p.result.tally.pass = 3; p.result.tally.needs_changes = 2; return p; }), { ok: false });
await add("wrong-unanimous", "review-5x3 calling a 4-1 vote unanimous", await make("review-5x3", P, (p) => { p.result.unanimous = true; return p; }), { ok: false });
await add("max-effort-bad-max-tokens", "review-5x3-max with an answer room of 0 for one model", await make("review-5x3-max", P, (p) => { p.reviewers.efforts[p.reviewers.models[3]].max_tokens = 0; return p; }), { ok: false });
await add("max-effort-off-panel", "review-5x3-max whose efforts also name a model off the panel", await make("review-5x3-max", P, (p) => { p.reviewers.efforts["someone/else"] = { level: "high", max_tokens: 24000 }; return p; }), { ok: false });

const out = { generated_by: "scripts/gen-5x3-vectors.mjs with agent-referee-server/src/multipart.ts", public_key: PUBLIC_KEY, models: (await mp.multi5Commitment("review-5x3", env)).models, max_efforts: (await mp.multi5Commitment("review-5x3-max", env)).efforts, cases };
await writeFile(outPath, JSON.stringify(out, null, 2) + "\n");
console.log(`${cases.length} cases written to ${outPath}; public key ${PUBLIC_KEY.slice(0, 12)}…`);
