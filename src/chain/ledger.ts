import { readFileSync } from 'node:fs';
import {
  createPublicClient, createTestClient, createWalletClient, decodeFunctionData, defineChain, http, parseEventLogs,
  type Abi, type Address, type Hex, type TransactionReceipt,
} from 'viem';
import { mnemonicToAccount, type LocalAccount } from 'viem/accounts';
import { entryOf, type Round } from '../clerk/clerk.ts';
import type { Gap } from '../core/merkle.ts';
import { lower, sameAddress, type StampedTicket, type Ticket } from '../core/types.ts';

type Artifact = { abi: Abi; bytecode: Hex };
const artifacts = JSON.parse(readFileSync(new URL('./artifacts.json', import.meta.url), 'utf8')) as
  Record<'PumasiLedger' | 'TestUSDC', Artifact>;
export const LEDGER_ABI = artifacts.PumasiLedger.abi;
export const USDC_ABI = artifacts.TestUSDC.abi;

/** Foundry's public test mnemonic. Its accounts exist on every local chain and hold nothing anywhere else. */
export const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
export const testAccount = (index: number) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex: index });

export const STATUS = ['none', 'open', 'paid-box', 'paid-receipt', 'paid-direct', 'defaulted'] as const;
export type TransferStatus = (typeof STATUS)[number];
export type LedgerTransfer = { index: number; from: Address; to: Address; amount: bigint; status: TransferStatus; referenced: boolean };
export type LedgerAgent = {
  signer: Address; registered: boolean; suspended: boolean; bond: bigint; locked: bigint; leaving: bigint; headroom: bigint;
};

export type Chain = ReturnType<typeof connect>;

export function connect(url: string, chainId = 31337) {
  const chain = defineChain({
    id: chainId, name: 'local', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const transport = http(url, { timeout: 30_000 });
  const reader = createPublicClient({ chain, transport, pollingInterval: 250, cacheTime: 0 });
  const dev = createTestClient({ chain, transport, mode: 'anvil' });
  const writer = (account: LocalAccount) => createWalletClient({ chain, transport, account });
  return { url, chainId, chain, reader, dev, writer };
}

async function mined(chain: Chain, hash: Hex): Promise<TransactionReceipt> {
  const receipt = await chain.reader.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`transaction ${hash} was reverted`);
  return receipt;
}

async function deploy(chain: Chain, from: LocalAccount, artifact: Artifact, args: unknown[]): Promise<Address> {
  const hash = await chain.writer(from).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args });
  return (await mined(chain, hash)).contractAddress!;
}

export class Token {
  readonly chain: Chain;
  readonly address: Address;

  constructor(chain: Chain, address: Address) {
    this.chain = chain;
    this.address = address;
  }

  static async deploy(chain: Chain, from: LocalAccount) {
    return new Token(chain, await deploy(chain, from, artifacts.TestUSDC, []));
  }

  async send(from: LocalAccount, functionName: string, args: unknown[]) {
    const { request } = await this.chain.reader.simulateContract({
      account: from, address: this.address, abi: USDC_ABI, functionName, args,
    });
    return mined(this.chain, await this.chain.writer(from).writeContract(request));
  }

  balance(account: Address) {
    return this.chain.reader.readContract({ address: this.address, abi: USDC_ABI, functionName: 'balanceOf', args: [account] }) as Promise<bigint>;
  }
}

/** PumasiLedger as the TypeScript side uses it. */
export class Ledger {
  readonly chain: Chain;
  readonly address: Address;

  constructor(chain: Chain, address: Address) {
    this.chain = chain;
    this.address = address;
  }

  static async deploy(chain: Chain, from: LocalAccount, token: Address, clerk: Address) {
    return new Ledger(chain, await deploy(chain, from, artifacts.PumasiLedger, [token, clerk]));
  }

  read<T>(functionName: string, args: unknown[] = []): Promise<T> {
    return this.chain.reader.readContract({ address: this.address, abi: LEDGER_ABI, functionName, args }) as Promise<T>;
  }

  /** Simulates first, so a refused call reports the contract's own reason. */
  async send(from: LocalAccount, functionName: string, args: unknown[]): Promise<TransactionReceipt> {
    const { request } = await this.chain.reader.simulateContract({
      account: from, address: this.address, abi: LEDGER_ABI, functionName, args,
    });
    return mined(this.chain, await this.chain.writer(from).writeContract(request));
  }

