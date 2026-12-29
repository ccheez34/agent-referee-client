// 0.13.1: verifySignature never trusts a weak key (a small-order point, a non-canonical encoding, or one off the curve).
// The curve math here is the test's own, so the source isn't checked against itself; the 8 small-order points are
// derived as [L]Q for random curve points Q, and L is checked against real keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomBytes, webcrypto } from "node:crypto";
import { verifySignature, weakKeyReason, canonicalJson } from "../src/index.mjs";

const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const md = (a) => ((a % P) + P) % P;
const pw = (b, e) => { let r = 1n; b = md(b); while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; } return r; };
const inv = (a) => pw(a, P - 2n);
const D = md(-121665n * inv(121666n));
const I = pw(2n, (P - 1n) / 4n);
const add = ([a, b], [c, e]) => { const t = md(D * a * c * b * e); return [md((a * e + b * c) * inv(1n + t)), md((b * e + a * c) * inv(1n - t))]; };
const mul = (q, n) => { let r = [0n, 1n]; for (let a = q; n > 0n; n >>= 1n, a = add(a, a)) if (n & 1n) r = add(r, a); return r; };
const isId = (q) => q[0] === 0n && q[1] === 1n;
function dec(buf) {
  const s = buf[31] >> 7; let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? buf[i] & 0x7f : buf[i]);
  if (y >= P) return null;
  const x2 = md((y * y - 1n) * inv(D * y * y + 1n)); let x = pw(x2, (P + 3n) / 8n);
  if (md(x * x - x2) !== 0n) x = md(x * I);
  if (md(x * x - x2) !== 0n) return null;
  if (Number(x & 1n) !== s) x = md(-x);
  return [x, y];
}
const enc = ([x, y]) => { const b = Buffer.alloc(32); for (let i = 0, v = y; i < 32; i++, v >>= 8n) b[i] = Number(v & 0xffn); if (x & 1n) b[31] |= 0x80; return b.toString("base64"); };
const realKey = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { pub: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), privateKey }; };
const payload = { type: "proof", receipt_id: "abc", n: 1 };

test("L times a real key is the identity", () => {
  for (let i = 0; i < 3; i++) assert.ok(isId(mul(dec(Buffer.from(realKey().pub, "base64")), L)));
});

test("all 8 small-order points are named weak", () => {
  const pts = new Map();
  for (let i = 0; i < 400 && pts.size < 8; i++) { const q = dec(randomBytes(32)); if (q) { const t = mul(q, L); pts.set(enc(t), t); } }
  assert.equal(pts.size, 8);
  for (const [k, q] of pts) { assert.ok(isId(mul(q, 8n))); assert.equal(weakKeyReason(k), "a small-order point", k); }
});

test("the forgery: R the identity and S zero is refused by verifySignature, whatever the platform's own check says", async (t) => {
  const idKey = enc([0n, 1n]);
  const sig = Buffer.concat([Buffer.from(idKey, "base64"), Buffer.alloc(32)]);
  // Why it matters: up to Node 22 the platform's check alone accepts this forgery. Node 24's refuses it; Node 18.0 to
  // 18.3 can't be asked this way. The answer is noted, not required: it belongs to the platform, and it changes.
  const raw = await (async () => {
    const key = await webcrypto.subtle.importKey("raw", Buffer.from(idKey, "base64"), { name: "Ed25519" }, false, ["verify"]);
    return webcrypto.subtle.verify({ name: "Ed25519" }, key, sig, new TextEncoder().encode(canonicalJson(payload)));
  })().catch((e) => e.name);
  t.diagnostic(`this Node's own check of the forgery: ${raw}`);
  assert.equal(await verifySignature({ payload, signature: sig.toString("base64"), algorithm: "Ed25519", public_key: idKey }, [idKey]), false);
  assert.equal(await verifySignature({ payload, signature: sig.toString("base64"), algorithm: "Ed25519" }, [idKey]), false);
});

test("a real signature still verifies, also with a weak key listed beside the real one", async () => {
  const k = realKey();
  const signature = sign(null, Buffer.from(canonicalJson(payload)), k.privateKey).toString("base64");
  const doc = { payload, signature, algorithm: "Ed25519", public_key: k.pub };
  assert.equal(weakKeyReason(k.pub), null);
  assert.equal(await verifySignature(doc, [k.pub]), true);
  assert.equal(await verifySignature({ ...doc, public_key: undefined }, [enc([0n, 1n]), k.pub]), true);
});

test("non-canonical, off-curve and wrong-length encodings are named weak", () => {
  const raw = (y, s) => { const b = Buffer.alloc(32); for (let i = 0, v = y; i < 32; i++, v >>= 8n) b[i] = Number(v & 0xffn); if (s) b[31] |= 0x80; return b.toString("base64"); };
  for (const k of [raw(P + 1n, 0), raw(P, 1), raw(1n, 1)]) assert.equal(weakKeyReason(k), "a non-canonical encoding", k);
  let off;
  for (let i = 0; i < 200 && !off; i++) { const b = randomBytes(32); b[31] &= 0x7f; if (!dec(b) && !(BigInt("0x" + Buffer.from(b).reverse().toString("hex")) >= P)) off = b.toString("base64"); }
  assert.equal(weakKeyReason(off), "not a point on the curve");
  assert.equal(weakKeyReason(Buffer.alloc(31).toString("base64")), "not 32 bytes");
});

// 0.13.1, after a second attack: a real key with a small-order part added is refused too, and an outside attack's key
// lists (test/weak-keys-vectors.json) are each named as expected.
test("a real key plus an order-8 point is named outside the prime-order subgroup", () => {
  let t8 = null;
  for (let i = 0; i < 400 && !t8; i++) { const q = dec(randomBytes(32)); if (q) { const t = mul(q, L); if (!isId(mul(t, 4n))) t8 = t; } }
  assert.ok(t8);
  for (let i = 0; i < 3; i++) {
    const { pub } = realKey();
    assert.equal(weakKeyReason(pub), null);
    assert.equal(weakKeyReason(enc(add(dec(Buffer.from(pub, "base64")), t8))), "a point outside the prime-order subgroup");
  }
});

test("an outside attack's key lists are each named as expected", async () => {
  const { readFileSync } = await import("node:fs");
  const v = JSON.parse(readFileSync(new URL("./weak-keys-vectors.json", import.meta.url), "utf8"));
  const b = (h) => Buffer.from(h, "hex").toString("base64");
  const expect = { canon_small: "a small-order point", small_noncanon: "a non-canonical encoding", mixed_noncanon: "a non-canonical encoding", offcurve_noncanon: "a non-canonical encoding", offcurve: "not a point on the curve", mixed: "a point outside the prime-order subgroup" };
  for (const [g, reason] of Object.entries(expect)) for (const h of v[g]) assert.equal(weakKeyReason(b(h)), reason, g);
  for (const h of v.honest) assert.equal(weakKeyReason(b(h)), null);
  for (const f of v.forgeries) assert.notEqual(weakKeyReason(b(f.key)), null);
});
