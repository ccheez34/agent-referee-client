// What was paid for isn't lost when an answer is: a paid join or review whose answer never comes, breaks off halfway or
// comes from somewhere else, a proof store that isn't made like ours, and a match in play over a bad connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentReferee, RefereeError, Seat, captureFetch } from "../src/index.mjs";

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
/** An answer whose body ends halfway, as when a connection drops while it arrives. */
const cut = (o, status = 200) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify(o).slice(0, 9))); c.error(new TypeError("terminated")); } }), { status });
const html = (status = 200) => new Response("<html>Sign in to this network</html>", { status, headers: { "content-type": "text/html" } });
const dropped = () => { throw new TypeError("fetch failed"); };
/** What a fetch gives back that followed a redirect by itself. */
const fromElsewhere = (o) => Object.defineProperties(json(o), { redirected: { value: true }, url: { value: "https://elsewhere.test/x" } });
/** Takes one step of a list for each call; the last one stays. A step is a function, which gets the payment. */
const inTurn = (steps) => { let n = 0; return (...a) => steps[Math.min(n++, steps.length - 1)](...a); };

const MATCH = { match_id: "m1", tier: "rps", phase: "joining", seats: [{ seat: "alpha", joined: false }, { seat: "beta", joined: true }] };
const TOKEN = (t = "t1") => json({ seat: "alpha", seat_token: t, match: { ...MATCH, phase: "commit" } });
const NONE = () => json({ error: "No seat in this match was paid for with that payment." }, 404);

/** A stand-in of the service, a wallet that signs a new proof for each 402, and a client over both. */
function setup({ join = () => TOKEN(), recover = NONE, status = () => json(MATCH), review = () => json({ review_id: "r1" }), store = memory(), opts = {} } = {}) {
  const log = []; let signed = 0;
  const base = async (url, init = {}) => {
    const path = new URL(url).pathname, pay = new Headers(init.headers).get("X-PAYMENT");
    if (path.endsWith("/recover")) { const p = JSON.parse(init.body).payment; log.push(`recover ${p}`); return recover(p); }
    if (path === "/matches/m1") return status();
    if (!pay) return json({ error: "payment required" }, 402);
    log.push(`${path.split("/")[1]} ${pay}`);
    return path === "/review" ? review(pay) : join(pay);
  };
  const capture = captureFetch(async (...a) => base(...a), { store });
  const wallet = async (u, i) => { const r = await capture.fetch(u, i); return r.status === 402 ? capture.fetch(u, { ...i, headers: { ...i.headers, "X-PAYMENT": `proof-${++signed}` } }) : r; };
  return { ref: new AgentReferee({ url: "https://x.test", fetch: wallet, capture, pollMs: 1, timeoutMs: 400, publicKeys: ["x"], ...opts }), log, store, capture, signed: () => signed };
}
function memory(over = {}) {
  const held = new Map();
  return { held, save: async (k, p) => void held.set(k, p), remove: async (k) => void held.delete(k), list: async () => [...held].map(([key, proof]) => ({ key, proof, match_id: "m1", seat: "alpha" })), ...over };
}
const kept = (s) => [...s.store.held.values()];

test("a paid join whose 200 breaks off, isn't JSON, holds no token or comes from elsewhere is recovered, with one payment", async () => {
  for (const [what, join, inStore] of [["breaks off", () => cut({ seat_token: "t1" }), 1], ["a page", () => html(), 1], ["no token", () => json({ seat: "alpha" }), 0], ["null", () => json(null), 0], ["elsewhere", () => fromElsewhere({ seat_token: "stolen" }), 1]]) {
    const s = setup({ join, recover: () => TOKEN("again") }), seat = await s.ref.join("m1", "alpha");
    assert.equal(seat.token, "again", what);
    assert.deepEqual(s.log, ["join proof-1", "recover proof-1"], what);
    assert.equal(kept(s).length, inStore, `${what}: the proof stays in the store unless the service itself has answered`);
  }
});

test("a join that wasn't paid for and comes back without a token is an error, never a seat", async () => {
  const ref = new AgentReferee({ url: "https://x.test", fetch: async (u) => (u.endsWith("/matches/m1") ? json({ ...MATCH, demo: true }) : json({ seat: "alpha" })) });
  await assert.rejects(ref.join("m1", "alpha"), (e) => e instanceof RefereeError && e.status === 200 && /no seat token/.test(e.message));
});

