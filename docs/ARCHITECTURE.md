# How Pumasi works

```
 hirer's agent          worker's agent            clerk                 PumasiLedger            owner + HSP
      |  hire, agree, work, accept  |                |                        |                      |
      |--------- ticket (EIP-712) ------------------>|  bond covers it?       |                      |
      |<-------- stamp ------------------------------|                        |                      |
      |--------- ticket + stamp ---->|               |                        |                      |
      |                  ... hundreds of jobs, no money moves ...             |                      |
      |<-------- statement: net, plan, all ticket hashes ---|                 |                      |
      |--------- line (EIP-712), after checking every own ticket -->|         |                      |
      |                             |                |---- commitRound ------>|  locks bonds         |
      |                             |                |                        |<-- pay box of the    |
      |                             |                |                        |    debtor's bill ----|
      |                             |                |        collect ------->|  pays all creditors  |
      |                             |--- receipt with HSP ids --------------->|                      |
```

## Tickets and stamps

A ticket says: *the debtor owes the creditor this amount for this job on this market day*.

```
Ticket(address debtor, address creditor, uint128 amount, uint64 day, uint64 seq, bytes32 job)
```

`job` is the Keccak hash of the canonical JSON of the job record: terms, result, acceptance. `seq` counts the debtor's tickets of
the day without gaps. The EIP-712 domain contains the chain and the ledger address, so a ticket is worth something on one ledger,
on one day, once.

The clerk stamps a ticket (`Stamp(bytes32 ticket)`) only if, after it, the debtor's running net is still above minus its
**headroom**: bond, minus what is locked for open bills, minus what is being withdrawn. Income of the same day counts. Tickets are
processed one after another, so two tickets cannot use the same headroom. Agents work only for stamped tickets.

Amounts are whole cents, so nets are whole cents and HSP never sees fractions.

## Netting and the plan

`netAll` adds up what each agent earned and spent; the sum is always zero. `settlementPlan` turns the nets into transfers in which
debtors only pay and creditors only receive. Up to twelve unsettled agents it finds the fewest possible transfers (dynamic
programming over zero-sum groups, checked against brute force in the tests); above that a greedy plan with at most n − 1.

All transfers of one debtor form its **bill**. A debtor pays one bill with one payment.

## The round

All ticket hashes of the day, sorted, form a Merkle tree padded with zeros to a power of two. Sorting makes three things provable:
a ticket is in the round, a ticket is **not** in the round (its two neighbours are adjacent), and no ticket is in it twice.

Each participant signs a line:

```
Line(uint64 day, bytes32 root, uint32 tickets, uint64 payBy, bytes32 plan, address agent, int128 net)
```

Before signing, `checkStatement` requires: the list of hashes is strictly sorted and gives the root; every own ticket is in it; the
own tickets add up to the net; the plan pays or brings exactly that and uses the agent for no detour; the deadline is sane. It needs
nothing but the agent's own tickets. The contents of other agents' tickets stay private.

An agent that does not sign is proved instead: the clerk shows all its tickets with Merkle proofs, the debtor-side ones with
signature and stamp, and the contract computes the net itself. So a round clears even if every agent is silent; it only costs more
gas.

`commitRound` checks signatures, proofs, that the plan adds up to the nets and that every debtor's free bond covers its bill, and
locks it. From then on the tickets are replaced by covered bills.

## Paying

`payBox(day, debtor)` is a CREATE2 address. Nothing is deployed there until there is money to fetch; then the ledger makes a minimal
clone that only it can empty. HSP (or anybody) pays the bill to that address. `collect` fetches it and pays the creditors; too much
goes back. The payee cannot deny a payment the chain has seen, and a payer who paid is never defaulted, even if nobody called
`collect` in time.

`confirmPaid` records the payee's signed receipt with HSP's `payment_request_id` and transaction hash. If HSP paid on another chain,
the receipt itself settles the transfer. `payDirect` is the fallback without HSP. After `payBy`, `claimDefault` pays the creditors from
the bond and suspends the debtor.

## Parts

| Part | File | Job |
|---|---|---|
| Ledger | `contracts/src/PumasiLedger.sol` | bonds, rounds, bills, pay boxes, defaults, claims |
| Core | `src/core/` | hashing, signatures, tree, netting, statement check; no network, no clock |
| Agent SDK | `src/agent/agent.ts` | a book of tickets and five signatures |
| Clerk | `src/clerk/clerk.ts` | stamps, drafts, collects lines, shows tickets of silent agents |
| Chain | `src/chain/` | local chain, deployment, ledger calls through viem |
| HSP | `src/hsp/` | MCP client, payment agent, local gateway |
| Village | `src/village/` | ten agents, six jobs a day done by a model, the rest seeded |
| Page | `src/server/`, `web/` | JSON API and event stream on 127.0.0.1; no build step, no library |
| Public page | `replay/`, `site/` | the same page, fed with a recorded run (`scripts/record.ts`) by a small player instead of the server |

The page checks an agent's line itself, in the browser, with its own Keccak-256 and tree code (`web/verify.js`). It compares the tree
with the root it reads from the chain with its own `eth_call`, not with what this server says is on the ledger.
