import { byAddress, lower, type Address, type Pay, type Ticket } from './types.ts';

export type Nets = Map<Address, bigint>;

/** Multilateral netting: what each agent earned minus what it spent. The sum is always zero. */
export function netAll(tickets: Iterable<Pick<Ticket, 'debtor' | 'creditor' | 'amount'>>): Nets {
  const nets: Nets = new Map();
  const add = (who: Address, amount: bigint) => nets.set(who, (nets.get(who) ?? 0n) + amount);
  for (const ticket of tickets) {
    add(lower(ticket.debtor), -ticket.amount);
    add(lower(ticket.creditor), ticket.amount);
  }
  return new Map([...nets].sort(([a], [b]) => byAddress(a, b)));
}

const EXACT_LIMIT = 12;

/** Turns nets into few payments: debtors only pay, creditors only receive, everybody ends exactly at its net.
 * Up to 12 unsettled agents the result has the fewest possible transfers: agents are split into as many groups
 * that sum to zero as possible, and a group of k needs k - 1 transfers. Above that the groups are found greedily. */
export function settlementPlan(nets: Nets): Pay[] {
  const open = [...nets].filter(([, net]) => net !== 0n);
  const sum = open.reduce((total, [, net]) => total + net, 0n);
  if (sum !== 0n) throw new Error('the nets do not add up to zero');
  const groups = open.length <= EXACT_LIMIT ? zeroSumGroups(open) : pairs(open);
  return groups.flatMap(payOff).sort((a, b) => byAddress(a.from, b.from) || byAddress(a.to, b.to));
}

type Entry = [Address, bigint];

/** Largest debtor pays largest creditor until the group is even: at most k - 1 payments. */
function payOff(group: Entry[]): Pay[] {
  const left = group.map(([who, net]) => ({ who, net }));
  const pays: Pay[] = [];
  const size = (x: bigint) => (x < 0n ? -x : x);
  const order = (a: { who: Address; net: bigint }, b: { who: Address; net: bigint }) =>
    (size(b.net) > size(a.net) ? 1 : size(b.net) < size(a.net) ? -1 : byAddress(a.who, b.who));
  for (;;) {
    const debtors = left.filter(x => x.net < 0n).sort(order);
    const creditors = left.filter(x => x.net > 0n).sort(order);
    if (!debtors.length) return pays;
    const [debtor] = debtors;
    const exact = creditors.find(c => c.net === -debtor.net) ?? creditors[0];
    const amount = exact.net < -debtor.net ? exact.net : -debtor.net;
    pays.push({ from: debtor.who, to: exact.who, amount });
    debtor.net += amount;
    exact.net -= amount;
  }
}

/** Dynamic programming over subsets: the split into the most groups that each sum to zero. */
function zeroSumGroups(entries: Entry[]): Entry[][] {
  const n = entries.length;
  if (n === 0) return [];
  const full = (1 << n) - 1;
  const sums = new Array<bigint>(full + 1).fill(0n);
  const best = new Int32Array(full + 1);
  const from = new Int32Array(full + 1);
  for (let mask = 1; mask <= full; mask++) {
    const bit = 31 - Math.clz32(mask & -mask);
    sums[mask] = sums[mask & (mask - 1)] + entries[bit][1];
    best[mask] = -1;
    // Drop one member at a time; a mask that sums to zero closes a group.
    for (let i = 0; i < n; i++) {
      if (!(mask & (1 << i))) continue;
      const value = best[mask & ~(1 << i)];
      if (value > best[mask]) {
        best[mask] = value;
        from[mask] = i;
      }
    }
    if (sums[mask] === 0n) best[mask]++;
  }
  const groups: Entry[][] = [];
  let group: Entry[] = [];
  for (let mask = full; mask; mask &= ~(1 << from[mask])) {
    if (sums[mask] === 0n && group.length) {
      groups.push(group);
      group = [];
    }
    group.push(entries[from[mask]]);
  }
  if (group.length) groups.push(group);
  return groups;
}

/** Pairs that cancel exactly, then one group for the rest. */
function pairs(entries: Entry[]): Entry[][] {
  const waiting = new Map<bigint, Entry[]>();
  const groups: Entry[][] = [];
  const rest: Entry[] = [];
  for (const entry of entries) {
    const partner = waiting.get(-entry[1])?.pop();
    if (partner) groups.push([partner, entry]);
    else waiting.set(entry[1], [...(waiting.get(entry[1]) ?? []), entry]);
  }
  for (const list of waiting.values()) rest.push(...list);
  return rest.length ? [...groups, rest] : groups;
}

export type DaySummary = {
  tickets: number;
  gross: bigint;
  /** Money that still moves after netting. */
  netted: bigint;
  transfers: number;
  /** One HSP payment per net debtor. */
  payments: number;
  agents: number;
};

export function summarize(tickets: readonly Ticket[], plan: readonly Pay[]): DaySummary {
  const agents = new Set(tickets.flatMap(t => [lower(t.debtor), lower(t.creditor)]));
  return {
    tickets: tickets.length,
    gross: tickets.reduce((sum, t) => sum + t.amount, 0n),
    netted: plan.reduce((sum, p) => sum + p.amount, 0n),
    transfers: plan.length,
    payments: new Set(plan.map(p => lower(p.from))).size,
    agents: agents.size,
  };
}
