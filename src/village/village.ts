import { EventEmitter } from 'node:events';
import type { Address, Hex } from 'viem';
import { CENT, TicketRejected, type Draft, type Round } from '../clerk/clerk.ts';
import { Refusal } from '../agent/agent.ts';
import { chainNow, closeDay, openMarket, showUsd, trade, USD, type Market, type Member } from '../chain/setup.ts';
import { connect, contractError, type Chain } from '../chain/ledger.ts';
import { lineOf, type Problem } from '../core/statement.ts';
import { rootOf } from '../core/merkle.ts';
import { signHash } from '../core/eip712.ts';
import { lower, sameAddress, type StampedTicket, type Statement } from '../core/types.ts';
import { HspClient, HspError } from '../hsp/client.ts';
import { Declined, checkPrepared, cartFor, newReference, payThroughHsp, type ApprovalCard, type HspPayment, type Step, type Terms } from '../hsp/pay.ts';
import { walletOf } from '../hsp/wallet.ts';
import { doLiveJob, LIVE_JOBS, type LiveResult } from './jobs.ts';
import type { Llm } from './llm.ts';
import { seeded, simulateJob, VILLAGERS, type ServiceKind } from './villagers.ts';

export const TEAM = 'Pumasi';
export type Phase = 'idle' | 'open' | 'closing' | 'committed' | 'cleared';

export type JobView = {
  n: number;
  hirer: string;
  provider: string;
  kind: ServiceKind;
  cents: number;
  hash?: Hex;
  live?: LiveResult;
  rejected?: string;
};

export type BillStatus = 'open' | 'preparing' | 'approve-sign' | 'signing' | 'approve-submit' | 'submitted' | 'settling' | 'paid' | 'failed';
export type BillView = {
  debtor: string;
  total: string;
  box: Address;
  payouts: { index: number; to: string; amount: string; receipt?: Hex }[];
  status: BillStatus;
  steps: { name: string; at: number; detail: Record<string, unknown> }[];
  card?: ApprovalCard;
  payment?: HspPayment;
  collectTx?: Hex;
  error?: string;
};

export type LineView = { agent: string; net: string; signed: boolean; sig?: Hex; problems: Problem[]; tickets: number };
export type RoundView = {
  day: number;
  root: Hex;
  tickets: number;
  tx: Hex;
  block: number;
  gas: number;
  payBy: number;
  gross: string;
  netted: string;
  transfers: { index: number; from: string; to: string; amount: string }[];
};

export type CheatKind = 'drop' | 'inflate' | 'overissue' | 'silent' | 'default' | 'omit' | 'recipient';
export type CheatResult = { kind: CheatKind; steps: { who: string; text: string; ok: boolean }[]; verdict: string };

export const centsOf = (amount: bigint) => Number(amount / CENT);

/** The whole story in one place: a market on a chain, ten agents, a clerk, HSP, and what the page shows of it. */
export class Village extends EventEmitter {
  readonly market: Market;
  readonly hsp: HspClient;
  readonly llm: Llm | undefined;
  readonly paceMs: number;
  readonly lineDelayMs: number;
  readonly hspPollMs: number;
  phase: Phase = 'idle';
  jobs: JobView[] = [];
  lines: LineView[] = [];
  draft: Draft | undefined;
  round: RoundView | undefined;
  roundData: Round | undefined;
  bills: BillView[] = [];
  history: { day: number; jobs: number; gross: string; payments: number; netted: string }[] = [];
  private running = 0;
  private readonly waiting = new Map<string, (yes: boolean) => void>();
  private txQueue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(options: { market: Market; hsp: HspClient; llm?: Llm; paceMs?: number; lineDelayMs?: number; hspPollMs?: number }) {
    super();
    this.market = options.market;
    this.hsp = options.hsp;
    this.llm = options.llm;
    this.paceMs = options.paceMs ?? 60;
    this.lineDelayMs = options.lineDelayMs ?? 220;
    this.hspPollMs = options.hspPollMs ?? 400;
  }

  static async found(url: string, chainId: number): Promise<{ chain: Chain; market: Market }> {
    const chain = connect(url, chainId);
    return { chain, market: await openMarket(chain, { agents: VILLAGERS.length, bond: 3n * USD, purse: 25n * USD, clerkBond: 10n * USD }) };
  }

  stop() { this.stopped = true; }

