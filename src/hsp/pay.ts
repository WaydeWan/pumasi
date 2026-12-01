/** The payment agent: pays one net bill through HSP, with the eight tools of the official guide in their order.
 *
 * It takes the receiving side's terms, has the order confirmed, builds the cart mandate, gets the payment mandate
 * prepared, checks every field it is about to sign, asks its human twice, has the wallet sign and follows the payment
 * until it is final. It never sends money itself: the wallet signs an authorization and HSP's gateway executes it.
 * docs/HSP.md says where this differs from the guide. */
import { randomUUID } from 'node:crypto';
import { isAddress, type Address, type Hex, type TypedDataDomain } from 'viem';
import { canonicalJson, sha256Canonical } from '../core/canonical.ts';
import { sameAddress } from '../core/types.ts';
import { showUsd } from '../chain/setup.ts';
import type { CartContents } from './gateway.ts';
import { HspError, type HspClient } from './client.ts';

export const X402 = 'https://www.x402.org/';

/** What the receiving side asks for. `payTo` is the debtor's pay box, which the ledger empties to the payees. */
export type Terms = {
  merchantName: string;
  payTo: Address;
  total: bigint;
  items: { label: string; amount: bigint }[];
  /** Order and payment request ids; they must be new for every order. */
  reference: string;
  expires: Date;
  /** What the owner will pay on top if HSP does not advance the gas. Nothing if it is not given. */
  maxFee?: bigint;
};

/** The three fields of the order that the guide has the owner confirm before it is created. */
export type OrderFields = { merchantName: string; payTo: Address; total: bigint };

export type ApprovalCard = {
  step: 'sign' | 'submit';
  payTo: Address;
  payer: Address;
  tokenTotalRaw: string;
  amountUsd: string;
  items: { label: string; amountUsd: string }[];
  network: string;
  token: Address;
  merchantName: string;
  flowId: string;
  paymentRequestId: string;
  quoteExpiresAt: string;
};

export type Step = { name: string; detail: Record<string, unknown> };

export type HspPayment = {
  status: string;
  attributionVerified: boolean;
  flowId: string;
  paymentRequestId: string;
  network: string;
  txHash: Hex;
  payer: Address;
  payTo: Address;
  tokenTotalRaw: string;
  statuses: string[];
  approvals: number;
};

export type PayerWallet = {
  address: Address;
  signTypedData: (data: {
    domain: TypedDataDomain; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown>;
  }) => Promise<Hex>;
};

export type ChainToken = { coin: string; address: Address; decimals: number; payment_protocol: string };
export type ChainNetwork = { network: string; chain_id: number; tokens: ChainToken[] };
type Prepared = {
  eip712: { domain: TypedDataDomain; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> };
  cart_hash: string;
  token_total_raw: string;
  quote_expires_at: string;
  pay_to: Address;
  payer: Address;
  payment_request_id: string;
  payment_payload: unknown;
  payment_mandate_contents: unknown;
};
type Query = {
  status?: string;
  attribution_verified: boolean;
  payment: { status?: string; status_reason?: string; network: string; tx_signature?: Hex; payer_address?: string; to_pay_address?: string };
};

