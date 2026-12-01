import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheatKind, Village } from '../village/village.ts';

const WEB = fileURLToPath(new URL('../../web', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon',
};
const CHEATS: CheatKind[] = ['drop', 'inflate', 'redirect', 'overissue', 'silent', 'recipient', 'default'];

/** Serves the page and a small JSON API, on this machine only. */
export async function serve(village: Village, port: number, day: { jobs: number; seed: number }): Promise<Server> {
  const server = createServer((req, res) => {
    handle(village, day, req, res).catch(error => send(res, 400, { error: (error as Error).message }));
  });
  await new Promise<void>((ok, no) => {
    server.once('error', no);
    server.listen(port, '127.0.0.1', ok);
  });
  return server;
}

async function handle(village: Village, day: { jobs: number; seed: number }, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return send(res, 403, { error: 'local use only' });
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (path === '/api/state') return send(res, 200, await village.state());
    if (path === '/api/events') return events(village, req, res);
    const book = /^\/api\/agents\/([a-z]+)\/book$/.exec(path);
    if (book) return send(res, 200, await village.book(book[1]));
    if (path.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    return file(path === '/' ? '/index.html' : path, res);
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
  // Other sites open in the same browser must not press our buttons.
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: 'wrong origin' });
  if (!req.headers['content-type']?.startsWith('application/json')) return send(res, 415, { error: 'JSON only' });
  const body = await json(req);
  const bill = /^\/api\/bills\/([a-z]+)\/(pay|answer)$/.exec(path);
  if (path === '/api/day/open') {
    void village.openDay({ jobs: number(body.jobs, day.jobs, 0, 1000), seed: day.seed }).catch(error => console.error(error));
    return send(res, 202, { ok: true });
  }
  if (path === '/api/day/close') return send(res, 200, await village.closeDay());
  if (bill?.[2] === 'pay') {
    village.bill(bill[1]);
    void village.payBill(bill[1]).catch(error => console.error(error));
    return send(res, 202, { ok: true });
  }
  if (bill?.[2] === 'answer') {
    if (body.step !== 'sign' && body.step !== 'submit') throw new Error('step must be sign or submit');
    village.answer(bill[1], body.step, body.yes === true);
    return send(res, 200, { ok: true });
  }
  if (path === '/api/cheat') {
    if (!CHEATS.includes(body.kind as CheatKind)) throw new Error('unknown trick');
    return send(res, 200, await village.cheat(body.kind as CheatKind));
  }
  return send(res, 404, { error: 'not found' });
}

function events(village: Village, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write('retry: 1000\n\n');
  const push = (event: { type: string; data: unknown }) => res.write(`data: ${stringify(event)}\n\n`);
  const alive = setInterval(() => res.write(': \n\n'), 15_000);
  village.on('event', push);
  req.once('close', () => {
    clearInterval(alive);
    village.off('event', push);
  });
}

function file(path: string, res: ServerResponse): void {
  const full = normalize(join(WEB, decodeURIComponent(path)));
  if (!full.startsWith(WEB + sep) || !existsSync(full) || !statSync(full).isFile()) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'content-type': TYPES[extname(full)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(full).pipe(res);
}

const stringify = (value: unknown) => JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(stringify(body));
}

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const part of req) {
    text += part;
    if (text.length > 100_000) throw new Error('request too large');
  }
  const value: unknown = text ? JSON.parse(text) : {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
  return value as Record<string, unknown>;
}

const number = (value: unknown, otherwise: number, low: number, high: number) => {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(high, Math.max(low, n)) : otherwise;
};
