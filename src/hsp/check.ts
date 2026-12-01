/** npm run hsp:check: connects to an HSP MCP server once, lists its tools and shows its chain configuration.
 * The default is HashKey's QA server, which answers only networks that HSP Operations has put on its allowlist. */
import { HSP_QA_URL, HspClient, HspError } from './client.ts';

const url = process.env.HSP_URL ?? HSP_QA_URL;
try {
  const client = new HspClient({ url });
  const tools = await client.connect();
  console.log(`connected to ${client.serverName} at ${new URL(url).host}`);
  console.log(`tools: ${tools.map(tool => tool.name).join(', ')}`);
  console.log(JSON.stringify(await client.call('get_chain_config'), null, 2));
} catch (error) {
  console.error(error instanceof HspError ? `${error.code}: ${error.message}` : (error as Error).message);
  process.exitCode = 1;
}