  // ---------------------------------------------------------------- names
  indexOf = (id: string) => {
    const index = VILLAGERS.findIndex(v => v.id === id);
    if (index < 0) throw new Error(`no villager ${id}`);
    return index;
  };
  member = (id: string): Member => this.market.members[this.indexOf(id)];
  idOf = (account: string) => VILLAGERS[this.market.members.findIndex(m => m.account === lower(account))]?.id ?? account;
  get day() { return Number(this.market.clerk.day); }

  private tell(type: string, data: unknown) { this.emit('event', { type, data }); }
  private setPhase(phase: Phase) {
    this.phase = phase;
    this.tell('phase', { phase, day: this.day });
  }

  // ---------------------------------------------------------------- the day
  async openDay({ jobs = 300, seed = 1009, live = true }: { jobs?: number; seed?: number; live?: boolean } = {}): Promise<void> {
    if (this.phase !== 'idle' && this.phase !== 'cleared') throw new Error('the market is already open');
    Object.assign(this, { jobs: [], lines: [], draft: undefined, round: undefined, roundData: undefined, bills: [] });
    this.setPhase('open');
    const random = seeded(seed + this.day);
    const real = live ? LIVE_JOBS.map(job => this.liveJob(job)) : [];
    this.running = jobs;
    for (let i = 0; i < jobs && !this.stopped && this.phase === 'open'; i++) {
      const job = simulateJob(random);
      await this.work(job.hirer, job.provider, job.kind, job.cents, {
        kind: 'simulated', service: job.kind, hirer: job.hirer, provider: job.provider, price_cents: job.cents, day: this.day, n: i + 1,
      });
      // The market wakes up slowly, then gets busy.
      const pace = this.paceMs * (i < 12 ? 4 : i < 40 ? 2 : 1);
      if (pace > 0) await new Promise(done => setTimeout(done, pace));
    }
    await Promise.all(real);
    this.running = 0;
    this.tell('rush-over', { jobs: this.jobs.length });
  }

  private async liveJob(job: (typeof LIVE_JOBS)[number]) {
    const result = await doLiveJob(job, this.llm);
    if (!result.accepted || this.phase !== 'open') return;
    await this.work(result.hirer, result.provider, result.kind, result.cents, {
      kind: 'live', service: result.kind, hirer: result.hirer, provider: result.provider, price_cents: result.cents,
      brief: result.brief, terms: result.terms, output: result.output, check: result.check, by: result.by, day: this.day,
    }, result);
  }

  private async work(hirer: string, provider: string, kind: ServiceKind, cents: number, record: unknown, live?: LiveResult) {
    const view: JobView = { n: this.jobs.length + 1, hirer, provider, kind, cents, live };
    this.jobs.push(view);
    try {
      view.hash = (await trade(this.market, this.indexOf(hirer), this.indexOf(provider), BigInt(cents) * CENT, record)).hash;
    } catch (error) {
      if (!(error instanceof TicketRejected)) throw error;
      view.rejected = error.code;
    }
    this.tell('job', { ...view, nets: this.nets() });
  }

  nets(): Record<string, number> {
    return Object.fromEntries(VILLAGERS.map(v => [v.id, centsOf(this.market.clerk.net(this.member(v.id).account))]));
  }

  statement(id: string, draft = this.draft): Statement | undefined {
    return draft && this.market.clerk.statementFor(draft, this.member(id).account);
  }

