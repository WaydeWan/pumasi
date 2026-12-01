// node scripts/forge.mjs test   runs the contract tests
// node scripts/forge.mjs build  compiles and refreshes src/chain/artifacts.json
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findTool } from './foundry.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const [command = 'test', ...rest] = process.argv.slice(2);
const forge = findTool('forge');
if (!forge) {
  console.log('Foundry was not found, so the contract tests were skipped. Install it from https://getfoundry.sh');
  process.exit(command === 'test' ? 0 : 1);
}
const run = spawnSync(forge, [command, ...rest], { cwd: `${root}/contracts`, stdio: 'inherit' });
if (run.status !== 0) process.exit(run.status ?? 1);

if (command === 'build') {
  const pick = (name) => {
    const { abi, bytecode } = JSON.parse(readFileSync(`${root}/contracts/out/${name}.sol/${name}.json`, 'utf8'));
    return { abi, bytecode: bytecode.object };
  };
  const file = `${root}/src/chain/artifacts.json`;
  writeFileSync(file, `${JSON.stringify({ PumasiLedger: pick('PumasiLedger'), TestUSDC: pick('TestUSDC') })}\n`);
  console.log('wrote src/chain/artifacts.json');
}
