import { privateKeyToAccount } from 'viem/accounts';
import { hashLine, hashReceipt, hashRefusal, hashStamp, hashTicket, recover, signHash } from '../core/eip712.ts';
import { jobHash } from '../core/canonical.ts';
import { checkStatement, lineOf, type Problem } from '../core/statement.ts';
import {
  lower, lowerHex, sameAddress, type Address, type Domain, type Hex, type Receipt, type SignedTicket, type StampedTicket,
  type Statement, type Ticket,
} from '../core/types.ts';

/** Raised when an agent will not put its name to something. */
export class Refusal extends Error {
  readonly problems: Problem[];

  constructor(problems: Problem[]) {
    super(problems.map(problem => problem.detail).join('; '));
    this.problems = problems;
  }
}

/** The clerk will not stamp a ticket. `refusal` is its signed word for it. */
export class TicketRejected extends Error {
  readonly code: string;
  readonly refusal: Hex | undefined;

  constructor(code: string, message: string, refusal?: Hex) {
    super(message);
    this.code = code;
    this.refusal = refusal;
  }
}

/** What two agents agreed on. The job record has to differ from job to job (a number is enough), because a ticket carries its hash. */
export type Order = { creditor: Address; amount: bigint; day: bigint; job: unknown };
export type Deal = Order & { debtor: Address };
export type Stamper = (signed: SignedTicket) => Promise<StampedTicket>;

/** What an agent reads from the ledger itself, whatever the clerk says. `headroom` is the bond without what is locked or leaving. */
export type LedgerView = {
  currentDay: () => Promise<bigint>;
  agent: (account: Address) => Promise<{ signer: Address; headroom: bigint } | undefined>;
};

/** One participant. This class is the whole SDK: a book of tickets and five signatures.
 *
 * - `account` is the wallet that owns the bond and pays or receives through HSP. The agent never holds its key.
 * - `signerKey` is a hot key for tickets, lines and receipts. It cannot withdraw the bond, but its tickets spend it. */
export class PumasiAgent {
  readonly account: Address;
  readonly signer: Address;
  private readonly domain: Domain;
  private readonly clerk: Address;
  private readonly signerKey: Hex;
  private readonly ledger: LedgerView;
  /** Stamped tickets and everything this agent signed, by the hash computed here, never by one that was sent. */
  private readonly book = new Map<Hex, StampedTicket>();
  private readonly signed = new Map<Hex, SignedTicket>();
  /** Signed tickets that have neither a stamp nor a refusal yet. */
  private readonly unanswered = new Map<Hex, SignedTicket>();
  private readonly refused = new Set<Hex>();
  private readonly issued = new Map<bigint, bigint>();
  private orders: Promise<unknown> = Promise.resolve();
  private readonly paidThroughHsp = new Set<string>();

  constructor(options: {
    account: Address;
    signerKey: Hex;
    domain: Domain;
    clerk: Address;
    ledger: LedgerView;
  }) {
    this.account = lower(options.account);
    this.signerKey = options.signerKey;
    this.signer = privateKeyToAccount(options.signerKey).address;
    this.domain = options.domain;
    this.clerk = options.clerk;
    this.ledger = options.ledger;
  }

  // ---------------------------------------------------------------- as the one who hires
  /** Signs the ticket for an accepted job and has it stamped. Orders go one after another, because the clerk takes an
   * agent's tickets in the order of their numbers. A ticket is a debt as soon as it is stamped, so one whose answer got
   * lost keeps its number and is sent again before the next one, until there is a stamp or a signed refusal. (The ledger
   * does not read refusals: a clerk that stamps a refused ticket after all breaks its word, and this agent will not sign.) */
  hire(order: Order, stamp: Stamper): Promise<StampedTicket> {
    const result = this.orders.then(async () => {
      const day = await this.ledger.currentDay();
      if (order.day !== day) throw new Error(`the order is for day ${order.day}, the ledger has day ${day} open`);
      for (const waiting of [...this.unanswered.values()]) {
        if (waiting.ticket.day !== order.day) continue;
        await this.ask(waiting, stamp).catch(error => { if (this.unanswered.has(waiting.hash)) throw error; });
      }
      return this.ask(await this.issue(order), stamp);
    });
    this.orders = result.catch(() => {});
    return result;
  }

  private async ask(signed: SignedTicket, stamp: Stamper): Promise<StampedTicket> {
    this.unanswered.set(signed.hash, signed);
    let stamped: StampedTicket;
    try {
      stamped = await stamp(signed);
    } catch (error) {
      if (await this.isRefused(signed.hash, error)) {
        this.unanswered.delete(signed.hash);
        this.refused.add(signed.hash);
      }
      throw error;
    }
    if (hashTicket(this.domain, stamped.ticket) !== signed.hash) throw new Error('the clerk answered with another ticket');
    await this.take(stamped);
    this.unanswered.delete(signed.hash);
    return stamped;
  }

  private async isRefused(hash: Hex, error: unknown): Promise<boolean> {
    if (!(error instanceof TicketRejected) || !error.refusal) return false;
    const by = await recover(hashRefusal(this.domain, hash, error.code), error.refusal);
    return by !== undefined && sameAddress(by, this.clerk);
  }

  /** Signs the ticket for an accepted job. The number is taken at once, before anything else can ask for one. */
  async issue(order: Order): Promise<SignedTicket> {
    const seq = (this.issued.get(order.day) ?? 0n) + 1n;
    this.issued.set(order.day, seq);
    const ticket: Ticket = {
      debtor: this.account,
      creditor: lower(order.creditor),
      amount: order.amount,
      day: order.day,
      seq,
      job: jobHash(order.job),
    };
    const hash = hashTicket(this.domain, ticket);
    const signed = { ticket, hash, debtorSig: await signHash(this.signerKey, hash) };
    this.signed.set(hash, signed);
    return signed;
  }

