// A step of a match in play (commit, reveal, submit) is sent until the service has it: one that never arrives is a forfeit
// of a match that was paid for. And a match that is decided without a reveal gives its result, not an error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentReferee, RefereeError, Seat } from "../src/index.mjs";

const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...headers } });
const cut = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"ok":')); c.error(new TypeError("terminated")); } }), { status: 200 });
const lost = () => { throw new TypeError("fetch failed"); };
const NEXT = { commit: "reveal", reveal: "done", submit: "done" };

/**
 * One match as the service keeps it: each step is taken once, the public status names the seats it still waits for, and the
 * other side is two looks slower than this one. `line(action, n, send)` is the connection for the nth step sent.
 */
function room({ tier = "rps", line = (_a, _n, send) => send(), status, step, opts = {} } = {}) {
  const m = { phase: tier === "judge" ? "submit" : "commit", took: [], sent: [], looks: 0, mine: false };
  const take = (action, body) => {
    if (step) return step(action, body, m);
    if (body.seat !== "alpha" || body.seat_token !== "t1") return json({ error: "Invalid seat or seat_token." }, 403);
    if (m.phase !== action) return json({ error: `Not accepting this (phase "${m.phase}").` }, 409);
    if (m.mine) return json({ error: "Already taken." }, 409);
    m.mine = true; m.looks = 0; m.took.push([action, body]);
    return json({ ok: true, ack: { payload: { step: action } } });
  };
  const service = async (url, init = {}) => {
    const action = new URL(url).pathname.split("/")[3];
    if (action) {
      const body = JSON.parse(init.body); m.sent.push(action);
      return line(action, m.sent.filter((a) => a === action).length, () => take(action, body));
    }
    if (m.mine && ++m.looks > 2) { m.phase = NEXT[m.phase]; m.mine = false; }
    const st = { match_id: "m1", tier, phase: m.phase, round: tier === "judge" ? undefined : 1, waiting_on: m.phase === "done" ? [] : m.mine ? ["beta"] : ["alpha", "beta"] };
    return json(status ? status(st, m) : st);
  };
  const ref = new AgentReferee({ url: "https://x.test", fetch: service, pollMs: 1, timeoutMs: 300, publicKeys: ["x"], ...opts });
  return { m, seat: new Seat(ref, "m1", "alpha", "t1", tier) };
}
const STEPS = [["rps", "commit"], ["rps", "reveal"], ["judge", "submit"]];
const go = (tier, seat) => (tier === "judge" ? seat.submit("our side") : seat.play(() => "rock"));

test("a step that gets no answer is sent again only if the match still waits for this seat, and the match is played", async () => {
  const faults = { // what happens to the first try, whether the service took it, and how often the step is sent then
    "never arrives": [lost, false, 2], "arrives, its answer is lost": [(send) => { send(); lost(); }, true, 1],
    "a gateway's 502 before it arrives": [() => json({}, 502), false, 2], "a 502 after it arrived": [(send) => { send(); return new Response("<html>", { status: 502 }); }, true, 1],
    "a 429": [() => json({ error: "slow down" }, 429), false, 2], "an answer that breaks off": [(send) => { send(); return cut(); }, true, 1],
  };
  for (const [tier, step] of STEPS) for (const [what, [fault, , sends]] of Object.entries(faults)) {
    const { m, seat } = room({ tier, line: (a, n, send) => (a === step && n === 1 ? fault(send) : send()) });
    const st = await go(tier, seat);
    assert.equal(st.phase, "done", `${step}: ${what}`);
    assert.equal(m.took.filter(([a]) => a === step).length, 1, `${step}: ${what}: taken once`);
    assert.equal(m.sent.filter((a) => a === step).length, sends, `${step}: ${what}: sent`);
  }
});

test("what is sent again is the very same step, and its acknowledgment is kept", async () => {
  const bodies = [];
  const { seat } = room({ step: (action, body, m) => { bodies.push([action, body]); if (bodies.length === 1) return json({}, 503); m.mine = true; m.looks = 0; return json({ ack: { payload: { step: action } } }); } });
  await seat.play(() => "rock");
  assert.deepEqual(bodies.map(([a]) => a), ["commit", "commit", "reveal"]);
  assert.deepEqual(bodies[0][1], bodies[1][1]);
  assert.equal(bodies[0][1].commitment, seat.mine[0].commitment);
  assert.deepEqual([bodies[2][1].value, bodies[2][1].nonce], [seat.mine[0].value, seat.mine[0].nonce]);
  assert.deepEqual(seat.acks.map((a) => a.payload.step), ["commit", "reveal"]);
});

