# Security

Tested and reviewed twice, not audited. Contract tests: `contracts/test/`. TypeScript tests: `test/`. The names below are tests you can run.

## Who can do what

| Key | Can | Cannot |
|---|---|---|
| Owner's wallet | post and withdraw the bond, change the agent's key, approve HSP payments | - |
| Agent's signer (hot key) | sign tickets, lines and receipts. **Its tickets spend the bond**: a stolen hot key can promise the whole bond away, as far as the clerk stamps | withdraw the bond or pay through HSP |
| Clerk | stamp or refuse to stamp, commit rounds | make anybody owe what it did not sign, credit anybody on its own word, withdraw its bond while it commits rounds |
| Anybody | collect a paid bill, pay a bill, claim a default after the deadline, claim an omission, close a day that the clerk left open for three days | - |

There is no owner, no pause, no upgrade and no arbitrary call in the contract.

## Properties

1. **Nobody owes without its own signature**, on its line or on every ticket behind it.
   `testTheClerkCannotInventATicketForASilentAgent`, `testAWrongLineSignatureFails`, `testFuzzNobodyOwesMoreThanItSigned`
2. **Credits follow from debts.** The contract computes the nets itself from the table of tickets, so nobody is credited by anybody
   else's word. `testTheClerkCannotRedirectAPayment`, `testACreditorNeedsNoSignature`
3. **Every open bill is covered** by the debtor's locked bond, down to the last unit. `invariant_openTransfersAreCovered`
4. **Money is neither made nor lost**: wallet + bond + pay boxes always equal what the settled transfers say.
   `invariant_everybodyHasWhatTheyShould`
5. **The contract holds the bonds and nothing else**, except money a payee could not be sent. `invariant_holdsExactlyTheBonds`,
   `testTheLedgerHoldsTheBondsAndWhatIsOwed`
6. **Nobody can block the round by going silent**, or by never delivering tickets. `testEverybodySilentStillClears`,
   `tickets that were stamped and never delivered do not keep anybody from signing`
7. **An honest clerk's bond cannot be taken**, as long as it keeps its books. The debtors' bonds cover everything it stamps, and every stamped
   ticket is in its round.
   `nothing is stamped after the day is closed, so nothing can be left out of it`
8. **A payer whose money the ledger can fetch from the box is not defaulted**, and a payee cannot be paid twice.
   `testAPayeeCannotDenyAPaymentInTheBox`, `testAReceiptCannotUndoADefault`
9. **Everybody has at least a day to pay**, whoever commits the round. `testEverybodyHasADayToPay`

## Attacks we thought about

**Clerk leaves out a ticket.** Debtor and creditor refuse to sign. The clerk can commit all the same: instead of their lines it shows the
other tickets they signed, and the ledger takes the round. Their refusal does not protect them; the stamp does. The creditor proves the
gap with the two neighbouring rows, or the row that has the hash of its ticket and says something else, and is paid from the debtor's
free bond, then from the clerk's bond. The list of hashes is on the chain, so nobody has to hand it over. (If the debtor is in it with the
clerk, this does not help; see below.)
`the clerk drops a ticket: both sides refuse, the ledger takes the round anyway, and the creditor is paid`

**Clerk adds a debt**, or an old ticket, or one it never answered with another amount. The agent signs only for rows that say exactly what
it signed for that day, and for a debtor without a line the contract wants the signed and stamped ticket for every row.
`the clerk makes up a job: the agent refuses, and there is no signed ticket to show for it`,
`the clerk puts an old ticket, or one whose stamp never arrived, into the table: the agent signs only what it signed`

**Clerk credits somebody else.** The row no longer belongs to the ticket's hash. A debtor that signs such a table itself still owes the
real creditor, from its bond. `the clerk credits somebody else: the ledger refuses, and a debtor that plays along pays twice`

**A ticket counted twice.** Hashes on the ledger are strictly ascending, agents check the same, and a hash in other letters is the same
hash. `testATicketCannotBeInTheListTwice`, `however often a ticket is delivered, and in whatever letters, it counts once`

**Clerk makes a day void, or never closes it.** A made-up table hides nothing: what it does not count stays claimable
(`testAMadeUpTableDoesNotHideATicket`). After three days anybody closes the day with the signed and stamped tickets
(`testADayThatTheClerkNeverClosesIsClosedByTheCreditor`).

**Clerk takes its bond back first.** The request to leave is void as soon as it commits a round. `testARoundVoidsTheClerksRequestToLeave`

**Agents try to get at an honest clerk's bond.** Orders count in full, not net; nothing is stamped once the day is being closed; rounds
that somebody else committed never reach the clerk's bond.
`two agents that trade in circles come no further than their bonds, and take nothing from the clerk`, `testATakeoverDoesNotTouchTheClerksBond`

