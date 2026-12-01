/** npm run demo: a local chain, ten agents, a clerk, a local HSP gateway and the page, all on this machine. */
import { parseArgs } from 'node:util';
import { startAnvil } from './chain/anvil.ts';
import { testAccount } from './chain/ledger.ts';
import { EXECUTOR, demoKey } from './chain/setup.ts';
import { HspClient } from './hsp/client.ts';
import { startGateway } from './hsp/gateway.ts';
import { serve } from './server/server.ts';
import { openLlm } from './village/llm.ts';
import { Village } from './village/village.ts';
import { VILLAGERS } from './village/villagers.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8802' },
    chain: { type: 'string', default: '8645' },
    hsp: { type: 'string', default: '8803' },
    jobs: { type: 'string', default: '300' },
    seed: { type: 'string', default: '1009' },
    pace: { type: 'string', default: '60' },
  },
});
const n = (name: keyof typeof values) => Number(values[name]);

const anvil = await startAnvil({ port: n('chain'), page: `http://127.0.0.1:${n('port')}` });
const { chain, market } = await Village.found(anvil.url, 31337);
const gateway = await startGateway({
  chain, token: market.token.address, executor: testAccount(EXECUTOR), appKey: demoKey('hsp app'), port: n('hsp'), network: 'hashkey-chain-local',
});
const hsp = new HspClient({ url: gateway.url });
await hsp.connect();
// One block a second, so that confirmations and finality can be watched.
const heartbeat = setInterval(() => void chain.dev.mine({ blocks: 1 }).catch(() => {}), 1000);
const llm = openLlm();
const village = new Village({ market, hsp, llm, paceMs: n('pace') });
const server = await serve(village, n('port'), { jobs: n('jobs'), seed: n('seed') });

console.log(`
  Pumasi 품앗이

  Page          http://127.0.0.1:${n('port')}
  Local chain   ${anvil.url} (anvil, nothing here has any value)
  Ledger        ${market.ledger.address}
  HSP           ${gateway.url} (local gateway with the eight tools of the official guide, not HashKey's server)
  Agents        ${VILLAGERS.length}, thinking with ${llm ? `${llm.model}. The key is from ${llm.keyFrom}; PUMASI_NO_LLM=1 turns the model off` : 'fixed rules (no model key, or PUMASI_NO_LLM is set)'}

  Ctrl+C stops everything.
`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  village.stop();
  server.close();
  server.closeAllConnections();
  await gateway.close();
  await anvil.stop();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
