// x402 with SPR: one wrapped fetch that declares the intent, checks the payment, binds it to the intent on
// chain and seals the record, around the standard x402 client.
//
//   const pay = withLuca(book, { signer: account });
//   const res = await pay(url, { luca: { purpose: "Market data for the pricing model", max_amount_minor: 20000, currency: "USDC" } });
//   if (res.luca.status !== "paid") console.error(res.status, res.luca.failure.reason);
//   else res.luca.record;   // the sealed record
//
// The payer signs an EIP-3009 authorization whose nonce is the intent's fingerprint (SPR section 5), so the
// chain's AuthorizationUsed event records which intent it was paid under, and whose signature expires no later
// than the intent. Sellers and facilitators change nothing. A seller asking for Permit2 is paid with the
// standard client and the record says the payment is unbound.
//
// A payment that does not settle returns the response with res.luca.record null and res.luca.failure set: the
// facilitator's errorReason when it sent one, otherwise the seller's challenge error or a short reason. Pass
// verifyOnChain to read the USDC transfer and the block time before sealing. It is off by default, so a book
// with no chain node seals exactly as before.
//
// Needs @x402/fetch, @x402/evm and @x402/core (peer dependency >=2.28.0) and viem. X402_VERSION_RANGE is what the tests cover.
import { getAddress } from "viem";
import { ExactEvmScheme, authorizationTypes, findDefaultAsset } from "@x402/evm";
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import { verifyOnChainSettlement } from "./x402-chain.mjs";

export { verifyOnChainSettlement, ONCHAIN_NETWORKS } from "./x402-chain.mjs";

// The three @x402 packages are installed together, at one version. 2.31.0 is what this repository's tests run.
// 2.33.0 is the top of the range: a fresh install resolves to it, and it has paid a live Base endpoint.
export const X402_VERSION_RANGE = ">=2.28.0 <=2.33.0";

export class PaymentDeclinedByLuca extends Error {
  constructor(checkId, reasons) { super(`The payment was declined (${checkId}): ${reasons.join("; ")}`); this.checkId = checkId; this.reasons = reasons; }
}

const chainIdOf = (network) => {
  const m = /^eip155:(\d+)$/.exec(network);
  if (!m) throw new Error(`Not an EVM network in CAIP-2 form: ${network}`);
  return Number(m[1]);
};

// An x402 "exact" client for EVM that binds the payment to an intent: the nonce is the intent's fingerprint,
// and the signature ends no later than the intent. binding.check, when given, is asked before anything is signed.
export class IntentBoundExactEvmScheme {
  scheme = "exact";
  // The x402 client's spend controls accept only assets the scheme recognises as defaults (USDC per network).
  findDefaultAsset = findDefaultAsset;
  lastBound = false;

  constructor(signer, binding) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(binding?.nonce ?? "")) throw new Error("binding nonce must be 32 bytes in hex");
    this.signer = signer;
    this.binding = binding;
    this.fallback = new ExactEvmScheme(signer);
  }

  async createPaymentPayload(x402Version, requirements, context) {
    const method = requirements.extra?.assetTransferMethod ?? "eip3009";
    if (this.binding.check) {
      const r = await this.binding.check({ amount: String(requirements.amount), payTo: requirements.payTo, asset: requirements.asset,
        network: requirements.network, nonce: method === "eip3009" ? this.binding.nonce : null });
      if (r.decision !== "approve") throw new PaymentDeclinedByLuca(r.id, r.reasons ?? []);
    }
    if (method !== "eip3009") {
      this.lastBound = false;
      return this.fallback.createPaymentPayload(x402Version, requirements, context);
    }
    if (!requirements.extra?.name || !requirements.extra?.version)
      throw new Error(`EIP-712 domain (name, version) missing from the requirements for ${requirements.asset}`);
    const now = Math.floor(Date.now() / 1000);
    let validBefore = now + Number(requirements.maxTimeoutSeconds);
    if (this.binding.expiresAt) validBefore = Math.min(validBefore, Math.floor(Date.parse(this.binding.expiresAt) / 1000));
    if (validBefore <= now) throw new Error("The intent has expired; declare a new one before paying");
    const authorization = {
      from: this.signer.address, to: getAddress(requirements.payTo), value: String(requirements.amount),
      validAfter: "0", validBefore: String(validBefore), nonce: this.binding.nonce,
    };
    const signature = await this.signer.signTypedData({
      domain: { name: requirements.extra.name, version: requirements.extra.version, chainId: chainIdOf(requirements.network),
        verifyingContract: getAddress(requirements.asset) },
      types: authorizationTypes,
      primaryType: "TransferWithAuthorization",
      message: {
        from: getAddress(authorization.from), to: authorization.to, value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce,
      },
    });
    this.lastBound = true;
    return { x402Version, payload: { authorization, signature } };
  }
}

const joinReason = (...parts) => parts.filter((p) => typeof p === "string" && p.trim()).join(": ");

