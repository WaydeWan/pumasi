// Plays a recorded run of the demo back to the page. It gives the answers and events the server gave; what the visitor presses
// decides which recorded part comes next. No DOM and no network in here, so that Node can test it.

/** The page asks the chain itself for the root; this address stands for the recorded answer. */
export const RPC = 'replay:chain';
/** How much faster than the recording each part is played. */
export const PACE = { open: 2.4, close: 1.3, sign: 1, submit: 1, settle: 2 };
const SCENE_MS = 450;

const copy = (value) => (value === undefined ? undefined : structuredClone(value));
const toCents = (text) => Math.round(Number(text) * 100);
const toText = (cents) => (cents / 100).toFixed(2);
const refuse = (error) => ({ status: 400, body: { error } });
const ok = (body, status = 200) => ({ status, body });

export class Player {
  /** `hurry` shortens every wait once more, for visitors who asked for less motion. */
  constructor(recording, { now = () => Date.now(), sleep = (ms) => new Promise((done) => setTimeout(done, ms)), hurry = 1 } = {}) {
    Object.assign(this, { recording, now, sleep, hurry });
    this.listeners = new Set();
    this.reset();
  }

  reset() {
    const { idle } = this.recording;
    Object.assign(this, {
      phase: 'idle', busy: false, jobs: [], nets: idle.nets, draft: undefined, lines: [], round: undefined, bills: [],
      stage: idle, block: idle.chain.block, waiting: new Set(),
    });
  }

  listen(hear) {
    this.listeners.add(hear);
    return () => this.listeners.delete(hear);
  }

  // ---------------------------------------------------------------- playing
  async play(part, pace) {
    const from = this.block;
    let last = 0;
    for (const [ms, block, type, data] of part.events) {
      if (ms > last) await this.sleep((ms - last) / (pace * this.hurry));
      last = ms;
      this.block = Math.max(this.block, from + block - part.block);
      this.tell(type, this.today(copy(data), part.wall + ms));
    }
  }

  /** A quote that had five minutes left when it was recorded has five minutes left now. */
  today(data, recordedAt) {
    if (data?.card?.quoteExpiresAt) data.card.quoteExpiresAt = new Date(this.now() + Date.parse(data.card.quoteExpiresAt) - recordedAt).toISOString();
    return data;
  }

  /** What the event changes, then the event itself, as the server does it. */
  tell(type, data) {
    if (type === 'phase') {
      if (data.phase === 'open') Object.assign(this, { jobs: [], lines: [], draft: undefined, round: undefined, bills: [], busy: true });
      if (data.phase === 'committed') this.nets = this.recording.close.stage.nets;
      this.phase = data.phase;
    } else if (type === 'job') {
      const { nets, ...job } = data;
      this.jobs.push(job);
      this.nets = nets;
    } else if (type === 'rush-over') this.busy = false;
    else if (type === 'draft') this.draft = data;
    else if (type === 'line') this.lines.push(data);
    else if (type === 'round') Object.assign(this, { round: data.round, bills: data.bills, stage: this.recording.close.stage });
    else if (type === 'bill') {
      this.bills[this.bills.findIndex((b) => b.debtor === data.debtor)] = data;
      if (data.status.startsWith('approve-')) this.waiting.add(`${data.debtor}/${data.status.slice(8)}`);
    }
    for (const hear of this.listeners) hear({ type, data: copy(data) });
  }

  // ---------------------------------------------------------------- what the page sees
  state() {
    const { recording: r, stage } = this;
    return copy({
      day: stage.day, phase: this.phase, busy: this.busy, team: r.team, agents: this.agents(), nets: this.nets, jobs: this.jobs, draft: this.draft,
      lines: this.lines, round: this.round, bills: this.bills, history: stage.history, chain: { ...stage.chain, block: this.block, rpc: RPC },
      hsp: r.hsp, model: r.model, replay: true,
    });
  }

  /** Bonds and wallets after the bills that have been paid so far, in whatever order. */
  agents() {
    const agents = copy(this.stage.agents);
    const change = (id, key, cents) => { const a = agents.find((x) => x.id === id); a[key] = toText(toCents(a[key]) + cents); };
    for (const bill of this.bills.filter((b) => b.status === 'paid')) {
      const total = toCents(bill.total);
      change(bill.debtor, 'locked', -total);
      change(bill.debtor, 'headroom', total);
      change(bill.debtor, 'wallet', -total);
      for (const p of bill.payouts) change(p.to, 'wallet', toCents(p.amount));
    }
    return agents;
  }

