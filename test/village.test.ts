import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { findTool, startAnvil, type Anvil } from '../src/chain/anvil.ts';
import { testAccount } from '../src/chain/ledger.ts';
import { EXECUTOR, chainNow, demoKey } from '../src/chain/setup.ts';
import { HspClient } from '../src/hsp/client.ts';
import { startGateway, type LocalGateway } from '../src/hsp/gateway.ts';
import { doLiveJob, LIVE_JOBS } from '../src/village/jobs.ts';
import { openLlm, readSettings, type Llm } from '../src/village/llm.ts';
import { Village, type BillView, type CheatKind } from '../src/village/village.ts';
import { offersFor, seeded, simulateJob, VILLAGERS } from '../src/village/villagers.ts';
// @ts-expect-error plain JavaScript, also loaded by the page
import { checkBook, readRound } from '../web/verify.js';

test('every service a villager needs is offered by somebody else', () => {
  for (const v of VILLAGERS) {
    for (const kind of Object.keys(v.needs)) assert.ok(offersFor(kind as never, v.id).length > 0, `${v.id} needs ${kind}`);
  }
  assert.equal(new Set(VILLAGERS.map(v => v.id)).size, VILLAGERS.length);
});

test('the same seed gives the same day', () => {
  const day = (seed: number) => { const r = seeded(seed); return Array.from({ length: 50 }, () => simulateJob(r)); };
  assert.deepEqual(day(3), day(3));
  assert.notDeepEqual(day(3), day(4));
  for (const job of day(5)) {
    assert.notEqual(job.hirer, job.provider);
    assert.ok(job.cents >= 1 && Number.isInteger(job.cents));
  }
});

const answering = (...answers: unknown[]): Llm & { asked: string[] } => {
  const asked: string[] = [];
  return { model: 'test', keyFrom: 'a test', asked, json: async <T>(system: string) => { asked.push(system); return answers.shift() as T; } };
};

test('live jobs work without a model, and prices stay within bounds with a silly one', async () => {
  const plain = await doLiveJob(LIVE_JOBS[0], undefined);
  assert.equal(plain.by, 'rules');
  assert.equal(plain.output, LIVE_JOBS[0].fallback);
  const silly = answering({ provider: 'nobody', offer_cents: 9999, why: 'x'.repeat(999) }, { price_cents: -5, terms: 1 }, { result: '' }, { accepted: 'maybe' });
  const result = await doLiveJob(LIVE_JOBS[0], silly);
  assert.equal(result.by, 'model');
  const [offer] = offersFor('translate', 'byeol');
  assert.equal(result.provider, offer.provider);
  assert.equal(result.offered, offer.cents); // never above the list price
  assert.equal(result.cents, 1);
  assert.equal(result.accepted, false); // "maybe" is not a yes
  assert.ok(result.why.length <= 200 && result.output.length > 0);
  const broken: Llm = { model: 'broken', keyFrom: 'a test', json: async () => { throw new Error('offline'); } };
  assert.equal((await doLiveJob(LIVE_JOBS[1], broken)).by, 'rules');
});

test('nobody pays more than it agreed to', async () => {
  const [offer] = offersFor('translate', 'byeol');
  const pick = { provider: offer.provider, offer_cents: 1 };
  const ask = { price_cents: 99 }; // the provider wants more than its own list price
  const no = await doLiveJob(LIVE_JOBS[0], answering(pick, ask, { agree: false, why: 'Too much.' }));
  assert.deepEqual([no.deal, no.accepted, no.offered, no.cents, no.output], [false, false, 1, offer.cents, '']);
  const silent = await doLiveJob(LIVE_JOBS[0], answering(pick, ask, {}));
  assert.equal(silent.deal, false);
  const yes = await doLiveJob(LIVE_JOBS[0], answering(pick, ask, { agree: true }, { result: 'ok' }, { accepted: true }));
  assert.deepEqual([yes.deal, yes.accepted, yes.offered, yes.cents], [true, true, 1, offer.cents]);
  const less = answering({ ...pick, offer_cents: offer.cents }, { price_cents: 1 }, { result: 'ok' }, { accepted: true });
  assert.equal((await doLiveJob(LIVE_JOBS[0], less)).cents, 1);
  assert.equal(less.asked.length, 4); // nothing to ask the hirer again
});

