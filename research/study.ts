/** npm run research: how far does netting shrink a day of small payments, and where does it not help?
 *
 * Simulated days (seeded, so every run gives the same numbers) over different ways of working together, compared with
 * one HSP payment per job and with batching per pair of agents, which is what bilateral schemes such as x402 batch
 * settlement can do. Gas is measured on a local chain with the real contract. Writes research/results.json and
 * docs/RESEARCH.md. */
import { writeFileSync } from 'node:fs';
import { encodeFunctionData, size } from 'viem';
import { startAnvil } from '../src/chain/anvil.ts';
import { LEDGER_ABI, commitArgs, connect, testAccount } from '../src/chain/ledger.ts';
import { closeDay, openMarket, trade, USD } from '../src/chain/setup.ts';
import { CENT, MAX_BYTES, worstBytes, type Round } from '../src/clerk/clerk.ts';
import { netAll, settlementPlan } from '../src/core/netting.ts';
import type { Address, Hex } from '../src/core/types.ts';
import { seeded } from '../src/village/villagers.ts';

type Job = { hirer: number; provider: number; cents: number };
type Graph = { name: string; what: string; job: (n: number, random: () => number, setup: number[]) => [number, number] };

const other = (n: number, not: number, random: () => number) => (not + 1 + Math.floor(random() * (n - 1))) % n;

const GRAPHS: Graph[] = [
  {
    name: 'village', what: 'everybody sells one thing and needs four others (like the demo)',
    job: (n, random) => {
      const hirer = Math.floor(random() * n);
      const need = Math.floor(random() * Math.min(4, n - 1));
      return [hirer, (hirer + 1 + (need * 7 + hirer * 3) % (n - 1)) % n];
    },
  },
  { name: 'random', what: 'anybody hires anybody', job: (n, random) => { const h = Math.floor(random() * n); return [h, other(n, h, random)]; } },
  {
    name: 'ring', what: 'a supply chain that closes: each hires the next, one job in five goes elsewhere',
    job: (n, random) => { const h = Math.floor(random() * n); return [h, random() < 0.8 ? (h + 1) % n : other(n, h, random)]; },
  },
  {
    name: 'stars', what: 'a few popular providers get most of the work (power law), everybody hires',
    job: (n, random) => {
      const h = Math.floor(random() * n);
      for (;;) {
        const p = Math.min(n - 1, Math.floor(n * Math.pow(random(), 3)));
        if (p !== h) return [h, p];
      }
    },
  },
  {
    name: 'layers', what: 'one-way: users hire apps, apps hire tools, tools hire one model provider',
    job: (n, random) => {
      const provider = 0;
      const tools = Math.max(1, Math.floor(n * 0.2));
      const apps = Math.max(1, Math.floor(n * 0.3));
      const users = n - 1 - tools - apps;
      const layer = random();
      if (layer < 1 / 3) return [1 + tools + apps + Math.floor(random() * users), 1 + tools + Math.floor(random() * apps)];
      if (layer < 2 / 3) return [1 + tools + Math.floor(random() * apps), 1 + Math.floor(random() * tools)];
      return [1 + Math.floor(random() * tools), provider];
    },
  },
  { name: 'one seller', what: 'one-way: everybody buys from a single provider', job: (n, random) => [1 + Math.floor(random() * (n - 1)), 0] },
];

const SIZES = [5, 10, 20, 50, 100];
const JOBS_PER_AGENT = 30;
const DAYS = 200;
const address = (n: number) => `0x${(n + 1).toString(16).padStart(40, '0')}` as Address;

function day(graph: Graph, n: number, seed: number): Job[] {
  const random = seeded(seed);
  return Array.from({ length: n * JOBS_PER_AGENT }, () => {
    const [hirer, provider] = graph.job(n, random, []);
    return { hirer, provider, cents: 1 + Math.floor(random() * 12) };
  });
}

/** How many tickets one clearing takes: the round must fit into a transaction even if nobody signs. */
function most(agents: number): number {
  let tickets = 0;
  while (worstBytes(tickets + 1, agents) <= MAX_BYTES) tickets++;
  return tickets;
}