  book(id) {
    const { open, close } = this.recording;
    if (!open.books[id]) return undefined;
    if (this.phase === 'idle' || this.phase === 'open') {
      const played = new Set(this.jobs.map((j) => j.hash));
      const book = copy(open.books[id]);
      return { ...book, tickets: book.tickets.filter((t) => played.has(t.hash)) };
    }
    const book = copy(close.books[id]);
    Object.assign(book.statement, copy({ table: close.table, plan: close.plan }));
    if (!this.round) delete book.onChain; // signed, but not on the ledger yet
    return book;
  }

  // ---------------------------------------------------------------- what the page asks for
  async request(method, path, body = {}) {
    if (path === RPC) return ok({ jsonrpc: '2.0', id: body.id, result: this.chain(body) });
    const book = /^\/api\/agents\/([a-z]+)\/book$/.exec(path);
    if (method === 'GET') {
      if (path === '/api/state') return ok(this.state());
      const found = book && this.book(book[1]);
      return found ? ok(found) : { status: 404, body: { error: 'not found' } };
    }
    const bill = /^\/api\/bills\/([a-z]+)\/(pay|answer)$/.exec(path);
    if (path === '/api/day/open') return this.open();
    if (path === '/api/day/close') return this.close();
    if (bill) return bill[2] === 'pay' ? this.pay(bill[1]) : this.answer(bill[1], body.step, body.yes === true);
    if (path === '/api/cheat') return this.cheat(body.kind);
    return { status: 404, body: { error: 'not found' } };
  }

  /** rounds(uint64) as the chain answered it in the recording, for the one ledger and day there is. */
  chain({ method, params }) {
    const { rpc, stage } = this.recording.close;
    const asked = method === 'eth_call' && params[0].to === stage.chain.ledger && params[0].data === rpc.data;
    return asked && this.round ? rpc.result : '0x';
  }

  open() {
    if (this.phase !== 'idle' && this.phase !== 'cleared') return refuse('the market is already open');
    if (this.phase === 'cleared') this.reset(); // the recording has one day: it starts again
    void this.play(this.recording.open, PACE.open);
    return ok({ ok: true }, 202);
  }

  async close() {
    if (this.phase !== 'open') return refuse('the market is not open');
    if (this.busy) return refuse('the last jobs are still being finished');
    await this.play(this.recording.close, PACE.close);
    return ok(copy(this.recording.close.answer));
  }

  pay(id) {
    const bill = this.bills.find((b) => b.debtor === id);
    if (!bill) return refuse(`no bill of ${id}`);
    if (bill.status !== 'open' && bill.status !== 'failed') return refuse('this bill is already being paid');
    bill.status = 'preparing';
    void this.play(this.recording.bills[id].sign, PACE.sign);
    return ok({ ok: true }, 202);
  }

  answer(id, step, yes) {
    if (!this.waiting.delete(`${id}/${step}`)) return refuse('nothing is waiting for this answer');
    const recorded = this.recording.bills[id];
    if (!yes) this.decline(id);
    else if (step === 'sign') void this.play(recorded.submit, PACE.submit);
    else void this.play(recorded.settle, PACE.settle).then(() => this.finish());
    return ok({ ok: true });
  }

  /** The one thing that is not in the recording: the owner says no, and the bill stays open, as in src/village/village.ts. */
  decline(id) {
    const bill = { ...this.bills.find((b) => b.debtor === id), error: 'declined' };
    this.tell('bill', { ...bill, status: 'failed' });
    this.tell('bill', { ...bill, status: 'open' });
  }

  finish() {
    if (this.phase === 'committed' && this.bills.every((b) => b.status === 'paid')) this.tell('phase', copy(this.recording.cleared));
  }

  async cheat(kind) {
    const { cheats, unpaid } = this.recording;
    if (this.bills.some((b) => !['open', 'paid', 'failed'].includes(b.status))) return refuse('wait until the payment in progress is finished');
    if (kind === 'default') {
      const [largest] = this.bills.filter((b) => b.status !== 'paid').sort((a, b) => Number(b.total) - Number(a.total));
      return largest && this.phase === 'committed' ? this.scene(unpaid[largest.debtor]) : refuse('clear the market first and leave a bill unpaid');
    }
    if (!cheats[kind]) return refuse('unknown trick');
    if (this.phase !== 'open') return refuse('open the market first');
    if (this.busy) return refuse('wait until the jobs of the day are done');
    return this.scene(cheats[kind]);
  }

  async scene({ result }) {
    await this.sleep(SCENE_MS / this.hurry);
    return ok(copy(result));
  }
}
