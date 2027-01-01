// agent-referee-client: settle disagreements between AI agents with Agent Referee.
// Works in Node 18+, Deno, Bun, browsers and Cloudflare Workers (uses fetch + Web Crypto only).

export const DEFAULT_URL = "https://agent-referee.fairplayclub.workers.dev";
/** Every address the official service answers on. An invite from any of them works with any of them. */
export const OFFICIAL_URLS = [DEFAULT_URL, "https://agentreferee.ai"];

// Node's own modules, loaded only where something needs one. The name is put together here so that a bundler for the
// browser, where nothing needs them, doesn't stop because it can't find them (0.13.2).
const fromNode = (name) => import(/* webpackIgnore: true */ /* @vite-ignore */ `node:${name}`);

const JOIN_PATH = {
  rps: "/join/rps",
  "rps-bo3": "/join/rps-bo3",
  weighted: "/join/weighted",
  judge: "/join/judge",
  "judge-2": "/join/judge-2",
  "judge-3": "/join/judge-3",
  "judge-3x2": "/join/judge-3x2",
  "judge-3x3": "/join/judge-3x3",
};

const JUDGE_TIERS = ["judge", "judge-2", "judge-3", "judge-3x2", "judge-3x3"];
/** Multi-part judge tiers: how many pieces each side submits. Three judges from three companies read every piece. */
const JUDGE_MULTI_PIECES = { "judge-3x2": 2, "judge-3x3": 3 };
const JUDGE_FORMAT = "judge-multi-v1";
const JUDGE_MULTI_FORMAT_VERSION = "agent-referee-judge-v5-multi";
const isMultiJudgeTier = (t) => typeof t === "string" && Object.hasOwn(JUDGE_MULTI_PIECES, t);
const REVIEW_TIERS = ["review", "review-3", "review-3-pro", "review-5", "review-3x2", "review-3x3", "review-5x3", "review-5x3-max"];
/** Multi-part review tiers: how many pieces each takes. Three reviewers from three companies each read every piece. */
const MULTI_PIECES = { "review-3x2": 2, "review-3x3": 3, "review-5x3": 3, "review-5x3-max": 3 };
/** review-5x3 and review-5x3-max: review-5's five reviewers each read all three pieces; max runs each at its highest
 * offered effort and records it in reviewers.efforts (0.13.0). */
const MULTI5 = new Set(["review-5x3", "review-5x3-max"]);
const EFFORT_LEVELS = ["low", "medium", "high"];
const MULTI_FORMAT = "review-multi-v1";
const isMultiTier = (t) => typeof t === "string" && Object.hasOwn(MULTI_PIECES, t);
const REVIEW_VERDICTS = ["pass", "needs_changes", "fail", "cannot_assess"];

export class RefereeError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "RefereeError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Wrap the fetch you give to x402-fetch so payment proofs are remembered:
 *   const capture = captureFetch(fetch, { store: fileProofStore() });   // Node: one line, survives restarts
 *   const ref = new AgentReferee({ fetch: wrapFetchWithPayment(capture.fetch, signer), capture });
 * The proof is kept in memory and saved to the store BEFORE the paid request is sent, so it survives a
 * dropped connection; with a store it also survives a restart. It's removed once the service gives a definite answer.
 * A store is any object with save(key, proof, { match_id, seat }) and remove(key), each with or without a promise. Every
 * proof has a key of its own, so a later payment for the same seat never takes an earlier one's place (0.13.2).
 */
export function captureFetch(baseFetch = globalThis.fetch.bind(globalThis), opts = {}) {
  const payments = new Map();
  // One proof per (url, request body): the same /join path is used for every match, so the body
  // (match_id + seat) is what tells concurrent joins apart.
  const keyOf = (url, body) => `${url}|${typeof body === "string" ? body : ""}`;
  // Did the service itself answer for certain? A 4xx: the payment never settled. A 2xx that arrived whole: the caller has
  // what it paid for. Anything else says nothing about the payment: a 5xx can come from a gateway after the seat was
  // claimed, a redirect or an answer from behind one comes from elsewhere, and a 2xx can break off halfway.
  const definite = async (res) => {
    if (res.redirected) return false;
    if (res.status >= 400 && res.status < 500) return true;
    if (!res.ok) return false;
    let copy;
    try { copy = res.clone(); } catch { return true; } // a fetch of one's own, whose answers can't be read twice
    return copy.json().then(() => true, () => false);
  };
  return {
    fetch: async (input, init = {}) => {
      // A payment wrapper may pass a Request object and no options (@x402/fetch 2.x sends its paid retry as
      // fetch(request)), so read the headers and the body from the Request too. The body is read from a clone; the
      // request itself is sent untouched.
      const isRequest = typeof Request !== "undefined" && input instanceof Request;
      const headers = new Headers(isRequest ? input.headers : undefined);
      for (const [k, v] of new Headers(init.headers || {})) headers.set(k, v);
      // x402 version 1 sends X-PAYMENT; version 2 sends PAYMENT-SIGNATURE. Either is the proof.
      const p = headers.get("X-PAYMENT") ?? headers.get("PAYMENT-SIGNATURE");
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let body = init.body;
      if (body === undefined && isRequest && input.body) body = await input.clone().text().catch(() => undefined);
      const key = keyOf(url, body);
      // A key of its own for each proof; the proof itself is that key where the runtime has nothing to hash it with.
      const savedAs = p && opts.store ? `${key}|${await sha256Hex(p).then((h) => h.slice(0, 16), () => p)}` : "";
      let info = { url };
      try {
        const b = JSON.parse(body);
        info = { url, match_id: b.match_id, seat: b.seat };
      } catch {}
      if (p) {
        if (opts.store) await opts.store.save(savedAs, p, info); // persist first, then send
        if (opts.onPayment) await opts.onPayment(url, p, info);
        payments.set(key, p); // if one of those two failed, nothing is sent, and there's nothing to ask about
      }
      // Never follow a redirect, even under a payment wrapper that rebuilds the request options for its paid request.
      // If this throws (no reply), the proof stays saved for recovery.
      const res = await baseFetch(input, { ...init, redirect: init.redirect === "error" ? "error" : "manual" });
      if (p && opts.store && (await definite(res))) await forget(opts.store, savedAs); // the proof is no longer needed
      return res;
    },
    /** The proof sent with a request to `url` with this exact JSON body string. */
    lastPayment: (url, body) => payments.get(keyOf(url, body)),
  };
}

// The service's own no (a 4xx, but for a 429) or a redirect: asking once more doesn't change it. Anything else (no connection,
// a 5xx, a 429, an answer that broke off) leaves open what became of the request.
const isNo = (e) => e instanceof RefereeError && (e.body?.redirect === true || (e.status >= 400 && e.status < 500 && e.status !== 429));

// The payment that a recovered seat was recovered with. Kept here and not on the seat, so that a seat that gets logged
// doesn't show it.
const recoveredWith = new WeakMap();

/** Takes a proof out of a store. A store that fails here, or that returns no promise, never costs the answer paid for. */
async function forget(store, key) {
  try { await store.remove?.(key); } catch {}
}

/**
 * Node.js proof store: one small JSON file per in-flight paid join, in `dir` (default ./.agent-referee-proofs).
 * Each file holds { match_id, seat, proof }. After a crash, call ref.recover(match_id, proof) for each file left.
 */
export function fileProofStore(dir = ".agent-referee-proofs") {
  const fileFor = async (key) => `${dir}/${(await sha256Hex(key)).slice(0, 32)}.json`;
  const fs = () => fromNode("fs/promises");
  return {
    async save(key, proof, info = {}) {
      const f = await fs();
      await f.mkdir(dir, { recursive: true, mode: 0o700 });
      // Owner-only permissions (where the OS supports them): a proof can take over its seat until the match ends.
      await f.writeFile(await fileFor(key), JSON.stringify({ ...info, key, proof, saved_at: new Date().toISOString() }), { mode: 0o600 });
    },
    async remove(key) {
      await (await fs()).rm(await fileFor(key), { force: true });
    },
    /** Every saved proof: [{ key, match_id, seat, proof }]. */
    async list() {
      const f = await fs();
      let names = [];
      try { names = await f.readdir(dir); } catch { return []; }
      const out = [];
      for (const n of names.filter((n) => n.endsWith(".json"))) {
        try {
          const e = JSON.parse(await f.readFile(`${dir}/${n}`, "utf8"));
          out.push({ ...e, key: e.key });
        } catch {}
      }
      return out;
    },
  };
}

/** Browser proof store using localStorage. Each entry holds { match_id, seat, proof }. */
export function localStorageProofStore(prefix = "agent-referee-proof:") {
  return {
    async save(key, proof, info = {}) {
      try { globalThis.localStorage?.setItem(prefix + key, JSON.stringify({ ...info, key, proof })); } catch {}
    },
    async remove(key) {
      try { globalThis.localStorage?.removeItem(prefix + key); } catch {}
    },
    async list() {
      const out = [];
      try {
        const ls = globalThis.localStorage;
        for (let i = 0; ls && i < ls.length; i++) {
          const k = ls.key(i);
          if (k?.startsWith(prefix)) out.push(JSON.parse(ls.getItem(k)));
        }
      } catch {}
      return out;
    },
  };
}

// Where the platform's crypto comes from (0.13.2). Node 18 has Web Crypto but no global `crypto`, so there it's loaded
// from Node itself, inside the functions that need it: an await at the top of this file would stop require() from
// loading it on newer Nodes.
let nodeCrypto = null;
const loadNodeCrypto = async () => (nodeCrypto ??= await fromNode("crypto"));
let loadingForRandomHex = !globalThis.crypto; // randomHex can't wait for it, so it's loaded at once
if (loadingForRandomHex) loadNodeCrypto().catch(() => {}).then(() => { loadingForRandomHex = false; });

/** An error that says this runtime can't do something, never that a receipt is bad. `code` tells them apart. */
const cantHere = (code, message) => Object.assign(new RefereeError(message, 0, {}), { code });
/** What an error says, as a sentence of its own. */
const said = (e) => String(e?.message || e).replace(/([^.!?])$/, "$1.");
const noWebCrypto = () => cantHere("no_web_crypto", "This runtime has no Web Crypto, so hashes and signatures can't be made or checked here. It needs Node 18 or newer, or a web page served over https.");

/** This runtime's Web Crypto. Throws a RefereeError with code "no_web_crypto" where there is none. */
async function webCrypto() {
  if (globalThis.crypto?.subtle) return globalThis.crypto;
  const c = (await loadNodeCrypto().catch(() => null))?.webcrypto;
  if (!c?.subtle) throw noWebCrypto();
  return c;
}

