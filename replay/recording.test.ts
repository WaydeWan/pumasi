/** npm run test:site: the recording behind the public page is complete and right, and the player gives it back in any order. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { TicketTree } from '../src/core/merkle.ts';
import type { Row } from '../src/core/types.ts';
import { seeded, VILLAGERS } from '../src/village/villagers.ts';
// @ts-expect-error plain JavaScript, also loaded by the page
import { checkBook, readRound } from '../web/verify.js';
// @ts-expect-error plain JavaScript, also loaded by the page
import { Player, RPC } from './player.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const file = (name: string) => readFileSync(join(root, name), 'utf8');
const r = JSON.parse(file('replay/recording.json'));
const KINDS = ['drop', 'inflate', 'overissue', 'silent', 'recipient', 'redirect'];
const ids: string[] = VILLAGERS.map(v => v.id);
const debtors: string[] = r.close.answer.transfers.map((t: { from: string }) => t.from).filter((id: string, i: number, all: string[]) => all.indexOf(id) === i);
const jobs = r.open.events.filter((e: unknown[]) => e[2] === 'job').map((e: unknown[]) => e[3]);
const bills = r.close.events.find((e: unknown[]) => e[2] === 'round')[3].bills;
const cents = (text: string) => Math.round(Number(text) * 100);
const i18n = file('web/i18n.js');
const TEXT = new Function(`${i18n.slice(i18n.indexOf('const TEXT'), i18n.indexOf('export const LANGS'))}; return TEXT;`)() as Record<string, string[]>;

const request = async (player: InstanceType<typeof Player>, method: string, path: string, body?: unknown) => player.request(method, path, body);
/** A player that does not wait, and what it told. */
const fast = () => {
  const player = new Player(r, { sleep: () => Promise.resolve() });
  const told: { type: string; data: Record<string, unknown> }[] = [];
  player.listen((event: never) => told.push(event));
  return { player, told };
};
const settled = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 2000 && !check(); i++) await new Promise(done => setImmediate(done));
  assert.ok(check(), `timed out: ${what}`);
};
const work = async () => {
  const p = fast();
  assert.equal((await request(p.player, 'POST', '/api/day/open')).status, 202);
  await settled(() => p.player.phase === 'open' && !p.player.busy, 'the jobs');
  return p;
};
const payAll = async (player: InstanceType<typeof Player>, order: string[], together: boolean) => {
  const bill = (id: string) => player.bills.find((b: { debtor: string }) => b.debtor === id);
  const one = async (id: string) => {
    assert.equal((await request(player, 'POST', `/api/bills/${id}/pay`)).status, 202);
    for (const step of ['sign', 'submit']) {
      await settled(() => bill(id).status === `approve-${step}`, `${id} ${step}`);
      assert.equal((await request(player, 'POST', `/api/bills/${id}/answer`, { step, yes: true })).status, 200);
    }
    await settled(() => bill(id).status === 'paid', `${id} paid`);
  };
  if (together) await Promise.all(order.map(one));
  else for (const id of order) await one(id);
};

test('a whole day was recorded: 306 stamped jobs, six of them done by a model, all ten agents signed', () => {
  assert.equal(jobs.length, 306);
  assert.deepEqual(jobs.map((j: { n: number }) => j.n).sort((a: number, b: number) => a - b), Array.from({ length: 306 }, (_, i) => i + 1));
  assert.equal(new Set(jobs.map((j: { hash: string }) => j.hash)).size, 306);
  assert.ok(jobs.every((j: { rejected?: string }) => !j.rejected));
  const live = jobs.filter((j: { live?: { by: string } }) => j.live);
  assert.equal(live.length, 6);
  assert.ok(live.every((j: { live: { by: string; output: string } }) => j.live.by === 'model' && j.live.output.length > 0));
  assert.ok(r.model && /^\d{4}-\d\d-\d\d$/.test(r.made));
  assert.equal(jobs.reduce((s: number, j: { cents: number }) => s + j.cents, 0), cents(r.close.answer.gross));
  const lines = r.close.events.filter((e: unknown[]) => e[2] === 'line').map((e: unknown[]) => e[3]);
  assert.deepEqual(lines.map((l: { agent: string }) => l.agent), ids);
  assert.ok(lines.every((l: { signed: boolean; problems: unknown[] }) => l.signed && l.problems.length === 0));
});

