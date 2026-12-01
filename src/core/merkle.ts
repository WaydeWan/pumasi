import { concatHex, keccak256, numberToHex, pad, type Hex } from 'viem';
import { lower, lowerHex, sameAddress, type Row, type Ticket } from './types.ts';

const ZERO: Hex = `0x${'00'.repeat(32)}`;
const NONE: Row = { ticket: ZERO, debtor: `0x${'00'.repeat(20)}`, creditor: `0x${'00'.repeat(20)}`, amount: 0n };

export const rowOf = ({ ticket, hash }: { ticket: Ticket; hash: Hex }): Row =>
  ({ ticket: lowerHex(hash), debtor: lower(ticket.debtor), creditor: lower(ticket.creditor), amount: ticket.amount });

/** keccak256(abi.encode(ticket, debtor, creditor, amount)): a leaf of PumasiLedger's tree. */
export const leafOf = (row: Row): Hex => keccak256(concatHex([
  row.ticket, pad(row.debtor, { size: 32 }), pad(row.creditor, { size: 32 }), numberToHex(row.amount, { size: 32 }),
]));

export type Gap = { left: Row; leftProof: Hex[]; right: Row; rightProof: Hex[]; index: number };

/** Merkle tree over the rows of a table, sorted by ticket hash and padded with zeros to a power of two. Sorted rows
 * make it possible to prove that a ticket is in the round, and also that it is not. Same tree as PumasiLedger. */
export class TicketTree {
  readonly rows: Row[];
  readonly root: Hex;
  private readonly levels: Hex[][];
  private readonly places: Map<Hex, number>;

  constructor(rows: readonly Row[]) {
    this.rows = rows.map(row => ({ ...row, ticket: lowerHex(row.ticket) })).sort((a, b) => (a.ticket < b.ticket ? -1 : 1));
    this.places = new Map(this.rows.map((row, i) => [row.ticket, i]));
    if (this.places.size !== this.rows.length) throw new Error('a ticket appears twice');
    this.levels = build(this.rows.map(leafOf));
    this.root = this.levels.at(-1)?.[0] ?? ZERO;
  }

  indexOf(hash: Hex): number {
    return this.places.get(lowerHex(hash)) ?? -1;
  }

  proof(index: number): Hex[] {
    if (index < 0 || index >= this.rows.length) throw new Error('no such row');
    return this.levels.slice(0, -1).map((level, depth) => level[(index >> depth) ^ 1]);
  }

  /** Proof that the table does not count this ticket: the rows around the place where it would be, or the row that has
   * its hash but says something else. Undefined if the ticket is counted. */
  gap({ ticket, hash }: { ticket: Ticket; hash: Hex }): Gap | undefined {
    const at = lowerHex(hash);
    const index = this.rows.filter(row => row.ticket < at).length;
    const side = (i: number) => (i >= 0 && i < this.rows.length
      ? { row: this.rows[i], proof: this.proof(i) } : { row: NONE, proof: [] as Hex[] });
    const left = side(index - 1);
    const right = side(index);
    if (right.row.ticket === at && sameRow(right.row, rowOf({ ticket, hash }))) return undefined;
    return { left: left.row, leftProof: left.proof, right: right.row, rightProof: right.proof, index };
  }
}

export const sameRow = (a: Row, b: Row) => lowerHex(a.ticket) === lowerHex(b.ticket)
  && sameAddress(a.debtor, b.debtor) && sameAddress(a.creditor, b.creditor) && a.amount === b.amount;

function build(leaves: readonly Hex[]): Hex[][] {
  if (leaves.length === 0) return [];
  let size = 1;
  while (size < leaves.length) size *= 2;
  const levels: Hex[][] = [[...leaves, ...Array<Hex>(size - leaves.length).fill(ZERO)]];
  while (levels.at(-1)!.length > 1) {
    const below = levels.at(-1)!;
    const level: Hex[] = [];
    for (let i = 0; i < below.length; i += 2) level.push(keccak256(concatHex([below[i], below[i + 1]])));
    levels.push(level);
  }
  return levels;
}

/** The root of a table as it stands. Unlike TicketTree it does not sort, so a verifier sees what the clerk shows. */
export function rootOf(rows: readonly Row[]): Hex {
  return build(rows.map(leafOf)).at(-1)?.[0] ?? ZERO;
}

export function verifyProof(root: Hex, count: number, row: Row, index: number, proof: readonly Hex[]): boolean {
  let depth = 0;
  while (2 ** depth < count) depth++;
  if (index >= count || proof.length !== depth) return false;
  let node = leafOf(row);
  let at = index;
  for (const sibling of proof) {
    node = keccak256(at & 1 ? concatHex([sibling, node]) : concatHex([node, sibling]));
    at >>= 1;
  }
  return lowerHex(node) === lowerHex(root);
}

/** Strictly ascending: no ticket twice and no hiding place for a second copy. */
export const isSorted = (rows: readonly Row[]) => rows.every((row, i) =>
  /^0x[0-9a-f]{64}$/i.test(row.ticket) && (i === 0 || lowerHex(rows[i - 1].ticket) < lowerHex(row.ticket)));
