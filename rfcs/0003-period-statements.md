# RFC 0003: Period statements, so a verifier can tell a record is missing

- **Status:** deferred on 29 December 2026
- **Proposed by:** a representative of Luca
- **Opened:** 29 November 2026
- **Draft it targets:** draft 1
- **Type:** an addition: a new sealed object and two new package files. Nothing already sealed changes.

## What it changes

A company seals, for each accounting period, a statement of the records dated in it: how many there are, the Merkle root over them, and the totals by currency and direction, naming the statement of the period before by its hash. A package for a period carries its statement, and a checker MUST confirm that the records dated in the period are exactly the ones the statement counts.

## Why

A package manifest proves nothing in the package was changed. It cannot prove nothing was left out: a package that omits a payment is as consistent as one that holds it. For finance and audit, completeness is one of the assertions that has to be tested. Without a period statement, "these are all the records for October" is a claim. With one, a verifier can check it: a record left out, or one dated in October and sealed after October closed, changes the count or the root.

## The statement

`luca.period/0.1`, sealed with the company's key:

| Member | Meaning |
|---|---|
| `schema` | `luca.period/0.1` |
| `entity` | the company |
| `from`, `to` | the period's first and last days, `YYYY-MM-DD`, in the book's time zone |
| `time_zone` | the book's time zone |
| `closed_at` | when the statement was sealed, an ISO 8601 instant with its offset |
| `version`, `supersedes` | 1 and null for the first statement of a period; a restatement has the next version and the payload hash of the statement it replaces |
| `records` | `{ count, root }`: how many records (every version) have `settled_on` in the period, and the Merkle root over their payload hashes in order of record ID (the records root of section 4) |
| `totals` | for the current version of each payment in the period, by currency and direction: `{ currency, direction, amount_minor, payments }`, sorted by currency then direction |
| `previous` | `{ sha256, to }`: the payload hash of a statement of the period before, and its last day; null for the first period |
| `reason` | in a restatement, why it was restated |
| `producer` | what sealed it |

## The rules

| ID | Name | The rule | Example that breaks it |
|---|---|---|---|
| P1 | `period_sealed` | The statement is sealed with the company's key | A statement whose seal does not check |
| P2 | `period_fields` | The statement has its core fields, and the period ends on or after the day it starts | `from` 31 October, `to` 1 October |
| P3 | `period_records_complete` | The records dated in the period are exactly the ones the statement counts: the same number and the same Merkle root | A record left out; a record dated in October sealed after October closed; one record swapped for another |
| P4 | `period_totals` | The totals are the sum of the current version of each payment dated in the period | Totals one cent different from the records |
| P5 | `period_chain` | A statement names a statement of the period before by its payload hash | November names a different October |
| P6 | `period_contiguous` | Each period starts the day after the one before ends: no gap and no overlap | November ends 30 November; the next statement starts 5 December |
| P7 | `closed_by_a_closing_key` | The statement is sealed by a key the company gave the closing role, which sealed no record dated in the period | October closed by the agent's own key, which sealed October's payments |

A statement may name any version of the statement before it, since a later restatement does not change what was closed.

## Restatements

A record dated in a closed period and sealed after it closed makes the statement out of date, and a whole-book check fails P3. That is intended: a change after close should be visible. The company seals a restated statement with a reason. It names the statement it replaces (`supersedes`) and keeps the same `previous`. The statements after it stay valid.

## Who closes a period

A company gives one of its keys the job of closing periods. The book's key seals a grant, `luca.key-role/0.1`, and the key row in `keys.jsonl` carries it as `delegation: { payload, seal }`:

| Member | Meaning |
|---|---|
| `schema` | `luca.key-role/0.1` |
| `from` | the company's key that gives the role, and seals the grant |
| `to`, `to_public_pem` | the key given the role |
| `role` | `closing`, the only role so far |
| `at`, `entity` | when, and for which company |

A grant gives a key a job. The giving key stays the book's key, and every key still descends from the company's key, so a verifier given the company's key trusts the closing key through the grant. A key with a role cannot give one.

A closing key seals period statements and nothing else. A record, intent, withdrawal, check or manifest sealed by a closing key fails the package. P7 applies to each statement no restatement replaced: it must be sealed by a key with the closing role, which sealed no record dated in its period. A statement that breaks P7 is reported and counted, as a broken consent rule is, since a book may truthfully hold a month its agent closed. With `--consent`, a checker exits with 3 when one does.

**What P7 proves.** That the closing key is a different key from those that sealed the period's records, and that the company's key gave it the role. It does not prove who holds the closing key: an agent holding the company's key could give the role to a second key of its own. A verifier who needs to know the closing key is finance's gets finance's public key from finance and checks with `--closing-key`: every statement in force must then be sealed by that key.

