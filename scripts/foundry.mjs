// Finds forge and anvil: on the PATH, or where foundryup puts them.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export function findTool(name) {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  const places = [
    process.env.FOUNDRY_BIN,
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), '.foundry', 'bin'),
  ].filter(Boolean);
  for (const place of places) {
    const path = join(place, file);
    if (existsSync(path)) return path;
  }
  return undefined;
}
