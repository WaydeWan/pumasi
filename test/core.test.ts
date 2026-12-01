import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, toHex, type Hex } from 'viem';
import { canonicalJson, jobHash, sha256Canonical } from '../src/core/canonical.ts';
import { TicketTree, isSorted, rootOf, verifyProof } from '../src/core/merkle.ts';
import { netAll, settlementPlan, summarize } from '../src/core/netting.ts';
import type { Address, Pay } from '../src/core/types.ts';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const leaf = (n: number) => keccak256(toHex(n));

/** Small deterministic random numbers, so a failure can be repeated. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('canonical JSON follows the example in the HSP documentation', () => {
  assert.equal(canonicalJson({ b: 2, a: 1, nested: { z: 'last', m: 'middle' } }), '{"a":1,"b":2,"nested":{"m":"middle","z":"last"}}');
  assert.equal(
    canonicalJson({ merchant_name: 'My Store', id: 'cart-123', cart_expiry: '2024-03-01T12:00:00Z' }),
    '{"cart_expiry":"2024-03-01T12:00:00Z","id":"cart-123","merchant_name":"My Store"}');
  assert.equal(sha256Canonical({ b: 1, a: [2, 1] }), sha256Canonical({ a: [2, 1], b: 1 }));
  assert.notEqual(sha256Canonical({ a: [1, 2] }), sha256Canonical({ a: [2, 1] }));
  assert.match(sha256Canonical({}), /^[0-9a-f]{64}$/);
});

test('canonical JSON drops undefined, writes big integers as text and refuses NaN', () => {
  assert.equal(canonicalJson({ a: undefined, b: 5n }), '{"b":"5"}');
  assert.throws(() => canonicalJson({ a: NaN }));
  assert.equal(jobHash({ x: 1, y: 2 }), jobHash({ y: 2, x: 1 }));
});

test('tree proofs hold for every size and leaf, and only for the right index', () => {
  for (let size = 1; size <= 33; size++) {
    const tree = new TicketTree(Array.from({ length: size }, (_, i) => leaf(i)));
    assert.ok(isSorted(tree.leaves));
    assert.equal(rootOf(tree.leaves), tree.root);
    for (let i = 0; i < size; i++) {
      const proof = tree.proof(i);
      assert.ok(verifyProof(tree.root, size, tree.leaves[i], i, proof));
      assert.ok(!verifyProof(tree.root, size, tree.leaves[i], (i + 1) % Math.max(size, 2), proof));
      assert.ok(!verifyProof(tree.root, size, leaf(10_000), i, proof));
    }
  }
});

test('a tree refuses duplicates and an empty tree has a zero root', () => {
  assert.throws(() => new TicketTree([leaf(1), leaf(1)]), /twice/);
  assert.equal(new TicketTree([]).root, `0x${'00'.repeat(32)}`);
});

test('a gap proves absence, and there is no gap for a member', () => {
  const tree = new TicketTree(Array.from({ length: 13 }, (_, i) => leaf(i)));
  assert.equal(tree.gap(leaf(4)), undefined);
  for (const probe of [leaf(500), `0x${'00'.repeat(31)}01` as Hex, `0x${'ff'.repeat(32)}` as Hex]) {
    const gap = tree.gap(probe)!;
    if (gap.index > 0) {
      assert.ok(gap.left < probe);
      assert.ok(verifyProof(tree.root, 13, gap.left, gap.index - 1, gap.leftProof));
    }
    if (gap.index < 13) {
      assert.ok(gap.right > probe);
      assert.ok(verifyProof(tree.root, 13, gap.right, gap.index, gap.rightProof));
    }
  }
});

test('an unsorted list is recognised', () => {
  const tree = new TicketTree([leaf(1), leaf(2), leaf(3)]);
  assert.ok(!isSorted([...tree.leaves].reverse()));
  assert.ok(!isSorted([tree.leaves[0], tree.leaves[0], tree.leaves[1]]));
});

test('a circle nets to nothing', () => {
  const [a, b, c] = [address(1), address(2), address(3)];
  const tickets = [
    { debtor: a, creditor: b, amount: 5n }, { debtor: b, creditor: c, amount: 5n }, { debtor: c, creditor: a, amount: 5n },
  ];
  assert.deepEqual([...netAll(tickets).values()], [0n, 0n, 0n]);
  assert.deepEqual(settlementPlan(netAll(tickets)), []);
});

function check(nets: Map<Address, bigint>, plan: Pay[]) {
  const left = new Map(nets);
  for (const pay of plan) {
    assert.ok(pay.amount > 0n);
    assert.ok(nets.get(pay.from)! < 0n, 'only debtors pay');
    assert.ok(nets.get(pay.to)! > 0n, 'only creditors receive');
    left.set(pay.from, left.get(pay.from)! + pay.amount);
    left.set(pay.to, left.get(pay.to)! - pay.amount);
  }
  for (const rest of left.values()) assert.equal(rest, 0n);
}

test('random days settle exactly, never with more than n - 1 transfers, and never in more money than before', () => {
  const next = random(7);
  for (let round = 0; round < 300; round++) {
    const n = 2 + Math.floor(next() * 20);
    const tickets = Array.from({ length: Math.floor(next() * 200) }, () => {
      const debtor = Math.floor(next() * n);
      const creditor = (debtor + 1 + Math.floor(next() * (n - 1))) % n;
      return { debtor: address(debtor + 1), creditor: address(creditor + 1), amount: BigInt(1 + Math.floor(next() * 12)) };
    });
    const nets = netAll(tickets);
    assert.equal([...nets.values()].reduce((a, b) => a + b, 0n), 0n);
    const plan = settlementPlan(nets);
    check(nets, plan);
    assert.ok(plan.length <= Math.max(0, nets.size - 1));
    const gross = tickets.reduce((sum, t) => sum + t.amount, 0n);
    assert.ok(plan.reduce((sum, p) => sum + p.amount, 0n) <= gross);
  }
});

test('the plan is as short as it can be: brute force agrees for small villages', () => {
  const fewest = (nets: bigint[]): number => {
    const open = nets.filter(x => x !== 0n);
    let best = open.length;
    const groups = (rest: bigint[], count: number) => {
      if (!rest.length) { best = Math.min(best, open.length - count); return; }
      const [first, ...others] = rest;
      for (let mask = 0; mask < 2 ** others.length; mask++) {
        const inside = others.filter((_, i) => mask & (1 << i));
        if (inside.reduce((a, b) => a + b, first) === 0n) groups(others.filter((_, i) => !(mask & (1 << i))), count + 1);
      }
    };
    if (open.length) groups(open, 0);
    return best;
  };
  const next = random(11);
  for (let round = 0; round < 60; round++) {
    const n = 2 + Math.floor(next() * 6);
    const values = Array.from({ length: n }, () => BigInt(Math.floor(next() * 9) - 4));
    values.push(-values.reduce((a, b) => a + b, 0n));
    const nets = new Map(values.map((v, i) => [address(i + 1), v] as const));
    const plan = settlementPlan(nets);
    check(nets, plan);
    assert.equal(plan.length, fewest(values));
  }
});

test('the plan is the same whatever the order of the tickets', () => {
  const tickets = Array.from({ length: 40 }, (_, i) => ({
    debtor: address(1 + (i * 7) % 5), creditor: address(1 + (i * 3 + 1) % 5 === 1 + (i * 7) % 5 ? 6 : 1 + (i * 3 + 1) % 5), amount: BigInt(1 + i % 9),
  }));
  assert.deepEqual(settlementPlan(netAll(tickets)), settlementPlan(netAll([...tickets].reverse())));
});

test('nets that do not add up are refused', () => {
  assert.throws(() => settlementPlan(new Map([[address(1), 5n], [address(2), -4n]])), /add up/);
});

test('the summary counts one payment per debtor', () => {
  const job = `0x${'00'.repeat(32)}` as Hex;
  const t = (debtor: number, creditor: number, amount: bigint, seq: bigint) =>
    ({ debtor: address(debtor), creditor: address(creditor), amount, day: 1n, seq, job });
  const tickets = [t(1, 2, 4n, 1n), t(1, 3, 3n, 2n), t(2, 3, 1n, 1n)];
  const plan = settlementPlan(netAll(tickets));
  assert.deepEqual(summarize(tickets, plan), { tickets: 3, gross: 8n, netted: 7n, transfers: 2, payments: 1, agents: 3 });
});