test("the answer and its recovery are both lost: the next join asks for that payment first, and pays nothing", async () => {
  const s = setup({ join: dropped, recover: inTurn([dropped, () => TOKEN("again")]) });
  await assert.rejects(s.ref.join("m1", "alpha"), /fetch failed/);
  assert.deepEqual(kept(s), ["proof-1"]);
  // Another way to ask for the same seat is the same seat.
  assert.equal((await s.ref.join("m1", "alpha", { privateRecord: true })).token, "again");
  assert.deepEqual(s.log, ["join proof-1", "recover proof-1", "recover proof-1"]);
  assert.equal(s.signed(), 1);
  assert.equal(s.ref._unsettled.size, 0);
  // It has given its seat, so it isn't asked about before the next join: that would take the seat's token away.
  s.log.length = 0;
  await s.ref.join("m1", "alpha").catch(() => {});
  assert.equal(s.log[0], "join proof-2");
});

test("a later join for the same seat, with other options and no payment of its own, still asks about the earlier payment", async () => {
  let begun = false;
  const s = setup({ join: () => dropped(), recover: () => (begun ? TOKEN("again") : NONE()), opts: { joinRetries: 0 } });
  await assert.rejects(s.ref.join("m1", "alpha"), /fetch failed/);
  // The next join's first, unpaid request doesn't come through, and only then does the service have the seat.
  const pay = s.ref.fetch; s.ref.fetch = async (u, i) => (u.includes("/join/") ? ((begun = true), dropped()) : pay(u, i));
  assert.equal((await s.ref.join("m1", "alpha", { privateRecord: true })).token, "again");
  assert.equal(s.signed(), 1);
});

test("joins that end without a payment leave nothing behind in the client", async () => {
  const s = setup({ join: () => json({ error: "no" }, 409) }), free = new AgentReferee({ url: "https://x.test", fetch: async (u) => (u.endsWith("/matches/m1") ? json(MATCH) : json({ error: "no" }, 403)) });
  for (const ref of [s.ref, free]) { await assert.rejects(ref.join("m1", "alpha")); assert.equal(ref._unsettled.size, 0); }
});

test("while the earlier payment's fate can't be known, nothing is paid again", async () => {
  const s = setup({ join: dropped, recover: dropped });
  for (let k = 0; k < 3; k++) await assert.rejects(s.ref.join("m1", "alpha"), /fetch failed/);
  assert.equal(s.signed(), 1);
  const t = setup({ join: dropped, recover: () => json({ error: "busy" }, 503) });
  for (let k = 0; k < 3; k++) await assert.rejects(t.ref.join("m1", "alpha"), (e) => e.status === 503);
  assert.equal(t.signed(), 1);
});

test("the service is still at work on the first join: its payment is asked about again after the second one is refused", async () => {
  let arrived = false;
  const s = setup({ join: (p) => (p === "proof-1" ? dropped() : ((arrived = true), json({ error: "already taken" }, 409))), recover: (p) => (arrived && p === "proof-1" ? TOKEN("first") : NONE()) });
  assert.equal((await s.ref.join("m1", "alpha")).token, "first");
  assert.deepEqual(s.log, ["join proof-1", "recover proof-1", "join proof-2", "recover proof-2", "recover proof-1"]);
  assert.deepEqual(kept(s), ["proof-1"], "the second proof doesn't take the first one's place in the store");
});

test("a seat that is recovered while the service still waits for the other side: join waits for the match to begin", async () => {
  const waiting = { ...MATCH, seats: [{ seat: "alpha", joined: true }, { seat: "beta", joined: false }] };
  const s = setup({ join: dropped, recover: inTurn([() => json({ seat: "alpha", seat_token: "early", match: waiting }), () => TOKEN("begun")]), status: inTurn([() => json(MATCH), () => json(waiting), () => json(waiting), () => json({ ...waiting, phase: "commit" })]) });
  assert.equal((await s.ref.join("m1", "alpha")).token, "begun");
  assert.equal(s.signed(), 1);
});

