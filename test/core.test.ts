import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, numberToHex, toHex, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { canonicalJson, jobHash, sha256Canonical } from '../src/core/canonical.ts';
import { compact, recover, signHash } from '../src/core/eip712.ts';
import { TicketTree, isSorted, rootOf, verifyProof } from '../src/core/merkle.ts';
import { netAll, settlementPlan, summarize } from '../src/core/netting.ts';
import { checkStatement, type Known } from '../src/core/statement.ts';
import type { Address, Pay, Row, StampedTicket, Statement } from '../src/core/types.ts';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const row = (n: number): Row => ({ ticket: keccak256(toHex(n)), debtor: address(n + 1), creditor: address(n + 2), amount: BigInt(n + 1) });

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

test('tree proofs hold for every size and row, and only for the right place and content', () => {
  for (let size = 1; size <= 33; size++) {
    const tree = new TicketTree(Array.from({ length: size }, (_, i) => row(i)));
    assert.ok(isSorted(tree.rows));
    assert.equal(rootOf(tree.rows), tree.root);
    for (let i = 0; i < size; i++) {
      const proof = tree.proof(i);
      const mine = tree.rows[i];
      assert.equal(tree.indexOf(mine.ticket.toUpperCase().replace('0X', '0x') as Hex), i);
      assert.ok(verifyProof(tree.root, size, mine, i, proof));
      assert.ok(!verifyProof(tree.root, size, mine, (i + 1) % Math.max(size, 2), proof));
      for (const other of [row(10_000), { ...mine, debtor: address(999) }, { ...mine, creditor: address(999) }, { ...mine, amount: mine.amount + 1n }]) {
        assert.ok(!verifyProof(tree.root, size, other, i, proof));
      }
    }
  }
});

test('a tree refuses duplicates, also in capitals, and an empty tree has a zero root', () => {
  assert.throws(() => new TicketTree([row(1), row(1)]), /twice/);
  assert.throws(() => new TicketTree([row(1), { ...row(1), ticket: `0x${row(1).ticket.slice(2).toUpperCase()}` }]), /twice/);
  assert.equal(new TicketTree([]).root, `0x${'00'.repeat(32)}`);
});

const ticketOf = ({ ticket: hash, debtor, creditor, amount }: Row) =>
  ({ hash, ticket: { debtor, creditor, amount, day: 1n, seq: 1n, job: `0x${'00'.repeat(32)}` as Hex } });

test('a gap proves absence, and there is no gap for a counted ticket', () => {
  const tree = new TicketTree(Array.from({ length: 13 }, (_, i) => row(i)));
  assert.equal(tree.gap(ticketOf(row(4))), undefined);
  for (const probe of [row(500).ticket, `0x${'00'.repeat(31)}01` as Hex, `0x${'ff'.repeat(32)}` as Hex]) {
    const gap = tree.gap(ticketOf({ ...row(500), ticket: probe }))!;
    if (gap.index > 0) {
      assert.ok(gap.left.ticket < probe);
      assert.ok(verifyProof(tree.root, 13, gap.left, gap.index - 1, gap.leftProof));
    }
    if (gap.index < 13) {
      assert.ok(gap.right.ticket > probe);
      assert.ok(verifyProof(tree.root, 13, gap.right, gap.index, gap.rightProof));
    }
  }
});

test('a row that has the hash of a ticket but not its content proves that the ticket is not counted', () => {
  const tree = new TicketTree(Array.from({ length: 13 }, (_, i) => row(i)));
  for (const changed of [{ creditor: address(99) }, { debtor: address(99) }, { amount: 99n }]) {
    const gap = tree.gap(ticketOf({ ...row(4), ...changed }))!;
    assert.equal(gap.right.ticket, row(4).ticket);
    assert.ok(verifyProof(tree.root, 13, gap.right, gap.index, gap.rightProof));
  }
});

test('an unsorted table is recognised', () => {
  const { rows } = new TicketTree([row(1), row(2), row(3)]);
  assert.ok(!isSorted([...rows].reverse()));
  assert.ok(!isSorted([rows[0], rows[0], rows[1]]));
  assert.ok(!isSorted([{ ...rows[0], ticket: '0x01' }, ...rows.slice(1)]));
});

// ------------------------------------------------------------------ signatures
const KEY: Hex = `0x${'42'.repeat(32)}`;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

