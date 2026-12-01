import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '../src/server/server.ts';
import type { Village } from '../src/village/village.ts';

const calls: unknown[][] = [];
class Stub extends EventEmitter {
  state = async () => ({ day: 1, big: 5n });
  book = async (id: string) => ({ agent: id });
  openDay = async (o: unknown) => { calls.push(['open', o]); };
  closeDay = async () => { calls.push(['close']); return { tickets: 0 }; };
  bill = (id: string) => { if (id !== 'ondal') throw new Error('no bill'); return {}; };
  payBill = async (id: string) => { calls.push(['pay', id]); };
  answer = (id: string, step: string, yes: boolean) => { calls.push(['answer', id, step, yes]); };
  cheat = async (kind: string) => ({ kind });
}
const stub = new Stub();
let server: Server;
let base = '';

before(async () => {
  server = await serve(stub as unknown as Village, 0, { jobs: 300, seed: 1 });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); server.closeAllConnections(); });

const post = (path: string, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  fetch(base + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

/** fetch normalises paths and hosts, so the raw request is sent by hand. */
const raw = (path: string, headers: Record<string, string>) => new Promise<number>((done, no) => {
  request({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', path, headers }, res => { res.resume(); done(res.statusCode!); }).on('error', no).end();
});

test('serves the page and nothing outside its folder', async () => {
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type')!, /text\/html/);
  for (const path of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/%2e%2e/.env', '/..\\package.json', '/nothing.js']) {
    assert.equal(await raw(path, { host: '127.0.0.1' }), 404, path);
  }
});

test('answers only to this machine’s own names', async () => {
  assert.equal(await raw('/api/state', { host: 'evil.example' }), 403);
  assert.equal(await raw('/api/state', { host: 'localhost:1234' }), 200);
});

test('other sites cannot press the buttons', async () => {
  const before = calls.length;
  assert.equal((await post('/api/day/open', {}, { 'content-type': 'application/json', origin: 'http://evil.example' })).status, 403);
  assert.equal((await post('/api/day/open', '{}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await fetch(`${base}/api/day/open`, { method: 'PUT' })).status, 405);
  assert.equal(calls.length, before);
});

test('big integers become text, unknown paths are 404', async () => {
  assert.deepEqual(await (await fetch(`${base}/api/state`)).json(), { day: 1, big: '5' });
  assert.equal((await fetch(`${base}/api/secret`)).status, 404);
  assert.equal((await post('/api/secret', {})).status, 404);
});

test('the buttons reach the village, with limits', async () => {
  calls.length = 0;
  assert.equal((await post('/api/day/open', { jobs: 99_999 })).status, 202);
  assert.equal((await post('/api/day/close', {})).status, 200);
  assert.equal((await post('/api/bills/ondal/pay', {})).status, 202);
  assert.equal((await post('/api/bills/ondal/answer', { step: 'sign', yes: 'true' })).status, 200);
  assert.deepEqual(calls, [['open', { jobs: 1000, seed: 1 }], ['close'], ['pay', 'ondal'], ['answer', 'ondal', 'sign', false]]);
  assert.equal((await post('/api/bills/ondal/answer', { step: 'else' })).status, 400);
  assert.equal((await post('/api/bills/nobody/pay', {})).status, 400);
  assert.equal((await post('/api/cheat', { kind: 'rm -rf' })).status, 400);
  assert.equal((await post('/api/cheat', { kind: 'drop' })).status, 200);
  assert.equal((await post('/api/day/open', 'not json')).status, 400);
  assert.equal((await post('/api/day/open', '[1]')).status, 400);
});

test('events are streamed and stop with the connection', async () => {
  const stop = new AbortController();
  const stream = await fetch(`${base}/api/events`, { signal: stop.signal });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  stub.emit('event', { type: 'job', data: { n: 1n } });
  assert.match((await reader.read()).value!, /data: \{"type":"job","data":\{"n":"1"\}\}/);
  assert.equal(stub.listenerCount('event'), 1);
  stop.abort();
  for (let i = 0; i < 50 && stub.listenerCount('event'); i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(stub.listenerCount('event'), 0);
});
