import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { encodeFunctionData, numberToHex, size, type Hex } from 'viem';
import { findTool, startAnvil, type Anvil } from '../src/chain/anvil.ts';
import { LEDGER_ABI, commitArgs, connect, contractError, testAccount, type Chain } from '../src/chain/ledger.ts';
import { PAY_WINDOW, USD, chainNow, closeDay, commit, demoKey, openMarket, showUsd, trade, usd, type Market } from '../src/chain/setup.ts';
import { PumasiAgent, Refusal, TicketRejected, type Deal } from '../src/agent/agent.ts';
import {
  CENT, Clerk, MAX_BYTES, MAX_PER_DEBTOR, draftOf, fileJournal, roundOfTickets, shownFor, worstBytes, type ClerkView, type Draft, type Journal,
  type Party, type Round,
} from '../src/clerk/clerk.ts';
import { jobHash } from '../src/core/canonical.ts';
import { hashLine, hashPlan, hashRefusal, hashStamp, hashTicket, recover, signHash } from '../src/core/eip712.ts';
import { TicketTree, rootOf, rowOf } from '../src/core/merkle.ts';
import { netAll, settlementPlan } from '../src/core/netting.ts';
import { lineOf } from '../src/core/statement.ts';
import { byAddress, lower, type Pay, type Row, type SignedTicket, type StampedTicket, type Statement } from '../src/core/types.ts';

const skip = findTool('anvil') ? false : 'Foundry (anvil) is not installed';

