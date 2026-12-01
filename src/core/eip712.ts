import { encodeAbiParameters, hashTypedData, keccak256, recoverAddress, type Address, type Hex } from 'viem';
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

/** The signer's address, or undefined when the signature is malformed. */
export async function recover(hash: Hex, signature: Hex): Promise<Address | undefined> {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return undefined;
  try {
    return await recoverAddress({ hash, signature });
  } catch {
    return undefined;
  }
}
