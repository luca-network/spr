# RFC 0007: Post-quantum seals, Ed25519 and ML-DSA together

- **Status:** open for comment until 4 January 2027
- **Proposed by:** a representative of Luca
- **Opened:** 7 December 2026
- **Draft it targets:** draft 1 (new algorithm names and seal members; nothing already sealed changes)
- **Type:** an addition of two seal algorithms and one key member. A design question is attached to each choice below.

## What it changes

A company can seal with a composite key: an Ed25519 key and an ML-DSA key (FIPS 204) held together. A composite seal carries both signatures, and it is good only when both verify. Records already sealed with Ed25519 stay as they are, and a company moves to a composite key with the key handover the format already has (section 3).

## Why

An SPR record is evidence that has to hold for years: seven by default under the hosted retention policy, and longer where a company's own rules ask. A signature scheme that can be forged during that time weakens every record it sealed.

NIST's transition plan for post-quantum cryptography (NIST IR 8547, final, 27 October 2026) deprecates EdDSA, with RSA and ECDSA, after 2030, and disallows it under NIST standards and guidelines after 2035. CNSA 2.0, the NSA's suite for national security systems, names ML-DSA-87 for signatures. A record sealed in 2029 and kept for seven years would still need checking in 2036.

Two things make this the time to settle the format, ahead of any implementation:

- Since 0.3.4, a reader that meets a seal algorithm it does not know fails the seal (section 3). A record sealed under a new algorithm fails closed in any reader from 0.3.4 on, instead of being misread as Ed25519.
- Node.js (from 24.7) and several libraries now verify ML-DSA, so a checker can be written today.

## The change

### Algorithms

Two new values of a seal's `algorithm`:

| Algorithm | Classical part | Post-quantum part |
|---|---|---|
| `ed25519+ml-dsa-65` | Ed25519, as `ed25519-digest` | ML-DSA-65 |
| `ed25519+ml-dsa-87` | Ed25519, as `ed25519-digest` | ML-DSA-87 (the CNSA 2.0 parameter set) |

Both parts sign the same message: the UTF-8 text `luca.seal/1:` followed by the payload hash, as `ed25519-digest` does today. The ML-DSA part is pure ML-DSA (FIPS 204) over that message with the context string `luca.seal/1`. HashML-DSA is not used.

A key service that signs only short messages can make both parts, since the message is 76 bytes.

### The seal

| Member | Meaning |
|---|---|
| `payload_sha256`, `key_id`, `algorithm` | As in section 3; `key_id` names the composite key |
| `signature` | The Ed25519 signature, base64 |
| `pq_signature` | The ML-DSA signature, base64 |

### The key

A composite key in the company's list of keys has the members of an Ed25519 key, plus:

| Member | Meaning |
|---|---|
| `algorithm` | `ed25519+ml-dsa-65` or `ed25519+ml-dsa-87` |
| `pq_public_pem` | The ML-DSA public key, as a PEM SubjectPublicKeyInfo |

Its `key_id` is `composite:` followed by the first 16 hexadecimal characters of the SHA-256 of the Ed25519 SubjectPublicKeyInfo (DER) followed by the ML-DSA SubjectPublicKeyInfo (DER). A different ML-DSA key under the same Ed25519 key is then a different key.

### Checking a composite seal

The hash MUST equal `payload_sha256`; `key_id` MUST name a composite key whose algorithm is the seal's (or the registered algorithm, section 3); the Ed25519 signature MUST verify with `public_pem`; and `pq_signature` MUST verify with `pq_public_pem`. The seal is good only when all four hold. A checker reports which part failed.

### Moving to a composite key

A company hands over from its Ed25519 key to a composite key with a `rotation` member (section 3), sealed by the Ed25519 key. The handover names the composite key's `key_id` in `to`, and gives both public keys. From then on the book seals with the composite key. Records sealed before stay checkable with the Ed25519 key.

### Text for `SPEC.md`