  /** 장날: every agent checks and signs its line, then the round goes to the ledger. */
  async closeDay(): Promise<RoundView> {
    if (this.phase !== 'open') throw new Error('the market is not open');
    if (this.running) throw new Error('the last jobs are still being finished');
    this.setPhase('closing');
    const { market } = this;
    const day = market.clerk.day;
    this.lines = [];
    const now = await chainNow(market.chain);
    this.draft = market.clerk.draft(now + 86_400n);
    this.tell('draft', this.draftView());
    for (const v of VILLAGERS) {
      const statement = this.statement(v.id)!;
      const { agent } = this.member(v.id);
      const problems = agent.review(statement, now);
      const line: LineView = {
        agent: v.id, net: showUsd(statement.net), signed: false, problems, tickets: agent.tickets(day).length,
      };
      if (!problems.length) {
        line.sig = await agent.signLine(statement, now);
        line.signed = true;
      }
      this.lines.push(line);
      this.tell('line', line);
      if (this.lineDelayMs) await new Promise(done => setTimeout(done, this.lineDelayMs));
    }
    const signed = new Map(this.lines.filter(l => l.sig).map(l => [this.member(l.agent).account, l.sig!]));
    const round = await market.clerk.assemble(this.draft, async account => {
      const sig = signed.get(account);
      if (!sig) throw new Error('refused');
      return sig;
    });
    const receipt = await this.tx(() => market.ledger.commit(market.clerkWallet, round));
    market.clerk.nextDay(day + 1n);
    this.roundData = round;
    const transfers = round.plan.map((p, index) => ({ index, from: this.idOf(p.from), to: this.idOf(p.to), amount: showUsd(p.amount) }));
    this.round = {
      day: Number(day), root: round.root, tickets: round.tickets, tx: receipt.transactionHash, block: Number(receipt.blockNumber),
      gas: Number(receipt.gasUsed), payBy: Number(round.payBy), gross: showUsd(round.summary.gross), netted: showUsd(round.summary.netted), transfers,
    };
    this.bills = await Promise.all([...new Set(round.plan.map(p => p.from))].map(async (account): Promise<BillView> => {
      const { total } = await market.ledger.bill(day, account);
      return {
        debtor: this.idOf(account), total: showUsd(total), box: await market.ledger.payBox(day, account), status: 'open', steps: [],
        payouts: round.plan.flatMap((p, index) => (sameAddress(p.from, account)
          ? [{ index, to: this.idOf(p.to), amount: showUsd(p.amount) }] : [])),
      };
    }));
    this.history.push({
      day: Number(day), jobs: round.tickets, gross: this.round.gross, payments: this.bills.length, netted: this.round.netted,
    });
    this.tell('round', { round: this.round, bills: this.bills });
    this.setPhase(this.bills.length ? 'committed' : 'cleared');
    return this.round;
  }

  draftView() {
    if (!this.draft) return undefined;
    return {
      root: this.draft.root, tickets: this.draft.tickets, summary: { ...this.draft.summary, gross: showUsd(this.draft.summary.gross), netted: showUsd(this.draft.summary.netted) },
      nets: Object.fromEntries([...this.draft.nets].map(([account, net]) => [this.idOf(account), showUsd(net)])),
      plan: this.draft.plan.map(p => ({ from: this.idOf(p.from), to: this.idOf(p.to), amount: showUsd(p.amount) })),
    };
  }

  // ---------------------------------------------------------------- paying a bill through HSP
  bill(id: string): BillView {
    const bill = this.bills.find(b => b.debtor === id);
    if (!bill) throw new Error(`${id} has no bill`);
    return bill;
  }

  private show(bill: BillView, status: BillStatus) {
    bill.status = status;
    this.tell('bill', bill);
  }

  /** The owner's answer to an approval card. */
  answer(id: string, step: 'sign' | 'submit', yes: boolean): void {
    const key = `${id}/${step}`;
    const resolve = this.waiting.get(key);
    if (!resolve) throw new Error('nothing is waiting for this answer');
    this.waiting.delete(key);
    resolve(yes);
  }

  async payBill(id: string): Promise<void> {
    const bill = this.bill(id);
    if (bill.status !== 'open' && bill.status !== 'failed') throw new Error('this bill is already being paid');
    const { market } = this;
    const day = BigInt(this.round!.day);
    const debtor = this.member(id);
    bill.steps = [];
    bill.error = undefined;
    this.show(bill, 'preparing');
    try {
      const { open } = await market.ledger.bill(day, debtor.account);
      const terms: Terms = {
        merchantName: TEAM,
        payTo: bill.box,
        total: open,
        items: bill.payouts.map(p => ({ label: `Market day ${day}, to ${this.name(p.to)}`, amount: toUnits(p.amount) })),
        reference: newReference(day, debtor.account),
        expires: new Date(Date.now() + 7_200_000),
      };
      const payment = await payThroughHsp({
        hsp: this.hsp, terms, wallet: walletOf(debtor.wallet), chainId: market.chain.chainId, token: market.token.address,
        pollMs: this.hspPollMs, giveUpMs: 120_000,
        approve: card => {
          bill.card = card;
          this.show(bill, card.step === 'sign' ? 'approve-sign' : 'approve-submit');
          return new Promise<boolean>(resolve => this.waiting.set(`${id}/${card.step}`, resolve));
        },
        onStep: (step: Step) => {
          bill.steps.push({ ...step, at: Date.now() });
          if (step.name === 'sign') this.show(bill, 'signing');
          else if (step.name === 'submit_payment') this.show(bill, 'submitted');
          else this.tell('bill', bill);
        },
      });
      bill.payment = payment;
      this.show(bill, 'settling');
      await this.settle(bill, day, payment);
      this.show(bill, 'paid');
      const { cleared } = await market.ledger.round(day);
      if (cleared) this.setPhase('cleared');
    } catch (error) {
      bill.error = error instanceof Declined ? 'declined' : error instanceof HspError ? `${error.code}: ${error.message}` : contractError(error);
      this.show(bill, 'failed');
      if (error instanceof Declined) this.show(bill, 'open');
    }
  }