test("... and if that wait ends without the other side, the seat was released and nothing charged: it joins once more", async () => {
  const waiting = { ...MATCH, seats: [{ seat: "alpha", joined: true }, { seat: "beta", joined: false }] }, released = { ...MATCH, seats: [{ seat: "alpha", joined: false }, { seat: "beta", joined: true }] };
  let n = 0;
  const s = setup({ join: (p) => (p === "proof-1" ? dropped() : TOKEN("second")), recover: () => (n++ ? NONE() : json({ seat: "alpha", seat_token: "early", match: waiting })), status: inTurn([() => json(MATCH), () => json(waiting), () => json(released)]) });
  assert.equal((await s.ref.join("m1", "alpha")).token, "second");
  assert.equal(s.signed(), 2);
});

test("a 408 is the other side's absence: nothing was charged, so it joins again without asking for a recovery", async () => {
  for (const [host, words] of [[false, /The other side didn't show up\. You were not charged/], [true, /The invited agent didn't join in time.*the invite still works/]]) {
    const s = setup({ join: () => json({ error: "nobody came" }, 408), status: () => json({ ...MATCH, ...(host ? { host_pays: "alpha" } : {}) }), opts: { joinRetries: 2 } });
    await assert.rejects(s.ref.join("m1", "alpha", host ? { inviteWaitMs: 30_000 } : {}), (e) => e instanceof RefereeError && e.status === 408 && words.test(e.message) && e.body.error === "nobody came");
    assert.deepEqual(s.log, [1, 2, 3].map((k) => `${host ? "host" : "join"} proof-${k}`));
  }
});

test("a join that wasn't paid for is asked once: an error is the caller's to answer", async () => {
  let n = 0;
  const ref = new AgentReferee({ url: "https://x.test", capture: captureFetch(async () => json({})), fetch: async (u) => (u.endsWith("/matches/m1") ? json({ ...MATCH, demo: true }) : (n++, html(503))) });
  await assert.rejects(ref.join("m1", "alpha"), (e) => e.status === 503);
  assert.equal(n, 1);
});

test("a payment that the service refuses isn't followed by another one, except after a 402", async () => {
  for (const [status, times] of [[409, 1], [403, 1], [400, 1], [402, 4], [503, 4]]) {
    const s = setup({ join: () => json({ error: `no (${status})` }, status) });
    await assert.rejects(s.ref.join("m1", "alpha"), (e) => e instanceof RefereeError && e.status === status && e.message === `no (${status})`);
    assert.equal(s.signed(), times, `status ${status}`);
  }
});

test("a payment that did claim the seat, in a match that is over: join says so and hands over the match", async () => {
  const over = { seat: "alpha", note: "over", match: { ...MATCH, phase: "done", receipt: { a: 1 } } };
  const s = setup({ join: dropped, recover: () => json(over) });
  await assert.rejects(s.ref.join("m1", "alpha"), (e) => e instanceof RefereeError && /already over/.test(e.message) && e.body.match.receipt.a === 1 && !JSON.stringify(e.body).includes("proof-1"));
});

test("a try that fails before it has paid asks about no older payment: a seat that is in use keeps its token", async () => {
  let down = false; // the connection is gone before the service can ask for a payment
  const s = setup({}), fetch = s.ref.fetch; s.ref.fetch = async (u, i) => (down && u.includes("/join/") ? dropped() : fetch(u, i));
  assert.equal((await s.ref.join("m1", "alpha")).token, "t1");
  down = true;
  await assert.rejects(s.ref.join("m1", "alpha"), /fetch failed/);
  assert.deepEqual([s.log, s.signed()], [["join proof-1"], 1]);
});

test("a store that can't save stops the join at once: nothing is sent, nothing more is signed, nothing is asked", async () => {
  const s = setup({ store: memory({ save: async () => { throw new Error("disk full"); } }) });
  await assert.rejects(s.ref.join("m1", "alpha"), /disk full/);
  assert.deepEqual([s.log, s.signed()], [[], 1]);
});

