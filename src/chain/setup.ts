import { keccak256, stringToHex, type Address, type Hex } from 'viem';
import type { LocalAccount } from 'viem/accounts';
import { PumasiAgent } from '../agent/agent.ts';
import { Clerk } from '../clerk/clerk.ts';
import { pumasiDomain } from '../core/eip712.ts';
import { lower, type Domain } from '../core/types.ts';
import { Ledger, Token, testAccount, type Chain } from './ledger.ts';

/** Accounts of the local chain: 0 deploys, 1 is the clerk, 2 is HSP's executor, agents start at 10. */
export const DEPLOYER = 0;
export const CLERK = 1;
export const EXECUTOR = 2;
export const FIRST_AGENT = 10;

export const USD = 1_000_000n;
export const usd = (text: string): bigint => {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) throw new Error(`not an amount: ${text}`);
  return BigInt(match[1]) * USD + BigInt((match[2] ?? '').padEnd(6, '0'));
};
export const showUsd = (amount: bigint): string => {
  const sign = amount < 0n ? '-' : '';
  const size = amount < 0n ? -amount : amount;
  const cents = (size % USD).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${sign}${size / USD}.${cents}`;
};

/** A key that only ever exists in a local demo. Real agents bring their own. */
export const demoKey = (label: string): Hex => keccak256(stringToHex(`pumasi local demo ${label}`));

export type Member = { wallet: LocalAccount; account: Address; agent: PumasiAgent };
export type Market = {
  chain: Chain;
  token: Token;
  ledger: Ledger;
  domain: Domain;
  clerk: Clerk;
  clerkWallet: LocalAccount;
  members: Member[];
  memberOf: (account: string) => Member;
};

/** Deploys the ledger and the test USDC on a local chain and registers agents with their bonds. */
export async function openMarket(chain: Chain, { agents, bond = 20n * USD, purse = 200n * USD, clerkBond = 50n * USD }: {
  agents: number;
  bond?: bigint | ((index: number) => bigint);
  purse?: bigint;
  clerkBond?: bigint;
}): Promise<Market> {
  const deployer = testAccount(DEPLOYER);
  const clerkWallet = testAccount(CLERK);
  const clerkKey = demoKey('clerk');
  const { privateKeyToAccount } = await import('viem/accounts');
  const clerkAccount = privateKeyToAccount(clerkKey);

  const token = await Token.deploy(chain, deployer);
  const ledger = await Ledger.deploy(chain, deployer, token.address, clerkAccount.address);
  const domain = pumasiDomain(chain.chainId, ledger.address);
  await chain.dev.setBalance({ address: clerkAccount.address, value: 10n ** 20n });
  if (clerkBond > 0n) {
    await token.send(deployer, 'mint', [deployer.address, clerkBond]);
    await token.send(deployer, 'approve', [ledger.address, clerkBond]);
    await ledger.send(deployer, 'fundClerkBond', [clerkBond]);
  }

  const signers = new Map<string, Address>();
  const signerOf = (account: Address) => signers.get(lower(account));
  const members: Member[] = [];
  for (let i = 0; i < agents; i++) {
    const wallet = testAccount(FIRST_AGENT + i);
    const account = lower(wallet.address);
    const agent = new PumasiAgent({
      account, signerKey: demoKey(`agent ${i}`), domain, clerk: clerkAccount.address, signerOf,
    });
    const posted = typeof bond === 'function' ? bond(i) : bond;
    await token.send(wallet, 'mint', [account, purse + posted]);
    await token.send(wallet, 'approve', [ledger.address, 2n ** 256n - 1n]);
    await ledger.send(wallet, 'register', [agent.signer, posted]);
    signers.set(account, agent.signer);
    members.push({ wallet, account, agent });
  }
  const clerk = new Clerk({
    domain, key: clerkKey, day: await ledger.currentDay(), lookup: account => ledger.agent(account),
  });
  const memberOf = (account: string) => {
    const member = members.find(x => x.account === lower(account));
    if (!member) throw new Error(`no member ${account}`);
    return member;
  };
  return { chain, token, ledger, domain, clerk, clerkWallet: clerkAccount, members, memberOf };
}

/** One accepted job: the hirer signs, the clerk stamps, both keep the ticket. */
export async function trade(market: Market, from: number, to: number, amount: bigint, job: unknown = { note: 'job' }) {
  const debtor = market.members[from].agent;
  const creditor = market.members[to].agent;
  const signed = await debtor.issue({ creditor: creditor.account, amount, day: market.clerk.day, job });
  try {
    const stamped = await market.clerk.stamp(signed);
    await debtor.keep(stamped);
    await creditor.keep(stamped);
    return stamped;
  } catch (error) {
    debtor.withdraw(signed.ticket);
    throw error;
  }
}

export async function chainNow(chain: Chain): Promise<bigint> {
  return (await chain.reader.getBlock()).timestamp;
}

/** Everybody reviews and signs, then the clerk commits the round. */
export async function closeDay(market: Market, {
  payWindow = 86_400n,
  ask,
  onSilent,
}: {
  payWindow?: bigint;
  ask?: (account: Address, sign: () => Promise<Hex>) => Promise<Hex>;
  onSilent?: (account: Address, error: unknown) => void;
} = {}) {
  const now = await chainNow(market.chain);
  const draft = market.clerk.draft(now + payWindow);
  const round = await market.clerk.assemble(draft, (account, statement) => {
    const sign = () => market.memberOf(account).agent.signLine(statement, now);
    return ask ? ask(account, sign) : sign();
  }, onSilent);
  const receipt = await market.ledger.commit(market.clerkWallet, round);
  market.clerk.nextDay(round.day + 1n);
  return { round, receipt };
}
