import { hashPlan } from './eip712.ts';
import { isSorted, rootOf } from './merkle.ts';
import { netAll } from './netting.ts';
import { byAddress, lower, sameAddress, type Address, type Hex, type Line, type Statement, type Ticket } from './types.ts';

/** `values` are the numbers and addresses behind the sentence, for a page that says it in another language. */
export type Problem = { code: ProblemCode; detail: string; values?: Record<string, string> };
export type ProblemCode =
  | 'wrong-day' | 'leaves-unsorted' | 'wrong-root' | 'ticket-missing' | 'wrong-net' | 'bad-plan' | 'bad-deadline';

export const MIN_PAY_WINDOW = 3600n;
export const MAX_PAY_WINDOW = 7n * 86_400n;

/** Everything an agent checks before it signs its line. It needs nothing but its own tickets. */
export function checkStatement(
  statement: Statement,
  own: readonly { ticket: Ticket; hash: Hex }[],
  { day, now }: { day: bigint; now: bigint },
): Problem[] {
  const problems: Problem[] = [];
  const add = (code: ProblemCode, detail: string, values?: Record<string, string>) => problems.push({ code, detail, values });
  const me = statement.agent;

  if (statement.day !== day) add('wrong-day', `the statement is for day ${statement.day}, not ${day}`);
  if (!isSorted(statement.leaves)) add('leaves-unsorted', 'the ticket list is not strictly sorted, so a ticket could appear twice');
  if (rootOf(statement.leaves).toLowerCase() !== statement.root.toLowerCase()) {
    add('wrong-root', 'the root does not belong to the ticket list');
  }
  const listed = new Set(statement.leaves.map(leaf => leaf.toLowerCase()));
  for (const { ticket, hash } of own) {
    if (ticket.day !== day || listed.has(hash.toLowerCase())) continue;
    const owing = sameAddress(ticket.debtor, me);
    const other = owing ? ticket.creditor : ticket.debtor;
    add('ticket-missing', `${owing ? 'my debt to' : 'my income from'} ${short(other)}, ticket ${ticket.seq} over ${ticket.amount} units, is not in the list`,
      { other, amount: ticket.amount.toString(), seq: ticket.seq.toString() });
  }
  const net = netAll(own.filter(x => x.ticket.day === day).map(x => x.ticket)).get(lower(me)) ?? 0n;
  if (net !== statement.net) add('wrong-net', `my tickets add up to ${net}, the statement says ${statement.net}`, { mine: net.toString(), theirs: statement.net.toString() });

  const planProblem = checkPlan(statement, me);
  if (planProblem) add('bad-plan', planProblem);
  if (statement.payBy < now + MIN_PAY_WINDOW || statement.payBy > now + MAX_PAY_WINDOW) {
    add('bad-deadline', 'the payment deadline is outside the allowed window');
  }
  return problems;
}

function checkPlan(statement: Statement, me: Address): string | undefined {
  let mine = 0n;
  for (const [i, pay] of statement.plan.entries()) {
    const before = statement.plan[i - 1];
    if (pay.amount <= 0n || sameAddress(pay.from, pay.to)) return 'a payment is empty or goes to its own sender';
    if (before && (byAddress(before.from, pay.from) || byAddress(before.to, pay.to)) >= 0) return 'the payments are not sorted';
    if (sameAddress(pay.from, me)) {
      if (statement.net >= 0n) return 'I am asked to pay although I do not owe anything';
      mine -= pay.amount;
    }
    if (sameAddress(pay.to, me)) {
      if (statement.net <= 0n) return 'money would take a detour through me';
      mine += pay.amount;
    }
  }
  return mine === statement.net ? undefined : `my payments add up to ${mine}, my net is ${statement.net}`;
}

export const lineOf = (statement: Statement): Line => ({
  day: statement.day,
  root: statement.root,
  tickets: statement.leaves.length,
  payBy: statement.payBy,
  plan: hashPlan(statement.plan),
  agent: statement.agent,
  net: statement.net,
});

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