**A stronger control, as a profile.** A second signature on each statement, from a person in finance, is stronger again, but it brings people, sign-in and approval into the format. It belongs in a profile on top of SPR, which a company or its auditor can require, and stays out of the format itself.

## The change to `SPEC.md`

- Section 8: two package files. `period.json` is `{ period, seal }`, the statement for the period the package covers. `periods.jsonl` holds the statements before it, one per line as `{ payload, seal }`.
- A new section 8.2, "Period statements", with the statement and the rules above. A checker MUST check the seal of every statement (P1). For `period.json` it MUST check P2 to P4 against the package's records. In an export of a whole book, it MUST check P2 to P4 for each statement in `periods.jsonl` that no other statement replaces. Where it holds more than one statement, it MUST check P5 and P6.
- Section 3: a key row MAY carry a grant of a role (`delegation`), sealed by the key that gives it. A checker MUST check the grant's seal, and MUST fail a package in which a key with the closing role sealed anything other than a period statement. It MUST report each statement in force that breaks P7, and MUST NOT fail the package for it.

## What it does not prove

A company can still leave a payment out before it seals a statement. The statement makes later omissions detectable and gaps between periods visible. P7 shows which key closed a period and that it was not a key that sealed the period's records; it shows who holds that key only when the verifier checks with finance's own public key (`--closing-key`). It does not replace reconciling to the rail itself (a wallet's on-chain history, a processor's balance), which is how an auditor tests completeness against an outside source. The statement gives that reconciliation a fixed, sealed list to work from.

## Compatibility

Nothing already sealed changes. A package with `period.json` or `periods.jsonl` needs a checker from version 0.3.0; earlier checkers refuse those names, as they refuse any file they do not know.

The reference library, the SDKs and both checkers implement this RFC from version 0.3.0, ahead of the decision: `book.closePeriod(from, to, { reason })` and `book.exportPeriod(from, to, folder)` in JavaScript, and `close_period` and `export_period` in Python. From 0.3.3, `book.addClosingKey(publicKey)` (Python: `add_closing_key`) gives finance's key the closing role, and `closePeriod(from, to, { closingKey })` (Python: `closing_key=`) seals the statement with it; closing a period again with the closing key restates it with the same records. A checker before 0.3.3 reads a key with a grant as a key with no handover. The names are provisional until the RFC is decided.

## Test vectors

`packages/spr/vectors/proposed.json`, sections `period_cases` and `period_chains`: statements built from fixed records, each with the rule IDs a checker must report. They include a record left out, a record added after close, a swapped record, wrong totals, a period that ends before it starts, a broken chain, a gap, an overlap and a restatement. Section `closing_cases`, for P7, uses RFC 8032's test keys 1, 2 and 3: a period closed by the closing key, by the key that sealed the records, by a key handed over to, by a closing key that also sealed records, by a key that granted itself the role, and a period closed by the agent's key and restated by the closing key; and an intent sealed by a closing key.

## Security and privacy

A statement holds counts, hashes and totals, which reveal the size of a company's agent payments in each period to whoever holds the package. It holds no payee or purpose.

## Alternatives considered

- **A count in the package manifest.** It would describe one export, and not the period, and would not chain from one period to the next.
- **A running hash over every record ever sealed.** It proves order as well as completeness, but it does not match how finance closes and reports, by period, and one late record would change every later value.
- **Anchoring each statement in a public log or on a chain.** It would make a statement's time independent of the company. It can be added later as optional evidence on the statement, and is left out of this RFC.

## Questions for comment

1. Should a statement be required before a book's records for a period can be posted to the general ledger?
2. Should `totals` also be given by account?
3. Should a statement carry an independent timestamp (RFC 3161), as records can?
4. Who may close a period? *Answered in comment, and adopted in 0.3.3 as P7 above:* the format takes the one option a checker can test from sealed data alone, a key that sealed no record in the period, given the closing role by the company's key so that it stays in the company's chain of keys. A second signature from finance belongs in a profile.
5. Should P7 fail a package outright, rather than be reported and counted?

Comment on the pull request that adds this file, or write to hello@luca.network.

## Changes during comment

- 29 November 2026, after review: question 4, on who may close a period, and a sentence on what a statement shows about the closing key until it is decided.
- 29 November 2026, after comment on question 4: rule P7, key roles (`luca.key-role/0.1`), the closing key, and `--closing-key`. Seven test cases added. Question 5 added.

## Decision

Deferred on 29 December 2026. Period statements are not added to draft 1.

Reasons. Question 5, whether P7 should fail a package outright, is still open, and the answer changes what conformance would require. The reference checkers keep accepting `period.json` and `periods.jsonl` and reporting rules P1 to P7, and the cases stay in `proposed.json`, apart from conformance, so books that already close periods keep checking.