In section 3, after the two algorithms: the two composite algorithms, the `pq_signature` member and the composite key, as above. In section 9, Conformance: a checker that claims composite seals gives the same results as each case in the composite vectors; a checker that does not claim them fails every composite seal, as section 3 already requires.

## Compatibility

Records sealed under draft 1 still check. A composite seal fails in a reader from 0.3.4 on that does not implement this RFC, which reports the algorithm as unknown. A reader before 0.3.4 would check the Ed25519 part alone and pass it. That part is a genuine Ed25519 signature by the company, so the reader still identifies the company correctly; it checks less than the seal offers. No identifier, nonce or Merkle construction changes.

## Test vectors

Keys from fixed seeds: the published Ed25519 test key 1 of RFC 8032, and ML-DSA-65 and ML-DSA-87 keys generated from 32-byte seeds given in the vectors. Signatures use ML-DSA's deterministic variant, so a conforming signer reproduces them.

1. A record sealed with `ed25519+ml-dsa-65`: verifies.
2. The same seal with one bit of `pq_signature` changed: fails, post-quantum part.
3. The same seal with one bit of `signature` changed: fails, classical part.
4. The same seal with `pq_signature` removed: fails.
5. The same seal relabeled `ed25519-digest`, checked against the composite key: fails, since the key's registered algorithm decides (section 3).
6. A record sealed with `ed25519+ml-dsa-87`: verifies.
7. A handover from an Ed25519 key to a composite key, sealed by the Ed25519 key: good; earlier records still check.

To be added to `packages/spr/vectors/proposed.json` with the implementation, in the format RFC 0002 uses.

## Security and privacy

- Both signatures must verify, so the seal is as strong as the stronger of the two: an attacker has to forge Ed25519 and ML-DSA.
- An ML-DSA-65 signature is 3,309 bytes and its public key 1,952 bytes (ML-DSA-87: 4,627 and 2,592). Each record grows by about 4.4 KB in base64 with ML-DSA-65, and 6.2 KB with ML-DSA-87. A book of a million records grows by 4.4 GB or 6.2 GB.
- The keys are new key material for the company to protect. A key service that holds ML-DSA keys keeps the private key out of the book's folder, as for Ed25519 today.
- Records sealed with Ed25519 before a move keep only Ed25519's protection. What shows they existed before Ed25519 could be forged is evidence of time: RFC 3161 timestamps over the Merkle root of a period statement (RFC 0003) or an evidence bundle. This RFC does not add timestamps to the format; question 4 asks whether it should.

## Alternatives considered

- **ML-DSA alone.** Smaller than a composite and enough against a quantum attacker. It drops the protection Ed25519 gives if a flaw is found in ML-DSA, which is newer and has had less study. A composite keeps both until the field settles; question 3 asks when to allow ML-DSA alone.
- **A list of signatures, any one of which may be checked.** Simpler for readers, and weaker: a reader that checks only the Ed25519 signature gets no post-quantum protection. The composite makes both parts mandatory.
- **SLH-DSA (FIPS 205).** Its security rests on hash functions alone, but its signatures are 7.8 KB to 49 KB, which matters at thousands of records a day.
- **Waiting.** Records sealed before a change keep the old algorithm for their whole life, so each year of waiting adds a year of records sealed only with Ed25519.

## Questions for comment

1. Should both composite algorithms be defined now, or ML-DSA-87 alone, to follow CNSA 2.0 directly?
2. Should the ML-DSA part sign the same `luca.seal/1:` message as Ed25519, or the canonical JSON itself? The digest message suits key services that sign only short messages; the canonical JSON follows `ed25519` more closely.
3. When should a seal with ML-DSA alone be allowed: never in draft 1, from a fixed date, or when a company chooses?
4. Should a later RFC bring RFC 3161 timestamps of period statements into the format, so a book shows when its Ed25519 records existed?
5. Is the `composite:` key ID the right form, or should a composite key keep its Ed25519 key ID and name the ML-DSA key separately?

## Decision

To be filled in by the editor, with reasons.
