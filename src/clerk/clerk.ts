import { hashLine, hashStamp, hashTicket, recover, signHash } from '../core/eip712.ts';
import { TicketTree } from '../core/merkle.ts';
import { netAll, settlementPlan, summarize, type DaySummary, type Nets } from '../core/netting.ts';
import { lineOf } from '../core/statement.ts';
import {
  byAddress, lower, sameAddress, type Address, type Domain, type Hex, type Pay, type SignedTicket, type StampedTicket,
  type Statement,
} from '../core/types.ts';

export type RejectCode =
  | 'wrong-day' | 'unknown-agent' | 'own-ticket' | 'bad-amount' | 'bad-hash' | 'bad-signature' | 'bad-seq' | 'no-headroom';

export class TicketRejected extends Error {
  readonly code: RejectCode;

  constructor(code: RejectCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** What the clerk reads from the ledger about an agent. */
export type AgentOnLedger = { signer: Address; headroom: bigint };

export type Shown = { ticket: StampedTicket['ticket']; index: number; proof: Hex[]; debtorSig: Hex; stamp: Hex };
export type Party = { agent: Address; net: bigint; sig: Hex; shown: Shown[] };
export type Draft = {
  day: bigint;
  root: Hex;
  tickets: number;
  payBy: bigint;
  plan: Pay[];
  nets: Nets;
  tree: TicketTree;
  summary: DaySummary;
};
export type Round = Draft & { parties: Party[] };

/** One cent. Tickets are priced in whole cents, so every net is one too and HSP never sees fractions of a cent. */
export const CENT = 10_000n;

/** Keeps the day's tickets, stamps them and nets them. The clerk cannot spend anybody's money: a round needs
 * every participant's signature, or that participant's own signed tickets. */
export class Clerk {
  day: bigint;
  private readonly domain: Domain;
  private readonly key: Hex;
  private readonly lookup: (account: Address) => Promise<AgentOnLedger | undefined>;
  private readonly tickets = new Map<bigint, StampedTicket[]>();
  private readonly running = new Map<string, bigint>();
  private readonly seqs = new Map<string, bigint>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: {
    domain: Domain;
    key: Hex;
    day: bigint;
    lookup: (account: Address) => Promise<AgentOnLedger | undefined>;
  }) {
    this.domain = options.domain;
    this.key = options.key;
    this.day = options.day;
    this.lookup = options.lookup;
  }

  list(day = this.day): StampedTicket[] {
    return this.tickets.get(day) ?? [];
  }

  net(account: Address, day = this.day): bigint {
    return this.running.get(`${day}/${lower(account)}`) ?? 0n;
  }

  /** Stamps a ticket. The stamp says: after this ticket the debtor still owes no more than its bond covers, so
   * whoever works for it will be paid. Tickets are handled one after another, so two tickets cannot use the same
   * headroom. The same ticket again gets the same stamp and counts once. */
  stamp(signed: SignedTicket): Promise<StampedTicket> {
    const result = this.queue.then(() => this.stampNow(signed));
    this.queue = result.catch(() => {});
    return result;
  }

  private async stampNow(signed: SignedTicket): Promise<StampedTicket> {
    const { ticket, hash, debtorSig } = signed;
    const reject = (code: RejectCode, message: string): never => { throw new TicketRejected(code, message); };
    if (ticket.day !== this.day) reject('wrong-day', `day ${ticket.day} is not open, today is ${this.day}`);
    if (sameAddress(ticket.debtor, ticket.creditor)) reject('own-ticket', 'nobody hires itself');
    if (ticket.amount <= 0n || ticket.amount % CENT !== 0n) reject('bad-amount', 'a ticket is priced in whole cents');
    const debtor = await this.lookup(ticket.debtor);
    const creditor = await this.lookup(ticket.creditor);
    if (!debtor || !creditor) return reject('unknown-agent', 'both agents must be registered on the ledger');
    if (hashTicket(this.domain, ticket).toLowerCase() !== hash.toLowerCase()) reject('bad-hash', 'the ticket hash is wrong');
    const signer = await recover(hash, debtorSig);
    if (!signer || !sameAddress(signer, debtor.signer)) reject('bad-signature', 'the debtor did not sign this ticket');
    const known = this.list().find(x => x.hash.toLowerCase() === hash.toLowerCase());
    if (known) return known;

    const debtorKey = `${ticket.day}/${lower(ticket.debtor)}`;
    const next = (this.seqs.get(debtorKey) ?? 0n) + 1n;
    if (ticket.seq !== next) reject('bad-seq', `expected ticket number ${next}, got ${ticket.seq}`);
    const after = (this.running.get(debtorKey) ?? 0n) - ticket.amount;
    if (after < -debtor.headroom) {
      reject('no-headroom', `the debtor would owe ${-after}, its bond covers ${debtor.headroom}`);
    }

    const stamp = await signHash(this.key, hashStamp(this.domain, hash));
    const stamped = { ticket, hash, debtorSig, stamp };
    this.seqs.set(debtorKey, next);
    this.running.set(debtorKey, after);
    const creditorKey = `${ticket.day}/${lower(ticket.creditor)}`;
    this.running.set(creditorKey, (this.running.get(creditorKey) ?? 0n) + ticket.amount);
    this.tickets.set(ticket.day, [...this.list(ticket.day), stamped]);
    return stamped;
  }

  /** Nets a day. Nothing is final until the participants have signed. */
  draft(payBy: bigint, day = this.day): Draft {
    const list = this.list(day);
    const tree = new TicketTree(list.map(x => x.hash));
    const nets = netAll(list.map(x => x.ticket));
    const plan = settlementPlan(nets);
    return {
      day, root: tree.root, tickets: tree.leaves.length, payBy, plan, nets, tree,
      summary: summarize(list.map(x => x.ticket), plan),
    };
  }

  statementFor(draft: Draft, account: Address): Statement {
    return {
      day: draft.day,
      root: draft.root,
      leaves: draft.tree.leaves,
      payBy: draft.payBy,
      plan: draft.plan,
      agent: lower(account),
      net: draft.nets.get(lower(account)) ?? 0n,
    };
  }

  /** Asks every participant for its line. Whoever refuses or does not answer is proved by its own tickets. */
  async assemble(
    draft: Draft,
    ask: (account: Address, statement: Statement) => Promise<Hex>,
    onSilent?: (account: Address, error: unknown) => void,
  ): Promise<Round> {
    const parties = await Promise.all([...draft.nets].map(async ([agent, net]): Promise<Party> => {
      const statement = this.statementFor(draft, agent);
      try {
        const sig = await ask(agent, statement);
        const signer = await recover(hashLine(this.domain, lineOf(statement)), sig);
        const known = await this.lookup(agent);
        if (!signer || !known || !sameAddress(signer, known.signer)) throw new Error('the line is not signed by this agent');
        return { agent, net, sig, shown: [] };
      } catch (error) {
        onSilent?.(agent, error);
        return { agent, net, sig: '0x', shown: this.show(draft, agent) };
      }
    }));
    parties.sort((a, b) => byAddress(a.agent, b.agent));
    return { ...draft, parties };
  }

  /** The silent agent's own tickets, with proofs. */
  show(draft: Draft, agent: Address): Shown[] {
    return showTickets(this.list(draft.day), draft.tree, agent);
  }

  /** The round is on the ledger: the next day begins. */
  nextDay(day: bigint): void {
    this.day = day;
  }
}

/** What proves a silent agent's net: its tickets in tree order. Where it is the creditor no signature is needed. */
export function showTickets(tickets: readonly StampedTicket[], tree: TicketTree, agent: Address): Shown[] {
  return tickets
    .filter(x => (sameAddress(x.ticket.debtor, agent) || sameAddress(x.ticket.creditor, agent)) && tree.indexOf(x.hash) >= 0)
    .map(x => {
      const index = tree.indexOf(x.hash);
      const owes = sameAddress(x.ticket.debtor, agent);
      return {
        ticket: x.ticket, index, proof: tree.proof(index),
        debtorSig: owes ? x.debtorSig : '0x' as Hex, stamp: owes ? x.stamp : '0x' as Hex,
      };
    })
    .sort((a, b) => a.index - b.index);
}
