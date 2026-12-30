# RFC 0005: Selective disclosure, sharing a payment's evidence without its price terms

- **Status:** deferred on 29 December 2026
- **Proposed by:** a representative of Luca
- **Opened:** 29 November 2026
- **Draft it targets:** a later draft (this changes what a seal covers)
- **Type:** a design question. No implementation; this RFC asks which design to take before anything is built.

## The problem

An intent can hold the exact terms of a purchase, and a package shares whole payloads. A merchant answering a dispute, or a company showing a counterparty that a payment was inside its cap, has to hand over everything: the price terms, the purpose and the other members. Many will refuse, and evidence that nobody shares does not help anyone.

A party should be able to prove, for example, that a payment was inside its intent's cap, without showing the price terms or the purpose.

## What it needs

1. **Commitments per member.** Today a seal covers the hash of the whole payload, so a checker needs every member to check it. A payload whose members are each committed separately (a salted hash per member, as in SD-JWT) lets a party reveal some members and keep others hidden, while the seal still checks.
2. **A disclosure.** The members revealed, with their salts, and the hashes of the members kept back.
3. **Which members can be hidden.** Core fields (section 5 and section 6) would stay revealed in every disclosure, since every check depends on them. Purpose, exact terms, counterparty details and classifications could be hidden.

## The hard part

Proving "the amount is no more than the cap" while hiding *both* numbers needs a zero-knowledge range proof. That is heavier than anything SPR uses now. This RFC proposes revealing the amount and the cap and hiding the rest, which covers the common case: a payment's size is shown, its terms are not.

## Compatibility

Committing to each member changes what a seal covers, so it needs a new draft. Records sealed under draft 1 stay checkable as they are. A producer could seal both forms during a transition.

## The tension with audit

An auditor needs to see everything. A disclosure is for counterparties and dispute reviewers; a company's auditor still receives the whole record. The format should make that difference plain, so that no one mistakes a disclosure for the full record.

## Questions for comment

1. Salted commitments per member (SD-JWT style), or a Merkle tree over members?
2. Which members must always be revealed?
3. Is revealing the amount and the cap enough, or is a range proof needed from the start?
4. Should a dispute package (section 8.1) be able to carry a disclosure in place of the buyer's whole intent?

Comment on the pull request that adds this file, or write to hello@luca.network.

## Decision

Deferred on 29 December 2026. Selective disclosure is not added to draft 1.

Reasons. Each design in this RFC changes what a seal covers, so it can only go into a later draft, and nothing has been built. The RFC stays in the repository as the starting point for that draft.
