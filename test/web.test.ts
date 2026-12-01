import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { keccak256 as reference, toHex } from 'viem';
import { TicketTree } from '../src/core/merkle.ts';
// @ts-expect-error plain JavaScript, also loaded by the page
import { checkBook, inTree, keccak256, rootOf } from '../web/verify.js';

const web = (name: string) => readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8');

test('the page’s own Keccak-256 agrees with the reference for every length around the block size', () => {
  for (const length of [0, 1, 31, 32, 63, 64, 65, 134, 135, 136, 137, 200, 271, 272, 273, 500]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 255);
    assert.equal(toHex(keccak256(bytes)), reference(bytes), `length ${length}`);
  }
});

test('the page builds the same trees and accepts the same proofs', () => {
  for (const size of [1, 2, 3, 7, 8, 9, 33]) {
    const tree = new TicketTree(Array.from({ length: size }, (_, i) => reference(toHex(i))));
    assert.equal(rootOf(tree.leaves), tree.root);
    for (let i = 0; i < size; i++) {
      assert.ok(inTree(tree.root, size, tree.leaves[i], i, tree.proof(i)));
      assert.ok(!inTree(tree.root, size, tree.leaves[i], i + 1, tree.proof(i)));
    }
  }
});

test('the page notices every kind of wrong book', () => {
  const tree = new TicketTree(Array.from({ length: 5 }, (_, i) => reference(toHex(i))));
  const ticket = (i: number, creditor: string, cents: number) =>
    ({ hash: tree.leaves[i], index: i, proof: tree.proof(i), creditor, debtor: 'x', cents });
  const book = {
    agent: 'me', tickets: [ticket(0, 'me', 7), ticket(3, 'other', 3)],
    statement: { root: tree.root, leaves: tree.leaves, net: 4 }, onChain: { root: tree.root, tickets: 5 },
  };
  const good = checkBook(book);
  assert.ok(good.sorted && good.root && good.netOk && good.proofs === 2 && good.onLedger);
  assert.equal(checkBook({ ...book, statement: { ...book.statement, net: 5 } }).netOk, false);
  assert.equal(checkBook({ ...book, onChain: { root: reference('0x01'), tickets: 5 } }).root, false);
  assert.equal(checkBook({ ...book, statement: { ...book.statement, leaves: [...tree.leaves].reverse() } }).sorted, false);
  assert.equal(checkBook({ ...book, tickets: [{ ...ticket(0, 'me', 7), hash: reference('0x02') }] }).proofs, 0);
  assert.equal(checkBook({ ...book, statement: undefined }), null);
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
    for (const [, key] of web(file).matchAll(/data-t="([\w-]+)"/g)) assert.ok(key in table, `${file} uses ${key}`);
  }
});
