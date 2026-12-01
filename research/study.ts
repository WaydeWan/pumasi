/** npm run research: how far does netting shrink a day of small payments, and where does it not help?
 *
 * Simulated days (seeded, so every run gives the same numbers) over different ways of working together, compared with
 * one HSP payment per job and with batching per pair of agents, which is what bilateral schemes such as x402 batch
 * settlement can do. Gas is measured on a local chain with the real contract. Writes research/results.json and
 * docs/RESEARCH.md. */
import { writeFileSync } from 'node:fs';
import { startAnvil } from '../src/chain/anvil.ts';
import { connect, testAccount } from '../src/chain/ledger.ts';
import { closeDay, openMarket, trade, USD } from '../src/chain/setup.ts';
import { CENT } from '../src/clerk/clerk.ts';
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

function measure(jobs: Job[], n: number) {
  const tickets = jobs.map(j => ({ debtor: address(j.hirer), creditor: address(j.provider), amount: BigInt(j.cents) }));
  const nets = netAll(tickets);
  const plan = settlementPlan(nets);
  const gross = jobs.reduce((s, j) => s + j.cents, 0);
  const pairs = new Set(jobs.map(j => `${j.hirer}>${j.provider}`));
  const both = new Map<string, number>();
  for (const j of jobs) {
    const [a, b] = j.hirer < j.provider ? [j.hirer, j.provider] : [j.provider, j.hirer];
    both.set(`${a}/${b}`, (both.get(`${a}/${b}`) ?? 0) + (j.hirer === a ? j.cents : -j.cents));
  }
  const bilateral = [...both.values()].filter(x => x !== 0);
  const payers = new Set(plan.map(p => p.from)).size;

  // Cash: the deepest an agent is in the red during the day. Paying every job at once needs it as working capital,
  // Pumasi needs it as bond. Prepaid channels need the whole day's outflow of every pair up front.
  const running = new Array<number>(n).fill(0);
  const deepest = new Array<number>(n).fill(0);
  for (const j of jobs) {
    running[j.hirer] -= j.cents;
    running[j.provider] += j.cents;
    deepest[j.hirer] = Math.min(deepest[j.hirer], running[j.hirer]);
  }
  return {
    jobs: jobs.length, gross, pairPayments: pairs.size, bilateralPayments: bilateral.length, payments: payers,
    moved: Number(plan.reduce((s, p) => s + p.amount, 0n)), bilateralMoved: bilateral.reduce((s, x) => s + Math.abs(x), 0),
    cash: deepest.reduce((s, x) => s - x, 0),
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
      pairPayments: average(rows, 'pairPayments'), bilateralPayments: average(rows, 'bilateralPayments'), payments: average(rows, 'payments'),
      grossUsd: average(rows, 'gross') / 100, bilateralMovedUsd: average(rows, 'bilateralMoved') / 100, movedUsd: average(rows, 'moved') / 100,
      cashUsd: average(rows, 'cash') / 100, channelsUsd: average(rows, 'gross') / 100,
    });
  }
}

// ------------------------------------------------------------------ gas on a local chain
type Gas = { agents: number; tickets: number; transfers: number; payers: number; commit: number; collect: number; receipt: number; silent: number; silentTickets: number; allSilent: number; allShown: number };
const gas: Gas[] = [];
let transfer = 0;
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
    const silentTickets = silent.round.parties.find(p => p.agent === quiet.account)!.shown.length;
    await chain.dev.revert({ id: snapshot });
    market.clerk.nextDay(1n);
    const again = await chain.dev.snapshot();
    const nobody = await closeDay(market, { ask: () => Promise.reject(new Error('silent')) });
    const allShown = nobody.round.parties.reduce((s, p) => s + p.shown.length, 0);
    await chain.dev.revert({ id: again });
    market.clerk.nextDay(1n);
    const { round, receipt } = await closeDay(market);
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
      silent: Number(silent.receipt.gasUsed), silentTickets, allSilent: Number(nobody.receipt.gasUsed), allShown,
    });
  }
} finally {
  await anvil.stop();
}

// ------------------------------------------------------------------ write it down
const root = new URL('..', import.meta.url);
writeFileSync(new URL('research/results.json', root), `${JSON.stringify({ days: DAYS, jobsPerAgent: JOBS_PER_AGENT, results, gas, transfer }, null, 1)}\n`);