test('a job the hirer does not accept becomes no ticket', async () => {
  const strict = answering({ provider: 'ondal', offer_cents: 4 }, { price_cents: 4 }, { result: 'nonsense' }, { accepted: false, check: 'This is not a translation.' });
  const result = await doLiveJob(LIVE_JOBS[0], strict);
  assert.equal(result.accepted, false);
  assert.equal(result.check, 'This is not a translation.');
});

test('the key comes from the environment or a file and is sent only to the model', async () => {
  const fromEnvironment = readSettings({ OPENAI_API_KEY: ' k ', PUMASI_ENV_FILE: 'does-not-exist' });
  assert.equal(fromEnvironment.OPENAI_API_KEY, 'k');
  assert.match(fromEnvironment.keyFrom, /environment variable/); // the demo says so when it starts
  assert.equal(openLlm({ env: { PUMASI_ENV_FILE: 'does-not-exist' } }), undefined);
  let sent: RequestInit | undefined;
  const llm = openLlm({
    env: { OPENAI_API_KEY: 'k', PUMASI_ENV_FILE: 'does-not-exist' },
    fetch: async (_url, init) => { sent = init; return new Response(JSON.stringify({ choices: [{ message: { content: '{"a":1}' } }] })); },
  })!;
  assert.deepEqual(await llm.json('s', 'u'), { a: 1 });
  assert.equal((sent!.headers as Record<string, string>).authorization, 'Bearer k');
  assert.ok(!JSON.stringify(llm).includes('"k"'));
});

const i18n = readFileSync(new URL('../web/i18n.js', import.meta.url), 'utf8');
const TEXT = new Function(`${i18n.slice(i18n.indexOf('const TEXT'), i18n.indexOf('export const LANGS'))}; return TEXT;`)() as Record<string, string[]>;
const skip = findTool('anvil') ? false : 'Foundry (anvil) is not installed';