function measure(jobs: Job[], n: number) {
  const gross = jobs.reduce((s, j) => s + j.cents, 0);
  const pairs = new Set(jobs.map(j => `${j.hirer}>${j.provider}`));
  const both = new Map<string, number>();
  for (const j of jobs) {
    const [a, b] = j.hirer < j.provider ? [j.hirer, j.provider] : [j.provider, j.hirer];
    both.set(`${a}/${b}`, (both.get(`${a}/${b}`) ?? 0) + (j.hirer === a ? j.cents : -j.cents));
  }
  const bilateral = [...both.values()].filter(x => x !== 0);

  // Pumasi clears as often as the day needs. Its bonds have to cover the orders between two clearings, because the clerk
  // counts orders and not nets; prepaid channels lock the whole day's orders, split up by pair.
  const clearings = Math.ceil(jobs.length / most(n));
  const bond = new Array<number>(n).fill(0);
  let payments = 0;
  let moved = 0;
  for (let k = 0; k < clearings; k++) {
    const part = jobs.slice(Math.floor((k * jobs.length) / clearings), Math.floor(((k + 1) * jobs.length) / clearings));
    const plan = settlementPlan(netAll(part.map(j => ({ debtor: address(j.hirer), creditor: address(j.provider), amount: BigInt(j.cents) }))));
    payments += new Set(plan.map(p => p.from)).size;
    moved += Number(plan.reduce((s, p) => s + p.amount, 0n));
    const orders = new Array<number>(n).fill(0);
    for (const j of part) orders[j.hirer] += j.cents;
    orders.forEach((x, i) => { bond[i] = Math.max(bond[i], x); });
  }

  // The deepest an agent is in the red during the day is the working capital for paying every job at once.
  const running = new Array<number>(n).fill(0);
  const deepest = new Array<number>(n).fill(0);
  for (const j of jobs) {
    running[j.hirer] -= j.cents;
    running[j.provider] += j.cents;
    deepest[j.hirer] = Math.min(deepest[j.hirer], running[j.hirer]);
  }
  return {
    jobs: jobs.length, gross, pairPayments: pairs.size, bilateralPayments: bilateral.length, clearings, payments, moved,
    bilateralMoved: bilateral.reduce((s, x) => s + Math.abs(x), 0), cash: deepest.reduce((s, x) => s - x, 0), bond: bond.reduce((s, x) => s + x, 0),
  };
}

type Row = ReturnType<typeof measure>;
const average = (rows: Row[], key: keyof Row) => rows.reduce((s, r) => s + r[key], 0) / rows.length;

const results: Record<string, unknown>[] = [];
for (const graph of GRAPHS) {
  for (const n of SIZES) {
    const rows = Array.from({ length: DAYS }, (_, d) => measure(day(graph, n, 1000 * n + d), n));
    results.push({
      graph: graph.name, agents: n, jobs: n * JOBS_PER_AGENT,
      pairPayments: average(rows, 'pairPayments'), bilateralPayments: average(rows, 'bilateralPayments'),
      clearings: average(rows, 'clearings'), payments: average(rows, 'payments'),
      grossUsd: average(rows, 'gross') / 100, bilateralMovedUsd: average(rows, 'bilateralMoved') / 100, movedUsd: average(rows, 'moved') / 100,
      cashUsd: average(rows, 'cash') / 100, bondUsd: average(rows, 'bond') / 100, channelsUsd: average(rows, 'gross') / 100,
    });
  }
}

// ------------------------------------------------------------------ gas on a local chain
type Gas = {
  agents: number; tickets: number; transfers: number; payers: number; commit: number; collect: number; receipt: number;
  silent: number; silentTickets: number; allSilent: number; bytes: number; allSilentBytes: number;
};
const gas: Gas[] = [];
const bytes = (round: Round) => size(encodeFunctionData({ abi: LEDGER_ABI, functionName: 'commitRound', args: commitArgs(round) }));
let transfer = 0; // into an empty pay box
let between = 0; // from agent to agent
const anvil = await startAnvil({ port: 8660, accounts: 70 });
try {
  const chain = connect(anvil.url);
  for (const n of [5, 10, 20, 40]) {
    const market = await openMarket(chain, { agents: n, bond: 20n * USD, purse: 100n * USD });
    const random = seeded(n);
    const village = GRAPHS[0];
    for (let i = 0; i < n * 10; i++) {
      const [hirer, provider] = village.job(n, random, []);
      await trade(market, hirer, provider, BigInt(1 + Math.floor(random() * 12)) * CENT, { i });
    }
    const snapshot = await chain.dev.snapshot();
    const quiet = market.members[0];
    const silent = await closeDay(market, { ask: (a, sign) => (a === quiet.account ? Promise.reject(new Error('silent')) : sign()) });
    const silentTickets = silent.round.shown.length;
    await chain.dev.revert({ id: snapshot });
    market.clerk.nextDay(1n);
    const again = await chain.dev.snapshot();
    const nobody = await closeDay(market, { ask: () => Promise.reject(new Error('silent')) });
    await chain.dev.revert({ id: again });
    market.clerk.nextDay(1n);
    const { round, receipt } = await closeDay(market);
    between ||= Number((await market.token.send(quiet.wallet, 'transfer', [market.members[1].account, 1n])).gasUsed);
    const payers = [...new Set(round.plan.map(p => p.from))];
    let collect = 0;
    let noted = 0;
    for (const payer of payers) {
      const member = market.memberOf(payer);
      const { open } = await market.ledger.bill(1n, payer);
      const sent = await market.token.send(member.wallet, 'transfer', [await market.ledger.payBox(1n, payer), open]);
      transfer ||= Number(sent.gasUsed);
      collect += Number((await market.ledger.collect(testAccount(0), 1n, payer)).gasUsed);
    }
    for (const t of await market.ledger.transfers(1n)) {
      const payee = market.memberOf(t.to);
      const txHash = `0x${'ab'.repeat(32)}` as Hex;
      const sig = await payee.agent.signReceipt(
        { day: 1n, index: t.index, from: t.from, to: t.to, amount: t.amount, paymentRequestId: 'PUMASI-DAY1-PAY', txHash },
        { finalized: true, amount: t.amount, to: payee.account });
      noted += Number((await market.ledger.confirmPaid(testAccount(0), 1n, t.index, 'PUMASI-DAY1-PAY', txHash, sig)).gasUsed);
    }
    gas.push({
      agents: n, tickets: round.tickets, transfers: round.plan.length, payers: payers.length, commit: Number(receipt.gasUsed),
      collect: Math.round(collect / payers.length), receipt: Math.round(noted / round.plan.length),
      silent: Number(silent.receipt.gasUsed), silentTickets, allSilent: Number(nobody.receipt.gasUsed),
      bytes: bytes(round), allSilentBytes: bytes(nobody.round),
    });
  }
} finally {
  await anvil.stop();
}

