// The page checks a day by itself: Keccak-256, the hash of every ticket, the sorted tree and the sums, without any library.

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

const word = (hex) => hex.slice(2).toLowerCase().padStart(64, '0'); // an address or 32 bytes
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const hash = (...words) => toHex(keccak256(toBytes('0x' + words.join(''))));
const named = (text) => toHex(keccak256(new TextEncoder().encode(text))).slice(2);
const TICKET = named('Ticket(address debtor,address creditor,uint128 amount,uint64 day,uint64 seq,bytes32 job)');
const DOMAIN = named('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');

/** EIP-712, as the agents sign it. */
export const domainOf = ({ id, ledger }) => hash(DOMAIN, named('Pumasi'), named('1'), num(id), word(ledger));
export const ticketHash = (domain, day, { from, to, amount, seq, job }) =>
  hash('1901', domain.slice(2), hash(TICKET, word(from), word(to), num(amount), num(day), num(seq), word(job)).slice(2));

/** A row of the table as the ledger hashes it into its tree. */
export const leafOf = ({ hash: ticket, from, to, amount }) => hash(word(ticket), word(from), word(to), num(amount));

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

/** What an agent checks before it signs, done again here on the whole day: every ticket's hash from its fields, the order of
 * the table, its root against the one on the ledger, the agent's own tickets and everybody's sums. */
export function checkBook(book, chain, accountOf) {
  const { statement, onChain, tickets, agent, day } = book;
  if (!statement) return null;
  const domain = domainOf(chain);
  const rows = statement.table.map((row) => ({ ...row, hash: row.hash.toLowerCase(), from: accountOf(row.debtor), to: accountOf(row.creditor) }));
  const root = rootOf(rows.map(leafOf));
  const nets = new Map();
  const add = (map, who, amount) => map.set(who, (map.get(who) ?? 0n) + amount);
  for (const row of rows) {
    add(nets, row.debtor, -BigInt(row.amount));
    add(nets, row.creditor, BigInt(row.amount));
  }
  const paid = new Map();
  for (const p of statement.plan) {
    add(paid, p.from, -BigInt(p.amount));
    add(paid, p.to, BigInt(p.amount));
  }
  const mine = new Map(tickets.map((x) => [x.hash.toLowerCase(), x]));
  const same = (row, x) => x && x.debtor === row.debtor && x.creditor === row.creditor && BigInt(x.cents) * 10_000n === BigInt(row.amount);
  const own = rows.filter((row) => same(row, mine.get(row.hash))).length;
  const net = nets.get(agent) ?? 0n;
  return {
    count: rows.length,
    hashes: rows.every((row) => ticketHash(domain, day, row) === row.hash),
    sorted: rows.every((row, i) => i === 0 || rows[i - 1].hash < row.hash),
    root: root === statement.root.toLowerCase() && (!onChain || (onChain.root.toLowerCase() === root && onChain.tickets === rows.length)),
    onLedger: Boolean(onChain),
    own,
    ownOk: own === tickets.length && rows.every((row) => row.debtor !== agent || mine.has(row.hash)),
    net: Number(net / 10_000n),
    netOk: net === BigInt(statement.net) * 10_000n && [...new Set([...nets.keys(), ...paid.keys()])].every((who) => (nets.get(who) ?? 0n) === (paid.get(who) ?? 0n)),
  };
}