**Silence, or many tickets, to make the round too big.** A ticket takes 64 bytes of the transaction, and 192 more if its debtor is silent.
Nodes pass on 131,072 bytes. The clerk stops stamping before the worst case, everybody silent, would exceed 120,000: about 450 tickets
with ten agents, and 64 per debtor. An agent that does not answer within ten seconds is silent.
`a day takes only as many tickets as fit into a transaction with nobody signing`, `an agent that never answers does not hold up the others`

**Agent withdraws its bond or changes its key mid-round.** A bond leaves 14 days after the request at the earliest, and not before the day
of the request has been closed for three days. An old key stays valid for tickets for 14 days and for lines for ten minutes, so a change of
keys can neither void a debt nor spoil a commit that is on its way. The headroom shrinks at once.
`testADayThatTheClerkNeverClosesIsClosedByTheCreditor`, `testAChangeOfKeysCannotSpoilACommitThatIsOnItsWay`

**Clerk stamps for a debtor without a bond.** A provider reads the debtor's headroom from the ledger and is told if it does not cover what
this debtor owes it. The ticket itself is kept in any case.
`a provider does not take the clerk’s word for the bond: it looks at the ledger itself`

**Lost answers.** A signed ticket is a debt as soon as it is stamped. One whose answer got lost keeps its number and is sent again before
the next one, until there is a stamp or a refusal signed by the clerk. At the end of the day the statement brings every stamped ticket
along, and an agent signs for no ticket whose refusal it holds.
`a lost answer: the number stays taken, and the same ticket is sent again before the next one`

**The clerk starts again, or somebody else closed the day.** A clerk with a journal (`fileJournal`) forgets no stamp and no refusal. Whatever
a foreign round left out still counts against its debtor's bond, and a round is read also when it came through another contract. If a
debtor's bond does not cover its orders after all, its orders are left out and the day of the others goes on; the clerk's bond answers.
`a clerk with a journal forgets nothing when it starts again`, `a round that came through another contract is read all the same`,
`without a journal: a debtor whose bond an old claim took is left out, and the day of the others goes on`

**Replays.** Line, ticket, stamp and receipt carry day, ledger and chain, and agents compare the day with the ledger.
`testALineCannotBeReplayedOnAnotherDay`, `an agent signs for the day the ledger has open, and for no other`

**Signature tricks.** High-s, wrong-v and malformed signatures are refused by the contract and by the software alike.
`only the form of a signature that the ledger accepts is read`

**Money detours.** A debtor only pays and a creditor only receives, even if everybody signed otherwise.

**Blocked addresses.** If the token refuses a payee, the money waits in the contract for it. If it refuses to empty a pay box, the box counts
as empty and the bond pays. `testABlockedPayeeDoesNotBlockTheRound`, `testABlockedBoxDoesNotFreezeTheBill`

**What the owner signs.** The payment agent compares the order HSP holds (id, team, items, total, chain, token, recipient, nothing added)
and the data to sign (exactly an EIP-3009 authorization on our chain and token, recipient, payer, amount, valid now and for less than a day,
nonce, `cart_hash`) with the bill on the ledger before it shows the card, and refuses otherwise. A fee on top needs a limit the owner set.
More than twenty tests named `a lying HSP: …`

**"No" means no.** Both approvals come before the wallet signs, so after a "no" at either of them there is no signature. What the page and
its API show never holds one. `the owner says no, at whichever of the two questions: nothing is signed and nothing is sent`

**The page.** It listens on 127.0.0.1 only, refuses other origins and other content types, and escapes what agents write. The local gateway
refuses web pages altogether. The local chain answers fetch only for this page, but any page can open a WebSocket to it: it is a chain for a
demo and holds nothing.

## What the reviews found

### In the first version

On December 1, 2026 an independent review went through the first version (commit `f8e6e63`) with working attacks. All of them were
reproduced, then turned into tests that fail as attacks (`PumasiLedger.review.t.sol`, `test/market.test.ts`, `test/hsp.test.ts`).

