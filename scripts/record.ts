/** npm run record: one real run of the demo on a local chain, written down event by event for the public page (see replay/).
 *  Needs anvil and a model key, like a live demo in which the six real jobs are done by a model. */
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startAnvil } from '../src/chain/anvil.ts';
import { testAccount } from '../src/chain/ledger.ts';
import { EXECUTOR, demoKey } from '../src/chain/setup.ts';
import { HspClient } from '../src/hsp/client.ts';
import { startGateway } from '../src/hsp/gateway.ts';
import { openLlm } from '../src/village/llm.ts';
import { Village, type CheatKind } from '../src/village/village.ts';
import { VILLAGERS } from '../src/village/villagers.ts';
// @ts-expect-error plain JavaScript, the page's own code
import { keccak256, toHex } from '../web/verify.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const llm = openLlm();
if (!llm) throw new Error('set OPENAI_API_KEY (or a file named .env): the recording shows jobs done by a model');

const anvil = await startAnvil({ port: 8647 });
const { chain, market } = await Village.found(anvil.url, 31337);
const gateway = await startGateway({
  chain, token: market.token.address, executor: testAccount(EXECUTOR), appKey: demoKey('hsp app'), port: 8805, network: 'hashkey-chain-local',
});
const hsp = new HspClient({ url: gateway.url });
await hsp.connect();
const heartbeat = setInterval(() => void chain.dev.mine({ blocks: 1 }).catch(() => {}), 1000);
const village = new Village({ market, hsp, llm, paceMs: 60 });

// ------------------------------------------------------------------ writing down
/** What the server would have sent: bigints as text, and a copy, because the village goes on changing its objects. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as T;
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
let block = 0;
const counting = setInterval(async () => { block = Number(await chain.reader.getBlockNumber({ cacheTime: 0 })); }, 200);
type Moment = [ms: number, block: number, type: string, data: unknown];
type Part = { wall: number; block: number; events: Moment[] };
let part: Part = { wall: 0, block: 0, events: [] };
const begin = () => { part = { wall: Date.now(), block, events: [] }; return part; };
village.on('event', ({ type, data }: { type: string; data: unknown }) => {
  if (type !== 'cheat') part.events.push([Date.now() - part.wall, block, type, plain(data)]);
});
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 1200 && !check(); i++) await sleep(50);
  if (!check()) throw new Error(`timed out: ${what}`);
};
const stage = async () => {
  const { day, agents, chain: where, history, nets } = plain(await village.state());
  return { day, agents, chain: where, history, nets };
};
const books = async () => Object.fromEntries(await Promise.all(VILLAGERS.map(async v => [v.id, plain(await village.book(v.id))] as const)));
const scene = async (kind: CheatKind) => {
  const began = Date.now();
  const result = plain(await village.cheat(kind));
  return { ms: Date.now() - began, result };
};

try {
  await sleep(600);
  const first = plain(await village.state());
  const idle = await stage();

  const opening = begin();
  await village.openDay({ jobs: 300, seed: 1009 });
  const open = { ...opening, stage: await stage(), books: await books() };
  const cheats: Record<string, unknown> = {};
  for (const kind of ['drop', 'inflate', 'overissue', 'silent', 'recipient', 'redirect'] as const) cheats[kind] = await scene(kind);

  await sleep(400);
  const closing = begin();
  const answer = plain(await village.closeDay());
  const day = answer.day;
  const data = toHex(keccak256(new TextEncoder().encode('rounds(uint64)'))).slice(0, 10) + day.toString(16).padStart(64, '0');
  const call = { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: market.ledger.address, data }, 'latest'] };
  const rpc = await (await fetch(anvil.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) })).json() as { result: string };
  const committed = await books();
  const { table, plan } = committed[VILLAGERS[0].id].statement!;
  for (const book of Object.values(committed)) { // the same table for everybody
    const { table: _t, plan: _p, ...statement } = book.statement!;
    Object.assign(book, { statement });
  }
  const close = { ...closing, answer, stage: await stage(), books: committed, table, plan, rpc: { data, result: rpc.result } };

  // Largest bill first; before each one, the scene of its debtor not paying.
  const unpaid: Record<string, unknown> = {};
  const bills: Record<string, { sign: Part; submit: Part; settle: Part; paid: unknown }> = {};
  let cleared: unknown;
  for (const { debtor } of [...village.bills].sort((a, b) => Number(b.total) - Number(a.total))) {
    unpaid[debtor] = await scene('default');
    await sleep(400);
    const bill = village.bill(debtor);
    const sign = begin();
    const done = village.payBill(debtor);
    await until(() => bill.status === 'approve-sign', `${debtor} approve-sign`);
    const submit = begin();
    village.answer(debtor, 'sign', true);
    await until(() => bill.status === 'approve-submit', `${debtor} approve-submit`);
    const settle = begin();
    village.answer(debtor, 'submit', true);
    await done;
    const end = settle.events.findIndex(e => e[2] === 'phase');
    if (end >= 0) cleared = settle.events.splice(end, 1)[0][3]; // told by the player after the last bill, whichever that is
    bills[debtor] = { sign, submit, settle, paid: await stage() };
    console.log(debtor, bill.total, bill.status, `${sign.events.length}+${submit.events.length}+${settle.events.length} events`);
  }
  if (village.phase !== 'cleared' || !cleared) throw new Error('the round did not clear');

  // A model can be wrong. A recording with a wrong answer in it is not kept: run it again.
  const real = village.jobs.filter(j => j.live);
  const wrong = real.filter(j => j.rejected || j.live!.by !== 'model');
  const fact = real.find(j => j.kind === 'factcheck')!.live!.output;
  if (real.length !== 6 || wrong.length || !/^\W*true\b/i.test(fact)) throw new Error(`a real job went wrong: ${JSON.stringify(wrong)} ${fact}`);

  const commit = execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim();
  const recording = {
    made: new Date().toISOString().slice(0, 10), commit, model: llm.model,
    team: first.team, hsp: { ...first.hsp, url: 'http://127.0.0.1/' },
    idle, open, cheats, close, unpaid, bills, cleared, end: await stage(),
  };
  const text = JSON.stringify(recording);
  writeFileSync(`${root}replay/recording.json`, text);
  console.log(`${village.round!.tickets} tickets, ${answer.gross} -> ${answer.netted}, ${village.bills.length} bills, ${(text.length / 1024).toFixed(0)} KB`);
} finally {
  clearInterval(heartbeat);
  clearInterval(counting);
  village.stop();
  await gateway.close();
  await anvil.stop();
}
process.exit(0);
