// The UCP intent_reference scheme network.luca.spr.intent-nonce.1: an Order's reference to the company's sealed SPR
// intent, checked from the intent, its sequence number, the company's public key and any sealed withdrawals. Three
// separate results: whether the reference matches the intent, whether the intent was in force when the Checkout
// completed (consent rules C1, C2, C3 and C9 of SPEC section 5.1), and whether the order was within the intent's
// limits (C4, C5). The total across every purchase under the intent (C7) and nonce reuse (C6) need the company's full
// book. Specification and vectors: https://luca.network/ucp/schemes/spr-intent-nonce/ . Apache-2.0.
import { createHash, createPublicKey } from "node:crypto";
import * as L from "./index.mjs";

export const UCP_INTENT_REFERENCE_SCHEME = "network.luca.spr.intent-nonce.1";
const SCHEME = UCP_INTENT_REFERENCE_SCHEME;
const VALUE = /^0x[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

// network.luca.ap2.checkout-mandate.1: the reference to a closed AP2 Checkout Mandate, the same bytes as AP2's
// Checkout Receipt reference: SHA-256 of the closed mandate's issuer-signed JWT, base64url without padding.
// Specification and vectors: https://luca.network/ucp/schemes/ap2-checkout-mandate/ .
export const AP2_CHECKOUT_MANDATE_SCHEME = "network.luca.ap2.checkout-mandate.1";
export function ap2CheckoutMandateReference(presentation) {
  if (typeof presentation !== "string" || !presentation.includes("~~")) throw new Error("presentation is the closed Checkout Mandate as AP2 presents it (an SD-JWT chain with ~~)");
  const jwt = presentation.slice(presentation.lastIndexOf("~~") + 2).split("~", 1)[0];
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt)) throw new Error("the closed mandate's issuer-signed JWT is not a compact JWT");
  return { scheme: AP2_CHECKOUT_MANDATE_SCHEME, value: createHash("sha256").update(jwt, "ascii").digest("base64url") };
}

// The reference an Order carries for purchase number seq under a sealed intent.
export function intentReferenceFor(intentPayloadSha256, seq = 0) {
  return { scheme: SCHEME, value: L.intentNonce(intentPayloadSha256, seq) };
}

const makeChecker = (L) => {
  return function check({ reference, evidence = null, order = null }) {
    const out = { reference_check: null, in_force_check: "not_evaluated", coverage_check: "not_evaluated", problems: [] };
    const fail = (result, why) => { out.reference_check = result; out.problems.push(why); return out; };

    if (!reference || reference.scheme !== SCHEME) return fail("scheme_not_this", `scheme is ${reference?.scheme ?? "absent"}; this checker reads ${SCHEME}`);
    if (typeof reference.value !== "string" || !VALUE.test(reference.value)) return fail("malformed", "value is not 0x followed by 64 lower-case hexadecimal characters");
    if (!evidence?.intent?.payload || !evidence?.intent?.seal) return fail("record_not_produced", "no sealed intent was produced");
    const { payload, seal } = evidence.intent;

    let key = null;
    try { key = createPublicKey(evidence.key_pem); } catch { key = null; }
    if (!key) return fail("key_unavailable", "the company's public key was not given or could not be read");
    const s = L.verifySeal(payload, seal, key);
    if (!s.key_matches) return fail("not_the_companys_key", "the intent is not sealed by the key given");
    if (!s.ok) return fail("seal_invalid", s.hash_matches ? "the seal's signature does not verify" : "the intent's content does not match its seal");
    const ci = L.checkIntent(payload);
    if (!ci.ok) return fail("intent_invalid", ci.problems.join("; "));
    const seq = evidence.seq;
    if (!Number.isInteger(seq) || seq < 0) return fail("seq_missing", "the sequence number of this purchase under the intent was not given");
    const expected = L.intentNonce(L.payloadSha256(payload), seq);
    if (reference.value !== expected) return fail("mismatch", `the value is not the intent nonce for sequence ${seq}`);
    out.reference_check = "matched";

    // In force at completion: SPR section 5 consent rules C1, C2, C3 and C9, timed at the Checkout's completion.
    const t = typeof order?.completed_at === "string" && INSTANT.test(order.completed_at) ? Date.parse(order.completed_at) : NaN;
    if (Number.isNaN(t)) { out.in_force_check = "unresolved"; out.problems.push("the order gives no completion time"); }
    else {
      const broken = [];
      if (t + L.CONSENT_SKEW_SECONDS * 1000 < Date.parse(payload.declared_at)) broken.push("not_yet_declared");
      if (t > Date.parse(payload.expires_at)) broken.push("expired");
      const withdrawals = (evidence.withdrawals ?? []).filter((w) => {
        if (!w?.payload || !w?.seal || !L.verifySeal(w.payload, w.seal, key).ok) return false;
        return w.payload.intent_payload_sha256 ? w.payload.intent_payload_sha256 === L.payloadSha256(payload) : w.payload.intent_id === payload.intent_id;
      });
      const w = withdrawals.map((x) => Date.parse(x.payload.cancelled_at)).filter((x) => !Number.isNaN(x)).sort((a, b) => a - b)[0];
      if (w !== undefined && t >= w) broken.push("withdrawn");
      const m = payload.mandate;
      if (m && ((m.valid_from && t < Date.parse(m.valid_from)) || (m.valid_until && t > Date.parse(m.valid_until)))) broken.push("outside_mandate_period");
      out.in_force_check = broken.length ? broken[0] : "in_force";
      if (broken.length) out.problems.push(`not in force at completion: ${broken.join(", ")}`);
    }

    // Within limits: SPR section 5 consent rules C4 and C5 for this one order. The total across every purchase
    // under the intent (C7) and nonce reuse (C6) need the company's full book and are not settled here.
    if (!order || !Number.isInteger(order.amount_minor) || typeof order.currency !== "string") { out.coverage_check = "unresolved"; out.problems.push("the order gives no amount and currency"); }
    else {
      const broken = [];
      if (payload.currency && payload.currency !== order.currency) broken.push("currency_differs");
      else if (Number.isInteger(payload.max_amount_minor) && order.amount_minor > payload.max_amount_minor) broken.push("over_cap");
      if (payload.payee && order.payee !== undefined && order.payee !== null && L.payeeKey(payload.payee) !== L.payeeKey(order.payee)) broken.push("payee_differs");
      out.coverage_check = broken.length ? broken[0] : "within_limits";
      if (broken.length) out.problems.push(`outside the intent's limits: ${broken.join(", ")}`);
    }
    return out;
  };
};
export const checkIntentReference = makeChecker(L);