test('only the form of a signature that the ledger accepts is read', async () => {
  const hash = keccak256('0x1234');
  const good = await signHash(KEY, hash);
  const who = privateKeyToAddress(KEY);
  assert.equal(await recover(hash, good), who);
  const r = good.slice(2, 66);
  const s = BigInt(`0x${good.slice(66, 130)}`);
  const v = good.slice(130);
  const other = v === '1b' ? '1c' : '1b';
  const highS = `0x${r}${numberToHex(N - s, { size: 32 }).slice(2)}${other}` as Hex; // the same signature, seen from the other side
  const small = `0x${good.slice(2, 130)}${v === '1b' ? '00' : '01'}` as Hex; // v as 0 or 1
  for (const bad of [highS, small, `${good}00`, good.slice(0, -2), '0x', `0x${good.slice(2, 130)}1d`] as Hex[]) {
    assert.equal(await recover(hash, bad), undefined, bad);
  }
});

test('the short form of a signature keeps r, s and v', async () => {
  for (let i = 0; i < 12; i++) {
    const sig = await signHash(KEY, keccak256(toHex(i)));
    const { r, vs } = compact(sig);
    const value = BigInt(vs);
    const v = value >> 255n ? '1c' : '1b';
    assert.equal(`${r}${numberToHex(value & ((1n << 255n) - 1n), { size: 32 }).slice(2)}${v}`, sig);
  }
});

// ------------------------------------------------------------------ what an agent checks before it signs
const me = address(1);
const pay = (debtor: number, creditor: number, amount: bigint, n: number): StampedTicket => ({
  ticket: { debtor: address(debtor), creditor: address(creditor), amount, day: 1n, seq: BigInt(n), job: `0x${'00'.repeat(32)}` },
  hash: keccak256(toHex(n)), debtorSig: '0x', stamp: '0x',
});

function day(tickets: StampedTicket[]): { statement: Statement; known: Known } {
  const tree = new TicketTree(tickets.map(({ ticket, hash }) => ({ ticket: hash, debtor: ticket.debtor, creditor: ticket.creditor, amount: ticket.amount })));
  const nets = netAll(tickets.map(t => t.ticket));
  const held = tickets.filter(t => t.ticket.debtor === me || t.ticket.creditor === me);
  return {
    statement: { day: 1n, root: tree.root, rows: tree.rows, tickets: held, payBy: 90_000n, plan: settlementPlan(nets), agent: me, net: nets.get(me) ?? 0n },
    known: { held, signed: new Map(held.filter(t => t.ticket.debtor === me).map(t => [t.hash, t])), day: 1n, now: 1000n },
  };
}

const codes = (statement: Statement, known: Known) => checkStatement(statement, known).map(p => p.code);

test('an agent finds every way to change its day', () => {
  const { statement, known } = day([pay(1, 2, 5n, 1), pay(2, 3, 5n, 2), pay(3, 1, 4n, 3), pay(4, 2, 2n, 4)]);
  assert.deepEqual(codes(statement, known), []);
  assert.deepEqual(codes(statement, { ...known, day: 2n }), ['wrong-day']);
  assert.deepEqual(codes({ ...statement, root: `0x${'11'.repeat(32)}` }, known), ['wrong-root']);
  for (const short of [60n, 3600n, 86_399n]) assert.deepEqual(codes({ ...statement, payBy: known.now + short }, known), ['bad-deadline']);
  assert.deepEqual(codes({ ...statement, payBy: known.now + 86_400n }, known), []);
  assert.deepEqual(codes({ ...statement, payBy: known.now + 8n * 86_400n }, known), ['bad-deadline']);
  assert.deepEqual(codes({ ...statement, net: statement.net + 1n }, known), ['wrong-net']);
  // A debt it never signed.
  assert.deepEqual(codes(statement, { ...known, held: [], signed: new Map() }), ['not-my-debt']);
  // One it signed, but whose stamp never arrived, is its own.
  assert.deepEqual(codes(statement, { ...known, held: known.held.slice(1) }), []);
  // A credit it has never heard of is welcome.
  assert.deepEqual(codes(statement, { ...known, held: known.held.filter(t => t.ticket.debtor === me) }), []);
});

