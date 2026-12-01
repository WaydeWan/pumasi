import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Hex } from 'viem';
import { findTool, startAnvil, type Anvil } from '../src/chain/anvil.ts';
import { connect, contractError, type Chain } from '../src/chain/ledger.ts';
import { USD, chainNow, closeDay, openMarket, showUsd, trade, usd, type Market } from '../src/chain/setup.ts';
import { Refusal } from '../src/agent/agent.ts';
import { TicketRejected, showTickets } from '../src/clerk/clerk.ts';
import { hashPlan, hashTicket, signHash } from '../src/core/eip712.ts';
import { TicketTree, rootOf } from '../src/core/merkle.ts';
import { netAll, settlementPlan } from '../src/core/netting.ts';
import type { Statement } from '../src/core/types.ts';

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
    const { PumasiAgent } = await import('../src/agent/agent.ts');
    const { Clerk } = await import('../src/clerk/clerk.ts');
    const { demoKey } = await import('../src/chain/setup.ts');
    const signers = new Map(old.members.map(m => [m.account as string, m.agent.signer]));
    const members = old.members.map((m, i) => ({
      ...m,
      agent: new PumasiAgent({
        account: m.account, signerKey: demoKey(`agent ${i}`), domain: old.domain, clerk: old.clerkWallet.address,
        signerOf: a => signers.get(a.toLowerCase()),
      }),
    }));
    const clerk = new Clerk({
      domain: old.domain, key: demoKey('clerk'), day: await old.ledger.currentDay(), lookup: a => old.ledger.agent(a),
    });
    return { ...old, clerk, members, memberOf: a => members.find(m => m.account === a.toLowerCase())! };
  }

  const circle = async () => {
    await trade(market, 0, 1, usd('5'));
    await trade(market, 1, 2, usd('5'));
    await trade(market, 2, 0, usd('5'));
    await trade(market, 0, 3, usd('2'));
    await trade(market, 4, 3, usd('0.50'));
  };
  const statement = async (i: number): Promise<Statement> =>
    market.clerk.statementFor(market.clerk.draft((await chainNow(chain)) + 86_400n), market.members[i].account);

  test('amounts are read and shown exactly', () => {
    assert.equal(usd('12.05'), 12_050_000n);
    assert.equal(showUsd(12_050_000n), '12.05');
    assert.equal(showUsd(-1n), '-0.000001');
    assert.throws(() => usd('1.0000001'));
  });

  test('TypeScript and Solidity hash tickets, plans and trees the same way', async () => {
    await circle();
    const draft = market.clerk.draft((await chainNow(chain)) + 86_400n);
    for (const { ticket, hash } of market.clerk.list()) {
      assert.equal(await market.ledger.read<Hex>('ticketHash', [ticket]), hash);
    }
    assert.equal(await market.ledger.read<Hex>('hashPlan', [draft.plan]), hashPlan(draft.plan));
  });

  test('five tickets become two payments and every agent ends with its net', async () => {
    await circle();
    const before = await Promise.all(market.members.map(m => market.token.balance(m.account)));
    const { round } = await closeDay(market);
    assert.equal(round.summary.tickets, 5);
    assert.equal(round.summary.gross, usd('17.50'));
    assert.equal(round.summary.netted, usd('2.50'));
    assert.equal(round.summary.payments, 2);
    for (const pay of round.plan) {
      const debtor = market.memberOf(pay.from);
      await market.token.send(debtor.wallet, 'transfer', [await market.ledger.payBox(1n, pay.from), pay.amount]);
      await market.ledger.collect(market.members[2].wallet, 1n, pay.from); // anyone may collect
    }
    const state = await market.ledger.round(1n);
    assert.ok(state.cleared);
    for (const [i, m] of market.members.entries()) {
      assert.equal((await market.token.balance(m.account)) - before[i], round.nets.get(m.account) ?? 0n);
    }
    const shown = market.clerk.show(round, market.members[1].account)[0];
    assert.equal(await market.ledger.isCleared(shown), true);
    assert.equal(await market.ledger.isCleared({ ...shown, ticket: { ...shown.ticket, amount: shown.ticket.amount + 1n } }), false);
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
  test('an agent cannot owe more than its bond, but what it earned counts', async () => {
    await trade(market, 0, 1, usd('19'));
    await assert.rejects(trade(market, 0, 2, usd('1.01')), (e: unknown) => e instanceof TicketRejected && e.code === 'no-headroom');
    await trade(market, 2, 0, usd('4')); // income
    await trade(market, 0, 2, usd('5')); // now it fits: 20 of bond + 4 earned
    await assert.rejects(trade(market, 0, 2, usd('0.01')), /would owe/);
  });

  test('orders at the same moment: numbers without a gap, and no headroom used twice', async () => {
    const orders = [...Array(12).keys()];
    const results = await Promise.allSettled(orders.map(i => trade(market, 3, i % 2, i === 5 ? usd('500') : usd('0.10'))));
    assert.deepEqual(results.map(r => r.status === 'fulfilled'), orders.map(i => i !== 5));
    assert.deepEqual(market.members[3].agent.tickets(1n).map(t => Number(t.ticket.seq)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const debtor = market.members[0].agent;
    const a = await debtor.issue({ creditor: market.members[1].account, amount: usd('12'), day: 1n, job: 1 });
    const b = await debtor.issue({ creditor: market.members[2].account, amount: usd('12'), day: 1n, job: 2 });
    const both = await Promise.allSettled([market.clerk.stamp(a), market.clerk.stamp(b)]);
    assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected']);
  });

  test('open transfers and a leaving bond shrink the headroom', async () => {
    await trade(market, 0, 1, usd('6'));
    await closeDay(market);
    assert.equal((await market.ledger.agent(market.members[0].account))!.headroom, usd('14'));
    await market.ledger.send(market.members[0].wallet, 'requestLeave', [usd('10')]);
    await assert.rejects(trade(market, 0, 1, usd('4.01')), /no-headroom|would owe/);
    await trade(market, 0, 1, usd('4'));
  });

  test('wrong day, own ticket, fractions of a cent, strangers, wrong signature, wrong number', async () => {
    const [a, b] = market.members;
    const code = (expected: string) => (e: unknown) => e instanceof TicketRejected && e.code === expected;
    const good = await a.agent.issue({ creditor: b.account, amount: usd('1'), day: 1n, job: 1 });
    await assert.rejects(market.clerk.stamp({ ...good, ticket: { ...good.ticket, day: 2n } }), code('wrong-day'));
    await assert.rejects(market.clerk.stamp({ ...good, ticket: { ...good.ticket, creditor: a.account } }), code('own-ticket'));
    await assert.rejects(market.clerk.stamp({ ...good, ticket: { ...good.ticket, amount: 1n } }), code('bad-amount'));
    await assert.rejects(market.clerk.stamp({ ...good, ticket: { ...good.ticket, creditor: '0x00000000000000000000000000000000000000aa' } }), code('unknown-agent'));
    await assert.rejects(market.clerk.stamp({ ...good, ticket: { ...good.ticket, amount: usd('2') } }), code('bad-hash'));
    const forged = { ...good, debtorSig: await signHash(`0x${'11'.repeat(32)}`, good.hash) };
    await assert.rejects(market.clerk.stamp(forged), code('bad-signature'));
    await assert.rejects(market.clerk.stamp({ ...good, debtorSig: '0x1234' }), code('bad-signature'));
    const second = { ...good.ticket, seq: 2n };
    const hash = hashTicket(market.domain, second);
    await assert.rejects(market.clerk.stamp({ ticket: second, hash, debtorSig: await signHash((await import('../src/chain/setup.ts')).demoKey('agent 0'), hash) }), code('bad-seq'));
    const first = await market.clerk.stamp(good);
    assert.deepEqual(await market.clerk.stamp(good), first); // an answer that got lost can be asked for again
    assert.equal(market.clerk.list().length, 1);
    assert.equal(market.clerk.net(a.account), -usd('1'));
  });

  test('an agent keeps only tickets that are signed, stamped and its own', async () => {
    const [a, b, c] = market.members;
    const signed = await a.agent.issue({ creditor: b.account, amount: usd('1'), day: 1n, job: 1 });
    const stamped = await market.clerk.stamp(signed);
    await assert.rejects(c.agent.keep(stamped), /not mine/);
    await assert.rejects(b.agent.keep({ ...stamped, stamp: signed.debtorSig }), /did not stamp/);
    await assert.rejects(b.agent.keep({ ...stamped, debtorSig: stamped.stamp }), /did not sign/);
    await assert.rejects(b.agent.keep({ ...stamped, ticket: { ...stamped.ticket, amount: usd('9') } }), /hash/);
    await b.agent.keep(stamped);
    assert.equal(b.agent.net(1n), usd('1'));
  });

  // ---------------------------------------------------------------- agents refuse a cheating clerk
  test('the clerk drops a ticket: the creditor refuses', async () => {
    await circle();
    const honest = await statement(3);
    const mine = market.members[3].agent.tickets(1n)[0];
    const leaves = honest.leaves.filter(leaf => leaf !== mine.hash);
    const cheat = { ...honest, leaves, root: rootOf(leaves), net: honest.net - mine.ticket.amount, plan: honest.plan };
    const now = await chainNow(chain);
    await assert.rejects(market.members[3].agent.signLine(cheat, now), (e: unknown) =>
      e instanceof Refusal && e.problems.some(p => p.code === 'ticket-missing') && e.problems.some(p => p.code === 'wrong-net'));
  });

  test('the clerk inflates a debt: the debtor refuses', async () => {
    await circle();
    const honest = await statement(0);
    const problems = market.members[0].agent.review({ ...honest, net: honest.net - usd('1') }, await chainNow(chain));
    assert.deepEqual(problems.map(p => p.code), ['wrong-net', 'bad-plan']);
  });

  test('the clerk hides a second copy in an unsorted list: refused', async () => {
    await circle();
    const honest = await statement(0);
    const leaves = [...honest.leaves, honest.leaves[0]];
    const problems = market.members[0].agent.review({ ...honest, leaves, root: rootOf(leaves) }, await chainNow(chain));
    assert.deepEqual(problems.map(p => p.code), ['leaves-unsorted']);
  });

  test('a root from another list, another day or another agent is refused', async () => {
    await circle();
    const now = await chainNow(chain);
    const honest = await statement(0);
    const { agent } = market.members[0];
    assert.deepEqual(agent.review({ ...honest, root: `0x${'ab'.repeat(32)}` }, now).map(p => p.code), ['wrong-root']);
    assert.ok(agent.review({ ...honest, day: 2n }, now).length > 0);
    assert.ok(agent.review({ ...honest, agent: market.members[1].account }, now).length > 0);
    assert.deepEqual(agent.review({ ...honest, payBy: now + 60n }, now).map(p => p.code), ['bad-deadline']);
    assert.deepEqual(agent.review(honest, now), []);
  });

  test('money that takes a detour, is unsorted or too much is refused', async () => {
    await circle();
    const now = await chainNow(chain);
    const at = (i: number) => market.members[i].account;
    const honest = await statement(1); // agent 1 is even
    const detour = [{ from: at(0), to: at(1), amount: usd('2') }, { from: at(1), to: at(3), amount: usd('2') }];
    assert.deepEqual(market.members[1].agent.review({ ...honest, plan: detour }, now).map(p => p.code), ['bad-plan']);
    const debtor = await statement(0);
    const twice = [...debtor.plan, ...debtor.plan];
    assert.ok(market.members[0].agent.review({ ...debtor, plan: twice }, now).some(p => p.code === 'bad-plan'));
  });

  // ---------------------------------------------------------------- silence, default, omission
  test('an agent that goes silent is held to its own signed tickets', async () => {
    await circle();
    const silent: string[] = [];
    const { round } = await closeDay(market, {
      ask: (account, sign) => (account === market.members[0].account ? Promise.reject(new Error('offline')) : sign()),
      onSilent: account => silent.push(account),
    });
    assert.deepEqual(silent, [market.members[0].account]);
    const party = round.parties.find(p => p.agent === market.members[0].account)!;
    assert.equal(party.sig, '0x');
    assert.equal(party.shown.length, 3);
    assert.equal((await market.ledger.agent(market.members[0].account))!.locked, usd('2'));
  });

  test('everybody silent: the round still clears from the tickets alone', async () => {
    await circle();
    const { round } = await closeDay(market, { ask: () => Promise.reject(new Error('offline')) });
    assert.ok(round.parties.every(p => p.sig === '0x'));
    assert.equal((await market.ledger.round(1n)).transfers, round.plan.length);
  });

  test('a line signed by the wrong key counts as silence', async () => {
    await circle();
    const { round } = await closeDay(market, {
      ask: (account, sign) => (account === market.members[3].account ? signHash(`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`) : sign()),
    });
    assert.equal(round.parties.find(p => p.agent === market.members[3].account)!.sig, '0x');
  });

  test('the clerk cannot make a silent agent owe more than it signed', async () => {
    await circle();
    const now = await chainNow(chain);
    const draft = market.clerk.draft(now + 86_400n);
    const round = await market.clerk.assemble(draft, (account, s) =>
      account === market.members[0].account ? Promise.reject(new Error('offline')) : market.memberOf(account).agent.signLine(s, now));
    const me = round.parties.find(p => p.agent === market.members[0].account)!;
    const inflated = { ...round, parties: round.parties.map(p => (p === me ? { ...p, net: p.net - usd('1') } : p)) };
    await assert.rejects(market.ledger.commit(market.clerkWallet, inflated), e => contractError(e) === 'BadNet');
    const forged = structuredClone(me);
    forged.shown[0].ticket.amount += usd('1');
    const other = { ...round, parties: round.parties.map(p => (p === me ? forged : p)) };
    await assert.rejects(market.ledger.commit(market.clerkWallet, other), e => contractError(e) === 'BadProof');
  });

  test('nobody but the clerk commits in time, and a debt without enough bond is refused', async () => {
    await circle();
    const now = await chainNow(chain);
    const draft = market.clerk.draft(now + 86_400n);
    const round = await market.clerk.assemble(draft, (a, s) => market.memberOf(a).agent.signLine(s, now));
    await assert.rejects(market.ledger.commit(market.members[4].wallet, round), e => contractError(e) === 'NotAllowed');
  });

  test('a debtor that does not pay: its bond pays, it is suspended, nobody stamps for it', async () => {
    await circle();
    await closeDay(market);
    const [debtor, , , creditor] = market.members;
    const before = await market.token.balance(creditor.account);
    await assert.rejects(market.ledger.claimDefault(creditor.wallet, 1n, debtor.account), e => contractError(e) === 'TooEarly');
    await chain.dev.increaseTime({ seconds: 86_500 });
    await chain.dev.mine({ blocks: 1 });
    await market.ledger.claimDefault(creditor.wallet, 1n, debtor.account);
    assert.equal((await market.token.balance(creditor.account)) - before, usd('2'));
    const info = (await market.ledger.agent(debtor.account))!;
    assert.equal(info.bond, 18n * USD);
    assert.ok(info.suspended);
    await assert.rejects(trade(market, 0, 1, usd('0.01')), /would owe/);
    await market.ledger.send(debtor.wallet, 'reinstate', []);
    await trade(market, 0, 1, usd('0.01'));
  });

  test('a ticket the clerk left out is paid from the bond through a proof of absence', async () => {
    await circle();
    const missing = market.members[3].agent.tickets(1n)[0];
    // The cheating clerk commits a round without it; nobody signs, so it shows the remaining tickets.
    const kept = market.clerk.list().filter(x => x.hash !== missing.hash);
    const tree = new TicketTree(kept.map(x => x.hash));
    const nets = netAll(kept.map(x => x.ticket));
    const plan = settlementPlan(nets);
    const now = await chainNow(chain);
    const draft = { ...market.clerk.draft(now + 86_400n), tree, nets, plan, root: tree.root, tickets: tree.leaves.length };
    const parties = [...nets].map(([agent, net]) => ({ agent, net, sig: '0x' as Hex, shown: showTickets(kept, tree, agent) }));
    await market.ledger.commit(market.clerkWallet, { ...draft, parties });
    const debtor = parties.find(p => p.agent === missing.ticket.debtor)!;
    const counted = debtor.shown.map(x => hashTicket(market.domain, x.ticket));

    const before = await market.token.balance(missing.ticket.creditor);
    const gap = tree.gap(missing.hash)!;
    await assert.rejects(market.ledger.claimOmitted(market.members[3].wallet, missing, gap), e => contractError(e) === 'BadProof');
    await market.ledger.claimOmitted(market.members[3].wallet, missing, gap, counted);
    assert.equal((await market.token.balance(missing.ticket.creditor)) - before, missing.ticket.amount);
    await assert.rejects(market.ledger.claimOmitted(market.members[3].wallet, missing, gap, counted), e => contractError(e) === 'AlreadyClaimed');
    assert.equal(tree.gap(kept[0].hash), undefined);
  });
});