const whole = (x: unknown) => Math.round(Number(x)).toLocaleString('en');
const usd = (x: unknown) => `$${Number(x).toFixed(2)}`;
const percent = (a: unknown, b: unknown) => `${((100 * Number(a)) / Number(b)).toFixed(Number(a) / Number(b) < 0.1 ? 1 : 0)}%`;
const at = (graph: string, n: number) => results.find(r => r.graph === graph && r.agents === n)!;
const table = (head: string[], rows: string[][]) =>
  `| ${head.join(' | ')} |\n|${head.map((_, i) => (i ? '---:' : '---')).join('|')}|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;

const payments = table(
  ['Way of working', 'Agents', 'Jobs', 'Per-job payments', 'Batched per pair', 'Netted per pair', 'Pumasi', 'Approvals per job → Pumasi'],
  GRAPHS.flatMap(g => [10, 50].map(n => {
    const r = at(g.name, n);
    return [g.name, String(n), whole(r.jobs), whole(r.jobs), whole(r.pairPayments), whole(r.bilateralPayments), `**${whole(r.payments)}**`,
      `${whole(2 * Number(r.jobs))} → ${whole(2 * Number(r.payments))}`];
  })));
const money = table(
  ['Way of working (20 agents)', 'Worth of work', 'Moved, netted per pair', 'Moved, Pumasi', 'Share of the work', 'Bonds needed', 'Prepaid channels would lock'],
  GRAPHS.map(g => {
    const r = at(g.name, 20);
    return [g.name, usd(r.grossUsd), usd(r.bilateralMovedUsd), `**${usd(r.movedUsd)}**`, percent(r.movedUsd, r.grossUsd), usd(r.cashUsd), usd(r.channelsUsd)];
  }));
const sizes = table(
  ['Village', ...SIZES.map(n => `${n} agents`)],
  [
    ['jobs a day', ...SIZES.map(n => whole(at('village', n).jobs))],
    ['batched per pair', ...SIZES.map(n => whole(at('village', n).pairPayments))],
    ['Pumasi payments', ...SIZES.map(n => `**${whole(at('village', n).payments)}**`)],
    ['money moved', ...SIZES.map(n => percent(at('village', n).movedUsd, at('village', n).grossUsd))],
  ]);
const gasTable = table(
  ['Agents', 'Tickets', 'Payers', 'commitRound, all sign', 'one agent silent (its tickets)', 'everybody silent (tickets shown)', 'collect, per payer', 'receipt, per payee', 'Whole day', 'One transfer per job'],
  gas.map(g => {
    const total = g.commit + g.payers * (transfer + g.collect) + g.transfers * g.receipt;
    return [String(g.agents), whole(g.tickets), String(g.payers), whole(g.commit), `${whole(g.silent)} (${g.silentTickets})`, `${whole(g.allSilent)} (${g.allShown})`, whole(g.collect), whole(g.receipt),
      `**${whole(total)}**`, whole(g.tickets * transfer)];
  }));

const biggest = gas.at(-1)!;
const shownGas = Math.round((biggest.allSilent - biggest.commit) / biggest.allShown / 100) * 100;
const v10 = at('village', 10);
const one = at('one seller', 20);
writeFileSync(new URL('docs/RESEARCH.md', root), `# How much does netting save, and when does it not?

Generated by \`npm run research\` (\`research/study.ts\`). Every number below comes from that script; the seeds are fixed, so it
prints the same numbers every time (gas within a few dozen units, because timestamps are part of the data). ${DAYS} simulated days per row, ${JOBS_PER_AGENT} jobs per agent and day, 1 to 12 cents per job.

- **Per-job payments**: one HSP payment for every job.
- **Batched per pair**: one payment a day for every pair (hirer, provider). This is what bilateral batching can reach.
- **Netted per pair**: as above, but the two directions of a pair cancel.
- **Pumasi**: multilateral netting. One HSP payment per agent that owes something at the end of the day, however many it owes.

The simulation says nothing about whether agents will really work in these patterns. It shows what follows if they do.

## Payments and approvals

The HSP guide asks for two explicit approvals per payment, before signing and before submitting. (It also asks to confirm three
order fields one by one; those are not counted here, which favours per-job payments.)

${payments}
${sizes}
## Money

${money}
"Bonds needed" is the sum of how deep each agent is in the red at its worst moment of the day. It is the same amount of cash an
agent would need to pay every job on the spot, so **Pumasi does not need less money than paying at once**. It needs far less than
prepaid channels, which lock the day's whole outflow of every pair. Clearing more than once a day shrinks the bonds.

## Gas

Measured on a local chain with this repository's contract and test token. A plain transfer of that token costs ${whole(transfer)} gas; the real
USDC costs more. "Whole day" = commit + one transfer and one \`collect\` per payer + one receipt per payee.

${gasTable}
A round is one transaction. A ticket of a silent agent costs about ${whole(shownGas)} gas to show, so on a chain with 30 million gas per
block a round of ${biggest.agents} agents can show about ${whole(Math.floor((30_000_000 - biggest.commit) / shownGas / 100) * 100)} of them. More than that does not fit and is not split up yet.

In the HSP flow the platform can pay the gas of the payment itself; the commit, collect and receipt calls are paid by whoever sends them.

## Where it does not help

- **One seller**: everybody owes the same provider, nothing is circular. With 20 agents Pumasi needs ${whole(one.payments)} payments and moves ${percent(one.movedUsd, one.grossUsd)} of
  the money, exactly what batching per pair does. There the only gain is batching, and the bond is extra effort.
- **Layers**: one-way work. The agents in the middle pass money through, so part of it cancels, but the users still pay in full.
- **Few jobs**: with one or two jobs a day per agent a ticket, a stamp and a round are more work than paying.
- **Waiting**: creditors are paid at the end of the day and not at once. They are covered by bonds in the meantime, not by cash.

In the village pattern with ten agents, ${whole(v10.jobs)} jobs become ${whole(v10.payments)} payments on average and ${percent(v10.movedUsd, v10.grossUsd)} of the money still moves.
`);
console.log(payments, '\n', sizes, '\n', money, '\n', gasTable);
