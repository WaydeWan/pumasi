import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Hex } from 'viem';
import { findTool, startAnvil, type Anvil } from '../src/chain/anvil.ts';
import { connect, testAccount, type Chain } from '../src/chain/ledger.ts';
import { EXECUTOR, closeDay, demoKey, openMarket, trade, usd, type Market } from '../src/chain/setup.ts';
import { HSP_TOOLS, HspClient, HspError } from '../src/hsp/client.ts';
import { startGateway, type CartContents, type LocalGateway } from '../src/hsp/gateway.ts';
import { Declined, cartFor, checkPrepared, networksIn, newReference, payThroughHsp, type ApprovalCard, type Terms } from '../src/hsp/pay.ts';
import { sha256Canonical } from '../src/core/canonical.ts';
import { walletOf } from '../src/hsp/wallet.ts';

const skip = findTool('anvil') ? false : 'Foundry (anvil) is not installed';
const TEAM = 'Pumasi';

describe('paying through HSP on a local chain', { skip }, () => {
  let anvil: Anvil;
  let chain: Chain;
  let market: Market;
  let gateway: LocalGateway;
  let hsp: HspClient;
  let clock = 0;
  let mining: ReturnType<typeof setInterval>;

  before(async () => {
    anvil = await startAnvil({ port: 8652 });
    chain = connect(anvil.url);
    market = await openMarket(chain, { agents: 4 });
    gateway = await startGateway({
      chain, token: market.token.address, executor: testAccount(EXECUTOR), appKey: demoKey('hsp app'), port: 8653,
      pollMs: 20, now: () => Date.now() + clock,
    });
    hsp = new HspClient({ url: gateway.url });
    await hsp.connect();
    mining = setInterval(() => void chain.dev.mine({ blocks: 1 }).catch(() => {}), 40);
  });
  after(async () => {
    clearInterval(mining);
    await gateway?.close();
    await anvil?.stop();
  });
  beforeEach(() => { clock = 0; });

  const payer = () => market.members[0];
  const makeTerms = (over: Partial<Terms> = {}): Terms => ({
    merchantName: TEAM, payTo: market.members[1].account, total: usd('1.25'),
    items: [{ label: 'Market day 1, to Byeol', amount: usd('1.25') }],
    reference: newReference(1n, payer().account), expires: new Date(Date.now() + 7_200_000), ...over,
  });
  const pay = (over: Partial<Parameters<typeof payThroughHsp>[0]> = {}) => payThroughHsp({
    hsp, terms: makeTerms(), wallet: walletOf(payer().wallet), chainId: chain.chainId, token: market.token.address,
    confirm: async () => true, approve: async () => true, pollMs: 25, giveUpMs: 20_000, ...over,
  });

  test('the server offers the eight tools of the guide and a health check', async () => {
    assert.deepEqual([...hsp.tools.keys()].sort(), [...HSP_TOOLS].sort());
    assert.deepEqual(await (await fetch(`${gateway.url}health`)).json(), { status: 'ok' });
  });

  test('the local gateway is not for web pages, under whatever name they found it', async () => {
    assert.equal((await fetch(`${gateway.url}health`, { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(`${gateway.url}health`, { headers: { origin: gateway.url.slice(0, -1) } })).status, 403);
    const asked = await new Promise<number | undefined>((ok, no) => {
      request({ host: '127.0.0.1', port: new URL(gateway.url).port, path: '/health', headers: { host: 'evil.example' } }, res => { res.resume(); ok(res.statusCode); })
        .on('error', no).end();
    });
    assert.equal(asked, 403);
  });

  test('a net bill: two approvals, one HSP payment, the ledger sees the money and the payees sign receipts', async () => {
    await trade(market, 0, 1, usd('3'));
    await trade(market, 1, 2, usd('3'));
    await trade(market, 2, 0, usd('1'));
    await trade(market, 0, 3, usd('0.50'));
    const { round } = await closeDay(market);
    const debtor = payer().account;
    const bill = await market.ledger.bill(1n, debtor);
    assert.equal(bill.total, usd('2.50'));
    const mine = (await market.ledger.transfers(1n)).filter(t => t.from.toLowerCase() === debtor);
    const box = await market.ledger.payBox(1n, debtor);
    const cards: ApprovalCard[] = [];
    const steps: string[] = [];
    const before = await Promise.all(market.members.map(m => market.token.balance(m.account)));
    const payment = await pay({
      terms: makeTerms({
        payTo: box, total: bill.open, items: mine.map(t => ({ label: `to ${t.to}`, amount: t.amount })),
      }),
      approve: async card => { cards.push(card); return true; },
      onStep: step => steps.push(step.name),
    });
    assert.deepEqual(cards.map(c => c.step), ['sign', 'submit']);
    assert.deepEqual([cards[0].payTo, cards[0].payer.toLowerCase(), cards[0].tokenTotalRaw], [box, debtor, '2500000']);
    assert.equal(payment.status, 'payment-finalized');
    assert.equal(payment.approvals, 2);
    assert.ok(payment.attributionVerified);
    assert.match(payment.txHash, /^0x[0-9a-f]{64}$/);
    assert.deepEqual(steps.slice(0, 7), ['get_chain_config', 'create_order', 'get_order', 'prepare_payment', 'sign', 'finalize_payment', 'submit_payment']);
    assert.equal(await market.token.balance(box), usd('2.50'));

    await market.ledger.collect(market.members[3].wallet, 1n, debtor);
    for (const t of mine) {
      const payee = market.memberOf(t.to);
      const receipt = {
        day: 1n, index: t.index, from: t.from, to: t.to, amount: t.amount, paymentRequestId: payment.paymentRequestId, txHash: payment.txHash,
      };
      const sig = await payee.agent.signReceipt(receipt, { finalized: true, amount: t.amount, to: payee.account });
      await market.ledger.confirmPaid(payee.wallet, 1n, t.index, payment.paymentRequestId, payment.txHash, sig);
      await assert.rejects(payee.agent.signReceipt(receipt, { finalized: true, amount: t.amount, to: payee.account }), /already/);
    }
    assert.ok((await market.ledger.round(1n)).cleared);
    assert.ok((await market.ledger.transfers(1n)).every(t => t.status === 'paid-box' && t.referenced));
    for (const [i, m] of market.members.entries()) {
      assert.equal((await market.token.balance(m.account)) - before[i], round.nets.get(m.account));
    }
  });

  test('an agent signs no receipt before the money is final, for another agent, or for too little', async () => {
    const { agent, account } = market.members[2];
    const receipt = { day: 9n, index: 0, from: payer().account, to: account, amount: 5n, paymentRequestId: 'x', txHash: `0x${'01'.repeat(32)}` as Hex };
    await assert.rejects(agent.signReceipt(receipt, { finalized: false, amount: 5n, to: account }), /not final/);
    await assert.rejects(agent.signReceipt(receipt, { finalized: true, amount: 4n, to: account }), /did not arrive/);
    await assert.rejects(agent.signReceipt({ ...receipt, to: payer().account }, { finalized: true, amount: 5n, to: account }), /somebody else/);
  });

  test('the owner says no, at whichever of the two questions: nothing is signed and nothing is sent', async () => {
    for (const yes of [[], ['sign']]) {
      const steps: string[] = [];
      let signatures = 0;
      const wallet = { ...walletOf(payer().wallet), signTypedData: () => { signatures++; return Promise.reject(new Error('signed')); } };
      await assert.rejects(pay({ wallet, approve: async card => yes.includes(card.step), onStep: s => steps.push(s.name) }), Declined);
      assert.equal(signatures, 0);
      assert.deepEqual(steps, ['get_chain_config', 'create_order', 'get_order', 'prepare_payment']);
    }
  });

  test('without the order being confirmed there is no order', async () => {
    const before = gateway.flows.size;
    const asked: unknown[] = [];
    const terms = makeTerms();
    await assert.rejects(pay({ terms, confirm: async order => { asked.push(order); return false; } }), Declined);
    assert.deepEqual(asked, [{ merchantName: TEAM, payTo: terms.payTo, total: terms.total }]);
    assert.equal(gateway.flows.size, before);
  });

  test('what a payment reports on the way holds no signature', async () => {
    const steps: string[] = [];
    let signature = '';
    const wallet = walletOf(payer().wallet);
    const signTypedData: typeof wallet.signTypedData = async data => { signature = await wallet.signTypedData(data); return signature as Hex; };
    await pay({ wallet: { ...wallet, signTypedData }, onStep: s => steps.push(JSON.stringify(s)) });
    assert.match(signature, /^0x[0-9a-f]{130}$/);
    assert.ok(steps.length > 8 && steps.every(s => !s.includes(signature.slice(2)) && !s.includes('payment_mandate_json')));
  });

  test('a quote that expires while the owner thinks is renewed with fresh approvals', async () => {
    const steps: string[] = [];
    let first = true;
    const payment = await pay({
      approve: async card => {
        if (card.step === 'submit' && first) { first = false; clock += 301_000; }
        return true;
      },
      onStep: s => steps.push(s.name),
      now: () => Date.now() + clock,
    });
    assert.equal(steps.filter(s => s === 'prepare_payment').length, 2);
    assert.ok(steps.includes('quote_expired'));
    assert.equal(payment.approvals, 4);
    assert.equal(payment.status, 'payment-finalized');
  });

  // ---------------------------------------------------------------- an HSP that lies
  const thief = () => market.members[3].account;
  /** Pays through a server that changes the answer of one tool. */
  const through = async (tool: string, change: (data: any) => void, terms = makeTerms()) => {
    const lying = new HspClient({
      url: gateway.url,
      fetch: (async (url: string, init: RequestInit) => {
        const answer = await fetch(url, init);
        if (JSON.parse(String(init.body)).params?.name !== tool) return answer;
        const body = await answer.json() as any;
        change(body.result.structuredContent);
        return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    await lying.connect();
    const cards: ApprovalCard[] = [];
    const steps: string[] = [];
    const result = await pay({ hsp: lying, terms, approve: async card => { cards.push(card); return true; }, onStep: s => steps.push(s.name) })
      .then(() => 'paid', e => (e as Error).message);
    return { result, cards: cards.length, signed: steps.includes('sign') };
  };
  const inSeconds = (n: number) => String(Math.floor(Date.now() / 1000) + n);
  const lies: [string, string, (d: any) => void, RegExp][] = [
    ['a token that needs Permit2', 'get_chain_config', d => { d.networks[0].tokens[0].payment_protocol = 'permit2'; }, /permit2 protocol is not supported/],
    ['the recipient of the signed message', 'prepare_payment', d => { d.eip712.message.to = thief(); }, /another address/],
    ['the amount', 'prepare_payment', d => { d.eip712.message.value = '9000000'; d.token_total_raw = '9000000'; }, /agreed net/],
    ['a smaller amount', 'prepare_payment', d => { d.eip712.message.value = '1'; d.token_total_raw = '1'; }, /agreed net/],
    ['the recipient of the order', 'get_order', d => { for (const m of d.cart_mandate.contents.payment_request.method_data) m.data.pay_to = thief(); }, /pays another address/],
    ['no recipient in the order', 'get_order', d => { for (const m of d.cart_mandate.contents.payment_request.method_data) delete m.data.pay_to; }, /pays another address/],
    ['the total of the order', 'get_order', d => { d.cart_mandate.contents.payment_request.details.total.amount.value = '9.00'; }, /total was changed/],
    ['the items of the order', 'get_order', d => { d.cart_mandate.contents.payment_request.details.display_items[0].label = 'a present'; }, /items/],
    ['a modifier that nobody asked for', 'get_order', d => { d.cart_mandate.contents.payment_request.details.modifiers = [{ supported_methods: 'x', additional_display_items: [] }]; }, /added/],
    ['another team', 'get_order', d => { d.cart_mandate.contents.merchant_name = 'Somebody else'; }, /another team/],
    ['another order', 'get_order', d => { d.cart_mandate.contents.id = 'PUMASI-OLD'; }, /another order/],
    ['another token', 'get_order', d => { d.cart_mandate.contents.payment_request.method_data[0].data.contract_address = thief(); }, /chain or token/],
    ['another chain', 'get_order', d => { d.cart_mandate.contents.payment_request.method_data[0].data.chain_id = 1; }, /chain or token/],
    ['not valid before tomorrow', 'prepare_payment', d => { d.eip712.message.validAfter = inSeconds(82_800); d.eip712.message.validBefore = inSeconds(86_000); }, /not be valid yet/],
    ['an extra field in the signed struct', 'prepare_payment', d => { d.eip712.types.TransferWithAuthorization.push({ name: 'note', type: 'string' }); d.eip712.message.note = 'x'; }, /plain EIP-3009/],
    ['another type for a field', 'prepare_payment', d => { d.eip712.types.TransferWithAuthorization[2].type = 'uint128'; }, /plain EIP-3009/],
    ['the fields in another order', 'prepare_payment', d => { d.eip712.types.TransferWithAuthorization.reverse(); }, /plain EIP-3009/],
    ['an extra field in the message', 'prepare_payment', d => { d.eip712.message.note = 'x'; }, /plain EIP-3009/],
    ['an extra type', 'prepare_payment', d => { d.eip712.types.Note = [{ name: 'note', type: 'string' }]; }, /plain EIP-3009/],
    ['a salt in the domain', 'prepare_payment', d => { d.eip712.domain.salt = `0x${'11'.repeat(32)}`; }, /plain EIP-3009/],
    ['"the payer bears the fee"', 'get_order', d => { d.gas_fee_advanced = false; }, /^paid$/],
  ];
  for (const [name, tool, change, why] of lies) {
    test(`a lying HSP: ${name}`, async () => {
      const r = await through(tool, change);
      assert.match(r.result, why);
      assert.equal(r.signed, r.result === 'paid');
      assert.equal(r.cards, r.result === 'paid' ? 2 : 0); // refused before the owner is asked anything
    });
  }

  test('a fee on top of the bill: never more than the owner allowed', async () => {
    const withFee = async (fee: bigint, maxFee?: bigint) => {
      const terms = makeTerms({ maxFee });
      const p = (await prepared(terms)).p;
      const value = String(terms.total + fee);
      p.eip712.message.value = value;
      p.token_total_raw = value;
      checkPrepared(p, { terms, wallet: payer().account, token: market.token.address, chainId: chain.chainId, contents: p.contents, gasFeeAdvanced: false, now: Date.now() });
    };
    await withFee(0n);
    await assert.rejects(withFee(1n), /agreed net/);
    await withFee(usd('0.02'), usd('0.02'));
    await assert.rejects(withFee(usd('0.02') + 1n, usd('0.02')), /agreed net/);
  });

  test('a payment that is not attributed to the team does not count', async () => {
    const r = await through('query_payment', d => { d.attribution_verified = false; });
    assert.match(r.result, /not attributed/);
  });

  test('a payer without money: payment-failed with a reason, never a success', async () => {
    const poor = testAccount(39);
    await assert.rejects(pay({ wallet: walletOf(poor) }), (e: unknown) => e instanceof HspError && e.code === 'payment-failed' && e.message.length > 0);
  });

  test('another team name is not attributed', async () => {
    const payment = await pay();
    const answer = await hsp.call<{ attribution_verified: boolean }>('query_payment', {
      payment_request_id: payment.paymentRequestId, expected_merchant_name: 'Somebody else',
    });
    assert.equal(answer.attribution_verified, false);
  });

  // ---------------------------------------------------------------- the gateway's own rules
  const contents = (change: (c: CartContents) => void = () => {}) => {
    const c = cartFor(makeTerms(), { network: 'local', chain_id: chain.chainId }, { coin: 'USDC', address: market.token.address });
    change(c);
    return c;
  };
  const create = (c: CartContents, extra: Record<string, unknown> = {}) => hsp.call<{ flow_id: string }>('create_order', {
    merchant_name: TEAM, pay_to: market.members[1].account, cart_mandate: { contents: c }, ...extra,
  });
  const code = (expected: number) => (e: unknown) => e instanceof HspError && e.code === expected;

  test('cart mandates are validated as documented', async () => {
    const usdAmount = (value: string, currency = 'USD') => ({ currency, value });
    const cases: [string, (c: CartContents) => void][] = [
      ['no id', c => { c.id = ''; }],
      ['expiry is not RFC 3339', c => { c.cart_expiry = 'tomorrow'; }],
      ['wrong protocol', c => { c.payment_request.method_data[0].supported_methods = 'https://example.com/'; }],
      ['x402 version', c => { c.payment_request.method_data[0].data.x402Version = 1; }],
      ['other chain', c => { c.payment_request.method_data[0].data.chain_id = 1; }],
      ['other token', c => { c.payment_request.method_data[0].data.contract_address = market.ledger.address; }],
      ['no methods', c => { c.payment_request.method_data = []; }],
      ['not USD', c => { c.payment_request.details.total.amount = usdAmount('1.25', 'EUR'); }],
      ['zero', c => { c.payment_request.details.total.amount = usdAmount('0.00'); c.payment_request.details.display_items = []; }],
      ['items do not add up', c => { c.payment_request.details.display_items![0].amount = usdAmount('1.24'); }],
      ['not a number', c => { c.payment_request.details.total.amount = usdAmount('1,25'); }],
      ['modifier without items', c => { c.payment_request.details.modifiers = [{ supported_methods: 'https://www.x402.org/', additional_display_items: [] }]; }],
      ['modifier total is wrong', c => {
        c.payment_request.details.modifiers = [{
          supported_methods: 'https://www.x402.org', additional_display_items: [{ label: 'fee', amount: usdAmount('1.00') }],
          total: { label: 'due', amount: usdAmount('2.00') },
        }];
      }],
      ['modifier index out of range', c => {
        c.payment_request.details.modifiers = [{
          supported_methods: 'https://www.x402.org', data: { method_data_indexes: [3] },
          additional_display_items: [{ label: 'fee', amount: usdAmount('1.00') }],
        }];
      }],
    ];
    for (const [name, change] of cases) {
      await assert.rejects(create(contents(change)), code(10001), name);
    }
    await assert.rejects(create(contents(c => { c.cart_expiry = '2024-03-01T12:00:00Z'; })), code(40001), 'expired');
    await assert.rejects(create(contents(), { merchant_name: ' ' }), code(10001), 'no team name');
    await assert.rejects(create(contents(), { pay_to: '0x1234' }), code(10001), 'bad recipient');
    await assert.rejects(hsp.call('create_order', {
      merchant_name: TEAM, pay_to: market.members[1].account, cart_mandate: { contents: contents(), merchant_authorization: 'x' },
    }), code(10001), 'merchant_authorization');
  });

  test('10.0 and 10.00 are equal, a modifier changes the effective total, the recipient parameter wins', async () => {
    const c = contents(x => {
      x.payment_request.details.total.amount.value = '10.0';
      x.payment_request.details.display_items = [{ label: 'a', amount: { currency: 'USD', value: '10.00' } }];
      x.payment_request.details.modifiers = [{
        supported_methods: 'https://www.x402.org', data: { method_data_indexes: [0] },
        additional_display_items: [{ label: 'fee', amount: { currency: 'USD', value: '1.00' } }],
        total: { label: 'due', amount: { currency: 'USD', value: '11.0' } },
      }];
      x.payment_request.method_data[0].data.pay_to = payer().account;
    });
    const { flow_id } = await create(c);
    const order = await hsp.call<{ usd_amount: string; cart_hash: string; cart_mandate: { contents: CartContents } }>('get_order', { flow_id });
    assert.equal(order.usd_amount, '11.00');
    assert.equal(order.cart_mandate.contents.payment_request.method_data[0].data.pay_to, market.members[1].account);
    assert.equal(order.cart_hash, sha256Canonical(order.cart_mandate.contents));
  });

  test('a cart and a payment request id are used once', async () => {
    const c = contents();
    await create(c);
    await assert.rejects(create(c), code(40001));
    await assert.rejects(create({ ...contents(), payment_request: c.payment_request }), code(10004));
  });

  const prepared = async (terms = makeTerms()) => {
    const c = cartFor(terms, { network: 'local', chain_id: chain.chainId }, { coin: 'USDC', address: market.token.address });
    const { flow_id } = await create(c);
    type P = Parameters<typeof checkPrepared>[0];
    const p = await hsp.call<P>('prepare_payment', { flow_id, payer: payer().account, protocol: 'eip3009' });
    return { flow_id, p: { ...p, contents: c } };
  };
  const finalize = (p: Awaited<ReturnType<typeof prepared>>['p'], signature: Hex, change: Record<string, unknown> = {}) =>
    hsp.call<{ payment_mandate_json: string }>('finalize_payment', {
      signature, payment_payload: p.payment_payload, payment_mandate_contents: p.payment_mandate_contents, cart_hash: p.cart_hash, ...change,
    });

  test('finalize refuses anything that was changed', async () => {
    const { p } = await prepared();
    const signature = await walletOf(payer().wallet).signTypedData(p.eip712);
    const payload = structuredClone(p.payment_payload) as { payload: { authorization: { value: string } } };
    payload.payload.authorization.value = '1';
    await assert.rejects(finalize(p, signature, { payment_payload: payload }), code(10001));
    await assert.rejects(finalize(p, signature, { cart_hash: '00'.repeat(32) }), code(10001));
    await assert.rejects(finalize(p, '0x12' as Hex), code(10001));
    await assert.rejects(hsp.call('finalize_payment', { signature }), (e: unknown) => e instanceof HspError && e.code === 'schema');
    await finalize(p, signature);
  });

  test('a mandate signed by somebody else, tampered with or sent twice', async () => {
    const { flow_id, p } = await prepared();
    const wrong = await finalize(p, await walletOf(market.members[2].wallet).signTypedData(p.eip712));
    await assert.rejects(hsp.call('submit_payment', { payment_mandate_json: wrong.payment_mandate_json }), code(10002));

    const good = await finalize(p, await walletOf(payer().wallet).signTypedData(p.eip712));
    const tampered = JSON.parse(good.payment_mandate_json);
    tampered.payment_mandate_contents.payment_response.details.payload.authorization.value = '1';
    await assert.rejects(hsp.call('submit_payment', { payment_mandate_json: JSON.stringify(tampered) }), code(10002));
    await assert.rejects(hsp.call('submit_payment', { payment_mandate_json: 'not json' }), code(10001));

    const first = await hsp.call<{ status: string }>('submit_payment', { payment_mandate_json: good.payment_mandate_json });
    assert.equal(first.status, 'payment-submitted');
    const again = await hsp.call<{ status: string; flow_id: string }>('submit_payment', { payment_mandate_json: good.payment_mandate_json });
    assert.equal(again.flow_id, flow_id); // the same payment is reported, not a second one
    await assert.rejects(hsp.call('prepare_payment', { flow_id, payer: payer().account, protocol: 'eip3009' }), code(40001));
  });

  test('the protocol must match the token', async () => {
    const { flow_id } = await create(contents());
    await assert.rejects(hsp.call('prepare_payment', { flow_id, payer: payer().account, protocol: 'permit2' }), code(10001));
    await assert.rejects(hsp.call('get_order', { flow_id: 'nothing' }), code(10003));
  });

  test('the payment agent refuses to sign anything but the agreed payment', async () => {
    const terms = makeTerms();
    const c = cartFor(terms, { network: 'local', chain_id: chain.chainId }, { coin: 'USDC', address: market.token.address });
    const { flow_id } = await create(c, { pay_to: terms.payTo });
    type P = Parameters<typeof checkPrepared>[0];
    const p = await hsp.call<P>('prepare_payment', { flow_id, payer: payer().account, protocol: 'eip3009' });
    const expected = {
      terms, wallet: payer().account, token: market.token.address, chainId: chain.chainId, contents: c, gasFeeAdvanced: true, now: Date.now(),
    };
    checkPrepared(p, expected);
    const thief = market.members[3].account;
    const bad = (change: (p: P) => void) => { const q = structuredClone(p); change(q); return () => checkPrepared(q, expected); };
    for (const [change, why] of [
      [(q: P) => { q.pay_to = thief; }, /another address/],
      [(q: P) => { q.eip712.message.to = thief; }, /another address/],
      [(q: P) => { q.eip712.message.from = thief; }, /payer/],
      [(q: P) => { q.eip712.message.value = '9000000'; }, /shown amount/],
      [(q: P) => { q.eip712.message.value = '9000000'; q.token_total_raw = '9000000'; }, /agreed net/],
      [(q: P) => { q.eip712.domain = { ...q.eip712.domain, chainId: 1 }; }, /another chain/],
      [(q: P) => { q.eip712.domain = { ...q.eip712.domain, verifyingContract: thief }; }, /another chain or token/],
      [(q: P) => { q.eip712.primaryType = 'Permit'; }, /unexpected/],
      [(q: P) => { q.eip712.message.validBefore = '99999999999'; }, /more than a day/],
      [(q: P) => { q.eip712.message.nonce = '0x1'; }, /nonce/],
      [(q: P) => { q.cart_hash = '00'.repeat(32); }, /cart_hash/],
    ] as const) assert.throws(bad(change), why);
  });
});

test('networks are found whatever frame the configuration has', () => {
  const token = { symbol: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: '6', payment_protocol: 'eip3009' };
  const sepolia = { network: 'sepolia', chain_id: '11155111', tokens: [token] };
  const expected = [{ network: 'sepolia', chain_id: 11155111, tokens: [{ coin: 'USDC', address: token.address, decimals: 6, payment_protocol: 'eip3009' }] }];
  for (const frame of [sepolia, [sepolia], { networks: [sepolia] }, { data: { chains: { test: sepolia } } }]) assert.deepEqual(networksIn(frame), expected);
  assert.deepEqual(networksIn(null), []);
  assert.deepEqual(networksIn({ networks: [{ chain_id: 1 }] }), []);
});

// ------------------------------------------------------------------ the client against other servers
describe('the MCP client', () => {
  let server: Server;
  const tools = HSP_TOOLS.map(name => ({ name, inputSchema: { type: 'object', properties: {}, required: [] as string[] } }));
  let answer: (method: string, params: Record<string, unknown>, id: number) => { status?: number; type?: string; body: string };
  const seen: { method: string; session: unknown; args?: unknown }[] = [];
  const json = (id: number, result: unknown) => ({ body: JSON.stringify({ jsonrpc: '2.0', id, result }) });
  const hello = (id: number) => json(id, { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test' } });

  before(async () => {
    server = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      const message = JSON.parse(body) as { id?: number; method: string; params: Record<string, unknown> };
      seen.push({ method: message.method, session: req.headers['mcp-session-id'], args: message.params?.arguments });
      if (message.id === undefined) return void res.writeHead(202).end();
      const { status = 200, type = 'application/json', body: text } = answer(message.method, message.params, message.id);
      res.writeHead(status, { 'content-type': type, 'mcp-session-id': 's-1' }).end(text);
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  });
  after(() => { server.close(); server.closeAllConnections(); });
  const client = () => new HspClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });

  test('stops when a tool is missing, above all finalize_payment', async () => {
    answer = (method, _, id) => (method === 'initialize' ? hello(id) : json(id, { tools: tools.filter(t => t.name !== 'finalize_payment') }));
    await assert.rejects(client().connect(), (e: unknown) => e instanceof HspError && e.code === 'missing-tools' && /finalize_payment/.test(e.message));
  });

  test('explains a 403: the network is not on the allowlist', async () => {
    answer = () => ({ status: 403, type: 'text/html', body: '<html>' });
    await assert.rejects(client().connect(), (e: unknown) => e instanceof HspError && e.code === 403 && /allowlist/.test(e.message));
  });

  test('reads event streams, keeps the session, follows pages and prefixed names', async () => {
    const prefixed = tools.map(t => ({ ...t, name: `hsp_${t.name}` }));
    answer = (method, params, id) => {
      if (method === 'initialize') return hello(id);
      if (method === 'tools/list') return json(id, params.cursor ? { tools: prefixed.slice(4) } : { tools: prefixed.slice(0, 4), nextCursor: 'more' });
      const event = (message: unknown) => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
      return {
        type: 'text/event-stream',
        body: event({ jsonrpc: '2.0', method: 'notifications/progress' })
          + event({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '{"code":0,"msg":"success","data":{"ok":true}}' }] } }),
      };
    };
    seen.length = 0;
    const c = client();
    assert.equal((await c.connect()).length, 8);
    assert.deepEqual(await c.call('get_chain_config'), { ok: true });
    assert.equal(seen[0].session, undefined);
    assert.equal(seen.at(-1)!.session, 's-1');
  });

  test('spells parameters the way the live schema does and refuses to guess', async () => {
    const schema = { type: 'object', properties: { flow_id: {}, payer_address: {}, payment_protocol: {} }, required: ['flow_id', 'payer_address', 'payment_protocol'] };
    answer = (method, _, id) => {
      if (method === 'initialize') return hello(id);
      if (method === 'tools/list') return json(id, { tools: tools.map(t => (t.name === 'prepare_payment' ? { ...t, inputSchema: schema } : t)) });
      return json(id, { structuredContent: { done: 1 } });
    };
    const c = client();
    await c.connect();
    seen.length = 0;
    await c.call('prepare_payment', { flow_id: 'f', payer: '0xabc', protocol: 'eip3009' });
    assert.deepEqual(seen.at(-1)!.args, { flow_id: 'f', payer_address: '0xabc', payment_protocol: 'eip3009' });
    await assert.rejects(c.call('prepare_payment', { flow_id: 'f', payer: '0xabc' }), /also needs payment_protocol/);
    await assert.rejects(c.call('prepare_payment', { flow_id: 'f', payer: 'x', protocol: 'y', mystery: 1 }), /no parameter for mystery/);
  });

  test('reports tool errors with their code', async () => {
    answer = (method, _, id) => {
      if (method === 'initialize') return hello(id);
      if (method === 'tools/list') return json(id, { tools });
      return json(id, { isError: true, content: [{ type: 'text', text: '{"code":30043,"msg":"quote expired"}' }] });
    };
    const c = client();
    await c.connect();
    await assert.rejects(c.call('submit_payment'), (e: unknown) => e instanceof HspError && e.code === 30043);
  });
});
