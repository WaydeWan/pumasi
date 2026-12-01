import type { Address, Hex } from 'viem';

export type { Address, Hex };

/** One job: the debtor hired the creditor and accepted the work. Amounts are token units (USDC has 6 decimals). */
export type Ticket = {
  debtor: Address;
  creditor: Address;
  amount: bigint;
  day: bigint;
  /** Running number of the tickets the debtor signed that day. A ticket the clerk refuses uses its number up. */
  seq: bigint;
  /** Hash of the job record: terms, result and acceptance. */
  job: Hex;
};

export type SignedTicket = { ticket: Ticket; hash: Hex; debtorSig: Hex };
export type StampedTicket = SignedTicket & { stamp: Hex };

/** One row of a round's table. The table is on the chain: who hired whom for how much. */
export type Row = { ticket: Hex; debtor: Address; creditor: Address; amount: bigint };

export type Pay = { from: Address; to: Address; amount: bigint };

/** What a participant of a round signs about itself. */
export type Line = {
  day: bigint;
  root: Hex;
  tickets: number;
  payBy: bigint;
  plan: Hex;
  agent: Address;
  net: bigint;
};

export type Receipt = {
  day: bigint;
  index: number;
  from: Address;
  to: Address;
  amount: bigint;
  paymentRequestId: string;
  txHash: Hex;
};

export type Domain = { name: string; version: string; chainId: number; verifyingContract: Address };

/** What the clerk shows an agent at the end of the day. */
export type Statement = {
  day: bigint;
  root: Hex;
  /** The whole table, sorted by ticket hash. */
  rows: Row[];
  /** The agent's own tickets, so that one whose delivery was lost does not make it refuse. */
  tickets: StampedTicket[];
  payBy: bigint;
  plan: Pay[];
  agent: Address;
  net: bigint;
};

export const lower = (address: string) => address.toLowerCase() as Address;
export const lowerHex = (hex: string) => hex.toLowerCase() as Hex;
export const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const byAddress = (a: string, b: string) => (lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : 0);