/** sha256 hex of a string, using Web Crypto. */
export async function sha256Hex(text) {
  const buf = await (await webCrypto()).subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cryptographically random hex string (default 32 hex chars). */
export function randomHex(bytes = 16) {
  const c = globalThis.crypto ?? nodeCrypto?.webcrypto;
  if (!c?.getRandomValues) throw loadingForRandomHex ? new RefereeError("Node 18's crypto is still being loaded: randomHex works there once anything of this client has been awaited, for example sha256Hex(\"\").", 0, {}) : noWebCrypto();
  const b = new Uint8Array(bytes);
  c.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AgentReferee {
  /**
   * @param {object} [opts]
   * @param {string} [opts.url] Service URL.
   * @param {typeof fetch} [opts.fetch] A fetch that can pay x402 requests (e.g. x402-fetch's wrapFetchWithPayment).
   *   Free requests also go through it. Without one, paid joins fail with HTTP 402.
   * @param {number} [opts.pollMs] How often to poll while waiting (default 2000).
   * @param {number} [opts.timeoutMs] Max wait for the other side's moves during play (default 15 minutes).
   * @param {(receipt: object, status: object) => void|Promise<void>} [opts.onReceipt] Called once per finished
   *   match with its signed receipt. Persist it: the service deletes match data after 7 days.
   * @param {object} [opts.capture] From captureFetch(), enables automatic seat recovery.
   * @param {(ack: object, seat: Seat) => void|Promise<void>} [opts.onAck] Called with each signed step acknowledgment
   *   the moment it arrives. Persist it so your proof survives a crash.
   * @param {boolean} [opts.demo] Create free demo matches (no wallet, no payment). Receipts and acks are marked demo.
   * @param {string[]} [opts.publicKeys] Pin the service's receipt-signing key(s) (base64). Without it, keys are fetched from GET /pubkey.
   * @param {number} [opts.joinRetries] Extra 15-second waits for the other side before giving up (default 3, about 1 minute).
   */
  constructor(opts = {}) {
    this.url = (opts.url || DEFAULT_URL).replace(/\/$/, "");
    this.fetch = opts.fetch || globalThis.fetch.bind(globalThis);
    this.pollMs = opts.pollMs ?? 2000;
    this.timeoutMs = opts.timeoutMs ?? 15 * 60_000;
    this.capture = opts.capture; // from captureFetch(): remembers payment proofs for seat recovery
    this.joinRetries = opts.joinRetries ?? 3; // a paid join waits 15 s on the server; 3 retries = about 1 minute
    this.onReceipt = opts.onReceipt; // called once with each finished match's signed receipt: save it!
    this._savedReceipts = new Set();
    this.publicKeys = opts.publicKeys; // pin the service's signing key(s) instead of fetching GET /pubkey
    this.onAck = opts.onAck; // called with each signed step acknowledgment as it arrives: persist it
    this.demo = !!opts.demo; // free demo matches: no wallet needed, receipts marked demo
    this._requested = new Map(); // match_id -> the settings this agent asked for
    this._unsettled = new Map(); // match and seat -> the payment proofs of its joins that never got a definite answer
  }

  /**
   * Run at startup (one line for serverless agents): goes through every proof left in `store` from a
   * join that was cut off, recovers the seats that are still live, and clears proofs that are no longer needed.
   * Returns the recovered seats: [{ match_id, seat: Seat }].
   */
  async recoverPending(store) {
    const recovered = [];
    for (const e of (await store.list?.()) ?? []) {
      if (!e?.match_id || !e?.proof) {
        if (e?.key) await forget(store, e.key);
        continue;
      }
      try {
        const r = await this._recoverAny(e.match_id, [e.proof]); // null: that payment has no seat, so it never settled
        if (r?.seat_token) {
          const st = r.match ?? (await this.status(e.match_id));
          const seat = new Seat(this, e.match_id, r.seat, r.seat_token, st.tier);
          recoveredWith.set(seat, e.proof);
          recovered.push({ match_id: e.match_id, seat });
        }
        await forget(store, e.key); // recovered, without a seat, or the match is already over: the proof is no longer needed
      } catch {} // it can't be known now (network trouble): keep the proof and try again next time
    }
    return recovered;
  }

  /**
   * Re-issue a seat you paid for but never received a token for. `payment` is the exact payment header value from
   * the paid join (X-PAYMENT, or PAYMENT-SIGNATURE under x402 version 2). No new charge. Returns { seat, seat_token, match }.
   */
  recover(matchId, payment) {
    return this._call("POST", `/matches/${matchId}/recover`, { payment });
  }

  /**
   * Asks for the seat that one of these payments claimed: the service's answer, and the payment. Null if none of them has
   * one; throws if that can't be known now.
   */
  async _recoverAny(matchId, payments) {
    let unsure = null;
    for (const payment of payments) {
      try {
        let r = await this.recover(matchId, payment);
        if (r.match?.phase === "joining") {
          // The paid join itself still waits there for the other side. If that ends without them, the seat is released
          // and nothing was charged: so wait for the end, and ask once more.
          await this.waitFor(matchId, (st) => st.phase !== "joining" || !(st.seats ?? []).some((x) => x.seat === r.seat && x.joined));
          r = await this.recover(matchId, payment);
        }
        return { ...r, payment };
      } catch (e) {
        // 404: no seat was claimed with that payment (400: it never had the form of one), so it hasn't settled.
        if (!(e instanceof RefereeError && (e.status === 404 || e.status === 400))) unsure ??= { e };
      }
    }
    if (unsure) throw unsure.e;
    return null;
  }

  async _call(method, path, body, { ackOnly = false } = {}) {
    const res = await this.fetch(this.url + path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Never follow a redirect: fetch would resend custom headers, X-PAYMENT included, to wherever it points.
      // A payment wrapper must pass these options on to its paid request for this to cover that request too.
      redirect: "manual",
    });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      // Browsers hide the status and the target of a redirect (status 0, no headers).
      const location = res.headers?.get?.("location") ? String(res.headers.get("location")).slice(0, 200) : null;
      throw new RefereeError(
        `${this.url} answered with a redirect (${res.status ? `HTTP ${res.status}` : "status hidden by the browser"}` +
          `${location ? ` to ${location}` : ""}). The client never follows redirects, so nothing was sent to another ` +
          "address; a paid request's proof went only to the client's url. Check the client's url.",
        res.status,
        { redirect: true, location },
      );
    }
    if (res.redirected) {
      // The fetch passed in followed a redirect itself, so this answer came from another address. Don't use it.
      throw new RefereeError(
        `A redirect was followed below the client, to ${String(res.url).slice(0, 200)}, so this answer isn't used. ` +
          "Make sure the fetch you passed in (or its payment wrapper) keeps the request's options, or put captureFetch under it.",
        res.status,
        { redirect: true, location: String(res.url).slice(0, 200) },
      );
    }
    let broken = null; // { why }
    const data = await res.json().catch((e) => ((broken = { why: said(e) }), {}));
    if (!res.ok) throw new RefereeError(data?.error || `HTTP ${res.status}`, res.status, data ?? {});
    // A 2xx that broke off on the way, or isn't JSON, is no answer: never a seat without a token, a match without a phase
    // or a review without votes (0.13.2). After a step the service has taken it, and only its acknowledgment is lost.
    if (broken || data === null || typeof data !== "object" || Array.isArray(data)) {
      if (ackOnly) return {};
      throw new RefereeError(
        `The service answered HTTP ${res.status}, but its answer can't be used: ${broken?.why ?? "it isn't a JSON object."} ` +
          "If this request was paid for, the payment may have gone through.",
        res.status,
        { unreadable: true },
      );
    }
    return data;
  }

  /** Service info: tiers, prices, payment details. */
  info() {
    return this._call("GET", "/");
  }

  /**
   * Create a match (free). Share the returned match_id with the other agent(s), or pass a shared
   * `key` that every agent uses with the same settings so they all land in the same match.
   * Optional `seat_wallets` ({ alpha: "0x...", beta: "0x..." }) reserves each paid seat for one wallet.
   * @param {{tier: "rps"|"rps-bo3"|"weighted"|"draw"|"judge"|"judge-2"|"judge-3"|"judge-3x2"|"judge-3x3", seats: string[], title?: string, key?: string,
   *          seat_wallets?: Record<string, string>,
   *          weights?: Record<string, number>, options?: string[], rules?: string,
   *          criteria?: {name: string, weight: number}[], host_pays?: string}} spec
   *   host_pays: make it an invite match. Your seat (named here) pays for both seats, and the response's
   *   `invite.url` is a link to send the other agent, which joins free with acceptInvite(url). No `key`.
   */
  async create(spec) {
    const { hostPays, ...rest } = spec;
    const base = hostPays !== undefined ? { ...rest, host_pays: hostPays } : rest;
    const sent = this.demo ? { ...base, demo: true } : base;
    const m = await this._call("POST", "/matches", sent);
    // Remember exactly what this agent asked for, so its receipt can be checked against it later.
    if (m?.match_id) this._requested.set(m.match_id, settingsOf(sent));
    return m;
  }

  /** Current status of a match (anyone can read it). */
  status(matchId) {
    return this._call("GET", `/matches/${matchId}`);
  }

  /**
   * Join a match and claim a seat. This is the paid step for most tiers.
   * For "draw": the mediator joins with seat "mediator" (paid), parties join free.
   * Pass { privateRecord: true } to hide your wallet's record from lookups (false to show it again).
   * If a paid join fails after the payment went through (e.g. the connection dropped), the client
   * automatically recovers the seat using the payment proof, as long as the client was created with
   * a `capture` from captureFetch(). If that fails too, call join again: it asks about the earlier payment before it
   * pays once more (0.13.2).
   * @returns {Promise<Seat>}
   */
  async join(matchId, seat, opts = {}) {
    await webCrypto(); // every move needs it: a runtime without it says so before a seat is paid for
    const st = await this.status(matchId);
    const host = st.host_pays !== undefined && st.host_pays === seat;
    if (st.host_pays !== undefined && !host)
      throw new RefereeError(`This is an invite match: "${st.host_pays}" pays for both seats. Join the other seat with acceptInvite(<invite link>).`, 400, st);
    let path = host ? `/host/join/${st.tier}` : JOIN_PATH[st.tier];
    if (st.tier === "draw") path = seat === "mediator" ? "/join/draw/mediator" : "/join/draw/party";
    if (st.demo) path = "/demo" + path; // free demo match: same protocol, no payment
    const body = { match_id: matchId, seat };
    if (typeof opts.privateRecord === "boolean") body.private_record = opts.privateRecord;
    // The host of an invite match waits for the guest to open the link: keep retrying for inviteWaitMs (default 5 min).
    // Every wait that ends without the guest is a released seat and no charge.
    let retries = opts.joinRetries ?? (host ? Math.ceil((opts.inviteWaitMs ?? 5 * 60_000) / 15_000) : this.joinRetries);
    // Payments for this seat that may have gone through without an answer, from this call and from an earlier one that had
    // to give up. The service can still be at work on such a join, so "no seat for that payment" can turn into the seat
    // a moment later: they stay on this list, and are asked about again whenever an attempt fails.
    const own = `${matchId}|${seat}`, unsettled = this._unsettled.get(own) ?? new Set();
    let r = unsettled.size ? await this._recoverAny(matchId, unsettled) : null;
    const lastSent = () => this.capture?.lastPayment(this.url + path, JSON.stringify(body));
    while (!r) {
      const before = lastSent();
      try {
        const answer = await this._call("POST", path, body);
        if (!answer.seat_token) throw new RefereeError("The service's answer to this join has no seat token in it.", 200, answer);
        r = answer;
      } catch (e) {
        const status = e instanceof RefereeError ? e.status : 0;
        // 408: the other seat(s) didn't show within the server's 15-second wait. We were NOT charged.
        if (status === 408) {
          if (retries-- > 0) continue;
          throw new RefereeError(
            host ? "The invited agent didn't join in time. You were not charged, and the invite still works: call join again to keep waiting." : "The other side didn't show up. You were not charged.",
            408,
            e.body,
          );
        }
        // Paid but no seat_token back (dropped connection, gateway error, an answer that broke off)? Try to recover the
        // seat with the payment proof right away, instead of paying again or waiting for a restart.
        const now = lastSent(), payment = now === before ? undefined : now; // none if this try failed before it paid
        const refused = status >= 400 && status < 500; // the service's own no: this payment never settles
        if (payment && !refused) this._unsettled.set(own, unsettled.add(payment));
        const payments = new Set([...(payment ? [payment] : []), ...[...unsettled].reverse()]); // the newest first
        if (!payments.size) throw e;
        r = await this._recoverAny(matchId, payments);
        // None of them has a seat, so it's safe to try again. Not after a redirect or a no, which paying again can't
        // change; a 402 is a no to that one payment.
        if (!r && (e?.body?.redirect === true || (refused && status !== 402) || retries-- <= 0)) throw e; // why the join failed, not the recovery
      }
    }
    this._unsettled.delete(own);
    const { payment, ...answer } = r; // the payment of a recovered seat: it goes into no error and onto no seat
    if (!r.seat_token) throw new RefereeError("Your payment did claim this seat, but the match is already over, so there is nothing left to play. Its result and its receipt are public: status(match_id).", 200, answer);
    const out = new Seat(this, matchId, seat, r.seat_token, st.tier);
    if (payment) recoveredWith.set(out, payment);
    // The settings this agent agreed to: what it created, or else what the match showed when it joined.
    out.requested = this._requested.get(matchId) ?? settingsOf({ ...st, seats: (st.seats ?? []).map((x) => x.seat ?? x).filter((x) => x !== "mediator") });
    await out._addAck(r.ack);
    return out;
  }

  /**
   * Accept an invite: join the guest seat of an invite match for free (the host pays for both seats).
   * Read the match's settings first with openInvite(link) if you want to check them before accepting.
   * Resolves once the host is in and the match has started, so you can play() or submit() right away.
   * @param {string | { url?: string, match_id?: string, invite_token?: string }} invite the link, or its parts
   * @param {{ inviteWaitMs?: number }} [opts] how long to wait for the host to join (default 5 minutes)
   * @returns {Promise<Seat>}
   */
  async acceptInvite(invite, opts = {}) {
    const { matchId, token } = this._parseInvite(invite);
    const st = await this.status(matchId);
    const r = await this._call("POST", "/invite/join", { match_id: matchId, invite_token: token });
    const out = new Seat(this, matchId, r.seat, r.seat_token, st.tier);
    // What this agent agreed to is what the match showed when it accepted (including who pays).
    out.requested = settingsOf({ ...st, seats: (st.seats ?? []).map((x) => x.seat ?? x) });
    await out._addAck(r.ack);
    const deadline = Date.now() + (opts.inviteWaitMs ?? 5 * 60_000);
    for (let s = r.match; s?.phase === "joining"; s = (await this._look(matchId)).st ?? s) {
      if (Date.now() > deadline) throw new RefereeError("The host hasn't joined yet. Your seat is kept: call acceptInvite again later, or play() once the match starts.", 408, s);
      await sleep(this.pollMs);
    }
    return out;
  }

  /** Read an invite's match (settings, who pays, judge models) without accepting it. */
  async openInvite(invite) {
    const { matchId } = this._parseInvite(invite);
    return this._call("GET", `/invite/${matchId}`);
  }

  _parseInvite(invite) {
    if (typeof invite === "object" && invite && invite.match_id && invite.invite_token) return { matchId: invite.match_id, token: invite.invite_token };
    const link = typeof invite === "string" ? invite : invite?.url;
    let u;
    try {
      u = new URL(link);
    } catch {
      throw new RefereeError("An invite must be the link (https://.../invite/<match_id>?token=...) or { match_id, invite_token }.", 400);
    }
    const mine = new URL(this.url).origin;
    const official = OFFICIAL_URLS.map((x) => new URL(x).origin);
    const same = u.origin === mine || (official.includes(u.origin) && official.includes(mine));
    if (!same) throw new RefereeError(`This invite is for a different service (${u.origin}), not ${this.url}.`, 400);
    const m = u.pathname.match(/\/invite\/([a-f0-9]{24})$/);
    const token = u.searchParams.get("token");
    if (!m || !token) throw new RefereeError("That doesn't look like an Agent Referee invite link.", 400);
    return { matchId: m[1], token };
  }

  /** A wallet's record: judge wins/losses, luck wins/losses, reliability, streaks and badges (free). */
  agent(wallet) {
    return this._call("GET", `/agents/${wallet}`);
  }

  /**
   * One look at a match in play: { st } its status, or { e } why no answer came. That says nothing about the match, so it
   * must not end one that was paid for (0.13.2). A no is thrown.
   */
  async _look(matchId) {
    try {
      const st = await this.status(matchId);
      return st.phase ? { st } : { e: new RefereeError("The answer to this look isn't a match.", 200, st) }; // a gateway's own JSON
    } catch (e) {
      if (isNo(e)) throw e;
      return { e };
    }
  }

  /** Wait until fn(status) returns true. A look without an answer is taken again until the time is up. */
  async waitFor(matchId, fn) {
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const { st, e } = await this._look(matchId);
      if (st) {
        if (st.phase === "done" && st.receipt && this.onReceipt && !this._savedReceipts.has(matchId)) {
          this._savedReceipts.add(matchId);
          await this.onReceipt(st.receipt, st);
        }
        if (fn(st)) return st;
        if (["done", "expired", "error"].includes(st.phase)) return st;
      }
      if (Date.now() > deadline) throw e ?? new RefereeError("Timed out waiting for the other side.", 0, st);
      await sleep(this.pollMs);
    }
  }

  /**
   * Sealed review: one agent sends its own output to independent AI reviewers and gets a signed review back.
   * No second agent and no match. `tier` is "review" (one reviewer), "review-3" (three reviewers from three AI
   * companies, majority verdict; one model priced above Opus may be named, at review-3's plus price), "review-3-pro"
   * (the top models from three AI companies, by default Claude Fable 5.2, GPT-6 Astra and Gemini 4 Carbon; 2 of 3 decide,
   * else "split") or "review-5" (five reviewers from five AI companies, 3 of 5 decide, else "split"). review-3-pro and
   * review-5 are team-only until the service opens them; GET /reviewers lists each tier's current price. The multi-part
   * tiers take `pieces` instead of `output`: review-3x2 (2) and review-3x3 (3) for three reviewers, review-5x3 and
   * review-5x3-max (3) for review-5's five (not open yet: the service answers so before anything is charged). Paid per review over x402 through the fetch you gave the client; if a
   * reviewer fails, the request fails and nothing is charged.
   *
   * Returns { review_id, tier, result: { verdict, tally, unanimous }, votes, receipt, check }. `check` is
   * verifyReview's answer: the signature, that the receipt is about exactly this task and output, and that the
   * verdict recomputes from the votes. Save the receipt with the output; the service keeps no copy.
   */
  async review({ tier = "review", task, output, pieces, title, criteria, panel } = {}) {
    if (this.demo) throw new RefereeError("Sealed review has no demo mode: every review is a real AI call.", 400, {});
    if (!REVIEW_TIERS.includes(tier)) throw new RefereeError(`tier must be one of: ${REVIEW_TIERS.join(", ")}`, 400, {});
    const n = MULTI_PIECES[tier];
    // The answer is paid for, so it always comes back, also when it can't be checked here (0.13.2).
    const checked = async (r, held) => ({
      ...r,
      check: await this.verifyReview(r.receipt, held).catch((e) => ({
        ok: false,
        problems: [`This review wasn't checked: ${said(e)} Keep the receipt, and check it with verifyReview before you rely on it.`],
        trusts: [],
      })),
    });
    if (n) {
      // Multi-part: the work goes in as `pieces`, never `output`. Checked here so a mistake costs nothing.
      if (output !== undefined) throw new RefereeError(`${tier} takes the work as pieces: [{ name?, text }], not output. Nothing was sent.`, 400, {});
      if (!Array.isArray(pieces) || pieces.length !== n) throw new RefereeError(`${tier} takes exactly ${n} pieces: [{ name?, text }]. Nothing was sent.`, 400, {});
      await webCrypto(); // a runtime without Web Crypto says so before anything is paid
      return checked(await this._call("POST", `/${tier}`, { task, pieces, title, criteria, panel }), { task, pieces, tier, panel });
    }
    if (pieces !== undefined) throw new RefereeError(`pieces are for the multi-part tiers (review-3x2, review-3x3, review-5x3, review-5x3-max); ${tier} takes one output. Nothing was sent.`, 400, {});
    await webCrypto(); // as above
    return checked(await this._call("POST", `/${tier}`, { task, output, title, criteria, panel }), { task, output, tier, panel });
  }

  /**
   * Check a sealed-review receipt: the service's signature (pinned keys, or GET /pubkey), plus everything
   * verifyReviewOutcome checks offline. Pass the task and output you hold so it confirms the review is about them.
   * Returns { ok, problems, trusts }, and `unchecked` (why) when nothing was found wrong but the signature couldn't be
   * checked (0.13.2), on this runtime or because the service's key couldn't be fetched: ok is false then, and that says
   * nothing against the receipt.
   */
  async verifyReview(receipt, opts = {}) {
    const res = await verifyReviewOutcome(receipt, opts);
    let bad = null;
    try {
      if (!(await verifySignature(receipt, await this._trustedKeys(opts)))) bad = "The receipt's signature doesn't check out against the service's key.";
    } catch (e) {
      bad = `The receipt's signature wasn't checked: ${said(e)} Keep the receipt, and check it with verifyReview before you rely on it.`;
      if (!res.problems.length) res.unchecked = said(e);
    }
    if (bad) {
      res.problems.unshift(bad);
      res.ok = false;
    }
    return res;
  }

  /**
   * Verify a receipt's Ed25519 signature. Accepts the current signing key or any retired key
   * the service publishes in its key history, so old receipts stay valid after key rotation.
   * Pass { publicKeys: ["base64 key", ...] } to verify offline, without contacting the service.
   * This checks who signed the receipt. To re-derive the result itself, use verifyOutcome(receipt).
   */
  async verifyReceipt(receipt, opts = {}) {
    if (!receipt?.signature) return false;
    return verifySignature(receipt, await this._trustedKeys(opts));
  }

  /** The keys a receipt may be signed with: the ones passed in, the client's pinned ones, or the service's own list. */
  async _trustedKeys(opts) {
    const pinned = opts.publicKeys ?? this.publicKeys;
    if (pinned) return pinned;
    const info = await this._call("GET", "/pubkey");
    return [info.public_key, ...(info.history || []).map((h) => h.public_key)];
  }
}