  // ---------------------------------------------------------------- as the one who works
  /** Takes the ticket for a job. Throws unless it says exactly what was agreed on, for the day the ledger has open, with
   * both signatures. A valid ticket is kept in any case. `covered` says whether the debtor's bond covers everything it owes
   * this agent today: if not, work that waits for the ticket should not start. Only the clerk knows what the debtor owes to
   * others; that much an agent can see for itself. */
  async keep(stamped: StampedTicket, deal: Deal): Promise<{ covered: boolean; owed: bigint; bond: bigint }> {
    const { ticket } = stamped;
    if (!sameAddress(ticket.creditor, this.account)) throw new Error('the ticket does not pay me');
    if (!sameAddress(ticket.debtor, deal.debtor) || !sameAddress(ticket.creditor, deal.creditor)) throw new Error('the ticket is between other agents');
    if (ticket.amount !== deal.amount) throw new Error(`the ticket says ${ticket.amount}, we agreed on ${deal.amount}`);
    if (lowerHex(ticket.job) !== lowerHex(jobHash(deal.job))) throw new Error('the ticket is for another job');
    const day = await this.ledger.currentDay();
    if (ticket.day !== deal.day || ticket.day !== day) throw new Error(`the ticket is for day ${ticket.day}, the ledger has day ${day} open`);
    await this.take(stamped);
    const owed = this.tickets(day).reduce((sum, x) => (sameAddress(x.ticket.debtor, ticket.debtor) ? sum + x.ticket.amount : sum), 0n);
    const bond = (await this.ledger.agent(ticket.debtor))?.headroom ?? 0n;
    return { covered: owed <= bond, owed, bond };
  }

  /** Puts a ticket into the book. Throws if a signature is wrong or the ticket is not about this agent. */
  private async take(stamped: StampedTicket): Promise<void> {
    const { ticket } = stamped;
    const hash = hashTicket(this.domain, ticket);
    const mine = sameAddress(ticket.debtor, this.account);
    if (hash !== lowerHex(stamped.hash)) throw new Error('the ticket hash is wrong');
    if (!mine && !sameAddress(ticket.creditor, this.account)) throw new Error('the ticket is not mine');
    const signer = await recover(hash, stamped.debtorSig);
    const expected = mine ? this.signer : (await this.ledger.agent(ticket.debtor))?.signer;
    if (!signer || !expected || !sameAddress(signer, expected)) throw new Error('the debtor did not sign this ticket');
    const stamp = await recover(hashStamp(this.domain, hash), stamped.stamp);
    if (!stamp || !sameAddress(stamp, this.clerk)) throw new Error('the clerk did not stamp this ticket');
    this.book.set(hash, { ticket, hash, debtorSig: stamped.debtorSig, stamp: stamped.stamp });
    if (mine) this.signed.set(hash, { ticket, hash, debtorSig: stamped.debtorSig });
  }

  // ---------------------------------------------------------------- both sides
  tickets(day?: bigint): StampedTicket[] {
    return [...this.book.values()].filter(x => day === undefined || x.ticket.day === day);
  }

  /** Running net of the day as this agent sees it. */
  net(day: bigint): bigint {
    return this.tickets(day).reduce(
      (sum, { ticket }) => sum + (sameAddress(ticket.creditor, this.account) ? ticket.amount : -ticket.amount), 0n);
  }

  // ---------------------------------------------------------------- at the end of the day
  /** Takes in the tickets that come with the statement, then checks the statement against everything it knows. */
  async review(statement: Statement, now: bigint): Promise<Problem[]> {
    if (!sameAddress(statement.agent, this.account)) return [{ code: 'wrong-net', detail: 'this statement is for somebody else' }];
    for (const handed of statement.tickets) {
      try {
        const hash = hashTicket(this.domain, handed.ticket);
        if (!this.book.has(hash) && !this.refused.has(hash)) await this.take(handed);
      } catch { /* an invalid one proves nothing */ }
    }
    return checkStatement({ ...statement, agent: this.account }, {
      held: this.tickets(), signed: this.signed, refused: this.refused, day: await this.ledger.currentDay(), now,
    });
  }

  /** Signs its own line, or refuses with the reasons. */
  async signLine(statement: Statement, now: bigint): Promise<Hex> {
    const problems = await this.review(statement, now);
    if (problems.length) throw new Refusal(problems);
    return signHash(this.signerKey, hashLine(this.domain, lineOf({ ...statement, agent: this.account })));
  }

  /** Signs a receipt after the money has been seen. The caller passes what it saw on the chain. */
  async signReceipt(receipt: Receipt, seen: { finalized: boolean; amount: bigint; to: Address }): Promise<Hex> {
    if (!sameAddress(receipt.to, this.account)) throw new Error('the receipt is for somebody else');
    if (!seen.finalized) throw new Error('the payment is not final yet');
    if (seen.amount < receipt.amount || !sameAddress(seen.to, this.account)) throw new Error('the money did not arrive');
    const key = `${receipt.day}/${receipt.index}`;
    if (this.paidThroughHsp.has(key)) throw new Error('this transfer already has a receipt');
    this.paidThroughHsp.add(key);
    return signHash(this.signerKey, hashReceipt(this.domain, receipt));
  }
}