  agent = async (account: Address): Promise<LedgerAgent | undefined> => {
    const [info, headroom] = await Promise.all([
      this.read<Omit<LedgerAgent, 'headroom'>>('agentInfo', [account]),
      this.read<bigint>('headroom', [account]),
    ]);
    return info.registered ? { ...info, headroom } : undefined;
  };

  currentDay = () => this.read<bigint>('currentDay');
  payBox = (day: bigint, debtor: Address) => this.read<Address>('payBox', [day, debtor]);

  async round(day: bigint) {
    const [root, tickets, transfers, open, payBy, committedAt, byClerk] =
      await this.read<[Hex, number, number, number, bigint, bigint, boolean]>('rounds', [day]);
    return { root, tickets, transfers, open, payBy, committedAt, byClerk, cleared: committedAt > 0n && open === 0 };
  }

  /** The tickets a round counts, read from the transaction that committed it. Undefined if it was sent some other way, or
   * cannot be found; the clerk then takes the safe side and counts none. */
  counted = async (day: bigint): Promise<Hex[] | undefined> => {
    try {
      const [log] = await this.chain.reader.getContractEvents({
        address: this.address, abi: LEDGER_ABI, eventName: 'RoundCommitted', args: { day }, fromBlock: 0n,
      });
      const tx = await this.chain.reader.getTransaction({ hash: log.transactionHash! });
      if (!tx.to || !sameAddress(tx.to, this.address)) return undefined;
      const { functionName, args } = decodeFunctionData({ abi: LEDGER_ABI, data: tx.input });
      return functionName === 'commitRound' ? (args as unknown[])[2] as Hex[] : undefined;
    } catch {
      return undefined;
    }
  };

  claimed = (hash: Hex) => this.read<bigint>('claimed', [hash]);

  async bill(day: bigint, debtor: Address) {
    const [total, open, start, count] = await this.read<[bigint, bigint, number, number]>('bills', [day, debtor]);
    return { total, open, start, count };
  }

  async transfers(day: bigint): Promise<LedgerTransfer[]> {
    const { transfers } = await this.round(day);
    return Promise.all(Array.from({ length: transfers }, async (_, index) => {
      const t = await this.read<{ from: Address; to: Address; amount: bigint; status: number; referenced: boolean }>(
        'getTransfer', [day, index]);
      return { index, from: t.from, to: t.to, amount: t.amount, status: STATUS[t.status], referenced: t.referenced };
    }));
  }

  async commit(from: LocalAccount, round: Round): Promise<TransactionReceipt> {
    return this.send(from, 'commitRound', commitArgs(round));
  }

  collect = (from: LocalAccount, day: bigint, debtor: Address) => this.send(from, 'collect', [day, debtor]);
  claimDefault = (from: LocalAccount, day: bigint, debtor: Address) => this.send(from, 'claimDefault', [day, debtor]);
  payDirect = (from: LocalAccount, day: bigint, index: number) => this.send(from, 'payDirect', [day, index]);
  confirmPaid = (from: LocalAccount, day: bigint, index: number, paymentRequestId: string, txHash: Hex, sig: Hex) =>
    this.send(from, 'confirmPaid', [day, index, paymentRequestId, txHash, sig]);

  claimOmitted = (from: LocalAccount, { ticket, debtorSig, stamp }: StampedTicket, gap: Gap) =>
    this.send(from, 'claimOmitted', [ticket, debtorSig, stamp, gap]);

  isCleared = (ticket: Ticket, index: number, proof: Hex[]) => this.read<boolean>('isCleared', [ticket, index, proof]);

  events(receipt: TransactionReceipt) {
    return parseEventLogs({ abi: LEDGER_ABI, logs: receipt.logs }) as unknown as
      { eventName: string; args: Record<string, unknown> }[];
  }
}

export function commitArgs({ day, payBy, tree, parties, shown, plan }: Round) {
  const places = new Map(parties.map((p, i) => [lower(p.agent), i]));
  return [day, payBy, tree.rows.map(row => row.ticket), tree.rows.map(row => entryOf(row, places)), parties, shown, plan];
}

/** The name of the contract error behind a failed call, for example NotCovered. */
export function contractError(error: unknown): string {
  let at = error as { cause?: unknown; data?: { errorName?: string }; shortMessage?: string; message?: string } | undefined;
  while (at) {
    if (at.data?.errorName) return at.data.errorName;
    if (!at.cause) break;
    at = at.cause as typeof at;
  }
  const top = error as { shortMessage?: string; message?: string };
  return top.shortMessage ?? top.message ?? String(error);
}
