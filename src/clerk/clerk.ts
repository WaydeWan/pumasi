import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { TicketRejected, type LedgerView } from '../agent/agent.ts';
import { compact, hashLine, hashRefusal, hashStamp, hashTicket, recover, signHash } from '../core/eip712.ts';
import { rowOf, TicketTree } from '../core/merkle.ts';
import { netAll, settlementPlan, summarize, type DaySummary, type Nets } from '../core/netting.ts';
import { lineOf } from '../core/statement.ts';
import {
  byAddress, lower, lowerHex, sameAddress, type Address, type Domain, type Hex, type Pay, type Row, type SignedTicket,
  type StampedTicket, type Statement,
} from '../core/types.ts';

export { TicketRejected };
export type RejectCode =
  | 'wrong-day' | 'day-closed' | 'day-full' | 'too-many' | 'unknown-agent' | 'own-ticket' | 'bad-amount' | 'bad-hash'
  | 'bad-signature' | 'bad-seq' | 'no-headroom';

/** What the clerk reads from the ledger. */
export type ClerkView = LedgerView & {
  round: (day: bigint) => Promise<{ root: Hex }>;
  /** Hashes of the tickets that a committed round counts, or undefined if they cannot be found. */
  counted: (day: bigint) => Promise<Hex[] | undefined>;
  /** What has been paid from bonds for a ticket that was not counted. */
  claimed: (hash: Hex) => Promise<bigint>;
};

/** Where a clerk writes down what it stamped and refused, so that a restart forgets nothing. Without one it keeps its books
 * in memory, and its bond answers for what it forgets. */
export type Journal = { read: () => string[]; write: (line: string) => void };
export const fileJournal = (path: string): Journal => ({
  read: () => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []),
  write: line => appendFileSync(path, `${line}\n`),
});

export type Party = { agent: Address; sig: Hex };
export type Shown = { seq: bigint; job: Hex; sigR: Hex; sigVs: Hex; stampR: Hex; stampVs: Hex };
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
/** A draft with the proofs for it: a line for everybody who signed, the signed tickets of everybody who did not. */
export type Round = Draft & { parties: Party[]; shown: Shown[] };

/** One cent. Tickets are priced in whole cents, so every net is one too and HSP never sees fractions of a cent. */
export const CENT = 10_000n;

/** Nodes pass on transactions of up to 131,072 bytes. A day must fit even if nobody signs. */
export const MAX_BYTES = 120_000;
/** One debtor cannot fill the day alone. */
export const MAX_PER_DEBTOR = 64;

/** The largest commitRound for this many tickets and agents: 32 bytes of hash, 32 of row and 192 of proof for every
 * ticket, one payment and one signature for every agent. Measured in test/market.test.ts. */
export const worstBytes = (tickets: number, agents: number) => 388 + tickets * 256 + agents * 320;

/** Keeps the day's tickets, stamps them and nets them. The clerk cannot spend anybody's money: in a round every debt
 * needs its debtor's signature, on the debtor's line or on the ticket itself, and credits follow from debts. */
