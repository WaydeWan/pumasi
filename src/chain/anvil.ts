import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export function findTool(name: string): string | undefined {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  const places = [process.env.FOUNDRY_BIN, ...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.foundry', 'bin')];
  return places.filter(place => place !== undefined && place !== '').map(place => join(place!, file)).find(existsSync);
}

const answers = (port: number) => new Promise<boolean>(done => {
  const socket = connect({ port, host: '127.0.0.1' });
  socket.once('connect', () => { socket.destroy(); done(true); });
  socket.once('error', () => done(false));
});

export type Anvil = { url: string; stop: () => Promise<void> };

/** A private chain on this machine. Nothing here has any value. A web page cannot read its answers with fetch, except `page`,
 * the origin of the demo's own page. It can still send, and a WebSocket is open to every page: this is a chain for a demo. */
export async function startAnvil({ port, accounts = 40, blockTime, chainId = 31337, page }: {
  port: number;
  accounts?: number;
  blockTime?: number;
  chainId?: number;
  page?: string;
}): Promise<Anvil> {
  const anvil = findTool('anvil');
  if (!anvil) throw new Error('anvil was not found. Install Foundry from https://getfoundry.sh and try again.');
  if (await answers(port)) throw new Error(`port ${port} is already in use`);
  const args = ['--port', String(port), '--accounts', String(accounts), '--chain-id', String(chainId), '--silent'];
  args.push(...(page ? ['--allow-origin', page] : ['--no-cors']));
  if (blockTime) args.push('--block-time', String(blockTime));
  const child: ChildProcess = spawn(anvil, args, { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  let failed: Error | undefined;
  child.once('error', error => { failed = error; });
  child.once('exit', code => { failed ??= new Error(`anvil stopped with code ${code}; is port ${port} in use?`); });
  for (let i = 0; i < 100; i++) {
    if (failed) throw failed;
    try {
      const answer = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      const { result } = await answer.json() as { result?: string };
      if (result === `0x${chainId.toString(16)}` && !failed) {
        const stop = () => new Promise<void>(done => {
          if (child.exitCode !== null) return done();
          child.once('exit', () => done());
          child.kill();
        });
        process.once('exit', () => child.kill());
        return { url, stop };
      }
    } catch { /* not up yet */ }
    await new Promise(done => setTimeout(done, 100));
  }
  child.kill();
  throw new Error('anvil did not start');
}