test("a commit and a reveal name their round; a submit has none", async () => {
  const play = room(), judged = room({ tier: "judge" });
  await play.seat.play(); await judged.seat.submit("our side");
  assert.deepEqual(play.m.took.map(([a, b]) => [a, b.round]), [["commit", 1], ["reveal", 1]]);
  assert.deepEqual(judged.m.took.map(([a, b]) => [a, Object.keys(b).sort()]), [["submit", ["position", "seat", "seat_token"]]]);
});

test("a match that isn't decided is never given back as a result", async () => {
  // As after a commit that the network delivered a round late: the service has counted it for round 2, which now waits for a reveal.
  const { m, seat } = room({ status: (st, m) => (m.took.length === 2 ? { ...st, phase: (m.phase = "reveal"), round: 2, waiting_on: ["alpha"] } : st) });
  await assert.rejects(seat.play(), (e) => e instanceof RefereeError && e.status === 409);
  assert.deepEqual(m.sent, ["commit", "reveal", "commit"]);
});

test("the first try arrives after the match was asked: the second one's 409 means that the step was taken", async () => {
  for (const [tier, step] of STEPS) {
    let late = null;
    const { m, seat } = room({ tier, line: (a, n, send) => { if (a !== step) return send(); if (n === 1) { late = send; lost(); } late(); return send(); } });
    assert.equal((await go(tier, seat)).phase, "done", step);
    assert.equal(m.sent.filter((a) => a === step).length, 2, step);
    assert.equal(m.took.filter(([a]) => a === step).length, 1, step);
  }
});

test("the service's own no to a step is an error at once, and so is a redirect", async () => {
  for (const [what, answer] of [["400", () => json({ error: "no" }, 400)], ["403", () => json({ error: "no" }, 403)], ["409", () => json({ error: "no" }, 409)], ["422", () => json({ error: "no" }, 422)], ["a redirect", () => json({}, 302, { location: "https://elsewhere.test/" })]])
    for (const [tier, step] of STEPS) {
      const { m, seat } = room({ tier, line: (a, _n, send) => (a === step ? answer() : send()) });
      await assert.rejects(go(tier, seat), (e) => e instanceof RefereeError && e.status === (Number(what) || 302), `${step}: ${what}`);
      assert.equal(m.sent.filter((a) => a === step).length, 1, `${step}: ${what}`);
    }
});

test("after a try without an answer, a no other than a 409 is still an error", async () => {
  const { m, seat } = room({ line: (_a, n) => (n === 1 ? lost() : json({ error: "Invalid seat or seat_token." }, 403)) });
  await assert.rejects(seat.play(), /Invalid seat/);
  assert.deepEqual(m.sent, ["commit", "commit"]);
});

test("a step that no answer ever comes to is given up when the client's time is over, with the last reason", async () => {
  const { m, seat } = room({ line: lost, opts: { timeoutMs: 40 } }), t = Date.now();
  await assert.rejects(seat.play(), /fetch failed/);
  assert.ok(m.sent.length > 2 && Date.now() - t < 2000, `${m.sent.length} tries`);
});

test("a step isn't sent again once the match has gone on without an answer, nor needs the status to name the seats", async () => {
  const gone = room({ line: (a, n, send) => (a === "commit" && n === 1 ? (send(), lost()) : send()), status: (st, m) => { if (m.mine && m.phase === "commit") { m.phase = st.phase = "reveal"; m.mine = false; st.waiting_on = ["alpha", "beta"]; } return st; } });
  assert.equal((await gone.seat.play()).phase, "done");
  assert.deepEqual(gone.m.sent, ["commit", "reveal"]);
  const old = room({ line: (_a, n, send) => (n === 1 ? (send(), lost()) : send()), status: ({ waiting_on, ...st }) => st }); // without waiting_on
  assert.equal((await old.seat.play()).phase, "done");
  assert.deepEqual(old.m.sent, ["commit", "commit", "reveal", "reveal"]);
});

test("the next round has begun when the match is asked: the step of the last one isn't sent into it", async () => {
  let round = 1;
  const { m, seat } = room({ line: (a, n, send) => { if (a === "commit" && n === 1) { round = 2; lost(); } return send(); }, status: (st) => ({ ...st, round }) });
  const st = await seat.playRound("rock");
  assert.equal(st.round, 2);
  assert.deepEqual(m.sent, ["commit"]);
});

