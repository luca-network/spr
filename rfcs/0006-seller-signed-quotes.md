# RFC 0006: Seller-signed price, carried as an ERC-8409 quote

- **Status:** not adopted, 29 December 2026
- **Proposed by:** Dmitry Sergeev, DevLab (author of ERC-8409), GitHub @SergeevDmitry
- **Opened:** 2 December 2026
- **Issue:** #25
- **Draft it targets:** draft 1
- **Type:** an addition of optional members and a named check. Nothing here changes what an existing record must hold or how it is checked.

## What it changes

An intent or a record MAY carry the price the payee signed for the purchase, as an ERC-8409 Signed Service Payment Quote (https://eips.ethereum.org/EIPS/eip-8409). A checker verifies the payee's signature offline and compares the signed terms with the payment the record describes, by rule ID, in the same way as the consent rules of RFC 0002.

## Why

Every object an SPR book holds today is signed by the book's own key. Section 5 says so for the mandate: a check against the book's own limits is reported as `authority: "self-declared"`, and authority granted by another party needs that party's own record or signature. The same is true of the price. An intent can carry "the exact terms of the purchase", but they are the payer's own account of them.

In a dispute, an audit or an insurance claim, the first question about a machine payment is often whether the payer paid what the payee asked for that request. A signature from the payee answers it without trusting the payer, the agent or the book. ERC-8409 defines that signature for EVM settlement: an EIP-712 quote over issuer, optional payer, recipient, asset, exact amount, a commitment to the priced request, a quote ID and a validity window, verifiable for externally owned accounts and, with ERC-1271, for contract accounts. It is independent of transport, so the same object can come from x402, MCP, A2A or a direct API call.

Because the quote is sealed inside the intent, and a bound payment carries the intent nonce (section 5), a bound payment is tied to the payee's signed terms with no change to the intent nonce.

## The change

### New members

On intents and records:

| Member | Meaning |
|---|---|
| `service_quote` | The ERC-8409 JSON transport envelope, unchanged: `{ chainId, quote, signature }`, plus `format: "erc-8409/1"`. All values are strings as ERC-8409 encodes them, so the member is valid canonical JSON (section 1). |
| `service_quote.digest` | Optional. The EIP-712 `quoteDigest`, `0x` and 64 lower-case hexadecimal characters. A checker that recomputes a different digest reports Q1 broken. |

On records:

| Member | Meaning |
|---|---|
| `evidence.chain_id` | The EVM chain ID the payment settled on, as a base-10 string |
| `evidence.asset` | The token contract address that moved |
| `evidence.payer` | The address whose assets funded the payment |

An intent carries the quote the payer accepted before paying. A buyer's record of that payment MAY carry the same quote. A merchant's record (`direction: inflow`) MAY carry the quote the merchant issued.

### Quote rules

Each rule is worked out from sealed payloads only. A rule applies to the current version of each record that carries `service_quote`, or that names an intent carrying one.

| ID | Name | The rule | Example that breaks it |
|---|---|---|---|
| Q1 | `quote_signature` | The `quoteDigest` recomputed under ERC-8409 recovers, with the 65-byte low-s secp256k1 signature, to `quote.issuer` | The amount was edited after signing, so the signature recovers another address |
| Q2 | `quote_terms_match` | `amount_minor` equals `quote.amount` read as a decimal integer; the payee in `counterparty_ref` (scheme `wallet`) is `quote.recipient`; `evidence.asset` is `quote.asset`; `evidence.chain_id` is the envelope's `chainId`. Addresses are compared without regard to case | Quote for 1000000 to `0x3333...`; paid 1500000, or paid to `0x5555...` |
| Q3 | `quote_payer_matches` | Where `quote.payer` is not the zero address, `evidence.payer` is `quote.payer` | Quote bound to `0x2222...`; paid from `0x6666...` |
| Q4 | `accepted_within_quote_window` | The intent carrying the quote was declared no earlier than `quote.validAfter` and no later than `quote.validUntil`, allowing 120 seconds of clock difference as in RFC 0002 | Quote valid until 18:05 UTC; intent declared at 18:20 UTC |
| Q5 | `quote_matches_intent` | Where both a record and the intent it names carry `service_quote`, both quotes have the same `quoteDigest` | The intent accepted one quote; the record names another |

For matched records (RFC 0004), one more pair rule:

| ID | Name | The rule | Example that breaks it |
|---|---|---|---|
| X6 | `same_quote` | Where both records carry `service_quote`, both quotes have the same `quoteDigest` | The merchant booked a quote for 1000000; the buyer paid under one for 900000 |

**What a checker cannot settle offline.** ERC-8409 requires an issuer with code on the settlement chain to be verified through ERC-1271, which needs chain state. Where the signature is not a 65-byte secp256k1 signature, Q1 is unsettled. Where a record names no `evidence.chain_id`, `evidence.asset`, `evidence.payer` or wallet counterparty, the parts of Q2 and Q3 that need it are unsettled. A checker MUST report these as unsettled, by rule ID, and MUST NOT report them as kept or broken.

**What Q1 does not show.** A good signature shows that the holder of the issuer's key signed these terms. Kept offline, Q1 is not yet ERC-8409 authentication, which also classifies the issuer on the settlement chain and uses ERC-1271 for an account with code. It does not show that the issuer is the service the payer meant to pay: ERC-8409 requires the verifier to establish the expected issuer independently, and the book SHOULD record how it did so. It does not show that the request was the one priced either: ERC-8409 lets a verifier claim the request binding only when it derived the canonical request itself and recomputed `requestHash`. A producer MAY record that it did, as a claim of its own, and a checker MUST NOT take that claim as a kept rule.

### Text for `SPEC.md`

In section 5, after "the exact terms of the purchase": "or the payee's own signed quote for it (`service_quote`, section 5.2)". A new section 5.2, "Seller-signed quotes", with the members and rules above. In section 9, Conformance: a checker conforms when it also gives the same results as each case in the quote vectors.

## Compatibility

Records sealed under draft 1 still check. Every member is optional and new, and a reader that does not understand a member keeps it (section 6). No identifier, nonce or seal changes. The quote is carried as data: this RFC references ERC-8409 and does not change it.

## Test vectors

Built on the canonical test vector of ERC-8409 (Test Cases section), which uses the issuer key `0x...01`:

- envelope: `chainId` `8453`, issuer `0x7e5f4552091a69125d5dfcb7b8c2659029395bdf`, payer `0x2222...2222`, recipient `0x3333...3333`, asset `0x4444...4444`, amount `1000000`, request scheme `com.example.service/1`, validity 2026-09-02 18:00:00 to 18:05:00 UTC, and the signature given in ERC-8409;
- its `quoteDigest` is `0xc80f6a3da4ad8d3636a7e4de909f46180ef8c3af67cf46f55736632c4a93fc65`, and the signature recovers the issuer.

Cases:

1. An intent declared at 18:01 UTC carrying the envelope, and a bound record paying 1000000 to `0x3333...` from `0x2222...` in the asset `0x4444...` on chain 8453: Q1 to Q5 kept.
2. The same envelope with `amount` changed to `1000001`: the digest becomes `0x9a5f35f98fadf41d26713cb396231f44a6269d9c2a30521a416a691bc03840ff` and the signature recovers `0x7b67ce3d3de294fbb3a7e1a06be6d75a1e5bee40`, so Q1 is broken.
3. Case 1 with the record paying 1500000: Q2 broken.
4. Case 1 with `evidence.payer` `0x6666...`: Q3 broken.
5. Case 1 with the intent declared at 18:20 UTC: Q4 broken.
6. Case 1 with the record carrying a quote with another `quoteId`: Q5 broken.
7. Case 1 with a signature that is not 65 bytes, as an ERC-1271 issuer may return: Q1 unsettled.
8. Case 1 with no `evidence.asset`: Q2 unsettled.

To be added to `packages/spr/vectors/proposed.json` with the implementation, in the format RFC 0002 uses.

## Security and privacy

- The quote holds addresses, an amount and a hash of the request, not the request itself. As ERC-8409 notes, `requestHash` is a commitment, not encryption, and a low-entropy request can be guessed from it; a book that shares a package shares that hash.
- A quote signature does not authorize funds and does not prove delivery. A record that carries a quote still says what moved on the rail and nothing more.
- A checker never calls a chain or a network to run Q1 to Q5 offline. ERC-1271 issuers are reported as unsettled rather than trusted.

## Alternatives considered

- **Leave the price inside "the exact terms of the purchase".** It stays the payer's own account, which is the gap this RFC addresses.
- **An SPR-specific signed offer.** It would need its own key scheme and key distribution for payees, and would not travel through x402, MCP or A2A without a new binding. ERC-8409 already defines the object, its encoding, its verification for EOAs and contract accounts, and its test vectors.
- **Fold the quote digest into the intent nonce.** Not needed: the quote is sealed in the intent and the intent nonce binds the payment to the intent. Leaving section 5 unchanged keeps every existing nonce valid.

## Questions for comment

1. Should Q4 also compare a deadline carried in the rail's own authorization (for EIP-3009, `validBefore`) with `quote.validUntil`, as ERC-8409 requires of a settlement integration?
2. Should `service_quote` live under the existing `evidence` member on records, rather than at the top level?
3. Should a merchant's record that carries `buyer_intent` be required to carry the quote too, when the buyer's intent holds one?

## Decision

Not adopted as written, on 29 December 2026, at the end of the comment period that ran with RFCs 0002 to 0005.

Reasons. SPR records payments on many rails, and its core format names no rail's own object as a requirement. ERC-8409 is specific to EVM settlement and is still a Draft, so conformance to SPR cannot rest on it. Rule X6 also builds on RFC 0004, which was withdrawn.

The gap this RFC describes is real: a record's price is the payer's own account of it. If SPR adds a payee-signed price, it will be defined so that any signed-quote format can be named and checked under its own rules, and an ERC-8409 quote would be one of them. This RFC and its test values stay in the repository as part of that record.