  /** The money is in the pay box: the ledger pays the payees, and their agents sign receipts for what they saw. */
  private async settle(bill: BillView, day: bigint, payment: HspPayment) {
    const { market } = this;
    const debtor = this.member(bill.debtor);
    const collected = await this.tx(() => market.ledger.collect(market.clerkWallet, day, debtor.account));
    bill.collectTx = collected.transactionHash;
    bill.steps.push({ name: 'collect', at: Date.now(), detail: { tx: collected.transactionHash, gas: Number(collected.gasUsed) } });
    this.tell('bill', bill);
    const transfers = await market.ledger.transfers(day);
    for (const payout of bill.payouts) {
      const t = transfers[payout.index];
      const payee = this.member(payout.to);
      const sig = await payee.agent.signReceipt(
        { day, index: t.index, from: t.from, to: t.to, amount: t.amount, paymentRequestId: payment.paymentRequestId, txHash: payment.txHash },
        { finalized: t.status === 'paid-box', amount: t.amount, to: payee.account });
      const noted = await this.tx(() =>
        market.ledger.confirmPaid(market.clerkWallet, day, t.index, payment.paymentRequestId, payment.txHash, sig));
      payout.receipt = noted.transactionHash;
      bill.steps.push({ name: 'receipt', at: Date.now(), detail: { from: payout.to, index: t.index, tx: noted.transactionHash } });
      this.tell('bill', bill);
    }
  }

  private tx<T>(send: () => Promise<T>): Promise<T> {
    const result = this.txQueue.then(send);
    this.txQueue = result.catch(() => {});
    return result;
  }

  private name = (id: string) => VILLAGERS[this.indexOf(id)].en;

  // ---------------------------------------------------------------- try to cheat
  async cheat(kind: CheatKind): Promise<CheatResult> {
    if (this.bills.some(b => !['open', 'paid', 'failed'].includes(b.status))) throw new Error('wait until the payment in progress is finished');
    const steps: CheatResult['steps'] = [];
    const say = (who: string, text: string, ok: boolean) => steps.push({ who, text, ok });
    const verdict = await this.playCheat(kind, say);
    const result = { kind, steps, verdict };
    this.tell('cheat', result);
    return result;
  }

