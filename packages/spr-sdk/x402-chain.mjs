// Opt-in check of an x402 settlement against the chain it names.
//
// Off unless the caller asks. The offline checkers stay offline (RFC 0009): a seal proves who wrote the record
// and that it has not changed, and a reader who wants to rely on the payment reads the transaction. When this
// check runs, the amount sealed is the USDC Transfer's value and the time is the block's timestamp, and the
// intent nonce is compared with AuthorizationUsed. Facilitators such as CDP omit amount, so without this check
// the record keeps the seller's quoted amount and the clock of the machine that sealed it.
import { createPublicClient, custom, decodeEventLog, getAddress, http } from "viem";

// Base and Base Sepolia have public RPCs that need no key. Any other EVM network needs rpcUrl or request.
export const ONCHAIN_NETWORKS = {
  "eip155:8453": { chainId: 8453, name: "base", rpcUrl: "https://mainnet.base.org" },
  "eip155:84532": { chainId: 84532, name: "base-sepolia", rpcUrl: "https://sepolia.base.org" },
};

// Circle's FiatToken: Transfer moves the USDC, AuthorizationUsed records the EIP-3009 nonce.
const USDC_EVENTS = [
  { type: "event", name: "Transfer", inputs: [
    { name: "from", type: "address", indexed: true },
    { name: "to", type: "address", indexed: true },
    { name: "value", type: "uint256", indexed: false },
  ] },
  { type: "event", name: "AuthorizationUsed", inputs: [
    { name: "authorizer", type: "address", indexed: true },
    { name: "nonce", type: "bytes32", indexed: true },
  ] },
];

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

function asAddress(value) {
  try { return getAddress(value); } catch { return null; }
}

function networkOf(network, option) {
  const known = ONCHAIN_NETWORKS[network] ?? null;
  const parsed = /^eip155:(\d+)$/.exec(network ?? "");
  const chainId = known?.chainId ?? (parsed ? Number(parsed[1]) : null);
  const rpcUrl = option.rpcUrl ?? known?.rpcUrl ?? null;
  if (!chainId || (!option.request && !rpcUrl)) return null;
  return { chainId, name: known?.name ?? `eip155:${chainId}`, rpcUrl, known: Boolean(known) };
}

function clientFor(resolved, option) {
  const transport = option.request ? custom({ request: option.request }) : http(resolved.rpcUrl);
  const chain = {
    id: resolved.chainId,
    name: resolved.name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [resolved.rpcUrl ?? "http://127.0.0.1"] } },
  };
  // A test double should fail on the first call. The public RPCs keep viem's own retries.
  return createPublicClient({ chain, transport, ...(option.request ? { retryCount: 0 } : {}) });
}

function logsOf(receipt, asset) {
  const transfers = [], authorizations = [];
  for (const log of receipt.logs ?? []) {
    if (!same(log.address, asset)) continue;
    let decoded;
    try { decoded = decodeEventLog({ abi: USDC_EVENTS, data: log.data, topics: log.topics }); }
    catch { continue; }
    if (decoded.eventName === "Transfer") transfers.push({ ...decoded.args, logIndex: log.logIndex == null ? null : Number(log.logIndex) });
    if (decoded.eventName === "AuthorizationUsed") authorizations.push(decoded.args);
  }
  return { transfers, authorizations };
}

