// Failed x402 payments name a reason. An opt-in chain check reads the USDC transfer and the block time.
// The supported @x402 range includes the version this repository installs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import { startMockSeller } from "../examples/base-sepolia/mock-seller.mjs";

const { SprBook } = await import("@luca-network/spr-sdk");
const { withLuca, verifyOnChainSettlement, X402_VERSION_RANGE } = await import("@luca-network/spr-sdk/x402");
const { encodePaymentRequiredHeader, encodePaymentResponseHeader, decodePaymentSignatureHeader } = await import("@x402/core/http");
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { recoverTypedDataAddress } = await import("viem");
const { authorizationTypes } = await import("@x402/evm");

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const SELLER = "0x59dd0305c70fdd714d9a022a1b0daf93e7dcec6d";
const BLOCK_TIME = 0x6789abcdn;
const requirements = (amount) => ({ scheme: "exact", network: "eip155:84532", asset: USDC, amount, payTo: SELLER, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } });

const transferAbi = { type: "event", name: "Transfer", inputs: [
  { name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false },
] };
const usedAbi = { type: "event", name: "AuthorizationUsed", inputs: [
  { name: "authorizer", type: "address", indexed: true }, { name: "nonce", type: "bytes32", indexed: true },
] };

function receiptFor({ tx, from, nonce, value = 10000n }) {
  const transferTopics = encodeEventTopics({ abi: [transferAbi], eventName: "Transfer", args: { from, to: SELLER } });
  const usedTopics = encodeEventTopics({ abi: [usedAbi], eventName: "AuthorizationUsed", args: { authorizer: from, nonce } });
  return {
    transactionHash: tx, blockNumber: "0x10", status: "0x1",
    logs: [
      { address: USDC, topics: transferTopics, data: encodeAbiParameters([{ type: "uint256" }], [value]), logIndex: "0x0" },
      { address: USDC, topics: usedTopics, data: "0x", logIndex: "0x1" },
    ],
  };
}

// A seller that settles, or refuses. `settle` builds the PAYMENT-RESPONSE; omitted, a refusal is a 402 with no header.
function seller({ price = "10000", seen, settle, refuse }) {
  return async (input, init) => {
    const req = new Request(input, init);
    const sig = req.headers.get("PAYMENT-SIGNATURE");
    if (!sig) return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2,
      error: "Payment required", resource: { url: req.url, description: "Market data", mimeType: "application/json" }, accepts: [requirements(price)] }) } });
    const payload = decodePaymentSignatureHeader(sig);
    const a = payload.payload.authorization;
    const signer = await recoverTypedDataAddress({ domain: { name: "USDC", version: "2", chainId: 84532, verifyingContract: USDC }, types: authorizationTypes,
      primaryType: "TransferWithAuthorization", message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
      signature: payload.payload.signature });
    if (signer.toLowerCase() !== a.from.toLowerCase()) return new Response("bad signature", { status: 402 });
    seen.nonce = a.nonce;
    seen.from = a.from;
    seen.tx = "0x" + a.nonce.slice(2).padEnd(64, "0").slice(0, 64);
    if (refuse) return refuse(seen, a);
    const body = settle ? settle(seen, a) : { success: true, transaction: seen.tx, network: "eip155:84532", payer: a.from };
    return new Response(JSON.stringify({ prices: [1] }), { status: 200, headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader(body) } });
  };
}

function bookOf(name) {
  const dir = mkdtempSync(join(tmpdir(), `spr-${name}-`));
  return { dir, book: new SprBook({ dir, agentId: "agt_research", entity: "Example Co" }) };
}

function rpcFor(seen, { value, chainId = "0x14a34", receipt } = {}) {
  const calls = [];
  const request = async ({ method, params }) => {
    calls.push(method);
    if (method === "eth_chainId") return chainId;
    if (method === "eth_getTransactionReceipt") return receipt ? receipt(seen) : receiptFor({ tx: seen.tx, from: seen.from, nonce: seen.nonce, value });
    if (method === "eth_getBlockByNumber") return { timestamp: "0x6789abcd", number: params[0], transactions: [] };
    throw new Error(`unexpected ${method}`);
  };
  return { request, calls };
}