// A short note from the response body. JSON error fields win; a short plain sentence is kept; HTML is ignored.
async function responseNote(res) {
  let text;
  try { text = (await res.clone().text()).trim(); } catch { return {}; }
  if (!text || text.length > 500 || text.startsWith("<")) return {};
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object") return {};
    const errorMessage = typeof body.errorMessage === "string" ? body.errorMessage
      : typeof body.error === "string" ? body.error
      : typeof body.message === "string" ? body.message : null;
    return { errorReason: typeof body.errorReason === "string" ? body.errorReason : null, errorMessage };
  } catch {
    return { errorMessage: text };
  }
}

function challengeErrorOf(header) {
  if (!header) return null;
  try {
    const decoded = decodePaymentRequiredHeader(header);
    return typeof decoded.error === "string" && decoded.error.trim() ? decoded.error.trim() : null;
  } catch { return null; }
}

// Why a call that asked to pay did not seal a record. record stays null; this is what a caller prints.
async function describeUnpaid(res, settled) {
  const note = await responseNote(res);
  const fromChallenge = challengeErrorOf(res.headers.get("PAYMENT-REQUIRED"));
  const errorReason = settled?.errorReason ?? note.errorReason ?? null;
  const errorMessage = settled?.errorMessage ?? note.errorMessage ?? null;
  const challenge = fromChallenge && fromChallenge !== "Payment required" ? fromChallenge : null;
  let code, reason;
  if (settled && settled.success === false) {
    code = "settlement_failed";
    reason = joinReason(errorReason, errorMessage) || `The facilitator reported the settlement failed (HTTP ${res.status})`;
  } else if (errorReason || errorMessage || challenge) {
    code = "payment_rejected";
    reason = joinReason(errorReason ?? challenge, errorMessage && errorMessage !== (errorReason ?? challenge) ? errorMessage : null)
      || challenge;
  } else if (fromChallenge === "Payment required") {
    code = "payment_rejected";
    reason = `The seller returned another payment challenge (HTTP ${res.status})`;
  } else {
    code = "no_settlement_response";
    reason = `Payment did not complete (HTTP ${res.status})`;
  }
  return {
    code, http_status: res.status, reason, error_reason: errorReason ?? challenge, error_message: errorMessage,
    network: settled?.network ?? null, transaction: settled?.transaction || null,
  };
}

function failureOf(res, settled, extra) {
  return {
    code: extra.code, http_status: res.status, reason: extra.reason,
    error_reason: settled?.errorReason ?? null, error_message: settled?.errorMessage ?? null,
    network: settled?.network ?? extra.network ?? null, transaction: settled?.transaction || null,
    ...(extra.details ? { details: extra.details } : {}),
  };
}

function attach(res, value) {
  Object.defineProperty(res, "luca", { value });
  return res;
}

