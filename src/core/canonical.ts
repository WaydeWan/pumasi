import { createHash } from 'node:crypto';
import { keccak256, stringToHex, type Hex } from 'viem';

/** Canonical JSON as the HSP documentation defines it: keys sorted at every level, no spaces, arrays in order.
 * Big integers are written as decimal strings. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonical JSON cannot hold NaN or Infinity');
    return value;
  }
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : sortKeys(item)));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const item = (value as Record<string, unknown>)[key];
    if (item !== undefined) sorted[key] = sortKeys(item);
  }
  return sorted;
}

/** HSP's cart_hash: SHA-256 of the canonical JSON, 64 hex characters without 0x. */
export const sha256Canonical = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** The hash a ticket carries of its job record. */
export const jobHash = (job: unknown): Hex => keccak256(stringToHex(canonicalJson(job)));