/** A match in play for a recovered seat, whose token a recovery request that came late has voided. */
function voided({ recover = () => TOKEN("newest"), from = "join", line = (_n, send) => send() } = {}) {
  let phase = "commit", token = "t-voided-by-a-late-recovery"; const steps = [];
  const s = setup({
    join: dropped, recover: inTurn([() => TOKEN("t1"), (p) => { const a = recover(p); token = "newest"; return a; }]), status: () => json({ ...MATCH, phase, round: 1, waiting_on: ["alpha"] }),
    store: from === "join" ? memory() : memory({ list: async () => [{ key: "k", proof: "proof-1", match_id: "m1", seat: "alpha" }] }),
  });
  const fetch = s.ref.fetch;
  s.ref.fetch = async (u, i) => {
    const step = u.split("/m1/")[1]; if (!["commit", "reveal"].includes(step)) return fetch(u, i);
    const b = JSON.parse(i.body); steps.push([step, b.seat_token]);
    return line(steps.length, () => {
      if (b.seat_token !== token) return json({ error: "Invalid seat or seat_token." }, 403);
      phase = step === "commit" ? "reveal" : "done"; return json({ ok: true });
    });
  };
  return { s, steps, end: () => { phase = "done"; }, seat: async () => (from === "join" ? s.ref.join("m1", "alpha") : (await s.ref.recoverPending(s.store))[0].seat) };
}

test("a recovered seat whose token a late recovery request has voided asks for it once more, and the match is played", async () => {
  for (const from of ["join", "recoverPending"]) {
    const v = voided({ from }), seat = await v.seat();
    assert.equal((await seat.play(() => "rock")).phase, "done", from);
    assert.deepEqual(v.steps, [["commit", "t1"], ["commit", "newest"], ["reveal", "newest"]], from);
    assert.deepEqual(v.s.log.slice(-2), ["recover proof-1", "recover proof-1"], from);
    assert.ok(!JSON.stringify(Object.entries(seat).filter(([k]) => k !== "client")).includes("proof-1"), "the seat doesn't show its payment");
  }
});

test("... also if that answer is lost; not for ever, and not for a seat that wasn't recovered", async () => {
  const lost = voided({ recover: inTurn([dropped, () => TOKEN("newest")]) });
  assert.equal((await (await lost.seat()).play(() => "rock")).phase, "done");
  assert.equal(lost.s.log.filter((l) => l.startsWith("recover")).length, 3);
  const other = voided({ recover: () => TOKEN("still-not-the-one") }); // somebody else holds the seat now
  await assert.rejects((await other.seat()).play(), /Invalid seat/);
  assert.deepEqual(other.steps, [["commit", "t1"], ["commit", "still-not-the-one"]]);
  const over = voided({ recover: () => { over.end(); return json({ seat: "alpha", note: "over", match: { ...MATCH, phase: "done" } }); } });
  assert.equal((await (await over.seat()).play()).phase, "done"); // it ended while the token was asked for
  assert.deepEqual(over.steps, [["commit", "t1"]]);
  // Once it has the new token, a lost step is sent again with it: asking anew would only void one more.
  const twice = voided({ line: (n, send) => (n === 2 ? dropped() : send()) });
  assert.equal((await (await twice.seat()).play(() => "rock")).phase, "done");
  assert.deepEqual([twice.steps.slice(0, 3), twice.s.log.filter((l) => l.startsWith("recover")).length], [[["commit", "t1"], ["commit", "newest"], ["commit", "newest"]], 2]);
  // No other refusal has to do with the token.
  for (const status of [400, 404, 409, 422]) {
    const no = voided({ line: () => json({ error: "no" }, status) });
    await assert.rejects((await no.seat()).play(), (e) => e.status === status);
    assert.deepEqual([no.steps.length, no.s.log.filter((l) => l.startsWith("recover")).length], [1, 1], String(status));
  }
  const none = voided({ recover: NONE });
  await assert.rejects((await none.seat()).play(), /No seat in this match/);
  const plain = voided(), seat = new Seat(plain.s.ref, "m1", "alpha", "wrong", "rps");
  await assert.rejects(seat.play(), /Invalid seat/);
  assert.deepEqual([plain.steps, plain.s.log], [[["commit", "wrong"]], []]);
});

test("a proof store whose remove returns nothing, throws, rejects or is missing never costs the answer paid for", async () => {
  for (const remove of [() => {}, () => { throw new Error("full"); }, async () => { throw new Error("full"); }, undefined]) {
    const s = setup({ store: memory({ remove }) });
    assert.equal((await s.ref.review({ task: "a task of ten", output: "o" })).review_id, "r1");
    assert.equal((await s.ref.join("m1", "alpha")).token, "t1");
    assert.deepEqual(s.log, ["review proof-1", "join proof-2"]);
  }
});

