# RFC 0002: Consent rules a checker works out for itself, with vectors that must fail

- **Status:** accepted on 29 December 2026; in `SPEC.md` section 5.1 from release 0.7.0
- **Proposed by:** a representative of Luca
- **Opened:** 29 November 2026
- **Draft it targets:** draft 1
- **Type:** an addition. Every record sealed under draft 1 still checks. A record whose own consent claims are false, which no conformant producer seals, would fail.

## What it changes

Today a record reports its own consent check (`consent.within_consent` and `consent.checks`), and section 5 says only that a producer SHOULD run the checks before paying. A checker reads the claim and cannot tell whether it is true. This RFC names each consent rule with an ID, and requires a checker to work each rule out from the sealed intents, withdrawals and records, instead of reading the record's claim. A checker MUST report every payment that breaks a rule, by its rule ID, and MUST fail a package in which a record claims a rule was kept when it was not.

It also adds test vectors that must fail: one or more for every rule. An implementation that passes the positive vectors and accepts a payment that breaks a rule does not conform.

## Why

A second implementation is only as trustworthy as the checks it cannot skip. With positive vectors alone, a checker that accepts everything passes. A dishonest or faulty producer can also seal `within_consent: true` on a payment that was over its cap, and every checker today accepts it. Recomputing each rule from sealed facts makes the record's claim checkable by anyone, with no need to trust the producer.

## The rules

Each rule is worked out from sealed payloads only. Times are compared as instants; amounts as integers in minor units. A rule applies to the current version of each outflow made under an intent (the version no other version supersedes), except M1 and B1, which apply to every version.

| ID | Name | The rule | Example that breaks it |
|---|---|---|---|
| C1 | `declared_before_payment` | The payment was made after its intent was declared, allowing 120 seconds of clock difference | Paid at 16:50, intent declared at 17:00 |
| C2 | `before_intent_expiry` | The payment was made before its intent expired | Intent expired 24 October; paid 25 October |
| C3 | `not_withdrawn` | The payment was made before any sealed withdrawal of its intent | Intent withdrawn at 09:00; paid at 10:00 |
| C4 | `within_intent_cap` | The payment is in the cap's currency and no more than the cap | Cap 300000 USDC; paid 300001, or paid in EURC |
| C5 | `payee_matches_intent` | Where the intent names a payee, the payment went to that payee. Wallet addresses, domains and email addresses are compared without regard to case | Intent names `wallet:0xabc…01`; paid `wallet:0xdead…02` |
| C6 | `nonce_used_once` | An intent nonce binds one payment only; a second payment bound to the same nonce is a replay | Two payments, both bound to sequence 0 of one intent |
| C7 | `within_intent_total` | All the payments made under one intent add up to no more than its cap | Cap 300000; payments of 200000 and 150000 |
| C8 | `invoice_paid_once` | One invoice from one payee is paid by one payment only | Invoice INV-1042 from the same payee paid twice |
| C9 | `within_mandate_period` | Where the intent names its mandate's dates (`mandate.valid_from`, `mandate.valid_until`), the payment was made inside them | Mandate ended 21 October; paid 22 October |
| I1 | `intent_id_unique` | One intent ID is sealed with one content only | `int_…001` sealed twice, with different caps |
| B1 | `bound_only_with_the_intent_nonce` | A record says `bound` exactly when the nonce the rail recorded is the intent nonce (section 5) | Says bound; the nonce is not the intent's |
| M1 | `claims_match_the_facts` | A record that says a rule (C1 to C4) was kept, or that the payment was within consent, is right | Claims `within_intent_cap: ok` on a payment over the cap |

For C7, payments are taken in order of `occurred_at`, then `record_id`; the rule is broken by the first payment that takes the total over the cap, and by each one after it. A payment over the cap on its own breaks C4, not C7.

For C8, the payee is `counterparty_ref.identifier` where the record has one, and otherwise the `counterparty` name. Two versions of one payment are not two payments.

**Facts the set cannot settle.** Where a record gives no time (`occurred_at` is null), C1, C2, C3 and C9 cannot be worked out; where the intent names a payee and the record names none, C5 cannot. A checker MUST report these as unsettled, by rule ID, and MUST NOT report them as kept or broken.

**An outflow with no intent.** Where the current version of an outflow names no intent, or names one that is not in the set, none of C1 to C7 and C9 can be worked out. A checker MUST report each of them as unsettled for that payment, and MUST also count such outflows on their own, so that a payment with nothing declared before it is never silent. A payment received (an inflow) is not counted.

## The change to `SPEC.md`

A new section 5.1, "Consent rules", with the table above, and these requirements:

