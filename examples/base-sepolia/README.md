# Base Sepolia, end to end

A full x402 payment on Base Sepolia, sealed with SPR. Base Sepolia is chain `eip155:84532`. Its USDC (6 decimals, EIP-3009) is `0x036CbD53842c5426634e7929541eC2318f3dCF7e`. One cent is `10000` minor units.

You need Node.js 20 or later, and this repository's dependencies (`npm ci` from the repository root). The three `@x402` packages have to be the same version, in the range `>=2.28.0 <=2.33.0` (see the SDK README).

Use a throwaway key. A key in an environment variable is a test key. Never use a key that holds funds on mainnet, and never commit `spr-books/key.pem`.

```
export PRIVATE_KEY=0x...    # 64 hex digits, a key you generated for this test
```

`PRIVATE_KEY` is the payer. The seller's `PAY_TO` is a different address, the one that receives the test USDC.

## 1. Test USDC

The payer signs an EIP-3009 authorization. The facilitator submits it and pays the gas, so the payer needs test USDC and does not need test ETH.

Open [faucet.circle.com](https://faucet.circle.com/) in a browser. Choose USDC and Base Sepolia, paste the payer address, and complete the captcha. The faucet sends 20 test USDC per address per network about every two hours. Import the token at the address above if a wallet does not show it. The transfer is visible on [sepolia.basescan.org](https://sepolia.basescan.org).

The captcha is there on purpose, and a headless run cannot complete it. When you cannot get test USDC that way, use the mock seller in the next section. It exercises the same client, the same 402, and the same sealed record, and it does not move USDC.

## 2. Mock seller, when the faucet is blocked

This seller checks the signature itself and reports a transaction it made up. Nothing is sent to a facilitator or a chain. The sealed record is what the agent reported (`reported_by: "agent"`). Leave `VERIFY_ON_CHAIN` unset: there is no receipt to read.

```
node examples/base-sepolia/mock-seller.mjs
```

In another shell, from the repository root:

```
PRIVATE_KEY=0x... node examples/base-sepolia/pay.mjs
```

`pay.mjs` prints the record id, `bound`, and `true` when the payment stayed inside the intent. A refusal prints the HTTP status and the reason, for example `402 insufficient_funds: USDC balance is 0`, and seals nothing.

The seller listens on port 4021. `PORT` changes it. `SELLER_URL` (default `http://127.0.0.1:4021/weather`) is what `pay.mjs` calls. `PRICE` is the amount in minor units, default `10000`. `MAX_AMOUNT_MINOR` on the payer defaults to `20000`.

## 3. Public facilitator

[https://x402.org/facilitator](https://x402.org/facilitator) settles on Base Sepolia and Solana devnet, with no account. It is for those testnets. Do not point a mainnet route at it.

The payer still needs the test USDC from the faucet. The facilitator pays the gas.

```
PAY_TO=0xYourReceivingAddress node examples/base-sepolia/facilitator-seller.mjs
```

`PAY_TO` is the seller's address, not the payer's. `FACILITATOR_URL` overrides the facilitator. `PRICE` is a dollar amount the scheme parses, default `$0.01`.

Then pay it, and ask Base Sepolia to confirm the transfer before the book seals:

```
PRIVATE_KEY=0x... VERIFY_ON_CHAIN=1 node examples/base-sepolia/pay.mjs
```

`VERIFY_ON_CHAIN=1` reads the receipt on `https://sepolia.base.org` (mainnet Base uses `https://mainnet.base.org`). `RPC_URL` points the same check at another node. The record's amount is the USDC `Transfer` value and its time is the block timestamp. The intent nonce is compared with `AuthorizationUsed`. The book writes `settlement_grade` `rail_anchored` with the transaction hash, which anyone can open on the explorer. The seal still says who wrote the record. A reader who needs to rely on the payment reads the transaction.

If the node has no receipt yet, or the transfer does not match what was signed, `pay.mjs` prints the reason and seals nothing. The intent stays open, because the facilitator may already have broadcast the transaction. Look it up before paying again.

## 4. What you should see

| Step | Mock seller | Facilitator seller |
|---|---|---|
| First response | HTTP 402 and a `PAYMENT-REQUIRED` header | The same, with the facilitator's supported asset |
| After a valid signature | HTTP 200, a made-up `PAYMENT-RESPONSE` | HTTP 200, the real transaction hash |
| Book | One bound record, amount `10000`, time is the machine's clock | With `VERIFY_ON_CHAIN=1`, amount and time from the chain |
| A payer with no USDC | The mock still "settles" | HTTP 402, and the process prints the facilitator's reason |

Check the book with the library alone, from the repository root:

```
node packages/spr/bin/spr-verify.mjs ./spr-books
```

That command checks the seals. It does not call a chain. Pointed at the book's folder, it also says to share an export rather than the folder, which holds `key.pem`.
