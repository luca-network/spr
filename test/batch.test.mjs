// SPR 0.7.1 (RFC 0010): payments within one rail reference. Two transfers in one batch transaction are two payments,
// each named by source.item, with its own record ID; a payment without an item keeps the record ID it had before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const { SprBook } = await import("@luca-network/spr-sdk");
const { verifyOnChainSettlement } = await import("@luca-network/spr-sdk/x402");
const L = await import("@luca-network/spr");
const { encodeEventTopics, encodeAbiParameters, pad } = await import("viem");

const TX = "0x" + "ab".repeat(32);
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ESCROW = "0x00000000000000000000000000000000000e5c00";
const W1 = "0x000000000000000000000000000000000000c666";
const W2 = "0x0000000000000000000000000000000000007476";

test("two transfers in one transaction are two payments with their own record IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "spr-batch-"));
  try {
    const book = new SprBook({ dir, agentId: "agt_batch", entity: "Example Co" });
    const a = book.seal({ rail: "x402", source_id: TX, source_item: "18", amount_minor: 20000, currency: "USDC", counterparty: W1, occurred_at: "2026-12-31T21:39:42Z" });
    const b = book.seal({ rail: "x402", source_id: TX, source_item: 20, amount_minor: 20000, currency: "USDC", counterparty: W2, occurred_at: "2026-12-31T21:39:42Z" });
    assert.equal(a.status, "recorded");
    assert.equal(b.status, "recorded");
    assert.notEqual(a.record_id, b.record_id);
    const payloads = book.records.map((r) => r.payload);
    assert.deepEqual(payloads.map((p) => p.source.item), ["18", "20"]);
    assert.ok(payloads.every((p) => L.checkRecord(p).ok), "each record passes the core checks");
    assert.equal(L.checkRecordSet(payloads).ok, true);

    // The same transfer again is a retry, not a new payment.
    const again = book.seal({ rail: "x402", source_id: TX, source_item: "18", amount_minor: 20000, currency: "USDC", counterparty: W1, occurred_at: "2026-12-31T21:39:42Z" });
    assert.equal(again.status, "unchanged");
    assert.equal(again.record_id, a.record_id);

    // A record of the same transaction without an item is refused, so the book never mixes the two.
    assert.throws(() => book.seal({ rail: "x402", source_id: TX, amount_minor: 20000, currency: "USDC" }), /source_item/);
    assert.throws(() => book.seal({ rail: "x402", source_id: TX, source_item: "log 18", amount_minor: 1, currency: "USDC" }), /source_item/);

    // A payment without an item keeps the record ID it always had: the hash of entity, rail and reference.
    const other = "0x" + "cd".repeat(32);
    const c = book.seal({ rail: "x402", source_id: other, amount_minor: 500, currency: "USDC", occurred_at: "2026-12-31T21:40:00Z" });
    const expected = `LR-X402-${createHash("sha256").update(`Example Co:x402:${other}`).digest("hex").slice(0, 10).toUpperCase()}-v1`;
    assert.equal(c.record_id, expected);
    assert.throws(() => book.seal({ rail: "x402", source_id: other, source_item: "1", amount_minor: 500, currency: "USDC" }), /without a source_item/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A stand-in Base node: one batch transaction from an escrow paying two workers 0.02 USDC each.
function node(transfers) {
  const abi = [{ type: "event", name: "Transfer", inputs: [{ name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false }] }];
  const logs = transfers.map((t) => {
    const topics = encodeEventTopics({ abi, eventName: "Transfer", args: { from: ESCROW, to: t.to } });
    const data = encodeAbiParameters([{ type: "uint256" }], [t.value]);
    return { address: USDC, topics, data, logIndex: "0x" + t.logIndex.toString(16), blockNumber: "0x10", blockHash: pad("0x1"), transactionHash: TX,
      transactionIndex: "0x0", removed: false };
  });
  return async ({ method }) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getTransactionReceipt") return { transactionHash: TX, blockNumber: "0x10", blockHash: pad("0x1"), status: "0x1", logs, from: ESCROW, to: USDC,
      contractAddress: null, cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", logsBloom: "0x" + "00".repeat(256), transactionIndex: "0x0", type: "0x2" };
    if (method === "eth_getBlockByNumber") return { number: "0x10", hash: pad("0x1"), timestamp: "0x" + Math.floor(Date.parse("2026-12-31T21:39:42Z") / 1000).toString(16), transactions: [] };
    throw new Error(`unexpected ${method}`);
  };
}

test("the chain check names the transfer it read in a batch, by its log index", async () => {
  const request = node([{ to: W1, value: 20000n, logIndex: 18 }, { to: W2, value: 20000n, logIndex: 20 }]);
  const one = await verifyOnChainSettlement({ transaction: TX, network: "eip155:8453", asset: USDC, payer: ESCROW, payee: W2, value: "20000" }, { request });
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.equal(one.evidence.transfer.log_index, 20);
  assert.equal(one.evidence.log_index, 20);
  assert.equal(one.evidence.transfers_in_transaction, 2);
  assert.equal(one.occurred_at, "2026-12-31T21:39:42Z");
});

test("two identical transfers to one payee: the check asks which, and reads the one named", async () => {
  const request = node([{ to: W1, value: 20000n, logIndex: 3 }, { to: W1, value: 20000n, logIndex: 7 }]);
  const unnamed = await verifyOnChainSettlement({ transaction: TX, network: "eip155:8453", asset: USDC, payer: ESCROW, payee: W1, value: "20000" }, { request });
  assert.equal(unnamed.ok, false);
  assert.equal(unnamed.code, "transfer_ambiguous");
  assert.deepEqual(unnamed.details.log_indexes, [3, 7]);
  const named = await verifyOnChainSettlement({ transaction: TX, network: "eip155:8453", asset: USDC, payer: ESCROW, payee: W1, value: "20000", logIndex: 7 }, { request });
  assert.equal(named.ok, true, JSON.stringify(named));
  assert.equal(named.evidence.transfer.log_index, 7);
  const wrong = await verifyOnChainSettlement({ transaction: TX, network: "eip155:8453", asset: USDC, payer: ESCROW, payee: W1, value: "20000", logIndex: 5 }, { request });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, "transfer_missing");
});

test("a single transfer reads as before, with its log index added to the evidence only", async () => {
  const request = node([{ to: W1, value: 20000n, logIndex: 4 }]);
  const r = await verifyOnChainSettlement({ transaction: TX, network: "eip155:8453", asset: USDC, payer: ESCROW, payee: W1, value: "20000" }, { request });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.evidence.transfer.log_index, 4);
  assert.equal(r.evidence.log_index, undefined, "a transaction with one transfer needs no item");
});
