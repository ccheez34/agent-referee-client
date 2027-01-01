// 0.13.2: the client on runtimes that lack something. Node 18 has no global `crypto`; Node 18.0 to 18.3 have a Web
// Crypto that doesn't know Ed25519; an old browser can lack both ways. Each test takes the thing away from the Node it
// runs on and loads a fresh copy of the client, so any Node shows what the old one sees. GitHub's checks also run the
// whole suite on Node 18.0.0 itself.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import nc from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";

const json = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url), "utf8"));
const R = json("./fixtures/review5-vectors.json"), M = json("./fixtures/match-vectors.json");
const good = R.cases.find((c) => c.expect.ok), forged = R.cases.find((c) => c.id === "bad-signature");
const played = M.matches.find((c) => c.signed && c.with_seat?.ok && c.seat?.acks?.length);
const real = nc.webcrypto, realVerify = nc.verify, realGlobal = Object.getOwnPropertyDescriptor(globalThis, "crypto");
const setGlobal = (value) => Object.defineProperty(globalThis, "crypto", { value, configurable: true, writable: true, enumerable: true });

// Web Crypto as Node 18.0 has it, but for what `ed` puts in place of its Ed25519.
const webCryptoWith = (ed) => ({
  getRandomValues: (a) => real.getRandomValues(a),
  subtle: { digest: (...a) => real.subtle.digest(...a), importKey: async () => "a key", verify: async () => false, ...ed },
});
const NO_ED25519 = { importKey: async () => { throw new DOMException("Unrecognized name.", "NotSupportedError"); } };
const broken = () => { throw new Error("no Ed25519 in this module either"); };