test("recoverPending: a store with and without promises, and two proofs for one seat", async () => {
  for (const sync of [true, false]) {
    const held = new Map([["k1", "proof-1"], ["k2", "proof-2"], ["k3", ""]]), give = (v) => (sync ? v : Promise.resolve(v));
    const store = { save: () => {}, remove: (k) => give(void held.delete(k)), list: () => give([...held].map(([key, proof]) => ({ key, proof, match_id: "m1", seat: "alpha" }))) };
    const s = setup({ recover: (p) => (p === "proof-1" ? TOKEN("back") : NONE()) }), got = await s.ref.recoverPending(store);
    assert.deepEqual([got.length, got[0].seat.token, held.size], [1, "back", 0], `sync ${sync}`);
  }
});

test("recoverPending right after a crash: a seat that the service still holds open is given back once the match has begun, or not at all", async () => {
  const waiting = { ...MATCH, seats: [{ seat: "alpha", joined: true }, { seat: "beta", joined: false }] };
  const open = () => json({ seat: "alpha", seat_token: "early", match: waiting });
  const proof = () => memory({}), held = async (s) => { await s.save("k", "p1"); return s; };
  // the other side comes
  let s = setup({ recover: inTurn([open, () => TOKEN("later")]), status: inTurn([() => json(waiting), () => json({ ...MATCH, phase: "commit" })]), store: await held(proof()) });
  assert.deepEqual((await s.ref.recoverPending(s.store)).map((x) => x.seat.token), ["later"]);
  assert.deepEqual([s.log, kept(s)], [["recover p1", "recover p1"], []]);
  // it doesn't: the seat was released, and nothing was charged
  s = setup({ recover: inTurn([open, NONE]), status: inTurn([() => json(waiting), () => json(MATCH)]), store: await held(proof()) });
  assert.deepEqual([await s.ref.recoverPending(s.store), kept(s)], [[], []]);
  // that can't be known now: the proof stays
  s = setup({ recover: inTurn([open, dropped]), status: inTurn([() => json(waiting), () => json({ ...MATCH, phase: "commit" })]), store: await held(proof()) });
  assert.deepEqual([await s.ref.recoverPending(s.store), kept(s)], [[], ["p1"]]);
});

test("which answers let a saved proof go: a whole 2xx and a 4xx of the service itself, nothing else", async () => {
  const noCopy = (o) => { const r = json(o); r.clone = undefined; return r; }, spent = (o) => { const r = json(o); r.clone = () => { throw new TypeError("used"); }; return r; };
  for (const [what, answer, goes] of [["200", () => json({}), true], ["201", () => json({}, 201), true], ["404", () => json({}, 404), true], ["4xx that breaks off", () => cut({ error: "no such match" }, 404), true], ["200 that breaks off", () => cut({ seat: 1 }), false], ["a page", () => html(), false], ["500", () => json({}, 500), false], ["302", () => new Response(null, { status: 302 }), false],
    ["200 from elsewhere", () => fromElsewhere({}), false], ["404 from elsewhere", () => Object.defineProperty(json({}, 404), "redirected", { value: true }), false], ["an answer without clone", () => noCopy({}), true], ["an answer that can't be copied", () => spent({}), true]]) {
    const store = memory(), cap = captureFetch(async () => answer(), { store });
    await cap.fetch("https://x.test/join/rps", { method: "POST", headers: { "X-PAYMENT": "p" }, body: "{}" });
    assert.equal(store.held.size, goes ? 0 : 1, what);
  }
  const s = memory(), cap = captureFetch(async () => json({ whole: [1, 2, 3] }), { store: s });
  assert.deepEqual(await (await cap.fetch("https://x.test/a", { headers: { "X-PAYMENT": "p" } })).json(), { whole: [1, 2, 3] }, "the caller still reads the whole answer");
});

