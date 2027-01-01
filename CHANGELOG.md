# Changes

Versions apply to all four packages together: `@luca-network/spr`, `@luca-network/spr-sdk`, `@luca-network/spr-mcp` and `spr-sdk` for Python. The format is draft 1 throughout (`spr/draft-1`); a book written by any of these versions opens in any other.

## 0.7.2 (January 2027)

- **The authorization a purchase was made under.** A record may carry `authorization_reference`, `{ scheme, value }` in the shape of UCP's `intent_reference`, naming the authorization a platform or a mandate holds for the purchase. For an AP2 purchase it is the Checkout Receipt's reference under `network.luca.ap2.checkout-mandate.1`, so the company's own sealed copy of the purchase points at the same mandate the merchant and AP2's dispute rules use. The checkers fail a record whose `authorization_reference` has another shape. `vectors.json` has four new cases, three of them must-fail.
- **The SDKs.** `record_settlement` and `seal` take `authorization_reference`; a reference added to a payment sealed without one is taken as it comes, and a different one needs a correction. `ap2CheckoutMandateReference(presentation)` (`@luca-network/spr/ucp`) and `ap2_checkout_mandate_reference` (`spr.ucp`) work out the reference from the closed mandate as AP2 presents it.
- **One payment within a transaction.** The SDK READMEs and RFC 0010 now say that `logIndex` and `source_item` are the log's index in the block, as the node reports it, and never its position in the receipt's list of logs.
- Records without `authorization_reference` check as before, and books written by 0.7.1 open in 0.7.2 and the other way round.

## 0.7.1 (December 2026)

- **Payments within one rail reference (RFC 0010, adopted).** One transaction can pay several parties, such as a batch payout on Base that makes one USDC transfer to each worker. A record may now carry `source.item`, which names one payment within `source.id`: on an EVM chain, the transfer's log index. The checkers identify a payment by entity, rail, `source.id` and `source.item`, so two transfers in one transaction are two payments, each with its own versions and record ID. Where a `rail_anchored` record with a `source.item` has `evidence.log_index`, the two must match. A package that records one rail reference both with and without `source.item` fails. `vectors.json` has seven new cases, five of them must-fail, and `proposed.json` has two settlement-grade cases for the log index.
- **The SDKs.** `record_settlement` and `seal` (JavaScript and Python) take `source_item`; a number is written as text. A book refuses to record one transaction both ways. The chain check (`verifyOnChainSettlement`, and `verifyOnChain` in `withLuca`) takes `logIndex` to read one transfer of a batch, returns `transfer_ambiguous` with the candidate log indexes when two transfers match and none is named, and puts the log index it read in the evidence.
- Records without `source.item` keep their record IDs and check as before, and books written by 0.7.0 open in 0.7.1 and the other way round. RFC 0010 is open for comments until 8 January 2027.

## 0.7.0 (December 2026)