test('the page understands every recorded event', () => {
  const app = file('web/app.js');
  const parts = [r.open, r.close, ...Object.values(r.bills as Record<string, Record<string, unknown>>).flatMap(b => [b.sign, b.submit, b.settle])];
  for (const type of new Set(parts.flatMap(p => (p as { events: unknown[][] }).events.map(e => e[2])))) {
    assert.match(app, new RegExp(`\\n  (async )?'?${type}'?\\(`), `${type}`);
  }
  assert.deepEqual(r.cleared.phase, 'cleared');
});

test('the real jobs were done well enough to be shown, and no price was paid that the hirer did not name or agree to', () => {
  const live = jobs.filter((j: { live?: unknown }) => j.live).map((j: { live: Record<string, unknown> }) => j.live);
  assert.ok(live.every((l: Record<string, unknown>) => l.deal === true && l.accepted === true && Number(l.cents) >= 1));
  const fact = live.find((l: Record<string, unknown>) => l.kind === 'factcheck') as { brief: string; output: string };
  assert.match(fact.brief, /published in 1446/);
  assert.match(fact.output, /^\W*true\b/i);
});

test('the recorded day rebuilds the recorded root, in the page’s own code and in the core', async () => {
  const { table } = r.close;
  const hashes: string[] = table.map((row: { hash: string }) => row.hash);
  assert.deepEqual([...hashes].sort(), hashes);
  assert.deepEqual([...hashes].sort(), jobs.map((j: { hash: string }) => j.hash).sort());
  const accountOf = (id: string) => r.idle.agents.find((a: { id: string }) => a.id === id).account;
  const rows = table.map((row: { hash: string; debtor: string; creditor: string; amount: string }): Row =>
    ({ ticket: row.hash as `0x${string}`, debtor: accountOf(row.debtor), creditor: accountOf(row.creditor), amount: BigInt(row.amount) }));
  assert.equal(new TicketTree(rows).root, r.close.answer.root);
  const { player } = await work();
  await request(player, 'POST', '/api/day/close');
  const ask = async (_: string, init: { body: string }) => new Response(JSON.stringify((await request(player, 'POST', RPC, JSON.parse(init.body))).body));
  const { chain } = player.state();
  for (const id of ids) {
    const { body: book } = await request(player, 'GET', `/api/agents/${id}/book`);
    book.onChain = await readRound(chain, book.day, ask); // the recorded answer of the chain
    assert.deepEqual(book.onChain, { root: r.close.answer.root, tickets: 306 });
    const check = checkBook(book, chain, accountOf);
    assert.ok(check.hashes && check.sorted && check.root && check.ownOk && check.netOk && check.onLedger, id);
    assert.deepEqual([check.count, check.own], [306, book.tickets.length], id);
  }
  // one cent more on one ticket is noticed
  const { body: book } = await request(player, 'GET', '/api/agents/cham/book');
  book.statement.table[7].amount = String(BigInt(book.statement.table[7].amount) + 10_000n);
  const check = checkBook(book, chain, accountOf);
  assert.deepEqual([check.hashes, check.root, check.netOk], [false, false, false]);
});

test('the recording holds no signature', () => {
  const text = file('replay/recording.json');
  assert.equal(text.match(/0x[0-9a-fA-F]{130}(?![0-9a-fA-F])/), null);
  assert.ok(!text.includes('payment_mandate_json'));
});

test('every bill was recorded from the press to the receipt', () => {
  assert.equal(bills.length, 6);
  assert.deepEqual(Object.keys(r.bills).sort(), [...debtors].sort());
  assert.equal(bills.reduce((s: number, b: { total: string }) => s + cents(b.total), 0), cents(r.close.answer.netted));
  for (const { debtor, total } of bills) {
    const { sign, submit, settle } = r.bills[debtor];
    const last = (p: { events: unknown[][] }) => p.events.at(-1)![3] as Record<string, never>;
    assert.equal(last(sign).status, 'approve-sign');
    assert.equal(last(submit).status, 'approve-submit');
    const paid = last(settle) as unknown as { status: string; total: string; payment: { status: string; approvals: number; attributionVerified: boolean }; payouts: { receipt: string; amount: string }[]; steps: { name: string }[]; error?: string };
    assert.equal(paid.status, 'paid');
    assert.equal(paid.error, undefined);
    assert.deepEqual([paid.payment.status, paid.payment.approvals, paid.payment.attributionVerified], ['payment-finalized', 2, true]);
    assert.ok(paid.payouts.every(p => /^0x[0-9a-f]{64}$/.test(p.receipt)));
    assert.equal(paid.payouts.reduce((s, p) => s + cents(p.amount), 0), cents(total));
    const names = paid.steps.map(s => s.name);
    assert.ok(![...sign.events, ...submit.events].some((e: unknown[]) => (e[3] as { steps?: { name: string }[] }).steps?.some(s => s.name === 'sign')), 'signed before both approvals');
    for (const step of ['get_chain_config', 'create_order', 'get_order', 'prepare_payment', 'sign', 'finalize_payment', 'submit_payment', 'query_payment', 'collect', 'receipt']) assert.ok(names.includes(step), `${debtor} ${step}`);
  }
});

