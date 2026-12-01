import { concatHex, keccak256, type Hex } from 'viem';

const ZERO: Hex = `0x${'00'.repeat(32)}`;

/** Merkle tree over ticket hashes sorted ascending and padded with zeros to a power of two. Sorted leaves make
 * it possible to prove that a ticket is in the round, and also that it is not. Same tree as PumasiLedger. */
export class TicketTree {
  readonly leaves: Hex[];
  readonly root: Hex;
  private readonly levels: Hex[][];

  constructor(hashes: readonly Hex[]) {
    this.leaves = [...hashes].map(hash => hash.toLowerCase() as Hex).sort();
    for (let i = 1; i < this.leaves.length; i++) {
      if (this.leaves[i] === this.leaves[i - 1]) throw new Error(`ticket ${this.leaves[i]} appears twice`);
    }
    this.levels = build(this.leaves);
    this.root = this.levels.at(-1)?.[0] ?? ZERO;
  }

  indexOf(hash: Hex): number {
    return this.leaves.indexOf(hash.toLowerCase() as Hex);
  }

  proof(index: number): Hex[] {
    if (index < 0 || index >= this.leaves.length) throw new Error('no such leaf');
    return this.levels.slice(0, -1).map((level, depth) => level[(index >> depth) ^ 1]);
  }

  /** The two neighbours around the place where `hash` would be, or undefined if it is in the tree. */
  gap(hash: Hex) {
    const at = hash.toLowerCase() as Hex;
    if (this.leaves.includes(at)) return undefined;
    const index = this.leaves.filter(leaf => leaf < at).length;
    const side = (i: number) => (i >= 0 && i < this.leaves.length
      ? { leaf: this.leaves[i], proof: this.proof(i) } : { leaf: ZERO, proof: [] as Hex[] });
    const left = side(index - 1);
    const right = side(index);
    return { left: left.leaf, leftProof: left.proof, right: right.leaf, rightProof: right.proof, index };
  }
}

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

/** The root of a list as it stands. Unlike TicketTree it does not sort, so a verifier sees what the clerk committed. */
export function rootOf(leaves: readonly Hex[]): Hex {
  return build(leaves).at(-1)?.[0] ?? ZERO;
}

export function verifyProof(root: Hex, count: number, leaf: Hex, index: number, proof: readonly Hex[]): boolean {
  let depth = 0;
  while (2 ** depth < count) depth++;
  if (index >= count || proof.length !== depth) return false;
  let node = leaf;
  let at = index;
  for (const sibling of proof) {
    node = keccak256(at & 1 ? concatHex([sibling, node]) : concatHex([node, sibling]));
    at >>= 1;
  }
  return node.toLowerCase() === root.toLowerCase();
}

/** Strictly ascending: no duplicates and no hiding place for a second copy. */
export const isSorted = (leaves: readonly Hex[]) =>
  leaves.every((leaf, i) => i === 0 || leaves[i - 1].toLowerCase() < leaf.toLowerCase());