// fetch, wrapped: every call that names `luca` in its options is declared, checked, paid bound to its intent
// and sealed in the book. A call without `luca` is passed through unchanged.
//   options.signer         the payer's account (viem LocalAccount or anything with address and signTypedData)
//   options.fetch          the fetch to call underneath (default: the global fetch)
//   options.bind           sign with the intent's nonce (default true); false uses the standard client
//   options.verifyOnChain  read the settlement before sealing (default false). true uses the public RPC for
//                          Base and Base Sepolia. { rpcUrl } or { request } points at another node.
export function withLuca(book, options) {
  if (!options?.signer) throw new Error("withLuca needs the payer's signer");
  const baseFetch = options.fetch ?? globalThis.fetch;
  const bind = options.bind ?? true;
  return async function pay(input, init = {}) {
    const { luca, ...rest } = init;
    if (!luca) return baseFetch(input, rest);
    const currency = (luca.currency ?? "USDC").toUpperCase();
    const intent = book.declare({ purpose: luca.purpose, counterparty: luca.counterparty, max_amount_minor: luca.max_amount_minor,
      expected_amount_minor: luca.expected_amount_minor, currency, rail: "x402", terms: luca.terms, expires_in: luca.expires_in ?? "PT1H",
      ...(luca.payee_id ? { payee_id: luca.payee_id } : {}) });
    const nonce = book.nonceFor(intent.intent_id);
    // The fetch underneath is tapped so the book sees the seller's requirements and the payer's authorization.
    let required = null, signed = null;
    const tap = async (i, ini) => {
      const req = new Request(i, ini);
      const sig = req.headers.get("PAYMENT-SIGNATURE") ?? req.headers.get("X-PAYMENT");
      if (sig) signed = decodePaymentSignatureHeader(sig);
      const res = await baseFetch(req);
      const h = res.status === 402 ? res.headers.get("PAYMENT-REQUIRED") : null;
      if (h) required = decodePaymentRequiredHeader(h);
      return res;
    };
    // The x402 client wraps errors in its own, so a decline is kept here and rethrown as itself.
    let declined = null;
    const check = async (r) => {
      // The payee checked is the address the seller's payment request asks to be paid, which is what gets signed.
      const c = book.checkPayment({ amount_minor: Number(r.amount), currency, counterparty: luca.counterparty ?? r.payTo,
        payee_id: r.payee_id ?? (r.payTo ? `wallet:${r.payTo}` : undefined), invoice_ref: luca.invoice_ref, intent_id: intent.intent_id, nonce: r.nonce,
      });
      if (c.decision !== "approve") declined = c;
      return c;
    };
    const client = bind ? new IntentBoundExactEvmScheme(options.signer, { nonce, expiresAt: intent.expires_at, check }) : new ExactEvmScheme(options.signer);
    if (!bind) {
      // Without binding the standard client signs whatever the seller asks, so the payee checked is the one declared.
      const r = await check({ amount: String(luca.expected_amount_minor ?? luca.max_amount_minor ?? 0), payTo: "", payee_id: luca.payee_id, nonce: null });
      if (r.decision !== "approve") { book.cancelIntent(intent.intent_id, `Declined by the pre-payment check ${r.id}`); throw new PaymentDeclinedByLuca(r.id, r.reasons); }
    }
    const paid = wrapFetchWithPaymentFromConfig(tap, { schemes: [{ network: "eip155:*", client }] });
    let res;
    try {
      res = await paid(input, rest);
    } catch (e) {
      if (declined) {
        book.cancelIntent(intent.intent_id, `Declined by the pre-payment check ${declined.id}`);
        throw new PaymentDeclinedByLuca(declined.id, declined.reasons);
      }
      book.cancelIntent(intent.intent_id, `Payment failed: ${String(e?.message ?? e).slice(0, 200)}`);
      throw e;
    }
    const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    let settled = null;
    if (header) {
      try { settled = decodePaymentResponseHeader(header); } catch { settled = null; }
    }
    const accepted = signed?.accepted ?? required?.accepts?.[0] ?? null;
    if (!required && !signed) {
      book.cancelIntent(intent.intent_id, "No payment was asked for");
      return attach(res, { intent, record: null, status: "free", failure: null });
    }
    // A transaction hash is what lets the record name a settlement. An empty one, or a missing response, does not.
    if (!settled?.transaction || !accepted) {
      const failure = await describeUnpaid(res, settled);
      book.cancelIntent(intent.intent_id, failure.reason);
      return attach(res, { intent, record: null, status: "not_paid", failure });
    }
    const auth = signed?.payload?.authorization ?? null;
    let chain = null;
    if (options.verifyOnChain) {
      const chainOption = options.verifyOnChain === true ? {} : options.verifyOnChain;
      try {
        chain = await verifyOnChainSettlement({
          transaction: settled.transaction, network: settled.network ?? accepted.network, asset: accepted.asset,
          payer: settled.payer ?? options.signer.address, payee: accepted.payTo, nonce: auth?.nonce ?? null, value: auth?.value ?? null,
        }, chainOption);
      } catch (e) {
        chain = { ok: false, code: "onchain_unavailable", reason: `The chain could not be read: ${String(e?.message ?? e).slice(0, 200)}` };
      }
      if (!chain.ok) {
        // The facilitator named a transaction, so the transfer may have happened. The intent stays open.
        const failure = failureOf(res, settled, chain);
        return attach(res, { intent, record: null, status: "unverified", failure });
      }
    }
    // CDP and others omit amount. The quote is what was signed; the chain's transfer replaces it when checked.
    const quoted = settled.amount ?? accepted.amount;
    const amount = chain?.ok ? chain.amount_minor : Number(quoted);
    if (!Number.isSafeInteger(amount)) {
      const failure = failureOf(res, settled, { code: "amount_missing", network: accepted.network,
        reason: "The facilitator did not report an amount, and the payment requirements had none. Pass verifyOnChain to read the transfer." });
      return attach(res, { intent, record: null, status: "unverified", failure });
    }
    const occurredAt = chain?.ok ? chain.occurred_at : new Date().toISOString();
    const evidence = {
      network: settled.network ?? accepted.network, payer: settled.payer ?? options.signer.address, payee: accepted.payTo,
      asset: accepted.asset, resource: required?.resource?.url ?? String(input), transaction: settled.transaction,
    };
    if (chain?.ok) {
      const quotedMinor = Number.isSafeInteger(Number(accepted.amount)) ? Number(accepted.amount) : null;
      const facilitatorMinor = settled.amount != null && Number.isSafeInteger(Number(settled.amount)) ? Number(settled.amount) : null;
      evidence.onchain = { ...chain.evidence, quoted_amount_minor: quotedMinor, facilitator_amount_minor: facilitatorMinor };
    }
    const record = book.seal({
      rail: "x402", source_id: settled.transaction, amount_minor: amount, currency,
      occurred_at: occurredAt, counterparty: luca.counterparty ?? accepted.payTo, counterparty_id: `wallet:${accepted.payTo}`,
      ...(luca.invoice_ref ? { invoice_ref: luca.invoice_ref } : {}), intent_id: intent.intent_id,
      nonce: auth?.nonce ?? null, state: chain?.ok || settled.success ? "cleared" : "pending",
      ...(chain?.ok ? { evidence_type: "onchain", network: chain.chain } : {}),
      evidence,
    });
    return attach(res, { intent, record, status: "paid", failure: null });
  };
}
