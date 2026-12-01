// The page checks an agent's line by itself: Keccak-256 and the sorted tree, without any library.

const RC = [
  0x00000001, 0x00000000, 0x00008082, 0x00000000, 0x0000808a, 0x80000000, 0x80008000, 0x80000000, 0x0000808b, 0x00000000,
  0x80000001, 0x00000000, 0x80008081, 0x80000000, 0x00008009, 0x80000000, 0x0000008a, 0x00000000, 0x00000088, 0x00000000,
  0x80008009, 0x00000000, 0x8000000a, 0x00000000, 0x8000808b, 0x00000000, 0x0000008b, 0x80000000, 0x00008089, 0x80000000,
  0x00008003, 0x80000000, 0x00008002, 0x80000000, 0x00000080, 0x80000000, 0x0000800a, 0x00000000, 0x8000000a, 0x80000000,
  0x80008081, 0x80000000, 0x00008080, 0x80000000, 0x80000001, 0x00000000, 0x80008008, 0x80000000,
];
const ROTATION = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44];
const LANE = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];

// 25 lanes of 64 bits, each as two 32-bit halves: s[2i] low, s[2i+1] high.
function permute(s) {
  const c = new Uint32Array(10);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      c[2 * x] = s[2 * x] ^ s[2 * x + 10] ^ s[2 * x + 20] ^ s[2 * x + 30] ^ s[2 * x + 40];
      c[2 * x + 1] = s[2 * x + 1] ^ s[2 * x + 11] ^ s[2 * x + 21] ^ s[2 * x + 31] ^ s[2 * x + 41];
    }
    for (let x = 0; x < 5; x++) {
      const a = 2 * ((x + 4) % 5), b = 2 * ((x + 1) % 5);
      const lo = c[a] ^ ((c[b] << 1) | (c[b + 1] >>> 31));
      const hi = c[a + 1] ^ ((c[b + 1] << 1) | (c[b] >>> 31));
      for (let y = 0; y < 50; y += 10) { s[2 * x + y] ^= lo; s[2 * x + 1 + y] ^= hi; }
    }
    let lo = s[2], hi = s[3];
    for (let i = 0; i < 24; i++) {
      const to = 2 * LANE[i];
      const n = ROTATION[i];
      const nextLo = s[to], nextHi = s[to + 1];
      if (n < 32) { s[to] = (lo << n) | (hi >>> (32 - n)); s[to + 1] = (hi << n) | (lo >>> (32 - n)); }
      else if (n === 32) { s[to] = hi; s[to + 1] = lo; }
      else { s[to] = (hi << (n - 32)) | (lo >>> (64 - n)); s[to + 1] = (lo << (n - 32)) | (hi >>> (64 - n)); }
      lo = nextLo; hi = nextHi;
    }
    for (let y = 0; y < 50; y += 10) {
      const row = s.slice(y, y + 10);
      for (let x = 0; x < 5; x++) {
        s[y + 2 * x] = row[2 * x] ^ (~row[(2 * x + 2) % 10] & row[(2 * x + 4) % 10]);
        s[y + 2 * x + 1] = row[2 * x + 1] ^ (~row[(2 * x + 3) % 10] & row[(2 * x + 5) % 10]);
      }
    }
    s[0] ^= RC[2 * round];
    s[1] ^= RC[2 * round + 1];
  }
}

export function keccak256(bytes) {
  const rate = 136;
  const padded = new Uint8Array((Math.floor(bytes.length / rate) + 1) * rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Uint32Array(50);
  const view = new DataView(padded.buffer);
  for (let at = 0; at < padded.length; at += rate) {
    for (let i = 0; i < rate / 4; i++) s[i] ^= view.getUint32(at + 4 * i, true);
    permute(s);
  }
  return new Uint8Array(s.buffer.slice(0, 32));
}

const toBytes = (hex) => Uint8Array.from(hex.slice(2).match(/../g) ?? [], (x) => parseInt(x, 16));
export const toHex = (bytes) => '0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const ZERO = '0x' + '00'.repeat(32);

export function pair(a, b) {
  const both = new Uint8Array(64);
  both.set(toBytes(a), 0);
  both.set(toBytes(b), 32);
  return toHex(keccak256(both));
}

export function rootOf(leaves) {
  if (!leaves.length) return ZERO;
  let size = 1;
  while (size < leaves.length) size *= 2;
  let level = [...leaves, ...Array(size - leaves.length).fill(ZERO)];
  while (level.length > 1) level = Array.from({ length: level.length / 2 }, (_, i) => pair(level[2 * i], level[2 * i + 1]));
  return level[0];
}

export function inTree(root, count, leaf, index, proof) {
  let depth = 0;
  while (2 ** depth < count) depth++;
  if (index < 0 || index >= count || proof.length !== depth) return false;
  let node = leaf;
  for (let i = 0, at = index; i < proof.length; i++, at >>= 1) node = at & 1 ? pair(proof[i], node) : pair(node, proof[i]);
  return node === root.toLowerCase();
}

/** Asks the chain for a committed round, past the server: rounds(uint64) gives the root and the number of tickets first. */
export async function readRound({ rpc, ledger }, day, ask = fetch) {
  const selector = toHex(keccak256(new TextEncoder().encode('rounds(uint64)'))).slice(0, 10);
  const call = { to: ledger, data: selector + BigInt(day).toString(16).padStart(64, '0') };
  const answer = await ask(rpc, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [call, 'latest'] }),
  });
  const { result } = await answer.json();
  if (!/^0x[0-9a-f]{128,}$/i.test(result ?? '')) throw new Error('the chain did not answer');
  return { root: '0x' + result.slice(2, 66), tickets: Number(BigInt('0x' + result.slice(66, 130))) };
}

/** The four checks an agent makes before it signs, repeated here on what the server sent and what the ledger holds. */
export function checkBook(book) {
  const { statement, onChain, tickets, agent } = book;
  if (!statement) return null;
  const leaves = statement.leaves.map((x) => x.toLowerCase());
  const root = rootOf(leaves);
  return {
    sorted: leaves.every((leaf, i) => i === 0 || leaves[i - 1] < leaf),
    count: leaves.length,
    root: root === statement.root.toLowerCase() && (!onChain || (onChain.root.toLowerCase() === root && onChain.tickets === leaves.length)),
    onLedger: Boolean(onChain),
    proofs: tickets.filter((x) => inTree(root, leaves.length, x.hash.toLowerCase(), x.index, x.proof)).length,
    net: tickets.reduce((sum, x) => sum + (x.creditor === agent ? x.cents : -x.cents), 0),
    netOk: tickets.reduce((sum, x) => sum + (x.creditor === agent ? x.cents : -x.cents), 0) === statement.net,
  };
}