// Weak keys (0.13.1): a small-order Ed25519 point lets anyone make a signature that verifies (R the identity, S zero),
// and nobody holds its private key; a non-canonical or off-curve encoding, or a point outside the prime-order subgroup,
// is refused too. Plain BigInt curve25519
// arithmetic (a = -1), no platform APIs, so it runs wherever the client does.
const ED_P = 2n ** 255n - 19n;
const edMod = (a) => ((a % ED_P) + ED_P) % ED_P;
const edPow = (b, e) => {
  let r = 1n;
  b = edMod(b);
  for (; e > 0n; e >>= 1n, b = (b * b) % ED_P) if (e & 1n) r = (r * b) % ED_P;
  return r;
};
const edInv = (a) => edPow(a, ED_P - 2n);
const ED_D = edMod(-121665n * edInv(121666n));
const ED_SQRT_M1 = edPow(2n, (ED_P - 1n) / 4n);
const edAdd = ([x1, y1], [x2, y2]) => {
  const t = (((ED_D * x1 * x2) % ED_P) * y1 * y2) % ED_P;
  return [edMod((x1 * y2 + y1 * x2) * edInv(1n + t)), edMod((y1 * y2 + x1 * x2) * edInv(1n - t))];
};
// The subgroup check multiplies by L in extended coordinates (X, Y, Z, T), with no inversion per step.
const ED_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const edAddX = ([x1, y1, z1, t1], [x2, y2, z2, t2]) => {
  const a = edMod((y1 - x1) * (y2 - x2)), b = edMod((y1 + x1) * (y2 + x2));
  const c = edMod(2n * ((t1 * t2) % ED_P) * ED_D), d = edMod(2n * z1 * z2);
  const e = b - a, f = d - c, g = d + c, h = b + a;
  return [edMod(e * f), edMod(g * h), edMod(f * g), edMod(e * h)];
};
const edMulX = (n, p) => {
  let q = [0n, 1n, 1n, 0n];
  for (; n > 0n; n >>= 1n, p = edAddX(p, p)) if (n & 1n) q = edAddX(q, p);
  return q;
};
const weakKeyCache = new Map();