export class Clerk {
  day: bigint;
  private readonly domain: Domain;
  private readonly key: Hex;
  private readonly ledger: ClerkView;
  private readonly tickets = new Map<bigint, Map<Hex, StampedTicket>>();
  private readonly seqs = new Map<string, bigint>();
  /** Stamped tickets that a round somebody else committed left out: they can be claimed from their debtors' bonds. */
  private readonly outside: StampedTicket[] = [];
  /** Days that are over and whose left-out tickets are in `outside`. */
  private readonly past = new Set<bigint>();
  private readonly journal: Journal | undefined;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: { domain: Domain; key: Hex; day: bigint; ledger: ClerkView; journal?: Journal }) {
    this.domain = options.domain;
    this.key = options.key;
    this.day = options.day;
    this.ledger = options.ledger;
    this.journal = options.journal;
    for (const line of this.journal?.read() ?? []) {
      const { ticket: t, hash, debtorSig, stamp, refused } = JSON.parse(line);
      if (refused) this.seqs.set(refused.key, BigInt(refused.seq));
      else this.enter({ ticket: { ...t, amount: BigInt(t.amount), day: BigInt(t.day), seq: BigInt(t.seq) }, hash, debtorSig, stamp });
    }
  }

  private enter(stamped: StampedTicket): void {
    const { day, debtor, seq } = stamped.ticket;
    this.seqs.set(`${day}/${lower(debtor)}`, seq);
    this.tickets.set(day, (this.tickets.get(day) ?? new Map<Hex, StampedTicket>()).set(stamped.hash, stamped));
  }

  private write(entry: unknown): void {
    this.journal?.write(JSON.stringify(entry, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
  }

  list(day = this.day): StampedTicket[] {
    return [...(this.tickets.get(day)?.values() ?? [])];
  }

  net(account: Address, day = this.day): bigint {
    return netAll(this.list(day).map(x => x.ticket)).get(lower(account)) ?? 0n;
  }

  /** Everything an agent ordered that day. Its bond has to cover this, not only its net: until the round is on the
   * ledger nobody knows which of its tickets will cancel. */
  owes(account: Address, day = this.day): bigint {
    return this.list(day).reduce((sum, { ticket }) => (sameAddress(ticket.debtor, account) ? sum + ticket.amount : sum), 0n);
  }

  /** Stamps a ticket. The stamp says: the debtor's bond covers everything it has ordered today, this ticket included.
   * Tickets are handled one after another, so two tickets cannot use the same headroom. The same ticket again gets the
   * same stamp and counts once. A refusal is signed, and it uses the ticket's number up. */
  stamp(signed: SignedTicket): Promise<StampedTicket> {
    return this.enqueue(() => this.stampNow(signed));
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  private async stampNow({ ticket, hash: sent, debtorSig }: SignedTicket): Promise<StampedTicket> {
    const hash = hashTicket(this.domain, ticket);
    if (hash !== lowerHex(sent)) throw new TicketRejected('bad-hash', 'the ticket hash is wrong');
    const known = this.tickets.get(ticket.day)?.get(hash);
    if (known) return known;
    const debtor = await this.ledger.agent(ticket.debtor);
    if (!debtor) throw new TicketRejected('unknown-agent', 'the debtor is not registered on the ledger');
    const signer = await recover(hash, debtorSig);
    if (!signer || !sameAddress(signer, debtor.signer)) throw new TicketRejected('bad-signature', 'the debtor did not sign this ticket');

    const day = await this.today();
    const debtorKey = `${ticket.day}/${lower(ticket.debtor)}`;
    const next = (this.seqs.get(debtorKey) ?? 0n) + 1n;
    const refuse = async (code: RejectCode, message: string): Promise<never> => {
      if (ticket.seq === next) { // used up: this ticket will never be stamped
        this.write({ refused: { key: debtorKey, seq: next } });
        this.seqs.set(debtorKey, next);
      }
      throw new TicketRejected(code, message, await signHash(this.key, hashRefusal(this.domain, hash, code)));
    };
    if (ticket.seq !== next) {
      // Its number is gone or not yet due. Only a number that is gone can be refused for good.
      if (ticket.seq < next) return refuse('bad-seq', `number ${ticket.seq} is used up, the next one is ${next}`);
      throw new TicketRejected('bad-seq', `expected ticket number ${next}, got ${ticket.seq}`);
    }
    if (ticket.day !== day) return refuse('wrong-day', `day ${ticket.day} is not open, today is ${day}`);
    if (this.closed) return refuse('day-closed', `day ${day} is being closed`);
    if (sameAddress(ticket.debtor, ticket.creditor)) return refuse('own-ticket', 'nobody hires itself');
    if (ticket.amount <= 0n || ticket.amount % CENT !== 0n) return refuse('bad-amount', 'a ticket is priced in whole cents');
    if (!await this.ledger.agent(ticket.creditor)) return refuse('unknown-agent', 'the creditor is not registered on the ledger');

    const list = this.list();
    const agents = new Set([...list, { ticket }].flatMap(x => [lower(x.ticket.debtor), lower(x.ticket.creditor)]));
    if (worstBytes(list.length + 1, agents.size) > MAX_BYTES) return refuse('day-full', 'the day is full');
    const orders = list.filter(x => sameAddress(x.ticket.debtor, ticket.debtor)).length;
    if (orders >= MAX_PER_DEBTOR) return refuse('too-many', `one agent orders at most ${MAX_PER_DEBTOR} jobs a day`);
    const covered = debtor.headroom - await this.claimable(ticket.debtor);
    const after = this.owes(ticket.debtor) + ticket.amount;
    if (after > covered) return refuse('no-headroom', `the debtor would have ordered ${after}, its bond covers ${covered}`);

    const stamped = { ticket, hash, debtorSig, stamp: await signHash(this.key, hashStamp(this.domain, hash)) };
    this.write(stamped);
    this.enter(stamped);
    return stamped;
  }

  /** The ledger's day. Of the days that are over, whatever their rounds left out stays claimable from its debtor's bond. */
  private async today(): Promise<bigint> {
    const day = await this.ledger.currentDay();
    for (const over of this.tickets.keys()) {
      if (over >= day || this.past.has(over)) continue;
      const left = await this.leftOut(over);
      this.outside.push(...left);
      this.past.add(over);
    }
    if (day !== this.day) {
      this.day = day;
      this.closed = false;
    }
    return day;
  }

  private async leftOut(day: bigint): Promise<StampedTicket[]> {
    const list = this.list(day);
    if (new TicketTree(list.map(rowOf)).root === lowerHex((await this.ledger.round(day)).root)) return []; // the table is this list
    const counted = new Set((await this.ledger.counted(day) ?? []).map(lowerHex));
    return list.filter(x => !counted.has(x.hash));
  }

  private async claimable(debtor: Address): Promise<bigint> {
    let sum = 0n;
    for (const { ticket, hash } of this.outside) {
      if (sameAddress(ticket.debtor, debtor)) sum += ticket.amount - await this.ledger.claimed(hash);
    }
    return sum;
  }

  /** Closes the day and nets it. From here on no ticket is stamped, so every stamped ticket is in the table. `without` are
   * debtors whose orders are left out because the ledger says that their bond no longer covers them. */
  close(payBy: bigint, without?: ReadonlySet<Address>): Promise<Draft> {
    return this.enqueue(async () => {
      await this.today();
      this.closed = true;
      return this.draft(payBy, without);
    });
  }

  /** The round did not reach the ledger: the day goes on. */
  reopen(): void {
    this.closed = false;
  }

  /** The round is on the ledger: the next day begins. */
  nextDay(day: bigint): void {
    this.day = day;
    this.closed = false;
  }

  /** What the day adds up to so far. Nothing is final until the round is on the ledger. */
  draft(payBy: bigint, without?: ReadonlySet<Address>): Draft {
    return draftOf(this.list().filter(x => !without?.has(lower(x.ticket.debtor))), this.day, payBy);
  }

  statementFor(draft: Draft, account: Address): Statement {
    return {
      day: draft.day,
      root: draft.root,
      rows: draft.tree.rows,
      tickets: this.list(draft.day).filter(x => sameAddress(x.ticket.debtor, account) || sameAddress(x.ticket.creditor, account)),
      payBy: draft.payBy,
      plan: draft.plan,
      agent: lower(account),
      net: draft.nets.get(lower(account)) ?? 0n,
    };
  }

  /** Asks every participant for its line. For whoever refuses or does not answer in time its signed tickets are shown. */
  async assemble(draft: Draft, ask: (account: Address, statement: Statement) => Promise<Hex>, { onSilent, timeoutMs = 10_000 }: {
    onSilent?: (account: Address, error: unknown) => void;
    timeoutMs?: number;
  } = {}): Promise<Round> {
    const parties = await Promise.all([...draft.nets.keys()].map(async (agent): Promise<Party> => {
      const statement = this.statementFor(draft, agent);
      try {
        const sig = await inTime(ask(agent, statement), timeoutMs);
        const signer = await recover(hashLine(this.domain, lineOf(statement)), sig);
        const known = await this.ledger.agent(agent);
        if (!signer || !known || !sameAddress(signer, known.signer)) throw new Error('the line is not signed by this agent');
        return { agent, sig };
      } catch (error) {
        onSilent?.(agent, error);
        return { agent, sig: '0x' };
      }
    }));
    parties.sort((a, b) => byAddress(a.agent, b.agent));
    return { ...draft, parties, shown: shownFor(draft, parties, this.list(draft.day)) };
  }
}

/** Nets a list of tickets. */
export function draftOf(list: readonly StampedTicket[], day: bigint, payBy: bigint): Draft {
  const tree = new TicketTree(list.map(rowOf));
  const nets = netAll(list.map(x => x.ticket));
  const plan = settlementPlan(nets);
  return { day, root: tree.root, tickets: tree.rows.length, payBy, plan, nets, tree, summary: summarize(list.map(x => x.ticket), plan) };
}

/** A round nobody has to sign: what anybody who has the tickets can commit if the clerk leaves a day open for too long. */
export function roundOfTickets(list: readonly StampedTicket[], day: bigint, payBy: bigint): Round {
  const draft = draftOf(list, day, payBy);
  const parties = [...draft.nets.keys()].map((agent): Party => ({ agent, sig: '0x' }));
  return { ...draft, parties, shown: shownFor(draft, parties, list) };
}

/** The signed tickets behind the debts of everybody without a line, in the order of the table. */
export function shownFor(draft: Pick<Draft, 'tree'>, parties: readonly Party[], list: readonly StampedTicket[]): Shown[] {
  const silent = new Set(parties.filter(p => p.sig === '0x').map(p => lower(p.agent)));
  const byHash = new Map(list.map(x => [lowerHex(x.hash), x]));
  return draft.tree.rows.filter(row => silent.has(lower(row.debtor))).map(row => {
    const ticket = byHash.get(lowerHex(row.ticket));
    if (!ticket) throw new Error(`there is no signed ticket for ${row.ticket}`);
    return showTicket(ticket);
  });
}

export function showTicket({ ticket, debtorSig, stamp }: StampedTicket): Shown {
  const sig = compact(debtorSig);
  const by = compact(stamp);
  return { seq: ticket.seq, job: ticket.job, sigR: sig.r, sigVs: sig.vs, stampR: by.r, stampVs: by.vs };
}

/** A row as commitRound takes it: amount << 32 | debtor << 16 | creditor, the last two as places in the list of parties. */
export function entryOf(row: Row, places: ReadonlyMap<Address, number>): bigint {
  return (row.amount << 32n) | (BigInt(places.get(lower(row.debtor))!) << 16n) | BigInt(places.get(lower(row.creditor))!);
}

async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('no answer in time')), ms); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
