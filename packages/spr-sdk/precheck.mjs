// Checks before paying on MPP and AP2: ask before the credential is built or the mandate is signed, and stop on decline.
//
//   MPP  const fetchForMpp = guardMppFetch(fetch, { check });   // give this fetch to your MPP client
//        The seller's 402 challenge is passed to check() before the MPP client sees it. On decline it throws
//        PaymentDeclinedByLuca, so the client never builds or signs a credential.
//   AP2  await guardAp2({ check })(closedMandate, openMandate);  // call before signing the closed mandate
//
// check is any function that answers { decision: "approve" | "decline", id, reasons }: your SPR book's own check
// (bookCheck), a hosted Luca account (lucaCheck), or your wallet's.

export class PaymentDeclinedByLuca extends Error {
  constructor(checkId, reasons) { super(`The payment was declined (${checkId}): ${(reasons ?? []).join("; ")}`); this.checkId = checkId; this.reasons = reasons ?? []; }
}

const fromB64 = (s) => JSON.parse(Buffer.from(String(s).trim(), "base64url").toString("utf8"));

// Auth-params of a "Payment" challenge, read in one pass (no regular expression that can backtrack on a long
// header). A challenge longer than 16 KB is refused.
const MAX_CHALLENGE = 16384;
function authParams(header) {
  const s = String(header).trim().replace(/^Payment\s+/i, "");
  if (s.length > MAX_CHALLENGE) throw new Error("The Payment challenge is longer than 16 KB");
  const out = {}, n = s.length;
  const start = (c) => (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_";
  const name = (c) => start(c) || (c >= "0" && c <= "9") || c === "-";
  const space = (c) => c === " " || c === "\t";
  let i = 0;
  while (i < n) {
    if (!start(s[i])) { i++; continue; }
    const k0 = i++;
    while (i < n && name(s[i])) i++;
    const key = s.slice(k0, i).toLowerCase();
    let j = i;
    while (j < n && space(s[j])) j++;
    if (s[j] !== "=") continue;
    j++;
    while (j < n && space(s[j])) j++;
    if (s[j] !== '"') { i = j; continue; }
    let v = "";
    for (j++; j < n && s[j] !== '"'; j++) v += s[j] === "\\" && j + 1 < n ? s[++j] : s[j];
    if (j >= n) break;
    if (key !== "__proto__") out[key] = v;
    i = j + 1;
  }
  return out;
}

// Payment id="…", method="…", request="<base64url JSON>" → { id, method, request: {…}, … }
export function parseMppChallenge(header) {
  const out = authParams(header);
  if (typeof out.request === "string") { try { out.request = fromB64(out.request); } catch { /* left as text */ } }
  return out;
}

// fetch, wrapped for an MPP client: a 402 with a Payment challenge is checked before it is handed back.
export function guardMppFetch(baseFetch, options) {
  if (typeof options?.check !== "function") throw new Error("guardMppFetch needs a check function");
  const f = baseFetch ?? globalThis.fetch;
  return async function fetchForMpp(input, init) {
    const res = await f(input, init);
    const header = res.status === 402 ? res.headers.get("WWW-Authenticate") : null;
    if (!header || !/^\s*Payment\b/i.test(header)) return res;
    const answer = await options.check({ protocol: "mpp", challenge: header, terms: parseMppChallenge(header) });
    if (answer?.decision !== "approve") throw new PaymentDeclinedByLuca(answer?.id ?? null, answer?.reasons ?? ["No approval"]);
    return res;
  };
}

// Before an agent signs a closed AP2 payment mandate.
export function guardAp2(options) {
  if (typeof options?.check !== "function") throw new Error("guardAp2 needs a check function");
  return async function beforeSigning(closedMandate, openMandate) {
    const answer = await options.check({ protocol: "ap2", closed_mandate: closedMandate, open_mandate: openMandate ?? null });
    if (answer?.decision !== "approve") throw new PaymentDeclinedByLuca(answer?.id ?? null, answer?.reasons ?? ["No approval"]);
    return answer;
  };
}

// A hosted Luca account's check, with an agent's key: the account's agents, intents, mandates and spending rules.
export function lucaCheck({ url = "https://app.luca.network", apiKey, intentId, fetch: f = globalThis.fetch } = {}) {
  if (!apiKey) throw new Error("lucaCheck needs the agent's Luca API key");
  return async (req) => {
    const path = req.protocol === "mpp" ? "/v1/payment-checks/mpp" : "/v1/payment-checks/ap2";
    const body = req.protocol === "mpp" ? { challenge: req.challenge, currency: req.currency, intent_id: intentId }
      : { closed_mandate: req.closed_mandate, open_mandate: req.open_mandate, intent_id: intentId };
    const res = await f(new URL(path, url), { method: "POST", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Luca's check failed: ${out?.error ?? res.status}`);
    return out;
  };
}

// The SPR book's own check (self-declared limits), from the challenge or the closed mandate.
// currency is needed when the MPP challenge names its token by address.
export function bookCheck(book, { intentId, currency } = {}) {
  return async (req) => {
    let amount_minor, cur, counterparty;
    if (req.protocol === "mpp") {
      const r = req.terms?.request ?? {};
      cur = /^[A-Za-z]{3,4}$/.test(String(r.currency ?? "")) ? String(r.currency).toUpperCase() : currency;
      if (!cur) throw new Error("The challenge names its token by address: give bookCheck a currency");
      amount_minor = Number(r.amount); counterparty = r.recipient ?? req.terms?.realm ?? null;
    } else {
      amount_minor = req.closed_mandate?.payment_amount?.amount; cur = String(req.closed_mandate?.payment_amount?.currency ?? "").toUpperCase();
      counterparty = req.closed_mandate?.payee?.name ?? req.closed_mandate?.payee?.id ?? null;
    }
    if (!Number.isInteger(amount_minor)) throw new Error("No amount in minor units to check");
    return book.checkPayment({ amount_minor, currency: cur, counterparty, intent_id: intentId });
  };
}