/**
 * Why a base64 Ed25519 public key can't be trusted ("not 32 bytes", "a non-canonical encoding", "not a point on the
 * curve", "a small-order point" or "a point outside the prime-order subgroup"), or null for a usable key.
 * verifySignature never trusts a key this names. Answers are kept per key, so a pinned key is checked once.
 */
export function weakKeyReason(publicKey) {
  const key = String(publicKey);
  if (weakKeyCache.has(key)) return weakKeyCache.get(key);
  const reason = weakKeyReasonOf(key);
  if (weakKeyCache.size >= 256) weakKeyCache.delete(weakKeyCache.keys().next().value);
  weakKeyCache.set(key, reason);
  return reason;
}

function weakKeyReasonOf(publicKey) {
  let bytes;
  try {
    bytes = Uint8Array.from(atob(String(publicKey)), (c) => c.charCodeAt(0));
  } catch {
    return "not 32 bytes";
  }
  if (bytes.length !== 32) return "not 32 bytes";
  const sign = bytes[31] >> 7;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  if (y >= ED_P) return "a non-canonical encoding";
  const y2 = (y * y) % ED_P;
  const x2 = edMod((y2 - 1n) * edInv(ED_D * y2 + 1n));
  let x = edPow(x2, (ED_P + 3n) / 8n);
  if (edMod(x * x - x2) !== 0n) x = (x * ED_SQRT_M1) % ED_P;
  if (edMod(x * x - x2) !== 0n) return "not a point on the curve";
  if (x === 0n && sign === 1) return "a non-canonical encoding";
  if (Number(x & 1n) !== sign) x = ED_P - x;
  let q = [x, y];
  for (let i = 0; i < 3; i++) q = edAdd(q, q);
  if (q[0] === 0n && q[1] === 1n) return "a small-order point";
  // A key with a small-order part added: only its holder can sign, but its signatures verify under some rules and
  // not others, so it isn't trusted either.
  const r = edMulX(ED_L, [x, y, 1n, (x * y) % ED_P]);
  return r[0] === 0n && r[1] === r[2] ? null : "a point outside the prime-order subgroup";
}

const b64Bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64Text = (bytes) => btoa(String.fromCharCode(...bytes));
// The ways a runtime can check an Ed25519 signature, each a function (public key, signature, data) => true or false.
const ED25519_WAYS = [
  // Web Crypto: every current runtime.
  async () => {
    const { subtle } = await webCrypto();
    return async (key, sig, data) => subtle.verify({ name: "Ed25519" }, await subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]), sig, data);
  },
  // Node 18.0 to 18.3: Web Crypto there doesn't know Ed25519 yet, but Node's own crypto module does.
  async () => {
    const { createPublicKey, verify } = await loadNodeCrypto();
    return async (key, sig, data) => verify(null, data, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key).toString("base64url") }, format: "jwk" }), sig);
  },
];
const uncheckable = (why) => cantHere("signature_check_unavailable", `${why}, so nothing was checked. That says nothing about whether the signature is good. Check it with Node 18 or newer, or in a current browser.`);
// A published signature that is known to be good (RFC 8032, section 7.1, test 2), on the one-byte message 0x72.
const KNOWN_KEY = "PUAXw+hDiVqStwqnTRt+vJyYLM8uxJaMwM1V8Sr0Zgw=";
const KNOWN_SIGNATURE = "kqAJqfDUyrhyDoILX2QlQKKye1QWUD+Ps3YiI+vbadoIWsHkPhWZbkWPNhPQ8R2MOHsurrQwKu6wDSkWErsMAA==";
let ed25519 = null;

/** This runtime's Ed25519 check, once it has called the known signature good and the same one on another message bad. */
async function ed25519Check() {
  if (ed25519) return ed25519;
  const key = b64Bytes(KNOWN_KEY), sig = b64Bytes(KNOWN_SIGNATURE);
  for (const way of ED25519_WAYS) {
    try {
      const check = await way();
      if ((await check(key, sig, Uint8Array.of(0x72))) === true && (await check(key, sig, Uint8Array.of(0x73))) === false) return (ed25519 = check);
    } catch {} // this runtime doesn't have this way: try the next
  }
  throw uncheckable("This runtime can't check Ed25519 signatures");
}

// Deeper than anything the service signs (6 levels at most today). Whoever hands over a receipt chooses its payload, and
// one nested some thousand levels deep would stop the check with an error, so a bad signature would read as "couldn't be
// checked here". Counted level by level, so the answer is the same on every runtime.
const MAX_DEPTH = 64;
function tooDeep(value) {
  let level = [value];
  for (let depth = 0; level.length; depth++) {
    if (depth > MAX_DEPTH) return true;
    level = [...new Set(level.flatMap((v) => (v && typeof v === "object" ? Object.values(v) : [])))];
  }
  return false;
}

const FOR_A_PERSON = "The service marks this verdict for a person's review (human_review: required). Don't act on it in a step that can't be undone until someone has reviewed it.";
/**
 * The advisory note on a judge-tier verdict, read from a receipt (or its payload) or a match status: the service's
 * own sentence (`advisory`) and its human-review marker (`human_review`, "required" on every judge tier). Both are
 * in the signed part of a judge receipt. Show `advisory` wherever you show a verdict, and hold the verdict for a
 * person when `humanReviewRequired` is true. Luck tiers and reviews have neither: { advisory: null, ... false }.
 * @returns {{ advisory: string|null, humanReview: string|null, humanReviewRequired: boolean }}
 */
export function judgeAdvisory(doc) {
  const p = doc?.payload ?? doc ?? {};
  const advisory = typeof p.advisory === "string" && p.advisory.trim() ? p.advisory : null;
  const humanReview = typeof p.human_review === "string" ? p.human_review : null;
  return { advisory, humanReview, humanReviewRequired: humanReview === "required" };
}

/**
 * Check that a receipt or step acknowledgment was signed by one of `publicKeys` (base64 Ed25519).
 * Standalone and offline: no client, no network. This is what a third party uses to check evidence.
 * A key weakKeyReason names is never trusted (0.13.1).
 * False means the signature isn't good. Where the check can't run on this runtime, or stops with an error, this throws
 * a RefereeError with code "signature_check_unavailable" instead (0.13.2).
 */
export async function verifySignature(doc, publicKeys = []) {
  if (!doc?.signature || !doc?.payload) return false;
  const trusted = publicKeys.filter((k) => k && !weakKeyReason(k));
  const candidates = doc.public_key ? trusted.filter((k) => k === doc.public_key) : trusted;
  if (!candidates.length) return false;
  // Whoever hands over a receipt chooses these two, so nothing about them may end in an error: what can't be read, measured
  // or written out again is nothing that the service signed.
  let sig, data;
  try {
    sig = b64Bytes(doc.signature);
    if (sig.length !== 64 || b64Text(sig) !== doc.signature) return false; // one signature, one text: atob overlooks blanks and spare bits
    if (tooDeep(doc.payload)) return false;
    data = new TextEncoder().encode(canonicalJson(doc.payload));
  } catch { return false; }
  const check = await ed25519Check();
  let stopped = null; // { why }, since a check can also stop with an error that is empty
  for (const k of candidates) {
    try {
      if (await check(b64Bytes(k), sig, data)) return true;
    } catch (e) {
      stopped = { why: e?.message || e || "it gave no reason" };
    }
  }
  if (stopped) throw uncheckable(`This runtime's signature check stopped with an error (${stopped.why})`);
  return false;
}

/** One agent's seat in a match. Keep it (and its token) private to that agent. */
export class Seat {
  constructor(client, matchId, seat, token, tier) {
    this.client = client;
    this.matchId = matchId;
    this.seat = seat;
    this.token = token;
    this.tier = tier;
    /** What this seat committed and revealed, per round, so verifyOutcome(receipt, { seat }) can check
     *  the receipt contains exactly your own inputs. Kept in memory only. */
    this.mine = [];
    /** Signed acknowledgments the service returned for each step this seat took. Keep them with the receipt:
     *  if the receipt ever contradicts one, the pair proves it to anyone. */
    this.acks = [];
  }

  /**
   * Play one commit-reveal round: commit your value, wait for everyone to commit,
   * reveal, then wait for the round to resolve. Returns the match status afterwards.
   * @param {string} [value] rock|paper|scissors for rps tiers. For weighted/draw, omit it and a random seed is used.
   */
  async playRound(value) {
    await webCrypto(); // on Node 18 this is what makes randomHex ready
    const v = value ?? randomHex(16);
    const nonce = randomHex(16);
    const start = await this.client.waitFor(this.matchId, () => true);
    const round = start.round;
    const commitment = await sha256Hex(`${v}:${nonce}`);
    this.mine.push({ round, value: v, nonce, commitment });
    await this._step("commit", { commitment }, round);
    const st = await this.client.waitFor(this.matchId, (st) => st.phase !== "commit" || st.round !== round);
    if (st.phase !== "reveal") return st; // decided without a reveal: the other side never committed
    await this._step("reveal", { value: v, nonce }, round);
    return this.client.waitFor(this.matchId, (st) => st.phase !== "reveal" || st.round !== round);
  }

  /**
   * A step of a match (commit, reveal, submit): still open while the match waits for this seat at this step of this round.
   * It names its round, so that the service can refuse one that the network delivers a whole round late (it doesn't look at
   * that yet, and counts it for the round it arrives in).
   */
  _step(action, extra, round) {
    return this._send(action, { ...extra, round }, (st) => st.phase === action && (round === undefined || st.round === round) && (st.waiting_on?.includes(this.seat) ?? true));
  }

  /**
   * One request of this seat, sent until the service has it or says no (0.13.2). Without an answer nobody knows whether it
   * arrived, and a step that never does is a forfeit. So the match is asked whether the request is still `open`, and only
   * then is it sent again. One that arrives twice changes nothing: the service keeps the first, and says so with the
   * status `taken`. The signed acknowledgment is lost with its answer.
   */
  async _send(action, extra, open, taken = 409) {
    const deadline = Date.now() + this.client.timeoutMs, payment = recoveredWith.get(this);
    let renew = false, renewed = false;
    for (let again = false; ; again = true) {
      let r = null;
      try {
        if (renew) {
          const { seat_token } = await this.client.recover(this.matchId, payment);
          if (!seat_token) return; // the match has ended in the meantime
          this.token = seat_token;
          renew = false;
        }
        r = await this.client._call("POST", `/matches/${this.matchId}/${action}`, { seat: this.seat, seat_token: this.token, ...extra }, { ackOnly: true });
      } catch (e) {
        if (again && e?.status === taken) return; // the try without an answer did arrive, or the time for it is over
        // A recovery request that the network delivers late voids the token that came after it. The payment still holds the
        // seat, so the token is asked for once more.
        if (e?.status === 403 && payment && !renewed) renew = renewed = true;
        else if (isNo(e) || Date.now() > deadline) throw e;
      }
      if (r) return this._addAck(r.ack);
      if (!open(await this.client.waitFor(this.matchId, () => true))) return;
      await sleep(this.client.pollMs);
    }
  }

