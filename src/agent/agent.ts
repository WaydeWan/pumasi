import { privateKeyToAccount } from 'viem/accounts';
import { hashLine, hashReceipt, hashStamp, hashTicket, recover, signHash } from '../core/eip712.ts';
import { jobHash } from '../core/canonical.ts';
import { checkStatement, lineOf, type Problem } from '../core/statement.ts';
import {
  lower, sameAddress, type Address, type Domain, type Hex, type Receipt, type SignedTicket, type StampedTicket,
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

export type Order = { creditor: Address; amount: bigint; day: bigint; job: unknown };

/** One participant. This class is the whole SDK: a book of tickets and five signatures.
 *
 * - `account` is the wallet that owns the bond and pays or receives through HSP. The agent never holds its key.
 * - `signerKey` is a hot key for tickets, lines and receipts. It cannot move the bond. */
export class PumasiAgent {
  readonly account: Address;
  readonly signer: Address;
  private readonly domain: Domain;
  private readonly clerk: Address;
  private readonly signerKey: Hex;
  private readonly signerOf: (account: Address) => Address | undefined;
  private readonly book = new Map<Hex, StampedTicket>();
  private readonly issued = new Map<bigint, bigint>();
  private orders: Promise<unknown> = Promise.resolve();
  private readonly paidThroughHsp = new Set<string>();

  constructor(options: {
    account: Address;
    signerKey: Hex;
    domain: Domain;
    clerk: Address;
    /** Registered signer of another account, read from the ledger. */
    signerOf: (account: Address) => Address | undefined;
  }) {
    this.account = lower(options.account);
    this.signerKey = options.signerKey;
    this.signer = privateKeyToAccount(options.signerKey).address;
    this.domain = options.domain;
    this.clerk = options.clerk;
    this.signerOf = options.signerOf;
  }

  // ---------------------------------------------------------------- as the one who hires
  /** Signs the ticket for an accepted job and has it stamped. Orders go one after another, because the clerk takes an agent's
   * tickets in the order of their numbers. If the clerk says no, the number is free again. The clerk gives the same stamp for
   * the same ticket, so `stamp` may ask again if an answer gets lost. */
  hire(order: Order, stamp: (signed: SignedTicket) => Promise<StampedTicket>): Promise<StampedTicket> {
    const result = this.orders.then(async () => {
      const signed = await this.issue(order);
      let stamped: StampedTicket;
      try {
        stamped = await stamp(signed);
      } catch (error) {
        this.withdraw(signed.ticket);
        throw error;
      }
      await this.keep(stamped);
      return stamped;
    });
    this.orders = result.catch(() => {});
    return result;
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
    return { ticket, hash, debtorSig: await signHash(this.signerKey, hash) };
  }

  /** The clerk turned the ticket down, so its number is free again. */
  withdraw(ticket: Ticket): void {
    if (this.issued.get(ticket.day) === ticket.seq) this.issued.set(ticket.day, ticket.seq - 1n);
  }

  // ---------------------------------------------------------------- both sides
  /** Keeps a stamped ticket. Throws if a signature is wrong or the ticket is not about this agent. */
  async keep(stamped: StampedTicket): Promise<void> {
    const { ticket, hash } = stamped;
    if (hashTicket(this.domain, ticket).toLowerCase() !== hash.toLowerCase()) throw new Error('the ticket hash is wrong');
    if (!sameAddress(ticket.debtor, this.account) && !sameAddress(ticket.creditor, this.account)) {
      throw new Error('the ticket is not mine');
    }
    const signer = await recover(hash, stamped.debtorSig);
    const expected = sameAddress(ticket.debtor, this.account) ? this.signer : this.signerOf(ticket.debtor);
    if (!signer || !expected || !sameAddress(signer, expected)) throw new Error('the debtor did not sign this ticket');
    const stamp = await recover(hashStamp(this.domain, hash), stamped.stamp);
    if (!stamp || !sameAddress(stamp, this.clerk)) throw new Error('the clerk did not stamp this ticket');
    this.book.set(hash, stamped);
  }

  tickets(day?: bigint): StampedTicket[] {
    return [...this.book.values()].filter(x => day === undefined || x.ticket.day === day);
  }

  /** Running net of the day as this agent sees it. */
  net(day: bigint): bigint {
    return this.tickets(day).reduce(
      (sum, { ticket }) => sum + (sameAddress(ticket.creditor, this.account) ? ticket.amount : -ticket.amount), 0n);
  }

  // ---------------------------------------------------------------- at the end of the day
  review(statement: Statement, now: bigint): Problem[] {
    const day = statement.day;
    if (!sameAddress(statement.agent, this.account)) return [{ code: 'wrong-net', detail: 'this statement is for somebody else' }];
    return checkStatement({ ...statement, agent: this.account }, this.tickets(day), { day, now });
  }

  /** Signs its own line, or refuses with the reasons. */
  async signLine(statement: Statement, now: bigint): Promise<Hex> {
    const problems = this.review(statement, now);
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