test("a failed settlement names the facilitator's reason, and the record stays null", async () => {
  const { dir, book } = bookOf("fail");
  try {
    const account = privateKeyToAccount(generatePrivateKey());
    const seen = {};
    const pay = withLuca(book, { signer: account, fetch: seller({ seen, refuse: (s, a) => new Response("{}", { status: 402, headers: {
      "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: false, errorReason: "insufficient_funds", errorMessage: "USDC balance is 0",
        transaction: "", network: "eip155:84532", payer: a.from }),
    } }) }) });
    const res = await pay("https://data.example/prices", { luca: { purpose: "Market data", max_amount_minor: 20000, currency: "USDC" } });
    assert.equal(res.status, 402);
    assert.equal(res.luca.record, null);
    assert.equal(res.luca.status, "not_paid");
    assert.equal(res.luca.failure.code, "settlement_failed");
    assert.equal(res.luca.failure.error_reason, "insufficient_funds");
    assert.equal(res.luca.failure.reason, "insufficient_funds: USDC balance is 0");
    assert.equal(res.luca.failure.http_status, 402);
    assert.equal(book.listRecords().length, 0);
    assert.equal(book.getIntent(res.luca.intent.intent_id).status, "withdrawn");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a facilitator response that names a transaction and success false is sealed as pending", async () => {
  const { dir, book } = bookOf("pending");
  try {
    const account = privateKeyToAccount(generatePrivateKey());
    const seen = {};
    const pay = withLuca(book, { signer: account, fetch: seller({ seen, settle: (s, a) => ({ success: false, errorReason: "settlement_pending",
      transaction: s.tx, network: "eip155:84532", payer: a.from }) }) });
    const res = await pay("https://data.example/prices", { luca: { purpose: "Market data", max_amount_minor: 20000, currency: "USDC" } });
    assert.equal(res.luca.status, "paid");
    assert.equal(res.luca.failure, null);
    assert.equal(book.records.at(-1).payload.state, "pending");
    assert.equal(book.getIntent(res.luca.intent.intent_id).status, "matched");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a refusal with no settlement header still carries a reason, including a plain response body", async () => {
  const { dir, book } = bookOf("body");
  try {
    const account = privateKeyToAccount(generatePrivateKey());
    const seen = {};
    const pay = withLuca(book, { signer: account, fetch: seller({ seen, refuse: () => new Response(JSON.stringify({ error: "facilitator rejected the authorization" }), { status: 402, headers: { "content-type": "application/json" } }) }) });
    const res = await pay("https://data.example/prices", { luca: { purpose: "Market data", max_amount_minor: 20000, currency: "USDC" } });
    assert.equal(res.luca.record, null);
    assert.equal(res.luca.failure.code, "payment_rejected");
    assert.match(res.luca.failure.reason, /facilitator rejected the authorization/);
    const plain = withLuca(book, { signer: account, fetch: seller({ seen, refuse: () => new Response("bad signature", { status: 402 }) }) });
    const again = await plain("https://data.example/prices", { luca: { purpose: "Market data again", max_amount_minor: 20000, currency: "USDC" } });
    assert.match(again.luca.failure.reason, /bad signature/);
    assert.equal(`${again.status} ${again.luca.record}`, "402 null");
    assert.notEqual(`${again.status} ${again.luca.failure.reason}`, "402 null");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("without verifyOnChain the quote and the client clock are sealed", async () => {
  const { dir, book } = bookOf("off");
  try {
    const account = privateKeyToAccount(generatePrivateKey());
    const seen = {};
    const before = Date.now();
    const off = await withLuca(book, { signer: account, fetch: seller({ seen }) })("https://data.example/prices",
      { luca: { purpose: "Market data", max_amount_minor: 20000, currency: "USDC" } });
    assert.equal(off.luca.status, "paid");
    assert.equal(off.luca.failure, null);
    const payload = book.records.at(-1).payload;
    assert.equal(payload.amount_minor, 10000);
    assert.equal(payload.evidence.onchain, undefined);
    assert.equal(payload.settlement_grade, undefined);
    assert.ok(Math.abs(Date.parse(payload.occurred_at) - before) < 60_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("verifyOnChain seals the transfer's amount and the block time, and records the intent nonce", async () => {
  const { dir, book } = bookOf("chain");
  try {
    const account = privateKeyToAccount(generatePrivateKey());
    const seen = {};
    const rpc = rpcFor(seen);
    const pay = withLuca(book, { signer: account, fetch: seller({ seen }), verifyOnChain: { request: rpc.request } });
    const res = await pay("https://data.example/prices", { luca: { purpose: "Market data", max_amount_minor: 20000, currency: "USDC" } });
    assert.equal(res.luca.status, "paid", JSON.stringify(res.luca.failure));
    assert.equal(res.luca.failure, null);
    const payload = book.records.at(-1).payload;
    assert.equal(payload.amount_minor, 10000);
    assert.equal(payload.occurred_at, new Date(Number(BLOCK_TIME) * 1000).toISOString().replace(/\.000Z$/, "Z"));
    assert.equal(payload.settlement_grade.grade, "rail_anchored");
    assert.equal(payload.evidence.kind, "onchain");
    assert.equal(payload.evidence.chain, "base-sepolia");
    assert.equal(payload.evidence.tx_hash, seen.tx);
    assert.equal(payload.evidence.onchain.verified, true);
    assert.equal(payload.evidence.onchain.facilitator_amount_minor, null);
    assert.equal(payload.evidence.onchain.quoted_amount_minor, 10000);
    assert.equal(payload.evidence.onchain.authorization_nonce, seen.nonce.toLowerCase());
    assert.equal(payload.evidence.onchain.block_timestamp, payload.occurred_at);
    assert.ok(rpc.calls.includes("eth_getTransactionReceipt"));
    assert.deepEqual(await res.json(), { prices: [1] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a chain that disagrees is not sealed, and the intent stays open because the transfer may have happened", async () => {
  const { dir, book } = bookOf("miss");
  try {
    const account = privateKeyToAccount(generatePrivateKey());
    const seen = {};
    const mismatch = withLuca(book, { signer: account, fetch: seller({ seen }), verifyOnChain: { request: rpcFor(seen, { value: 1n }).request } });
    const res = await mismatch("https://data.example/prices", { luca: { purpose: "Market data", max_amount_minor: 20000, currency: "USDC" } });
    assert.equal(res.status, 200);
    assert.equal(res.luca.record, null);
    assert.equal(res.luca.status, "unverified");
    assert.equal(res.luca.failure.code, "amount_mismatch");
    assert.match(res.luca.failure.reason, /signed amount is 10000/);
    assert.equal(book.listRecords().length, 0);
    assert.equal(book.getIntent(res.luca.intent.intent_id).status, "open");

    const bare = receiptFor({ tx: "0x" + "ab".repeat(32), from: account.address, nonce: "0x" + "11".repeat(32), value: 10000n });
    bare.logs = bare.logs.filter((log) => log.data !== "0x");
    const missing = await verifyOnChainSettlement({
      transaction: bare.transactionHash, network: "eip155:84532", asset: USDC, payer: account.address, payee: SELLER,
      nonce: "0x" + "11".repeat(32), value: "10000",
    }, { request: rpcFor({}, { receipt: () => bare }).request });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "nonce_missing");

    const reverted = { ...bare, status: "0x0", logs: [] };
    const rev = await verifyOnChainSettlement({
      transaction: bare.transactionHash, network: "eip155:84532", asset: USDC, payer: account.address, payee: SELLER, value: "10000",
    }, { request: rpcFor({}, { receipt: () => reverted }).request });
    assert.equal(rev.code, "transaction_reverted");

    const down = await verifyOnChainSettlement({
      transaction: bare.transactionHash, network: "eip155:84532", asset: USDC, payer: account.address, payee: SELLER, value: "10000",
    }, { request: async () => { throw new Error("connection refused"); } });
    assert.equal(down.code, "onchain_unavailable");
    assert.match(down.reason, /connection refused/);

    const other = await verifyOnChainSettlement({
      transaction: bare.transactionHash, network: "eip155:1", asset: USDC, payer: account.address, payee: SELLER, value: "10000",
    }, {});
    assert.equal(other.code, "unsupported_network");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the Base Sepolia mock seller, the path that needs no faucet, seals a bound record", async () => {
  const server = await startMockSeller({ port: 0 });
  const port = server.address().port;
  const dir = mkdtempSync(join(tmpdir(), "spr-mock-"));
  try {
    const book = new SprBook({ dir, agentId: "agt_sepolia", entity: "Example Co" });
    const account = privateKeyToAccount(generatePrivateKey());
    const res = await withLuca(book, { signer: account })(`http://127.0.0.1:${port}/weather`, {
      luca: { purpose: "Base Sepolia weather sample", max_amount_minor: 20000, currency: "USDC" },
    });
    assert.equal(res.luca.status, "paid", JSON.stringify(res.luca.failure));
    assert.equal(res.luca.failure, null);
    assert.equal(res.luca.record.binding, "bound");
    assert.equal((await res.json()).weather, "sunny");

    const pay = spawn(process.execPath, ["examples/base-sepolia/pay.mjs"], {
      env: { ...process.env, PRIVATE_KEY: generatePrivateKey(), SELLER_URL: `http://127.0.0.1:${port}/weather`, SPR_DIR: join(dir, "cli") },
    });
    let out = "", err = "";
    pay.stdout.on("data", (c) => { out += c; });
    pay.stderr.on("data", (c) => { err += c; });
    const code = await new Promise((resolve) => pay.on("close", resolve));
    assert.equal(code, 0, err || out);
    // A terminal that shows colors passes FORCE_COLOR to the example, so its output is read without color codes.
    assert.match(out.replace(/\x1b\[[0-9;]*m/g, ""), /bound true/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the @x402 peers are an open lower bound, and the tested range contains the version the tests install", () => {
  const sdk = JSON.parse(readFileSync(new URL("../packages/spr-sdk/package.json", import.meta.url), "utf8"));
  const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const cmp = (v, w) => {
    const [a, b] = [v, w].map((s) => s.split(".").map(Number));
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  };
  assert.equal(X402_VERSION_RANGE, ">=2.28.0 <=2.33.0");
  for (const name of ["@x402/core", "@x402/evm", "@x402/fetch"]) {
    assert.equal(sdk.peerDependencies[name], ">=2.28.0");
    const pinned = root.devDependencies[name];
    assert.ok(cmp(pinned, "2.28.0") >= 0 && cmp(pinned, "2.33.0") <= 0, pinned);
  }
});