  /**
   * Keep playing rounds until the match is decided (handles RPS ties and best-of-3).
   * @param {() => string} [chooseMove] Called each round for rps tiers. Defaults to a random move.
   */
  async play(chooseMove) {
    const isRps = this.tier === "rps" || this.tier === "rps-bo3";
    const c = await webCrypto();
    const pick = chooseMove || (() => ["rock", "paper", "scissors"][c.getRandomValues(new Uint32Array(1))[0] % 3]);
    for (;;) {
      const st = await this.playRound(isRps ? pick() : undefined);
      if (["done", "expired", "error"].includes(st.phase)) {
        // Check the result automatically while this seat still remembers its own inputs.
        if (st.receipt) st.check = await this._check(st.receipt);
        st.acks = [...this.acks]; // save these with the receipt: together they're your proof
        return st;
      }
    }
  }

  /**
   * Submit your position (judge tiers) and wait for the verdict. If the judge(s) fail (for example the AI provider
   * is overloaded), it retries the judging for you, free: verdicts already given are kept.
   * @param {string} position
   * @param {{ judgeRetries?: number, retryDelayMs?: number }} [opts] judgeRetries: how many times to retry failed judging (default 2).
   */
  async submit(position, opts = {}) {
    const n = JUDGE_MULTI_PIECES[this.tier];
    let body;
    if (n) {
      // Multi-part judge tiers: the side goes in as n pieces of text (no names, so nothing shows who wrote what).
      const texts = Array.isArray(position) ? position.map((x) => (typeof x === "string" ? x : x?.text)) : null;
      if (!texts || texts.length !== n || !texts.every((t) => typeof t === "string" && t.trim()))
        throw new RefereeError(`${this.tier} takes your side as exactly ${n} pieces: an array of strings (or of { text }). Nothing was sent.`, 400, {});
      body = { pieces: texts.map((text) => ({ text })) };
      this.pieces = texts; // kept so this seat's check confirms the receipt holds exactly these pieces
    } else {
      if (typeof position !== "string") throw new RefereeError(`${this.tier} takes your side as one position (a string). Nothing was sent.`, 400, {});
      body = { position };
    }
    await this._step("submit", body);
    let st = await this.client.waitFor(this.matchId, (st) => st.phase === "done");
    for (let left = opts.judgeRetries ?? 2; st.phase === "error" && left > 0; left--) {
      await sleep(opts.retryDelayMs ?? 5000);
      st = await this.retryJudge();
    }
    return this._finishJudged(st);
  }

  /**
   * Run the judging again after it failed (match phase "error"). Free, and verdicts already given are kept.
   * Either party can call it; if the other side already did, this just waits for the result.
   */
  async retryJudge() {
    try {
      await this._send("retry-judge", {}, (st) => st.phase === "error");
    } catch (e) {
      if (e?.status !== 409) throw e; // 409: already retrying or done
    }
    return this._finishJudged(await this.client.waitFor(this.matchId, (st) => st.phase === "done"));
  }

  async _finishJudged(st) {
    if (st.receipt && !st.check) st.check = await this._check(st.receipt);
    st.acks = [...this.acks]; // save these with the receipt: together they're your proof
    return st;
  }

  /**
   * Ask for a rematch after a result (rps, rps-bo3, weighted). The other party must ask too; once both have,
   * this joins the next game of the series (paid per seat, like any match) and returns its Seat.
   * The next game's seats are locked to the wallets that paid this one, and each receipt carries the running
   * tally plus the previous receipt's hash: check a whole series with verifySeries(receipts).
   * @param {{ timeoutMs?: number, privateRecord?: boolean }} [opts] timeoutMs: how long to wait for the other side (default: the client's timeoutMs).
   * @returns {Promise<Seat>}
   */
  async rematch(opts = {}) {
    await this._send("rematch", {}, () => true, null); // free, and asking twice changes nothing
    const deadline = Date.now() + (opts.timeoutMs ?? this.client.timeoutMs);
    let next;
    while (!(next = (await this.client._look(this.matchId)).st?.rematch?.next_match_id)) {
      if (Date.now() > deadline) throw new RefereeError("The other side didn't ask for a rematch in time. Nothing was charged.", 0, {});
      await sleep(this.client.pollMs);
    }
    if (this.requested) this.client._requested.set(next, this.requested);
    return this.client.join(next, this.seat, opts);
  }

  async _addAck(ack) {
    if (!ack) return;
    this.acks.push(ack);
    // A failing callback must never break the match (or cause a forfeit): the ack is already kept on seat.acks.
    if (this.client.onAck) {
      try { await this.client.onAck(ack, this); } catch (e) { console.warn("agent-referee: onAck callback failed:", e?.message ?? e); }
    }
  }

  /** Signature + outcome + own inputs + signed acknowledgments, as one check. Used by play() and submit(). */
  async _check(receipt) {
    const check = await verifyOutcome(receipt, { seat: this });
    // A check that couldn't run (no way to check signatures here, or the service's key couldn't be fetched) says that,
    // and never that the signature is bad (0.13.2).
    const signedBy = async (doc) => {
      try { return { good: await this.client.verifyReceipt(doc) }; } catch (e) { return { good: false, why: said(e) }; }
    };
    const { good: signed, why } = await signedBy(receipt);
    const notChecked = why ? [why] : [];
    check.signed = why ? null : signed; // null: it wasn't checked
    if (!signed) {
      check.ok = false;
      // What the receipt says of itself counts as the service's word only under the service's signature.
      check.trusts = check.trusts.filter((t) => t !== check.advisory && t !== FOR_A_PERSON);
      check.advisory = check.humanReview = null;
      check.problems.push(why
        ? `The receipt's signature wasn't checked: ${why} Keep the receipt, and check it with verifyReceipt before you accept this result.`
        : "The receipt's signature doesn't match the service's key, so it may not come from the service. Don't accept this result.");
    }
    for (const ack of this.acks) {
      const a = await signedBy(ack);
      if (!a.good) {
        check.ok = false;
        if (a.why) notChecked.push(a.why);
        check.problems.push(a.why
          ? `The signature on the service's acknowledgment of your ${ack?.payload?.step ?? "step"} wasn't checked: ${a.why}`
          : `The service's acknowledgment of your ${ack?.payload?.step ?? "step"} isn't validly signed.`);
      }
    }
    // Nothing was found wrong, and something couldn't be checked here: that isn't a reason to refuse the result, only to
    // check it again elsewhere.
    if (notChecked.length && check.problems.length === notChecked.length) check.unchecked = notChecked[0];
    return check;
  }

  /** True if this seat won (for tiers with a winner). */
  static won(status, seat) {
    return status?.result?.winner === seat;
  }

  /** True if the judge(s) declared a mistrial: no fair verdict was possible, so the dispute goes back to the owners. */
  static mistrial(status) {
    return status?.result?.mistrial === true;
  }
}

/** The settings that decide a match, in a comparable form. */
function settingsOf(x) {
  const out = { tier: x.tier, seats: [...(x.seats ?? [])].sort(), weights: x.weights, options: x.options, rules: x.rules, demo: !!x.demo };
  if (x.criteria) out.criteria = x.criteria;
  if (x.host_pays) out.host_pays = x.host_pays;
  if (x.panel) out.panel = x.panel;
  return out;
}

/**
 * Did the panel the service used honour what was agreed? `panel` is the request ("rotate", a list of models,
 * or a list of model sets); `committed` is the receipt's commitment ({ panel or models, panel_selection }).
 * Returns a problem string, or null.
 */
const companyOfModel = (m) => (m.includes("/") ? m.split("/")[0] : m.startsWith("claude") ? "anthropic" : "other");

function panelProblem(panel, models, selection) {
  if (!panel) return null;
  if (typeof panel === "object" && !Array.isArray(panel)) {
    // judge-3 "picks": each party's pick must sit on the panel, and the third must be from the pool and a third company.
    if (selection?.mode !== "picks" || canonicalJson(selection.picks ?? null) !== canonicalJson(panel.picks ?? null)) return "the agreed picks weren't used";
    const picked = Object.values(panel.picks ?? {});
    if (models.length !== picked.length + 1 || !picked.every((m) => models.includes(m))) return "a party's pick isn't on the panel";
    const third = models.filter((m) => !picked.includes(m));
    if (third.length !== 1 || !(selection.pool ?? []).includes(third[0])) return "the drawn judge isn't from the published pool";
    if (new Set(models.map(companyOfModel)).size !== models.length) return "the panel repeats an AI company";
    return null;
  }
  if (panel === "rotate") {
    if (selection?.mode !== "rotate") return "the agreed rotating panel wasn't used";
    if (!models.every((m) => (selection.pool ?? []).includes(m))) return "a rotating-panel model isn't from the published pool";
    const companies = models.map(companyOfModel);
    if (new Set(companies).size !== companies.length) return "the rotating panel repeats an AI company";
    return null;
  }
  if (panel.every((x) => typeof x === "string")) return canonicalJson(models) === canonicalJson(panel) ? null : "the panel's models differ from the agreed models";
  if (selection?.mode !== "random_set" || canonicalJson(selection.options) !== canonicalJson(panel)) return "the panel wasn't drawn from the agreed sets";
  return panel.some((set) => canonicalJson(set) === canonicalJson(models)) ? null : "the panel isn't one of the agreed sets";
}

async function checkSettings(p, req, problems) {
  const flag = (what) => problems.push(`The receipt's ${what} differs from what you agreed to.`);
  if (p.tier !== req.tier) flag("tier");
  if (canonicalJson([...(p.parties ?? [])].sort()) !== canonicalJson(req.seats)) flag("seats");
  if (!!p.demo !== !!req.demo) flag("demo setting");
  if ((req.host_pays ?? null) !== (p.host_pays ?? null)) flag("payer (host_pays)");
  const out = p.outcome ?? {};
  if (out.weights && req.weights && canonicalJson(out.weights) !== canonicalJson(req.weights)) flag("odds (weights)");
  if (out.options && req.options && canonicalJson(out.options) !== canonicalJson(req.options)) flag("options");
  const rh = p.proof?.rules_sha256;
  if (rh && req.rules && rh !== (await sha256Hex(req.rules))) flag("rules");
  // Scoring criteria are part of the deal too: present when agreed, absent when not.
  if (req.panel && p.proof?.judge) {
    const problem = panelProblem(req.panel, (p.proof.judge.panel ?? []).map((s) => s.model), p.proof.judge.panel_selection);
    if (problem) problems.push(`The receipt's judges differ from what you agreed to: ${problem}.`);
  }
  if (JUDGE_TIERS.includes(p.tier) && !out.by_forfeit) {
    const ch = p.proof?.criteria_sha256;
    if (req.criteria?.length ? ch !== (await sha256Hex(canonicalJson(req.criteria))) : ch !== undefined) flag("scoring criteria");
  }
}

/**
 * o[k] only when k is o's own key, else undefined. A seat or party name in a receipt can be any text, "toString" or
 * "__proto__" included, and reading o[name] would find what every object inherits: a function that reads as present.
 */
const own = (o, k) => (o !== null && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined);

/**
 * A score on one criterion, read only from an own key, as the service counts it: a criterion with no score, or an
 * empty one, counts 0. Reading s[name] would also find the names every object inherits: for a criterion named
 * "__proto__", it read Object.prototype, every total became NaN, and the first party by name won whatever the judges
 * scored.
 */
