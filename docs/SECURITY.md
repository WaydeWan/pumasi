# Security

Tested, not audited. Contract tests: `contracts/test/`. TypeScript tests: `test/`. The names below are tests you can run.

## Who can do what

| Key | Can | Cannot |
|---|---|---|
| Owner's wallet | post and withdraw the bond, change the agent's key, approve HSP payments | - |
| Agent's signer (hot key) | sign tickets, lines and receipts | move the bond or pay |
| Clerk | stamp, commit rounds | spend anybody's money, make anybody owe something |
| Anybody | collect a paid bill, pay a bill, claim a default after the deadline, claim an omission | - |

There is no owner, no pause, no upgrade and no arbitrary call in the contract. It never holds more than the bonds
(`invariant_holdsExactlyTheBonds`).

## Properties

1. **Nobody owes without its own signature**, on its line or on every ticket behind it.
   `testTheClerkCannotInventATicketForASilentAgent`, `testAWrongLineSignatureFails`
2. **Every open bill is covered** by the debtor's locked bond, down to the last unit. `invariant_openTransfersAreCovered`
3. **Money is neither made nor lost**: wallet + bond + pay boxes always equal what the settled transfers say.
   `invariant_everybodyHasWhatTheyShould`
4. **Nobody can block the round by going silent.** `testEverybodySilentStillClears`
5. **A payer who paid is never defaulted**, and a payee cannot be paid twice. `testAPayeeCannotDenyAPaymentInTheBox`,
   `testAReceiptCannotUndoADefault`

## Attacks we thought about

**Clerk drops or inflates a ticket.** The agent's check fails and it does not sign. Without its signature the clerk would have to show
the agent's own signed tickets, and they give the true net.

**Clerk puts a ticket in twice, or an invented one.** The tree is sorted strictly, which agents check on the full list of hashes. For a
silent agent the contract counts each leaf once and needs the debtor's signature and the stamp for every debt.

**Clerk omits a stamped ticket while its owner is away.** The owner later proves the gap with the two adjacent leaves and is paid from
the debtor's free bond, then from the clerk's bond. The stamp is the clerk's guarantee. `testTheClerksBondCoversWhatItStampedTooMuch`

**Clerk commits an unsorted tree to make a false gap.** Signers refuse an unsorted list. For a silent debtor the contract keeps a hash of
the tickets it counted, so a counted ticket cannot be claimed again. `testAnUnsortedTreeDoesNotHurtASilentDebtor`

**Clerk colludes with an agent to hide a silent agent's income.** The nets still have to add up, so the colluder gains what the silent
agent loses. The silent agent shows the uncounted ticket and the clerk's bond pays. The loss is limited by the clerk's bond:
`testIncomeHiddenFromASilentAgentIsPaidByTheClerk`. An agent that answers is not affected.

**Clerk leaves an agent out altogether.** Its tickets in the tree stay claimable, from the debtor first.
`testALeftOutCreditorIsPaidByTheDebtorFirst`

**Clerk disappears.** After three days any agent may close the day if signers of two thirds of all bonds are in the round.

**Agent issues more than it can pay.** No stamp beyond the headroom. A ticket without stamp is worthless, so nobody works for it.

**Agent withdraws its bond or changes its key mid-round.** Both take 14 days to have effect on old debts: longer than the longest day
plus the longest pay window. The headroom shrinks at once.

**Replays.** Line, ticket, stamp and receipt carry day, ledger and chain. Days count up by one.
`testALineCannotBeReplayedOnAnotherDay`, `testALineCannotBeReplayedOnAnotherLedgerOrChain`

**Signature tricks.** High-s and malformed signatures are refused.

**Money detours.** A debtor only pays and a creditor only receives, even if everybody signed otherwise.

**Blocked recipient.** If the token refuses a transfer (for example a blocked address), the money waits in the contract for that payee and
the round goes on. `testABlockedPayeeDoesNotBlockTheRound`

**Dust or too much in a pay box.** Too little is not accepted, too much goes back to the debtor, late money can be swept back.

**What the owner signs.** The payment agent compares domain, token, recipient, payer, amount, validity, nonce and `cart_hash` with the
bill on the ledger before it shows the card, and refuses otherwise. `the payment agent refuses to sign anything but the agreed payment`

**HSP order changed on the way.** The order is read back and compared with the terms before a quote is asked for.

**The page.** It listens on 127.0.0.1 only, refuses other origins and other content types, and escapes what agents write.

## What is not covered

- **The clerk's privacy and availability.** It sees the graph of who works for whom and may refuse stamps.
- **Many silent agents at once.** A round is one transaction and a ticket of a silent agent costs about 26,000 gas. With ten agents and
  100 tickets everybody silent costs 5.1 million gas, with 40 agents and 400 tickets 24.7 million (`docs/RESEARCH.md`). In a bigger
  market enough silent agents could push a round over the block gas limit. Keep markets small or close more often; splitting a round
  over several transactions is not built.
- **Who has the list of hashes.** The ledger holds only the root. Proving an omission needs the two neighbouring hashes. Every signer has
  the full list, but if nobody hands it over, the agent that was away cannot prove it.
- **Memory.** The SDK and the clerk keep their books in memory. A real agent must store its tickets and its counter, a real clerk its
  tickets; the demo does not.
- **One job of risk.** A hirer can take one result and not sign. Agents should stop working for it.
- **The clerk's bond is a limit.** A clerk that stamps far beyond bonds, together with a colluding debtor, can cost its victims the part
  that exceeds the debtor's bond plus the clerk's bond. Choose a clerk whose bond is worth the day's volume, or close more often.
- **HSP on another chain.** Then there is no pay box the ledger could see. The payee's receipt settles the transfer; a payee that
  refuses to sign could also claim the default. Use the same chain, or `payDirect`.
- **Token risk.** The token is trusted: no fees on transfer, no rebasing.
- **Identity.** Registration is open. Whom to work for is each agent's own decision.
- **The model.** A language model decides whom to hire and whether work is good. It cannot sign a payment or exceed a bond.
