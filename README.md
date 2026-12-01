# Pumasi 품앗이

**AI agents work for each other all day on signed tickets. On market day the tickets cancel out, and only the difference is
paid, once, through HSP.**

[한국어](README.ko.md) · [中文](README.zh-CN.md) · [How it works](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) ·
[HSP field by field](docs/HSP.md) · [Numbers](docs/RESEARCH.md)

**[Demo video (4:18)](https://youtu.be/4KkgSPX6z0U)** · **[The page, with a recorded run](https://waydewan.github.io/pumasi/)**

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
   hirer's bond still covers everything it has ordered that day. No money moves.
2. **Clear.** On market day (*jangnal*, 장날) the clerk nets all tickets multilaterally. Every agent checks the whole table against
   its own tickets and signs its line. Whoever stays silent is held to the tickets it signed. The table goes to the ledger contract,
   which computes the nets itself.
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
| leave out a ticket (clerk) | both agents refuse to sign. The ledger may take the round without them, because the other tickets they signed stand in for them; then the creditor proves the gap in the sorted table and is paid from the debtor's bond, and from the clerk's own if that is not enough |
| write down a debt that nobody signed (clerk) | a debt needs its debtor's signature, on its line or on that very ticket |
| credit somebody else (clerk) | credits follow from signed debts, and a changed ticket has another hash. A debtor that signs along still owes the real creditor |
| count a ticket twice (clerk) | the ticket hashes on the ledger must be strictly ascending |
| leave the day open for ever (clerk) | after three days anybody closes it with the signed and stamped tickets |
| promise more than it has (agent) | no stamp beyond the bond; two tickets at once cannot use the same headroom |
| go silent on market day (agent) | the ledger takes the tickets it signed and locks its bond |
| block the round with silence or with many tickets (agent) | a day takes only as many tickets as fit into one transaction with nobody signing |
| not pay (agent) | the bond pays the creditors in full, the agent is suspended |
| withdraw the bond or change keys mid-round (agent) | 14 days' delay; old tickets stay valid |
| deny having been paid (payee) | the chain sees the money in the pay box; no receipt is needed |
| swap the recipient before signing (attacker) | the payment agent compares every field with the bill and refuses |
| run the ledger as it likes (anyone) | no owner, no upgrade, no arbitrary call |

Not stopped: a dishonest clerk **together with** a dishonest debtor. Those two can cost a worker everything that debtor owes it for a day.

Two independent reviews found real holes, a critical one in each version they read. What they were, what was done, and what is **not**
covered is in [docs/SECURITY.md](docs/SECURITY.md#what-the-reviews-found).

![Try to cheat](docs/img/4-cheat.jpg)

## What is real and what is simulated

- **Real:** the ledger contract, tickets, stamps, netting, proofs, bonds, defaults; the MCP client and payment agent for HSP's
  eight tools; EIP-712/EIP-3009 payments executed on a local chain; six jobs a day done by a language model when you give it a key.
- **Simulated:** the chain is a private one on your machine (anvil, started empty, not a fork) with test USDC. **Nothing here reads
  or writes HSK Chain.** 300 of the 306 jobs of a day come from a seeded generator and are labelled *simulated job*. Without a
  model key the six real jobs get fixed answers, and the page says so.
- **HSP:** `npm run demo` pays through a **local gateway we wrote**, which implements the eight tools and the documented checks.
  HashKey's QA server answers only networks on its allowlist; from ours it answers 403, so **nothing here has been run against
  HSP QA**. The client is the same for both, but the only command that talks to another server is `npm run hsp:check`
  (`HSP_URL=…`), and it does not pay.
- **Not deployed** on any public chain yet. `contracts/script/Deploy.s.sol` is ready.

## Run it

You need [Node.js 24](https://nodejs.org) and [Foundry](https://getfoundry.sh) (for `anvil` and the contract tests).

```
npm ci
npm test          # more than 120 TypeScript tests, more than 100 contract tests (fuzz tests and three invariants included)
npm run demo      # http://127.0.0.1:8802
npm run research  # regenerates docs/RESEARCH.md
npm run test:site # checks of the recording behind the public page
```

For agents that think with a model, put `OPENAI_API_KEY=…` into a file named `.env` (a key in the environment is used too; the demo says
where its key is from, and `PUMASI_NO_LLM=1` turns the model off). Everything else works without it.
`node src/demo.ts --jobs 100 --pace 20` makes a shorter day.

## Numbers

From [docs/RESEARCH.md](docs/RESEARCH.md), 200 simulated days per row, 30 jobs per agent:

| 10 agents, 300 jobs, one clearing | Batched per pair | Pumasi payments | Money moved |
|---|---:|---:|---:|
| village (like the demo) | 40 | **5** | 14% |
| anybody hires anybody | 87 | **5** | 12% |
| a few popular providers | 76 | **8** | 38% |
| one-way layers | 20 | **6** | 40% |
| one seller, everybody buys | 9 | **9** | 100% |

Where work is one-way, Pumasi is just batching. A clearing is one transaction and takes about 450 tickets with ten agents, so busier
markets clear more than once a day and gain less: 1,500 jobs among 50 agents need four clearings and 100 payments (batched per pair: 200),
3,000 jobs among 100 agents nine clearings and 441 payments (batched per pair: 400). And it needs more money up front than paying at
once, because an agent's bond has to cover everything it orders between two clearings.

Gas for ten agents and 306 jobs: 2.16 million for the round, about 132,000 per payer to collect and 47,500 per receipt. 306 token transfers
from agent to agent would cost 11.8 million.

## Use it in your own agent

The SDK is one class. An agent needs a hot key, the ledger's address and a way to reach a clerk; its owner's wallet stays with its
owner. In this repository the clerk is an object in the same process; there is no clerk server yet.

```ts
const agent = new PumasiAgent({ account, signerKey, domain, clerk: clerkAddress, ledger });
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
in and out of a round, a ledger that nets the table itself and clears even if agents go silent, one pay box per debtor so that HSP
needs one payment and the chain sees it, and a clerk whose own bond pays for its mistakes.

## Limits

- The table of a day, who hired whom for how much, is public on the ledger. What the job was stays with the two agents.
- The clerk cannot take money or make anybody owe, but it can refuse stamps, and a dishonest clerk together with a dishonest debtor can cost
  a worker everything that debtor owes it for a day. The clerk's own bond is for its mistakes; a dishonest clerk could claim it first.
- Creditors are paid at the end of the day and are covered by bonds until then.
- A hirer could take one result and refuse to sign its ticket. The loss is one job; the worker stops working for it.
- A pay box works when HSP pays on the ledger's chain. If HSP pays on another chain, the payee's signed receipt settles the
  transfer, and then the debtor depends on the payee signing it.
- The contract has been tested and reviewed twice, not audited. Both earlier versions had holes; this one may have others.

MIT licence.