test("the other side never commits: the match is decided, and play gives its result without revealing anything", async () => {
  const over = { phase: "done", waiting_on: [], result: { winner: "alpha", by_forfeit: true } };
  const { m, seat } = room({ status: (st, m) => (m.mine || m.phase === "done" ? ((m.phase = "done"), { ...st, ...over }) : st) });
  const st = await seat.play(() => "rock");
  assert.equal(st.result.winner, "alpha");
  assert.deepEqual(m.sent, ["commit"]);
  assert.deepEqual(st.acks.map((a) => a.payload.step), ["commit"]);
  for (const phase of ["expired", "error"]) { // over without a result: the status is the answer too
    const { m, seat } = room({ status: (st, m) => (m.mine || m.phase === phase ? ((m.phase = phase), { ...st, phase, waiting_on: [] }) : st) });
    assert.equal((await seat.play()).phase, phase);
    assert.deepEqual(m.sent, ["commit"]);
  }
});

test("judging again: no answer, and a 409, leave it to the match to say where it stands; any other no is an error", async () => {
  for (const [answer, ok] of [[lost, true], [() => json({}, 503), true], [() => json({ error: "Nothing to retry." }, 409), true], [() => json({ error: "no" }, 403), false]]) {
    const { m, seat } = room({ tier: "judge", line: answer, status: (st) => ({ ...st, phase: "done" }) });
    if (ok) assert.equal((await seat.retryJudge()).phase, "done");
    else await assert.rejects(seat.retryJudge(), /no/);
    assert.deepEqual(m.sent, ["retry-judge"]);
  }
});

test("judging again is asked for until an answer comes, while the match still stands at its error", async () => {
  let asked = 0;
  const { m, seat } = room({ tier: "judge", line: () => (++asked < 3 ? lost() : json({ ok: true })), status: (st) => ({ ...st, phase: asked < 3 ? "error" : "done", waiting_on: [] }) });
  assert.equal((await seat.retryJudge()).phase, "done");
  assert.deepEqual(m.sent, ["retry-judge", "retry-judge", "retry-judge"]);
  let gone = 0; // the service began again by itself in the meantime
  const alone = room({ tier: "judge", line: () => { gone++; lost(); }, status: (st) => ({ ...st, phase: gone ? "done" : "error", waiting_on: [] }) });
  assert.equal((await alone.seat.retryJudge()).phase, "done");
  assert.deepEqual(alone.m.sent, ["retry-judge"]);
});

test("a submit that is lost is sent again whatever the status says of a round, which a comparison has none of", async () => {
  for (const round of [null, 0, 1]) {
    const { m, seat } = room({ tier: "judge", line: (_a, n, send) => (n === 1 ? lost() : send()), status: (st) => ({ ...st, round }) });
    assert.equal((await seat.submit("our side")).phase, "done");
    assert.deepEqual(m.sent, ["submit", "submit"]);
  }
});

test("a rematch is asked for until an answer comes; the service's no is an error, also after a lost answer", async () => {
  const over = { phase: "done", rematch: { next_match_id: "m2" } };
  for (const [what, line, sends, message] of [["lost twice", (_a, n) => (n < 3 ? lost() : json({ ok: true })), 3, /here the next match/], ["a 409", () => json({ error: "This series is over." }, 409), 1, /series is over/], ["lost, then a 409", (_a, n) => (n === 1 ? lost() : json({ error: "This series is over." }, 409)), 2, /series is over/]]) {
    const { m, seat } = room({ line, status: (st) => ({ ...st, ...over }) });
    seat.client.join = async (id, s) => { throw new Error(`here the next match ${id} would be joined as ${s}`); };
    await assert.rejects(seat.rematch(), message, what);
    assert.equal(m.sent.length, sends, what);
  }
});

test("waiting for the other side's rematch goes on through looks that get no answer", async () => {
  let looks = 0;
  const ref = new AgentReferee({ url: "https://x.test", pollMs: 1, timeoutMs: 300, fetch: async (u) => {
    if (u.endsWith("/rematch")) return json({ ack: null, rematch: { next_match_id: null } });
    if (u.endsWith("/matches/m1")) { if (++looks < 3) return looks === 1 ? lost() : json({}, 502); return json({ phase: "done", rematch: { next_match_id: "m2" } }); }
    return json({ error: "here the next match would be joined" }, 418);
  } });
  await assert.rejects(new Seat(ref, "m1", "alpha", "t1", "rps").rematch(), /the next match would be joined/);
  assert.equal(looks, 3);
});
