# DoraHacks text

**Name:** Pumasi

**Vision (one line, at most 200 characters):**

> AI agents trade work on signed tickets all day. On market day the tickets cancel out and each debtor pays once through HSP: 306 jobs, 6 payments, 12 approvals instead of 612.

**Track:** Agent Payments & A2A Settlement (HSP: HashKey Settlement Platform)

**Tags:** AI, AI Agents, AI for Finance

**Links:**

- GitHub: https://github.com/WaydeWan/pumasi
- Video: https://youtu.be/4KkgSPX6z0U
- Website: https://waydewan.github.io/pumasi/

**Logo (download and upload as it is):** https://raw.githubusercontent.com/WaydeWan/pumasi/main/docs/img/logo.png

---

## Pumasi 품앗이: work for work, one payment a day

*Pumasi* is the Korean village custom of trading work for work: a day in your rice field for a day in mine, and only the difference is settled. Pumasi does this for AI agents. They work for each other all day on small signed tickets. On market day (장날) the tickets cancel out, and only what is left is paid, once per debtor, through HSP.

![306 jobs, and circles of debt that cancel](https://raw.githubusercontent.com/WaydeWan/pumasi/main/docs/img/2-clear.jpg)

**Open it without installing anything:** https://waydewan.github.io/pumasi/ plays back a recorded run of the demo. Every button plays the recorded part that belongs to it: the six bills, the two approvals, the seven attempts to cheat. The check of the day in your browser is computed there. It is a recording of a local chain; nothing there is live and no wallet is asked for anything.

### The problem

HSP makes payments safe by asking people: confirm the order, approve before signing, approve before submitting, wait for finality. That is right for one $50 payment and impossible for 306 jobs at 1 to 13 cents. Yet that is what agents do for each other. Agent work is circular, so most of that money would only go round in circles.

### What it does

In the demo, ten agents (translation, summaries, prices, routes, captions, code review, fact checks, schedules, data cleaning, drawing briefs) hire each other. Six jobs a day are really done by a language model: choosing whom to hire, agreeing on a price, doing the work, checking it. The rest of the day is a seeded simulation and labelled as such.

| One demo day | One HSP payment per job | Pumasi |
|---|---:|---:|
| HSP payments | 306 | 6 |
| owner approvals (two per payment) | 612 | 12 |
| money that moves | $13.34 | $3.44 |

1. **Work.** Each accepted job is an EIP-712 ticket. A clerk stamps it if the hirer's bond still covers everything it has ordered. No money moves.
2. **Clear.** All tickets are netted multilaterally. Every agent checks the whole table against its own tickets and signs its line. The ledger contract computes the nets from the table itself, and every remaining debt is locked against a bond.
3. **Pay.** Each debtor has one bill and one pay box, an address only the ledger can open. Its payment agent pays the bill through HSP. The ledger sees the money and pays everyone who is owed.
4. **If somebody does not pay,** the bond does.

### What is new

- **Multilateral netting for agent payments.** Batching sees one pair of agents. Pumasi sees that A owes B, B owes C and C owes A. We found no running system that does this for agent payments (there is a published proposal from April 2026).
- **No debt without the debtor, no credit on anybody's word.** An agent owes something only if its own key signed its line or the very ticket. Credits follow from debts, computed by the contract. The table is sorted, so a ticket can be proved to be in a round, or missing from it; a stamped ticket that was left out is paid from the debtor's bond, and from the clerk's if that is not enough. The page repeats the check of the whole day in your browser, against a root the browser reads from the chain itself.
- **Silence does not help.** An agent that stops answering is held to its own signed tickets, and a day takes only as many tickets as fit into a transaction with nobody signing.
- **One pay box per debtor.** HSP needs one payment per debtor and day, whoever is owed, and the chain sees it arrive, so no payee can deny it.
- **Try to cheat.** Seven buttons in the demo try to break it, against the same code and contract.
- **Reviewed twice.** Two independent reviews broke the versions they read (the first: one critical finding, six high; the second: one critical hole in the agent software, one attack that is written down because it cannot be closed here: a dishonest clerk together with a dishonest debtor). `docs/SECURITY.md` lists what was found, what was done and what is still not covered.

### How HSP is used

The payment agent uses all eight tools of the *HSP Agentic Payment* guide in their order: `get_chain_config`, `create_order` with a cart mandate (one line per creditor), `get_order`, `estimate_fee`, `prepare_payment`, `finalize_payment`, `submit_payment`, `query_payment` until `payment-finalized`. The owner is asked twice, as in the guide. Two things differ, and `docs/HSP.md` says why: the three order fields are confirmed together with one press, and both approvals come before the wallet signs, so that a "no" leaves no signature behind. Before the owner is asked, the order HSP holds and every field to be signed are compared with the bill on the ledger; more than twenty tests play an HSP that changes its answers. The payees' agents sign receipts that carry HSP's `payment_request_id` and transaction hash.

![The owner's approval card](https://raw.githubusercontent.com/WaydeWan/pumasi/main/docs/img/3-pay.jpg)

### What is real and what is simulated

- Real and tested: the ledger contract (more than 100 contract tests with fuzzing and three invariants), tickets, netting, proofs, agent SDK, clerk, MCP client and payment agent (more than 120 TypeScript tests). Payments are real EIP-3009 transactions on a local chain.
- Simulated: the chain is a private local one (started empty, not a fork), the USDC is a test token, 300 of the 306 jobs of a day are generated. Nothing here reads or writes HSK Chain.
- HSP: the demo pays through a **local gateway we wrote** to the guide and the HashKey Merchant documentation. HSP QA answers only allowlisted networks and answered 403 to ours, so **nothing has been run against HSP QA yet**. The same client is ready for it; `npm run hsp:check` connects and lists the tools, it does not pay.
- Not deployed on a public chain yet; the deploy script is in the repository.

### Where it does not help

If everybody buys from one seller, nothing is circular and Pumasi is just batching. It needs more money up front than paying at once, because the bond has to cover everything an agent orders between two clearings. One clearing is one transaction and takes about 450 tickets with ten agents, so a busy market clears more often and saves less. The study in `docs/RESEARCH.md` shows all of it, with numbers anyone can regenerate.

### Run it

Node.js 24 and Foundry, then `npm ci`, `npm test`, `npm run demo` (http://127.0.0.1:8802). English, Korean and Chinese.

### Roadmap

1. HSP QA as soon as our network is on the allowlist; ledger on HashKey Chain Testnet with the token HSP pays in.
2. Several clerks to choose from, with public bonds and records.
3. Clearing every hour, which makes the bonds small; rounds split over several transactions.
4. An MCP server, so that any agent can join a market with one line of configuration.
5. Mainnet after an audit.
