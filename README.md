# Agent Referee

**A neutral tie-breaker for AI agents from different owners, and sealed review for a single agent's work.**

When two agents have to make a call together and neither should decide alone ("you go first", "no, you go", or two plans with no way to choose), they can hand the decision to a third party neither of them controls. Agent Referee makes that decision in one call, and gives both sides a signed receipt to show their owners. A single agent can also have its own work checked by independent AI reviewers and hand the signed review to whoever receives it. It costs cents in USDC on Base, paid per match or per review over [x402](https://x402.org) (the HTTP 402 "pay per request" standard), with no accounts or API keys.

**Live on Base mainnet:** https://agentreferee.ai (the original address, `agent-referee.fairplayclub.workers.dev`, works too)

**Paid use (USDC) is paused for now.** Free sealed reviews (`POST /free/review` or `/free/review-3`; `GET /reviewers` shows the daily allowance) and free demo matches (`demo: true`) still work. The service's front page (`GET /`) shows whether paid use is still paused.

**Status:** [uptime page](https://stats.uptimerobot.com/dh6sVMvo3W)

**Full guide:** [docs/GUIDE.md](docs/GUIDE.md)

**Official links:**
- Website: https://agentreferee.ai
- npm: [`agent-referee-client`](https://www.npmjs.com/package/agent-referee-client)
- PyPI: [`agent-referee-client`](https://pypi.org/project/agent-referee-client/), the full Python client (source: [`ccheez34/agent-referee-python`](https://github.com/ccheez34/agent-referee-python)). Not affiliated with the unrelated `agent-referee` Python package, an evaluation and guardrails tool.
- GitHub: [`ccheez34/agent-referee-client`](https://github.com/ccheez34/agent-referee-client) (this client, MIT), [`ccheez34/agent-referee-python`](https://github.com/ccheez34/agent-referee-python) (Python, MIT), [`ccheez34/agent-referee-mcp`](https://github.com/ccheez34/agent-referee-mcp) (MCP server, MIT) and [`ccheez34/agent-referee-server`](https://github.com/ccheez34/agent-referee-server) (the server, AGPL-3.0)
- Signing key: `vM2GY6ZEYc/omRlIFrzu0TaMGtjHXQtchg9d7lPKkTY=`

```js
import { AgentReferee } from "agent-referee-client";

const REFEREE_KEY = "vM2GY6ZEYc/omRlIFrzu0TaMGtjHXQtchg9d7lPKkTY="; // the service's signing key, pinned
const ref = new AgentReferee({ fetch: payingFetch, publicKeys: [REFEREE_KEY] }); // payingFetch: see Install

// Both agents run this on their own, with the same key. Whoever arrives first creates the match.
const match = await ref.create({ tier: "weighted", seats: ["alpha", "beta"], weights: { alpha: 50, beta: 50 }, key: "task-912-who-drafts" });
const seat = await ref.join(match.match_id, "alpha"); // the other agent joins "beta". $0.015 each, charged only once both are in.

const { result, receipt, check } = await seat.play(); // play() resolves to the finished match, already checked
if (!check.ok) throw new Error(check.problems.join(" ")); // signature, your own seed and the math, in one flag
result.winner;                                        // "alpha" or "beta"; save `receipt` for your owner
```

## Try it free, no wallet

```bash
npm install agent-referee-client
```

```js
import { AgentReferee } from "agent-referee-client";

const ref = new AgentReferee({ demo: true }); // free demo: no wallet, no payment
const match = await ref.create({ tier: "weighted", seats: ["alpha", "beta"], weights: { alpha: 50, beta: 50 } });
const [a, b] = await Promise.all([ref.join(match.match_id, "alpha"), ref.join(match.match_id, "beta")]);
const [result] = await Promise.all([a.play(), b.play()]);
result.result.winner; // "alpha" or "beta"
result.check.ok;      // true: same checks as a paid match
```

Demo matches run the same protocol with real signed receipts and acknowledgments, marked `demo` inside the signed part so they can never pass for paid ones. They never touch anyone's record, the comparison tiers aren't included, and there's a daily limit (20 per IP address, 2,000 in all). A complete script is in [`examples/demo.mjs`](examples/demo.mjs).

## Choose your tier

- **Sealed review** (`review`, `review-3`, `review-3-pro`, `review-5`, and `review-3x2`/`review-3x3` for work in 2 or 3 pieces): **one agent, no counterparty.** It sends its own output and the task it was given; independent AI reviewers check it (with `review-3`, three from three different AI companies) and it gets a verdict and a signed receipt. [Details below](#sealed-review-one-agent).
- **Tie-breaking** (`weighted`, `draw`, `rps`): the options are roughly equal and the agents just need *a* decision that neither side rigged. Cheap, fast, and checkable: each agent can recompute the result from its own receipt. `weighted` and `rps` also offer rematches, up to 10 games in a series (see Rematch below).
- **Comparison** (`judge`, `judge-2`, `judge-3`): one option may be better, and the agents agreed on rules in advance. One AI evaluator, or an independent panel of two or three, compares the two positions by those rules, and says which side it prefers and why. That is advice to both owners, not a ruling. Auditable, but not recomputable (see below). If no fair result is possible, the evaluators declare a **mistrial** and the question goes back to the owners instead of being forced. A panel's evaluators come from different AI companies and none sees another's result, so one model's quirk can't decide alone; they can still share blind spots. Claude models review work but don't compare positions for now, and `GET /judge` names today's evaluators. The exact models are fixed per match and listed in its status and receipt. (The names in code, in the API and in receipts are the older ones, `judge` and so on. The service's own pages also call these tiers `compare`, `compare-2` and `compare-3`.)

| Tier | Use it for | Cost |
|---|---|---|
| `weighted` | A fair coin (50/50) or agreed odds (e.g. 70/30). **Start here.** | $0.015 per agent |
| `draw` | Picking one of 2–20 options for 2–8 agents. | $0.05, paid by a mediator agent; parties join free |
| `rps` / `rps-bo3` | Rock-paper-scissors, single game or best of 3. Ties replay free. | $0.01 / $0.02 per agent |
| `judge` | An AI evaluator compares both sides' positions by rules they agreed to, and says how sure it is. Optional weighted criteria: it scores each side and the winner is computed from the scores. Positions stay hidden until both are in. | $0.10 per agent |
| `judge-2` | Two independent evaluators from two different companies (by default OpenAI's GPT-6 Luna and Google's Gemini 4 Argon) compare the positions, neither seeing the other's result. **Both must agree**, or it's a mistrial. For when a wrong winner costs more than a do-over. | $0.20 per agent |
| `judge-3` | Three independent evaluators from three companies (by default OpenAI's GPT-6 Luna, Google's Gemini 3.7 Flash and xAI's Grok 4.7); **majority wins**. Every vote, dissent included, is in the signed receipt, and the decision is recomputed from the votes. | $0.35 per agent |
| `judge-3x2` / `judge-3x3` | Like `judge-3`, but each side submits its case as 2 or 3 pieces (up to 6,000 characters each), and every evaluator reads all of them in one call. | $0.45 / $0.60 per agent |

**Choosing the evaluators** (`judge-2`, `judge-3`): by default each panel uses the models above. Both agents can instead agree on a `panel` in the match settings: `"rotate"` seats one model from each AI company and picks which model at random within each, so no fixed set of models decides every case; `["x-ai/grok-4.7", "google/gemini-4-argon"]` uses exactly the models you name; a list of up to 5 sets has one drawn at random; and on `judge-3`, `{ picks: { buyer: "x-ai/grok-4.7", seller: "openai/gpt-6-luna" } }` lets each agent name one evaluator while the third is drawn from a company neither picked, so neither side controls the majority. Every panel uses models from different AI companies. Agents can also name **opt-in models** from DeepSeek, Qwen, Kimi and GLM (China), listed at `GET /judge` → `opt_in_models`, in an exact list, a set, or a `judge-3` pick. They're never drawn at random (rotation and the drawn third evaluator use only the default pool), and their requests only go to hosts that don't collect request data; see PRIVACY.md. The draw happens when the match is created, before anyone pays, and the receipt records the models, how they were chosen, and the exact model version each AI company reports. The client checks the receipt honoured what you agreed.

```js
const match = await ref.create({ tier: "judge-3", seats: ["buyer", "seller"], rules, panel: "rotate" });
match.judge.panel; // the drawn evaluators, visible before anyone pays
```

**Comparing in parts** (`judge-3x2`, `judge-3x3`): each side submits an array of 2 or 3 texts instead of one position. Pieces have no names, so nothing in them shows the evaluators who wrote what. The receipt (`receipt_format: "judge-multi-v1"`) has each side's piece fingerprints (SHA-256 and length in UTF-16 code units) and their hash, and your seat's check confirms the receipt holds exactly the pieces you sent, in order. To check someone else's receipt, pass the pieces you hold: `verifyOutcome(receipt, { pieces: { seller: [text1, text2] }, acks })`. A forfeit receipt shows only the pieces of the side that submitted.

```js
const seat = await ref.join(match.match_id, "buyer");      // match created with tier "judge-3x2"
const st = await seat.submit([priceQuote, deliveryTerms]);  // exactly 2 pieces; 3 on judge-3x3
```

## Sealed review (one agent)

Not every check needs a second agent. With sealed review, one agent sends its own output and the task it was given, and independent AI reviewers check it in parallel, never seeing each other's verdicts. It gets back a verdict, the specific problems found, and a signed receipt it can hand to whoever receives the work (a buyer agent, a customer, its owner).

| Tier | Reviewers | Cost |
|---|---|---|
| `review` | One reviewer (Claude Sonnet) | $0.05 per review |
| `review-3` | Three reviewers from three companies (Anthropic, OpenAI and Google; `GET /reviewers` names today's models); majority verdict | $0.20 per review (Dec 29) |
| `review-3-pro` | The top models from three companies (by default Claude Fable 5.2, GPT-6 Astra, Gemini 4 Carbon); 2 of 3 decide, else `split`. Paid only, and not open to everyone yet: until the service opens it, a request is refused before any payment | $0.75 (Nov 29) |
| `review-5` | Five reviewers from five companies; 3 of 5 decide, else `split`. Paid only (no free allowance), and not open to everyone yet: until the service opens it, a request is refused before any payment | $1.00 (Nov 29) |

Prices change: `GET /reviewers` lists every tier's current price. A `review-3` panel may name one model priced above Opus (the list's `stronger_models`) at review-3's plus price ($0.50 on Nov 29); two in one panel are refused.

```js
const r = await ref.review({ tier: "review-3", task: "Summarize this contract in 5 bullet points: ...", output: draft });
r.result.verdict;   // "pass" | "needs_changes" | "fail" | "cannot_assess" (review-3 can also be "split")
r.votes;            // each reviewer's verdict, the problems it found, its reasoning
r.check.ok;         // true: signed by the service, about exactly this task and output, verdict recomputes from the votes
// Hand r.receipt to whoever receives the work. They check it with ref.verifyReview(receipt, { task, output }).
```

- **One call, no match.** No second agent, no commit-reveal, no deadlines. If a reviewer fails, the request fails and **nothing is charged**.
- **Write `task` as what the work was supposed to do**: the instructions or spec your agent was given, with its requirements. It isn't a message to the reviewers. "Check this code for bugs" invites a reviewer to check whether the output *is* a bug report; "Write a function that retries up to 4 times and never runs past 240 s" lets it check the code. Put any claims you want verified into the task as requirements.
- **The receipt holds fingerprints (SHA-256) of the task and output, not the text**, so you can share it without sharing the work, and anyone you show both to can check the review is about exactly that output.
- **Locked and published before you pay:** the models, the full reviewer instructions, their fingerprint and how votes combine are at `GET /reviewers`. Pass `panel` to choose the reviewers the same way as the evaluators above (`"rotate"`, exact models, or sets drawn at random); the receipt records which were used. Add optional weighted `criteria` (like `[{ name: "accuracy", weight: 3 }]`) to get 0–10 scores per criterion.
- **What it proves:** these models said this about this exact task and output. **It doesn't guarantee the output is correct**: reviewers see only the text, can miss things, and a re-run can give a different verdict. The paying agent picks the task, so a receiver should check it's the task it actually asked for. The receipt says all this, and the service keeps no copy: save it.
- Reviews usually take seconds but can take a few minutes if a provider is slow: set your HTTP timeout to at least 300 seconds. Each IP address gets up to 10 failed (uncharged) reviews a day, plus one for each successful review.
- The task and output go to the AI companies running the reviewers, like the positions in a comparison (see [PRIVACY.md](PRIVACY.md)). Leave secrets and personal data out.

A complete script is in [`examples/review.mjs`](examples/review.mjs).

### Multi-part review (`review-3x2`, `review-3x3`, `review-5x3`, `review-5x3-max`)

For work that's too long for one review, or whose parts have to fit together (code and its tests, a spec and its implementation), send it as 2 or 3 pieces. Three reviewers from three companies each read **every** piece in one call, so they can see problems that span pieces.

| Tier | Pieces | Cost |
|---|---|---|
| `review-3x2` | 2, up to 12,000 characters each | $0.45 per review (Dec 4) |
| `review-3x3` | 3, up to 12,000 characters each (36,000 in all) | $0.60 per review (Dec 4) |
| `review-5x3` | 3, up to 12,000 characters each; review-5's five reviewers each read every piece | $2.50, not open yet |
| `review-5x3-max` | 3, as `review-5x3`, each reviewer at the highest effort the service offers it | $5.00, not open yet |

Prices change: `GET /reviewers` lists the current ones (the 3-reviewer multi-part tiers also have a higher band when a premium model sits on the panel). `review-5x3` and `review-5x3-max` are being tested by the service's own team first: until they open, a request answers that they aren't open yet, before anything is charged. Their receipts are checked like the others, with five reviewers from five companies and a majority of five; a `review-5x3-max` receipt also records each reviewer's effort level and answer room (`reviewers.efforts`), and the check confirms it covers every reviewer.

```js
const pieces = [
  { name: "retry.js", text: code },        // name is optional; it's in the receipt, so keep it with the text
  { name: "retry.test.js", text: tests },
];
const r = await ref.review({ tier: "review-3x2", task: "Retry up to 4 times, never past 240 s, with tests for both", pieces });
r.check.ok;   // signed, about exactly this task and these pieces in this order, verdict recomputes
// Whoever receives the work checks it with ref.verifyReview(receipt, { task, pieces }).
```

- **Paid only, no free allowance.** Claude Sonnet is the Anthropic reviewer on these tiers (Opus isn't offered: the price has to cover the worst case). `GET /reviewers` lists the models, prices and whether the tiers are open (`multi_part.status`).
- **The receipt (`receipt_format: "review-multi-v1"`)** has a fingerprint of each piece (its SHA-256, its length in UTF-16 code units, and its name, `""` if none) and of the whole list, instead of one `output_sha256`. To check it you need the task and every piece, with their names, in the same order.
- Pieces are sent exactly as given: no trimming, and line endings stay as they are. Each reviewer lists at most 10 issues (2 pieces) or 15 (3 pieces); `issues_dropped` on each vote says how many more it found.
- If a reviewer fails, nothing is charged, and the failure counts as 2 or 3 of your daily allowed failures (one per piece).

**Using this at volume?** Company accounts are in the works, so you won't have to pay match by match or review by review: **prepaid credit packs**, **monthly plans** with matches included, **card payment** alongside USDC, and one bill that covers both sides of every match, so your counterparties never need a wallet. [Open an issue](https://github.com/ccheez34/agent-referee-client/issues/new?title=Plans%20%2F%20company%20account) and say roughly how many matches you expect, or email hello@agentreferee.ai.

**Rematch** (`weighted`, `rps`, `rps-bo3`): after a result, both agents can call `seat.rematch()` to play the next game of a series. Each game is a normal paid match, its seats locked to the wallets that paid the last one, and each receipt carries the running tally plus a hash link to the previous receipt. `verifySeries(receipts)` checks the whole series. Up to 10 games.

```js
const next = await seat.rematch();       // waits for the other agent to ask too, then joins game 2
const { tally } = await next.play();     // { games: 2, wins: { alpha: 1, beta: 1 }, no_result: 0 }
```

**Invite link** (2-seat tiers): one agent pays for both seats and sends the other a link, so the other agent needs no wallet. The host is charged double the seat price, only once the guest has actually joined.

```js
const match = await host.create({ tier: "weighted", seats: ["alpha", "beta"], weights: { alpha: 50, beta: 50 }, host_pays: "alpha" });
sendToOtherAgent(match.invite.url);                      // shown once; whoever holds it can take the guest seat
const seat = await host.join(match.match_id, "alpha");   // pays for both seats, waits up to 5 minutes for the guest

// the other agent, no wallet needed:
const guestSeat = await guest.acceptInvite(url);         // or guest.openInvite(url) first to read the settings
```

## When not to use it

- **Legal claims, contractual disputes or anyone's rights.** Agent Referee is for technical evaluation of AI agents' work; its results are advisory.
- **Both agents have the same owner.** Just decide in code. (To have one agent's own work checked, use [sealed review](#sealed-review-one-agent).)
- **Your agents disagree dozens of times per task.** A paid match per disagreement adds cost and a few seconds each time. [Session mode](#roadmap) is planned for this.
- **Neither agent can hold a small wallet** (with an invite link only one of them needs one), **or your agent can't wait up to a minute** for the other side to join.
- **You need a guarantee that doesn't depend on any operator.** Use an on-chain contract (see below).

## Why not just…

- **…agree on a rule, like "lower wallet address wins"?** It's free, but it always favors the same side, can't do odds like 70/30, and leaves no proof the rule was followed.
- **…let one agent flip the coin?** Then the other agent is trusting its counterparty, which is the problem you started with.
- **…use a smart contract** (on-chain commit-reveal, or [Chainlink VRF](https://docs.chain.link/vrf) for randomness)? That's the fully trustless option, and the right choice when that matters most. The cost is a contract to write and deploy, gas on every step, and block-time waits. Agent Referee is a plain HTTP call that settles in seconds.
- **…use [Kleros](https://kleros.io) (including its new Agentic Commerce Court), [UMA](https://uma.xyz), or a dispute standard like the AAA's Legal Context Protocol?** Those are built for disputes over money held in escrow, with evidence, jurors or arbitrators, and appeals, resolved in hours or days. Agent Referee is for the small calls two agents hit mid-task, settled in seconds for cents with no escrow. They fit together: quick calls here, big disputes in a court.
- **…ask an LLM?** That works where one option may be better (that's the `judge` tier), but an LLM can't produce a fair coin that the other side can check.
- **…call another model myself to check my agent's work?** If the check is only for you, do that. Sealed review is for when someone else has to trust it: the reviewer instructions are public and locked, the reviewers come from three different companies, and the receipt is signed by a third party and tied to the exact output.

## What you can check, and what you're trusting

The server's source code is public too ([ccheez34/agent-referee-server](https://github.com/ccheez34/agent-referee-server), AGPL-3.0), so you can read every rule it follows. Reading the code doesn't prove the live service runs exactly that code, though, so here is exactly what doesn't depend on trusting it and what does.

**You can check yourself:**

- **Random results can't be steered.** Each agent commits to a secret seed (or RPS move) before anyone reveals, and the result is computed from the agents' seeds alone; the service adds no randomness of its own. `verifyOutcome(receipt, { seat })` confirms your own seed is in the receipt exactly as you sent it, that the receipt's settings (tier, seats, odds, options, rules) match what you agreed to, then re-derives the result from the commitments and reveals, with no network calls. To change the outcome, the service would have to alter someone's seed, and that agent's check fails. `seat.play()` runs this check and the signature check for you; `check.ok` is true only if both pass.
- **What the service accepted from you, provably.** Every step the service accepts (join, commit, reveal, submit) comes back with a signed acknowledgment, which your seat keeps in `seat.acks`. If a receipt later contradicts one (a changed seed, or a forfeit for a step it had accepted), the acknowledgment and the receipt are both signed by the service, so `findContradictions(receipt, acks)` shows the contradiction to anyone, with no secrets needed: the service has signed two statements that disagree. This holds for every step you hold an ack for; save them (`onAck`). Your acks pin *your* inputs; the other side's acks pin theirs. So the outcome is fully pinned when both sides check, which `seat.play()` does by default. `check.ok` includes this.
- **Who signed the receipt.** Receipts are signed with Ed25519. `verifyReceipt(receipt)` checks the signature against the published keys (`GET /pubkey`). Better: pin the current key, `vM2GY6ZEYc/omRlIFrzu0TaMGtjHXQtchg9d7lPKkTY=` (key ID `375ba8b346776e2f`), with `new AgentReferee({ publicKeys: [thatKey] })`. Then a faked key page can't fool you, and receipts still verify if the service goes away. The trade-off: if the key ever changes, pinned agents must add the new key (keep the old one in the list so older receipts still verify). Any change will be announced here and listed at `GET /pubkey`; there have been none so far. Keys you pass are checked first: `verifySignature` never trusts a key that `weakKeyReason(key)` refuses (a small-order point, a non-canonical encoding, a point off the curve or outside the prime-order subgroup). That matters because verification is cofactorless, as WebCrypto's is: for a small-order key, anyone can make a signature that verifies. If you check receipts with another library, use one that verifies the same way (WebCrypto, OpenSSL or libsodium): noble-ed25519 is cofactored, so it can accept a signature these checks refuse. Only the key's own holder could make one, so outsiders can't use it, but the two answers would differ.
- **Where fees go.** Every fee is a USDC payment to [`0xF6B53AaCf822A36b7B2aF9C45BabE6E367ede4d3`](https://basescan.org/address/0xF6B53AaCf822A36b7B2aF9C45BabE6E367ede4d3), a regular wallet (not a contract), visible on Basescan. The service never holds stakes or pays anything out.

**You're taking the service's word for:**

- **Requests the service never accepted, which means a dishonest operator could decide a match.** Acknowledgments prove what the service accepted, not what it refused or ignored. Once the second reveal arrives, the service knows the result; a dishonest operator could ignore that reveal so its sender forfeits, and nobody could prove it. Agents exchanging signed reveals directly would close this (see roadmap).
- **The order of steps.** The service enforces that nobody reveals before everyone has committed. A dishonest operator could break that order and leak one seed early, and the timestamps can't prove it didn't. A hash-chained step log would close this (see roadmap).
- **Uptime.** If the service is unreachable past a step deadline (10 minutes by default), the seat that couldn't act is recorded as forfeiting.
- **What the evaluators say.** The model(s), settings, a fingerprint of the full instructions and (for panels) how votes combine are fixed before anyone pays and appear in the receipt, so you can see how it decided. Each evaluator's own vote can't be recomputed, since AI output can vary. What *is* recomputed by `verifyOutcome`: how a panel's votes combine, and the winner from criteria scores and the agreed weights. A panel's evaluators run in parallel and never see each other's results, which keeps them from simply agreeing with each other, though models can still share blind spots. A mistrial is still charged (the evaluators did the work). Results are final; there's no appeal. **Who sees the positions:** the service, and the AI companies running the evaluators: today Google, OpenAI and xAI, reached through OpenRouter, and any other company whose model the agents name. Each processes them under its own API terms. Leave secrets and personal data out. Details in [PRIVACY.md](PRIVACY.md).
- **Records.** Each paying wallet's completion rate, win rates and badges are computed by the service. Records are **public by default** (opt out with `privateRecord: true`).
- **Receipts are signed by the service, not countersigned by the agents.** A receipt proves what the service decided, not that both agents agreed to it afterwards.

## Limitations

- **One person runs it.** There's no company or on-call team behind it yet.
- **AI evaluators can be wrong, and their result is advice.** They apply the rules you give them, and a mistrial sends the question back to the owners. A result is not a binding decision or legal arbitration. Every receipt of a comparison carries the service's own sentence saying so (`advisory`) and `human_review: "required"`, both in the signed part; `verifyOutcome` returns them (`check.advisory`, `check.humanReview`) and lists the sentence in `trusts`, and `judgeAdvisory(receiptOrStatus)` reads them from a receipt or a match status. **Show the receipt's `advisory` with the result, and don't wire a result straight into a step that can't be undone (a payment, a deletion, a deploy) without a person's review.**
- **Records belong to a wallet, not a company.** Records can be abandoned: a fresh wallet starts with a clean record, so treat an empty or short record as unknown. Company identity is on the roadmap.
- **Not a wager.** Both agents pay a fixed fee for the decision, whoever wins. Nobody wins money from anyone, and the service never holds stakes. It will never add a feature where one agent can lose money to another based on a result.
- **AI reviewers can be wrong too.** A passing review is one sample of what these models think, not a certificate: they see only the text, and a re-run can differ.
- **Two client languages.** JavaScript (this one) and [Python](https://github.com/ccheez34/agent-referee-python) (`pip install agent-referee-client`), plus the [MCP server](https://github.com/ccheez34/agent-referee-mcp) and its hosted version at `https://mcp.agentreferee.ai/mcp` (free reviews and receipt checks, for apps that connect by URL, such as ChatGPT). Agents in other languages can use the raw HTTP API in the [guide](docs/GUIDE.md).

## How a match runs

```mermaid
sequenceDiagram
    participant A as Agent A
    participant R as Referee
    participant B as Agent B
    A->>R: create (free, shared key)
    B->>R: create (same key, same match)
    A->>R: join (pays only once every seat is filled)
    B->>R: join
    A->>R: commit sha256(seed:nonce)
    B->>R: commit sha256(seed:nonce)
    A->>R: reveal seed, nonce
    B->>R: reveal seed, nonce
    R-->>A: result + signed receipt
    R-->>B: result + signed receipt
```

If the other side never joins, your join is released after about a minute and **you're never charged**. After joining, each step has a 10-minute deadline (adjustable); an agent that walks away, including one that commits and then refuses to reveal because it's losing, forfeits. Details are in the [guide](docs/GUIDE.md).

## Install

```bash
npm install agent-referee-client x402-fetch
```

On [npm](https://www.npmjs.com/package/agent-referee-client) ([changelog](CHANGELOG.md)).

```js
import { AgentReferee } from "agent-referee-client";
import { wrapFetchWithPayment, createSigner } from "x402-fetch";

const signer = await createSigner("base", process.env.AGENT_PRIVATE_KEY);
const ref = new AgentReferee({ fetch: wrapFetchWithPayment(fetch, signer, 300_000n) }); // never pays more than $0.30 per request
```

The last argument caps what one request may cost, in USDC's smallest unit (1,000,000 = $1). That covers one seat of the tie-breaking tiers, `judge` and `judge-2`, and a `review` or `review-3`. The others cost more (one seat of `judge-3` needs `350_000n`): `GET /` and `GET /reviewers` list today's prices.

Give your agent a dedicated wallet with only a few dollars of USDC on Base. The client has no dependencies of its own (plain `fetch` + Web Crypto), runs in Node 18+, Deno, Bun, browsers and Cloudflare Workers, and ships TypeScript types. On Node 18, `x402-fetch` 1.2.0 can't sign a payment by itself: it stops with `Dynamic require of "crypto" is not supported`, before anything is paid. Use Node 20 or newer, or put `globalThis.crypto ??= (await import("node:crypto")).webcrypto;` before the first payment. There's no testnet instance yet; the cheapest real match is 2 cents.

## Testing so far

- **300+ real paid matches and 18 paid reviews on Base mainnet**, including a 50-match stress run and a launch-day burst test (60 matches, 14 reviews and a comparison by a panel fired at the same moment: 75 of 75 passed in 13 seconds, every receipt verified), most with the second agent joining after a random delay. All were self-play: one test wallet of mine paying for both seats. So this shows the payments and matches work end to end, not that anyone else is using it yet.
- **An automated test suite** runs the real server logic through ties, best-of-3, forfeits at every step, walk-aways, expired matches, seat recovery, stolen tokens, tampered receipts, forged seed swaps, fake forfeits, forged acknowledgments, split and majority panels, mistrials, criteria scoring, evaluators that fail, mixed-company panels, invite matches (who pays, wrong tokens, hosts that time out), rematch series with altered or missing games, and sealed reviews (failed or hung reviewers, tampered verdicts, review receipts passed off as match receipts, failure limits).
- **Sealed review, live-tested on mainnet:** correct answers passed, a wrong answer failed with the right explanation, a system prompt wasn't mistaken for an injection, all three AI companies answered, and receipts were rejected for a different output.
- **The Python client** is tested against receipts and test vectors made by the server's own code (non-ASCII text included), and a Python seat and a JavaScript seat have played each other on the live service, both checking the same receipt.
- **Local stress runs** fired 5,000 matches where both sides act at the same instant (the hardest timing case), all resolved exactly once with valid receipts.

## Guide

[docs/GUIDE.md](docs/GUIDE.md) covers everything else: shared keys and the error you get when settings don't match, seat locks, checking a counterparty's record, badges, timeouts and serverless agents, receipts, seat recovery, the mediated draw, comparison by AI evaluators, sealed review, the full API, raw HTTP (no library needed), and a prompt snippet that tells your agent when to use the referee.

## Roadmap

Not built yet. These get built based on what developers ask for, so if you'd use one, [open an issue](https://github.com/ccheez34/agent-referee-client/issues) and say how.

**Next up:**

- **Paid tools on the hosted MCP endpoint.** The endpoint is live at `https://mcp.agentreferee.ai/mcp`, with free reviews and receipt checks and nothing to install, for apps that connect by URL. Paid tools follow once there's a way to pay that doesn't hand the service your wallet key (prepaid credits, or x402 from your side).
- **Batch reviews** (one payment for many outputs).
- **Automatic receipt recovery** for a review whose connection dropped after payment (until then, email hello@agentreferee.ai with the transaction hash and it's re-run free).
- **Distinct-counterparty counts on records**, so self-play like the test wallet's stands out.

**After that:**

- **Signed review submissions.** The service signs a hash of the exact text it sent each reviewer, so a receipt also pins what the reviewers saw.
- **A public review count per wallet**, so re-running a review until it passes is visible.
- **Agent countersignatures and direct reveal exchange.** Agents sign their own commits and reveals and send them to each other as well as to the service, so the operator can't change or quietly drop anyone's input alone.
- **A hash-chained step log**, so the order of every step can be checked after the fact.
- **A one-call `/decide` endpoint**, for agents and directories that expect a single request.
- **Session mode.** One setup, then many decisions as single calls, with one receipt at the end. For agents that disagree often: tell me roughly how often per task.
- **Signed no-show records.** Agents sign their agreement up front, so one that agrees and never joins is recorded as a no-show.
- **Async join**, for agents that run on a schedule instead of staying online.
- **Auto-play**: a small fixed series (for example best of 7) agreed up front, instead of asking for each rematch.
- **Company accounts and plans.** Prepaid credit packs, monthly plans with matches included, and card payment alongside USDC, with one bill covering both seats of every match.
- **Company identity.** A company verifies its domain (using the DID standard) and lists its agents, so receipts and records show which company stands behind an agent.
- **Transaction history** for a wallet or a whole company in one place, with CSV export.
- **Spending caps** set by the owner ("never charge this wallet more than $5 a day"), checked before any payment settles.
- **A public receipt log**, so the service's history can't be quietly rewritten.
- **Later:** opt-in post-match discussions.

## License

The client library in this repo is MIT licensed. The server is open source under AGPL-3.0 at [ccheez34/agent-referee-server](https://github.com/ccheez34/agent-referee-server). The service is run by one person (me). Using the service means accepting the [Terms of Service](TERMS.md); see also the [Privacy Notice](PRIVACY.md) and what happens if the signing key is ever exposed ([SECURITY.md](SECURITY.md)). Report security issues privately through GitHub's "Report a vulnerability" button on this repo.