  private async playCheat(kind: CheatKind, say: (who: string, text: string, ok: boolean) => void): Promise<string> {
    const { market } = this;
    const now = await chainNow(market.chain);
    const fresh = () => {
      const draft = market.clerk.draft(now + 86_400n);
      if (draft.tickets === 0) throw new Error('let the agents trade first');
      return draft;
    };
    const signAll = (draft: Draft, except: string[] = [], change?: (s: Statement) => Statement) =>
      market.clerk.assemble(draft, (account, s) => {
        if (except.includes(this.idOf(account))) return Promise.reject(new Error('silent'));
        return market.memberOf(account).agent.signLine(change ? change(s) : s, now);
      });
    const tryCommit = async (round: Round) => {
      try {
        await market.chain.reader.simulateContract({
          account: market.clerkWallet, address: market.ledger.address, abi: (await import('../chain/ledger.ts')).LEDGER_ABI,
          functionName: 'commitRound', args: (await import('../chain/ledger.ts')).commitArgs(round),
        });
        return 'accepted';
      } catch (error) {
        return contractError(error);
      }
    };

    if (kind === 'drop') {
      const draft = fresh();
      const victim = this.richest(draft);
      const { agent, account } = this.member(victim);
      const lost = agent.tickets(draft.day).find(t => sameAddress(t.ticket.creditor, account))!;
      const honest = this.statement(victim, draft)!;
      const leaves = honest.leaves.filter(l => l !== lost.hash);
      const forged: Statement = { ...honest, leaves, root: rootOf(leaves), net: honest.net - lost.ticket.amount };
      say('clerk', `leaves out a ticket over $${showUsd(lost.ticket.amount)} that ${this.name(this.idOf(lost.ticket.debtor))} signed for ${this.name(victim)}`, true);
      const problems = agent.review(forged, now);
      for (const problem of problems) say(victim, this.plain(problem), false);
      const round = await signAll(draft, [victim]);
      const cut: Round = { ...round, root: forged.root, tickets: leaves.length };
      say('ledger', `commit without the signature: ${await tryCommit(cut)}`, false);
      return `${this.name(victim)} refuses to sign, and the ledger refuses the round without it.`;
    }
    if (kind === 'inflate') {
      const draft = fresh();
      const victim = this.poorest(draft);
      const honest = this.statement(victim, draft)!;
      const forged = { ...honest, net: honest.net - USD };
      say('clerk', `writes $${showUsd(-forged.net)} instead of $${showUsd(-honest.net)} on ${this.name(victim)}'s line`, true);
      for (const problem of this.member(victim).agent.review(forged, now)) say(victim, this.plain(problem), false);
      const round = await signAll(draft, [victim]);
      const me = this.member(victim).account;
      const inflated: Round = { ...round, parties: round.parties.map(p => (p.agent === me ? { ...p, net: forged.net } : p)) };
      say('ledger', `commit with only ${this.name(victim)}'s own tickets as proof: ${await tryCommit(inflated)}`, false);
      const signed: Round = {
        ...round,
        parties: await Promise.all(round.parties.map(async p => (p.agent === me
          ? { ...p, net: forged.net, shown: [], sig: await signHash(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`) } : p))),
      };
      say('ledger', `commit with a made-up signature: ${await tryCommit(signed)}`, false);
      return 'A debt needs the debtor’s own signature on the line, or on every ticket behind it.';
    }
    if (kind === 'overissue') {
      if (this.phase !== 'open') throw new Error('open the market first');
      const greedy = this.poorest(fresh());
      const { agent, account } = this.member(greedy);
      const info = (await market.ledger.agent(account))!;
      const left = market.clerk.net(account) + info.headroom;
      const amount = left - (left % CENT) + CENT;
      say(greedy, `has $${showUsd(info.headroom)} of bond behind it and can still hire for $${showUsd(left)} today`, true);
      const hirers = VILLAGERS.filter(v => v.id !== greedy);
      const signed = await agent.issue({ creditor: this.member(hirers[0].id).account, amount, day: market.clerk.day, job: { kind: 'too much' } });
      say(greedy, `signs a ticket over $${showUsd(amount)} for ${hirers[0].en}`, true);
      try {
        await market.clerk.stamp(signed);
      } catch (error) {
        say('clerk', `no stamp (${(error as TicketRejected).code}): ${this.money((error as Error).message)}`, false);
      }
      agent.withdraw(signed.ticket);
      return `Without a stamp nobody works for it, so ${this.name(greedy)} cannot owe more than its bond.`;
    }
    if (kind === 'silent') {
      const draft = fresh();
      const quiet = this.poorest(draft);
      say(quiet, `owes $${showUsd(-draft.nets.get(this.member(quiet).account)!)} and stops answering on market day`, true);
      const round = await signAll(draft, [quiet]);
      const party = round.parties.find(p => p.agent === this.member(quiet).account)!;
      say('clerk', `shows the ${party.shown.length} tickets ${this.name(quiet)} is part of, with proofs`, true);
      say('ledger', `recomputes the net from them and answers: ${await tryCommit(round)}`, true);
      return 'Silence does not help: the round is accepted on the agent’s own signed tickets, and its bond is locked.';
    }
    if (kind === 'recipient') {
      const draft = fresh();
      const payer = this.poorest(draft);
      const pay = draft.plan.find(p => this.idOf(p.from) === payer)!;
      const box = await market.ledger.payBox(draft.day, pay.from);
      const terms: Terms = {
        merchantName: TEAM, payTo: box, total: pay.amount, items: [{ label: 'net', amount: pay.amount }],
        reference: newReference(draft.day, pay.from), expires: new Date(Date.now() + 7_200_000),
      };
      const config = await this.hsp.call<{ networks: { network: string; chain_id: number }[] }>('get_chain_config');
      const contents = cartFor(terms, config.networks[0], { coin: 'USDC', address: market.token.address });
      const { flow_id } = await this.hsp.call<{ flow_id: string }>('create_order', { merchant_name: TEAM, pay_to: box, cart_mandate: { contents } });
      const prepared = await this.hsp.call<Parameters<typeof checkPrepared>[0]>('prepare_payment', {
        flow_id, payer: this.member(payer).account, protocol: 'eip3009',
      });
      const thief = this.member(VILLAGERS.find(v => v.id !== payer)!.id).account;
      prepared.eip712.message.to = thief;
      say('attacker', `changes the recipient in the data ${this.name(payer)} is about to sign from its pay box ${short(box)} to ${short(thief)}`, true);
      try {
        checkPrepared(prepared, {
          terms, wallet: this.member(payer).account, token: market.token.address, chainId: market.chain.chainId, contents,
          gasFeeAdvanced: true, now: Date.now(),
        });
        say('payment agent', 'signs', true);
      } catch (error) {
        say('payment agent', `refuses to sign: ${(error as Error).message}`, false);
      }
      return 'The payment agent compares every field with the bill on the ledger before the owner is even asked.';
    }
    return this.rehearse(() => (kind === 'default' ? this.playDefault(say) : this.playOmission(say, fresh())));
  }

  /** Plays a scene on the real ledger and then rolls the local chain back. */
  private async rehearse(scene: () => Promise<string>): Promise<string> {
    const id = await this.market.chain.dev.snapshot();
    try {
      return await scene();
    } finally {
      await this.market.chain.dev.revert({ id });
    }
  }

  private async playDefault(say: (who: string, text: string, ok: boolean) => void): Promise<string> {
    const { market } = this;
    const bill = this.bills.find(b => b.status === 'open' || b.status === 'failed');
    if (!bill) throw new Error('clear the market first and leave a bill unpaid');
    const day = BigInt(this.round!.day);
    const debtor = this.member(bill.debtor);
    const payouts = bill.payouts.map(p => ({ ...p, account: this.member(p.to).account }));
    const before = await Promise.all(payouts.map(p => market.token.balance(p.account)));
    say(bill.debtor, `does not pay its bill of $${bill.total}; the deadline passes (the local clock jumps ahead)`, true);
    await market.chain.dev.increaseTime({ seconds: 86_500 });
    await market.chain.dev.mine({ blocks: 1 });
    await market.ledger.claimDefault(market.clerkWallet, day, debtor.account);
    const after = await Promise.all(payouts.map(p => market.token.balance(p.account)));
    for (const [i, p] of payouts.entries()) say('ledger', `pays ${this.name(p.to)} $${showUsd(after[i] - before[i])} from ${this.name(bill.debtor)}'s bond`, true);
    const info = (await market.ledger.agent(debtor.account))!;
    say('ledger', `${this.name(bill.debtor)} is suspended, its bond is down to $${showUsd(info.bond)}, headroom $${showUsd(info.headroom)}`, false);
    return 'The creditors are paid in full. This was a rehearsal: the local chain has been rolled back.';
  }

  private async playOmission(say: (who: string, text: string, ok: boolean) => void, draft: Draft): Promise<string> {
    const { market } = this;
    const victim = this.richest(draft);
    const { account } = this.member(victim);
    const lost = market.clerk.list().find(t => sameAddress(t.ticket.creditor, account))!;
    const { TicketTree } = await import('../core/merkle.ts');
    const { netAll, settlementPlan } = await import('../core/netting.ts');
    const kept = market.clerk.list().filter(t => t.hash !== lost.hash);
    const tree = new TicketTree(kept.map(t => t.hash));
    const nets = netAll(kept.map(t => t.ticket));
    const plan = settlementPlan(nets);
    say('clerk', `commits a round without a $${showUsd(lost.ticket.amount)} ticket it had stamped for ${this.name(victim)}, and nobody is there to object`, true);
    const shown = (agent: Address) => kept.filter(t => sameAddress(t.ticket.debtor, agent) || sameAddress(t.ticket.creditor, agent))
      .map((t: StampedTicket) => ({ ticket: t.ticket, debtorSig: t.debtorSig, stamp: t.stamp, index: tree.indexOf(t.hash), proof: tree.proof(tree.indexOf(t.hash)) }));
    const round: Round = {
      ...draft, tree, nets, plan, root: tree.root, tickets: tree.leaves.length,
      parties: [...nets].map(([agent, net]) => ({ agent, net, sig: '0x' as Hex, shown: shown(agent) })),
    };
    const receipt = await market.ledger.commit(market.clerkWallet, round);
    say('ledger', `accepts it: every debt in it is signed (${receipt.gasUsed} gas, everything checked on chain)`, true);
    const before = await market.token.balance(account);
    await market.ledger.claimOmitted(market.clerkWallet, lost, tree.gap(lost.hash)!);
    const paid = (await market.token.balance(account)) - before;
    say(victim, `proves with the two neighbours in the sorted tree that its stamped ticket is missing, and is paid $${showUsd(paid)}`, true);
    return 'A stamp is a promise. A ticket the clerk leaves out is paid from the debtor’s bond, then from the clerk’s own. The local chain has been rolled back.';
  }

  private richest = (draft: Draft) => this.idOf([...draft.nets].sort((a, b) => (b[1] > a[1] ? 1 : -1))[0][0]);
  private poorest = (draft: Draft) => this.idOf([...draft.nets].sort((a, b) => (a[1] > b[1] ? 1 : -1))[0][0]);
  private money = (text: string) => text.replace(/\b\d{4,}\b/g, n => `$${showUsd(BigInt(n))}`);
  private plain = (problem: Problem) => {
    let text = problem.detail;
    for (const v of VILLAGERS) {
      const { account } = this.member(v.id);
      text = text.replaceAll(short(account), v.en);
    }
    return this.money(text).replace(/(\$[\d.]+) units/g, '$1');
  };

  // ---------------------------------------------------------------- what the page needs
  async state() {
    const { market } = this;
    const infos = await Promise.all(market.members.map(m => market.ledger.agent(m.account)));
    const balances = await Promise.all(market.members.map(m => market.token.balance(m.account)));
    return {
      day: this.day, phase: this.phase, busy: this.running > 0, team: TEAM,
      agents: VILLAGERS.map((v, i) => ({
        ...v, account: market.members[i].account, signer: market.members[i].agent.signer, bond: showUsd(infos[i]!.bond),
        headroom: showUsd(infos[i]!.headroom), locked: showUsd(infos[i]!.locked), wallet: showUsd(balances[i]),
      })),
      nets: this.nets(), jobs: this.jobs, draft: this.draftView(), lines: this.lines, round: this.round, bills: this.bills,
      history: this.history,
      chain: {
        id: market.chain.chainId, block: Number(await market.chain.reader.getBlockNumber({ cacheTime: 0 })),
        ledger: market.ledger.address, token: market.token.address, clerk: market.clerkWallet.address,
      },
      hsp: { server: this.hsp.serverName, url: this.hsp.url, local: /127\.0\.0\.1|localhost/.test(this.hsp.url) },
      model: this.llm?.model ?? null,
    };
  }

  /** Everything the page needs to check an agent's line by itself, without trusting this server's verdict. */
  async book(id: string) {
    const { market } = this;
    const { agent, account } = this.member(id);
    const day = this.round ? BigInt(this.round.day) : market.clerk.day;
    const tree = this.draft?.tree;
    const onChain = this.round ? await market.ledger.round(day) : undefined;
    const statement = this.statement(id);
    return {
      agent: id, account, day: Number(day),
      tickets: agent.tickets(day).map(({ ticket, hash }) => ({
        hash, debtor: this.idOf(ticket.debtor), creditor: this.idOf(ticket.creditor), cents: centsOf(ticket.amount), seq: Number(ticket.seq),
        job: this.jobs.find(j => j.hash === hash)?.kind,
        index: tree?.indexOf(hash) ?? -1, proof: tree ? tree.proof(tree.indexOf(hash)) : [],
      })),
      statement: statement && {
        root: statement.root, leaves: statement.leaves, net: centsOf(statement.net), payBy: Number(statement.payBy),
        line: { ...lineOf(statement), day: Number(statement.day), payBy: Number(statement.payBy), net: statement.net.toString() },
      },
      onChain: onChain && { root: onChain.root, tickets: onChain.tickets, open: onChain.open },
    };
  }
}

export { closeDay };

const toUnits = (text: string): bigint => {
  const [whole, part = ''] = text.split('.');
  return BigInt(whole) * USD + BigInt(part.padEnd(6, '0'));
};
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