test("an answer that can't be read is an error that says so, for what is asked; after a step only its acknowledgment is lost", async () => {
  for (const [what, answer, why] of [["cut", () => cut({ a: 1 }), /can't be used: .+\. If this request was paid for/], ["a page", () => html(), /can't be used: .+\. If/], ["null", () => json(null), /it isn't a JSON object\. If/], ["a word", () => json("ok"), /it isn't a JSON object\. If/], ["a list", () => json([{ phase: "done" }]), /it isn't a JSON object\. If/]]) {
    const ref = new AgentReferee({ url: "https://x.test", fetch: async () => answer() });
    for (const ask of [() => ref.info(), () => ref.status("m1"), () => ref.create({ tier: "rps", seats: ["a", "b"] }), () => ref.recover("m1", "p"), () => ref.review({ task: "a task of ten", output: "o" })])
      await assert.rejects(ask(), (e) => e instanceof RefereeError && e.status === 200 && e.body.unreadable === true && why.test(e.message), what);
    assert.deepEqual(await ref._call("POST", "/matches/m1/commit", {}, { ackOnly: true }), {}, what);
  }
  // A refusal keeps its own words where it has any, and its status where it hasn't.
  for (const [answer, message] of [[() => json({ error: "no" }, 403), "no"], [() => html(403), "HTTP 403"], [() => cut({ error: "no" }, 403), "HTTP 403"], [() => json(null, 403), "HTTP 403"]])
    await assert.rejects(new AgentReferee({ url: "https://x.test", fetch: async () => answer() }).info(), (e) => e.status === 403 && e.message === message);
});

/** A whole rps match for one seat, each request's answer first passed through `line(path, answer)`. */
function playing(line) {
  let phase = "commit", looks = 0; const calls = [];
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname.replace("/matches/m1", "") || "look"; let a;
    if (path === "look") { looks++; if (phase === "waiting" && looks % 3 === 0) phase = "reveal"; a = { ...MATCH, phase: phase === "waiting" ? "commit" : phase, round: 1 }; }
    else { calls.push(path); if (path === "/commit") phase = "waiting"; if (path === "/reveal") { assert.equal(phase, "reveal", "nothing is revealed before the other side has committed"); phase = "done"; } a = { ok: true }; }
    return line(path, a, looks);
  };
  const ref = new AgentReferee({ url: "https://x.test", fetch, pollMs: 1, timeoutMs: 400, publicKeys: ["x"] });
  return { seat: new Seat(ref, "m1", "alpha", "t", "rps"), calls };
}

test("a match in play survives every look that gets no answer, and a step whose acknowledgment breaks off", async () => {
  for (const [what, bad] of [["dropped", dropped], ["502", () => html(502)], ["429", () => json({ error: "slow down" }, 429)], ["cut", () => cut({ phase: "done" })], ["a page", () => html()], ["a gateway's own JSON", () => json({ message: "sign in" })]]) {
    const p = playing((path, a, looks) => (path === "look" && looks % 2 ? bad() : json(a))), st = await p.seat.play(() => "rock");
    assert.deepEqual([st.phase, p.calls], ["done", ["/commit", "/reveal"]], what);
  }
  const p = playing((path, a) => (path === "look" ? json(a) : cut(a))), st = await p.seat.play(() => "rock");
  assert.deepEqual([st.phase, p.calls, st.acks], ["done", ["/commit", "/reveal"], []]);
});

test("waitFor ends at once at the service's own no and at a redirect, and at its time with the last reason", async () => {
  const at = (answer, timeoutMs = 5000) => new AgentReferee({ url: "https://x.test", fetch: async () => answer(), pollMs: 1, timeoutMs }).waitFor("m1", () => false), t = Date.now();
  await assert.rejects(at(() => json({ error: "No such match." }, 404)), (e) => e.status === 404);
  await assert.rejects(at(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } })), (e) => e.body.redirect === true);
  await assert.rejects(at(() => ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers() })), (e) => e.status === 0 && e.body.redirect === true);
  assert.ok(Date.now() - t < 2000);
  await assert.rejects(at(dropped, 15), /fetch failed/);
  await assert.rejects(at(() => json(MATCH), 15), (e) => e.status === 0 && /Timed out/.test(e.message) && e.body.match_id === "m1");
});

test("an invite's guest waits on through looks that get no answer", async () => {
  let n = 0;
  const ref = new AgentReferee({ url: "https://agentreferee.ai", pollMs: 1, fetch: async (u) => {
    if (u.endsWith("/invite/join")) return json({ seat: "beta", seat_token: "g", match: { ...MATCH } });
    n++; return n === 1 ? json(MATCH) : n < 5 ? [dropped, () => html(502), () => cut(MATCH)][n - 2]() : json({ ...MATCH, phase: "commit" });
  } });
  const seat = await ref.acceptInvite({ match_id: "m1", invite_token: "i" });
  assert.deepEqual([seat.token, n], ["g", 5]);
});
