import type { LocalAccount } from 'viem/accounts';
import type { PayerWallet } from './pay.ts';

/** A wallet that signs EIP-712 data as it comes, for local accounts. Real owners use their own wallet instead. */
export function walletOf(account: LocalAccount): PayerWallet {
  return {
    address: account.address,
    signTypedData: ({ domain, types, primaryType, message }) =>
      account.signTypedData({ domain, types, primaryType, message } as Parameters<LocalAccount['signTypedData']>[0]),
  };
}
