import { EventEmitter } from 'node:events';
import type { Address, Hex } from 'viem';
import { CENT, draftOf, shownFor, TicketRejected, type Draft, type Party, type Round } from '../clerk/clerk.ts';
import { chainNow, commit, demoKey, openMarket, PAY_WINDOW, showUsd, trade, USD, type Market, type Member } from '../chain/setup.ts';
import { commitArgs, connect, contractError, LEDGER_ABI, type Chain } from '../chain/ledger.ts';
import { lineOf, type Problem } from '../core/statement.ts';
import { rowOf, TicketTree } from '../core/merkle.ts';
import { netAll, settlementPlan } from '../core/netting.ts';
import { hashStamp, hashTicket, signHash } from '../core/eip712.ts';
import { byAddress, lower, sameAddress, type StampedTicket, type Statement } from '../core/types.ts';
import { HspClient, HspError } from '../hsp/client.ts';
import { Declined, checkPrepared, cartFor, networksIn, newReference, payThroughHsp, type ApprovalCard, type HspPayment, type Step, type Terms } from '../hsp/pay.ts';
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

export type LineView = { agent: string; net: string; signed: boolean; sig?: string; problems: Problem[]; tickets: number };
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

export type CheatKind = 'drop' | 'inflate' | 'redirect' | 'overissue' | 'silent' | 'recipient' | 'default';
/** A scene in steps. The page turns `key` and `values` into a sentence; amounts are dollars, names are agent ids. */
export type CheatStep = { who: string; key: string; values: Record<string, string>; ok: boolean };
export type CheatResult = { kind: CheatKind; steps: CheatStep[]; verdict: string };
type Say = (who: string, key: string, ok: boolean, values?: Record<string, string>) => void;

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
  /** A scene of "Try to cheat" is being played, some of them on a chain that is rolled back afterwards. */
  private playing = false;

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
    this.notPlaying();
    Object.assign(this, { jobs: [], lines: [], draft: undefined, round: undefined, roundData: undefined, bills: [] });
    this.setPhase('open');
    const random = seeded(seed + this.day);
    const real = Promise.allSettled(live ? LIVE_JOBS.map(job => this.liveJob(job)) : []);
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
    const failed = (await real).find(r => r.status === 'rejected');
    this.running = 0;
    if (failed) throw failed.reason;
    this.tell('rush-over', { jobs: this.jobs.length });
  }

  private async liveJob(job: (typeof LIVE_JOBS)[number]) {
    const result = await doLiveJob(job, this.llm);
    if (this.phase !== 'open') return;
    if (!result.deal || !result.accepted) {
      // No deal, or the hirer is not satisfied: no ticket, nothing is owed.
      const view: JobView = {
        n: this.jobs.length + 1, hirer: result.hirer, provider: result.provider, kind: result.kind, cents: result.cents, live: result,
        rejected: result.deal ? 'not-accepted' : 'no-deal',
      };
      this.jobs.push(view);
      this.tell('job', { ...view, nets: this.nets() });
      return;
    }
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
    this.notPlaying();
    this.setPhase('closing');
    const { clerk, ledger } = this.market;
    const day = clerk.day;
    try {
      return await this.clearDay(day);
    } catch (error) {
      // The round is not on the ledger: the day goes on.
      if (this.phase === 'closing' && await ledger.currentDay() === day) {
        clerk.reopen();
        Object.assign(this, { lines: [], draft: undefined });
        this.setPhase('open');
      }
      throw error;
    }
  }

  private async clearDay(day: bigint): Promise<RoundView> {
    const { market } = this;
    this.lines = [];
    const now = await chainNow(market.chain);
    this.draft = await market.clerk.close(now + PAY_WINDOW);
    this.tell('draft', this.draftView());
    const signed = new Map<Address, Hex>();
    for (const v of VILLAGERS) {
      const statement = this.statement(v.id)!;
      const { agent, account } = this.member(v.id);
      const problems = await agent.review(statement, now);
      const line: LineView = {
        agent: v.id, net: showUsd(statement.net), signed: false, problems, tickets: agent.tickets(day).length,
      };
      if (!problems.length) {
        const sig = await agent.signLine(statement, now);
        signed.set(account, sig);
        line.sig = `${sig.slice(0, 6)}…${sig.slice(-4)}`;
        line.signed = true;
      }
      this.lines.push(line);
      this.tell('line', line);
      if (this.lineDelayMs) await new Promise(done => setTimeout(done, this.lineDelayMs));
    }
    const round = await market.clerk.assemble(this.draft, async account => {
      const sig = signed.get(account);
      if (!sig) throw new Error('refused');
      return sig;
    });
    const receipt = await this.tx(() => commit(market, round));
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
    this.notPlaying();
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
        // The bill on the page shows the three fields, and paying starts with the owner's click on it.
        confirm: async () => true,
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

  private notPlaying() {
    if (this.playing) throw new Error('wait until the scene is over');
  }

  // ---------------------------------------------------------------- try to cheat
  async cheat(kind: CheatKind): Promise<CheatResult> {
    if (this.bills.some(b => !['open', 'paid', 'failed'].includes(b.status))) throw new Error('wait until the payment in progress is finished');
    this.notPlaying();
    if (this.phase === 'closing') throw new Error('wait until the market is cleared');
    const steps: CheatResult['steps'] = [];
    const say: Say = (who, key, ok, values = {}) => steps.push({ who, key, values, ok });
    this.playing = true;
    try {
      await this.playCheat(kind, say);
    } finally {
      this.playing = false;
    }
    const result = { kind, steps, verdict: `verdict_${kind}` };
    this.tell('cheat', result);
    return result;
  }

  private async playCheat(kind: CheatKind, say: Say): Promise<void> {
    const { market } = this;
    const now = await chainNow(market.chain);
    const fresh = () => {
      const draft = market.clerk.draft(now + PAY_WINDOW);
      if (draft.tickets === 0) throw new Error('let the agents trade first');
      return draft;
    };
    /** Lines of everybody who signs; for the rest the tickets they signed are shown. */
    const assemble = async (draft: Draft, tickets: readonly StampedTicket[], away: string[] = []) => {
      const refused: string[] = [];
      const parties = await Promise.all([...draft.nets.keys()].map(async (account): Promise<Party> => {
        const id = this.idOf(account);
        const sig = away.includes(id) ? undefined
          : await market.memberOf(account).agent.signLine(market.clerk.statementFor(draft, account), now).catch(() => undefined);
        if (!sig) refused.push(id);
        return { agent: account, sig: sig ?? '0x' };
      }));
      parties.sort((a, b) => byAddress(a.agent, b.agent));
      const round: Round = { ...draft, parties, shown: shownFor(draft, parties, tickets) };
      return { round, refused };
    };
    const tryCommit = async (round: Round) => {
      try {
        await market.chain.reader.simulateContract({
          account: market.clerkWallet, address: market.ledger.address, abi: LEDGER_ABI,
          functionName: 'commitRound', args: commitArgs(round),
        });
        return 'accepted';
      } catch (error) {
        return contractError(error);
      }
    };

    if (kind === 'inflate') {
      const draft = fresh();
      const victim = this.poorest(draft);
      const { account } = this.member(victim);
      const friend = this.richest(draft);
      // A job that never happened, with the clerk's stamp and a signature the clerk made up.
      const ticket = { debtor: account, creditor: this.member(friend).account, amount: USD, day: draft.day, seq: 99n, job: draft.root };
      const hash = hashTicket(market.domain, ticket);
      const invented: StampedTicket = {
        ticket, hash, debtorSig: await signHash(demoKey('nobody'), hash), stamp: await signHash(demoKey('clerk'), hashStamp(market.domain, hash)),
      };
      const list = [...market.clerk.list(), invented];
      const forged = draftOf(list, draft.day, draft.payBy);
      say('clerk', 'inflate', true, { amount: showUsd(ticket.amount), victim, friend });
      for (const problem of await this.member(victim).agent.review(market.clerk.statementFor(forged, account), now)) this.sayProblem(say, victim, problem);
      const { round } = await assemble(forged, list);
      say('ledger', 'refusesTickets', false, { victim, error: await tryCommit(round) });
      const line = await signHash(demoKey('nobody'), hash);
      const parties = round.parties.map(p => (p.agent === account ? { ...p, sig: line } : p));
      say('ledger', 'refusesSignature', false, { error: await tryCommit({ ...round, parties, shown: shownFor(round, parties, list) }) });
      return;
    }
    if (kind === 'redirect') {
      const draft = fresh();
      const victim = this.richest(draft);
      const thief = VILLAGERS.find(v => v.id !== victim && this.indexOf(v.id) !== this.indexOf(this.poorest(draft)))!.id;
      const list = market.clerk.list();
      const { account } = this.member(victim);
      const taken = list.find(t => sameAddress(t.ticket.creditor, account) && this.idOf(t.ticket.debtor) !== thief)!;
      const debtor = this.idOf(taken.ticket.debtor);
      const rows = list.map(t => (t === taken ? { ...rowOf(t), creditor: this.member(thief).account } : rowOf(t)));
      const tree = new TicketTree(rows);
      const nets = netAll(rows);
      const forged: Draft = { ...draft, tree, root: tree.root, nets, plan: settlementPlan(nets) };
      say('clerk', 'redirect', true, { amount: showUsd(taken.ticket.amount), debtor, victim, thief });
      for (const who of [debtor, victim]) {
        for (const problem of await this.member(who).agent.review(market.clerk.statementFor(forged, this.member(who).account), now)) this.sayProblem(say, who, problem);
      }
      const { round } = await assemble(forged, list);
      say('ledger', 'refusesRedirect', false, { debtor, victim, error: await tryCommit(round) });
      return;
    }
    if (kind === 'overissue') {
      if (this.phase !== 'open') throw new Error('open the market first');
      if (this.running) throw new Error('wait until the jobs of the day are done');
      const greedy = this.poorest(fresh());
      const { agent, account } = this.member(greedy);
      const info = (await market.ledger.agent(account))!;
      const ordered = market.clerk.owes(account);
      const left = info.headroom - ordered;
      const amount = left - (left % CENT) + CENT;
      const other = VILLAGERS.find(v => v.id !== greedy)!.id;
      say(greedy, 'limit', true, { bond: showUsd(info.headroom), left: showUsd(left) });
      const order = { creditor: this.member(other).account, amount, day: market.clerk.day, job: { kind: 'too much' } };
      say(greedy, 'tooMuch', true, { amount: showUsd(amount), other });
      try {
        await agent.hire(order, signed => market.clerk.stamp(signed));
      } catch (error) {
        say('clerk', 'noStamp', false, { error: (error as TicketRejected).code, owed: showUsd(ordered + amount), bond: showUsd(info.headroom) });
      }
      return;
    }
    if (kind === 'silent') {
      const draft = fresh();
      const quiet = this.poorest(draft);
      say(quiet, 'silent', true, { amount: showUsd(-draft.nets.get(this.member(quiet).account)!) });
      const { round } = await assemble(draft, market.clerk.list(), [quiet]);
      say('clerk', 'shows', true, { n: String(round.shown.length), quiet });
      say('ledger', 'recomputes', true, { answer: await tryCommit(round) });
      return;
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
      const [network] = networksIn(await this.hsp.call('get_chain_config'));
      const contents = cartFor(terms, network, { coin: 'USDC', address: market.token.address });
      const { flow_id } = await this.hsp.call<{ flow_id: string }>('create_order', { merchant_name: TEAM, pay_to: box, cart_mandate: { contents } });
      const prepared = await this.hsp.call<Parameters<typeof checkPrepared>[0]>('prepare_payment', {
        flow_id, payer: this.member(payer).account, protocol: 'eip3009',
      });
      const thief = this.member(VILLAGERS.find(v => v.id !== payer)!.id).account;
      prepared.eip712.message.to = thief;
      say('attacker', 'swaps', true, { payer, box: short(box), thief: short(thief) });
      try {
        checkPrepared(prepared, {
          terms, wallet: this.member(payer).account, token: market.token.address, chainId: market.chain.chainId, contents,
          gasFeeAdvanced: true, now: Date.now(),
        });
        say('paymentAgent', 'signs', true);
      } catch (error) {
        say('paymentAgent', 'refusesToSign', false, { error: (error as HspError).message });
      }
      return;
    }
    if (kind === 'default') return this.rehearse(() => this.playDefault(say));
    if (this.running) throw new Error('wait until the jobs of the day are done');
    const draft = fresh();
    return this.rehearse(() => this.playDrop(say, draft, assemble));
  }

  /** Plays a scene on the real ledger and then rolls the local chain back. */
  private async rehearse(scene: () => Promise<void>): Promise<void> {
    const id = await this.market.chain.dev.snapshot();
    try {
      await scene();
    } finally {
      await this.market.chain.dev.revert({ id });
    }
  }

  private async playDefault(say: Say): Promise<void> {
    const { market } = this;
    const bill = this.bills.filter(b => b.status === 'open' || b.status === 'failed').sort((a, b) => Number(b.total) - Number(a.total))[0];
    if (!bill) throw new Error('clear the market first and leave a bill unpaid');
    const day = BigInt(this.round!.day);
    const debtor = this.member(bill.debtor);
    const payouts = bill.payouts.map(p => ({ ...p, account: this.member(p.to).account }));
    const before = await Promise.all(payouts.map(p => market.token.balance(p.account)));
    say(bill.debtor, 'doesNotPay', true, { amount: bill.total });
    await market.chain.dev.increaseTime({ seconds: this.round!.payBy + 60 - Number(await chainNow(market.chain)) });
    await market.chain.dev.mine({ blocks: 1 });
    await market.ledger.claimDefault(market.clerkWallet, day, debtor.account);
    const after = await Promise.all(payouts.map(p => market.token.balance(p.account)));
    for (const [i, p] of payouts.entries()) say('ledger', 'paysFromBond', true, { to: p.to, amount: showUsd(after[i] - before[i]), debtor: bill.debtor });
    const info = (await market.ledger.agent(debtor.account))!;
    say('ledger', 'suspends', false, { debtor: bill.debtor, bond: showUsd(info.bond), headroom: showUsd(info.headroom) });
  }

  /** The clerk leaves a ticket out. Both sides refuse, the round is committed all the same, and the ledger makes it good. */
  private async playDrop(
    say: Say, draft: Draft, assemble: (draft: Draft, tickets: readonly StampedTicket[]) => Promise<{ round: Round; refused: string[] }>,
  ): Promise<void> {
    const { market } = this;
    const victim = this.richest(draft);
    const { account } = this.member(victim);
    const lost = market.clerk.list().find(t => sameAddress(t.ticket.creditor, account))!;
    const debtor = this.idOf(lost.ticket.debtor);
    const kept = market.clerk.list().filter(t => t !== lost);
    const forged = draftOf(kept, draft.day, draft.payBy);
    say('clerk', 'drop', true, { amount: showUsd(lost.ticket.amount), debtor, victim });
    const now = await chainNow(market.chain);
    for (const who of [victim, debtor]) {
      for (const problem of await this.member(who).agent.review(market.clerk.statementFor(forged, this.member(who).account), now)) this.sayProblem(say, who, problem);
    }
    const { round, refused } = await assemble(forged, kept);
    say('clerk', 'commitsAnyway', true, { n: String(round.shown.length) });
    const receipt = await market.ledger.commit(market.clerkWallet, round);
    say('ledger', 'takesRound', true, { signed: String(round.parties.length - refused.length), gas: Number(receipt.gasUsed).toLocaleString('en') });
    const before = await market.token.balance(account);
    const claim = await market.ledger.claimOmitted(market.clerkWallet, lost, round.tree.gap(lost)!);
    const { args } = market.ledger.events(claim).find(e => e.eventName === 'OmissionPaid')!;
    say(victim, 'provesAbsence', true, { amount: showUsd((await market.token.balance(account)) - before) });
    say('ledger', 'paidFrom', true, { debtor, fromDebtor: showUsd(args.fromDebtor as bigint), fromClerk: showUsd(args.fromClerk as bigint) });
  }

  private sayProblem(say: Say, who: string, { code, detail, values = {} }: Problem) {
    const shown: Record<string, string> = { detail };
    for (const [key, value] of Object.entries(values)) {
      shown[key] = key === 'other' ? this.idOf(value) : key === 'seq' ? value : showUsd(BigInt(value));
    }
    say(who, `problem_${code}`, false, shown);
  }

  private richest = (draft: Draft) => this.idOf([...draft.nets].sort((a, b) => (b[1] > a[1] ? 1 : -1))[0][0]);
  private poorest = (draft: Draft) => this.idOf([...draft.nets].sort((a, b) => (a[1] > b[1] ? 1 : -1))[0][0]);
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
        rpc: market.chain.url, ledger: market.ledger.address, token: market.token.address, clerk: market.clerkWallet.address,
      },
      hsp: { server: this.hsp.serverName, url: this.hsp.url, local: /127\.0\.0\.1|localhost/.test(this.hsp.url) },
      model: this.llm?.model ?? null,
    };
  }

  /** Everything the page needs to check a day by itself, without trusting this server's verdict: the whole table with every
   * field of every ticket. Job records stay with the two agents, the table holds only their hashes. */
  async book(id: string) {
    const { market } = this;
    const { agent, account } = this.member(id);
    const day = this.round ? BigInt(this.round.day) : market.clerk.day;
    const onChain = this.round ? await market.ledger.round(day) : undefined;
    const statement = this.statement(id);
    const list = new Map(market.clerk.list(day).map(x => [x.hash, x.ticket]));
    return {
      agent: id, account, day: Number(day),
      tickets: agent.tickets(day).map(({ ticket, hash }) => ({
        hash, debtor: this.idOf(ticket.debtor), creditor: this.idOf(ticket.creditor), cents: centsOf(ticket.amount),
        job: this.jobs.find(j => j.hash === hash)?.kind,
      })),
      statement: statement && {
        root: statement.root, net: centsOf(statement.net), payBy: Number(statement.payBy),
        plan: statement.plan.map(p => ({ from: this.idOf(p.from), to: this.idOf(p.to), amount: p.amount.toString() })),
        table: statement.rows.map(row => {
          const ticket = list.get(row.ticket)!;
          return {
            hash: row.ticket, debtor: this.idOf(row.debtor), creditor: this.idOf(row.creditor), amount: row.amount.toString(),
            seq: Number(ticket.seq), job: ticket.job,
          };
        }),
        line: { ...lineOf(statement), day: Number(statement.day), payBy: Number(statement.payBy), net: statement.net.toString() },
      },
      onChain: onChain && { root: onChain.root, tickets: onChain.tickets, open: onChain.open },
    };
  }
}

const toUnits = (text: string): bigint => {
  const [whole, part = ''] = text.split('.');
  return BigInt(whole) * USD + BigInt(part.padEnd(6, '0'));
};
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
