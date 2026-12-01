# How Pumasi works

```
 hirer's agent          worker's agent            clerk                 PumasiLedger            owner + HSP
      |  hire, agree, work, accept  |                |                        |                      |
      |--------- ticket (EIP-712) ------------------>|  bond covers it?       |                      |
      |<-------- stamp ------------------------------|                        |                      |
      |--------- ticket + stamp ---->|               |                        |                      |
      |                  ... hundreds of jobs, no money moves ...             |                      |
      |<-------- statement: the table, own tickets, net, plan ---|            |                      |
      |--------- line (EIP-712), after checking every row ------->|           |                      |
      |                             |                |---- commitRound ------>|  nets the table,     |
      |                             |                |                        |  locks bonds         |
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

`job` is the Keccak hash of the canonical JSON of the job record: terms, result, acceptance. `seq` counts the tickets the debtor signed
that day. The EIP-712 domain contains the chain and the ledger address, so a ticket is worth something on one ledger, on one day, once.

The clerk stamps a ticket (`Stamp(bytes32 ticket)`) only if the debtor's **headroom** covers everything it has ordered that day, this
ticket included. Headroom is the bond, minus what is locked for open bills, minus what is being withdrawn. Income of the same day does
not count: until the round is on the ledger nobody knows which tickets will cancel. Tickets are processed one after another, so two
tickets cannot use the same headroom, and the same ticket again gets the same stamp. A refusal is signed too (`Refusal`), and it uses the
ticket's number up. Agents work only for stamped tickets, and a provider keeps one only if it says exactly what was agreed, for the day the
ledger has open, and is told whether the debtor's headroom on the ledger covers everything that debtor owes it.

Amounts are whole cents, so nets are whole cents and HSP never sees fractions.

## Netting and the plan

`netAll` adds up what each agent earned and spent; the sum is always zero. `settlementPlan` turns the nets into transfers in which
debtors only pay and creditors only receive. Up to twelve unsettled agents it finds the fewest possible transfers (dynamic
programming over zero-sum groups, checked against brute force in the tests); above that a greedy plan with at most n − 1.

All transfers of one debtor form its **bill**. A debtor pays one bill with one payment.

## The round

The clerk closes the day: from here on it stamps nothing. All tickets of the day form a table, sorted by their hash:

| ticket hash | debtor | creditor | amount |
|---|---|---|---|

The whole table is in the transaction. The ledger checks that the hashes are strictly ascending, adds up the nets itself and computes the
root of a Merkle tree whose leaves are the rows, padded with zeros to a power of two. Sorting makes three things provable later: a ticket is
in the round, a ticket is **not** in the round (its two neighbours are adjacent), and no ticket is in it twice.

Every debt in the table is vouched for by its debtor, in one of two ways. It signs its line,

```
Line(uint64 day, bytes32 root, uint32 tickets, uint64 payBy, bytes32 plan, address agent, int128 net)
```

or, if it does not, the clerk shows each of its tickets: the two missing fields, the debtor's signature and the stamp (192 bytes), and the
ledger checks that the ticket has the hash of its row. Credits need no signature at all. They follow from the debts, so nobody can be
credited on anybody else's word. A round clears even if every agent is silent; it only costs more.

Before an agent signs, `checkStatement` requires: the day is the one the ledger has open; the table is strictly sorted and gives the root;
every own ticket is in it as it was signed; there is no debt of the agent that it did not sign; the net is what the table adds up to; the plan
pays or brings everybody exactly its net; the deadline is sane. The statement brings the agent's own tickets along, so one whose delivery
was lost is no reason to refuse, and neither is a credit it did not know.

`commitRound` also checks that every debtor's free bond covers its bill, and locks it. From then on the tickets are replaced by covered bills.

A ticket the round did not count is not lost: `claimOmitted` takes the gap (or the row that has its hash but says something else) and pays the
creditor from the debtor's free bond and, if the clerk committed the round, from the clerk's bond. If the clerk does not commit for three
days, anybody can, with shown tickets only (`roundOfTickets`).

## Paying

`payBox(day, debtor)` is a CREATE2 address. Nothing is deployed there until there is money to fetch; then the ledger makes a minimal
clone that only it can empty. HSP (or anybody) pays the bill to that address. `collect` fetches it and pays the creditors; too much
goes back. The payee cannot deny a payment the chain has seen, and a payer whose money is in the box is not defaulted, even if
nobody called `collect` in time (unless the token blocks the box).

`confirmPaid` records the payee's signed receipt with HSP's `payment_request_id` and transaction hash. If HSP paid on another chain,
the receipt itself settles the transfer. `payDirect` is the fallback without HSP. After `payBy`, `claimDefault` pays the creditors from
the bond and suspends the debtor for at least seven days. `payBy` is at least a day after the round.

## Parts

| Part | File | Job |
|---|---|---|
| Ledger | `contracts/src/PumasiLedger.sol` | bonds, rounds, bills, pay boxes, defaults, claims |
| Core | `src/core/` | hashing, signatures, tree, netting, statement check; no network, no clock |
| Agent SDK | `src/agent/agent.ts` | a book of tickets and five signatures |
| Clerk | `src/clerk/clerk.ts` | stamps, closes the day, collects lines, shows tickets of silent agents |
| Chain | `src/chain/` | local chain, deployment, ledger calls through viem |
| HSP | `src/hsp/` | MCP client, payment agent, local gateway |
| Village | `src/village/` | ten agents, six jobs a day done by a model, the rest seeded |
| Page | `src/server/`, `web/` | JSON API and event stream on 127.0.0.1; no build step, no library |
| Public page | `replay/`, `site/` | the same page, fed with a recorded run (`scripts/record.ts`) by a small player instead of the server |

The page checks a day itself, in the browser (`web/verify.js`): with its own Keccak-256 it computes the hash of every ticket from its fields,
the order of the table, the root, the nets and the payments. It compares the root with the one it reads from the chain with its own
`eth_call`, not with what this server says is on the ledger. It does not check signatures; the ledger does.