export class Declined extends Error {
  constructor(step: string) {
    super(`the owner did not approve the ${step} step`);
  }
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

export async function payThroughHsp({
  hsp, terms, wallet, chainId, token, confirm, approve, onStep = () => {}, pollMs = 15_000, giveUpMs = 600_000, now = Date.now,
}: {
  hsp: HspClient;
  terms: Terms;
  wallet: PayerWallet;
  chainId: number;
  token: Address;
  /** The owner confirms team name, recipient and amount before there is an order. */
  confirm: (order: OrderFields) => Promise<boolean>;
  approve: (card: ApprovalCard) => Promise<boolean>;
  onStep?: (step: Step) => void;
  /** The guide polls every 15 seconds. */
  pollMs?: number;
  giveUpMs?: number;
  now?: () => number;
}): Promise<HspPayment> {
  // 1. The network, token and protocol come from HSP, never from memory.
  const network = networksIn(await hsp.call('get_chain_config')).find(n => n.chain_id === chainId);
  const coin = network?.tokens.find(t => sameAddress(t.address, token));
  if (!network || !coin) throw new HspError('chain-config', 'HSP does not support this chain and token');
  if (coin.payment_protocol !== 'eip3009') throw new HspError('chain-config', `the ${coin.payment_protocol} protocol is not supported by this agent`);
  onStep({ name: 'get_chain_config', detail: { network: network.network, chain_id: network.chain_id, token: coin.address, protocol: coin.payment_protocol } });

  // 2. The cart mandate states the receiving side's terms.
  if (!await confirm({ merchantName: terms.merchantName, payTo: terms.payTo, total: terms.total })) throw new Declined('order');
  const contents = cartFor(terms, { network: network.network, chain_id: network.chain_id }, coin);
  const order = await hsp.call<{ flow_id: string; payment_request_id: string; payment_url: string }>('create_order', {
    merchant_name: terms.merchantName, pay_to: terms.payTo, cart_mandate: { contents },
  });
  onStep({ name: 'create_order', detail: { flow_id: order.flow_id, payment_request_id: order.payment_request_id, cart_mandate: contents } });
  const read = await hsp.call<{ gas_fee_advanced?: boolean; cart_mandate?: { contents?: CartContents } }>('get_order', { flow_id: order.flow_id });
  // A server may complete the cart (for example with the recipient), so the hash is checked against what it holds.
  const held = read.cart_mandate?.contents ?? contents;
  checkCart(held, contents, terms);
  const fee = await hsp.call<Record<string, unknown>>('estimate_fee', { flow_id: order.flow_id });
  onStep({ name: 'get_order', detail: { flow_id: order.flow_id, gas_fee_advanced: read.gas_fee_advanced, estimate_fee: fee } });

  let approvals = 0;
  for (let attempt = 0; ; attempt++) {
    // 3. A quote, valid for five minutes.
    const prepared = await hsp.call<Prepared>('prepare_payment', {
      flow_id: order.flow_id, payer: wallet.address, protocol: coin.payment_protocol,
    });
    checkPrepared(prepared, {
      terms, wallet: wallet.address, token, chainId, contents: held, gasFeeAdvanced: read.gas_fee_advanced !== false, now: now(),
    });
    onStep({
      name: 'prepare_payment',
      detail: {
        pay_to: prepared.pay_to, payer: prepared.payer, token_total_raw: prepared.token_total_raw, cart_hash: prepared.cart_hash,
        quote_expires_at: prepared.quote_expires_at, primary_type: prepared.eip712.primaryType, nonce: prepared.eip712.message.nonce,
      },
    });
    const card = (step: 'sign' | 'submit'): ApprovalCard => ({
      step,
      payTo: prepared.pay_to,
      payer: prepared.payer,
      tokenTotalRaw: prepared.token_total_raw,
      amountUsd: showUsd(BigInt(prepared.token_total_raw)),
      items: terms.items.map(item => ({ label: item.label, amountUsd: showUsd(item.amount) })),
      network: network.network,
      token,
      merchantName: terms.merchantName,
      flowId: order.flow_id,
      paymentRequestId: order.payment_request_id,
      quoteExpiresAt: prepared.quote_expires_at,
    });

    // 4. Both approvals, then exactly the returned EIP-712 data is signed. finalize_payment hands the signature to HSP,
    //    so a "no" after it would come too late: as long as one approval is missing, there is no signature.
    if (!await approve(card('sign'))) throw new Declined('signing');
    if (!await approve(card('submit'))) throw new Declined('submission');
    approvals += 2;
    const signature = await wallet.signTypedData(prepared.eip712);
    onStep({ name: 'sign', detail: { signer: wallet.address } });
    const final = await hsp.call<{ payment_mandate_json: string; payment_hash?: string }>('finalize_payment', {
      signature,
      payment_payload: prepared.payment_payload,
      payment_mandate_contents: prepared.payment_mandate_contents,
      cart_hash: prepared.cart_hash,
    });
    onStep({ name: 'finalize_payment', detail: { payment_hash: final.payment_hash } });

    // 5. The mandate goes in unchanged.
    try {
      const submitted = await hsp.call<{ status: string }>('submit_payment', { payment_mandate_json: final.payment_mandate_json });
      onStep({ name: 'submit_payment', detail: { ...submitted } });
    } catch (error) {
      // 30043: the quote ran out while the owner was thinking. New quote, new signature, new approvals.
      if (error instanceof HspError && Number(error.code) === 30043 && attempt < 3) {
        onStep({ name: 'quote_expired', detail: { code: 30043 } });
        continue;
      }
      throw error;
    }
    const payment = await follow({ hsp, terms, flowId: order.flow_id, pollMs, giveUpMs, onStep });
    return {
      ...payment,
      flowId: order.flow_id,
      paymentRequestId: order.payment_request_id,
      payer: prepared.payer,
      payTo: prepared.pay_to,
      tokenTotalRaw: prepared.token_total_raw,
      approvals,
    };
  }
}

/** The guide names the fields of get_chain_config (tokens[].address, .decimals, .payment_protocol, chain_id) but not
 * the frame around them, so every object that has a chain_id and tokens counts as a network. */
export function networksIn(config: unknown): ChainNetwork[] {
  if (config === null || typeof config !== 'object') return [];
  const o = config as Record<string, unknown>;
  if (!Array.isArray(config) && o.chain_id !== undefined && Array.isArray(o.tokens)) {
    return [{
      network: String(o.network ?? o.name ?? ''),
      chain_id: Number(o.chain_id),
      tokens: (o.tokens as Record<string, unknown>[]).map(t => ({
        coin: String(t.coin ?? t.symbol ?? ''), address: String(t.address) as Address, decimals: Number(t.decimals),
        payment_protocol: String(t.payment_protocol),
      })),
    }];
  }
  return Object.values(o).flatMap(networksIn);
}

/** Asks for the same payment again and again; it never creates a second order. */
async function follow({ hsp, terms, flowId, pollMs, giveUpMs, onStep }: {
  hsp: HspClient; terms: Terms; flowId: string; pollMs: number; giveUpMs: number; onStep: (step: Step) => void;
}) {
  const statuses: string[] = [];
  const started = Date.now();
  for (;;) {
    const answer = await hsp.call<Query>('query_payment', { flow_id: flowId, expected_merchant_name: terms.merchantName });
    const status = answer.status ?? answer.payment.status ?? 'unknown';
    if (statuses.at(-1) !== status) {
      statuses.push(status);
      onStep({ name: 'query_payment', detail: { status, tx_signature: answer.payment.tx_signature, attribution_verified: answer.attribution_verified } });
    }
    if (status === 'payment-failed') throw new HspError('payment-failed', answer.payment.status_reason || 'the payment failed');
    if (status === 'payment-finalized') {
      if (!answer.attribution_verified) throw new HspError('attribution', 'the payment is not attributed to this team');
      return {
        status, statuses, attributionVerified: answer.attribution_verified, network: answer.payment.network,
        txHash: answer.payment.tx_signature as Hex,
      };
    }
    if (Date.now() - started > giveUpMs) {
      throw new HspError('pending', `pending confirmation: keep querying flow_id ${flowId}`);
    }
    await sleep(pollMs);
  }
}

export function cartFor(terms: Terms, network: { network: string; chain_id: number }, coin: { coin: string; address: Address }): CartContents {
  const sum = terms.items.reduce((total, item) => total + item.amount, 0n);
  if (sum !== terms.total) throw new Error('the items do not add up to the total');
  const money = (amount: bigint) => ({ currency: 'USD', value: showUsd(amount) });
  return {
    id: terms.reference,
    user_cart_confirmation_required: true,
    cart_expiry: terms.expires.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    merchant_name: terms.merchantName,
    payment_request: {
      method_data: [{
        supported_methods: X402,
        data: {
          x402Version: 2, network: network.network, chain_id: network.chain_id, contract_address: coin.address,
          pay_to: terms.payTo, coin: coin.coin,
        },
      }],
      details: {
        id: `${terms.reference}-PAY`,
        display_items: terms.items.map(item => ({ label: item.label, amount: money(item.amount) })),
        total: { label: 'Net of the market day', amount: money(terms.total) },
      },
    },
  };
}

/** The order HSP holds must still be the one we asked for, with nothing added that changes what is paid, or to whom. */
export function checkCart(held: CartContents, sent: CartContents, terms: Terms): void {
  const refuse = (why: string): never => { throw new HspError('unsafe-to-sign', why); };
  const request = held.payment_request;
  if (held.id !== terms.reference || request.details.id !== `${terms.reference}-PAY`) refuse('HSP holds another order');
  if (held.merchant_name !== terms.merchantName) refuse('the order is for another team');
  if (request.details.total.amount.currency !== 'USD' || usdUnits(request.details.total.amount.value) !== terms.total) refuse('the order total was changed');
  if (request.details.modifiers?.length) refuse('something was added to the order');
  const items = (cart: CartContents) => canonicalJson((cart.payment_request.details.display_items ?? [])
    .map(({ label, amount }) => [label, amount.currency, usdUnits(amount.value)]));
  if (items(held) !== items(sent)) refuse('the items of the order were changed');
  if (!request.method_data.length || request.method_data.some(m => !sameAddress(m.data.pay_to ?? '', terms.payTo))) refuse('the order pays another address');
  const [asked] = sent.payment_request.method_data;
  if (request.method_data.some(m => m.data.chain_id !== asked.data.chain_id || !sameAddress(m.data.contract_address, asked.data.contract_address))) {
    refuse('the order is for another chain or token');
  }
}

const usdUnits = (value: string) => {
  const [whole, part = ''] = value.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(part.padEnd(6, '0').slice(0, 6));
};

const AUTHORIZATION = [
  { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
];

/** What you see is what you sign: the typed data must say exactly what the owner will be shown. */
export function checkPrepared(prepared: Prepared, expected: {
  terms: Terms; wallet: Address; token: Address; chainId: number; contents: CartContents; gasFeeAdvanced: boolean; now: number;
}): void {
  const { terms, wallet, token, chainId, contents, gasFeeAdvanced, now } = expected;
  const refuse = (why: string): never => { throw new HspError('unsafe-to-sign', why); };
  const { domain, types, message, primaryType } = prepared.eip712;
  const is = (a: unknown, b: string) => typeof a === 'string' && isAddress(a, { strict: false }) && sameAddress(a, b);
  const only = (o: object, names: readonly string[]) => Object.keys(o).every(key => names.includes(key));
  if (primaryType !== 'TransferWithAuthorization') refuse(`unexpected ${primaryType}`);
  if (!only(types, ['TransferWithAuthorization', 'EIP712Domain']) || canonicalJson(types.TransferWithAuthorization) !== canonicalJson(AUTHORIZATION)
    || !only(message, AUTHORIZATION.map(field => field.name)) || !only(domain, ['name', 'version', 'chainId', 'verifyingContract'])) {
    refuse('the data to sign is not a plain EIP-3009 authorization');
  }
  if (Number(domain.chainId) !== chainId || !is(domain.verifyingContract, token)) refuse('the domain is another chain or token');
  if (!is(prepared.pay_to, terms.payTo) || !is(message.to, terms.payTo)) refuse('the money would go to another address');
  if (!is(prepared.payer, wallet) || !is(message.from, wallet)) refuse('the payer is another address');
  if (String(message.value) !== prepared.token_total_raw) refuse('the signed amount is not the shown amount');
  const raw = BigInt(prepared.token_total_raw);
  const fee = gasFeeAdvanced ? 0n : terms.maxFee ?? 0n;
  if (raw < terms.total || raw > terms.total + fee) refuse('the amount is not the agreed net');
  const seconds = BigInt(Math.floor(now / 1000));
  if (BigInt(String(message.validAfter)) > seconds) refuse('the authorization would not be valid yet');
  if (BigInt(String(message.validBefore)) > seconds + 86_400n) refuse('the authorization would stay valid for more than a day');
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(message.nonce))) refuse('the nonce is malformed');
  if (prepared.cart_hash !== sha256Canonical(contents)) refuse('cart_hash does not belong to the order');
}

/** A fresh order id. Order ids are used once; a retry after an expired cart gets a new one. */
export const newReference = (day: bigint, debtor: string) =>
  `PUMASI-DAY${day}-${debtor.slice(2, 8).toUpperCase()}-${randomUUID().slice(0, 8)}`;
