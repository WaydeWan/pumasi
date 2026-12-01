import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { keccak256 as reference, toHex } from 'viem';
import { hashTicket, pumasiDomain } from '../src/core/eip712.ts';
import { TicketTree, leafOf, rowOf } from '../src/core/merkle.ts';
import { netAll, settlementPlan } from '../src/core/netting.ts';
import type { Address, Hex } from '../src/core/types.ts';
// @ts-expect-error plain JavaScript, also loaded by the page
import * as page from '../web/verify.js';

const web = (name: string) => readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8');

test('the page’s own Keccak-256 agrees with the reference for every length around the block size', () => {
  for (const length of [0, 1, 31, 32, 63, 64, 65, 134, 135, 136, 137, 200, 271, 272, 273, 500]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 255);
    assert.equal(page.toHex(page.keccak256(bytes)), reference(bytes), `length ${length}`);
  }
});

const chain = { id: 31337, ledger: '0x5FbDB2315678afecb367f032d93F642f64180aa3' as Address };
const accounts: Record<string, Address> = {
  me: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', you: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', she: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
};
const accountOf = (id: string) => accounts[id];

/** A day as the server sends it, from tickets [debtor, creditor, cents]. */
function dayOf(list: [string, string, number][]) {
  const tickets = list.map(([debtor, creditor, cents], i) => {
    const ticket = {
      debtor: accounts[debtor], creditor: accounts[creditor], amount: BigInt(cents) * 10_000n, day: 3n, seq: BigInt(i + 1), job: reference(toHex(i)),
    };
    return { debtor, creditor, cents, ticket, hash: hashTicket(pumasiDomain(chain.id, chain.ledger), ticket) };
  });
  const tree = new TicketTree(tickets.map(rowOf));
  const nets = netAll(tickets.map(t => t.ticket));
  const idOf = (account: string) => Object.keys(accounts).find(id => accounts[id].toLowerCase() === account.toLowerCase())!;
  const table = tree.rows.map(row => {
    const t = tickets.find(x => x.hash === row.ticket)!;
    return { hash: row.ticket, debtor: t.debtor, creditor: t.creditor, amount: row.amount.toString(), seq: Number(t.ticket.seq), job: t.ticket.job as string };
  });
  const mine = tickets.filter(t => t.debtor === 'me' || t.creditor === 'me').map(({ hash, debtor, creditor, cents }) => ({ hash, debtor, creditor, cents }));
  return {
    agent: 'me', day: 3, tickets: mine,
    statement: {
      root: tree.root, net: Number((nets.get(accounts.me.toLowerCase() as Address) ?? 0n) / 10_000n), table,
      plan: settlementPlan(nets).map(p => ({ from: idOf(p.from), to: idOf(p.to), amount: p.amount.toString() })),
    },
    onChain: { root: tree.root, tickets: tree.rows.length },
  };
}
const check = (book: unknown) => page.checkBook(book, chain, accountOf);

test('the page hashes tickets, leaves and trees as the ledger does', () => {
  const domain = page.domainOf(chain);
  for (const size of [0, 1, 2, 3, 7, 8, 9, 33]) {
    const tickets = Array.from({ length: size }, (_, i) => ({
      debtor: accounts.me, creditor: accounts.you, amount: 10_000n * BigInt(i + 1), day: 3n, seq: BigInt(i + 1), job: reference(toHex(i)),
    }));
    const rows = tickets.map(ticket => rowOf({ ticket, hash: hashTicket(pumasiDomain(chain.id, chain.ledger), ticket) }));
    for (const [i, t] of tickets.entries()) {
      assert.equal(page.ticketHash(domain, t.day, { from: t.debtor, to: t.creditor, amount: t.amount, seq: t.seq, job: t.job }), rows[i].ticket);
      assert.equal(page.leafOf({ hash: rows[i].ticket, from: t.debtor, to: t.creditor, amount: t.amount }), leafOf(rows[i]));
    }
    const tree = new TicketTree(rows);
    assert.equal(page.rootOf(tree.rows.map(leafOf)), tree.root);
  }
});

const honest = () => dayOf([['me', 'you', 7], ['you', 'she', 4], ['she', 'me', 3], ['me', 'she', 2], ['you', 'me', 9]]);
const all = (c: Record<string, unknown>) => [c.hashes, c.sorted, c.root, c.ownOk, c.netOk];

test('an honest day passes every check of the page', () => {
  const c = check(honest());
  assert.deepEqual(all(c), [true, true, true, true, true]);
  assert.deepEqual([c.count, c.own, c.net, c.onLedger], [5, 4, 3, true]);
  assert.equal(check({ ...honest(), statement: undefined }), null);
  assert.equal(check({ ...honest(), onChain: undefined }).onLedger, false);
});