test('every scene was recorded, the unpaid bill once for each debtor, with sentences in three languages', () => {
  assert.deepEqual(Object.keys(r.cheats).sort(), [...KINDS].sort());
  assert.deepEqual(Object.keys(r.unpaid).sort(), [...debtors].sort());
  for (const { result } of [...Object.values(r.cheats), ...Object.values(r.unpaid)] as { result: { steps: { key: string; who: string }[]; verdict: string } }[]) {
    assert.ok(result.steps.length > 0);
    for (const step of result.steps) {
      assert.equal(TEXT[`x_${step.key}`]?.length, 3, step.key);
      assert.ok(ids.includes(step.who) || TEXT[step.who], step.who);
    }
    assert.equal(TEXT[result.verdict]?.length, 3, result.verdict);
  }
  for (const id of debtors) assert.equal(r.unpaid[id].result.steps[0].who, id);
});

test('the player plays the day in the order of the presses, whichever that is', async () => {
  for (let round = 0; round < 8; round++) {
    const random = seeded(round + 1);
    const order = [...debtors].sort(() => random() - 0.5);
    const { player, told } = await work();
    assert.equal(player.state().jobs.length, 306);
    assert.equal(player.state().replay, true);
    for (const kind of [...KINDS].sort(() => random() - 0.5)) {
      assert.deepEqual((await request(player, 'POST', '/api/cheat', { kind })).body, r.cheats[kind].result, kind);
    }
    const closed = await request(player, 'POST', '/api/day/close');
    assert.deepEqual(closed.body, r.close.answer);
    assert.deepEqual(player.agents(), r.close.stage.agents);
    // the scene of the unpaid bill is the one of the largest bill that is still open
    const largest = (list: string[]) => [...list].sort((a, b) => cents(bills.find((x: { debtor: string }) => x.debtor === b).total) - cents(bills.find((x: { debtor: string }) => x.debtor === a).total))[0];
    if (round % 2) await payAll(player, order, true);
    else {
      for (const [i, id] of order.entries()) {
        const { body } = await request(player, 'POST', '/api/cheat', { kind: 'default' });
        assert.deepEqual(body, r.unpaid[largest(order.slice(i))].result);
        await payAll(player, [id], false);
      }
    }
    await settled(() => player.phase === 'cleared', 'cleared');
    // the money ends where it ended in the recording
    assert.deepEqual(player.agents(), r.end.agents);
    assert.deepEqual(player.bills.map((b: { debtor: string; status: string }) => [b.debtor, b.status]), bills.map((b: { debtor: string }) => [b.debtor, 'paid']));
    for (const id of debtors) assert.deepEqual({ ...player.bills.find((b: { debtor: string }) => b.debtor === id), card: 0 }, { ...r.bills[id].settle.events.at(-1)[3], card: 0 });
    assert.equal(told.filter(e => e.type === 'phase').map(e => e.data.phase).join(), 'open,closing,committed,cleared');
    assert.equal(told.filter(e => e.type === 'job').length, 306);
  }
});

test('bonds and wallets after each payment are the recorded ones', async () => {
  const { player } = await work();
  await request(player, 'POST', '/api/day/close');
  for (const id of Object.keys(r.bills)) { // in the order of the recording
    await payAll(player, [id], false);
    assert.deepEqual(player.agents(), r.bills[id].paid.agents, id);
  }
});