// ------------------------------------------------------------------ write it down
const root = new URL('..', import.meta.url);
writeFileSync(new URL('research/results.json', root), `${JSON.stringify({ days: DAYS, jobsPerAgent: JOBS_PER_AGENT, results, gas, transfer, between }, null, 1)}\n`);

const whole = (x: unknown) => Math.round(Number(x)).toLocaleString('en');
const usd = (x: unknown) => `$${Number(x).toFixed(2)}`;
const percent = (a: unknown, b: unknown) => `${((100 * Number(a)) / Number(b)).toFixed(Number(a) / Number(b) < 0.1 ? 1 : 0)}%`;
const at = (graph: string, n: number) => results.find(r => r.graph === graph && r.agents === n)!;
const table = (head: string[], rows: string[][]) =>
  `| ${head.join(' | ')} |\n|${head.map((_, i) => (i ? '---:' : '---')).join('|')}|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;

const payments = table(
  ['Way of working', 'Agents', 'Jobs', 'Per-job payments', 'Batched per pair', 'Netted per pair', 'Clearings', 'Pumasi', 'Approvals per job → Pumasi'],
  GRAPHS.flatMap(g => [10, 50].map(n => {
    const r = at(g.name, n);
    return [g.name, String(n), whole(r.jobs), whole(r.jobs), whole(r.pairPayments), whole(r.bilateralPayments), whole(r.clearings), `**${whole(r.payments)}**`,
      `${whole(2 * Number(r.jobs))} → ${whole(2 * Number(r.payments))}`];
  })));
const money = table(
  ['Way of working (20 agents)', 'Worth of work', 'Moved, netted per pair', 'Moved, Pumasi', 'Share of the work', 'Cash to pay every job at once', 'Bonds for Pumasi', 'Prepaid channels lock'],
  GRAPHS.map(g => {
    const r = at(g.name, 20);
    return [g.name, usd(r.grossUsd), usd(r.bilateralMovedUsd), `**${usd(r.movedUsd)}**`, percent(r.movedUsd, r.grossUsd), usd(r.cashUsd), usd(r.bondUsd), usd(r.channelsUsd)];
  }));
const sizes = table(
  ['Village', ...SIZES.map(n => `${n} agents`)],
  [
    ['jobs a day', ...SIZES.map(n => whole(at('village', n).jobs))],
    ['batched per pair', ...SIZES.map(n => whole(at('village', n).pairPayments))],
    ['clearings a day', ...SIZES.map(n => whole(at('village', n).clearings))],
    ['Pumasi payments', ...SIZES.map(n => `**${whole(at('village', n).payments)}**`)],
    ['money moved', ...SIZES.map(n => percent(at('village', n).movedUsd, at('village', n).grossUsd))],
  ]);
const wholeDay = (g: Gas) => g.commit + g.payers * (transfer + g.collect) + g.transfers * g.receipt;
const gasTable = table(
  ['Agents', 'Tickets', 'Payers', 'commitRound, all sign', 'one agent silent (its tickets)', 'everybody silent', 'collect, per payer', 'receipt, per payee', 'Whole day', 'One transfer per job'],
  gas.map(g => [String(g.agents), whole(g.tickets), String(g.payers), whole(g.commit), `${whole(g.silent)} (${g.silentTickets})`, whole(g.allSilent), whole(g.collect), whole(g.receipt),
    `**${whole(wholeDay(g))}**`, whole(g.tickets * between)]));
const byteTable = table(
  ['Agents', 'Tickets', 'Bytes, all sign', 'Bytes, everybody silent', 'A clearing takes at most'],
  gas.map(g => [String(g.agents), whole(g.tickets), whole(g.bytes), whole(g.allSilentBytes), `${whole(most(g.agents))} tickets`]));

const biggest = gas.at(-1)!;
const shownGas = Math.round((biggest.allSilent - biggest.commit) / biggest.tickets / 100) * 100;
const v10 = at('village', 10);
const one = at('one seller', 20);
writeFileSync(new URL('docs/RESEARCH.md', root), `# How much does netting save, and when does it not?

