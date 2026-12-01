/** A local stand-in for HSP QA.
 *
 * HSP QA only answers allowlisted networks, so this server plays its part on the local chain: the same eight MCP
 * tools, the same order of steps and the same checks that the guide and the HashKey Merchant documentation describe
 * (cart mandate validation, canonical JSON and cart_hash, EIP-712 authorization, five-minute quotes, the status
 * machine, attribution by merchant_name). It is not HashKey's code and where the documentation is silent it makes
 * its own choice; docs/HSP.md lists those places. Payments are real transactions on the local chain. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { sha256, stringToBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount, sign, type LocalAccount } from 'viem/accounts';
import { hashTypedData, isAddress, parseSignature, recoverAddress } from 'viem';
import { canonicalJson, sha256Canonical } from '../core/canonical.ts';
import { USDC_ABI, type Chain } from '../chain/ledger.ts';

export type PaymentStatus =
  | 'payment-required' | 'payment-submitted' | 'payment-verified' | 'payment-processing' | 'payment-included'
  | 'payment-safe' | 'payment-finalized' | 'payment-failed';

const X402 = 'https://www.x402.org/';
export const QUOTE_SECONDS = 300;

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

class GatewayError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

type Amount = { currency: string; value: string };
type Item = { label: string; amount: Amount };
type MethodData = {
  supported_methods: string;
  data: { x402Version: number; network: string; chain_id: number; contract_address: string; pay_to?: string; coin: string };
};
export type CartContents = {
  id: string;
  user_cart_confirmation_required?: boolean;
  cart_expiry: string;
  merchant_name?: string;
  payment_request: {
    method_data: MethodData[];
    details: {
      id: string;
      display_items?: Item[];
      total: Item;
      modifiers?: {
        supported_methods: string;
        data?: { method_data_indexes?: number[] };
        additional_display_items: Item[];
        total?: Item;
      }[];
    };
  };
};

type Prepared = { payload: Record<string, unknown>; mandate: Record<string, unknown>; message: Authorization; expires: number };
type Authorization = { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex };
type Flow = {
  flowId: string;
  paymentRequestId: string;
  merchantName: string;
  payTo: Address;
  contents: CartContents;
  merchantAuthorization: string;
  cartHash: string;
  status: PaymentStatus;
  statusReason: string;
  history: { status: PaymentStatus; at: string }[];
  prepared?: Prepared;
  payer?: Address;
  txHash: Hex | '';
  createdAt: string;
};

export type LocalGateway = { url: string; server: Server; flows: Map<string, Flow>; close: () => Promise<void> };

export type GatewayOptions = {
  chain: Chain;
  token: Address;
  /** Pays the gas, as HSP does when gas_fee_advanced is true. */
  executor: LocalAccount;
  /** Signs the JWTs. On QA this is HSP's App Key and Secret, which participants never see. */
  appKey: Hex;
  port: number;
  network?: string;
  /** Blocks until payment-finalized; payment-safe comes at half of them. */
  finalityBlocks?: number;
  pollMs?: number;
  /** Lets tests move the clock. */
  now?: () => number;
};

