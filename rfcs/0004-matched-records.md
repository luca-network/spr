# RFC 0004: Matched records, one payment attested by both sides

- **Status:** withdrawn on 29 December 2026
- **Proposed by:** a representative of Luca
- **Opened:** 29 November 2026
- **Draft it targets:** draft 1
- **Type:** an addition: a named check over objects the format already has. No implementation yet; this RFC asks whether the check is the right one before it is built.

## What it changes

It defines a **matched pair**: the buyer's record of a payment and the merchant's record of the same payment, each sealed with its own party's key, tied together by hashes, with both sides' signatures on one label. It names the check a verifier runs on a pair, and the rules it can break.

## Why

One party's sealed record shows what that party says happened. Two independent parties, each with its own key, attesting the same payment with the same facts is the strongest evidence SPR can give in a dispute, an audit or a tax review. Most of the pieces exist already:

- a merchant's record can hold the buyer's own sealed intent, checked with the buyer's key (`buyer_intent`, section 6);
- a two-sided label carries the shared fields of one payment, signed by both sides (section 7).

What is missing is one defined test that says these pieces describe the same payment.

## The pair

A pair is two packages, or two sets of sealed objects:

- the buyer's record (`direction: outflow`), sealed with the buyer's key, made under the buyer's intent;
- the merchant's record (`direction: inflow`), sealed with the merchant's key, naming the buyer's intent in `buyer_intent`;
- a label agreed by both (section 7).

## The rules

| ID | Name | The rule | Example that breaks it |
|---|---|---|---|
| X1 | `same_payment` | Both records name the same rail and the same rail reference (`rail`, `source.id`) | The merchant's record names another transaction hash |
| X2 | `same_intent` | The merchant's `buyer_intent.payload_sha256` is the hash of the intent the buyer's record was made under, and `buyer_intent.key_id` is the key that sealed it | The merchant names a different intent |
| X3 | `same_facts` | Amount, currency and accounting date agree, in both records and in the label's shared fields | The buyer paid 250000; the merchant recorded 200000 |
| X4 | `two_keys` | The two records are sealed with different keys, each of which the verifier holds from that party itself | Both records sealed with one key |
| X5 | `label_agreed` | Both sides signed the same `shared_sha256` of a label for this payment | Only the buyer signed |

## Questions for comment

1. Should a pair require the label (X5), or is X1 to X4 enough?
2. Should a matched pair be its own package type, holding both sides' files, or a check across two packages?
3. How should a verifier hold each party's key: from each party directly, or from a registry?

## Compatibility

No change to anything sealed. The check reads what records and labels already hold.

## Test vectors

To be added with the implementation: a pair that matches, and one pair breaking each rule.

## Security and privacy

A matched pair puts both parties' records side by side, so each party sees the other's record of the payment. The fields a pair needs are the ones the label already shares; a party that does not want to show its own classification can share its record under RFC 0005 once that is decided.

## Decision

Withdrawn on 29 December 2026 by Luca, which proposed it.

Reasons. Checking that a buyer's record and a merchant's record describe one payment is a service built on SPR, which `GOVERNANCE.md` places outside the format. Luca provides it in its hosted service. The format keeps the parts it already has: a merchant's record can hold the buyer's own sealed intent, checked with the buyer's key (section 6), and a two-sided label carries the shared fields of one payment with both sides' signatures (section 7). Nothing was built for this RFC, so no record or checker changes.