describe('a market on a local chain', { skip }, () => {
  let anvil: Anvil;
  let chain: Chain;
  let market: Market;
  let snapshot: Hex;

  before(async () => {
    anvil = await startAnvil({ port: 8651 });
    chain = connect(anvil.url);
    market = await openMarket(chain, { agents: 5 });
    snapshot = await chain.dev.snapshot();
  });
  after(() => anvil?.stop());
  beforeEach(async () => {
    await chain.dev.revert({ id: snapshot });
    snapshot = await chain.dev.snapshot();
    const fresh = await openAgain(market);
    market = fresh;
  });

  /** Same contracts, fresh clerk and agents (their books are empty again). */
  async function openAgain(old: Market): Promise<Market> {
    const members = old.members.map((m, i) => ({ ...m, agent: newAgent(old, i) }));
    return { ...old, clerk: await newClerk(old), members, memberOf: a => members.find(m => m.account === a.toLowerCase())! };
  }
  const newAgent = (old: Market, i: number) => new PumasiAgent({
    account: old.members[i].account, signerKey: demoKey(`agent ${i}`), domain: old.domain, clerk: old.clerkWallet.address, ledger: old.ledger,
  });
  const newClerk = async (old: Market, { ledger = old.ledger as ClerkView, journal }: { ledger?: ClerkView; journal?: Journal } = {}) => new Clerk({
    domain: old.domain, key: demoKey('clerk'), day: await old.ledger.currentDay(), ledger, journal,
  });

  const circle = async () => {
    await trade(market, 0, 1, usd('5'));
    await trade(market, 1, 2, usd('5'));
    await trade(market, 2, 0, usd('5'));
    await trade(market, 0, 3, usd('2'));
    await trade(market, 4, 3, usd('0.50'));
  };
  const payBy = async () => (await chainNow(chain)) + PAY_WINDOW;
  const statement = async (i: number): Promise<Statement> =>
    market.clerk.statementFor(market.clerk.draft(await payBy()), market.members[i].account);
  const order = (to: number, amount: bigint, job: unknown = 1, day = 1n) =>
    ({ creditor: market.members[to].account, amount, day, job });
  const deal = (from: number, to: number, amount: bigint, job: unknown = 1): Deal =>
    ({ ...order(to, amount, job), debtor: market.members[from].account });
  const code = (expected: string) => (e: unknown) => e instanceof TicketRejected && e.code === expected;
  const reverts = (name: string) => (e: unknown) => contractError(e) === name;
  /** What a clerk that has made up its own table can still send: lines from whoever signs, tickets for the rest. */
  const signedBy = async (draft: Draft, tickets: readonly StampedTicket[], refused: string[] = []): Promise<Round> => {
    const now = await chainNow(chain);
    const parties = await Promise.all([...draft.nets].map(async ([agent, net]): Promise<Party> => {
      const s = { ...market.clerk.statementFor(draft, agent), net };
      const sig = await market.memberOf(agent).agent.signLine(s, now).catch(() => { refused.push(agent); return '0x' as Hex; });
      return { agent, sig };
    }));
    parties.sort((a, b) => byAddress(a.agent, b.agent));
    return { ...draft, parties, shown: shownFor(draft, parties, tickets) };
  };
  const later = async (seconds: number) => {
    await chain.dev.increaseTime({ seconds });
    await chain.dev.mine({ blocks: 1 });
  };

  test('amounts are read and shown exactly', () => {
    assert.equal(usd('12.05'), 12_050_000n);
    assert.equal(showUsd(12_050_000n), '12.05');
    assert.equal(showUsd(-1n), '-0.000001');
    assert.throws(() => usd('1.0000001'));
  });

  test('TypeScript and Solidity hash tickets, plans and trees the same way', async () => {
    await circle();
    const draft = market.clerk.draft(await payBy());
    for (const { ticket, hash } of market.clerk.list()) {
      assert.equal(await market.ledger.read<Hex>('ticketHash', [ticket]), hash);
    }
    assert.equal(await market.ledger.read<Hex>('hashPlan', [draft.plan]), hashPlan(draft.plan));
    const { round } = await closeDay(market);
    assert.equal((await market.ledger.round(1n)).root, round.tree.root); // computed by the ledger from the table
    assert.deepEqual(await market.ledger.counted(1n), round.tree.rows.map(row => row.ticket));
  });

  test('five tickets become two payments and every agent ends with its net', async () => {
    await circle();
    const before = await Promise.all(market.members.map(m => market.token.balance(m.account)));
    const { round } = await closeDay(market);
    assert.equal(round.summary.tickets, 5);
    assert.equal(round.summary.gross, usd('17.50'));
    assert.equal(round.summary.netted, usd('2.50'));
    assert.equal(round.summary.payments, 2);
    const { ticket, hash } = market.members[1].agent.tickets(1n)[0];
    const place = round.tree.indexOf(hash);
    const proof = round.tree.proof(place);
    assert.equal(await market.ledger.isCleared(ticket, place, proof), false); // not yet paid
    for (const pay of round.plan) {
      const debtor = market.memberOf(pay.from);
      await market.token.send(debtor.wallet, 'transfer', [await market.ledger.payBox(1n, pay.from), pay.amount]);
      await market.ledger.collect(market.members[2].wallet, 1n, pay.from); // anyone may collect
    }
    const state = await market.ledger.round(1n);
    assert.ok(state.cleared && state.byClerk);
    for (const [i, m] of market.members.entries()) {
      assert.equal((await market.token.balance(m.account)) - before[i], round.nets.get(m.account) ?? 0n);
    }
    assert.equal(await market.ledger.isCleared(ticket, place, proof), true);
    assert.equal(await market.ledger.isCleared({ ...ticket, amount: ticket.amount + 1n }, place, proof), false);
  });

  test('two days in a row', async () => {
    await circle();
    await closeDay(market);
    await trade(market, 3, 0, usd('1'));
    const { round } = await closeDay(market);
    assert.equal(round.day, 2n);
    assert.equal(await market.ledger.currentDay(), 3n);
  });

  test('an empty day can be closed', async () => {
    const { round } = await closeDay(market);
    assert.equal(round.tickets, 0);
    assert.ok((await market.ledger.round(1n)).cleared);
  });

  // ---------------------------------------------------------------- the clerk refuses bad tickets
  test('an agent cannot order more than its bond covers in a day; what it earned counts after the round', async () => {
    await trade(market, 0, 1, usd('19'));
    await assert.rejects(trade(market, 0, 2, usd('1.01')), code('no-headroom'));
    await trade(market, 2, 0, usd('4')); // income is not certain until the round is on the ledger
    await assert.rejects(trade(market, 0, 2, usd('1.01')), /would have ordered/);
    await trade(market, 0, 2, usd('1'));
    assert.equal(market.clerk.owes(market.members[0].account), usd('20'));
    await closeDay(market);
    await trade(market, 0, 2, usd('4')); // 20 of bond, 16 locked for the round
    await assert.rejects(trade(market, 0, 2, usd('0.01')), code('no-headroom'));
  });

  test('orders at the same moment: no headroom used twice, and a refused order uses its number up', async () => {
    const orders = [...Array(12).keys()];
    const results = await Promise.allSettled(orders.map(i => trade(market, 3, i % 2, i === 5 ? usd('500') : usd('0.10'), { i })));
    assert.deepEqual(results.map(r => r.status === 'fulfilled'), orders.map(i => i !== 5));
    assert.deepEqual(market.members[3].agent.tickets(1n).map(t => Number(t.ticket.seq)), [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12]);
    const debtor = market.members[0].agent;
    const both = await Promise.allSettled([
      market.clerk.stamp(await debtor.issue(order(1, usd('12')))), market.clerk.stamp(await debtor.issue(order(2, usd('12')))),
    ]);
    assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected']);
  });

  test('open transfers and a leaving bond shrink the headroom', async () => {
    await trade(market, 0, 1, usd('6'));
    await closeDay(market);
    assert.equal((await market.ledger.agent(market.members[0].account))!.headroom, usd('14'));
    await market.ledger.send(market.members[0].wallet, 'requestLeave', [usd('10')]);
    await assert.rejects(trade(market, 0, 1, usd('4.01')), code('no-headroom'));
    await trade(market, 0, 1, usd('4'));
  });

  /** Signs whatever it is told to, with the key of agent 0. */
  const anyTicket = async (change: Partial<SignedTicket['ticket']>): Promise<SignedTicket> => {
    const ticket = { debtor: market.members[0].account, creditor: market.members[1].account, amount: usd('1'), day: 1n, seq: 1n, job: hashPlan([]), ...change };
    const hash = hashTicket(market.domain, ticket);
    return { ticket, hash, debtorSig: await signHash(demoKey('agent 0'), hash) };
  };

  test('wrong day, own ticket, fractions of a cent, strangers, wrong signature, wrong number', async () => {
    const [a, , c] = market.members;
    const good = await anyTicket({});
    await assert.rejects(market.clerk.stamp({ ...good, ticket: { ...good.ticket, amount: usd('2') } }), code('bad-hash'));
    await assert.rejects(market.clerk.stamp({ ...good, debtorSig: await signHash(`0x${'11'.repeat(32)}`, good.hash) }), code('bad-signature'));
    await assert.rejects(market.clerk.stamp({ ...good, debtorSig: '0x1234' }), code('bad-signature'));
    const stranger = await anyTicket({ debtor: '0x00000000000000000000000000000000000000aa' });
    await assert.rejects(market.clerk.stamp(stranger), code('unknown-agent'));
    await assert.rejects(market.clerk.stamp(await anyTicket({ seq: 2n })), (e: unknown) => code('bad-seq')(e) && (e as TicketRejected).refusal === undefined);
    // None of these used a number up; the following do, because the debtor signed them.
    await assert.rejects(market.clerk.stamp(await anyTicket({ seq: 1n, creditor: a.account })), code('own-ticket'));
    await assert.rejects(market.clerk.stamp(await anyTicket({ seq: 2n, amount: 1n })), code('bad-amount'));
    await assert.rejects(market.clerk.stamp(await anyTicket({ seq: 3n, amount: 0n })), code('bad-amount'));
    await assert.rejects(market.clerk.stamp(await anyTicket({ seq: 4n, creditor: stranger.ticket.debtor })), code('unknown-agent'));
    await assert.rejects(market.clerk.stamp(await anyTicket({ seq: 1n, day: 2n })), code('wrong-day'));
    const first = await market.clerk.stamp(await anyTicket({ seq: 5n }));
    assert.deepEqual(await market.clerk.stamp(first), first); // an answer that got lost can be asked for again
    const capitals = { ...first, hash: `0x${first.hash.slice(2).toUpperCase()}` as Hex };
    assert.deepEqual(await market.clerk.stamp(capitals), first);
    assert.equal(market.clerk.list().length, 1);
    assert.equal(market.clerk.net(a.account), -usd('1'));
    assert.equal(market.clerk.net(c.account), 0n);
  });

  test('a refusal is signed, uses the number up and is for ever', async () => {
    const tooMuch = await anyTicket({ amount: usd('21') });
    const refusal = await market.clerk.stamp(tooMuch).then(() => undefined, e => e as TicketRejected);
    assert.equal(refusal?.code, 'no-headroom');
    assert.equal(await recover(hashRefusal(market.domain, tooMuch.hash, 'no-headroom'), refusal!.refusal!), market.clerkWallet.address);
    await market.ledger.send(market.members[0].wallet, 'addBond', [usd('5')]);
    await assert.rejects(market.clerk.stamp(tooMuch), code('bad-seq')); // there would be headroom now
    await market.clerk.stamp(await anyTicket({ amount: usd('21'), seq: 2n }));
  });

  test('an agent keeps only what was agreed, for today, signed and stamped', async () => {
    const [a, b, c] = market.members;
    const signed = await a.agent.issue(order(1, usd('1')));
    const stamped = await market.clerk.stamp(signed);
    const mine = deal(0, 1, usd('1'));
    await assert.rejects(c.agent.keep(stamped, mine), /does not pay me/);
    await assert.rejects(b.agent.keep(stamped, deal(2, 1, usd('1'))), /other agents/);
    await assert.rejects(b.agent.keep(stamped, deal(0, 1, usd('2'))), /we agreed on 2000000/);
    await assert.rejects(b.agent.keep(stamped, deal(0, 1, usd('1'), 'another job')), /another job/);
    await assert.rejects(b.agent.keep(stamped, { ...mine, day: 2n }), /day 1/);
    await assert.rejects(b.agent.keep({ ...stamped, stamp: signed.debtorSig }, mine), /did not stamp/);
    await assert.rejects(b.agent.keep({ ...stamped, debtorSig: stamped.stamp }, mine), /did not sign/);
    await assert.rejects(b.agent.keep({ ...stamped, hash: hashPlan([]) }, mine), /hash/);
    assert.equal(b.agent.net(1n), 0n);
    await b.agent.keep(stamped, mine);
    assert.equal(b.agent.net(1n), usd('1'));
  });

  test('a provider does not take the clerk’s word for the bond: it looks at the ledger itself', async () => {
    const [a, b] = market.members;
    const stamp = async (change: Partial<SignedTicket['ticket']>): Promise<StampedTicket> => {
      const signed = await anyTicket({ job: jobHash(1), ...change });
      return { ...signed, stamp: await signHash(demoKey('clerk'), hashStamp(market.domain, signed.hash)) }; // a clerk that stamps anything
    };
    const keep = async (seq: bigint, amount: bigint) => b.agent.keep(await stamp({ amount, seq }), deal(0, 1, amount));
    assert.deepEqual(await keep(1n, usd('12')), { covered: true, owed: usd('12'), bond: usd('20') });
    assert.equal((await keep(1n, usd('12'))).owed, usd('12')); // the same one again
    assert.deepEqual(await keep(2n, usd('8')), { covered: true, owed: usd('20'), bond: usd('20') });
    assert.deepEqual(await keep(3n, usd('0.01')), { covered: false, owed: usd('20.01'), bond: usd('20') });
    assert.equal(b.agent.net(1n), usd('20.01')); // a valid ticket is kept in any case
    // The hirer asks to leave after the stamp: what was delivered is not thrown away.
    await market.ledger.send(a.wallet, 'requestLeave', [usd('5')]);
    assert.deepEqual(await keep(4n, usd('0.01')), { covered: false, owed: usd('20.02'), bond: usd('15') });
    assert.equal(b.agent.tickets(1n).length, 4);
  });

  test('a ticket for a day that is not open is worth nothing, and an agent neither orders nor keeps one', async () => {
    const [a, b] = market.members;
    await assert.rejects(a.agent.hire(order(1, usd('1'), 1, 7n), s => market.clerk.stamp(s)), /day 1 open/);
    const future = await anyTicket({ day: 7n, job: jobHash(1) });
    const stamped = { ...future, stamp: await signHash(demoKey('clerk'), hashStamp(market.domain, future.hash)) };
    await assert.rejects(b.agent.keep(stamped, { ...deal(0, 1, usd('1')), day: 7n }), /day 7, the ledger has day 1 open/);
  });

  test('the code in the README runs as printed', async () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const code = /## Use it in your own agent[^]*?```ts\n([^]*?)```/.exec(readme)![1];
    const [me, other] = market.members;
    const now = await chainNow(chain);
    const given = {
      PumasiAgent, account: me.account, signerKey: demoKey('agent 0'), domain: market.domain, clerkAddress: market.clerkWallet.address,
      ledger: market.ledger, creditor: other.account, job: { terms: 'two lines', result: 'done' },
      clerk: market.clerk, provider: other.agent, payBy: now + PAY_WINDOW, now,
    };
    const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<Hex>;
    const line = await new AsyncFunction(...Object.keys(given), `${code}\nreturn line;`)(...Object.values(given));
    assert.match(line, /^0x[0-9a-f]{130}$/);
    assert.equal(other.agent.net(1n), 40_000n);
  });

  test('however often a ticket is delivered, and in whatever letters, it counts once', async () => {
    const [a, b] = market.members;
    const t = await trade(market, 0, 1, usd('3'));
    const capitals = { ...t, hash: `0x${t.hash.slice(2).toUpperCase()}` as Hex };
    await b.agent.keep(capitals, deal(0, 1, usd('3'), { note: 'job' }));
    const s = await statement(0);
    assert.deepEqual(await a.agent.review({ ...s, tickets: [t, capitals, t] }, await chainNow(chain)), []);
    assert.equal(a.agent.net(1n), -usd('3'));
    assert.equal(b.agent.net(1n), usd('3'));
    assert.equal(a.agent.tickets(1n).length, 1);
    const twice = { ...s, rows: [s.rows[0], { ...s.rows[0], ticket: capitals.hash }], net: -usd('6') };
    assert.ok((await a.agent.review(twice, await chainNow(chain))).some(p => p.code === 'rows-unsorted'));
  });

  test('a lost answer: the number stays taken, and the same ticket is sent again before the next one', async () => {
    const { agent } = market.members[0];
    let broken = true;
    const seen: bigint[] = [];
    const shaky = async (signed: SignedTicket) => {
      seen.push(signed.ticket.seq);
      const stamped = await market.clerk.stamp(signed);
      if (broken) throw new Error('connection reset');
      return stamped;
    };
    await assert.rejects(agent.hire(order(1, usd('1'), 'a'), shaky), /reset/);
    await assert.rejects(agent.hire(order(1, usd('1'), 'b'), shaky), /reset/); // still no answer: nothing new is signed
    broken = false;
    await agent.hire(order(1, usd('1'), 'c'), shaky);
    assert.deepEqual(seen, [1n, 1n, 1n, 2n]);
    assert.deepEqual(agent.tickets(1n).map(t => t.ticket.seq), [1n, 2n]);
    assert.equal(market.clerk.list().length, 2);
  });

  test('only a refusal the clerk signed frees the number: anything else may be a lie or a lost stamp', async () => {
    const { agent } = market.members[0];
    const held: SignedTicket[] = [];
    const says = (refusal?: Hex) => async (s: SignedTicket): Promise<StampedTicket> => { held.push(s); throw new TicketRejected('no-headroom', 'no', refusal); };
    await assert.rejects(agent.hire(order(1, usd('5'), 'a'), says()));
    await assert.rejects(agent.hire(order(2, usd('5'), 'b'), says(`0x${'00'.repeat(65)}`)));
    const other = await signHash(demoKey('agent 3'), hashRefusal(market.domain, held[0].hash, 'no-headroom'));
    await assert.rejects(agent.hire(order(2, usd('5'), 'b'), says(other)));
    assert.deepEqual(new Set(held.map(s => s.hash)).size, 1); // the same ticket every time, no second debt
    // The clerk stamps it late and the debtor never sees it: it is still its own ticket and it signs for it.
    const late = await market.clerk.stamp(held[0]);
    assert.deepEqual(await agent.review(await statement(0), await chainNow(chain)), []);
    assert.equal(agent.net(1n), -late.ticket.amount);
    const next = await agent.hire(order(2, usd('1'), 'c'), s => market.clerk.stamp(s));
    assert.equal(next.ticket.seq, 2n);
  });

  test('a clerk that stamps a ticket after refusing it in writing gets no signature for it', async () => {
    const [a] = market.members;
    const sent: SignedTicket[] = [];
    await assert.rejects(a.agent.hire(order(1, usd('21'), 'too much'), s => { sent.push(s); return market.clerk.stamp(s); }), code('no-headroom'));
    const late = { ...sent[0], stamp: await signHash(demoKey('clerk'), hashStamp(market.domain, sent[0].hash)) };
    const draft = draftOf([late], 1n, await payBy());
    const s: Statement = { ...market.clerk.statementFor(draft, a.account), tickets: [late] };
    assert.deepEqual((await a.agent.review(s, await chainNow(chain))).map(p => p.code), ['refused-ticket']);
    assert.equal(a.agent.tickets(1n).length, 0);
  });

  test('a handed ticket that is not one is ignored', async () => {
    const t = await trade(market, 0, 1, usd('1'));
    const s = await statement(0);
    const odd = [{ ...t, ticket: { ...t.ticket, amount: -1n } }, { ...t, debtorSig: '0x' as Hex }, { ...t, ticket: undefined } as unknown as StampedTicket];
    assert.match(await market.members[0].agent.signLine({ ...s, tickets: [...odd, ...s.tickets] }, await chainNow(chain)), /^0x/);
  });

  test('tickets that reach the clerk at the same moment are taken one after another', async () => {
    const debtor = market.members[0];
    const two = [await debtor.agent.issue(order(1, usd('5'))), await debtor.agent.issue(order(2, usd('5')))];
    assert.equal((await Promise.all(two.map(t => market.clerk.stamp(t)))).length, 2);
    const same = await Promise.allSettled([usd('10'), usd('9')].map(async amount => market.clerk.stamp(await anyTicket({ seq: 3n, amount }))));
    assert.deepEqual(same.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(market.clerk.list().length, 3);
    assert.ok(market.clerk.owes(debtor.account) <= usd('20'));
  });

  test('a ticket that is being stamped while the day is closed is in the round', async () => {
    await trade(market, 0, 1, usd('1'));
    const late = await market.members[0].agent.issue(order(1, usd('2'), 'late'));
    const by = await payBy();
    const [stamped, draft] = await Promise.all([market.clerk.stamp(late), market.clerk.close(by)]);
    assert.ok(draft.tree.indexOf(stamped.hash) >= 0);
  });

  test('the clerk cannot answer with the stamp of another ticket', async () => {
    const other = await trade(market, 0, 2, usd('1'));
    await assert.rejects(market.members[0].agent.hire(order(1, usd('2')), async () => other), /another ticket/);
  });

  // ---------------------------------------------------------------- the day and its limits
  test('nothing is stamped after the day is closed, so nothing can be left out of it', async () => {
    const clerkBond = await market.ledger.read<bigint>('clerkBond');
    await trade(market, 0, 2, usd('1'));
    let late: unknown;
    const { round } = await closeDay(market, {
      ask: async (account, sign) => {
        late ??= await trade(market, 0, 1, usd('19')).catch(e => e);
        return sign();
      },
    });
    assert.ok(code('day-closed')(late));
    assert.equal(round.tickets, 1);
    assert.deepEqual(market.clerk.list(1n).map(t => t.hash), round.tree.rows.map(r => r.ticket));
    await trade(market, 0, 1, usd('19')); // the next day, inside what is left of the bond
    assert.equal(await market.ledger.read<bigint>('clerkBond'), clerkBond);
  });

  test('a ticket that was already stamped can still be fetched after the day is closed', async () => {
    const t = await trade(market, 0, 1, usd('1'));
    await market.clerk.close(await payBy());
    assert.deepEqual(await market.clerk.stamp(t), t);
  });

  test('the clerk goes by the day of the ledger, also when somebody else closed it', async () => {
    const counted = await trade(market, 0, 1, usd('3'));
    const left = await trade(market, 0, 1, usd('4'));
    await later(3 * 86_400 + 1);
    const round = roundOfTickets([counted], 1n, await payBy());
    await assert.rejects(market.ledger.commit(market.members[4].wallet, { ...round, parties: round.parties.map(p => ({ ...p, sig: '0x12' as Hex })), shown: [] }), reverts('NotAllowed'));
    await market.ledger.commit(market.members[4].wallet, round);
    assert.equal((await market.ledger.round(1n)).byClerk, false);
    await assert.rejects(market.clerk.stamp(await anyTicket({ seq: 3n })), code('wrong-day')); // day 1 is over
    const { agent } = market.members[0];
    const hire = (amount: bigint) => agent.hire(order(1, amount, amount.toString(), 2n), s => market.clerk.stamp(s));
    await assert.rejects(hire(usd('13.01')), code('no-headroom')); // 20 - 3 locked - 4 that can still be claimed
    await hire(usd('10'));
    // The ticket that was left out is paid from the debtor's bond, the clerk's is not touched.
    const clerkBond = await market.ledger.read<bigint>('clerkBond');
    await market.ledger.claimOmitted(market.members[1].wallet, left, round.tree.gap(left)!);
    assert.equal(await market.ledger.read<bigint>('clerkBond'), clerkBond);
    assert.equal((await market.ledger.agent(market.members[0].account))!.bond, usd('16'));
    await assert.rejects(hire(usd('3.01')), code('no-headroom')); // claimed: no longer outside, but gone from the bond
    await hire(usd('3'));
  });

  /** A contract that passes its calldata on to the ledger. */
  const forwarder = async (): Promise<Hex> => {
    const runtime = `36600060003760006000366000600073${market.ledger.address.slice(2)}5af115602b57005b60006000fd`;
    const hash = await chain.writer(testAccount(30)).deployContract({ abi: [], bytecode: `0x6031600c60003960316000f3${runtime}` });
    return (await chain.reader.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  const closeThrough = async (to: Hex, round: Round) => {
    const data = encodeFunctionData({ abi: LEDGER_ABI, functionName: 'commitRound', args: commitArgs(round) });
    const hash = await chain.writer(testAccount(30)).sendTransaction({ to, data });
    assert.equal((await chain.reader.waitForTransactionReceipt({ hash })).status, 'success');
  };

  test('a round that came through another contract is read all the same', async () => {
    for (const [from, to] of [[0, 1], [1, 2], [2, 0]]) await trade(market, from, to, usd('20')); // every bond is used, nothing is owed in the end
    const via = await forwarder();
    const all = market.clerk.list();
    await later(3 * 86_400 + 1);
    await closeThrough(via, roundOfTickets(all.slice(0, 2), 1n, await payBy()));
    assert.deepEqual(await market.ledger.counted(1n), all.slice(0, 2).map(t => t.hash).sort());
    assert.equal(await market.ledger.counted(9n), undefined);
    const hire = (from: number) => market.members[from].agent.hire(order(3, CENT, 'next', 2n), s => market.clerk.stamp(s));
    await assert.rejects(hire(2), code('no-headroom')); // its ticket was left out and can still be claimed
    await hire(1); // counted; it locked what was owed in the end
  });

  test('a round that counts everything leaves nothing outside, also if its transaction cannot be read', async () => {
    const { ledger } = market;
    const blind: ClerkView = { currentDay: ledger.currentDay, agent: ledger.agent, claimed: ledger.claimed, round: day => ledger.round(day), counted: async () => undefined };
    market.clerk = await newClerk(market, { ledger: blind });
    for (const [from, to] of [[0, 1], [1, 2], [2, 0]]) await trade(market, from, to, usd('20'));
    const all = market.clerk.list();
    await later(3 * 86_400 + 1);
    await market.ledger.commit(market.members[4].wallet, roundOfTickets(all, 1n, await payBy()));
    for (const from of [0, 1, 2]) await market.members[from].agent.hire(order(3, usd('20'), 'next', 2n), s => market.clerk.stamp(s));
    // Of a round it cannot read that counts something else it takes nothing for granted.
    await later(3 * 86_400 + 1);
    await market.ledger.commit(market.members[4].wallet, roundOfTickets(market.clerk.list().slice(0, 1), 2n, await payBy()));
    await assert.rejects(market.members[0].agent.hire(order(4, CENT, 'next', 3n), s => market.clerk.stamp(s)), code('no-headroom'));
  });

  const closeEmpty = async (day: bigint) => market.ledger.commit(market.members[1].wallet, roundOfTickets([], day, await payBy()));

  test('a clerk with a journal forgets nothing when it starts again', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'pumasi-journal-'));
    try {
      const journal = fileJournal(join(folder, 'clerk.txt'));
      market.clerk = await newClerk(market, { journal });
      const left = await trade(market, 0, 1, usd('20'));
      const refused = await anyTicket({ amount: usd('1'), seq: 2n });
      await assert.rejects(market.clerk.stamp(refused), code('no-headroom'));
      await trade(market, 2, 3, usd('1'));

      market.clerk = await newClerk(market, { journal }); // the same day
      assert.equal(market.clerk.list().length, 2);
      assert.deepEqual(await market.clerk.stamp(left), left);
      await assert.rejects(market.clerk.stamp(refused), code('bad-seq')); // refused is refused
      await later(3 * 86_400 + 1);
      await closeEmpty(1n);
      market.clerk = await newClerk(market, { journal }); // after somebody else closed the day
      await assert.rejects(market.members[0].agent.hire(order(2, CENT, 'next', 2n), s => market.clerk.stamp(s)), code('no-headroom'));
      await market.ledger.claimOmitted(market.members[1].wallet, left, roundOfTickets([], 1n, 0n).tree.gap(left)!);
      await assert.rejects(market.members[0].agent.hire(order(2, CENT, 'next', 2n), s => market.clerk.stamp(s)), code('no-headroom')); // the bond is gone
      await trade(market, 2, 3, usd('1'));
      assert.deepEqual([...(await closeDay(market)).without], []);
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  test('without a journal: a debtor whose bond an old claim took is left out, and the day of the others goes on', async () => {
    const left = await trade(market, 0, 1, usd('20'));
    await later(3 * 86_400 + 1);
    await closeEmpty(1n);
    market.clerk = await newClerk(market); // has forgotten the ticket
    const dropped = await trade(market, 0, 2, usd('20'));
    await trade(market, 3, 2, usd('1'));
    await market.ledger.claimOmitted(market.members[1].wallet, left, roundOfTickets([], 1n, 0n).tree.gap(left)!);
    const { round, without } = await closeDay(market);
    assert.deepEqual([...without], [market.members[0].account]);
    assert.equal(round.tickets, 1);
    assert.equal(await market.ledger.currentDay(), 3n);
    const clerkBond = await market.ledger.read<bigint>('clerkBond');
    await market.ledger.claimOmitted(market.members[2].wallet, dropped, round.tree.gap(dropped)!);
    assert.equal(clerkBond - await market.ledger.read<bigint>('clerkBond'), usd('20')); // the clerk answers for what it forgot
  });

  test('a commit that fails leaves the day open', async () => {
    await trade(market, 0, 1, usd('1'));
    const round = await signedBy(await market.clerk.close(await payBy()), market.clerk.list());
    await assert.rejects(commit(market, { ...round, plan: [] }), reverts('BadSignature'));
    await trade(market, 0, 1, usd('1'));
    const again = await closeDay(market);
    assert.equal(again.round.tickets, 2);
  });

  test('an agent that never answers does not hold up the others', async () => {
    await circle();
    const silent: string[] = [];
    const { round } = await closeDay(market, {
      timeoutMs: 300,
      ask: (account, sign) => (account === market.members[0].account ? new Promise<Hex>(() => {}) : sign()),
      onSilent: (account, error) => silent.push(`${account} ${(error as Error).message}`),
    });
    assert.deepEqual(silent, [`${market.members[0].account} no answer in time`]);
    assert.equal(round.shown.length, 2);
  });

  test('a day takes only as many tickets as fit into a transaction with nobody signing', async () => {
    const { debtorSig } = await anyTicket({});
    const accounts = [...Array(10).keys()].map(i => testAccount(i).address);
    const draft = (tickets: number, agents: number) => roundOfTickets([...Array(tickets).keys()].map((n): StampedTicket => {
      const debtor = accounts[n % agents];
      const creditor = accounts[(n + 1 + (Math.floor(n / agents) % (agents - 1))) % agents];
      const ticket = { debtor, creditor, amount: BigInt(1 + (n * 7) % 13) * CENT, day: 1n, seq: BigInt(n), job: hashPlan([]) };
      return { ticket, hash: hashTicket(market.domain, ticket), debtorSig, stamp: debtorSig };
    }), 1n, 2n ** 60n);
    const bytes = (round: Round) => size(encodeFunctionData({ abi: LEDGER_ABI, functionName: 'commitRound', args: commitArgs(round) }));
    for (const [tickets, agents] of [[1, 2], [40, 5], [306, 10], [454, 10]] as const) {
      const round = draft(tickets, agents);
      const all = bytes(round);
      const limit = worstBytes(tickets, agents);
      assert.ok(all <= limit && limit - all < 120 * agents + 200, `${tickets} tickets, ${agents} agents: ${all} bytes, limit ${limit}`);
      const signed = { ...round, parties: round.parties.map(p => ({ ...p, sig: `0x${'11'.repeat(65)}` as Hex })), shown: [] };
      assert.ok(bytes(signed) <= limit);
    }
    assert.ok(worstBytes(454, 10) <= MAX_BYTES && worstBytes(455, 10) > MAX_BYTES);
  });

  test('a full day takes no more tickets, and one agent cannot fill it', async () => {
    for (let i = 0; i < MAX_PER_DEBTOR; i++) await trade(market, 0, 1, CENT, { i });
    await assert.rejects(trade(market, 0, 1, CENT), code('too-many'));
    await trade(market, 1, 0, CENT);
    const { clerk } = market;
    const full = Object.assign(Object.create(Object.getPrototypeOf(clerk)), clerk) as Clerk;
    full.list = () => Array.from({ length: 470 }, () => clerk.list()[0]);
    await assert.rejects(full.stamp(await market.members[2].agent.issue(order(1, CENT))), code('day-full'));
  });

  // ---------------------------------------------------------------- agents refuse a cheating clerk
  test('the clerk drops a ticket: both sides refuse, the ledger takes the round anyway, and the creditor is paid', async () => {
    await circle();
    const dropped = market.members[3].agent.tickets(1n)[0]; // agent 0 owes agent 3 two dollars
    const kept = market.clerk.list().filter(t => t.hash !== dropped.hash);
    const refused: string[] = [];
    const round = await signedBy(draftOf(kept, 1n, await payBy()), kept, refused);
    assert.deepEqual(refused.sort(), [market.members[0].account, market.members[3].account].sort());
    const reasons = await market.members[3].agent.review(market.clerk.statementFor(round, market.members[3].account), await chainNow(chain));
    assert.deepEqual(reasons.map(p => p.code), ['ticket-missing']);

    await market.ledger.commit(market.clerkWallet, round);
    const before = await market.token.balance(dropped.ticket.creditor);
    const gap = round.tree.gap(dropped)!;
    await market.ledger.claimOmitted(market.members[3].wallet, dropped, gap);
    assert.equal((await market.token.balance(dropped.ticket.creditor)) - before, dropped.ticket.amount);
    assert.equal((await market.ledger.agent(market.members[0].account))!.bond, usd('18')); // its debtor paid, not the clerk
    await assert.rejects(market.ledger.claimOmitted(market.members[3].wallet, dropped, gap), reverts('AlreadyClaimed'));
    assert.equal(round.tree.gap(kept[0]), undefined);
    await assert.rejects(market.ledger.claimOmitted(market.members[3].wallet, kept[0], gap), reverts('BadProof'));
  });

  test('the clerk makes up a job: the agent refuses, and there is no signed ticket to show for it', async () => {
    await circle();
    const invented = await anyTicket({ amount: usd('1'), creditor: market.members[4].account, seq: 9n });
    const stamped = { ...invented, debtorSig: await signHash(demoKey('agent 4'), invented.hash), stamp: await signHash(demoKey('clerk'), hashStamp(market.domain, invented.hash)) };
    const list = [...market.clerk.list(), stamped];
    const refused: string[] = [];
    const round = await signedBy(draftOf(list, 1n, await payBy()), list, refused);
    assert.deepEqual(refused, [market.members[0].account]);
    const [problem] = await market.members[0].agent.review(market.clerk.statementFor(round, market.members[0].account), await chainNow(chain));
    assert.equal(problem.code, 'not-my-debt');
    await assert.rejects(market.ledger.commit(market.clerkWallet, round), reverts('BadSignature'));
  });

  test('the clerk credits somebody else: the ledger refuses, and a debtor that plays along pays twice', async () => {
    await circle();
    const [a, , , victim, thief] = market.members;
    const taken = victim.agent.tickets(1n)[0];
    const list = market.clerk.list();
    const rows = list.map(t => (t.hash === taken.hash ? { ...rowOf(t), creditor: thief.account } : rowOf(t)));
    const tree = new TicketTree(rows);
    const nets = netAll(rows);
    const draft: Draft = { ...market.clerk.draft(await payBy()), tree, root: tree.root, nets, plan: settlementPlan(nets) };
    const refused: string[] = [];
    const round = await signedBy(draft, list, refused);
    assert.ok(refused.includes(a.account) && refused.includes(victim.account));
    const problems = await a.agent.review(market.clerk.statementFor(draft, a.account), await chainNow(chain));
    assert.deepEqual(problems.map(p => p.code), ['ticket-changed']);
    await assert.rejects(market.ledger.commit(market.clerkWallet, round), reverts('BadTicket'));
    // The debtor is in it: it signs, and the ledger takes the round.
    const line = await signHash(demoKey('agent 0'), hashLine(market.domain, lineOf(market.clerk.statementFor(draft, a.account))));
    const parties = round.parties.map(p => (p.agent === a.account ? { ...p, sig: line } : p));
    await market.ledger.commit(market.clerkWallet, { ...round, parties, shown: shownFor(draft, parties, list) });
    const before = await market.token.balance(victim.account);
    await market.ledger.claimOmitted(victim.wallet, taken, tree.gap(taken)!);
    assert.equal((await market.token.balance(victim.account)) - before, taken.ticket.amount);
    assert.equal((await market.ledger.agent(a.account))!.bond, usd('18'));
  });

  test('the clerk puts an old ticket, or one whose stamp never arrived, into the table: the agent signs only what it signed', async () => {
    const [a] = market.members;
    const old = await trade(market, 0, 1, usd('5'), 'yesterday');
    await closeDay(market);
    const unanswered = await a.agent.issue(order(2, usd('1'), 'no answer', 2n));
    const tell = async (rows: Row[]) => {
      const tree = new TicketTree(rows);
      const nets = netAll(rows);
      const s: Statement = { day: 2n, root: tree.root, rows: tree.rows, tickets: [], payBy: await payBy(), plan: settlementPlan(nets), agent: a.account, net: nets.get(a.account) ?? 0n };
      return (await a.agent.review(s, await chainNow(chain))).map(p => p.code);
    };
    assert.deepEqual(await tell([rowOf(unanswered)]), []); // its own debt, stamped or not
    assert.deepEqual(await tell([rowOf(old)]), ['not-my-debt']);
    assert.deepEqual(await tell([{ ...rowOf(unanswered), amount: usd('100') }]), ['not-my-debt']);
    assert.deepEqual(await tell([{ ...rowOf(unanswered), creditor: market.members[4].account }]), ['not-my-debt']);
  });

  test('a net, a root or a plan that does not belong to the table is refused', async () => {
    await circle();
    const now = await chainNow(chain);
    const { agent } = market.members[0];
    const honest = await statement(0);
    const codes = async (change: Partial<Statement>) => (await agent.review({ ...honest, ...change }, now)).map(p => p.code);
    assert.deepEqual(await codes({}), []);
    assert.deepEqual(await codes({ net: honest.net - usd('1') }), ['wrong-net']);
    assert.deepEqual(await codes({ root: `0x${'ab'.repeat(32)}` }), ['wrong-root']);
    assert.deepEqual(await codes({ payBy: now + 60n }), ['bad-deadline']);
    const rows = [...honest.rows, honest.rows[0]];
    assert.ok((await codes({ rows, root: rootOf(rows) })).includes('rows-unsorted'));
    assert.ok((await codes({ agent: market.members[1].account })).length > 0);
    const at = (i: number) => market.members[i].account;
    const detour: Pay[] = [{ from: at(0), to: at(1), amount: usd('2') }, { from: at(1), to: at(3), amount: usd('2') }];
    assert.deepEqual(await codes({ plan: detour.sort((x, y) => byAddress(x.from, y.from)) }), ['bad-plan']);
    assert.deepEqual(await codes({ plan: [...honest.plan, ...honest.plan] }), ['bad-plan']);
  });

  test('an agent signs for the day the ledger has open, and for no other', async () => {
    const { agent, account } = market.members[0];
    const now = await chainNow(chain);
    await trade(market, 0, 1, usd('3'));
    for (const day of [0n, 2n, 99n]) {
      const empty: Statement = { day, root: rootOf([]), rows: [], tickets: [], payBy: now + PAY_WINDOW, plan: [], agent: account, net: 0n };
      await assert.rejects(agent.signLine(empty, now), (e: unknown) => e instanceof Refusal && e.problems.some(p => p.code === 'wrong-day'));
    }
    const s = await statement(0);
    await agent.signLine(s, now);
    await closeDay(market);
    await assert.rejects(agent.signLine(s, now), /day 2 open/);
  });

  test('tickets that were stamped and never delivered do not keep anybody from signing', async () => {
    const hostile = market.members[4];
    await circle();
    for (let to = 0; to < 4; to++) await hostile.agent.hire(order(to, CENT, { to }), s => market.clerk.stamp(s));
    const silent: string[] = [];
    const { round } = await closeDay(market, { onSilent: account => silent.push(account) });
    assert.deepEqual(silent, []);
    assert.equal(round.tickets, 9);
    assert.equal(market.members[0].agent.tickets(1n).length, 4); // the statement brought it along
  });

  test('two agents that trade in circles come no further than their bonds, and take nothing from the clerk', async () => {
    const clerkBond = await market.ledger.read<bigint>('clerkBond');
    const [, , a, b] = market.members;
    await trade(market, 0, 1, usd('2'));
    const big = [await trade(market, 2, 3, usd('20')), await trade(market, 3, 2, usd('20'))];
    await assert.rejects(trade(market, 2, 3, usd('0.01')), code('no-headroom'));
    const refuse = (account: Hex, sign: () => Promise<Hex>) => (account === a.account || account === b.account ? Promise.reject(new Error('refused')) : sign());
    const { round } = await closeDay(market, { ask: refuse });
    assert.equal(round.tickets, 3);
    for (const t of big) {
      assert.equal(round.tree.gap(t), undefined);
      await assert.rejects(market.ledger.claimOmitted(a.wallet, t, { ...round.tree.gap({ ...t, hash: `0x${'00'.repeat(32)}` })!, index: 0 }), reverts('BadProof'));
    }
    assert.equal(await market.ledger.read<bigint>('clerkBond'), clerkBond);
  });

  // ---------------------------------------------------------------- silence, default, omission
  test('an agent that goes silent is held to its own signed tickets', async () => {
    await circle();
    const silent: string[] = [];
    const { round, receipt } = await closeDay(market, {
      ask: (account, sign) => (account === market.members[0].account ? Promise.reject(new Error('offline')) : sign()),
      onSilent: account => silent.push(account),
    });
    assert.deepEqual(silent, [market.members[0].account]);
    assert.equal(round.parties.find(p => p.agent === market.members[0].account)!.sig, '0x');
    assert.equal(round.shown.length, 2); // what it ordered; what it earned needs no proof
    assert.equal((await market.ledger.agent(market.members[0].account))!.locked, usd('2'));
    const forced = market.ledger.events(receipt).filter(e => e.eventName === 'Forced');
    assert.deepEqual(forced.map(e => [lower(e.args.agent as string), e.args.tickets]), [[market.members[0].account, 2n]]);
  });

  test('everybody silent: the round still clears from the tickets alone', async () => {
    await circle();
    const { round } = await closeDay(market, { ask: () => Promise.reject(new Error('offline')) });
    assert.ok(round.parties.every(p => p.sig === '0x'));
    assert.equal(round.shown.length, 5);
    assert.equal((await market.ledger.round(1n)).transfers, round.plan.length);
  });

  test('a line signed by the wrong key, or in a form the ledger refuses, counts as silence', async () => {
    await circle();
    const odd = new Map<Hex, (sig: Hex) => Promise<Hex>>([
      [market.members[3].account, () => signHash(`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`)],
      [market.members[4].account, async sig => `0x${sig.slice(2, 130)}${sig.endsWith('1b') ? '00' : '01'}`],
      [market.members[1].account, async sig => {
        const s = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - BigInt(`0x${sig.slice(66, 130)}`);
        return `0x${sig.slice(2, 66)}${numberToHex(s, { size: 32 }).slice(2)}${sig.endsWith('1b') ? '1c' : '1b'}`;
      }],
    ]);
    const { round } = await closeDay(market, {
      ask: async (account, sign) => { const sig = await sign(); return odd.get(account)?.(sig) ?? sig; },
    });
    assert.deepEqual(round.parties.filter(p => p.sig === '0x').map(p => p.agent).sort(), [...odd.keys()].sort());
  });

  test('the clerk cannot make a silent agent owe more than it signed', async () => {
    await circle();
    const round = await signedBy(market.clerk.draft(await payBy()), market.clerk.list());
    const me = market.members[0].account;
    const parties = round.parties.map(p => (p.agent === me ? { ...p, sig: '0x' as Hex } : p));
    const quiet = { ...round, parties, shown: shownFor(round, parties, market.clerk.list()) };
    const withRow = (change: (row: Row) => Row) => {
      const rows = round.tree.rows.map(row => (row.debtor === me ? change(row) : row));
      const nets = netAll(rows);
      const tree = new TicketTree(rows);
      return { ...quiet, tree, root: tree.root, nets, plan: settlementPlan(nets) };
    };
    await assert.rejects(market.ledger.commit(market.clerkWallet, withRow(r => ({ ...r, amount: r.amount + usd('1') }))), reverts('BadTicket'));
    await assert.rejects(market.ledger.commit(market.clerkWallet, { ...quiet, shown: quiet.shown.slice(1) }), reverts('BadTicket'));
    await assert.rejects(market.ledger.commit(market.clerkWallet, { ...quiet, shown: [...quiet.shown, quiet.shown[0]] }), reverts('BadTable'));
    await assert.rejects(market.ledger.commit(market.clerkWallet, { ...quiet, shown: quiet.shown.map(x => ({ ...x, seq: x.seq + 1n })) }), reverts('BadTicket'));
    await assert.rejects(market.ledger.commit(market.clerkWallet, { ...quiet, plan: quiet.plan.map(p => ({ ...p, amount: p.amount + 1n })) }), (e: unknown) => ['BadSignature', 'BadNet'].includes(contractError(e)));
    await market.ledger.commit(market.clerkWallet, quiet);
  });

  test('nobody but the clerk commits in time', async () => {
    await circle();
    const round = await signedBy(market.clerk.draft(await payBy()), market.clerk.list());
    await assert.rejects(market.ledger.commit(market.members[4].wallet, round), reverts('NotAllowed'));
  });

  test('a debtor that does not pay: its bond pays, it is suspended, nobody stamps for it', async () => {
    await circle();
    await closeDay(market);
    const [debtor, , , creditor] = market.members;
    const before = await market.token.balance(creditor.account);
    await assert.rejects(market.ledger.claimDefault(creditor.wallet, 1n, debtor.account), e => contractError(e) === 'TooEarly');
    await chain.dev.increaseTime({ seconds: Number(PAY_WINDOW) + 60 });
    await chain.dev.mine({ blocks: 1 });
    await market.ledger.claimDefault(creditor.wallet, 1n, debtor.account);
    assert.equal((await market.token.balance(creditor.account)) - before, usd('2'));
    const info = (await market.ledger.agent(debtor.account))!;
    assert.equal(info.bond, 18n * USD);
    assert.ok(info.suspended);
    await assert.rejects(trade(market, 0, 1, usd('0.01')), code('no-headroom'));
    await assert.rejects(market.ledger.send(debtor.wallet, 'reinstate', []), reverts('TooEarly'));
    await later(7 * 86_400);
    await market.ledger.send(debtor.wallet, 'reinstate', []);
    await trade(market, 0, 1, usd('0.01'));
  });
});
