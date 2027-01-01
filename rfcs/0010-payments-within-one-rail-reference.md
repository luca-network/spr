# RFC 0010: Payments within one rail reference

- **Status:** adopted in SPR 0.7.1; comments welcome until 8 January 2027
- **Proposed by:** a representative of Luca
- **Opened:** 31 December 2026
- **Draft it targets:** draft 1
- **Type:** an addition: one optional member on a record's source, and one rule a checker applies to a set of records. Nothing already sealed changes.

## What it changes

A record may carry `source.item`: where one rail reference carries more than one payment, the payment's own place within it. On an EVM chain it is the log index of the asset's `Transfer` event, in decimal, such as `"18"`.

- A payment is named by its entity, its rail, `source.id` and, where given, `source.item`.
- Luca's record ID takes `source.item` into its hash where the record has one, so two payments in one transaction get different record IDs.
- The records of one rail reference either all carry `source.item` or none does. A checker reports a set that mixes them.
- Where a `rail_anchored` record carries `source.item` and its evidence gives `log_index`, the two are the same.

A record without `source.item` is named, and gets its record ID, exactly as before.

## Why

`source.id` is the rail's own reference: a transaction hash, a charge ID, a network transaction ID. For most payments one reference is one payment. A batch transaction is not: one transaction can credit several payees, or the same payee more than once. This came up on UCP #1311, where a batch transaction on Base paid two workers, each entitled to point at its own credit.

Before this change, two records for two transfers in one transaction shared `source.id`. A checker treated them as two versions of one payment, and Luca's record ID, derived from the rail and `source.id`, gave both the same ID. The second payment could not be recorded as its own.

## The change

### The member

| Member | Rule |
|---|---|
| `source.item` | optional; 1 to 128 visible ASCII characters (0x21 to 0x7E); the payment's place within `source.id`. On an EVM chain, the decimal log index of the asset's `Transfer` event |

### The rule for a set of records

A checker reports, and a package fails on, a rail reference whose records mix records with `source.item` and without it. One record without an item beside records with items leaves unclear which payment it is.

### Evidence on a chain

The SDKs' chain check reads the transfer's log index and puts it in the evidence. Where the transaction moved the asset more than once, it also names the count. Where a transaction holds more than one transfer of the same amount from the payer to the payee, the check asks for the one paid (`logIndex`) and seals nothing until it is named.

The log index is the log's `logIndex` as the node reports it, which counts every log in the block. It is not the log's position in the transaction receipt's list of logs. In a batch payout whose two USDC transfers are logs 18 and 20 of the block, their positions in the receipt may be 0 and 2; `source.item` is `"18"` or `"20"`, and the chain check takes the same number in the payment it is given:

```js
await verifyOnChainSettlement({ transaction, network, asset, payer, payee, value, logIndex: 20 });
```

## Compatibility

Records and books from earlier versions open and check unchanged, and keep their record IDs. A checker from before 0.7.1 keeps `source.item` as a member it does not know. Such a checker still reports two records of one transaction with the same version number, as it did before.

## Test cases

`vectors.json` has the cases among its `records` and `record_sets`: a transfer within a batch named by its item, three items of the wrong form (must fail), two transfers in one transaction as two payments, records of one transaction with and without an item (must fail), and two version 1 records of one transfer (must fail). The settlement-grade cases of RFC 0009 add a `rail_anchored` record whose `log_index` matches `source.item`, and one whose `log_index` names another transfer (must fail).

## Open for comment

How other rails name one payment within a reference: a card network's batch, a bank's batch file, a payout that splits across recipients. The member is general; each rail's producers can say which of their fields it carries.