test('the page notices every kind of wrong day', () => {
  const failing = (change: (book: ReturnType<typeof honest>) => void) => {
    const book = honest();
    change(book);
    return all(check(book)).map((ok, i) => (ok ? '' : ['hashes', 'sorted', 'root', 'own', 'net'][i])).filter(Boolean);
  };
  const mine = (book: ReturnType<typeof honest>) => book.statement.table.find(r => r.debtor === 'me')!;
  // An amount, an agent, a number or a job that is not what was signed: the hash does not come out.
  for (const change of [{ amount: '10000' }, { creditor: 'me' }, { seq: 77 }, { job: reference('0xff') as string }]) {
    assert.ok(failing(book => { Object.assign(book.statement.table.find(r => r.debtor === 'you' && r.creditor === 'she')!, change); }).includes('hashes'), JSON.stringify(change));
  }
  assert.deepEqual(failing(book => { book.statement.table.reverse(); }), ['sorted', 'root']);
  assert.deepEqual(failing(book => { book.onChain.root = reference('0x01'); }), ['root']);
  assert.deepEqual(failing(book => { book.onChain.tickets = 6; }), ['root']);
  assert.deepEqual(failing(book => { book.statement.root = reference('0x01'); }), ['root']);
  assert.deepEqual(failing(book => { book.statement.net = 4; }), ['net']);
  assert.deepEqual(failing(book => { book.statement.plan.pop(); }), ['net']);
  assert.deepEqual(failing(book => { book.statement.plan[0].amount = '1'; }), ['net']);
  // A debt in its name that the agent does not know, and a ticket that is not in the table.
  assert.deepEqual(failing(book => { book.tickets = book.tickets.filter(t => t.hash !== mine(book).hash); }), ['own']);
  assert.deepEqual(failing(book => { book.tickets.push({ hash: reference('0x05'), debtor: 'you', creditor: 'me', cents: 5 }); }), ['own']);
  assert.deepEqual(failing(book => { book.tickets[0].cents = 70; }), ['own']);
  // Another ledger: all hashes are others.
  const c = page.checkBook(honest(), { ...chain, ledger: accounts.she }, accountOf);
  assert.equal(c.hashes, false);
});

test('a ticket that is in the table twice, in other letters, is noticed', () => {
  const book = honest();
  const [first] = book.statement.table;
  book.statement.table.splice(1, 0, { ...first, hash: `0x${first.hash.slice(2).toUpperCase()}` as Hex });
  assert.equal(check(book).sorted, false);
});

test('every text exists in three languages, with the same placeholders, and every used key exists', () => {
  const source = web('i18n.js');
  const table = new Function(`${source.slice(source.indexOf('const TEXT'), source.indexOf('export const LANGS'))}; return TEXT;`)() as Record<string, string[]>;
  for (const [key, entry] of Object.entries(table)) {
    assert.equal(entry.length, 3, key);
    const holes = entry.map(text => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]))].sort().join());
    assert.equal(new Set(holes).size, 1, `${key}: ${holes.join(' / ')}`);
    assert.ok(entry.every(text => text.trim().length > 0), key);
  }
  for (const file of ['app.js', 'map.js', 'index.html']) {
    for (const [, key] of web(file).matchAll(/\bt\('([\w-]+)'/g)) assert.ok(key in table, `${file} uses ${key}`);
    for (const [, a, b] of web(file).matchAll(/\bt\([\w. ]+ \? '([\w-]+)' : '([\w-]+)'/g)) assert.ok(a in table && b in table, `${file} uses ${a} and ${b}`);
    for (const [, key] of web(file).matchAll(/data-t="([\w-]+)"/g)) assert.ok(key in table, `${file} uses ${key}`);
  }
});

test('what comes from agents, the model or the server cannot put markup into the page', () => {
  const source = web('app.js');
  const esc = new Function(`${source.slice(source.indexOf('const esc ='), source.indexOf('const usd ='))}; return esc;`)() as (v: unknown) => string;
  assert.equal(esc(`<img src=x onerror="alert('1')">&`).match(/[<>"']/), null);
  assert.equal(esc('<b>'), '&#60;b&#62;');
  assert.equal(esc(undefined), '');
  // Text that is not ours never reaches the page as it is: not as the whole of a ${}, and not as a value for a sentence.
  const fields = ['l.brief', 'l.why', 'l.output', 'l.check', 'c.payTo', 'c.payer', 'c.merchantName', 'c.quoteExpiresAt', 'bill.error', 'bill.box',
    'result.error', 'r.root', 'r.tx', 'line.sig', 'x.hash', 'S.team', 'a.en'];
  for (const field of fields) {
    const raw = new RegExp(`(?<!esc\\()(?<!short\\()(?<!e = )\\b${field.replace('.', '\\.')}\\b(?=\\s*[},])`);
    assert.equal(raw.exec(source)?.[0], undefined, `${field} is not escaped`);
    assert.ok(source.includes(field), field);
  }
});