let copies = 0;
/** Runs fn with a fresh copy of the client on a runtime with this global crypto and this node:crypto (`without`: what its webcrypto lacks). */
async function on({ global, nodeVerify = realVerify, without = [] }, fn) {
  try {
    setGlobal(global);
    nc.verify = nodeVerify;
    syncBuiltinESMExports();
    for (const name of without) Object.defineProperty(real, name, { value: undefined, configurable: true });
    await fn(await import(`../src/index.mjs?runtime=${++copies}`));
  } finally {
    for (const name of without) delete real[name]; // back to the ones of its class
    nc.verify = realVerify;
    syncBuiltinESMExports();
    if (realGlobal) Object.defineProperty(globalThis, "crypto", realGlobal);
    else delete globalThis.crypto;
  }
}
/** A stand-in for the service: it takes the payment and answers with a signed vector. `sent` lists what would cost money. */
function service(client, { pubkey = true, answer = (a) => a } = {}) {
  const sent = [], p = good.receipt.payload;
  const fetch = async (url, init) => {
    if (url.endsWith("/pubkey")) { if (!pubkey) throw new TypeError("fetch failed"); return new Response(JSON.stringify({ public_key: R.public_key })); }
    if (init.method === "POST") sent.push(url);
    return new Response(JSON.stringify(answer({ review_id: p.review_id, tier: p.tier, result: p.result, votes: p.votes, receipt: good.receipt })));
  };
  return { sent, ref: new client.AgentReferee({ url: "https://example.test", fetch }), ask: { tier: p.tier, task: good.given.task, output: good.given.output } };
}
/** The seat of a finished match, with its receipt, its own inputs and its acknowledgments, all from one signed vector. */
const seatOf = (c, ref) => Object.assign(new c.Seat(ref, played.seat.matchId, played.seat.seat, "tok", played.receipt.payload.tier), { mine: played.seat.mine, acks: played.seat.acks });
const UNAVAILABLE = { name: "RefereeError", code: "signature_check_unavailable", message: /can't check Ed25519 signatures, so nothing was checked\. That says nothing about whether the signature is good/ };
const NO_CRYPTO = { name: "RefereeError", code: "no_web_crypto", message: /has no Web Crypto/ };

test("no global crypto (Node 18): a real receipt reads valid, a forged one doesn't", () => on({ global: undefined }, async (c) => {
  assert.equal(globalThis.crypto, undefined);
  assert.equal(await c.verifySignature(good.receipt, [R.public_key]), true);
  assert.equal(await c.verifySignature(forged.receipt, [R.public_key]), false);
}));

test("no global crypto (Node 18): a paid review comes back, and checked", () => on({ global: undefined }, async (c) => {
  const s = service(c), r = await s.ref.review(s.ask);
  assert.deepEqual(r.check.problems, []);
  assert.equal(r.check.ok, true);
  assert.equal(r.receipt.payload.review_id, good.receipt.payload.review_id);
  assert.equal(s.sent.length, 1);
}));

test("no global crypto (Node 18): a paid seat plays, and its commitment holds what it reveals", () => on({ global: undefined }, async (c) => {
  const calls = [], phases = [{ phase: "commit", round: 1 }, { phase: "reveal", round: 1 }, { phase: "done" }];
  const seat = new c.Seat({ timeoutMs: 1000, waitFor: async () => phases.shift(), _call: async (m, path, body) => (calls.push(body), {}) }, "m", "alpha", "tok", "rps");
  await seat.play();
  const [commit, reveal] = calls;
  assert.ok(["rock", "paper", "scissors"].includes(reveal.value), reveal.value);
  assert.match(reveal.nonce, /^[0-9a-f]{32}$/);
  assert.equal(commit.commitment, nc.createHash("sha256").update(`${reveal.value}:${reveal.nonce}`).digest("hex"));
}));

test("no way to hash anything: a payment's proof is saved all the same, under a key of its own", () => on({ global: {}, without: ["subtle"] }, async (c) => {
  const held = new Map(), store = { save: (k, p) => void held.set(k, p), remove: (k) => void held.delete(k) };
  const f = c.captureFetch(async () => { throw new TypeError("fetch failed"); }, { store });
  for (const p of ["proof-1", "proof-2"]) await assert.rejects(f.fetch("https://x.test/join/rps", { method: "POST", body: "{}", headers: { "X-PAYMENT": p } }), /fetch failed/);
  assert.deepEqual([...held.values()], ["proof-1", "proof-2"]);
}));

test("the move that is drawn by default leans to none of the three", () => on({ global: { ...webCryptoWith({}), getRandomValues: (a) => { new Uint8Array(a.buffer).fill(0).set([0, 1], 0); return a; } } }, async (c) => {
  // One byte has 256 values, which three doesn't divide: a third of them would come up more often. Four bytes are drawn.
  const phases = [{ phase: "commit", round: 1 }, { phase: "reveal", round: 1 }, { phase: "done" }], sent = [];
  await new c.Seat({ timeoutMs: 1000, waitFor: async () => phases.shift(), _call: async (_m, _p, body) => (sent.push(body), {}) }, "m", "alpha", "tok", "rps").play();
  assert.equal(sent[1].value, "paper"); // the bytes 0, 1, 0, 0 are 256 read as four, and 0 read as one
}));

test("no global crypto (Node 18): randomHex is ready as soon as the client's import has returned", () => on({ global: undefined }, async (c) => {
  await new Promise((r) => setTimeout(r, 0));
  assert.match(c.randomHex(), /^[0-9a-f]{32}$/);
  assert.match(c.randomHex(4), /^[0-9a-f]{8}$/);
  assert.notEqual(c.randomHex(), c.randomHex());
}));

test("a Web Crypto that doesn't know Ed25519 (Node 18.0 to 18.3): Node's own crypto module checks instead", () => on({ global: webCryptoWith(NO_ED25519) }, async (c) => {
  assert.equal(await c.verifySignature(good.receipt, [R.public_key]), true);
  assert.equal(await c.verifySignature(forged.receipt, [R.public_key]), false);
  assert.equal(await c.verifySignature({ ...good.receipt, payload: { ...good.receipt.payload, tier: "review" } }, [R.public_key]), false);
}));

test("no way to check a signature: it says so, and never that the signature is bad", () => on({ global: webCryptoWith(NO_ED25519), nodeVerify: broken }, async (c) => {
  await assert.rejects(c.verifySignature(good.receipt, [R.public_key]), UNAVAILABLE);
  await assert.rejects(c.verifySignature(forged.receipt, [R.public_key]), UNAVAILABLE);
  const s = service(c);
  await assert.rejects(s.ref.verifyReceipt(good.receipt), UNAVAILABLE);
  const r = await s.ref.verifyReview(good.receipt, s.ask);
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /^The receipt's signature wasn't checked: This runtime can't check/);
  assert.match(r.unchecked, /^This runtime can't check Ed25519 signatures/);
  // Something that is wrong stays wrong: the review of another output isn't only unchecked.
  const other = await s.ref.verifyReview(good.receipt, { ...s.ask, output: "another output" });
  assert.deepEqual([other.ok, other.problems.length, "unchecked" in other], [false, 2, false]);
  // What needs no signature check is still answered: a key that isn't trusted, and a signature that isn't one.
  assert.equal(await c.verifySignature(good.receipt, [M.public_key]), false);
  assert.equal(await c.verifySignature({ ...good.receipt, signature: "AA==" }, [R.public_key]), false);
}));

test("no way to check a signature: a paid review and a finished match still come back, marked unchecked", () => on({ global: webCryptoWith(NO_ED25519), nodeVerify: broken }, async (c) => {
  const s = service(c), r = await s.ref.review(s.ask);
  assert.equal(r.receipt.payload.review_id, good.receipt.payload.review_id);
  assert.equal(r.check.ok, false);
  assert.match(r.check.problems.join(" "), /signature wasn't checked/);
  assert.match(r.check.unchecked, /^This runtime can't check Ed25519 signatures/);
  const { ok, signed, problems, unchecked } = await seatOf(c, new c.AgentReferee({ publicKeys: [M.public_key] }))._check(played.receipt);
  assert.deepEqual([ok, signed], [false, null], "not checked isn't bad");
  assert.equal(problems.length, 1 + played.seat.acks.length, problems.join("\n"));
  assert.match(problems[0], /^The receipt's signature wasn't checked: This runtime can't check .* Keep the receipt/);
  for (const p of problems.slice(1)) assert.match(p, /^The signature on the service's acknowledgment of your \w+ wasn't checked: This runtime can't check/);
  assert.match(unchecked, /^This runtime can't check Ed25519 signatures/);
}));

for (const [name, verify] of [["yes", async () => true], ["no", async () => false]])
  test(`a check that says ${name} to everything isn't believed`, () => on({ global: webCryptoWith({ verify }), nodeVerify: () => name === "yes" }, async (c) => {
    await assert.rejects(c.verifySignature(good.receipt, [R.public_key]), UNAVAILABLE);
    await assert.rejects(c.verifySignature(forged.receipt, [R.public_key]), UNAVAILABLE);
  }));

test("a Web Crypto that says no to everything, beside a module that works: the module is asked", () => on({ global: webCryptoWith({ verify: async () => false }) }, async (c) => {
  assert.equal(await c.verifySignature(good.receipt, [R.public_key]), true);
  assert.equal(await c.verifySignature(forged.receipt, [R.public_key]), false);
}));

test("Web Crypto alone (a browser, a Worker): it checks without Node's own module", async (t) => {
  const knows = await real.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]).then(() => true, () => false);
  if (!knows) return t.skip("this Node's Web Crypto doesn't know Ed25519");
  await on({ global: real, nodeVerify: broken }, async (c) => {
    assert.equal(await c.verifySignature(good.receipt, [R.public_key]), true);
    assert.equal(await c.verifySignature(forged.receipt, [R.public_key]), false);
  });
});

test("a check that works but stops with an error on one input: nothing was checked, unless another key's signature is good", () => {
  const verify = async (alg, key, sig, data) => { if (data.length > 1 && key === "first") throw new Error("out of memory"); return key === "first" ? data[0] === 0x72 : true; };
  let keys = 0;
  return on({ global: webCryptoWith({ importKey: async () => (keys++ < 3 ? "first" : "second"), verify }), nodeVerify: broken }, async (c) => {
    await assert.rejects(c.verifySignature(good.receipt, [R.public_key]), { code: "signature_check_unavailable", message: /^This runtime's signature check stopped with an error \(out of memory\), so nothing was checked/ });
    keys = 2; // the next key it's given is the first one again, and the one after it the second
    const { public_key, ...unnamed } = good.receipt;
    assert.equal(await c.verifySignature(unnamed, [M.public_key, R.public_key]), true);
  });
});

for (const [where, global] of [["an old Node without it", undefined], ["a web page that isn't served over https", { getRandomValues: (a) => real.getRandomValues(a) }]])
  test(`no Web Crypto at all (${where}): nothing is sent, so nothing is paid`, () => on({ global, without: ["subtle"] }, async (c) => {
    const s = service(c), calls = [];
    await assert.rejects(s.ref.review(s.ask), NO_CRYPTO);
    await assert.rejects(s.ref.review({ tier: "review-3x2", task: "t", pieces: [{ text: "a" }, { text: "b" }] }), NO_CRYPTO);
    await assert.rejects(s.ref.join("0123456789abcdef01234567", "alpha"), NO_CRYPTO);
    assert.deepEqual(s.sent, []);
    await assert.rejects(new c.Seat({ status: async () => calls.push("status") }, "m", "alpha", "tok", "rps").playRound("rock"), NO_CRYPTO);
    assert.deepEqual(calls, []);
    await assert.rejects(c.sha256Hex("x"), NO_CRYPTO);
  }));

test("no random numbers to be had: randomHex says so", () => on({ global: undefined, without: ["getRandomValues"] }, async (c) => {
  await new Promise((r) => setTimeout(r, 0));
  assert.throws(() => c.randomHex(), NO_CRYPTO);
}));

test("on this Node as it is: a signature that isn't 64 bytes of base64 reads false and never throws", async () => {
  const { verifySignature } = await import("../src/index.mjs");
  const bytes = (n) => Buffer.alloc(n, 7).toString("base64");
  for (const signature of ["not base64!", "", bytes(1), bytes(63), bytes(65), bytes(64), 7, {}, null])
    assert.equal(await verifySignature({ ...good.receipt, signature }, [R.public_key]), false, String(signature));
  assert.equal(await verifySignature(good.receipt, [R.public_key]), true);
});

test("the service's key can't be fetched after a payment: the review comes back, marked unchecked", async () => {
  const c = await import("../src/index.mjs"), s = service(c, { pubkey: false }), r = await s.ref.review(s.ask);
  // The control: with the key pinned, the same match checks clean, so what follows is the missing key and nothing else.
  assert.deepEqual((await seatOf(c, new c.AgentReferee({ publicKeys: [M.public_key] }))._check(played.receipt)).problems, []);
  assert.equal(s.sent.length, 1);
  assert.equal(r.receipt.payload.review_id, good.receipt.payload.review_id);
  assert.equal(r.check.ok, false);
  assert.match(r.check.problems.join(" "), /^The receipt's signature wasn't checked: fetch failed\. Keep the receipt/);
  assert.deepEqual([r.check.problems.length, r.check.unchecked, r.check.trusts.length > 0], [1, "fetch failed.", true]);
  // The rest is checked all the same, without the key: a review of another output is told so.
  const lied = service(c, { pubkey: false, answer: (a) => ({ ...a, receipt: { ...a.receipt, payload: { ...a.receipt.payload, output_sha256: "0".repeat(64) } } }) }), l = await lied.ref.review(lied.ask);
  assert.deepEqual([l.check.ok, l.check.problems.length, "unchecked" in l.check], [false, 2, false]);
  assert.match(l.check.problems[1], /different output/);
  const check = await seatOf(c, s.ref)._check(played.receipt);
  assert.equal(check.ok, false);
  assert.equal(check.problems.length, 1 + played.seat.acks.length, check.problems.join("\n"));
  for (const p of check.problems) assert.match(p, /wasn't checked: fetch failed\./);
  assert.equal(check.unchecked, "fetch failed.");
});

test("require() loads the client where Node can require an ES module: no await at the top of the file", (t) => {
  if (!process.features.require_module) return t.skip("this Node can't require an ES module");
  assert.equal(typeof createRequire(import.meta.url)("../src/index.mjs").verifySignature, "function");
});

test("the source reaches the platform's crypto in one place only, and names no Node module that a browser's bundler would look for", () => {
  const src = readFileSync(new URL("../src/index.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /(?<![\w.])crypto\.(subtle|getRandomValues|randomUUID)/);
  assert.doesNotMatch(src, /(\bfrom\s*|\bimport\s*\(?\s*)["']node:/);
});

test("a finished match where signatures can be checked: a bad one is called bad, on the receipt and on an acknowledgment", async () => {
  const c = await import("../src/index.mjs"), ref = new c.AgentReferee({ publicKeys: [M.public_key] });
  const other = played.receipt.signature, seat = seatOf(c, ref);
  const forgedReceipt = await seat._check({ ...played.receipt, signature: played.seat.acks[0].signature });
  assert.deepEqual([forgedReceipt.ok, forgedReceipt.signed], [false, false]);
  assert.deepEqual(forgedReceipt.problems, ["The receipt's signature doesn't match the service's key, so it may not come from the service. Don't accept this result."]);
  assert.equal("unchecked" in forgedReceipt, false);
  const forgedAck = await Object.assign(seatOf(c, ref), { acks: [{ ...played.seat.acks[0], signature: other }] })._check(played.receipt);
  assert.deepEqual([forgedAck.ok, forgedAck.signed], [false, true]);
  assert.deepEqual(forgedAck.problems, [`The service's acknowledgment of your ${played.seat.acks[0].payload.step} isn't validly signed.`]);
  // Only an acknowledgment goes unchecked: the result isn't ok either.
  ref.verifyReceipt = async (doc) => { if (doc !== played.receipt) throw new Error("no answer"); return true; };
  const uncheckedAck = await seat._check(played.receipt);
  assert.deepEqual([uncheckedAck.ok, uncheckedAck.signed, uncheckedAck.problems.length], [false, true, played.seat.acks.length]);
  assert.match(uncheckedAck.problems[0], /wasn't checked: no answer\.$/);
  assert.equal(uncheckedAck.unchecked, "no answer.");
  // One acknowledgment is bad and the others go unchecked: that is a bad one, not an unchecked result.
  ref.verifyReceipt = async (doc) => { if (doc === played.receipt) return true; if (doc === played.seat.acks[0]) return false; throw new Error("no answer"); };
  const mixed = await seat._check(played.receipt);
  assert.deepEqual([mixed.ok, mixed.problems.length, "unchecked" in mixed], [false, played.seat.acks.length, false]);
});

test("GitHub's checks run the oldest Node that package.json allows", () => {
  const oldest = json("../package.json").engines.node.match(/^>=(\d+)$/)[1];
  assert.match(readFileSync(new URL("../.github/workflows/tests.yml", import.meta.url), "utf8"), new RegExp(`^ +node: \\["${oldest}\\.0\\.0", `, "m"));
});

// ---- whoever hands over a receipt can't choose that its bad signature reads as "couldn't be checked"
const nested = (levels) => JSON.parse("[".repeat(levels) + "]".repeat(levels));
test("a forged receipt nested thousands of levels deep reads as not signed, never as unchecked", async () => {
  const c = await import("../src/index.mjs"), ref = new c.AgentReferee({ publicKeys: [R.public_key] });
  for (const levels of [70, 3000, 20000]) {
    const receipt = { ...good.receipt, payload: { ...good.receipt.payload, extra: nested(levels) } };
    assert.equal(await c.verifySignature(receipt, [R.public_key]), false, `${levels} levels`);
    const r = await ref.verifyReview(receipt, { task: good.given.task, output: good.given.output });
    assert.deepEqual([r.ok, "unchecked" in r], [false, false], `${levels} levels`);
    assert.match(r.problems[0], /^The receipt's signature doesn't check out/);
  }
});

test("a payload 60 levels deep is still checked, and one that holds itself ends the count", async () => {
  const c = await import("../src/index.mjs"), { publicKey, privateKey } = nc.generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("base64"), payload = { a: nested(60) };
  const signature = nc.sign(null, Buffer.from(c.canonicalJson(payload)), privateKey).toString("base64");
  assert.equal(await c.verifySignature({ payload, signature }, [key]), true);
  const loop = {}; loop.a = loop; loop.b = [loop, loop];
  assert.equal(await c.verifySignature({ payload: loop, signature }, [key]), false);
});

for (const [name, reason] of [["undefined", undefined], ["null", null], ["an empty text", ""]])
  test(`a check that stops with ${name} as its error has stopped: not checked, never bad`, () => {
    const verify = async (alg, key, sig, data) => (data.length > 1 ? Promise.reject(reason) : data[0] === 0x72);
    return on({ global: webCryptoWith({ importKey: async () => "k", verify }), nodeVerify: broken }, async (c) => {
      await assert.rejects(c.verifySignature(good.receipt, [R.public_key]), { code: "signature_check_unavailable", message: /stopped with an error \(it gave no reason\), so nothing was checked/ });
    });
  });

test("a paid review whose receipt can't even be read comes back, with the service's key and without it", async () => {
  const c = await import("../src/index.mjs");
  for (const receipt of [null, undefined, "x", { ...good.receipt, payload: { ...good.receipt.payload, votes: "x" } }])
    for (const pubkey of [true, false]) {
      const s = service(c, { pubkey, answer: (a) => ({ ...a, receipt }) }), r = await s.ref.review(s.ask);
      assert.deepEqual([s.sent.length, r.review_id, r.check.ok, "unchecked" in r.check], [1, good.receipt.payload.review_id, false, false]);
      assert.ok(r.check.problems.length > 0 && Array.isArray(r.check.trusts));
    }
});

test("one signature has one text: a blank in it or a changed spare bit reads as not signed", async () => {
  const c = await import("../src/index.mjs"), { signature } = good.receipt, LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const spare = signature.slice(0, 85) + LETTERS[LETTERS.indexOf(signature[85]) ^ 1] + "==";
  assert.deepEqual([atob(spare) === atob(signature), atob(` ${signature}`) === atob(signature)], [true, true], "the same bytes, in other texts");
  for (const text of [spare, ` ${signature}`, `${signature}\n`, signature.slice(0, 40) + " " + signature.slice(40), signature.replace(/=+$/, ""), { toString: () => signature }, [signature]])
    assert.equal(await c.verifySignature({ ...good.receipt, signature: text }, [R.public_key]), false, JSON.stringify(text));
  assert.equal(await c.verifySignature(good.receipt, [R.public_key]), true);
});

test("a payload that can't be measured or written out reads as not signed: whoever hands it over doesn't pick the answer", async () => {
  const c = await import("../src/index.mjs");
  let reads = 0; // the last one stands for a payload that can be written out and not measured, or the other way round
  const unreadable = [{ get a() { throw new RangeError("too large"); } }, { a: 1n }, { get a() { if (++reads % 3 === 0) throw new RangeError("too large"); return 1; } }];
  for (const payload of unreadable) {
    assert.equal(await c.verifySignature({ ...good.receipt, payload }, [R.public_key]), false);
    assert.match((await new c.AgentReferee({ publicKeys: [R.public_key] }).verifyReview({ ...good.receipt, payload: { ...good.receipt.payload, more: 1n } }, {})).problems[0], /doesn't check out/);
  }
});

test("a payload deeper than the service ever signs is never taken for a signed one, not even under a trusted key", async () => {
  const c = await import("../src/index.mjs"), { generateKeyPairSync, sign } = await import("node:crypto"), { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const at = async (levels) => { let payload = { a: 1 }; for (let k = 1; k < levels; k++) payload = { a: payload }; return c.verifySignature({ payload, signature: sign(null, Buffer.from(c.canonicalJson(payload)), privateKey).toString("base64") }, [key]); };
  assert.deepEqual([await at(6), await at(60), await at(70)], [true, true, false]);
});

test("whose key counts: the one passed in, then the client's pinned one, then the service's own list with its retired ones", async () => {
  const c = await import("../src/index.mjs"), W = M.public_key, asked = [];
  const at = (publicKeys, list) => new c.AgentReferee({ publicKeys, url: "https://x.test", fetch: async (u) => (asked.push(new URL(u).pathname), new Response(JSON.stringify(list))) });
  for (const [ref, opts, want] of [[at([W]), { publicKeys: [R.public_key] }, true], [at([R.public_key]), { publicKeys: [W] }, false], [at([R.public_key]), {}, true], [at([W]), {}, false]]) {
    assert.equal(await ref.verifyReceipt(good.receipt, opts), want);
    assert.equal((await ref.verifyReview(good.receipt, { ...opts })).problems.some((p) => /doesn't check out/.test(p)), !want);
  }
  assert.deepEqual(asked, []);
  for (const [list, want] of [[{ public_key: W, history: [{ public_key: R.public_key }] }, true], [{ public_key: R.public_key }, true], [{ public_key: W, history: [] }, false]]) assert.equal(await at(undefined, list).verifyReceipt(good.receipt), want);
  assert.deepEqual(asked, ["/pubkey", "/pubkey", "/pubkey"]);
});

test("verifyReview without the service's key answers what it can, and throws nothing", async () => {
  const c = await import("../src/index.mjs"), s = service(c, { pubkey: false });
  const mine = await s.ref.verifyReview(good.receipt, s.ask), other = await s.ref.verifyReview(good.receipt, { ...s.ask, output: "another output" });
  assert.deepEqual([mine.ok, mine.problems.length, mine.unchecked], [false, 1, "fetch failed."]);
  assert.match(mine.problems[0], /^The receipt's signature wasn't checked: fetch failed\. Keep the receipt/);
  assert.deepEqual([other.ok, other.problems.length, "unchecked" in other], [false, 2, false]);
  await assert.rejects(s.ref.verifyReceipt(good.receipt), /fetch failed/, "verifyReceipt has only yes and no, so it throws");
});

test("no global crypto (Node 18): randomHex called before anything was awaited says to wait, not that there's no crypto", () => on({ global: undefined }, async (c) => {
  // The client's own load of node:crypto may be done by now, so the first moment is made here: a fresh copy, asked at once.
  const { execFileSync } = await import("node:child_process"), { pathToFileURL, fileURLToPath } = await import("node:url");
  const code = `Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
    const c = import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../src/index.mjs", import.meta.url))).href)}).then((c) => { let first, code; try { first = c.randomHex(2).length; } catch (e) { first = e.message; code = e.code; } return c.sha256Hex("").then(() => console.log(JSON.stringify([first, c.randomHex(2).length, code ?? null]))); });`;
  const [first, later, reason] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" }));
  assert.ok(first === 4 || /still being loaded.*awaited/.test(first), String(first));
  assert.equal(reason, null, "a runtime that only has to wait isn't one without Web Crypto");
  assert.equal(later, 4);
}));