test('presses that make no sense are refused as the server refuses them', async () => {
  const { player, told } = fast();
  const refused = async (path: string, body: unknown, message: RegExp) => {
    const answer = await request(player, 'POST', path, body);
    assert.equal(answer.status, 400, path);
    assert.match(answer.body.error, message);
  };
  await refused('/api/day/close', {}, /not open/);
  await refused('/api/cheat', { kind: 'drop' }, /open the market first/);
  await refused('/api/cheat', { kind: 'default' }, /leave a bill unpaid/);
  await refused('/api/bills/dure/pay', {}, /no bill/);
  await refused('/api/bills/dure/answer', { step: 'sign', yes: true }, /nothing is waiting/);
  assert.equal((await request(player, 'GET', '/api/agents/nobody/book')).status, 404);
  assert.equal((await request(player, 'GET', '/api/agents/cham/book')).body.tickets.length, 0);
  let halfway: { tickets: { hash: string }[] } | undefined;
  let busy: { status: number; body: { error: string } } | undefined;
  player.listen(({ type, data }: { type: string; data: { n: number } }) => {
    if (type !== 'job' || data.n !== 150) return;
    halfway = player.book('cham');
    void player.request('POST', '/api/cheat', { kind: 'silent' }).then((a: typeof busy) => { busy = a; });
  });
  await request(player, 'POST', '/api/day/open');
  await refused('/api/day/open', {}, /already open/);
  await settled(() => !player.busy && player.phase === 'open', 'the jobs');
  assert.ok(halfway!.tickets.length > 0 && halfway!.tickets.length < player.book('cham').tickets.length);
  assert.match(busy!.body.error, /until the jobs/);
  await refused('/api/cheat', { kind: 'rm -rf' }, /unknown trick/);
  await refused('/api/cheat', { kind: 'default' }, /leave a bill unpaid/);
  await request(player, 'POST', '/api/day/close');
  await refused('/api/cheat', { kind: 'drop' }, /open the market first/);

  // no, at the first and at the second question; then yes
  const bill = () => player.bills.find((b: { debtor: string }) => b.debtor === 'sise');
  for (const no of ['sign', 'submit']) {
    await request(player, 'POST', '/api/bills/sise/pay');
    await refused('/api/bills/sise/pay', {}, /already being paid/);
    for (const step of ['sign', 'submit']) {
      await settled(() => bill().status === `approve-${step}`, step);
      const left = Date.parse(bill().card.quoteExpiresAt) - Date.now();
      assert.ok(left > 200_000 && left <= 300_000, `the quote has ${left} ms left`);
      await refused('/api/cheat', { kind: 'default' }, /payment in progress/);
      await request(player, 'POST', '/api/bills/sise/answer', { step, yes: step !== no });
      if (step === no) break;
    }
    await settled(() => bill().status === 'open', 'open again');
    assert.equal(bill().error, 'declined');
  }
  await payAll(player, debtors, false);
  await settled(() => player.phase === 'cleared', 'cleared');

  // and once more from the start
  told.length = 0;
  await request(player, 'POST', '/api/day/open');
  await settled(() => !player.busy && player.phase === 'open', 'the jobs again');
  assert.equal(told.filter(e => e.type === 'job').length, 306);
  assert.equal(player.state().bills.length, 0);
  assert.deepEqual(player.agents(), r.idle.agents);
});

test('site/ is what npm run site makes, small, and asks nobody else for anything', () => {
  const made = mkdtempSync(join(tmpdir(), 'pumasi-site-'));
  try {
    execFileSync(process.execPath, [join(root, 'scripts/site.mjs'), made]);
    assert.deepEqual(readdirSync(join(root, 'site')).sort(), readdirSync(made).sort());
    for (const name of readdirSync(made)) assert.ok(readFileSync(join(root, 'site', name)).equals(readFileSync(join(made, name))), `${name} is old: npm run site`);
  } finally {
    rmSync(made, { recursive: true });
  }
  const names = readdirSync(join(root, 'site'));
  assert.ok(names.reduce((s, n) => s + statSync(join(root, 'site', n)).size, 0) < 4_000_000);
  const page = file('site/index.html');
  for (const [, address] of page.matchAll(/(?:src|href)="([^"]*)"/g)) {
    assert.ok(/^(\.\/|#|[\w-]+\.\w+$)/.test(address) || address === 'https://github.com/WaydeWan/pumasi', address);
  }
  assert.match(page, /Content-Security-Policy" content="default-src 'none'; script-src 'self'/);
  for (const name of names.filter(n => /\.(js|css|html)$/.test(n))) {
    for (const [address] of file(`site/${name}`).matchAll(/https?:\/\/[^\s'"`)<]+/g)) {
      assert.ok(/^(http:\/\/www\.w3\.org\/2000\/svg|https:\/\/github\.com\/WaydeWan\/pumasi|https:\/\/www\.youtube-nocookie\.com)/.test(address), `${name}: ${address}`);
    }
  }
});