function minorOf(value) {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

// Reads one settlement. Returns { ok: true, ... } or { ok: false, code, reason, details }.
// `option.request` is an EIP-1193 request, used by tests; `option.rpcUrl` overrides the public RPC.
export async function verifyOnChainSettlement(payment, option = {}) {
  const tx = payment?.transaction;
  if (typeof tx !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(tx)) {
    return { ok: false, code: "invalid_transaction", reason: "The settlement has no transaction hash to read" };
  }
  const resolved = networkOf(payment.network, option);
  if (!resolved) {
    return { ok: false, code: "unsupported_network",
      reason: `No chain node for ${payment.network ?? "an unnamed network"}. verifyOnChain reads Base and Base Sepolia on its own; pass rpcUrl or request for another EVM network.`,
      details: { network: payment.network ?? null } };
  }
  const asset = asAddress(payment.asset), payer = asAddress(payment.payer), payee = asAddress(payment.payee);
  if (!asset || !payer || !payee) {
    return { ok: false, code: "invalid_address", reason: "The asset, payer or payee is not an EVM address" };
  }
  const client = clientFor(resolved, option);
  let chainId, receipt;
  try {
    chainId = await client.getChainId();
    receipt = await client.getTransactionReceipt({ hash: tx });
  } catch (e) {
    if (e?.name === "TransactionReceiptNotFoundError" || /could not be found/i.test(String(e?.message ?? ""))) {
      return { ok: false, code: "receipt_pending",
        reason: "The transaction has no receipt yet. The facilitator may still be waiting for it.",
        details: { transaction: tx, network: payment.network } };
    }
    return { ok: false, code: "onchain_unavailable",
      reason: `The chain could not be read: ${String(e?.message ?? e).slice(0, 200)}`,
      details: { transaction: tx, network: payment.network } };
  }
  if (chainId !== resolved.chainId) {
    return { ok: false, code: "wrong_network",
      reason: `The node is chain ${chainId}; the payment names ${payment.network}.`,
      details: { chain_id: chainId, network: payment.network } };
  }
  if (receipt.status !== "success") {
    return { ok: false, code: "transaction_reverted",
      reason: "The transaction reverted, so the USDC transfer did not happen.",
      details: { transaction: tx, status: receipt.status ?? null } };
  }
  const { transfers, authorizations } = logsOf(receipt, asset);
  // A batch transaction can pay several payees, or one payee more than once (SPR 0.7.1). logIndex names the one.
  const wanted = payment.logIndex ?? payment.log_index;
  const pick = wanted === undefined || wanted === null || wanted === "" ? null : Number(wanted);
  if (pick !== null && !Number.isSafeInteger(pick)) return { ok: false, code: "invalid_log_index", reason: "logIndex is the position of the transfer's log in the transaction, a whole number" };
  const toPayee = transfers.filter((t) => same(t.to, payee) && (pick === null || t.logIndex === pick));
  const fromPayer = toPayee.filter((t) => same(t.from, payer));
  if (fromPayer.length === 0) {
    const code = toPayee.length ? "payer_mismatch" : "transfer_missing";
    const reason = toPayee.length
      ? "The asset moved to the payee from an address other than the payer."
      : "The transaction has no transfer of the payment's asset from the payer to the payee.";
    return { ok: false, code, reason, details: { transaction: tx, asset, payer, payee, transfers: toPayee.length } };
  }
  const signed = payment.value != null && payment.value !== "" ? minorOf(payment.value) : null;
  const amounts = [...new Set(fromPayer.map((t) => minorOf(t.value)).filter((n) => n != null))];
  let amount = signed;
  if (signed != null) {
    if (!amounts.includes(signed)) {
      return { ok: false, code: "amount_mismatch",
        reason: `The signed amount is ${signed}; the transfer is ${amounts.join(", ") || "unreadable"}.`,
        details: { signed, amounts, transaction: tx } };
    }
  } else if (amounts.length === 1) {
    amount = amounts[0];
  } else {
    return { ok: false, code: "amount_ambiguous",
      reason: `The transaction has more than one amount from the payer to the payee (${amounts.join(", ")}).`,
      details: { amounts, transaction: tx } };
  }
  if (amount == null) {
    return { ok: false, code: "amount_not_safe", reason: "The transfer's value does not fit an integer the record can store" };
  }
  const matching = fromPayer.filter((t) => minorOf(t.value) === amount);
  if (matching.length > 1) {
    return { ok: false, code: "transfer_ambiguous",
      reason: `The transaction has ${matching.length} transfers of this amount from the payer to the payee. Name the one paid with logIndex.`,
      details: { transaction: tx, log_indexes: matching.map((t) => t.logIndex) } };
  }
  const logIndex = matching[0]?.logIndex ?? null;
  let authorizationNonce = null;
  if (payment.nonce) {
    const match = authorizations.filter((a) => same(a.nonce, payment.nonce));
    if (match.length === 0) {
      return { ok: false, code: "nonce_missing",
        reason: "The transaction has no AuthorizationUsed event for the intent nonce, so the chain does not record which intent was paid.",
        details: { nonce: payment.nonce, transaction: tx } };
    }
    if (!match.some((a) => same(a.authorizer, payer))) {
      return { ok: false, code: "nonce_mismatch",
        reason: "AuthorizationUsed records the nonce for a different authorizer.",
        details: { nonce: payment.nonce, payer, transaction: tx } };
    }
    authorizationNonce = payment.nonce.toLowerCase();
  }
  let block;
  try { block = await client.getBlock({ blockNumber: receipt.blockNumber }); }
  catch (e) {
    return { ok: false, code: "onchain_unavailable",
      reason: `The block could not be read: ${String(e?.message ?? e).slice(0, 200)}`,
      details: { transaction: tx, block_number: String(receipt.blockNumber) } };
  }
  if (block.timestamp == null) {
    return { ok: false, code: "onchain_unavailable", reason: "The block has no timestamp", details: { transaction: tx } };
  }
  // Whole seconds, written the way the book writes an instant (no ".000"). A block timestamp has no fraction.
  const occurredAt = new Date(Number(block.timestamp) * 1000).toISOString().replace(/\.000Z$/, "Z");
  return {
    ok: true, code: "verified", chain: resolved.name, amount_minor: amount, occurred_at: occurredAt,
    evidence: {
      verified: true, chain: resolved.name, block_number: String(receipt.blockNumber), block_timestamp: occurredAt,
      transfer: { from: payer.toLowerCase(), to: payee.toLowerCase(), value: String(amount), ...(logIndex !== null ? { log_index: logIndex } : {}) },
      // Where the transaction moved the asset more than once, the transfer paid is named by its log index, and a
      // record of it carries the same as source.item (SPR 0.7.1).
      ...(logIndex !== null && transfers.length > 1 ? { log_index: logIndex, transfers_in_transaction: transfers.length } : {}),
      authorization_nonce: authorizationNonce,
    },
  };
}