- A checker MUST work out each rule from the sealed intents, withdrawals and records it is given, and MUST NOT take a record's `consent` member as evidence that a rule was kept.
- A checker MUST report each payment that breaks a rule, with the rule's ID, each rule it cannot settle, and each outflow with no intent.
- A checker MUST fail a package in which a record claims a rule was kept, or claims `within_consent: true`, when the facts show the rule was broken (M1), or says `bound` when it is not (B1).
- A package can be intact (every seal and core field checks) and still hold a payment that breaks a rule: a book records what happened, including a payment made outside its intent. A checker reports the two separately.

In section 9, Conformance: a checker conforms when it also gives the same violations, misstatements and unsettled rules as each case in the consent vectors.

## Compatibility

Records sealed under draft 1 still check. The SDKs seal their consent claims worked out the same way, with the same 120 seconds of clock difference, so their records do not break M1. A record sealed by another producer that claimed a rule it broke would now fail; such a record is wrong, and the failure is the point of this RFC.

The reference library, the SDKs and both checkers implement this RFC from version 0.3.0, ahead of the decision, so it can be reviewed against real books. The rule IDs and names are provisional until the RFC is decided.

## Test vectors

`packages/spr/vectors/proposed.json`, section `consent_cases`: 23 cases, at least one breaking each rule above, each with the rule IDs a checker must report, and three for payments with no intent. Run them with `spr-verify --vectors --proposed` or `python -m spr --vectors --proposed`. They join `vectors.json`, and conformance, when this RFC is accepted.

## How a checker reports

`spr-verify` and `python -m spr` list each broken rule as `BREAKS rule C4 (within_intent_cap): <record> <detail>`, and each outflow with no intent as `NO INTENT`. Whatever the exit code, their last line counts the findings, for example `Consent rules (RFC 0002, proposed): 1 rule broken, 2 outflows with no intent`, so that a run with no flag cannot read clean when a rule was broken. With `--consent` they exit with code 3 when the package is intact but a payment breaks a rule or an outflow has no intent; otherwise they exit 0, as before, since a book may truthfully record a payment made outside its intent. A check that fails still exits 1. `verifyPackage` and `verify_package` return the findings in `consent`.

## Security and privacy

No new data is sealed or shared. The rules read only what a package already holds. A checker reports a payee or invoice reference it finds in a record, which the package already shows to whoever holds it.

## Alternatives considered

- **Keep the checks a producer SHOULD run, and trust the claim.** That leaves no way to tell an honest book from a dishonest one.
- **Make every rule a reason to fail the package.** A book must be able to record a payment that was made outside its intent; that is evidence finance needs. So a broken rule is reported, and only a false claim fails the package.
- **Per-payment caps only.** Section 5 defines the cap as "the most the agent may pay under it", which is a total across payments; C7 makes that checkable.

## Questions for comment

1. Should 120 seconds of clock difference be fixed by the format, or set by each book and sealed in it?
2. Should C5 be broken, rather than unsettled, when the intent names a payee and the record names none?
3. Should C7 count refunds against the total?
4. Should an outflow with no intent break C1, rather than leave C1 to C7 and C9 unsettled? *Answered in comment: no. An absence and a contradiction are different findings, and finance needs to tell them apart. They stay unsettled.*
5. Should `--consent` also exit with 3 when an outflow has no intent? *Answered in comment: yes, since a payment with no intent is the one finding nobody should pass silently. Adopted in 0.3.3.*

Comment on the pull request that adds this file, or write to hello@luca.network.

## Changes during comment

- 29 November 2026, after review: an outflow with no intent, or naming one that is not in the set, is reported as unsettled on C1 to C7 and C9 and counted on its own; before, it produced no finding at all. The checkers' last line now counts the consent findings whatever the exit code. Three test cases added. Questions 4 and 5 added.
- 29 November 2026, after comment on questions 4 and 5: an outflow with no intent stays unsettled; with `--consent`, it exits with 3. In 0.3.3.

## Decision

Accepted on 29 December 2026, with the changes made during comment, and adopted into draft 1 as `SPEC.md` section 5.1.

Reasons. A checker that only reads a record's own consent claim cannot tell an honest book from a dishonest one, and with positive vectors alone a checker that accepts everything conforms. The rules close both gaps using facts the format already seals. Every rule has been worked out by the reference checkers since version 0.3.0, and the comment period confirmed how a missing intent and the final count are reported.

The open questions are settled as the text above stands. The 120 seconds of clock difference is fixed by the format, so every checker gives the same answer on the same set. C5 is unsettled, never broken, when the record names no payee, since a missing fact is a different finding from a contradiction. C7 counts the outflows made under the intent, and a refund is not netted against the total in this draft.

The 23 cases move from `proposed.json` to `vectors.json` and are part of conformance from release 0.7.0. The checkers report the rules as `Consent rules (section 5.1)`. Records sealed under draft 1 by a conformant producer still check: the SDKs seal their claims worked out the same way. A record that claims a rule it broke fails, as it has in the reference checkers since 0.3.0.
