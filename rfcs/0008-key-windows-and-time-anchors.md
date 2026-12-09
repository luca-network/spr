# RFC 0008: Key windows and time anchors

- **Status:** open for comment until 8 January 2027
- **Proposed by:** a representative of Luca
- **Opened:** 9 December 2026
- **Draft it targets:** draft 1
- **Type:** an addition: optional members on a published key and on a sealed object, and a fixed place for the key list. Nothing already sealed changes.

## What it changes

Each key a company publishes can say when it was in use: from `not_before`, until `retired_at` when it was replaced in the ordinary way, or until `revoked_at` when it was taken out of use early. A checker gives a seal weight only when the time of what it sealed falls inside its key's window.

A sealed object can carry an anchor: an RFC 3161 time-stamp token over its payload hash, issued by a time-stamp authority. When the checker trusts that authority, the anchor proves the payload existed at the anchored time. A seal under a revoked key carries weight only with such an anchor, dated before the revocation.

The key list lives at `https://<the company's domain>/.well-known/spr-keys.json`, and each key in it is also given as an Ed25519 JWK.

## Why

Section 3 asks a company to publish every key it has sealed with, retired keys included, so that old records stay checkable. It says nothing about when each key was valid. A checker that finds a good seal under a listed key cannot tell a record sealed while the key was in use from one sealed after it was retired, or after it was stolen.

The payload's own time does not settle this. An intent's `declared_at` or a record's `occurred_at` is written by whoever holds the key, so after a key is compromised, anyone holding it can seal a record dated before the compromise. Only a time from outside the company can show when a payload existed, and RFC 3161 time stamps are the established way to get one.

