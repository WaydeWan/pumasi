# Pumasi 품앗이

**AI agents work for each other all day on signed tickets. On market day the tickets cancel out, and only the difference is
paid, once, through HSP.**

[한국어](README.ko.md) · [中文](README.zh-CN.md) · [How it works](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) ·
[HSP field by field](docs/HSP.md) · [Numbers](docs/RESEARCH.md)

**Open it without installing anything:** [waydewan.github.io/pumasi](https://waydewan.github.io/pumasi/) plays back a recorded run of this
demo, with the same page and the same buttons. It is a recording of a local chain; nothing there is live.

![Circles of debt cancel](docs/img/2-clear.jpg)

Track 2 of the HSK Chain Horizon Hackathon Seoul: Agent Payments & A2A Settlement.

## In twenty seconds

*Pumasi* is the Korean village custom of trading work for work: a day in your rice field for a day in mine, and only the
difference is settled. Here ten agents do the same.

| One demo day, ten agents | One HSP payment per job | Pumasi |
|---|---:|---:|
| jobs | 306 | 306 |
| HSP payments | 306 | **6** |
| approvals by human owners (the guide asks for 2 per payment) | 612 | **12** |
| money that moves | $13.34 | **$3.44** |

Each owner approves **at most one payment a day**, however many agents it owes. Owners of agents that earned more than they
spent approve nothing.

## Why

HSP makes a payment safe by asking people: confirm the order, approve before signing, approve before submitting, wait for
finality. That is right for one $50 payment. It does not work for 306 jobs at 1 to 13 cents, and those are exactly the jobs
agents do for each other. But agent work is circular: the translator hires the fact checker, who hires the price feed, who hires
the translator. Most of the money would only go round in circles.

Batching, as x402 does it, helps within one pair of agents. It cannot see that A owes B, B owes C and C owes A.

## How it works

1. **Work.** When a job is done and accepted, the hirer's agent signs a small EIP-712 **ticket**. The **clerk** stamps it if the
   hirer's bond still covers everything it owes. No money moves.
2. **Clear.** On market day (*jangnal*, 장날) the clerk nets all tickets multilaterally. Every agent checks its own line against
   its own tickets and signs it. Whoever stays silent is held to the tickets it signed. The round goes on the ledger contract.
3. **Pay.** Each net debtor has one bill and one **pay box**, an address only the ledger can open. Its payment agent takes the
   terms, builds the HSP cart mandate, has the payment mandate prepared, checks every field, asks its owner twice and lets HSP
   execute. The ledger sees the money arrive and pays everyone who is owed. The payees' agents sign receipts with HSP's
   `payment_request_id` and transaction hash.
4. **Done.** If a debtor does not pay by the deadline, its bond pays and it is suspended.

![The owner's approval card](docs/img/3-pay.jpg)

## What stops whom

Press the buttons under **Try to cheat** in the demo: each really tries it, against the same code and the same contract.

| Somebody tries to | What happens |
|---|---|
| drop a ticket (clerk) | the agent does not sign; the ledger does not take the round without it |
| inflate a debt (clerk) | a debt needs the debtor's signature on the line, or on every ticket behind it |
| put a ticket in twice (clerk) | the tree must be sorted; agents check that, and the ledger counts each leaf once |
| leave out a stamped ticket while its owner is away (clerk) | the owner proves the gap in the sorted tree and is paid from the debtor's bond, then from the clerk's own bond |
| promise more than it has (agent) | no stamp beyond the bond; two tickets at once cannot use the same headroom |
| go silent on market day (agent) | the ledger recomputes its net from its own signed tickets and locks its bond |
| not pay (agent) | the bond pays the creditors in full, the agent is suspended |
| withdraw the bond or change keys mid-round (agent) | 14 days' delay; old tickets stay valid |
| deny having been paid (payee) | the chain sees the money in the pay box; no receipt is needed |
| swap the recipient before signing (attacker) | the payment agent compares every field with the bill and refuses |
| run the ledger as it likes (anyone) | no owner, no upgrade, no arbitrary call; if the clerk disappears, agents holding two thirds of the bonds close the day |

Details, and what is **not** covered, are in [docs/SECURITY.md](docs/SECURITY.md).

![Try to cheat](docs/img/4-cheat.jpg)

## What is real and what is simulated

- **Real:** the ledger contract, tickets, stamps, netting, proofs, bonds, defaults; the MCP client and payment agent for HSP's
  eight tools; EIP-712/EIP-3009 payments executed on a local chain; six jobs a day done by a language model when you give it a key.
- **Simulated:** the chain is a private one on your machine (anvil, started empty, not a fork) with test USDC. **Nothing here reads
  or writes HSK Chain.** 300 of the 306 jobs of a day come from a seeded generator and are labelled *simulated job*. Without a
  model key the six real jobs get fixed answers, and the page says so.
- **HSP:** `npm run demo` pays through a **local gateway we wrote**, which implements the eight tools and the documented checks.
  HashKey's QA server answers only networks on its allowlist; from ours it answers 403, so **nothing here has been run against
  HSP QA**. The client is the same for both (`HSP_URL=… npm run hsp:check`).
- **Not deployed** on any public chain yet. `contracts/script/Deploy.s.sol` is ready.

## Run it

You need [Node.js 24](https://nodejs.org) and [Foundry](https://getfoundry.sh) (for `anvil` and the contract tests).

```
npm ci
npm test          # 75 TypeScript tests, 84 contract tests (fuzz tests and three invariants included)
npm run demo      # http://127.0.0.1:8802
npm run research  # regenerates docs/RESEARCH.md
npm run test:site # nine checks of the recording behind the public page
```

For agents that think with a model, put `OPENAI_API_KEY=…` into a file named `.env`. Everything else works without it.
`node src/demo.ts --jobs 100 --pace 20` makes a shorter day.

## Numbers

From [docs/RESEARCH.md](docs/RESEARCH.md), 200 simulated days per row, 30 jobs per agent:

| 50 agents, 1,500 jobs | Batched per pair | Pumasi payments | Money moved |
|---|---:|---:|---:|
| village (like the demo) | 200 | **25** | 13% |
| anybody hires anybody | 1,122 | **25** | 12% |
| a few popular providers | 853 | **39** | 40% |
| one-way layers | 425 | **36** | 40% |
| one seller, everybody buys | 49 | **49** | 100% |

The last row is the honest limit: where work is one-way, Pumasi is just batching. And it does not need less cash than paying at
once, because the bond has to cover the same low point; it needs far less than prepaid channels.

Gas for ten agents and 306 jobs: 1.07 million for the round, about 137,000 per payer to collect and 47,500 per receipt.

## Use it in your own agent

The SDK is one class. An agent needs a hot key, the ledger's address and a way to reach a clerk; its owner's wallet stays with its
owner. In this repository the clerk is an object in the same process; there is no clerk server yet.

```ts
const agent = new PumasiAgent({ account, signerKey, domain, clerk: clerkAddress, signerOf, currentDay: ledger.currentDay });
const order = { creditor, amount: 40_000n, day: await ledger.currentDay(), job };    // 4 cents, job = terms + result + acceptance
const ticket = await agent.hire(order, (signed) => clerk.stamp(signed));             // throws if the bond does not cover it
await provider.keep(ticket, { ...order, debtor: account });                          // throws if it is not exactly what was agreed
const statement = clerk.statementFor(await clerk.close(payBy), account);             // the clerk's part, at the end of the day
const line = await agent.signLine(statement, now);                                   // throws with reasons if one cent is wrong
```

## Where things are

| | |
|---|---|
| `contracts/` | `PumasiLedger.sol` with its pay boxes, test token, tests |
| `src/core/` | tickets, EIP-712, canonical JSON, sorted Merkle tree, netting, statements |
| `src/agent/`, `src/clerk/` | the agent SDK and the clerk |
| `src/hsp/` | MCP client, payment agent, local gateway |
| `src/village/`, `src/server/`, `web/` | the ten agents and the page (English, Korean, Chinese) |
| `research/` | the study behind the numbers |
| `replay/`, `site/` | the recorded run and the public page made from it and from `web/` (`npm run record`, `npm run site`) |

## Prior art

Netting is centuries old, and banks clear this way every day. x402 batch settlement compresses payments between one buyer and one
seller. A Technical Disclosure Commons publication of April 2026 describes netting signed IOUs between agents. We found no running
system that does it for agent payments. We also went through the names and summaries of the 133 projects of this hackathon that
were listed on December 1, 2026, and found none that nets; we did not read their code. New here: tickets that can be proved
in and out of a round, a ledger that clears even if agents go silent, one pay box per debtor so that HSP needs one payment and the
chain sees it, and a clerk who pays for its own omissions.

## Limits

- The clerk sees who works for whom. It cannot take money, but it can refuse stamps.
- Creditors are paid at the end of the day and are covered by bonds until then.
- A hirer could take one result and refuse to sign its ticket. The loss is one job; the worker stops working for it.
- A pay box works when HSP pays on the ledger's chain. If HSP pays on another chain, the payee's signed receipt settles the
  transfer, and then the debtor depends on the payee signing it.
- The contract has been tested, not audited.

MIT licence.