export async function startGateway(options: GatewayOptions): Promise<LocalGateway> {
  const gateway = new Gateway(options);
  const server = createServer((req, res) => void gateway.handle(req, res));
  await new Promise<void>((ok, no) => {
    server.once('error', no);
    server.listen(options.port, '127.0.0.1', ok);
  });
  return {
    url: `http://127.0.0.1:${options.port}/`,
    server,
    flows: gateway.flows,
    close: () => new Promise(done => {
      gateway.stopped = true;
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

const text = (description: string) => ({ type: 'string', description });
const TOOLS = [
  { name: 'get_chain_config', description: 'Supported networks, tokens and payment protocols.', properties: {}, required: [] },
  {
    name: 'create_order', description: 'Creates a payment order from a cart mandate.',
    properties: {
      merchant_name: text('Team name confirmed by the user'),
      pay_to: text('Recipient EVM address confirmed by the user'),
      cart_mandate: { type: 'object', description: 'Cart mandate with contents; do not provide merchant_authorization' },
    },
    required: ['merchant_name', 'pay_to', 'cart_mandate'],
  },
  { name: 'get_order', description: 'Reads an order.', properties: { flow_id: text('Flow id') }, required: ['flow_id'] },
  { name: 'estimate_fee', description: 'Network fee treatment of an order.', properties: { flow_id: text('Flow id') }, required: ['flow_id'] },
  {
    name: 'prepare_payment', description: 'Locks a quote and returns the EIP-712 data to sign.',
    properties: { flow_id: text('Flow id'), payer: text('Payer address'), protocol: { type: 'string', enum: ['eip3009', 'permit2'] } },
    required: ['flow_id', 'payer', 'protocol'],
  },
  {
    name: 'finalize_payment', description: 'Inserts the signature and returns the payment mandate.',
    properties: {
      signature: text('65-byte EIP-712 signature'),
      payment_payload: { type: 'object', description: 'Unchanged from prepare_payment' },
      payment_mandate_contents: { type: 'object', description: 'Unchanged from prepare_payment' },
      cart_hash: text('Unchanged from prepare_payment'),
    },
    required: ['signature', 'payment_payload', 'payment_mandate_contents', 'cart_hash'],
  },
  {
    name: 'submit_payment', description: 'Submits the payment mandate for execution.',
    properties: { payment_mandate_json: text('Unchanged from finalize_payment') }, required: ['payment_mandate_json'],
  },
  {
    name: 'query_payment', description: 'Status of a payment.',
    properties: {
      flow_id: text('Flow id'), payment_request_id: text('Payment request id'),
      expected_merchant_name: text('Same team name as in create_order'),
    },
    required: ['expected_merchant_name'],
  },
] as const;

class Gateway {
  readonly flows = new Map<string, Flow>();
  stopped = false;
  private sending: Promise<unknown> = Promise.resolve();
  private readonly o: Required<GatewayOptions>;
  private readonly signer: LocalAccount;
  private readonly cartIds = new Set<string>();
  private readonly sessions = new Set<string>();

  constructor(options: GatewayOptions) {
    this.o = { network: 'local', finalityBlocks: 6, pollMs: 400, now: () => Date.now(), ...options };
    this.signer = privateKeyToAccount(options.appKey);
  }

  // ---------------------------------------------------------------- HTTP and MCP
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    try {
      // Payment agents are programs. A web page that finds this port has no business here.
      const { host, origin } = req.headers;
      if (origin !== undefined || ![`127.0.0.1:${this.o.port}`, `localhost:${this.o.port}`].includes(host ?? '')) {
        return reply(403, { error: 'not for web pages' });
      }
      if (req.method === 'GET' && req.url === '/health') return reply(200, { status: 'ok' });
      if (req.method !== 'POST') return reply(405, { error: 'POST only' });
      const message = JSON.parse(await readBody(req)) as { id?: number; method: string; params?: Record<string, unknown> };
      if (message.id === undefined) return reply(202, undefined);
      if (message.method === 'initialize') {
        const session = randomUUID();
        this.sessions.add(session);
        return reply(200, {
          jsonrpc: '2.0', id: message.id,
          result: {
            protocolVersion: '2025-06-18', capabilities: { tools: {} },
            serverInfo: { name: 'Local HSP gateway (not HashKey)', version: '0.1.0' },
          },
        }, { 'mcp-session-id': session });
      }
      if (!this.sessions.has(String(req.headers['mcp-session-id']))) return reply(404, { error: 'unknown session' });
      const result = await this.method(message.method, message.params ?? {});
      reply(200, result === undefined
        ? { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `no method ${message.method}` } }
        : { jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String((error as Error).message) } });
    }
  }

  private async method(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'ping') return {};
    if (method === 'tools/list') {
      return { tools: TOOLS.map(({ properties, required, ...tool }) => ({ ...tool, inputSchema: { type: 'object', properties, required } })) };
    }
    if (method !== 'tools/call') return undefined;
    const name = String(params.name);
    const tool = TOOLS.find(t => t.name === name);
    try {
      if (!tool) throw new GatewayError(10003, `no tool ${name}`);
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      for (const key of tool.required) {
        if (args[key] === undefined) throw new GatewayError(10001, `${name} needs ${key}`);
      }
      for (const key of Object.keys(args)) {
        if (!(key in tool.properties)) throw new GatewayError(10001, `${name} has no parameter ${key}`);
      }
      const data = await this.tool(name, args);
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      const code = error instanceof GatewayError ? error.code : 10005;
      const body = { code, msg: (error as Error).message };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body };
    }
  }

  private async tool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (name) {
      case 'get_chain_config': return this.chainConfig();
      case 'create_order': return this.createOrder(args);
      case 'get_order': return this.getOrder(this.flow(args.flow_id));
      case 'estimate_fee': return this.estimateFee(this.flow(args.flow_id));
      case 'prepare_payment': return this.prepare(args);
      case 'finalize_payment': return this.finalize(args);
      case 'submit_payment': return this.submit(args);
      default: return this.query(args);
    }
  }

  // ---------------------------------------------------------------- tools
  private chainConfig() {
    return {
      networks: [{
        network: this.o.network,
        chain_id: this.o.chain.chainId,
        tokens: [{ coin: 'USDC', address: this.o.token, decimals: 6, payment_protocol: 'eip3009' }],
      }],
    };
  }

  private async createOrder(args: Record<string, unknown>) {
    const merchantName = String(args.merchant_name).trim();
    if (!merchantName || merchantName.length > 64) throw new GatewayError(10001, 'merchant_name is empty or too long');
    const payTo = String(args.pay_to);
    if (!isAddress(payTo, { strict: false }) || payTo.length !== 42) throw new GatewayError(10001, 'pay_to must be a 42-character 0x address');
    const mandate = args.cart_mandate as { contents?: CartContents; merchant_authorization?: string };
    if (mandate?.merchant_authorization !== undefined) throw new GatewayError(10001, 'do not provide merchant_authorization');
    const given = mandate?.contents;
    if (!given) throw new GatewayError(10001, 'cart_mandate.contents is missing');
    this.checkCart(given);

    const details = given.payment_request.details;
    if (this.cartIds.has(given.id)) throw new GatewayError(40001, 'this cart mandate was already used');
    if ([...this.flows.values()].some(f => f.paymentRequestId === details.id)) throw new GatewayError(10004, 'duplicate payment_request_id');

    // The separately supplied recipient and name win over whatever the cart says.
    const contents: CartContents = {
      ...given,
      merchant_name: merchantName,
      payment_request: {
        ...given.payment_request,
        method_data: given.payment_request.method_data.map(m => ({ ...m, data: { ...m.data, pay_to: payTo } })),
      },
    };
    const cartHash = sha256Canonical(contents);
    const flow: Flow = {
      flowId: randomUUID(), paymentRequestId: details.id, merchantName, payTo: payTo as Address, contents, cartHash,
      merchantAuthorization: await this.jwt({ sub: merchantName, cart_hash: cartHash }),
      status: 'payment-required', statusReason: '', history: [], txHash: '', createdAt: this.iso(),
    };
    this.mark(flow, 'payment-required');
    this.cartIds.add(given.id);
    this.flows.set(flow.flowId, flow);
    return {
      flow_id: flow.flowId,
      payment_request_id: flow.paymentRequestId,
      payment_url: `http://127.0.0.1:${this.o.port}/flow/${flow.flowId}`,
      multi_pay: false,
    };
  }

  private checkCart(contents: CartContents) {
    const bad = (message: string): never => { throw new GatewayError(10001, message); };
    if (!contents.id) bad('contents.id is missing');
    const expiry = Date.parse(contents.cart_expiry);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(contents.cart_expiry ?? '') || Number.isNaN(expiry)) {
      bad('cart_expiry must be RFC 3339');
    }
    if (expiry <= this.o.now()) throw new GatewayError(40001, 'the cart mandate has expired');
    const { method_data: methods, details } = contents.payment_request ?? {};
    if (!Array.isArray(methods) || !methods.length) bad('method_data is empty');
    for (const method of methods) {
      if (!isX402(method.supported_methods)) bad(`supported_methods must be ${X402}`);
      const d = method.data;
      if (d?.x402Version !== 2) bad('x402Version must be 2');
      if (d.network !== this.o.network || d.chain_id !== this.o.chain.chainId) bad('network or chain_id is not supported');
      if (d.contract_address?.toLowerCase() !== this.o.token.toLowerCase() || d.coin !== 'USDC') bad('token is not supported');
    }
    if (!details?.id) bad('details.id is missing');
    const total = usdValue(details.total?.amount, bad);
    if (total <= 0n) bad('the total must be greater than 0');
    if (details.display_items?.length) {
      const sum = details.display_items.reduce((s, item) => s + usdValue(item.amount, bad), 0n);
      if (sum !== total) bad('display_items do not add up to the total');
    }
    const matched = new Set<number>();
    for (const modifier of details.modifiers ?? []) {
      if (!isX402(modifier.supported_methods)) bad(`supported_methods must be ${X402}`);
      if (!modifier.additional_display_items?.length) bad('additional_display_items must not be empty');
      const indexes = modifier.data?.method_data_indexes ?? methods.map((_, i) => i);
      if (!indexes.length) bad('method_data_indexes must not be empty');
      for (const index of indexes) {
        if (!Number.isInteger(index) || index < 0 || index >= methods.length || matched.has(index)) bad('method_data_indexes are invalid');
        matched.add(index);
      }
      if (modifier.total) {
        const extra = modifier.additional_display_items.reduce((s, item) => s + usdValue(item.amount, bad), 0n);
        const due = usdValue(modifier.total.amount, bad);
        if (due <= 0n || due !== total + extra) bad('modifier.total is wrong');
      }
    }
  }

  /** Effective total: the matching modifier's total, or the root total. */
  private total(flow: Flow): bigint {
    const { details, method_data: methods } = flow.contents.payment_request;
    const never = (message: string): never => { throw new GatewayError(10001, message); };
    const modifier = details.modifiers?.find(m => (m.data?.method_data_indexes ?? methods.map((_, i) => i)).includes(0));
    return usdValue((modifier?.total ?? details.total).amount, never);
  }

  private getOrder(flow: Flow) {
    return {
      flow_id: flow.flowId,
      payment_request_id: flow.paymentRequestId,
      merchant_name: flow.merchantName,
      pay_to: flow.payTo,
      status: flow.status,
      gas_fee_advanced: true,
      cart_hash: flow.cartHash,
      usd_amount: showUnits(this.total(flow)),
      cart_mandate: { contents: flow.contents, merchant_authorization: flow.merchantAuthorization },
    };
  }

  private estimateFee(flow: Flow) {
    return { flow_id: flow.flowId, gas_fee_advanced: true, gas_fee: '0', currency: 'USD', token_usd: showUnits(this.total(flow)) };
  }

  private prepare(args: Record<string, unknown>) {
    const flow = this.flow(args.flow_id);
    const payer = String(args.payer) as Address;
    if (!isAddress(payer, { strict: false })) throw new GatewayError(10001, 'payer is not an address');
    if (args.protocol !== 'eip3009') throw new GatewayError(10001, 'this token uses the eip3009 protocol');
    if (flow.status !== 'payment-required') throw new GatewayError(40001, `the order is already ${flow.status}`);
    if (Date.parse(flow.contents.cart_expiry) <= this.o.now()) throw new GatewayError(40001, 'the cart mandate has expired');
    const value = this.total(flow);
    const expires = this.o.now() + QUOTE_SECONDS * 1000;
    const message: Authorization = {
      from: payer,
      to: flow.payTo,
      value: value.toString(),
      validAfter: '0',
      validBefore: String(Math.floor(expires / 1000) + 3600),
      nonce: `0x${randomBytes(32).toString('hex')}`,
    };
    const payload = {
      x402Version: 2,
      scheme: 'exact',
      network: this.o.network,
      payload: { signature: '', authorization: message },
    };
    const mandate = {
      payment_mandate_id: flow.paymentRequestId,
      payment_details_id: flow.paymentRequestId,
      payment_details_total: { currency: 'USD', value: showUnits(value) },
      merchant_agent: flow.merchantName,
      flow_id: flow.flowId,
      timestamp: this.iso(),
    };
    flow.payer = payer;
    flow.prepared = { payload, mandate, message, expires };
    return {
      eip712: { domain: this.tokenDomain(), types: AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message },
      cart_hash: flow.cartHash,
      token_total_raw: value.toString(),
      quote_expires_at: new Date(expires).toISOString(),
      pay_to: flow.payTo,
      payer,
      payment_request_id: flow.paymentRequestId,
      payment_payload: payload,
      payment_mandate_contents: mandate,
    };
  }

  private async finalize(args: Record<string, unknown>) {
    const mandate = args.payment_mandate_contents as { flow_id?: string };
    const flow = this.flow(mandate?.flow_id);
    const prepared = flow.prepared;
    if (!prepared) throw new GatewayError(10001, 'call prepare_payment first');
    if (canonicalJson(args.payment_payload) !== canonicalJson(prepared.payload)) throw new GatewayError(10001, 'payment_payload was changed');
    if (canonicalJson(mandate) !== canonicalJson(prepared.mandate)) throw new GatewayError(10001, 'payment_mandate_contents were changed');
    if (args.cart_hash !== flow.cartHash) throw new GatewayError(10001, 'cart_hash was changed');
    const signature = String(args.signature);
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new GatewayError(10001, 'the signature must be 65 bytes and begin with 0x');
    const payload = { ...prepared.payload, payload: { ...(prepared.payload.payload as object), signature } };
    const paymentHash = sha256Canonical(payload);
    return {
      payment_hash: paymentHash,
      payment_mandate_json: JSON.stringify({
        payment_mandate_contents: { ...prepared.mandate, payment_response: { method_name: X402, details: payload } },
        user_authorization: await this.jwt({ sub: flow.payer, cart_hash: flow.cartHash, payment_hash: paymentHash }),
      }),
    };
  }

  private async submit(args: Record<string, unknown>) {
    let mandate: {
      payment_mandate_contents: { flow_id: string; payment_response: { details: { payload: { signature: Hex; authorization: Authorization } } } };
      user_authorization: string;
    };
    try {
      mandate = JSON.parse(String(args.payment_mandate_json));
    } catch {
      throw new GatewayError(10001, 'payment_mandate_json is not JSON');
    }
    const flow = this.flow(mandate.payment_mandate_contents?.flow_id);
    if (flow.status !== 'payment-required') {
      // The guide: never resubmit blindly. A repeated submission reports the existing payment.
      return { status: flow.status, flow_id: flow.flowId, payment_request_id: flow.paymentRequestId };
    }
    const prepared = flow.prepared;
    if (!prepared) throw new GatewayError(10001, 'call prepare_payment first');
    if (this.o.now() > prepared.expires) throw new GatewayError(30043, 'the quote has expired, call prepare_payment again');
    const details = mandate.payment_mandate_contents.payment_response.details;
    const claims = await this.readJwt(mandate.user_authorization);
    if (claims?.payment_hash !== sha256Canonical(details) || claims.cart_hash !== flow.cartHash) {
      throw new GatewayError(10002, 'user_authorization does not belong to this payment');
    }
    const { authorization, signature } = details.payload;
    if (canonicalJson(authorization) !== canonicalJson(prepared.message)) throw new GatewayError(10001, 'the authorization was changed');
    const hash = hashTypedData({
      domain: this.tokenDomain(), types: AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message: toMessage(authorization),
    });
    const signer = await recoverAddress({ hash, signature }).catch(() => undefined);
    if (signer?.toLowerCase() !== flow.payer!.toLowerCase()) throw new GatewayError(10002, 'the payer did not sign this authorization');
    this.mark(flow, 'payment-submitted');
    void this.execute(flow, authorization, signature);
    return { status: flow.status, flow_id: flow.flowId, payment_request_id: flow.paymentRequestId };
  }

  private query(args: Record<string, unknown>) {
    if ((args.flow_id === undefined) === (args.payment_request_id === undefined)) throw new GatewayError(10001, 'give flow_id or payment_request_id');
    const flow = args.flow_id !== undefined
      ? this.flow(args.flow_id) : [...this.flows.values()].find(f => f.paymentRequestId === args.payment_request_id);
    if (!flow) throw new GatewayError(10003, 'no such payment');
    return {
      status: flow.status,
      attribution_verified: flow.merchantName === args.expected_merchant_name,
      payment: {
        flow_id: flow.flowId,
        payment_request_id: flow.paymentRequestId,
        status: flow.status,
        status_reason: flow.statusReason,
        network: this.o.network,
        chain: `eip155:${this.o.chain.chainId}`,
        extra_protocol: 'eip3009',
        token: 'USDC',
        token_address: this.o.token,
        order_amount: showUnits(this.total(flow)),
        pay_amount: showUnits(this.total(flow)),
        gas_fee_advanced: true,
        payer_address: flow.payer ?? '',
        to_pay_address: flow.payTo,
        tx_signature: flow.txHash,
        created_at: flow.createdAt,
        history: flow.history,
      },
    };
  }

  // ---------------------------------------------------------------- execution on the local chain
  private async execute(flow: Flow, authorization: Authorization, signature: Hex): Promise<void> {
    const { chain, token, executor, finalityBlocks, pollMs } = this.o;
    const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
    try {
      await wait(pollMs);
      this.mark(flow, 'payment-verified');
      const { r, s, v, yParity } = parseSignature(signature);
      await wait(pollMs);
      const { request } = await chain.reader.simulateContract({
        account: executor, address: token, abi: USDC_ABI, functionName: 'transferWithAuthorization',
        args: [
          authorization.from, authorization.to, BigInt(authorization.value), BigInt(authorization.validAfter),
          BigInt(authorization.validBefore), authorization.nonce, Number(v ?? BigInt(27 + yParity)), r, s,
        ],
      });
      this.mark(flow, 'payment-processing');
      // One executor account pays for every flow: its transactions go out one after another, or two would take the same nonce.
      const sent = this.sending.then(() => chain.writer(executor).writeContract(request));
      this.sending = sent.catch(() => {});
      flow.txHash = await sent;
      const receipt = await chain.reader.waitForTransactionReceipt({ hash: flow.txHash });
      if (receipt.status !== 'success') throw new Error('the transaction was reverted');
      this.mark(flow, 'payment-included');
      for (;;) {
        if (this.stopped) return;
        const confirmations = Number((await chain.reader.getBlockNumber({ cacheTime: 0 })) - receipt.blockNumber);
        if (flow.status === 'payment-included' && confirmations >= Math.ceil(finalityBlocks / 2)) this.mark(flow, 'payment-safe');
        if (confirmations >= finalityBlocks) return this.mark(flow, 'payment-finalized');
        await wait(pollMs);
      }
    } catch (error) {
      flow.statusReason = (error as { shortMessage?: string }).shortMessage ?? (error as Error).message;
      if (!this.stopped) this.mark(flow, 'payment-failed');
    }
  }

  // ---------------------------------------------------------------- helpers
  private flow(id: unknown): Flow {
    const flow = this.flows.get(String(id));
    if (!flow) throw new GatewayError(10003, 'no such flow');
    return flow;
  }

  private mark(flow: Flow, status: PaymentStatus) {
    flow.status = status;
    flow.history.push({ status, at: this.iso() });
  }

  private tokenDomain() {
    return { name: 'USDC', version: '2', chainId: this.o.chain.chainId, verifyingContract: this.o.token };
  }

  private iso = () => new Date(this.o.now()).toISOString();

  /** ES256K, as the merchant documentation describes it. */
  private async jwt(claims: Record<string, unknown>): Promise<string> {
    const iat = Math.floor(this.o.now() / 1000);
    const body = `${base64url({ alg: 'ES256K', typ: 'JWT' })}.${base64url({
      iss: this.signer.address, aud: 'hsp-local', iat, exp: iat + 3600, jti: randomUUID(), ...claims,
    })}`;
    const { r, s } = parseSignature(await sign({ hash: sha256(stringToBytes(body)), privateKey: this.o.appKey, to: 'hex' }));
    return `${body}.${Buffer.from(`${r.slice(2)}${s.slice(2)}`, 'hex').toString('base64url')}`;
  }

  private async readJwt(token: string): Promise<Record<string, unknown> | undefined> {
    const [head, body, sig] = String(token).split('.');
    const raw = Buffer.from(sig ?? '', 'base64url').toString('hex');
    if (raw.length !== 128) return undefined;
    const hash = sha256(stringToBytes(`${head}.${body}`));
    for (const v of ['1b', '1c']) {
      const at = await recoverAddress({ hash, signature: `0x${raw}${v}` }).catch(() => undefined);
      if (at === this.signer.address) return JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
    }
    return undefined;
  }
}

const isX402 = (value: unknown) => typeof value === 'string' && value.trim().replace(/\/$/, '') === X402.replace(/\/$/, '');
const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const toMessage = (a: Authorization) => ({
  ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore),
});

/** A USD amount as six-decimal units. 10.0 and 10.00 are the same value. */
function usdValue(amount: Amount | undefined, bad: (message: string) => never): bigint {
  if (amount?.currency !== 'USD') bad('currency must be USD');
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(amount!.value));
  if (!match) bad('value must be a decimal string');
  return BigInt(match![1]) * 1_000_000n + BigInt((match![2] ?? '').padEnd(6, '0'));
}

const showUnits = (units: bigint) => {
  const cents = (units % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${units / 1_000_000n}.${cents}`;
};

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error('request too large');
  }
  return body;
}
