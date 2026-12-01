# Pumasi and HSP, field by field

Sources: the hackathon's *HSP Agentic Payment: Setup and Execution Guide* (revision 2026-10-30) and the
[HashKey Merchant documentation](https://hashkey-merchant.github.io/en/index.html) (v2.3.0), both read on 2026-12-01.

**Status.** `src/hsp/client.ts` and `src/hsp/pay.ts` are written to the guide. They have been run many times against the local gateway in
this repository and **never against HashKey's servers**: HSP QA answers only allowlisted networks, and from our network its health check
answered 403. To try it from an allowlisted network: `npm run hsp:check` (or `HSP_URL=https://… npm run hsp:check`).

## Who does what

| Guide | Pumasi |
|---|---|
| receiving agent's payment terms | the round on the ledger: net, plan and deadline, signed by every participant; `payTo` is the debtor's pay box |
| Payment Agent creates the mandate | `payThroughHsp` in `src/hsp/pay.ts`, one per net debtor |
| wallet signature | the owner's wallet signs exactly the returned `eip712` data |
| HSP Gateway verifies and executes | `submit_payment`, followed with `query_payment` to `payment-finalized` |
| explicit approvals | the card on the page, once before signing and once before submitting |

## The eight tools

| # | Tool | What we send | What we check |
|---|---|---|---|
| 1 | `get_chain_config` | nothing | a network with our chain id and token, protocol `eip3009`; network and token are taken from the answer |
| 2 | `create_order` | `merchant_name` = team, `pay_to` = pay box, `cart_mandate.contents` | `flow_id`, `payment_request_id` are kept |
| 3 | `get_order` | `flow_id` | id, total, currency and recipient are still ours; `gas_fee_advanced` |
| 4 | `estimate_fee` | `flow_id` | shown |
| 5 | `prepare_payment` | `flow_id`, payer, protocol | every field, see below |
| - | approval 1 | card: recipient, payer, `token_total_raw` | owner says yes |
| 6 | `finalize_payment` | `signature`, `payment_payload`, `payment_mandate_contents`, `cart_hash`, unchanged | `payment_mandate_json` |
| - | approval 2 | same card again | owner says yes |
| 7 | `submit_payment` | `payment_mandate_json`, unchanged | on 30043 (quote expired): new quote, new signature, both approvals again |
| 8 | `query_payment` | `flow_id`, `expected_merchant_name` | polls the same payment until final; never a second order; `attribution_verified` must be true |

The client lists the tools first and stops if one is missing, above all `finalize_payment`. It reads the live input schemas: if a
parameter is spelled differently it uses the schema's name, and it refuses to guess a required parameter it does not know.

## Cart mandate

| Field | Value |
|---|---|
| `contents.id` | `PUMASI-DAY<day>-<debtor>-<random>`, new for every order |
| `contents.user_cart_confirmation_required` | `true` |
| `contents.cart_expiry` | RFC 3339, two hours |
| `contents.merchant_name` | the team name, the same in every call |
| `payment_request.method_data[0].supported_methods` | `https://www.x402.org/` |
| `…data.x402Version` | `2` |
| `…data.network`, `chain_id`, `contract_address`, `coin` | from `get_chain_config` |
| `…data.pay_to` | the pay box (the server overrides it with the separate `pay_to`, which is the same) |
| `details.id` | `<contents.id>-PAY` |
| `details.display_items[]` | one per creditor: "Market day 1, to Cham", its amount in USD; they add up to the total |
| `details.total` | "Net of the market day", USD |

`cart_hash` is SHA-256 over the canonical JSON of `contents` (`src/core/canonical.ts`, tested with the documentation's own examples).
It is compared with the cart that HSP holds.

## What is checked before the owner is asked

`primaryType` is `TransferWithAuthorization`; the domain is our chain and token; `to` and `pay_to` are the pay box; `from` and `payer` are the
owner's wallet; `value` equals `token_total_raw` and, if HSP advances the gas, exactly the bill (if the payer bears the fee, at least the
bill, and the card shows the real total); the authorization is not valid for more than a day; the nonce has 32 bytes; `cart_hash`
belongs to the order.

## After `payment-finalized`

The money is in the pay box. Anybody calls `collect(day, debtor)`: the ledger empties the box and pays every creditor. Each creditor's agent
looks at the ledger and signs a receipt with HSP's `payment_request_id` and `tx_signature`; `confirmPaid` records it. If HSP paid on another
chain, where no pay box exists, `pay_to` is the creditor and the receipt settles the transfer by itself.

## The local gateway

`src/hsp/gateway.ts` plays HSP on the local chain. It is our code, not HashKey's. It follows the documentation where it speaks:

- MCP over Streamable HTTP, the eight tools with input schemas, `GET /health`;
- cart validation: RFC 3339 expiry, x402 method and version, network and token from its own configuration, USD only, items add up,
  modifiers and their totals, no `merchant_authorization`, 10.0 = 10.00;
- order ids used once (40001, 10004), five-minute quotes (30043), unchanged payloads on finalize and submit;
- the EIP-712 signature is verified and the EIP-3009 transfer is executed on the chain by the gateway's own account;
- `payment-submitted → verified → processing → included → safe (half of the confirmations) → finalized`, or `failed` with a reason;
- `attribution_verified` only for the same `merchant_name`.

Where the documentation is silent it makes a choice: the JSON shape of `get_chain_config` and `get_order`, the fields inside
`payment_mandate_contents`, six confirmations to finality, `validBefore` one hour after the quote, gas always advanced, a random nonce,
ES256K JWTs signed with a local key. Only EIP-3009 tokens, no Permit2.

## Moving to HSP QA

1. Send HSP your public IP address and wait for the allowlist.
2. `npm run hsp:check` must list the eight tools and show the chain configuration.
3. Deploy the ledger on a chain and for a token from that configuration (`contracts/script/Deploy.s.sol`); HSP's documentation lists HashKey
   Chain Testnet and Ethereum Sepolia among its test networks. On the same chain the pay boxes work as in the demo.
4. Owners approve and fund their wallets themselves, as the guide requires.

Open question for HSP: whether QA accepts a recipient that has no code and no history yet. A pay box is such an address until its money
is fetched. If not, the receipt path is the fallback.