test('a hash that the agent knows is not enough: the row must be what it signed, for this day', () => {
  const unanswered = pay(1, 2, 5n, 1); // signed, but no stamp ever came back
  const signed = new Map([[unanswered.hash, unanswered]]);
  const check = (rows: StampedTicket[], change: Partial<Known> = {}) => codes(day(rows).statement, { held: [], signed, day: 1n, now: 1000n, ...change });
  assert.deepEqual(check([unanswered]), []);
  for (const changed of [{ amount: 500n }, { amount: 1n }, { creditor: address(3) }]) {
    assert.deepEqual(check([{ ...unanswered, ticket: { ...unanswered.ticket, ...changed } }]), ['not-my-debt']);
  }
  // Yesterday's ticket, which yesterday's round has counted, in today's table.
  const old = { ...unanswered, ticket: { ...unanswered.ticket, day: 0n } };
  assert.deepEqual(check([old], { held: [old], signed: new Map([[old.hash, old]]) }), ['not-my-debt']);
});

test('an agent does not sign for a ticket that the clerk refused in writing', () => {
  const refused = pay(1, 2, 5n, 1);
  const { statement } = day([refused, pay(2, 3, 5n, 2)]);
  const known: Known = { held: [], signed: new Map([[refused.hash, refused]]), day: 1n, now: 1000n };
  assert.deepEqual(codes(statement, known), []);
  assert.deepEqual(codes(statement, { ...known, refused: new Set([refused.hash]) }), ['refused-ticket']);
});

test('an agent finds a ticket that was left out or changed, whoever of the two it is', () => {
  const all = [pay(1, 2, 5n, 1), pay(2, 3, 5n, 2), pay(3, 1, 4n, 3), pay(4, 2, 2n, 4)];
  const { known } = day(all);
  for (const lost of [0, 2]) {
    const { statement } = day(all.filter((_, i) => i !== lost));
    assert.deepEqual(codes(statement, known), ['ticket-missing']);
  }
  for (const [i, change] of [[2, { creditor: address(5) }], [2, { amount: 1n }], [0, { creditor: address(5) }]] as const) {
    const { statement } = day(all.map((t, k) => (k === i ? { ...t, ticket: { ...t.ticket, ...change } } : t)));
    assert.deepEqual(codes(statement, known), ['ticket-changed']);
  }
});

test('an agent checks the payments of everybody, not only its own', () => {
  const { statement, known } = day([pay(1, 2, 5n, 1), pay(3, 2, 2n, 2), pay(2, 4, 1n, 3)]);
  const { plan } = statement;
  assert.equal(codes(statement, known).length, 0);
  const bad = (changed: Pay[]) => assert.deepEqual(codes({ ...statement, plan: changed }, known), ['bad-plan']);
  bad([]);
  bad([...plan].reverse());
  bad([...plan, plan.at(-1)!]);
  bad(plan.map(p => ({ ...p, amount: p.amount + 1n })));
  bad(plan.map(p => (p.from === address(3) ? { ...p, amount: p.amount + 1n } : p)));
  bad(plan.slice(0, -1));
  bad([...plan, { from: address(9), to: address(2), amount: 1n }]);
  bad([...plan, { from: address(3), to: address(8), amount: 1n }]);
  bad(plan.map(p => ({ ...p, amount: 0n })));
  // Detours that add up: through a debtor, through a creditor, through somebody who is even.
  const detour = (tickets: StampedTicket[], route: [number, number, bigint][]) => {
    const other = day(tickets);
    const way = route.map(([from, to, amount]) => ({ from: address(from), to: address(to), amount }));
    assert.deepEqual(codes(other.statement, other.known), []);
    assert.deepEqual(codes({ ...other.statement, plan: way }, other.known), ['bad-plan']);
  };
  detour([pay(1, 4, 2n, 1), pay(2, 4, 3n, 2)], [[1, 2, 2n], [2, 4, 5n]]);
  detour([pay(1, 2, 3n, 1), pay(1, 3, 2n, 2)], [[1, 2, 5n], [2, 3, 2n]]);
  detour([pay(1, 4, 2n, 1), pay(2, 3, 1n, 2), pay(3, 2, 1n, 3)], [[1, 2, 2n], [2, 4, 2n]]);
});

// ------------------------------------------------------------------ netting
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

test('two groups that settle among themselves are found, where paying by size would mix them', () => {
  // 7 = 4 + 3 and 6 = 5 + 1: two groups of three need four payments. Largest to largest needs five.
  const nets = new Map([[1, -7n], [2, 4n], [3, 3n], [4, 6n], [5, -5n], [6, -1n]].map(([n, v]) => [address(Number(n)), v as bigint]));
  const plan = settlementPlan(nets);
  check(nets, plan);
  assert.equal(plan.length, 4);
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
