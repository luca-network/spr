# RFC 0009: Settlement grade

- **Status:** open for comment until 8 January 2027
- **Proposed by:** a representative of Luca
- **Opened:** 9 December 2026
- **Draft it targets:** draft 1
- **Type:** an addition: one optional member on a record, and one rule a checker applies. Nothing already sealed changes.

## What it changes

A record can say how firm its evidence that the money moved is, in `settlement_grade`:

| Grade | Meaning | What the record must show |
|---|---|---|
| `self_reported` | the agent or producer says the payment settled | nothing more |
| `rail_confirmed` | the rail, a processor or a facilitator confirmed it | `settlement_grade.confirmed_by`, naming who |
| `rail_anchored` | the payment is on a public ledger anyone can read | `evidence` with `kind` `onchain`, the `chain` and the `tx_hash`, which is the record's own `source.id` |

A record with no `settlement_grade` is `self_reported`. A checker fails a record that claims a firmer grade than it shows (rule G1), and counts it as `self_reported`.

## Why

An SPR record is the company's own account of a payment, sealed with its key. The seal proves who wrote the record and that it has not changed since. It says nothing about whether the payment happened. A record an agent sealed from its own report and a record of a transfer anyone can find on a public chain look the same to a reader today.

That difference matters when the record is used for something. A company that refunds a float only for spend that is accounted for, an auditor deciding how much to test, and a dispute provider weighing evidence all need to know which payments rest on the agent's word and which rest on the rail. Above a certain amount, a company will want the rail's word.

The grade is the producer's statement, and a checker holds it to what the record shows. A `rail_anchored` record gives a transaction a reader can look up for itself. A `rail_confirmed` record names who confirmed it, so a reader knows whom to ask.

## The change

### The member

`settlement_grade` is an object:

| Member | Meaning |
|---|---|
| `grade` | `self_reported`, `rail_confirmed` or `rail_anchored` |
| `confirmed_by` | for `rail_confirmed`: who confirmed the settlement, such as `stripe`, a card issuer or an x402 facilitator |

### Rule G1

A record claims no firmer grade than its facts show:

- `rail_confirmed` names who confirmed it in `confirmed_by`;
- `rail_anchored` gives `evidence.kind` `onchain`, `evidence.chain` and `evidence.tx_hash`, and the transaction is the record's own `source.id` (compared without regard to case);
- the grade is one of the three.

A record that breaks G1 fails the package, as a record that claims a consent rule it broke does (RFC 0002, rule M1). A checker MUST NOT fail a record for stating no grade.

### What a checker reports

The current version of each record, counted by grade. Given a grade to require (`--min-grade` in the reference checkers), a checker lists the outflows below it and exits with 3 when there are any, so a company or an auditor can require the rail's word for what it relies on. The amount from which a company requires a grade is the company's policy, outside the format.

### The SDKs

A book writes `rail_anchored` when the payment's evidence is its own transaction on a named chain, and `rail_confirmed` when the caller says who confirmed it (`confirmed_by`). Otherwise it writes nothing, which reads as `self_reported`.

## The change to `SPEC.md`

Section 6 gains the member and rule G1. Section 9 adds the vectors below.

## What it does not prove

`rail_anchored` says the record points at a transaction on a public chain. It does not say the checker looked it up: a reader that relies on it looks up the transaction and compares the amount, the parties and the time. `rail_confirmed` names who confirmed it; the confirmation itself stays with that party. Neither grade says the payment was within the company's rules.

## Compatibility

The member is optional, and a record without it checks as before. Checkers before 0.5.0 keep the member, since the seal covers it, and do not apply G1.

## Test vectors

`vectors/proposed.json` gains `settlement_grades` and `settlement_grade_cases`: ten record payloads with the grade each supports and whether its claim holds. Five must fail: `rail_confirmed` naming nobody; `rail_anchored` with a provider reference, with no chain, and pointing at another transaction; and a grade the format does not have.

## Security and privacy

`confirmed_by` names a company the payer deals with, which the record's rail and counterparty usually reveal already. The grade adds no personal data.

## Alternatives considered

- **A number from 0 to 2.** Shorter, and less readable in a record a person may open. The names say what each grade means.
- **More grades,** such as one for a bank statement match. A statement match is a reconciliation finance makes after the fact, recorded in the books; the grade describes the evidence the record carries when it is sealed.
- **The checker looking up the chain.** It would make `rail_anchored` a fact the checker established. It would also make every checker depend on a chain node or a provider, and SPR's checkers run offline. A profile on top of SPR can add the lookup.

## Questions for comment

1. **Should `rail_confirmed` carry the confirmation's own reference** (a processor's event ID, a facilitator's receipt), so a reader can ask for that exact item?
2. **Should a grade be allowed to rise in a later version** of the same record, once the rail confirms what the agent reported? Today a new version with the firmer grade does this, as any correction does.
3. **Is the transaction-equals-`source.id` test right for every chain?** It assumes the rail's reference is the transaction hash, which holds for x402 on EVM chains.

## Changes during comment

None yet.

## Decision

Open.
