/** A small MCP client (Streamable HTTP) for HSP Agentic Payment.
 *
 * The same client talks to HashKey's QA server and to the local gateway of this repository. It follows the
 * "HSP Agentic Payment: Setup and Execution Guide" (revision 2026-10-30): connect, list the tools, stop if one of
 * the eight is missing, and look at the live input schemas before calling anything. */

export const HSP_QA_URL = 'https://mcp-qa.hashkeymerchant.com/';
export const HSP_TOOLS = [
  'get_chain_config', 'create_order', 'get_order', 'prepare_payment', 'finalize_payment', 'estimate_fee',
  'submit_payment', 'query_payment',
] as const;
export type HspTool = (typeof HSP_TOOLS)[number];

type JsonSchema = { type?: string; properties?: Record<string, unknown>; required?: string[] };
export type ToolInfo = { name: string; description?: string; inputSchema?: JsonSchema };

export class HspError extends Error {
  readonly code: number | string;
  readonly detail: unknown;

  constructor(code: number | string, message: string, detail?: unknown) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

/** Other spellings a live schema might use. The guide names the meaning, the schema names the parameter. */
const ALIASES: Record<string, string[]> = {
  payer: ['payer', 'payer_address', 'from', 'wallet_address', 'address'],
  protocol: ['protocol', 'payment_protocol'],
  pay_to: ['pay_to', 'payTo', 'recipient', 'to_pay_address'],
  merchant_name: ['merchant_name', 'merchantName'],
  expected_merchant_name: ['expected_merchant_name', 'merchant_name'],
  payment_mandate_json: ['payment_mandate_json', 'payment_mandate'],
};

export class HspClient {
  readonly url: string;
  readonly tools = new Map<string, ToolInfo>();
  serverName = '';
  private session: string | undefined;
  private protocolVersion = '2025-06-18';
  private id = 0;
  private readonly transport: typeof fetch;

  constructor({ url, fetch: transport = globalThis.fetch }: { url: string; fetch?: typeof fetch }) {
    this.url = url;
    this.transport = transport;
  }

  async connect(): Promise<ToolInfo[]> {
    const hello = await this.rpc('initialize', {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: { name: 'pumasi-payment-agent', version: '0.1.0' },
    }) as { protocolVersion?: string; serverInfo?: { name?: string } };
    this.protocolVersion = hello.protocolVersion ?? this.protocolVersion;
    this.serverName = hello.serverInfo?.name ?? 'HSP';
    await this.notify('notifications/initialized');
    let cursor: string | undefined;
    do {
      const page = await this.rpc('tools/list', cursor ? { cursor } : {}) as { tools: ToolInfo[]; nextCursor?: string };
      for (const tool of page.tools) this.tools.set(tool.name, tool);
      cursor = page.nextCursor;
    } while (cursor);
    const missing = HSP_TOOLS.filter(name => !this.find(name));
    if (missing.length) throw new HspError('missing-tools', `the server does not offer ${missing.join(', ')}; payment stops here`);
    return [...this.tools.values()];
  }

  /** Clients may prefix tool names, so the end of the name decides. */
  private find(name: string): ToolInfo | undefined {
    return this.tools.get(name) ?? [...this.tools.values()].find(tool => tool.name.endsWith(`_${name}`) || tool.name.endsWith(`/${name}`));
  }

  /** Calls a tool with our names for things, spelled the way the live schema wants them. */
  async call<T = Record<string, unknown>>(tool: HspTool, values: Record<string, unknown> = {}): Promise<T> {
    const info = this.find(tool);
    if (!info) throw new HspError('missing-tools', `the server does not offer ${tool}`);
    const result = await this.rpc('tools/call', { name: info.name, arguments: spell(info, values) }) as {
      isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[];
    };
    const body = result.structuredContent ?? parseText(result.content?.find(part => part.type === 'text')?.text ?? '');
    const envelope = body as { code?: number; msg?: string; data?: unknown } | null;
    if (result.isError || (typeof envelope?.code === 'number' && envelope.code !== 0)) {
      throw new HspError(envelope?.code ?? 'tool-error', envelope?.msg ?? String(body), body);
    }
    const unwrapped = typeof envelope?.code === 'number' && envelope.data !== undefined ? envelope.data : body;
    return unwrapped as T;
  }

  private async rpc(method: string, params: unknown): Promise<unknown> {
    const id = ++this.id;
    const response = await this.post({ jsonrpc: '2.0', id, method, params });
    if (response.status === 403) {
      throw new HspError(403, 'the server refused this network. HSP QA needs your public IP address on its allowlist first.');
    }
    if (!response.ok) throw new HspError(response.status, `HTTP ${response.status} from ${new URL(this.url).host}`);
    this.session = response.headers.get('mcp-session-id') ?? this.session;
    const message = await readMessage(response, id);
    if (message.error) throw new HspError(message.error.code, message.error.message, message.error.data);
    return message.result;
  }

  private async notify(method: string): Promise<void> {
    const response = await this.post({ jsonrpc: '2.0', method });
    await response.body?.cancel();
  }

  private post(body: unknown): Promise<Response> {
    const transport = this.transport;
    return transport(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.session && { 'mcp-session-id': this.session }),
        ...(this.id > 1 && { 'mcp-protocol-version': this.protocolVersion }),
      },
      body: JSON.stringify(body),
    });
  }
}

function spell(info: ToolInfo, values: Record<string, unknown>): Record<string, unknown> {
  const properties = info.inputSchema?.properties;
  if (!properties) return values;
  const args: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const known = [name, ...(ALIASES[name] ?? [])].find(candidate => candidate in properties);
    if (!known) throw new HspError('schema', `${info.name} has no parameter for ${name}; its parameters are ${Object.keys(properties).join(', ')}`);
    args[known] = value;
  }
  const unfilled = (info.inputSchema?.required ?? []).filter(name => !(name in args));
  if (unfilled.length) throw new HspError('schema', `${info.name} also needs ${unfilled.join(', ')}`);
  return args;
}

type RpcMessage = { id?: number; result?: unknown; error?: { code: number; message: string; data?: unknown } };

/** The answer is plain JSON or a stream of server-sent events; in a stream we wait for our own id. */
async function readMessage(response: Response, id: number): Promise<RpcMessage> {
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('text/event-stream')) return await response.json() as RpcMessage;
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    buffer += value ?? '';
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = done ? '' : events.pop()!;
    for (const event of events) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const message = JSON.parse(data) as RpcMessage;
      if (message.id === id) {
        await reader.cancel();
        return message;
      }
    }
    if (done) throw new HspError('no-answer', 'the stream ended without an answer');
  }
}

function parseText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