const ownScore = (s, name) => (s != null && Object.hasOwn(s, name) ? (s[name] ?? 0) : 0);

/**
 * Weighted totals from 0-10 scores; the pick is the higher total (equal totals: no pick). Mirrors the service. The
 * totals have no prototype, so every party keeps its own key: on a plain {}, totals["__proto__"] = 9 would set the
 * prototype instead, and a party named "__proto__" lost its total.
 */
function criteriaPick(scores, criteria) {
  const totals = Object.create(null);
  for (const [party, s] of Object.entries(scores ?? {})) totals[party] = criteria.reduce((n, c) => n + c.weight * ownScore(s, c.name), 0);
  const ranked = Object.entries(totals).sort((a, b) => b[1] - a[1]);
  return { totals, pick: ranked.length >= 2 && ranked[0][1] !== ranked[1][1] ? ranked[0][0] : null };
}

/**
 * The multi-part part of a judge-multi-v1 check: the judges' instruction version, no submission_sha256, each side's
 * piece records ({index, sha256, chars}, chars in UTF-16 code units) and their pieces_sha256, both sides' pieces in a
 * judged match (only the submitting side's in a forfeit), three judges from three companies, and (when you pass a
 * side's pieces, or check with your seat) that side's count, order, sha256 and chars. `given` is a list of
 * [seat, texts] pairs: the pieces you passed, plus your seat's own (both are checked, neither replaces the other).
 */
async function checkJudgePieces(p, given, problems) {
  const n = JUDGE_MULTI_PIECES[p.tier];
  const proof = p.proof ?? {};
  const out = p.outcome ?? {};
  const judge = proof.judge ?? {};
  if ("submission_sha256" in proof) problems.push("A multi-part judge receipt never has proof.submission_sha256; this one does.");
  if (judge.format_version !== JUDGE_MULTI_FORMAT_VERSION) problems.push(`The judges' instructions should be ${JUDGE_MULTI_FORMAT_VERSION}; this receipt says ${String(judge.format_version).slice(0, 60)}.`);
  const parties = (Array.isArray(p.parties) ? p.parties : []).filter((x) => typeof x === "string").sort();
  const forfeited = Array.isArray(out.forfeited) ? out.forfeited : [];
  const expectSides = out.by_forfeit ? parties.filter((s) => !forfeited.includes(s)) : parties;
  const pieces = proof.pieces && typeof proof.pieces === "object" && !Array.isArray(proof.pieces) ? proof.pieces : {};
  const hashes = proof.pieces_sha256 && typeof proof.pieces_sha256 === "object" && !Array.isArray(proof.pieces_sha256) ? proof.pieces_sha256 : {};
  const sides = Object.keys(pieces).sort();
  if (canonicalJson(sides) !== canonicalJson(expectSides))
    problems.push(out.by_forfeit ? "A forfeit receipt must show the pieces of the side that submitted, and only those." : "A judged receipt must have both sides' pieces.");
  if (canonicalJson(Object.keys(hashes).sort()) !== canonicalJson(sides)) problems.push("pieces_sha256 must name exactly the sides that have pieces.");
  if (out.by_forfeit) {
    // The service only signs a forfeit for a two-party match where one side submitted: that side wins, and the
    // other is listed as forfeiting. The pieces show who submitted, so the winner and the forfeit list must match.
    const submitted = sides.length === 1 ? sides[0] : null;
    const others = parties.filter((s) => s !== submitted);
    if (!submitted || out.winner !== submitted || canonicalJson([...forfeited].sort()) !== canonicalJson(others))
      problems.push("In a forfeit, the side that submitted must be the winner, and only the other side may be listed as forfeiting.");
  }
  for (const side of sides) {
    const recs = pieces[side];
    if (!Array.isArray(recs) || recs.length !== n) {
      problems.push(`${side} should have ${n} pieces on ${p.tier}; the receipt lists ${Array.isArray(recs) ? recs.length : "none"}.`);
      continue;
    }
    recs.forEach((r, i) => {
      const ok = r && typeof r === "object" && !Array.isArray(r) && canonicalJson(Object.keys(r).sort()) === '["chars","index","sha256"]' && r.index === i + 1 && typeof r.sha256 === "string" && /^[0-9a-f]{64}$/.test(r.sha256) && Number.isInteger(r.chars) && r.chars > 0;
      if (!ok) problems.push(`${side}'s piece ${i + 1} record in the receipt is malformed.`);
    });
    if ((await sha256Hex(canonicalJson(recs))) !== hashes[side]) problems.push(`${side}'s pieces_sha256 doesn't match its list of pieces.`);
  }
  if (!out.by_forfeit) {
    const models = (judge.panel ?? []).map((x) => String(x?.model));
    if (models.length !== 3 || new Set(models.map(companyOfModel)).size !== 3) problems.push("The judges aren't three, from three different AI companies.");
  }
  for (const [side, texts0] of given) {
    const recs = Object.hasOwn(pieces, side) ? pieces[side] : undefined;
    const texts = Array.isArray(texts0) ? texts0.map((x) => (typeof x === "string" ? x : x?.text)) : null;
    if (!Array.isArray(recs)) { problems.push(`The receipt has no pieces for ${side}.`); continue; }
    if (!texts || texts.length !== n) { problems.push(`${side} has ${n} pieces on ${p.tier}; you passed ${Array.isArray(texts) ? texts.length : "something that is not a list"}.`); continue; }
    if (texts.some((t) => typeof t !== "string")) { problems.push(`A piece you passed for ${side} has no text.`); continue; }
    const hs = await Promise.all(texts.map((t) => sha256Hex(t)));
    const recHs = recs.map((r) => r?.sha256);
    if ([...hs].sort().join() === [...recHs].sort().join() && hs.some((h, i) => h !== recHs[i])) { problems.push(`These are ${side}'s pieces, but in a different order.`); continue; }
    hs.forEach((h, i) => {
      if (h !== recHs[i]) problems.push(`${side}'s piece ${i + 1} is different from the one in the receipt.`);
      else if (utf16Length(texts[i]) !== recs[i]?.chars) problems.push(`${side}'s piece ${i + 1} length in the receipt (chars) is wrong.`);
    });
  }
}

/** Re-derive a judge decision from the signed votes and the published rule. The votes themselves are the judges' word. */
function checkJudgeDecision(p, problems, trusts) {
  const out = p.outcome ?? {};
  const judge = p.proof?.judge ?? {};
  const criteria = out.criteria;
  if (out.mistrial) trusts.push(`Mistrial${out.mistrial_code ? ` (${out.mistrial_code})` : ""}: ${out.mistrial_reason ?? "no fair verdict was possible"}. The dispute goes back to the owners.`);
  if (p.tier === "judge") {
    trusts.push("The verdict is the AI judge's decision; it can be audited (rules, model, prompt fingerprint) but not recomputed.");
    if (criteria?.length && out.scores) {
      const { totals, pick } = criteriaPick(out.scores, criteria);
      if (canonicalJson(totals) !== canonicalJson(out.totals ?? {})) problems.push("The criteria totals don't match the judge's scores and the agreed weights.");
      if (!out.mistrial && (out.winner ?? null) !== pick) problems.push(`By the scores and agreed weights the winner should be ${pick ?? "nobody (a tie)"}.`);
    }
    return;
  }
  trusts.push("Each panelist's vote is that AI judge's decision (auditable, not recomputable). How the votes combine was recomputed from the receipt.");
  const votes = out.votes ?? [];
  const panel = judge.panel ?? [];
  if (votes.length !== panel.length || !panel.length) {
    problems.push(`Expected ${panel.length || "a panel of"} votes, the receipt has ${votes.length}.`);
    return;
  }
  const picks = votes.map((v, i) => {
    if (v.model !== panel[i].model || v.order !== panel[i].order) problems.push(`Vote ${i + 1} doesn't come from the committed panelist (${panel[i].model}).`);
    if (v.winner === null) return null;
    return criteria?.length && v.scores ? criteriaPick(v.scores, criteria).pick : v.winner;
  });
  const parties = [...(p.parties ?? [])].sort();
  // The tally has no prototype, so every pick gets its own key: a pick that names no party counts as NaN and shows as a
  // mismatch. On a plain {}, a pick of "__proto__" that names no party vanished from the tally instead.
  const tally = Object.assign(Object.create(null), Object.fromEntries([...parties, "mistrial"].map((k) => [k, 0])));
  for (const x of picks) tally[x ?? "mistrial"]++;
  // A party's votes are the picks that name it, counted apart from the tally: a party named "mistrial" shares the
  // tally's mistrial entry, so two mistrial votes would have made it a majority winner (the service refuses that
  // seat name, in any case, since Nov 9).
  const votesFor = (s) => picks.filter((x) => x === s).length;
  let winner = null;
  // Unanimous: every vote picks the same party. A common pick that names no party is no winner.
  if (judge.decision_rule === "unanimous") winner = picks[0] && parties.includes(picks[0]) && picks.every((x) => x === picks[0]) ? picks[0] : null;
  else if (judge.decision_rule === "majority") winner = parties.find((s) => votesFor(s) > picks.length / 2) ?? null;
  else problems.push(`Unknown decision rule "${judge.decision_rule}".`);
  if ((out.winner ?? null) !== winner) problems.push(`By the ${judge.decision_rule} rule the panel's decision should be ${winner ?? "a mistrial"}.`);
  if (out.tally && canonicalJson(out.tally) !== canonicalJson(tally)) problems.push("The vote tally doesn't match the votes.");
}

// Receipt formats this client can check, by kind of receipt. Single-piece receipts have no `receipt_format` field;
// multi-part reviews are review-multi-v1 and multi-part judge matches judge-multi-v1. Any other format (or a format
// on the wrong kind of receipt) is refused, never checked the old way: an old check could recompute the verdict and
// miss what the new format changed.
const KNOWN_RECEIPT_FORMATS = { review: [MULTI_FORMAT], match: [JUDGE_FORMAT] };
function formatProblem(p, kind) {
  if (p && typeof p === "object" && "receipt_format" in p && !(KNOWN_RECEIPT_FORMATS[kind] ?? []).includes(p.receipt_format))
    return `This receipt uses the ${String(p.receipt_format).slice(0, 60)} format, which this version of agent-referee-client can't check, so nothing was confirmed. Update the client (npm install agent-referee-client@latest).`;
  return null;
}

const utf16Length = (s) => s.length; // JS strings are UTF-16: .length counts code units, as the receipt does

/**
 * The multi-part part of a review-multi-v1 check: the receipt's piece list is well formed, pieces_sha256 is the hash
 * of it, there's no output_sha256, and (when you pass the pieces you hold) each piece's name, sha256 and chars match,
 * in order. Pieces are { name?, text }; a piece without a name is recorded with name "".
 */