This came up in practice. In the discussion of the dispute resolution extension proposed for the Agentic Commerce Protocol (Discussion #304 in its repository), a provider checking SPR's sealed intents as evidence of a buyer's approval asked how a provider tells a seal made before a key retired from one made after. The same discussion had already settled, for other evidence formats, that an RFC 3161 anchor proves a time only when its signature verifies under a certificate the provider chooses. A token that only binds the right hash can be made by anyone.

Where the key list lives matters for the same reason. A provider deciding a dispute should take the buyer's keys from the buyer's own domain, not from a package presented by one of the parties.

## The change

### Key windows

A key in the published list (section 3) MAY carry:

| Member | Meaning |
|---|---|
| `not_before` | the first instant the key could seal, an ISO 8601 instant with its offset |
| `retired_at` | the instant the key was replaced in the ordinary way; it sealed nothing after |
| `revoked_at` | the instant from which the key can no longer be trusted, usually because it was compromised |
| `revocation_reason` | given with `revoked_at`, and only then: `key_compromise`, `superseded`, `cessation_of_operation` or `unspecified` |
| `jwk` | the same public key as an Ed25519 JWK (RFC 8037): `{ "kty": "OKP", "crv": "Ed25519", "x": … }` |

`retired_at` and `revoked_at`, where given, are after `not_before`. The `jwk` MUST be the key in `public_pem`; a checker fails a list whose JWK is of another key.

A good handover (section 3) also ends the earlier key's window, at the handover's `at`. A checker uses the earlier of `retired_at` and the handover time. The reason codes follow RFC 5280's names, in the subset that applies to a seal key.

### The time of a sealed object

Each kind of sealed payload states its own time in one member:

| Payload | Its time |
|---|---|
| intent (`luca.intent`) | `declared_at` |
| record (`luca.record`) | `occurred_at` |
| withdrawal of an intent (`luca.intent-cancellation`) | `cancelled_at` |
| pre-payment check (`luca.payment-check`) | `checked_at` |
| package manifest (`luca.local-package`) and dispute statement (`luca.dispute-pack`) | `generated_at` |
| period statement (`luca.period`) | `closed_at` |

### Anchors

A sealed object MAY carry an `anchor` beside `payload` and `seal`:

| Member | Meaning |
|---|---|
| `type` | `rfc3161` |
| `hash_algorithm` | `sha256` |
| `hashed` | `payload_sha256`: the token's message imprint is the payload hash itself |
| `token_der_base64` | the RFC 3161 TimeStampToken (CMS SignedData holding a TSTInfo), DER, in standard base64 |

A checker reads an anchor as one of five outcomes:

| Outcome | When |
|---|---|
| `absent` | the object carries no anchor |
| `binding_failed` | the token cannot be read, or its message imprint is not this payload's hash |
| `tsa_not_checked` | the token binds the payload, and the checker was given no time-stamp authority certificate |
| `tsa_invalid` | the token binds the payload, and its signature does not verify under any certificate the checker was given |
| `verified` | the token binds the payload, and its signature verifies under a certificate the checker was given |

For `verified`, the checker confirms that the signed content type is TSTInfo, that the signed message digest is the TSTInfo's, that the token names the certificate it was signed under (ESSCertIDv2, or ESSCertID), that the signature verifies with that certificate's key (ECDSA, RSA or Ed25519, over SHA-2), that the certificate is for time stamping, and that it was valid at the anchored time.

The certificate comes from the checker, never from the package. A token that binds the hash proves nothing about time on its own: anyone can issue one. Only `verified` gives an anchored time.

An anchor that does not bind its payload (`binding_failed`) fails the package, as a changed file does: the package carries a false claim. The other outcomes are reported.

### Weight

A good seal carries weight when:

- **the key was revoked:** the anchor is `verified`, and the anchored time is at or after `not_before` and before `revoked_at` (and before the end of the key's window, if it ended earlier). Without a verified anchor, nothing proves the seal was made before the compromise, so it carries no weight.
- **otherwise:** the object's time is at or after `not_before` and before the end of the window. The object's time is the anchored time where the anchor is `verified`, and the payload's own time otherwise. When the payload states no time and no verified anchor gives one, the seal carries no weight.

A seal that carries no weight is reported, as a broken consent rule is (RFC 0002). It does not fail the package, since a book may truthfully hold records its key sealed before the key was revoked. A checker that is asked to (`--key-windows`) exits with 3 when any seal carries no weight.

### The key list

A company publishes its keys at `https://<its domain>/.well-known/spr-keys.json`:

```json
{
  "schema": "luca.keys/0.1",
  "entity": "example-buyer.test",
  "keys": [
    { "key_id": "ed25519:…", "algorithm": "ed25519", "public_pem": "-----BEGIN PUBLIC KEY-----…",
      "jwk": { "kty": "OKP", "crv": "Ed25519", "x": "…" },
      "not_before": "2026-01-01T00:00:00Z", "revoked_at": "2026-11-15T00:00:00Z", "revocation_reason": "key_compromise" }
  ]
}
```

Each `key_id` is computed as section 3 states: the SHA-256 of the base64 text of the key's SubjectPublicKeyInfo DER, over the ASCII characters, with padding and no line breaks. A reader that hashes the DER bytes gets a different ID; section 3 gives a worked example.

Every key the company has sealed with stays in the list, with its `rotation` or `delegation` where it has one. A checker given the list (`--keys-document`) takes each key's window from it, in place of whatever the package's own `keys.jsonl` says, and treats the listed keys as the company's expected keys unless others are given.

The SDKs build this document from a book (`book.keysDocument()`, Python `keys_document()`), with a key handed over from given `retired_at` at the handover.

## The change to `SPEC.md`

Section 3 gains the members above, the anchor, the weight rule and the location of the list. Section 8 notes that any sealed row in a package may carry `anchor`. Section 9 adds the vectors below.

## What it does not prove

An anchor proves the payload existed at the anchored time. It does not prove who sealed it, which is what the seal is for, or that the payload's own time is true.

`revoked_at` is the company's own statement of when its key stopped being trustworthy. A company could set it earlier than the real compromise to disown records it sealed. A checker records which list it used; a provider deciding a dispute can keep a copy of the list as it read it, and compare it with earlier copies.

The window says nothing about a key that was compromised and never revoked. That is the company's to report.

## Compatibility

Every member is optional. A key with no window, and an object with no anchor, are checked as before, and a package from any earlier version gives the same answer. Checkers before 0.4.0 ignore the new members: they do not report weight, and they do not fail a package whose anchor does not bind.

## Test vectors

`vectors/proposed.json` gains `key_window_rows` (nine key rows, three well formed and six not), `key_window_keys`, `tsa_certs` (two test time-stamp authority certificates) and `key_window_cases` (eleven sealed intents, each with the key that sealed it, the certificate the checker is given, the anchor outcome, the anchored time and whether the seal carries weight). Every anchor outcome has a case.

The tokens are signed with ECDSA, which cannot be reproduced byte for byte, so they are kept as made in `vectors/key-windows.json`, and `generate.mjs` copies them into `proposed.json`. The keys come from fixed seeds and the certificates are marked "test (not for production)": never trust them for real records.

The same cases were first published as a fourth vector beside the three approval vectors offered in Discussion #304, and checked there with a checker written apart from this library, using Node built-ins only, and with `openssl ts -verify`.

## Security and privacy

A checker MUST NOT take a time-stamp authority certificate from the package it is checking, or treat a token that only binds the hash as proof of time.

The key list is public and holds only public keys. An anchor reveals the payload hash to the time-stamp authority that issued it, and nothing else.

## Alternatives considered

- **The payload's own time alone.** Simple, and enough for a key retired in the ordinary way, which is why it still decides there. After a compromise it proves nothing.
- **A sealed key-list snapshot inside each package.** It would tell the checker what the company said about its keys when it made the package. It cannot say what the company learned later, such as a compromise, and it is presented by a party to the dispute.
- **Anchoring the period statement only.** One token per period is cheaper, and a record in an anchored period is covered by the statement's root. It leaves intents and withdrawals between closes unanchored, and an intent is usually what a dispute turns on. A producer may still anchor statements only; this RFC allows an anchor on any sealed object.

## Questions for comment

1. **JWK shape.** Each key carries its JWK in a `jwk` member. Should each row instead be a JWK itself, with `kid` set to the key ID and the SPR members beside it, so a standard JWKS library reads the list as it is?
2. **Fail or report.** A seal outside its window is reported, and fails only with `--key-windows`. Should a seal under a revoked key with no verified anchor fail the package outright?
3. **Where anchors live.** A time-stamp authority answers after the row is written, and adding an `anchor` to a row later changes the file the manifest hashed. Should anchors live in their own file (`anchors.jsonl`, keyed by payload hash), so they can be added after sealing?
4. **Reason codes.** Are the four RFC 5280 names the right set, or is `key_compromise` against everything else enough?
5. **Signing the list.** The list is trusted because it is served from the company's domain over HTTPS. Should it also be sealed by the company's current key, so a copy kept by a provider can be checked later?

## Changes during comment

- 9 December 2026: section 3 and this RFC state that the key ID is the SHA-256 of the base64 text of the DER, with a worked example. A provider's independent checker first hashed the DER bytes and got a different ID.

## Decision

Open.
