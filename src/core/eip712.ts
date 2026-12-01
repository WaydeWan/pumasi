import { encodeAbiParameters, hashTypedData, keccak256, numberToHex, recoverAddress, type Address, type Hex } from 'viem';
import { sign } from 'viem/accounts';
import type { Domain, Line, Pay, Receipt, Ticket } from './types.ts';

export const TICKET_TYPES = {
  Ticket: [
    { name: 'debtor', type: 'address' },
    { name: 'creditor', type: 'address' },
    { name: 'amount', type: 'uint128' },
    { name: 'day', type: 'uint64' },
    { name: 'seq', type: 'uint64' },
    { name: 'job', type: 'bytes32' },
  ],
} as const;

export const STAMP_TYPES = { Stamp: [{ name: 'ticket', type: 'bytes32' }] } as const;

/** The clerk's word that it will never stamp a ticket. Evidence for people; the ledger does not read it. */
export const REFUSAL_TYPES = {
  Refusal: [
    { name: 'ticket', type: 'bytes32' },
    { name: 'reason', type: 'string' },
  ],
} as const;

export const LINE_TYPES = {
  Line: [
    { name: 'day', type: 'uint64' },
    { name: 'root', type: 'bytes32' },
    { name: 'tickets', type: 'uint32' },
    { name: 'payBy', type: 'uint64' },
    { name: 'plan', type: 'bytes32' },
    { name: 'agent', type: 'address' },
    { name: 'net', type: 'int128' },
  ],
} as const;

export const RECEIPT_TYPES = {
  Receipt: [
    { name: 'day', type: 'uint64' },
    { name: 'index', type: 'uint32' },
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'amount', type: 'uint128' },
    { name: 'paymentRequestId', type: 'string' },
    { name: 'txHash', type: 'bytes32' },
  ],
} as const;

export const pumasiDomain = (chainId: number, ledger: Address): Domain => ({
  name: 'Pumasi',
  version: '1',
  chainId,
  verifyingContract: ledger,
});

export const hashTicket = (domain: Domain, ticket: Ticket): Hex =>
  hashTypedData({ domain, types: TICKET_TYPES, primaryType: 'Ticket', message: ticket });

export const hashStamp = (domain: Domain, ticket: Hex): Hex =>
  hashTypedData({ domain, types: STAMP_TYPES, primaryType: 'Stamp', message: { ticket } });

export const hashRefusal = (domain: Domain, ticket: Hex, reason: string): Hex =>
  hashTypedData({ domain, types: REFUSAL_TYPES, primaryType: 'Refusal', message: { ticket, reason } });

export const hashLine = (domain: Domain, line: Line): Hex =>
  hashTypedData({ domain, types: LINE_TYPES, primaryType: 'Line', message: line });

export const hashReceipt = (domain: Domain, receipt: Receipt): Hex =>
  hashTypedData({ domain, types: RECEIPT_TYPES, primaryType: 'Receipt', message: receipt });

/** keccak256(abi.encode(Pay[])), as PumasiLedger.hashPlan computes it. */
export const hashPlan = (plan: readonly Pay[]): Hex =>
  keccak256(encodeAbiParameters(
    [{
      type: 'tuple[]',
      components: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'amount', type: 'uint128' },
      ],
    }],
    [plan as Pay[]],
  ));

export const signHash = (key: Hex, hash: Hex): Promise<Hex> => sign({ hash, privateKey: key, to: 'hex' });

const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** The signer's address, or undefined when the ledger would not accept the signature: 65 bytes, low s, v 27 or 28. */
export async function recover(hash: Hex, signature: Hex): Promise<Address | undefined> {
  if (!/^0x[0-9a-fA-F]{128}(1b|1c|1B|1C)$/.test(signature)) return undefined;
  if (BigInt(`0x${signature.slice(66, 130)}`) > HALF_ORDER) return undefined;
  try {
    return await recoverAddress({ hash, signature });
  } catch {
    return undefined;
  }
}

/** EIP-2098: the highest bit of the second word is v - 27. */
export function compact(signature: Hex): { r: Hex; vs: Hex } {
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const odd = signature.slice(130).toLowerCase() === '1c';
  return { r: `0x${signature.slice(2, 66)}`, vs: numberToHex(odd ? s | (1n << 255n) : s, { size: 32 }) };
}