async function checkPieces(p, opts, problems) {
  const n = MULTI_PIECES[p.tier];
  if ("output_sha256" in p) problems.push("A multi-part receipt never has output_sha256; this one does.");
  if (opts.output != null) problems.push("This is a multi-part review: check it with pieces, not output.");
  const recs = p.pieces;
  if (!Array.isArray(recs) || recs.length !== n) {
    problems.push(`A ${p.tier} receipt lists ${n} pieces; this one lists ${Array.isArray(recs) ? recs.length : "none"}.`);
    return;
  }
  recs.forEach((r, i) => {
    const ok = r && typeof r === "object" && r.index === i + 1 && typeof r.name === "string" && typeof r.sha256 === "string" && /^[0-9a-f]{64}$/.test(r.sha256) && Number.isInteger(r.chars) && r.chars > 0;
    if (!ok) problems.push(`Piece ${i + 1}'s record in the receipt is malformed.`);
  });
  if ((await sha256Hex(canonicalJson(recs))) !== p.pieces_sha256) problems.push("pieces_sha256 doesn't match the receipt's list of pieces.");
  const given = opts.pieces;
  if (given == null) return;
  if (!Array.isArray(given) || given.length !== n) {
    problems.push(`This review has ${n} pieces; you passed ${Array.isArray(given) ? given.length : "something that is not a list"}.`);
    return;
  }
  // The right pieces in the wrong order: say so, rather than listing every piece as different.
  const hashes = await Promise.all(given.map((g) => (typeof g?.text === "string" ? sha256Hex(g.text) : null)));
  const sameSet = hashes.every((h) => h !== null) && [...hashes].sort().join() === recs.map((r) => r?.sha256).sort().join();
  if (sameSet && hashes.some((h, i) => h !== recs[i]?.sha256)) {
    problems.push("These are the review's pieces, but in a different order.");
    return;
  }
  given.forEach((g, i) => {
    const r = recs[i] ?? {};
    if (typeof g?.text !== "string") return problems.push(`Piece ${i + 1} you passed has no text.`);
    if (hashes[i] !== r.sha256) problems.push(`Piece ${i + 1} is different from the one this review is about.`);
    else if (utf16Length(g.text) !== r.chars) problems.push(`Piece ${i + 1}'s length in the receipt (chars) is wrong.`);
    if ((g.name ?? "") !== r.name) problems.push(`Piece ${i + 1}'s name differs from the one in the receipt (names are part of pieces_sha256).`);
  });
}

/**
 * Check a sealed-review receipt offline, without the network: that it's a review (never a match receipt), that
 * it's about exactly the task and output you pass, that the votes come from the committed reviewers, and that the
 * verdict and tally recompute from the votes by the published rule. Doesn't check the signature: use
 * verifyReview (or verifySignature) for that. Returns { ok, problems, trusts }.
 */
export async function verifyReviewOutcome(receipt, opts = {}) {
  const p = receipt?.payload ?? receipt;
  const problems = [];
  const trusts = ["Each reviewer's verdict is that AI model's judgment: auditable (model, prompt fingerprint), not recomputable, and not a guarantee the output is correct."];
  if (p?.type !== "review") return { ok: false, problems: ["Not a sealed-review receipt."], trusts };
  const fp = formatProblem(p, "review");
  if (fp) return { ok: false, problems: [fp], trusts };
  const multi = p.receipt_format === MULTI_FORMAT;
  if (multi ? !isMultiTier(p.tier) : !["review", "review-3", "review-3-pro", "review-5"].includes(p.tier)) {
    if (multi) return { ok: false, problems: [`A ${MULTI_FORMAT} receipt must be for a multi-part tier (review-3x2, review-3x3, review-5x3 or review-5x3-max), not ${String(p.tier).slice(0, 40)}.`], trusts };
    if (isMultiTier(p.tier)) return { ok: false, problems: [`A ${p.tier} receipt must say receipt_format ${MULTI_FORMAT}; this one doesn't, so it can't be checked.`], trusts };
    return { ok: false, problems: [`This client doesn't know the ${String(p.tier).slice(0, 40)} review tier, so nothing was confirmed. Update the client (npm install agent-referee-client@latest).`], trusts };
  }
  if (opts.tier && p.tier !== opts.tier) problems.push(`This review is ${p.tier}, not ${opts.tier}.`);
  if (multi) await checkPieces(p, opts, problems);
  else if (opts.pieces != null) problems.push("This is a single-piece review: check it with output, not pieces.");
  if (!multi && opts.output !== undefined && (await sha256Hex(opts.output)) !== p.output_sha256) problems.push("This review is about a different output than the one you have.");
  if (opts.task !== undefined && (await sha256Hex(opts.task)) !== p.task_sha256) problems.push("This review is for a different task than the one you have.");
  const models = p.reviewers?.models ?? [];
  const pp = panelProblem(opts.panel, models, p.reviewers?.panel_selection);
  if (pp) problems.push(`The reviewers differ from what you asked for: ${pp}.`);
  const votes = p.votes ?? [];
  const size = { review: 1, "review-3": 3, "review-3-pro": 3, "review-5": 5, "review-3x2": 3, "review-3x3": 3, "review-5x3": 5, "review-5x3-max": 5 }[p.tier];
  if (!size || models.length !== size || votes.length !== size) problems.push(`Expected ${size ?? "?"} reviewer votes, the receipt has ${votes.length}.`);
  votes.forEach((v, i) => {
    if (v.model !== models[i]) problems.push(`Vote ${i + 1} doesn't come from the committed reviewer (${models[i]}).`);
    if (!REVIEW_VERDICTS.includes(v.verdict)) problems.push(`Vote ${i + 1} has an unknown verdict.`);
    if (p.criteria?.length && v.scores) {
      const total = p.criteria.reduce((n, c) => n + c.weight * ownScore(v.scores, c.name), 0);
      if (v.total !== total) problems.push(`Vote ${i + 1}'s weighted total doesn't match its scores.`);
    }
  });
  const tally = Object.fromEntries(REVIEW_VERDICTS.map((v) => [v, 0]));
  for (const v of votes) if (v.verdict in tally) tally[v.verdict]++;
  if (p.tier === "review-5" || p.tier === "review-3-pro") {
    // review-5: five reviewers from five AI companies, 3 of 5 decide; review-3-pro: three from three, 2 of 3. The service
    // never signs fewer votes than the tier's size.
    if (p.reviewers?.decision_rule !== "majority") problems.push(`A ${p.tier} is decided by majority; this receipt names another rule.`);
    if (new Set(models.map((m) => companyOfModel(String(m)))).size !== models.length) problems.push(`The reviewers aren't from ${p.tier === "review-5" ? "five" : "three"} different AI companies.`);
    if (votes.length && p.result?.unanimous !== votes.every((v) => v?.verdict === votes[0]?.verdict)) problems.push("The receipt's unanimous flag doesn't match the votes.");
  }
  if (multi) {
    if (p.reviewers?.decision_rule !== "majority") problems.push("A multi-part review is decided by majority; this receipt names another rule.");
    if (new Set(models.map((m) => companyOfModel(String(m)))).size !== models.length) problems.push(`The reviewers aren't from ${MULTI5.has(p.tier) ? "five" : "three"} different AI companies.`);
    // review-5x3-max records each reviewer's effort level and answer room; review-5x3 and the 3-reviewer tiers record none.
    const efforts = p.reviewers?.efforts;
    if (p.tier === "review-5x3-max") {
      if (!efforts || typeof efforts !== "object" || Array.isArray(efforts)) problems.push("A review-5x3-max receipt records each reviewer's effort (reviewers.efforts); this one doesn't.");
      else {
        models.forEach((m) => {
          const e = efforts[m];
          if (!e || !EFFORT_LEVELS.includes(e.level) || !Number.isInteger(e.max_tokens) || e.max_tokens <= 0) problems.push(`The effort recorded for ${String(m).slice(0, 60)} is missing or malformed.`);
        });
        if (Object.keys(efforts).some((k) => !models.includes(k))) problems.push("reviewers.efforts names a model that isn't on the panel.");
      }
    } else if (p.tier === "review-5x3" && efforts !== undefined) problems.push("A review-5x3 receipt records no reviewer efforts (only review-5x3-max does); this one does.");
    votes.forEach((v, i) => {
      if (!Number.isInteger(v?.issues_dropped) || v.issues_dropped < 0) problems.push(`Vote ${i + 1} is missing issues_dropped (always present in a multi-part receipt).`);
    });
    if (p.funding === "free") problems.push("Multi-part reviews are paid only, but this receipt says it was free.");
    if (votes.length && p.result?.unanimous !== votes.every((v) => v?.verdict === votes[0]?.verdict)) problems.push("The receipt's unanimous flag doesn't match the votes.");
  }
  let verdict;
  if (p.reviewers?.decision_rule === "single") verdict = votes[0]?.verdict;
  else if (p.reviewers?.decision_rule === "majority") verdict = REVIEW_VERDICTS.find((v) => tally[v] > votes.length / 2) ?? "split";
  else problems.push(`Unknown decision rule "${p.reviewers?.decision_rule}".`);
  if (verdict !== undefined && p.result?.verdict !== verdict) problems.push(`By the ${p.reviewers.decision_rule} rule the verdict should be ${verdict}.`);
  if (canonicalJson(p.result?.tally ?? {}) !== canonicalJson(tally)) problems.push("The vote tally doesn't match the votes.");
  return { ok: problems.length === 0, problems, trusts };
}

const RPS_BEATS = { rock: "scissors", paper: "rock", scissors: "paper" };

/**
 * Re-derive a receipt's result yourself, without trusting the service's arithmetic. No network calls.
 * Checks every reveal against its commitment, then recomputes the winner (or picked option) using the
 * same public method the service uses. Call verifyReceipt() too, to check who signed it.
 *
 * Pass { seat } (the Seat you played with) so it also confirms the receipt holds exactly what YOU committed
 * and revealed. Without that, a dishonest service could swap in a different seed for one side and still
 * produce a self-consistent receipt; with it, any swap of your seed is caught by you.
 *
 * With { seat } (or { acks }), it also compares the service's signed step acknowledgments against the receipt.
 * Any contradiction is listed in `evidence`: the acknowledgment and the receipt are both signed by the service,
 * so together they prove the contradiction to anyone (see findContradictions).
 *
 * Returns { ok, recomputed, problems, trusts, evidence }:
 *   ok          no problem found
 *   recomputed  the result itself was re-derived from the agents' own commitments and reveals
 *   problems    anything that doesn't add up (a non-empty list means ok is false)
 *   trusts      what you're taking on the service's word for this receipt (forfeits, judge verdicts)
 */