- **The consent rules are part of the format (RFC 0002, accepted).** SPEC.md has a new section 5.1 with the twelve rules (C1 to C9, I1, B1, M1), how a checker reports a rule it cannot settle and an outflow with no intent, and when a package fails. The 23 consent cases move from `proposed.json` to `vectors.json`, so a checker conforms only when it gives the same answers on them. The checkers have worked the rules out this way since 0.3.0; their last line now reads `Consent rules (section 5.1)`.
- **Counting under one intent, in SPEC.md.** Section 5 now states the rule the SDKs apply from 0.6.1: a check against an intent's cap counts the payments already recorded under it and the approvals not yet paid, and a check asked again counts as the same payment only with the same nonce or invoice reference, amount and payee.
- **RFC decisions.** RFC 0002 is accepted. RFC 0003 (period statements) and RFC 0005 (selective disclosure) are deferred: the checkers keep accepting period statements and reporting P1 to P7, and their cases stay in `proposed.json`. RFC 0004 (matched records) is withdrawn; matching a buyer's and a merchant's records is a service built on SPR, which Luca provides in its hosted service. RFC 0006 (a seller-signed price carried as an ERC-8409 quote, proposed in pull request #26) is not adopted as written, and its text is now in `rfcs/`. Each RFC records its reasons.
- Records and books from earlier versions open and check unchanged.

## 0.6.1 (December 2026)

- **The intent cap counts every payment under the intent.** `check_payment` and `record_settlement` (JavaScript and Python) now count the payments already recorded under the intent and the approvals given under it that are not yet paid. Before, each payment was compared with the cap on its own, so three payments of 50.00 each passed a 50.00 cap. A check asked again counts as the same payment only with the same nonce or `invoice_ref`, the same amount and the same payee, and only until that payment is recorded. A recorded payment counts only the payments made before it, so a book's earlier answers do not change. The decline names what is already paid and approved.
- **The settlement network on a record.** A record may carry `settlement_network`, the network the payment settled on as a CAIP-2 chain identifier (`eip155:8453` for Base). `withLuca` writes it on every x402 record, and `record_settlement` takes it as `settlement_network`, or from the evidence's network where that is in CAIP-2 form; a name in another form is refused. `checkSettlementNetwork` (Python: `check_settlement_network`) checks it, and `vectors.json` has seven `settlement_networks` cases, three of them must-fail. Older checkers keep the member, so books written by 0.6.0 and 0.6.1 open in each other.
- **A checker for UCP intent references.** `@luca-network/spr/ucp` (Python: `spr.ucp`) checks an Order's `intent_reference` under the scheme `network.luca.spr.intent-nonce.1` against the sealed intent, its sequence number, the company's public key and any sealed withdrawals, and reports three results: the reference, whether the intent was in force when the Checkout completed, and whether the order was within the intent's limits. `intentReferenceFor` makes the reference. The 19 published vectors are in `packages/spr/vectors/ucp-intent-reference.json` (also packed with the Python package), unchanged from https://luca.network/ucp/schemes/spr-intent-nonce/vectors.json.
- SPEC.md section 9 names the checker's path in this repository.

## 0.6.0 (December 2026)

The x402 changes in this release were contributed by LVL (lvl X, Inc.) in pull request #41, from the first live SPR payment by an outside party, on Base mainnet.

- The README, SECURITY.md and the payee example no longer name version 0.1: the supported version is the latest release, as listed here. Nothing in the published packages changes.
- **A failed x402 payment names its reason.** `withLuca` still returns the response with `res.luca.record` null. It now also sets `res.luca.failure`: `reason` (a sentence, taken from the facilitator's `errorReason` and `errorMessage` when the settlement header carries them), `code`, `http_status`, `error_reason`, `error_message`, `network` and `transaction`. The intent is withdrawn. A facilitator response with `success: false` and a transaction hash is still sealed as `pending`. A resource the seller did not charge for still has `status: "free"` and `failure: null`. A decline before signing still throws `PaymentDeclinedByLuca`.
- **An opt-in chain check, off by default.** `verifyOnChain: true` (or `{ rpcUrl }` / `{ request }`) reads the settlement before sealing. On Base and Base Sepolia the amount is the USDC `Transfer` and the time is the block timestamp, and an intent nonce must show up in `AuthorizationUsed`. The record is then `rail_anchored`. A transfer that does not match is not sealed: `status` is `unverified`, and the intent stays open because the transaction may already be broadcast. With the option off, the quote and the sealing machine's clock are what get sealed, and no node is called. The offline checkers stay offline.
- **`@x402` versions.** Peer dependencies on `@x402/core`, `@x402/evm` and `@x402/fetch` are `>=2.28.0`, so a later 2.x still installs beside the SDK. The tested range (`X402_VERSION_RANGE`) is 2.28.0 through 2.33.0. The tests in this repository install 2.31.0.
- **Base Sepolia.** [`examples/base-sepolia`](examples/base-sepolia/README.md) walks through the faucet, the public facilitator at `https://x402.org/facilitator`, and a mock seller for when the faucet's captcha blocks a headless run.

## 0.5.0 (December 2026)

**New (RFC 0009, open for comment)**
- **Settlement grade.** A record may state how firm its evidence that the money moved is: `settlement_grade` with `self_reported`, `rail_confirmed` (naming who confirmed it in `confirmed_by`) or `rail_anchored` (its own transaction on a public chain, in `evidence`). A record that claims more than it shows fails the package (rule G1); one with no grade is `self_reported`. `checkSettlementGrade` and `settlementSummary` (Python: `check_settlement_grade`, `settlement_summary`).
- **The checkers count records by grade,** and with `--min-grade` (`minGrade`, Python `min_grade`) list the outflows below it and exit with 3 when there are any.
- **A book writes the grade it can show:** `rail_anchored` when the evidence is the payment's own transaction on a named chain (`evidence_type: "onchain"` with `network`), `rail_confirmed` when you pass `confirmed_by`. Otherwise nothing is written.
- RFC 0009's vectors are in `proposed.json`: ten records, five of them claims that must fail.

**Changed**
- Wording in section 3 of the spec: the key ID example names "the key whose Ed25519 seed is…".

## 0.4.0 (December 2026)

**New (RFC 0008, open for comment)**
- **Key windows.** A published key may carry `not_before`, `retired_at`, and `revoked_at` with a `revocation_reason`, and its Ed25519 JWK in `jwk`. A seal carries weight only when the time of what it sealed falls inside its key's window; a good handover also ends the earlier key's window. Seals that carry no weight are listed under "Key windows (RFC 0008, proposed)" and counted; `--key-windows` (Python too) exits with 3 when there are any. `checkKeyWindow`, `sealWeight` and `payloadTimeOf` (Python: `check_key_window`, `seal_weight`, `payload_time_of`).
- **Time anchors.** A sealed row may carry `anchor`, an RFC 3161 time-stamp token over its payload hash. `checkTimeAnchor` (Python: `check_time_anchor`) reads it as `absent`, `binding_failed`, `tsa_not_checked`, `tsa_invalid` or `verified`, and proves a time only under a time-stamp authority certificate you give with `--tsa-cert` (`tsaCerts`, Python `tsa_certs`). ECDSA, RSA and Ed25519 authorities, with ESSCertIDv2 or ESSCertID. A seal under a revoked key carries weight only with a verified anchor dated before the revocation. An anchor that does not bind its payload fails the package.
- **The published key list.** `book.keysDocument()` (Python: `keys_document()`) returns the document to publish at `https://<your domain>/.well-known/spr-keys.json`, every key with its JWK, and a key handed over from retired at the handover. `--keys-document` (`keysDocument`, Python `keys_document`) checks a package against that list: its windows replace the package's own, and its keys are the expected keys unless `--key` is given. `buildKeysDocument` and `checkKeysDocument` (Python: `build_keys_document`, `check_keys_document`).
- The spec states that a key ID is the SHA-256 of the base64 text of the key's DER, with a worked example, since hashing the DER bytes gives a different ID. Nothing about key IDs changes.
- RFC 0008's vectors are in `proposed.json`: nine key rows and eleven anchored and unanchored cases, every anchor outcome among them.

Every package any earlier version made gives the same answer: all the new members are optional.

**Repository**
- `ws` 8.23.0 for the repository's test dependencies, for a high advisory (GHSA-37g9-w4hg-h9qr) in the version `viem` brings in. 8.23.0 was published on 12 November.
- RFC 0007, post-quantum seals, and RFC 0008, key windows and time anchors, are open for comment.

## 0.3.4 (December 2026)

**New**
- **Checks before paying on MPP and AP2.** `@luca-network/spr-sdk/precheck`: `guardMppFetch` wraps the fetch an MPP client uses, so a seller's 402 challenge is checked before the client builds a credential, and a decline throws `PaymentDeclinedByLuca`; `guardAp2` is called before an agent signs a closed AP2 payment mandate. Both take any check function: the book's own limits (`bookCheck`), a hosted Luca account (`lucaCheck`) or a wallet's. The challenge is read in one pass, and one longer than 16 KB is refused.
- **Intents by status.** `book.listIntents({ status, limit, cursor })` (Python: `list_intents`) and the `list_intents` tool list the book's intents with their status (open, matched, expired or withdrawn), so an agent that restarts can find purchases it declared and has not paid or withdrawn.
- **One record in full.** `book.getRecord(recordId)` (Python: `get_record`) and the MCP server's `get_record` tool return a payment's sealed record, whether it is the current version, and every version's `record_id`.
- **Pages.** `book.pageRecords({ limit, cursor, from, to, rail })` (Python: `page_records`) returns a page of payments and a `next_cursor`. The cursor is a position in the book, which only grows, so paging never repeats or skips a payment.

**Changed**
- The MCP server's `list_records` returns a page: `{ records, next_cursor }`, 100 payments by default and at most 1,000, with optional `from`, `to` and `rail`. Before, it returned the whole book as one list. `book.listRecords()` (Python: `list_records`) is unchanged.

**Fixed**
- **A seal under an algorithm the library does not know now fails.** Before, `verifySeal` (Python: `verify_seal`) checked such a seal as if it were Ed25519, so a good Ed25519 seal relabeled with another algorithm's name still verified. Now the seal fails, the result's new `algorithm_known` says why, and the checkers name it. A key registered with its algorithm still decides, whatever the seal says. Section 3 of the spec states the rule, and four conformance cases cover it (`unknown_algorithms` in `vectors.json`). Every seal any of these versions has made is unaffected.

**Repository**
- Test and example dependencies updated: `@openai/agents` 0.22.0, `@langchain/core` 1.4.1, `@x402/core`, `@x402/evm` and `@x402/fetch` 2.31.0, `viem` 2.57.20. Each is a version published at least two weeks before the update, and the lockfile holds nothing newer.
- Dependabot proposes a new version once it has been published for 14 days.
- `cross-spawn` 7.1.2 in the lockfile, for a critical advisory (GHSA-ghv9-86vm-4v8m). It is newer than two weeks; the advisory is the exception. The published packages do not pin it.
- The sealing-speed tests compare the fastest of three batches, so a pause on a busy CI machine does not fail them.

## 0.3.3 (29 November 2026)

After comment on RFCs 0002 and 0003.

**New**
- **A closing key (RFC 0003, rule P7).** The book's key can give another key the closing role: `book.addClosingKey(publicKey)` (Python: `add_closing_key`) seals a grant, `luca.key-role/0.1`, in `keys.jsonl`. Finance keeps the private key and closes the month with it: `book.closePeriod(from, to, { closingKey })` (Python: `closing_key=`). A period the agent closed with its own key, closed again with the closing key, is restated with the same records.
- **P7 in the checkers.** Each statement in force must be sealed by a key with the closing role, which sealed no record dated in the period. One that breaks P7 is listed and counted on the last line; a closing key that sealed anything other than a statement fails the package. `--closing-key` takes finance's public key: every statement in force must then be sealed by it. `checkClosing`, `checkKeyRole`, `keyRoleOf` and `periods` in the result of `verifyPackage` (Python: `check_closing`, `check_key_role`, `key_role_of`).
- Seven test cases for P7 in `proposed.json`, sealed with RFC 8032's test keys.

**Changed**
- `--consent` now exits with 3 for an outflow with no intent and for a period not closed by a closing key, as well as for a broken consent rule.
- `exportPeriod` and `export_period` say whether the period was closed by a closing key (`closed_by_closing_key`). The MCP server's `list_periods` shows which key closed each period.

## 0.3.2 (29 November 2026)

Changes to RFCs 0002 and 0003 during their comment period, after review.

**Changed**
- **An outflow with no intent is never silent (RFC 0002).** A payment made with no intent, or naming one that is not in the set, is now reported as unsettled on C1 to C7 and C9 and counted on its own (`no_intent` in `checkConsent`, `check_consent`, `verifyPackage` and `verify_package`). Before, it produced no finding, and the consent report read clean. A payment received is not counted.
- **The count is printed either way.** The last line of `spr-verify` and `python -m spr` now counts the consent findings whatever the exit code, for example `Consent rules (RFC 0002, proposed): 1 rule broken, 2 outflows with no intent`. `--consent` still decides only whether a broken rule exits with 3.
- Three new consent test cases in `proposed.json`. RFC 0002 gains questions 4 and 5; RFC 0003 gains question 4, on who may close a period.

## 0.3.1 (29 November 2026)

**New**
- **Period tools in the MCP server.** `list_periods`, `close_period` and `export_period` give an MCP client the period statements of RFC 0003: list the closed periods, seal a statement for the next one, and export one period with its statement under a sealed manifest. Exports go under the export folder by name, as other exports do.

**Documentation**
- Running the Python tests from the repository needs `cryptography` and, on Windows, `tzdata` installed first. `pip install spr-sdk` installs both.

## 0.3.0 (29 November 2026)

Two proposals open for comment, implemented so they can be reviewed against real books. The format is still draft 1, and every book written by an earlier version opens unchanged. The version is 0.3.0 because a package may now hold two new files (`period.json`, `periods.jsonl`), which checkers before 0.3.0 refuse. A book that doesn't use them exports exactly as before.

**New**
- **Consent rules, worked out by the checker (RFC 0002).** The checkers no longer take a record's word that its payment kept to its intent. From the sealed intents, withdrawals and records they work out each rule, named by ID: C1 declared before payment, C2 before expiry, C3 not withdrawn, C4 within the cap, C5 to the payee the intent named, C6 one nonce one payment, C7 within the intent's total, C8 one invoice one payment, C9 inside the mandate's dates, I1 one intent ID one content, B1 bound only with the intent nonce, M1 claims match the facts. A payment that breaks a rule is reported by rule ID; a record that claims a rule it broke fails the package. `checkConsent` and `check_consent`, and `consent` in the result of `verifyPackage` and `verify_package`.
- **Consent findings.** `spr-verify` and `python -m spr` list each payment that breaks a consent rule as `BREAKS rule C4 (within_intent_cap)`. With `--consent` they also exit with 3 when the package is intact but a payment breaks a rule; without it the exit codes are as before.
- **Period statements (RFC 0003).** `book.closePeriod(from, to)` (Python: `close_period`) seals a statement of every record dated in the period: the count, the Merkle root over them and the totals, naming the statement before. Periods close in order, with no gap. A record dated in a closed period and sealed later makes the statement out of date; closing the period again with `{ reason }` seals a restated version. `book.exportPeriod(from, to, folder)` (Python: `export_period`) writes a package for one period, which a checker confirms holds exactly the records the statement counts (rules P1 to P6).
- **Vectors that must fail.** `packages/spr/vectors/proposed.json`: 20 consent cases breaking every rule, and 12 period cases. Run with `spr-verify --vectors --proposed` or `python -m spr --vectors --proposed`. They join `vectors.json` when the RFCs are decided.
- **RFCs 0004 and 0005**, for comment only: matched records from both sides of a payment, and sharing a payment's evidence without its price terms.

## 0.2.0 (3 November 2026)

For merchants: the buyer's authorization and the evidence for a chargeback response. The format is still draft 1, and every book written by an earlier version opens unchanged. The version is 0.2.0 because a package may now hold three new files (`buyer-intents.jsonl`, `dispute.json`, `summary.txt`), which checkers before 0.2.0 refuse. A book that doesn't use them exports exactly as before.

**New**
- **The buyer's sealed intent, at the merchant.** `record_settlement` (`book.seal`) takes `buyer_intent`, the buyer's own sealed intent as its agent presented it at checkout, and `buyer_key`, the buyer's public key. The seal must check with that key or nothing is sealed. The record keeps the intent's ID, hash and key, and whether the payment was inside it (declared before, not expired, within the cap); the book keeps the buyer's intent and key in `buyer-intents.jsonl`.
- **How the buyer authenticated.** `buyer_authentication`: `{ method, result, reference, eci, provider, sha256, at }`, where `method` is `3ds`, `passkey`, `network_token`, `otp`, `agent_mandate` or `other`. The evidence itself stays with the merchant or its processor.
- Both can be added to a record already sealed, with no reason; a retry that leaves them out keeps them.
- **Dispute packages.** `book.exportDisputePack(recordId, folder, { delivery })` (Python: `export_dispute_pack`; MCP: `export_dispute_pack`) writes one payment's evidence: every version of its record, the buyer's sealed intent and key, a sealed `dispute.json`, and the same statement in plain words in `summary.txt`, under a sealed manifest (SPEC section 8.1). The evidence supports a dispute response; whether to submit it is the merchant's decision, and the outcome is the card network's.
- **Checking.** `spr-verify` and `python -m spr` take `--buyer-key` to check that every buyer's intent in a package is sealed by that buyer. `verifyPackage(read, { buyerKeys })` and `verify_package(read, expected_keys, buyer_keys)` do the same. A buyer's key never counts as the company's.
- **xBRL-CSV.** A new column, `invoiceReference`. The RFC proposes concepts for the buyer's intent and authentication.

## 0.1.11 (3 November 2026)

New checks before paying. No change to the format's core fields; books written by earlier versions open unchanged. Upgrade if your agents pay invoices or pay over x402.

**New**
- **The payee.** `record_intent` takes `payee_id`, who is to be paid, as `scheme:value` (`wallet:0x…`, `domain:data.example`), sealed in the intent as `payee`. `check_payment` takes the `payee_id` the payment actually goes to and declines a payment to anyone else (`payee_matches_intent`). Wallet addresses, domains and email addresses are compared without regard to case.
- **x402 checks the real payee.** `withLuca` now checks the address the seller's payment request asks to be paid, before anything is signed, and records it as the payee (`counterparty_id: wallet:…`). Before, it checked the payee the agent declared, so a tampered payment request or a prompt-injected payee could get through. Pass `payee_id` (or list your payees in `mandate.json`) to use it.
- **The payees a mandate allows.** `mandate.json` may list `payees`; a payment to anyone else, or with no payee given, is declined (`approved_payee`). Keep `mandate.json` where the agent can't write, since an agent that can edit it can add a payee.
- **The same invoice twice.** `check_payment` and `record_settlement` take `invoice_ref`. A second payment of an invoice already paid, or already approved under another intent, is declined (`not_already_paid`), naming the record or approval. A retry under the same intent is not a duplicate. `invoice_ref` is sealed in `payment_refs`.
- **Repeats.** Where `mandate.json` sets `duplicate_window` (an ISO 8601 duration such as `P1D`), the same amount to the same payee within the window is declined (`not_a_repeat`).
- Each pre-payment check now names the intent it checked (`intent_id`).

## 0.1.10 (3 November 2026)

No change to the format's core fields. Books written by earlier versions open unchanged. Upgrading is optional.

**New**
- **Order and processor references.** `record_settlement` (`book.seal`) takes `order_id`, the merchant's order ID, and `processor_transaction_id`, the payment processor's own transaction ID. They are sealed in the record as `payment_refs`, so the buyer's finance team, the merchant's, the processor and a card network can find the same payment. Either can be added to a record already sealed with no reason, which makes a new version; a retry that leaves them out keeps them; changing one needs `correction: { reason }`.
- **xBRL-CSV.** Two new columns, `orderReference` and `processorTransactionReference`, proposed for the Machine Payment Profile during the comment period of RFC 0001.

## 0.1.9 (2 November 2026)

No change to the format or to how any tool behaves. Upgrading is optional.

- **Clearer tool definitions.** `cancel_intent`, `list_records`, `export_xbrl_csv` and `export_package` now describe each input, what they return, what happens when an export folder already exists, and when to use one tool over another. This helps an agent pick the right tool and call it correctly.

## 0.1.8 (1 November 2026)

No change to the format. Upgrade if you open xBRL-CSV exports in a spreadsheet.

- **Spreadsheet-safe xBRL-CSV.** A text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return is now written with a leading apostrophe, so Excel and Google Sheets show it as text and never run it as a formula. Purposes, memos and counterparty names are written by agents and other parties, so they are treated as untrusted. Numbers and dates are written unchanged.
- **AGENTS.md.** Guidance for AI coding agents working in this repository: the rules that keep records checkable, and the commands to run before a pull request.
- **Executable commands.** `spr-verify` and `spr-mcp` are marked executable in the repository.

## 0.1.7 (31 October 2026)

No change to what a record must hold. Upgrading is optional; books written before open and check as they did.

- **Facts for the Machine Payment Profile.** Intents and records can carry the agent's type, provider and version; the principal's type and identifier (such as an LEI); the mandate's issuer, scope, validity and hash; what is being bought; the settlement's network, evidence kind and provider (such as an x402 facilitator); how the counterparty was identified; and a reference to a receipt with its hash. Each is sealed only when given. In JavaScript and Python, and as parameters of the MCP tools. The names are proposed in `rfcs/0001-machine-payment-profile.md`, open for comment until 30 November 2026.
- **xBRL-CSV.** `book.exportXbrlCsv(folder)` and the MCP tool `export_xbrl_csv` write the book's payments as xBRL-CSV in the concepts of the draft Machine Payment Profile for XBRL GL. JavaScript only for now.
- **Terms.** The RFC defines machine payment, AI agent payment, autonomous agent payment, machine-to-machine payment and subledger, as SPR uses them.

## 0.1.6 (31 October 2026)

No change to the format or to what a record holds. Upgrade: this release fixes a way a crash could stop a book opening.

- **A crash while writing no longer breaks the book.** If a process stopped part way through writing a record, the next record was written onto the end of the unfinished line and the book no longer opened. Before each write, an unfinished last line is now moved to a file beside it (`records.jsonl.torn`, for example), kept as evidence, and each record is flushed to disk before the write counts as done. In JavaScript and Python.
- **A lock left by a crashed process is taken back at once.** `book.lock` now names the computer as well as the process. When that process is no longer running on this computer, the next writer takes the lock straight away instead of after 30 seconds. On Windows, Python keeps the 30-second rule.
- **Exports refuse a link.** `export_package` refuses an export folder that is a symbolic link, so an export can't be redirected outside the export folder.
- **Tool annotations.** The MCP tools now say which ones give the same answer when called again (`idempotentHint`): `record_settlement`, `cancel_intent` and `send_to_luca`.
- **Package metadata.** `@luca-network/spr-sdk` and `@luca-network/spr-mcp` add top-level `main` and `types`, and all three packages export `./package.json`, for tools that read it. The packages are ES modules for Node.js 20 or later, as the READMEs now say.

## 0.1.5 (30 October 2026)

No change to the format or to what a record holds. Upgrading is optional.

- **Setup for more tools.** The README opens with what SPR is for, then a setup for Claude Desktop, Claude Code, Cursor, the OpenAI Agents SDK, LangChain and any MCP client.
- **Examples.** `examples/` connects CrewAI, Microsoft Agent Framework, Google ADK and the Claude Agent SDK to the MCP server.
- **Clearer tool descriptions.** Each tool's description now says when an agent should call it, so a model picks the right one.
- **MCP Registry.** `server.json` describes the MCP server for the official MCP Registry, and the package carries its registry name (`mcpName`).
- **`MAINTAINERS.md`.** Who maintains SPR now, and the path for someone outside Luca to become a reviewer, then a maintainer with commit rights.
- **`llms.txt`.** A short map of the repository for AI assistants.

## 0.1.4 (30 October 2026)

No change to the code or the format. Upgrading is optional.

- **Patent commitment.** `PATENTS.md` is now in the repository and in every package. Luca commits not to assert its patents against any implementation of SPR, with or without this code. The commitment ends for anyone who brings a patent claim against an implementation of SPR. The front page of `SPEC.md` points to it.
- **Author.** The packages name Luca as their author.

## 0.1.3 (28 October 2026)

Fixes from an independent security review of 0.1.1. Upgrade.

**Changed: check these when upgrading from 0.1.2**
- **Whose package it is.** `spr-verify <folder> --key <company public key or key ID>` (Python: `python -m spr <folder> --key ...`; libraries: `verifyPackage(read, { expectedKeys })`, `verify_package(read, expected_keys)`) checks that every seal is by the company's key or a key it handed over to, and fails any other signer. Without `--key` the result now ends "consistency only", and the answer carries `trust` and `signers`.
- **The checker stays inside the package.** A manifest may name only the package's own files, by plain name. Paths, `..`, drive letters and links are refused, in both languages. Before, a crafted manifest could make the checker read a file outside the folder.
- **Two records under one ID fail.** A package holding one record ID with two different contents, or two records of one payment with the same version, now fails the check. New vectors cover it.
- **HTTPS only.** `sendToLuca` and `registerWithLuca` refuse an address that is not https, and refuse redirects. Plain HTTP to your own computer is allowed only with `LUCA_ALLOW_INSECURE_LOCAL=1`.
- **MCP exports stay in one place.** `export_package` takes a folder `name` and writes under the export folder (`SPR_EXPORT_DIR`, or `exports` inside the book). It no longer takes a path, and does not replace an earlier export unless `overwrite` is true. `book.exportPackage()` also refuses to replace an earlier export without `{ overwrite: true }`, and refuses the book's own folder.
- **Synced folders refused.** A book folder inside OneDrive, Dropbox, iCloud or Google Drive is refused unless `allowSyncedFolder: true` (Python: `allow_synced_folder=True`, or `SPR_ALLOW_SYNCED_FOLDER=1`), because the private key would be uploaded and the lock does not hold across machines.

**New**
- On Windows the Python SDK installs `tzdata`, because Windows has no time-zone database of its own; without it a book could not work out its accounting date. An unknown time zone is now refused when the book opens, with the reason.
- On Windows, several processes sharing one book no longer fail while one of them lets go of `book.lock`. The tests now run on Windows and macOS as well as Linux.
- On Windows the key file's access list is limited to the current user. Elsewhere, a key file other users can read is reported.
- The vectors' published test keys are refused for sealing.
- The package check also checks the seals of withdrawals and pre-payment checks.
- The MCP tools say which only read, which reach outside (send_to_luca), and that purposes, counterparties and memos are data, never instructions.
- Python needs `cryptography` 44 or later.
- `SECURITY.md`: how to report a security problem.
- The workflows pin every GitHub Action to a commit, and Dependabot proposes updates.

## 0.1.2 (28 October 2026)

**New**
- **Key rotation.** `book.rotateKey({ reason })` (Python: `rotate_key(reason=...)`) replaces the book's key. The old key seals a handover to the new one in `keys.jsonl`, and records sealed before stay checkable with the old public key. Both checkers verify every handover, and the test vectors include good and bad handovers (SPEC section 3).
- **Several processes, one book.** Each write takes `book.lock` for a moment and first reads what other processes wrote, so two MCP servers, or a script beside a server, no longer risk sealing two versions of the same payment. JavaScript and Python use the same lock, so they can share a book too. A lock left by a killed process clears itself after 30 seconds.
- **Large books.** The book keeps an index and reads each file from where it last stopped, so sealing stays quick as a book grows (about half a millisecond a payment at 20,000 records). `sendToLuca` sends a book over one import's limits (4,000 records or 8 MB) in parts. Each part stands on its own, with every version of each payment it carries and the intents they name. `packageParts()` (Python: `package_parts()`) gives the parts.
- **Docs.** Examples of exporting and checking a package, with the checker's output. A plainer account of what a local check validates: the declared intent, its cap and expiry, and optionally the book's own `mandate.json`, reported as self-declared.

**Changed**
- `verifyRecord` checks a record with the key that sealed it, which after a rotation may be an earlier key.
- A package's manifest may say which part it is (`part: { index, of }`).

Nothing to change on upgrading from 0.1.1.

## 0.1.1 (28 October 2026)

**Changed: check these when upgrading from 0.1.0**
- **A time without its offset is refused.** `occurred_at` must carry `Z` or `±hh:mm`. Before, `2026-10-28T12:00:00` was read in the computer's own time zone, so the same input sealed a different moment on machines set to different zones. The agent tools now require `occurred_at`. A direct SDK call may still leave it out: the record then takes the time of sealing and says so in `occurred_at_source`.
- **A changed retry no longer becomes a new version on its own.** The same facts again still return `unchanged`. Different facts for a payment already sealed now return `status: "conflict"`, list what differs and seal nothing, unless you pass `correction: { reason }`. The reason is sealed into the new version. A pending payment that clears needs no reason.
- **`no_mandate` is now `none`.** Intents and pre-payment checks also carry `authority`: `"self-declared"` when the book's own `mandate.json` was checked, and `"none"` without one.

**New**
- `book.sendToLuca()` and `book.registerWithLuca()` (Python: `send_to_luca()`, `register_with_luca()`) send a book to Luca's hosted service. The MCP server offers `send_to_luca` when `LUCA_URL` and `LUCA_API_KEY` are set.
- A book's own folder checks as a book, with a note to share an export instead. A package holding a private key fails.
- The Python package carries the test vectors, so `python -m spr --vectors` works after `pip install`.
- The P-256 test key is RFC 6979's published key, and `vectors.json` changes only when the format does.
- Published with Trusted Publishing, with provenance on npm and attestations on PyPI.

## 0.1.0 (28 October 2026)

The first release: SPR draft 1, the reference library with its test vectors and `spr-verify`, the JavaScript SDK with `withLuca(fetch)` for x402 and tools for the OpenAI Agents SDK and LangChain, the MCP server, and the Python SDK.
