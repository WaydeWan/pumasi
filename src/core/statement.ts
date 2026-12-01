import { hashPlan } from './eip712.ts';
import { isSorted, rootOf, rowOf, sameRow } from './merkle.ts';
import { netAll } from './netting.ts';
import {
  byAddress, lower, lowerHex, sameAddress, type Address, type Hex, type Line, type SignedTicket, type StampedTicket, type Statement,
} from './types.ts';

/** `values` are the numbers and addresses behind the sentence, for a page that says it in another language. */
export type Problem = { code: ProblemCode; detail: string; values?: Record<string, string> };
export type ProblemCode =
  | 'wrong-day' | 'rows-unsorted' | 'wrong-root' | 'ticket-missing' | 'ticket-changed' | 'not-my-debt' | 'refused-ticket' | 'wrong-net'
  | 'bad-plan' | 'bad-deadline';

/** A day at least, as on the ledger. */
export const MIN_PAY_WINDOW = 86_400n;
export const MAX_PAY_WINDOW = 7n * 86_400n;

export type Known = {
  /** The agent's stamped tickets. */
  held: readonly StampedTicket[];
  /** Every ticket the agent ever signed, stamped or not, by its hash. */
  signed: ReadonlyMap<Hex, SignedTicket>;
  /** Tickets for which it has the clerk's signed refusal. */
  refused?: ReadonlySet<Hex>;
  /** The day the ledger has open. */
  day: bigint;
  now: bigint;
};

/** Everything an agent checks before it signs its line. A credit it does not know is no reason to refuse: it costs the
 * agent nothing, and the debtor vouches for it. */
export function checkStatement(statement: Statement, { held, signed, refused, day, now }: Known): Problem[] {
  const problems: Problem[] = [];
  const add = (code: ProblemCode, detail: string, values?: Record<string, string>) => problems.push({ code, detail, values });
  const me = statement.agent;
  const { rows } = statement;

  if (statement.day !== day) add('wrong-day', `the statement is for day ${statement.day}, the ledger has day ${day} open`);
  if (!isSorted(rows)) add('rows-unsorted', 'the table is not strictly sorted, so a ticket could appear twice');
  if (lowerHex(rootOf(rows)) !== lowerHex(statement.root)) add('wrong-root', 'the root does not belong to the table');

  const table = new Map(rows.map(row => [lowerHex(row.ticket), row]));
  const reported = new Set<Hex>();
  for (const { ticket, hash } of held) {
    if (ticket.day !== statement.day) continue;
    const row = table.get(lowerHex(hash));
    if (row && sameRow(row, rowOf({ ticket, hash }))) continue;
    reported.add(lowerHex(hash));
    const owing = sameAddress(ticket.debtor, me);
    const other = owing ? ticket.creditor : ticket.debtor;
    add(
      row ? 'ticket-changed' : 'ticket-missing',
      `${owing ? 'my debt to' : 'my income from'} ${short(other)}, ticket ${ticket.seq} over ${ticket.amount} units, ${
        row ? 'was changed in the table' : 'is not in the table'}`,
      { other, amount: ticket.amount.toString(), seq: ticket.seq.toString() },
    );
  }
  // A debt is mine if I signed exactly this, for this day. A hash alone says nothing: it may be of an old ticket, or of one
  // whose stamp never arrived, with another amount next to it.
  for (const row of rows) {
    if (!sameAddress(row.debtor, me) || reported.has(lowerHex(row.ticket))) continue;
    if (refused?.has(lowerHex(row.ticket))) {
      add('refused-ticket', `the table counts my ticket to ${short(row.creditor)} over ${row.amount} units, which the clerk refused in writing`,
        { other: row.creditor, amount: row.amount.toString() });
      continue;
    }
    const mine = signed.get(lowerHex(row.ticket));
    if (mine && mine.ticket.day === statement.day && sameRow(row, rowOf(mine))) continue;
    add('not-my-debt', `the table says that I owe ${short(row.creditor)} ${row.amount} units, but I never signed that ticket`,
      { other: row.creditor, amount: row.amount.toString() });
  }

  const nets = netAll(rows);
  const net = nets.get(lower(me)) ?? 0n;
  if (net !== statement.net) {
    add('wrong-net', `the table adds up to ${net} for me, the statement says ${statement.net}`,
      { mine: net.toString(), theirs: statement.net.toString() });
  }
  const planProblem = checkPlan(statement, nets);
  if (planProblem) add('bad-plan', planProblem);
  if (statement.payBy < now + MIN_PAY_WINDOW || statement.payBy > now + MAX_PAY_WINDOW) {
    add('bad-deadline', 'the payment deadline is outside the allowed window');
  }
  return problems;
}

/** Debtors only pay, creditors only receive, and everybody's payments add up to its net. */
function checkPlan({ plan, agent }: Statement, nets: ReadonlyMap<Address, bigint>): string | undefined {
  const me = lower(agent);
  const sums = new Map<Address, bigint>();
  for (const [i, pay] of plan.entries()) {
    const before = plan[i - 1];
    const from = lower(pay.from);
    const to = lower(pay.to);
    if (pay.amount <= 0n || from === to) return 'a payment is empty or goes to its own sender';
    if (before && (byAddress(before.from, from) || byAddress(before.to, to)) >= 0) return 'the payments are not sorted';
    if ((nets.get(from) ?? 0n) >= 0n) return from === me ? 'I am asked to pay although I do not owe anything' : `${short(from)} pays without owing anything`;
    if ((nets.get(to) ?? 0n) <= 0n) return to === me ? 'money would take a detour through me' : `${short(to)} is paid without having earned anything`;
    sums.set(from, (sums.get(from) ?? 0n) - pay.amount);
    sums.set(to, (sums.get(to) ?? 0n) + pay.amount);
  }
  for (const [who, net] of nets) {
    const sum = sums.get(who) ?? 0n;
    if (sum !== net) return `${who === me ? 'my payments' : `the payments of ${short(who)}`} add up to ${sum}, the net is ${net}`;
  }
  return undefined;
}

export const lineOf = (statement: Statement): Line => ({
  day: statement.day,
  root: statement.root,
  tickets: statement.rows.length,
  payBy: statement.payBy,
  plan: hashPlan(statement.plan),
  agent: statement.agent,
  net: statement.net,
});

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