Generated by \`npm run research\` (\`research/study.ts\`). Every number below comes from that script; the seeds are fixed, so it
prints the same numbers every time (gas within a few dozen units, because timestamps are part of the data). ${DAYS} simulated days per row, ${JOBS_PER_AGENT} jobs per agent and day, 1 to 12 cents per job.

- **Per-job payments**: one HSP payment for every job.
- **Batched per pair**: one payment a day for every pair (hirer, provider). This is what bilateral batching can reach.
- **Netted per pair**: as above, but the two directions of a pair cancel.
- **Pumasi**: multilateral netting. One HSP payment per agent that owes something at a clearing, however many it owes. A clearing is one
  transaction and takes about 450 tickets with ten agents (see below), so busier days clear more than once.

The simulation says nothing about whether agents will really work in these patterns. It shows what follows if they do.

## Payments and approvals

The HSP guide asks for two explicit approvals per payment, before signing and before submitting. (It also asks to confirm three
order fields one by one; those are not counted here, which favours per-job payments.)

${payments}
${sizes}
## Money

${money}
"Cash to pay every job at once" is the sum of how deep each agent is in the red at its worst moment of the day. "Bonds for Pumasi" is
everything the agents order between two clearings (two a day in this table, and the bills paid in between): the clerk stamps a ticket
only if the debtor's bond covers all of its open orders, because nobody knows yet which of them will cancel. The bills are paid on
top of that. So **Pumasi needs more money than paying at once.** What it saves is payments, approvals and money that moves. Against prepaid channels it has one bond for
every partner instead of a deposit for each, and clearing more often makes it smaller.

## Gas

Measured on a local chain with this repository's contract and test token. A transfer of that token from agent to agent costs ${whole(between)}
gas, the first one into a pay box ${whole(transfer)}; the real USDC costs more. "Whole day" = commit + one transfer and one \`collect\` per payer +
one receipt per payee. "One transfer per job" counts the transfer from agent to agent and nothing else.

${gasTable}
A round is one transaction, and it has to fit even if nobody signs. A ticket takes 64 bytes of it, and 192 more if its debtor is
silent; it then costs about ${whole(shownGas)} gas more. Nodes pass on transactions of up to 131,072 bytes, so the clerk stops stamping before
the worst case of the day would exceed ${whole(MAX_BYTES)} bytes, and no debtor gets more than 64 stamps a day. A fuller market clears more than
once a day.

${byteTable}
In the HSP flow the platform can pay the gas of the payment itself; the commit, collect and receipt calls are paid by whoever sends them.

## Where it does not help

- **One seller**: everybody owes the same provider, nothing is circular. With 20 agents Pumasi needs ${whole(one.payments)} payments and moves ${percent(one.movedUsd, one.grossUsd)} of
  the money; batching per pair once a day needs ${whole(one.pairPayments)}. There the bond is extra effort for nothing.
- **Layers**: one-way work. The agents in the middle pass money through, so part of it cancels, but the users still pay in full.
- **Many agents, the way this contract works now**: ${whole(at('village', 100).jobs)} jobs among 100 agents need ${whole(at('village', 100).clearings)} clearings and ${whole(at('village', 100).payments)} payments; batching per pair
  needs ${whole(at('village', 100).pairPayments)}. A round that is split over several transactions would clear once a day; it is not built.
- **Few jobs**: with one or two jobs a day per agent a ticket, a stamp and a round are more work than paying.
- **Waiting**: creditors are paid at the end of the day and not at once. They are covered by bonds in the meantime, not by cash.

In the village pattern with ten agents, ${whole(v10.jobs)} jobs become ${whole(v10.payments)} payments on average and ${percent(v10.movedUsd, v10.grossUsd)} of the money still moves.
`);
console.log(payments, '\n', sizes, '\n', money, '\n', gasTable, '\n', byteTable);