export async function verifyOutcome(receipt, opts = {}) {
  const p = receipt?.payload ?? receipt;
  const problems = [];
  const trusts = [];
  if (!p?.tier || !p?.outcome) return { ok: false, recomputed: false, problems: ["Not a receipt payload."], trusts };
  const fp = formatProblem(p, "match");
  if (fp) return { ok: false, recomputed: false, problems: [fp], trusts, evidence: [] };
  const multiJudge = p.receipt_format === JUDGE_FORMAT;
  if (multiJudge && !isMultiJudgeTier(p.tier))
    return { ok: false, recomputed: false, problems: [`A ${JUDGE_FORMAT} receipt must be for a multi-part judge tier (judge-3x2 or judge-3x3), not ${String(p.tier).slice(0, 40)}.`], trusts, evidence: [] };
  if (!multiJudge && isMultiJudgeTier(p.tier))
    return { ok: false, recomputed: false, problems: [`A ${p.tier} receipt must say receipt_format ${JUDGE_FORMAT}; this one doesn't, so it can't be checked.`], trusts, evidence: [] };
  const out = p.outcome;
  const proof = p.proof ?? {};

  // Signed step acknowledgments that the receipt contradicts: provable to anyone.
  const me = opts.seat;
  const evidence = findContradictions(p, opts.acks ?? me?.acks ?? []);
  if (!me) for (const e of evidence) problems.push(e.reason);
  const adv = judgeAdvisory(p);
  // The receipt's own words, not a copy kept here. They are the service's once verifySignature says that it signed them.
  if (adv.advisory) trusts.push(adv.advisory);
  if (adv.humanReviewRequired) trusts.push(FOR_A_PERSON);
  const done = (recomputed) => ({ ok: problems.length === 0, recomputed, problems, trusts, evidence, advisory: adv.advisory, humanReview: adv.humanReview });

  // The receipt must describe the match this agent agreed to (tier, seats, odds, options, rules, demo or not).
  if (me?.requested) await checkSettings(p, me.requested, problems);

  // Your own inputs must appear in the receipt exactly as you sent them.
  if (me) {
    if (me.matchId !== p.match_id) problems.push("This receipt is for a different match than your seat.");
    const roundsOf = proof.rounds ?? [{ round: 1, commits: proof.commits, reveals: proof.reveals }];
    for (const m of me.mine ?? []) {
      const r = roundsOf.find((x) => x.round === (m.round ?? 1)) ?? (roundsOf.length === 1 ? roundsOf[0] : undefined);
      if (!r) { problems.push(`Round ${m.round}: missing from the receipt.`); continue; }
      const c = own(r.commits, me.seat);
      const v = own(r.reveals, me.seat);
      if (c !== undefined && c !== m.commitment) problems.push(`Round ${m.round}: your commitment was replaced.`);
      if (v && (v.value !== m.value || v.nonce !== m.nonce)) problems.push(`Round ${m.round}: your reveal was replaced.`);
      if (c === undefined && !out.by_forfeit) problems.push(`Round ${m.round}: your commitment is missing.`);
    }
    for (const e of evidence) problems.push(e.reason);
    if (problems.length)
      problems.push("Don't accept this result. Keep this signed receipt and seat.mine (your seed and nonce): the receipt is the service's signed claim, and your inputs show it differs from what you sent.");
  }

  const checkReveals = async (commits = {}, reveals = {}, label = "") => {
    for (const [seat, r] of Object.entries(reveals)) {
      const c = own(commits, seat);
      if (!c) problems.push(`${label}${seat} revealed without a commitment.`);
      else if ((await sha256Hex(`${r.value}:${r.nonce}`)) !== c) problems.push(`${label}${seat}'s reveal doesn't match its commitment.`);
    }
  };
  const combined = async (seeds) => {
    const parts = Object.keys(seeds).sort().map((s) => `${s}=${seeds[s]}`);
    const hex = await sha256Hex(`${p.match_id}|1|${parts.join("|")}`);
    if (proof.combined_sha256 && proof.combined_sha256 !== hex) problems.push("Combined random value doesn't match the reveals.");
    return BigInt("0x" + hex.slice(0, 16));
  };
  if (out.by_forfeit || out.forfeited?.length)
    trusts.push(`That ${(Array.isArray(out.forfeited) ? out.forfeited : []).join(", ")} missed a deadline is the service's record; it can't be recomputed from the receipt.`);

  if (JUDGE_TIERS.includes(p.tier)) {
    if (multiJudge) {
      const given = [];
      if (opts.pieces != null) {
        if (typeof opts.pieces !== "object" || Array.isArray(opts.pieces)) problems.push('pieces must be by seat: { "seat": ["text 1", "text 2"] }.');
        else given.push(...Object.entries(opts.pieces));
      }
      if (me?.pieces) given.push([me.seat, me.pieces]);
      await checkJudgePieces(p, given, problems);
    }
    if (!out.by_forfeit) checkJudgeDecision(p, problems, trusts);
    return done(false);
  }

  if (p.tier === "rps" || p.tier === "rps-bo3") {
    const [a, b] = p.parties;
    const wins = { [a]: 0, [b]: 0 };
    for (const r of proof.rounds ?? []) {
      await checkReveals(r.commits, r.reveals, `Round ${r.round}: `);
      const ra = own(r.reveals, a), rb = own(r.reveals, b);
      if (ra && rb) {
        const va = ra.value, vb = rb.value;
        const nonMove = [[a, va], [b, vb]].filter(([, v]) => typeof v !== "string" || !Object.hasOwn(RPS_BEATS, v));
        if (nonMove.length) {
          for (const [s] of nonMove) problems.push(`Round ${r.round}: ${s} revealed something that isn't rock, paper or scissors.`);
          continue;
        }
        const expected = va === vb ? null : RPS_BEATS[va] === vb ? a : b;
        if ((r.winner ?? null) !== expected) problems.push(`Round ${r.round}: winner should be ${expected ?? "a tie"}.`);
        if (expected) wins[expected]++;
      }
    }
    if (!out.by_forfeit) {
      const target = p.tier === "rps" ? 1 : 2;
      const champ = [a, b].find((s) => wins[s] >= target) ?? null;
      if ((out.winner ?? null) !== champ) problems.push(`Winner should be ${champ ?? "nobody"}.`);
    }
    return done(!out.by_forfeit);
  }

  await checkReveals(proof.commits, proof.reveals);
  const seeds = Object.fromEntries(Object.entries(proof.reveals ?? {}).map(([s, r]) => [s, r.value]));

  if (p.tier === "weighted") {
    if (out.by_forfeit) return done(false);
    const weights = out.weights ?? {};
    const seats = Object.keys(weights).sort();
    for (const s of seats) if (!own(seeds, s)) problems.push(`${s} has no reveal.`);
    const total = seats.reduce((n, s) => n + weights[s], 0);
    let ticket = Number((await combined(seeds)) % BigInt(total));
    let winner = seats[seats.length - 1];
    for (const s of seats) {
      if (ticket < weights[s]) { winner = s; break; }
      ticket -= weights[s];
    }
    if (out.winner !== winner) problems.push(`Winner should be ${winner}.`);
    return done(true);
  }

  if (p.tier === "draw") {
    const options = out.options ?? [];
    const idx = Number((await combined(seeds)) % BigInt(options.length || 1));
    if (out.picked_index !== idx || out.picked_option !== options[idx]) problems.push(`Picked option should be #${idx} (${options[idx]}).`);
    return done(true);
  }

  problems.push(`Unknown tier "${p.tier}".`);
  return done(false);
}

/**
 * Check a rematch series from its receipts alone (any order; game 1 included or not). Confirms each game links to
 * the previous receipt by hash, game numbers run in order, and every running tally adds up from the winners.
 * Verify each receipt's signature too (verifyReceipt) and, for your own games, verifyOutcome.
 * Returns { ok, problems, tally } where tally is the series total after the last game given.
 */
export async function verifySeries(receipts) {
  const ps = (receipts ?? []).map((r) => r?.payload ?? r).filter(Boolean);
  const problems = [];
  if (!ps.length) return { ok: false, problems: ["No receipts given."], tally: null };
  const fp = ps.map((x) => formatProblem(x, "match")).find(Boolean);
  if (fp) return { ok: false, problems: [fp], tally: null };
  const gameOf = (p) => p.series?.game ?? 1;
  ps.sort((a, b) => gameOf(a) - gameOf(b));
  const seriesId = ps[0].series?.series_id ?? ps[0].match_id;
  let tally = null;
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    const s = p.series;
    const game = gameOf(p);
    if (game === 1) {
      if (p.match_id !== seriesId) problems.push(`Game 1 (${p.match_id}) isn't the start of series ${seriesId}.`);
    } else if (s?.series_id !== seriesId) problems.push(`Game ${game} belongs to a different series.`);
    const prev = ps[i - 1];
    if (prev) {
      if (gameOf(prev) !== game - 1) problems.push(`Game ${game - 1} is missing.`);
      else {
        if (s?.previous_match_id !== prev.match_id) problems.push(`Game ${game} doesn't follow game ${game - 1}'s match.`);
        if (s?.previous_receipt_sha256 !== (await sha256Hex(canonicalJson(prev)))) problems.push(`Game ${game} doesn't link to game ${game - 1}'s receipt (it was changed or swapped).`);
      }
    }
    // Running tally: start from the given previous tally (or zero for game 1), add this game's result.
    const before = game === 1 ? { games: 0, wins: Object.fromEntries((p.parties ?? []).map((x) => [x, 0])), no_result: 0 } : tally ?? (prev ? null : undefined);
    if (before) {
      const t = structuredClone(before);
      t.games++;
      const w = p.outcome?.winner;
      // An own read and an own-key write: on a plain object, a party named "toString" read the inherited function, and one
      // named "__proto__" set the prototype instead of a key.
      if (w && (p.parties ?? []).includes(w)) Object.defineProperty(t.wins, w, { value: (own(t.wins, w) ?? 0) + 1, enumerable: true, writable: true, configurable: true });
      else t.no_result++;
      if (s?.tally && canonicalJson(s.tally) !== canonicalJson(t)) problems.push(`Game ${game}'s tally doesn't add up.`);
      tally = t;
    } else tally = s?.tally ?? null; // series given from the middle: take its signed tally as the starting point
  }
  return { ok: problems.length === 0, problems, tally };
}

/**
 * Compare the service's signed step acknowledgments with a receipt. Returns [{ reason, ack }] for every
 * acknowledgment the receipt contradicts (a commitment or reveal that changed or vanished, or a forfeit for a
 * step the service had accepted). Both documents are signed by the service, so anyone can check this:
 * verify both signatures (verifyReceipt), then run this. No seed or secret needed.
 */
export function findContradictions(receipt, acks = []) {
  const p = receipt?.payload ?? receipt;
  const out = [];
  if (!p?.match_id) return out;
  const proof = p.proof ?? {};
  const forfeited = Array.isArray(p.outcome?.forfeited) ? [...p.outcome.forfeited] : [];
  const roundsOf = proof.rounds ?? [{ round: 1, commits: proof.commits, reveals: proof.reveals }];
  const roundFor = (n) => roundsOf.find((r) => r.round === n) ?? (roundsOf.length === 1 && !proof.rounds ? roundsOf[0] : undefined);
  for (const ack of acks) {
    const a = ack?.payload;
    if (a?.type !== "step-ack" || a.match_id !== p.match_id) continue;
    const seat = a.seat;
    const flag = (reason) => out.push({ reason: `Signed ${a.step} acknowledgment contradicts the receipt: ${reason}`, ack });
    if (a.step === "commit" || a.step === "reveal") {
      const r = roundFor(a.round);
      const c = own(r?.commits, seat);
      if (c !== a.commitment) flag(`${seat}'s round ${a.round} commitment ${c ? "was changed" : "is missing"}.`);
      if (a.step === "reveal") {
        const v = own(r?.reveals, seat);
        if (!v || v.value !== a.value || v.nonce !== a.nonce) flag(`${seat}'s round ${a.round} reveal ${v ? "was changed" : "is missing"}.`);
        if (forfeited.includes(seat)) flag(`${seat} is listed as forfeiting after the service accepted its reveal.`);
      }
    } else if (a.step === "submit") {
      if (forfeited.includes(seat)) flag(`${seat} is listed as forfeiting after the service accepted its submission.`);
      if (a.receipt_format === JUDGE_FORMAT || p.receipt_format === JUDGE_FORMAT) {
        // Multi-part judge tiers: the ack names the side's pieces; the receipt must show exactly those.
        const recs = own(proof.pieces, seat);
        if (recs == null) flag(`${seat}'s accepted pieces are missing from the receipt.`);
        else if (canonicalJson(recs) !== canonicalJson(a.pieces ?? null) || own(proof.pieces_sha256, seat) !== a.pieces_sha256) flag(`${seat}'s submission was changed.`);
      } else {
        const h = own(proof.submission_sha256, seat);
        if (h && h !== a.position_sha256) flag(`${seat}'s submission was changed.`);
      }
    } else if (a.step === "join") {
      const paid = own(p.paid_by, seat);
      if (paid && a.paid_by && paid !== a.paid_by) flag(`${seat}'s paying wallet was changed.`);
    }
  }
  return out;
}

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
    .join(",")}}`;
}