describe('a whole village day', { skip }, () => {
  let anvil: Anvil;
  let gateway: LocalGateway;
  let village: Village;
  let heartbeat: ReturnType<typeof setInterval>;
  const events: { type: string; data: unknown }[] = [];

  before(async () => {
    anvil = await startAnvil({ port: 8654, page: 'http://127.0.0.1:8802' });
    const { chain, market } = await Village.found(anvil.url, 31337);
    gateway = await startGateway({
      chain, token: market.token.address, executor: testAccount(EXECUTOR), appKey: demoKey('hsp app'), port: 8655, pollMs: 50, finalityBlocks: 2,
    });
    heartbeat = setInterval(() => void chain.dev.mine({ blocks: 1 }).catch(() => {}), 60);
    const hsp = new HspClient({ url: gateway.url });
    await hsp.connect();
    village = new Village({ market, hsp, paceMs: 0, lineDelayMs: 0, hspPollMs: 60 });
    village.on('event', e => events.push(e));
  });
  after(async () => {
    clearInterval(heartbeat);
    village?.stop();
    await gateway?.close();
    await anvil?.stop();
  });

  test('a hundred jobs, live ones included, change no balance', async () => {
    const wallets = (await village.state()).agents.map(a => a.wallet);
    await village.openDay({ jobs: 100 });
    assert.equal(village.phase, 'open');
    assert.equal(village.jobs.length, 100 + LIVE_JOBS.length);
    assert.equal(village.jobs.filter(j => j.live).length, LIVE_JOBS.length);
    assert.deepEqual(village.jobs.filter(j => j.rejected), []); // six live jobs at the same moment among them
    assert.equal(Object.values(village.nets()).reduce((a, b) => a + b, 0), 0);
    assert.deepEqual((await village.state()).agents.map(a => a.wallet), wallets);
    await assert.rejects(village.openDay(), /already open/);
  });

  test('cheating while the market is open fails in the open', async () => {
    const before = await village.market.chain.reader.getBlockNumber({ cacheTime: 0 });
    const { clerk, ledger } = village.market;
    const tickets = clerk.list().length;
    const play = async (kind: CheatKind) => {
      const result = await village.cheat(kind);
      for (const step of result.steps) assert.ok(`x_${step.key}` in TEXT, `the page has no sentence for ${step.key}`);
      assert.ok(result.verdict in TEXT);
      return { keys: result.steps.map(s => s.key), errors: result.steps.map(s => s.values.error).filter(Boolean), steps: result.steps };
    };
    const missing = 'problem_ticket-missing';
    const drop = await play('drop');
    assert.deepEqual(drop.keys, ['drop', missing, missing, 'commitsAnyway', 'takesRound', 'provesAbsence', 'paidFrom']);
    const [{ values: { amount, debtor, victim } }] = drop.steps;
    assert.deepEqual([drop.steps[1].who, drop.steps[2].who], [victim, debtor]);
    assert.equal(drop.steps[5].values.amount, amount);
    assert.deepEqual([drop.steps[6].values.fromDebtor, drop.steps[6].values.fromClerk], [amount, '0.00']);
    const inflate = await play('inflate');
    assert.deepEqual(inflate.keys, ['inflate', 'problem_not-my-debt', 'refusesTickets', 'refusesSignature']);
    assert.deepEqual(inflate.errors, ['BadSignature', 'BadSignature']);
    const redirect = await play('redirect');
    assert.deepEqual(redirect.keys, ['redirect', 'problem_ticket-changed', 'problem_ticket-changed', 'refusesRedirect']);
    assert.deepEqual(redirect.errors, ['BadTicket']);
    assert.deepEqual((await play('overissue')).keys, ['limit', 'tooMuch', 'noStamp']);
    const silent = await play('silent');
    assert.deepEqual(silent.keys, ['silent', 'shows', 'recomputes']);
    assert.equal(silent.steps.at(-1)!.values.answer, 'accepted');
    assert.deepEqual((await play('recipient')).keys, ['swaps', 'refusesToSign']);
    // While a scene is on a chain that will be rolled back, nothing else happens.
    const scene = village.cheat('drop');
    await assert.rejects(village.closeDay(), /scene/);
    await assert.rejects(village.cheat('silent'), /scene/);
    await scene;
    assert.equal(village.phase, 'open');
    assert.ok((await village.market.chain.reader.getBlockNumber({ cacheTime: 0 })) >= before);
    assert.equal(await ledger.currentDay(), 1n); // nothing was committed for real
    assert.equal(clerk.day, 1n);
    assert.equal(clerk.list().length, tickets);
  });

  test('a round that does not reach the ledger leaves the market open', async () => {
    const { ledger, clerk } = village.market;
    const tickets = clerk.list().length;
    const real = ledger.commit;
    ledger.commit = async () => { throw new Error('the node is gone'); };
    await assert.rejects(village.closeDay(), /node is gone/);
    ledger.commit = real;
    assert.equal(village.phase, 'open');
    assert.deepEqual(village.lines, []);
    assert.equal(village.statement('ondal'), undefined);
    const { hash } = (await village.market.members[0].agent.hire(
      { creditor: village.market.members[1].account, amount: 10_000n, day: 1n, job: 'late' }, s => clerk.stamp(s)));
    assert.equal(clerk.list().length, tickets + 1);
    assert.ok(hash);
  });

  test('the market clears: everybody signs, the round is on the ledger', async () => {
    const closing = village.closeDay();
    await assert.rejects(village.cheat('silent'), /until the market is cleared/);
    const round = await closing;
    assert.equal(village.lines.length, VILLAGERS.length);
    assert.ok(village.lines.every(l => l.signed && l.problems.length === 0));
    assert.equal(round.tickets, village.jobs.filter(j => !j.rejected).length + 1); // one was ordered by hand above
    assert.ok(village.bills.length > 0 && village.bills.length < VILLAGERS.length);
    assert.equal((await village.market.ledger.round(1n)).root, round.root);
    const book = await village.book('ondal');
    assert.equal(book.onChain!.root, book.statement!.root);
    const { chain } = await village.state();
    assert.deepEqual(await readRound(chain, book.day), { root: round.root, tickets: round.tickets }); // as the page asks
    await assert.rejects(readRound({ ...chain, ledger: chain.token }, book.day), /did not answer/);
    assert.equal(book.statement!.net, book.tickets.reduce((sum, t) => sum + (t.creditor === 'ondal' ? t.cents : -t.cents), 0));
    for (const v of VILLAGERS) {
      const c = checkBook(await village.book(v.id), chain, (id: string) => village.member(id).account);
      assert.deepEqual([c.hashes, c.sorted, c.root, c.onLedger, c.ownOk, c.netOk], Array(6).fill(true), v.id);
      assert.equal(c.count, round.tickets);
    }
    await assert.rejects(village.cheat('drop'), /first/); // the market is not open any more
  });

  test('a debtor that does not pay is played out and rolled back, clock included', async () => {
    const at = await chainNow(village.market.chain);
    const result = await village.cheat('default');
    assert.equal(result.steps.at(0)!.key, 'doesNotPay');
    assert.equal(result.steps.at(-1)!.key, 'suspends');
    for (const step of result.steps) assert.ok(`x_${step.key}` in TEXT);
    assert.ok((await chainNow(village.market.chain)) - at < 3600n);
    const { suspended } = (await village.market.ledger.agent(village.member(village.bills[0].debtor).account))!;
    assert.equal(suspended, false);
  });

  test('a declined bill stays open, then all bills are paid through HSP at the same moment and the round clears', async () => {
    const [first] = village.bills;
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 400 && !check(); i++) await new Promise(done => setTimeout(done, 25));
      assert.ok(check(), 'timed out');
    };
    const no = village.payBill(first.debtor);
    await until(() => first.status === 'approve-sign');
    assert.throws(() => village.answer(first.debtor, 'submit', true), /nothing is waiting/);
    village.answer(first.debtor, 'sign', false);
    await no;
    assert.equal(first.status, 'open');
    assert.equal(first.error, 'declined');
    const second = village.payBill(first.debtor);
    await until(() => first.status === 'approve-sign');
    village.answer(first.debtor, 'sign', true);
    await until(() => first.status === 'approve-submit');
    assert.ok(!first.steps.some(s => s.name === 'sign')); // still nothing signed
    village.answer(first.debtor, 'submit', false);
    await second;
    assert.equal(first.error, 'declined');
    assert.ok(!first.steps.some(s => s.name === 'sign'));

    const bills = village.bills as BillView[];
    const done = bills.map(bill => village.payBill(bill.debtor));
    for (const step of ['sign', 'submit'] as const) {
      await until(() => bills.every(bill => bill.status === `approve-${step}`));
      for (const bill of bills) village.answer(bill.debtor, step, true);
    }
    await Promise.all(done);
    for (const bill of bills) {
      assert.equal(bill.card!.payTo.toLowerCase(), bill.box.toLowerCase());
      assert.equal(bill.error, undefined);
      assert.equal(bill.status, 'paid');
      assert.equal(bill.payment!.status, 'payment-finalized');
      assert.ok(bill.payouts.every(p => p.receipt));
    }
    const state = JSON.stringify(await village.state(), (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    assert.equal(state.match(/0x[0-9a-fA-F]{130}/), null); // what the page can read holds no signature
    assert.ok(!state.includes('payment_mandate_json'));
    assert.equal(village.phase, 'cleared');
    assert.ok((await village.market.ledger.round(1n)).cleared);
    assert.ok((await village.market.ledger.transfers(1n)).every(t => t.status === 'paid-box' && t.referenced));
    for (const type of ['phase', 'job', 'draft', 'line', 'round', 'bill', 'cheat']) assert.ok(events.some(e => e.type === type), type);
  });

  test('the chain is not for web pages, and a second one does not join it', async () => {
    const asked = await fetch(anvil.url, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
    const allowed = asked.headers.get('access-control-allow-origin');
    assert.ok(allowed === null || allowed === 'http://127.0.0.1:8802', String(allowed));
    await assert.rejects(startAnvil({ port: 8654 }), /already in use/);
  });

  test('the next day starts clean', async () => {
    await village.openDay({ jobs: 20, live: false });
    assert.equal(village.day, 2);
    assert.equal(village.jobs.length, 20);
    assert.equal(village.bills.length, 0);
    await village.closeDay();
    assert.equal(village.history.length, 2);
  });
});