| | Found in the first version | Now |
|---|---|---|
| critical | Shown tickets were ordered by their place in the tree only. One ticket planted ten times counted ten times, so the clerk could take the bond of an agent it called silent. | All ticket hashes are in the transaction, strictly ascending, and every row belongs to its own ticket. |
| high | Credits needed no proof: the clerk could pay itself instead of an agent that had answered, and its bond could leave at any time after one old request. | The contract nets the table itself. A round voids the clerk's request to leave. |
| high | The clerk could make a day void, or never close it; agents with more than a third of the bonds blocked everybody else. | Anything not counted can be claimed, and after three days anybody closes the day. |
| high | Agents could take an honest clerk's bond: stamps limited nets and claims paid gross, and it kept stamping after the round was made. | Stamps limit what an agent has ordered; a day that is being closed takes no ticket; other people's rounds do not reach the clerk's bond. |
| high | The software accepted forms of a signature that the contract refuses, which made an honest round revert. | One rule for both. |
| high | Three silent agents made the round too big for a node, and stamped tickets that were never delivered made everybody refuse. The documents said otherwise. | The worst case is measured and fits; statements bring the tickets along; an unknown credit is no reason to refuse. |
| high | A ticket sent again with its hash in capitals counted twice. | Books go by the hash that was computed here. |
| medium | An agent that never answered hung the clerk; a lost answer ended an agent's day; the check of the day compared the statement with itself; a provider kept any ticket; the scene "drops a ticket" offered signatures over another root; the page never tied hashes to amounts; after "no" a signature existed and anybody could read it; a recorded fact check was wrong; parts of the HSP data were not compared, and the text said that they were. | Fixed as described on this page; the scene is played for real; the page recomputes every ticket hash. |
| low | A blocked pay box froze a bill; a change of keys could stop a commit; a defaulted agent came back in the same block; the chain of the demo could be used by any web page; texts that promised too much. | Fixed, or written down below. |

Changing the attacked lines was not enough in two places. The round no longer trusts proofs about a tree; it carries the table. And closing
a day that the clerk left open is no longer a vote of the bonds.

### In the second version

A second review on the same day attacked the rewritten version. It found one critical hole that had come back in the software: an agent
signed a table that used the hash of one of its old or refused tickets for another debt (closed in `c60ebe6`, with tests). It also found that
clerk and debtor together can leave a worker with nothing, which cannot be closed here and is written down below; that a stranger could
give every debtor one hour to pay (now a day); that a round through another contract, or a restart of the clerk, confused the clerk's books
(now read from the chain and kept in a journal); and some smaller things and sentences that promised too much.

## What is not covered

- **A dishonest clerk together with a dishonest debtor can cost a worker everything that debtor owes it for a day**, also for work that was
  stamped honestly and is well inside the bond. The debtor signs a line over debts to a second wallet of its own, which locks its whole bond
  for them; the clerk commits that round without the worker's ticket and empties its own bond with a ticket it made up; after a day the
  default pays the second wallet. The ledger cannot tell a real ticket from one that two dishonest parties make up, so no order of payment
  would help. For this one point an agent has to trust its clerk, or work for debtors it trusts, or clear more often. A worker that sees the
  round can stop working for the two at once.
- **A clerk that stamps too much** needs no such round: stamps beyond a dishonest debtor's bond cost whoever worked for them. A provider sees
  on the ledger whether the bond covers what this debtor owes to it, but only the clerk knows what it owes to others.
- **The clerk's bond is for its mistakes, not for malice.** A dishonest clerk can claim it with a ticket it made up between two accounts of
  its own, and if it never commits, its bond is not reached at all.
- **A clerk that refuses.** It can refuse stamps and thereby shut an agent out.
- **A refused ticket stays signed.** The clerk's refusal is signed, but the ledger does not read it, nor the numbers of tickets. A dishonest
  clerk could stamp that ticket later and show it; the debtor then owes for work it had accepted, and has the refusal as evidence.
- **Closing a day by strangers.** After three days anybody may commit, also a table that counts nothing. Every stamped ticket it left out is
  then claimed one by one from its debtor's bond (there are at least three days for it), which for tickets of a cent costs more gas than it
  brings, and debts that would have cancelled are paid. A day that stays open for more than 14 days loses the tickets of agents that changed
  their key in the meantime.
- **Privacy.** The table is public: who hired whom for how much. What the job was stays with the two agents; the ledger holds its hash.
- **Capacity.** One clearing is one transaction: about 450 tickets with ten agents, 340 with a hundred. Busier markets clear more often and
  save less (`docs/RESEARCH.md`). Whoever registers eight agents with bonds can fill a day; a clerk can refuse them.
- **More money up front.** A bond has to cover everything an agent orders between two clearings, not only what it will owe in the end.
- **Default costs only what is owed.** The bond pays, and the agent is suspended for at least seven days. There is no penalty.
- **Memory.** The SDK keeps its book in memory, and the clerk too unless it has a journal; the demo has none. A real agent must store its
  tickets and its counter. A clerk that forgets its tickets can be held to them with its bond.
- **One job of risk.** A hirer can take one result and not sign. Agents should stop working for it.
- **HSP on another chain.** Then there is no pay box the ledger could see. The payee's receipt settles the transfer; a payee that
  refuses to sign could also claim the default. Use the same chain, or `payDirect`.
- **Money in a box that the token has blocked** stays there until the token lets it go; the debtor's bond pays meanwhile, and the debtor is
  suspended although it had paid.
- **Token risk.** The token is trusted: no fees on transfer, no rebasing.
- **Identity.** Registration is open. Whom to work for is each agent's own decision.
- **The model.** A language model decides whom to hire and whether work is good. It cannot sign a payment or exceed a bond. It can be wrong.
