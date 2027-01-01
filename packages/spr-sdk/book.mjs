// The SPR book: an agent's sealed records, kept by the company on its own machine, with its own key.
//
// Two moments matter, and the book seals both:
//   declare(intent)    before paying: what the agent is about to buy, why, and the most it may pay. Sealed,
//                      so the record can later show the intent existed before the payment, and the intent's
//                      nonce returned, so the rail itself records which intent the payer signed under.
//   seal(settlement)   after paying: the payment, matched to its intent by ID or by the nonce alone, checked
//                      against the intent's window and cap.
// label(record) seals the company's side of the label the counterparty can confirm (SPR section 7).
//
// No call to Luca, unless you send the book there yourself (sendToLuca). Everything follows SPR (../../lib/spr/SPEC.md), so anyone can check the folder or an
// export of it with spr-verify and no Luca code. The folder:
//   key.pem              the company's Ed25519 key (created on first use, readable by its owner only), unless
//                        a key is passed in, for example from the operating system's keychain
//   keys.jsonl           its public key, and any earlier ones
//   intents.jsonl, cancellations.jsonl, checks.jsonl, records.jsonl, labels.jsonl   each sealed: { payload, seal }
//   mandate.json         optional: the limits the agent acts under (currency, per payment, validity)
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, statSync, openSync, readSync, closeSync, rmSync, renameSync, writeSync, fsyncSync, ftruncateSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import * as L from "@luca-network/spr";

export const SDK_PRODUCER = { name: "spr-sdk", version: "0.7.2" };
const RECORD_SCHEMA = "luca.record/0.7";   // SPR section 6; the hosted service seals the same schema
const INTENT_SCHEMA = "luca.intent/0.1";
const INTENT_STATUSES = ["open", "matched", "expired", "withdrawn"];
const PAGE_DEFAULT = 100, PAGE_MAX = 1000;
const pageLimit = (n) => { if (n == null) return PAGE_DEFAULT; const v = Number(n); if (!Number.isInteger(v) || v < 1) throw new Error("limit is a whole number of at least 1"); return Math.min(v, PAGE_MAX); };
const cursorOf = (c) => { if (c == null || c === "") return 0; const m = /^o:(\d{1,9})$/.exec(String(c)); if (!m) throw new Error("cursor is the next_cursor of an earlier page"); return Number(m[1]); };
const recordSummary = (r) => ({ record_id: r.payload.record_id, rail: r.payload.rail, amount_minor: r.payload.amount_minor,
  currency: r.payload.currency, settled_on: r.payload.settled_on, counterparty: r.payload.counterparty, intent_id: r.payload.intent?.intent_id ?? null,
  within_consent: r.payload.consent?.within_consent ?? null, payload_sha256: r.seal.payload_sha256 });
const CLOCK_SKEW_MS = 2 * 60_000;

const iso = (d) => d.toISOString().replace(/\.000Z$/, "Z");
// A time the agent gives must carry its offset. Without one, JavaScript reads it in this computer's time zone,
// so the same input would seal a different instant on a machine set to another zone.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
function instant(value, what) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value !== "string" || !INSTANT.test(value))
    throw new Error(`${what} must be an ISO 8601 time with its offset, such as 2026-10-28T12:00:00Z or 2026-10-28T12:00:00-07:00. ` +
      `${JSON.stringify(value)} has none, so it could be any time zone`);
  return new Date(value);
}
// What a local book's limits are: mandate.json is written by whoever keeps the book, so a check against it shows
// the agent stayed inside limits the company's own folder declares. It is not authority granted by someone else.
export const SELF_DECLARED = "self-declared";
// What one payment or approval takes from an intent's cap.
const spendOf = (x) => Math.abs(x.amount_minor ?? 0);
const lowerOrNull = (v) => (typeof v === "string" && v ? v.toLowerCase() : null);
const usedText = (u) => (u.used ? `; ${u.paid} already paid and ${u.open} approved under the intent` : "") + (u.repeatOf ? `; the same payment as ${u.repeatOf}, counted once` : "");
const hex = (n) => randomBytes(n).toString("hex");
function durationMs(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(s ?? "");
  if (!m || (!m[1] && !m[2] && !m[3])) throw new Error(`expires_in must be an ISO 8601 duration such as PT1H or P3D, got ${s}`);
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000;
}

const FILES = ["keys.jsonl", "intents.jsonl", "cancellations.jsonl", "checks.jsonl", "records.jsonl", "labels.jsonl", "buyer-intents.jsonl", "periods.jsonl"];
// One writer at a time: a book's folder may be opened by several processes (an MCP server and a script, an agent
// run twice). Each write takes book.lock, reads what the others appended since, writes, and lets go.
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

// A line left unfinished by a crash is moved to <file>.torn, kept as evidence, so the next record starts on a line of
// its own and the book still opens. Called under the lock, so no other writer is part way through a line.
function setAsideTornTail(file) {
  let size; try { size = statSync(file).size; } catch { return; }
  if (!size) return;
  const fd = openSync(file, "r+");
  try {
    const last = Buffer.alloc(1); readSync(fd, last, 0, 1, size - 1);
    if (last[0] === 10) return;
    const buf = Buffer.alloc(size); readSync(fd, buf, 0, size, 0);
    const end = buf.lastIndexOf(10) + 1;
    appendFileSync(file + ".torn", Buffer.concat([buf.subarray(end), Buffer.from("\n")]));
    ftruncateSync(fd, end);
  } finally { closeSync(fd); }
}
// ---- the Machine Payment Profile (draft 0.2, SPR RFC 0001) ----
// Optional facts about the agent, the principal, the mandate, the counterparty and the settlement, named after the
// Machine Payment Profile for XBRL GL. Each appears in a sealed payload only when it is given, so books that use
// none of them seal exactly what they sealed before.
function identifierOf(v) {
  if (v == null || v === "") return null;
  if (typeof v === "object") return v.value ? { scheme: v.scheme ? String(v.scheme) : null, value: String(v.value) } : null;
  const s = String(v), i = s.indexOf(":");
  return i > 0 ? { scheme: s.slice(0, i), value: s.slice(i + 1) } : { scheme: null, value: s };
}
// One payee, however it is written: "wallet:0xAbC" and "wallet:0xabc" are the same address, and domains and email
// addresses don't depend on case. Other schemes are compared as written.
function payeeKey(v) {
  const id = identifierOf(v);
  if (!id) return null;
  const scheme = (id.scheme ?? "").toLowerCase();
  const value = ["wallet", "domain", "email"].includes(scheme) || /^0x[0-9a-f]+$/i.test(id.value) ? id.value.trim().toLowerCase() : id.value.trim();
  return scheme ? `${scheme}:${value}` : value;
}
function mandateRefOf(m) {
  let sha256 = null;
  try { sha256 = L.sha256Hex(L.canonicalize(m)); } catch {}
  return { id: m.mandate_id ?? null, issuer: m.issuer ?? null, scope: m.scope ?? null, valid_from: m.valid_from ?? null, valid_until: m.valid_until ?? null, sha256 };
}
// The settlement evidence: the evidence given whole, or built from the settlement's network, kind and provider.
function evidenceOf(input) {
  const kind = input.evidence_type ?? null, network = input.network ?? null, provider = input.settlement_provider ?? null;
  if (!kind && !network && !provider) return input.evidence ?? null;
  const built = { kind: kind ?? "provider_reference", network, provider,
    ...(kind === "onchain" ? { chain: network, tx_hash: /^0x[0-9a-f]+$/i.test(input.source_id) ? input.source_id.toLowerCase() : input.source_id } : { reference: input.source_id }) };
  return { ...built, ...(input.evidence ?? {}) };
}
// The network the payment settled on, as a CAIP-2 chain identifier (SPR 0.6.1): the one given, else the evidence's
// network or chain where that is in CAIP-2 form. A name that is not CAIP-2 is refused rather than sealed.
function settlementNetworkOf(input) {
  if (input.settlement_network !== undefined && input.settlement_network !== null) {
    if (typeof input.settlement_network !== "string" || !L.CAIP2.test(input.settlement_network))
      throw new Error(`settlement_network must be a CAIP-2 chain identifier such as eip155:8453, got ${input.settlement_network}`);
    return input.settlement_network;
  }
  for (const v of [input.network, input.evidence?.network, input.evidence?.chain]) if (typeof v === "string" && L.CAIP2.test(v)) return v;
  return null;
}
// The settlement grade a record can show (RFC 0009, proposed): rail_anchored where the evidence is the payment's own
// transaction on a public chain, rail_confirmed where the caller names who confirmed it; otherwise none is written,
// which reads as self_reported.
function settlementGradeOf(input, evidence, sourceId) {
  if (evidence?.kind === "onchain" && evidence.chain && evidence.tx_hash && String(evidence.tx_hash).toLowerCase() === String(sourceId).toLowerCase()) return { grade: "rail_anchored" };
  if (typeof input.confirmed_by === "string" && input.confirmed_by.trim()) return { grade: "rail_confirmed", confirmed_by: input.confirmed_by.trim() };
  return null;
}
// The merchant's order ID and the processor's transaction ID: what a merchant's or a buyer's finance team, a
// processor and a card network use to find the same payment.
const REF_FIELDS = ["order_id", "processor_transaction_id", "invoice_ref"];
const refText = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
function paymentRefsOf(input, earlier) {
  const given = {};
  for (const k of REF_FIELDS) {
    const v = input[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || !v.trim() || v.length > 200) throw new Error(`${k} is the reference as text, up to 200 characters`);
    given[k] = v.trim();
  }
  // A retry that leaves them out keeps the ones first sealed; one that adds them keeps the others.
  const refs = { ...(earlier?.payment_refs ?? {}), ...given };
  return Object.keys(refs).length ? Object.fromEntries(REF_FIELDS.filter((k) => refs[k] !== undefined).map((k) => [k, refs[k]])) : null;
}
// How the buyer proved it was them at checkout: a 3-D Secure result, a passkey, a network token's cryptogram, a
// one-time code, or the buyer's own signed mandate. The evidence itself stays with the merchant or its processor;
// the record holds what it was, its result, its reference and, where given, its hash.
export const AUTH_METHODS = ["3ds", "passkey", "network_token", "otp", "agent_mandate", "other"];
function buyerAuthOf(a) {
  if (a === undefined || a === null) return null;
  if (typeof a !== "object") throw new Error("buyer_authentication is an object: { method, result, reference, sha256, at }");
  if (!AUTH_METHODS.includes(a.method)) throw new Error(`buyer_authentication.method is one of ${AUTH_METHODS.join(", ")}`);
  if (typeof a.result !== "string" || !a.result.trim()) throw new Error("buyer_authentication.result says how it ended, such as authenticated, attempted or failed");
  if (a.sha256 != null && !/^[0-9a-f]{64}$/i.test(a.sha256)) throw new Error("buyer_authentication.sha256 is the evidence's SHA-256 in hexadecimal (64 characters)");
  const out = { method: a.method, result: a.result.trim() };
  for (const k of ["reference", "eci", "provider"]) if (a[k] != null) out[k] = String(a[k]);
  if (a.sha256 != null) out.sha256 = a.sha256.toLowerCase();
  if (a.at != null) out.at = iso(instant(a.at, "buyer_authentication.at"));
  return out;
}
function profileFactsOf(input) {
  const out = {}, id = identifierOf(input.counterparty_id);
  if (input.counterparty_type || id) out.counterparty_ref = { type: input.counterparty_type ?? null, identifier: id };
  if (input.receipt?.ref || input.receipt?.sha256) {
    if (input.receipt.sha256 && !/^[0-9a-f]{64}$/i.test(input.receipt.sha256)) throw new Error("receipt.sha256 is the receipt's SHA-256 in hexadecimal (64 characters)");
    out.receipt = { ref: input.receipt.ref ?? null, sha256: input.receipt.sha256?.toLowerCase() ?? null, kind: input.receipt.kind ?? null };
  }
  return out;
}

// The dispute package's statement in plain words. Every line says what a sealed file in the package shows.
function disputeSummary(p, delivery, keyId) {
  const d = decimalsOf(p.currency), money = (m) => `${decimalAmount(Math.abs(m), d) || m} ${p.currency}`;
  const L2 = [];
  L2.push(`Payment evidence for ${p.record_id}`);
  L2.push("");
  L2.push(`Payment: ${money(p.amount_minor)} ${p.direction === "inflow" ? "received by" : "paid by"} ${p.entity} on ${p.occurred_at ?? p.settled_on}, ${p.rail} reference ${p.source.id}.`);
  const refs = p.payment_refs ?? {};
  if (refs.order_id || refs.processor_transaction_id || refs.invoice_ref)
    L2.push(`References: ${[refs.order_id && `order ${refs.order_id}`, refs.processor_transaction_id && `processor transaction ${refs.processor_transaction_id}`, refs.invoice_ref && `invoice ${refs.invoice_ref}`].filter(Boolean).join(", ")}.`);
  const b = p.buyer_intent;
  if (b) {
    L2.push(`Authorized by: ${b.entity ?? "the buyer"}${b.agent ? `, through its agent ${b.agent}` : ""}. Before paying, it declared this purchase: "${b.purpose}" (intent ${b.intent_id}). The declaration is sealed with the buyer's own key, ${b.key_id}, and checks with it.`);
    L2.push(`Against that declaration: ${b.checks.map((c) => `${c.ok ? "passed" : "FAILED"} ${c.check.replace(/_/g, " ")} (${c.detail})`).join("; ")}.`);
  } else L2.push("Authorized by: no buyer's intent is recorded for this payment.");
  const a = p.buyer_authentication;
  L2.push(a ? `Buyer authentication: ${a.method}, ${a.result}${a.reference ? `, reference ${a.reference}` : ""}${a.eci ? `, ECI ${a.eci}` : ""}${a.provider ? `, by ${a.provider}` : ""}${a.at ? `, at ${a.at}` : ""}${a.sha256 ? `; the evidence's SHA-256 is ${a.sha256}` : ""}.` : "Buyer authentication: none recorded.");
  if (delivery) L2.push(`Delivery: ${[delivery.method, delivery.delivered_at && `delivered ${delivery.delivered_at}`, delivery.reference && `reference ${delivery.reference}`, delivery.sha256 && `proof SHA-256 ${delivery.sha256}`].filter(Boolean).join(", ")}.`);
  L2.push("");
  L2.push(`Every statement above comes from a file in this package sealed with ${p.entity}'s key ${keyId}, or with the buyer's own key. Check the package with: spr-verify <folder> --key ${keyId}`);
  return L2.join("\n") + "\n";
}

// The book's payments as xBRL-CSV in the concepts of the draft profile: one row per payment, the current version of
// each record, with the intent it was paid under. There is no published taxonomy yet, so the report names none; the
// concept names, units and dimensions are the draft's, for review with the XBRL GL community.
export const MPP_NAMESPACE = "https://github.com/luca-network/spr/xbrl/mpp/draft-0.2";
const TOKEN_DECIMALS = { USDC: 6, USDT: 6, EURC: 6, PYUSD: 6, USDG: 6 };
function decimalsOf(currency) {
  if (TOKEN_DECIMALS[currency] !== undefined) return TOKEN_DECIMALS[currency];
  try { return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits; } catch { return null; }
}
function decimalAmount(minor, d) {
  if (d === null || !Number.isSafeInteger(minor)) return "";
  const neg = minor < 0, s = String(Math.abs(minor)).padStart(d + 1, "0");
  return (neg ? "-" : "") + (d ? `${s.slice(0, -d)}.${s.slice(-d)}` : s);
}
const isIso4217 = (c) => /^[A-Z]{3}$/.test(c) && TOKEN_DECIMALS[c] === undefined && decimalsOf(c) !== null;
// [column, concept (null for a column that only feeds a dimension), kind]
const MPP_COLUMNS = [
  ["transactionId", null, "key"], ["periodInstant", null, "param"], ["principalEntity", null, "param"], ["paymentUnit", null, "param"], ["paymentDecimals", null, "param"],
  ["recordVersion", "RecordVersion", "integer"], ["recordHash", "RecordHash", "string"], ["sealKeyIdentifier", "SealKeyIdentifier", "string"], ["assuranceSource", "AssuranceSource", "string"],
  ["agentIdentifier", "AgentIdentifier", "string"], ["agentType", "AgentType", "string"], ["agentProvider", "AgentProvider", "string"], ["agentVersion", "AgentVersion", "string"], ["agentOwner", "AgentOwner", "string"],
  ["principalIdentifier", "PrincipalIdentifier", "string"], ["principalIdentifierScheme", "PrincipalIdentifierScheme", "string"], ["principalName", "PrincipalName", "string"], ["principalType", "PrincipalType", "string"],
  ["mandateReference", "MandateReference", "string"], ["mandateIssuer", "MandateIssuer", "string"], ["mandateScope", "MandateScope", "string"],
  ["mandateValidityStart", "MandateValidityStart", "dateTime"], ["mandateValidityEnd", "MandateValidityEnd", "dateTime"], ["mandateReferenceHash", "MandateReferenceHash", "string"], ["mandateAuthority", "MandateAuthority", "string"],
  ["intentReference", "IntentReference", "string"], ["intentHash", "IntentHash", "string"], ["intentDeclaredAt", "IntentDeclaredAt", "dateTime"], ["intentExpiresAt", "IntentExpiresAt", "dateTime"],
  ["intentMaximumAmount", "IntentMaximumAmount", "monetary"], ["withinIntent", "WithinIntent", "boolean"], ["intentBindingStatus", "IntentBindingStatus", "string"],
  ["transactionPurpose", "TransactionPurpose", "string"], ["productOrServiceReference", "ProductOrServiceReference", "string"], ["transactionDescription", "TransactionDescription", "string"],
  ["counterpartyIdentifier", "CounterpartyIdentifier", "string"], ["counterpartyResolutionMethod", "CounterpartyResolutionMethod", "string"], ["counterpartyType", "CounterpartyType", "string"],
  ["paymentRail", "PaymentRail", "string"], ["paymentNetwork", "PaymentNetwork", "string"], ["paymentAsset", "PaymentAsset", "string"], ["paymentDirection", "PaymentDirection", "string"], ["paymentState", "PaymentState", "string"],
  ["paymentAmount", "PaymentAmount", "monetary"], ["paymentAmountMinor", "PaymentAmountMinorUnits", "integer"], ["paymentIdentifier", "PaymentIdentifier", "string"], ["paymentTimestamp", "PaymentTimestamp", "dateTime"],
  ["settlementReference", "SettlementReference", "string"], ["settlementEvidenceType", "SettlementEvidenceType", "string"], ["settlementEvidenceValue", "SettlementEvidenceValue", "string"], ["settlementProvider", "SettlementProvider", "string"],
  ["accountingDate", "AccountingDate", "date"], ["accountingTimeZone", "AccountingTimeZone", "string"], ["generalLedgerAccount", "GeneralLedgerAccount", "string"], ["accountingClassification", "AccountingClassification", "string"],
  ["receiptReference", "ReceiptReference", "string"], ["receiptHash", "ReceiptHash", "string"],
  ["orderReference", "OrderReference", "string"], ["processorTransactionReference", "ProcessorTransactionReference", "string"], ["invoiceReference", "InvoiceReference", "string"],
];
function mppRow(row, intent, book) {
  const p = row.payload, ip = intent?.payload ?? null, ev = p.evidence ?? {}, d = decimalsOf(p.currency);
  const principal = p.principal ?? null, pid = principal?.identifier ?? null, cp = p.counterparty_ref ?? null, m = ip?.mandate ?? null;
  const slug = (s) => String(s).normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "entity";
  const utc = (t) => t ? new Date(t).toISOString().replace(/\.\d{3}Z$/, "") : "";
  return {
    transactionId: p.record_id, periodInstant: utc(p.occurred_at),
    principalEntity: pid?.scheme === "lei" ? `lei:${pid.value}` : `spr:${slug(pid?.value ?? p.entity)}`,
    paymentUnit: isIso4217(p.currency) ? `iso4217:${p.currency}` : `mpp:${p.currency}`, paymentDecimals: d ?? "",
    recordVersion: p.version, recordHash: row.seal.payload_sha256, sealKeyIdentifier: row.seal.key_id, assuranceSource: p.reported_by ?? "",
    agentIdentifier: p.agent?.id ?? "", agentType: p.agent?.type ?? "", agentProvider: p.agent?.provider ?? "", agentVersion: p.agent?.version ?? "", agentOwner: p.agent?.owner ?? "",
    principalIdentifier: pid?.value ?? p.entity, principalIdentifierScheme: pid?.scheme ?? "", principalName: p.entity, principalType: principal?.type ?? "",
    mandateReference: m?.id ?? ip?.mandate_id ?? "", mandateIssuer: m?.issuer ?? "", mandateScope: m?.scope ?? "", mandateValidityStart: m?.valid_from ?? "", mandateValidityEnd: m?.valid_until ?? "",
    mandateReferenceHash: m?.sha256 ?? "", mandateAuthority: ip?.precheck?.authority ?? "",
    intentReference: ip?.intent_id ?? p.intent?.intent_id ?? "", intentHash: p.intent?.payload_sha256 ?? "", intentDeclaredAt: ip?.declared_at ?? "", intentExpiresAt: ip?.expires_at ?? "",
    intentMaximumAmount: ip?.max_amount_minor != null && ip.currency === p.currency ? decimalAmount(ip.max_amount_minor, d) : "",
    withinIntent: p.consent ? String(p.consent.within_consent === true) : "", intentBindingStatus: p.consent?.binding?.status ?? "",
    transactionPurpose: ip?.purpose ?? "", productOrServiceReference: ip?.product ?? "", transactionDescription: p.memo ?? "",
    counterpartyIdentifier: cp?.identifier?.value ?? p.counterparty ?? "", counterpartyResolutionMethod: cp?.identifier?.scheme ?? (p.counterparty ? "name" : ""), counterpartyType: cp?.type ?? "",
    paymentRail: p.rail, paymentNetwork: ev.network ?? ev.chain ?? "", paymentAsset: p.currency, paymentDirection: p.direction ?? "", paymentState: p.state ?? "",
    paymentAmount: decimalAmount(p.amount_minor, d), paymentAmountMinor: p.amount_minor, paymentIdentifier: p.source?.id ?? "", paymentTimestamp: p.occurred_at ?? "",
    settlementReference: p.source?.id ?? "", settlementEvidenceType: ev.kind ?? "", settlementEvidenceValue: ev.tx_hash ?? ev.reference ?? p.source?.id ?? "", settlementProvider: ev.provider ?? "",
    accountingDate: p.settled_on ?? "", accountingTimeZone: p.time_zone ?? book.cfg.timeZone,
    generalLedgerAccount: p.classification?.account?.code ?? p.gl_account ?? "", accountingClassification: p.classification?.nature?.code ?? "",
    receiptReference: p.receipt?.ref ?? "", receiptHash: p.receipt?.sha256 ?? "",
    orderReference: p.payment_refs?.order_id ?? "", processorTransactionReference: p.payment_refs?.processor_transaction_id ?? "", invoiceReference: p.payment_refs?.invoice_ref ?? "",
  };
}
// Text written by agents (purpose, memo, counterparty and the like) goes into a file people open in spreadsheets. A text
// cell that starts with = + - @, a tab or a carriage return is prefixed with an apostrophe, so a spreadsheet shows it
// as text and never runs it as a formula (OWASP's guidance on CSV injection). Numbers and dates are written as they are.
const FORMULA_START = /^[=+\-@\t\r]/;
function csvCell(v, kind = "string") {
  let s = v === null || v === undefined ? "" : String(v);
  if (kind === "string" && FORMULA_START.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function mppMetadata(csvName) {
  const columns = {};
  for (const [name, concept, kind] of MPP_COLUMNS) {
    if (!concept) { columns[name] = {}; continue; }
    columns[name] = { dimensions: { concept: `mpp:${concept}`, ...(kind === "monetary" ? { unit: "$paymentUnit" } : {}) }, ...(kind === "monetary" ? { decimals: "$paymentDecimals" } : {}) };
  }
  return {
    documentInfo: {
      documentType: "https://xbrl.org/2021/xbrl-csv",
      namespaces: { mpp: MPP_NAMESPACE, iso4217: "http://www.xbrl.org/2003/iso4217", lei: "http://standards.iso.org/iso/17442", spr: "https://github.com/luca-network/spr/entity" },
      taxonomy: [],
    },
    tableTemplates: { payments: { dimensions: { entity: "$principalEntity", period: "$periodInstant", "mpp:TransactionAxis": "$transactionId" }, columns } },
    tables: { payments: { template: "payments", url: csvName } },
  };
}
// book.lock taken on this computer by a process that is no longer running.
function lockOwnerGone(lock) {
  try {
    const info = JSON.parse(readFileSync(lock, "utf8"));
    if (info.host !== hostname() || info.pid === process.pid || !Number.isInteger(info.pid)) return false;
    try { process.kill(info.pid, 0); return false; } catch (e) { return e.code === "ESRCH"; }
  } catch { return false; }
}
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SLEEP = new Int32Array(new SharedArrayBuffer(4));
// One payment: with source.item where one rail reference carries several, such as two transfers in one batch
// transaction (SPR 0.7.1). A payment without an item keys, and so names its record, exactly as before.
const paymentKey = (p) => `${p.entity}:${p.rail}:${p.source.id}${p.source.item !== undefined ? `#${p.source.item}` : ""}`;
// What one import to Luca takes at most; a bigger book is sent in parts.
export const PART_MAX_RECORDS = 4000;
export const PART_MAX_BYTES = 8 * 1024 * 1024;

// The published test keys of the vectors (RFC 8032 test keys 1 and 2). Anyone has their private parts.
const TEST_KEY_IDS = new Set(["ed25519:a00579fb9f411e66", "ed25519:df45109f9d243cdb"]);
// Folders that sync to the cloud: a book there uploads its private key, and its lock does not hold across machines.
const SYNCED = /^(onedrive( - .+)?|dropbox|google drive|my drive|icloud drive|iclouddrive|mobile documents|cloudstorage|box|box sync|pclouddrive|mega)$/i;
export function syncedFolderOf(dir) {
  let p; try { p = realpathSync(dir); } catch { p = resolve(dir); }
  for (const v of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const root = process.env[v];
    if (root && (p === root || p.toLowerCase().startsWith(resolve(root).toLowerCase() + sep))) return root;
  }
  return p.split(/[\\/]/).find((seg) => SYNCED.test(seg)) ?? null;
}
// The private key file is the owner's alone: 0600 where the system honours it, and on Windows an access list that
// names only the current user. An existing key file others can read is reported.
function protectKeyFile(file) {
  if (process.platform !== "win32") return;
  try { execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`], { stdio: "ignore", windowsHide: true }); }
  catch { console.warn(`SPR: could not limit ${file} to your user alone; check who can read it`); }
}
function warnIfOpen(file) {
  if (process.platform === "win32") return;
  try { if (statSync(file).mode & 0o077) console.warn(`SPR: ${file} can be read by other users of this computer. Run: chmod 600 "${file}"`); } catch {}
}

export class SprBook {
  constructor(cfg) {
    if (!cfg?.agentId?.trim() || !cfg?.entity?.trim()) throw new Error("The book needs the agent's ID (agentId) and the company it pays for (entity)");
    if (!cfg.dir) throw new Error("The book needs a folder (dir) to keep its records in");
    this.cfg = { timeZone: "UTC", binding: false, now: () => new Date(), owner: null, producer: SDK_PRODUCER, ...cfg };
    this.dir = cfg.dir;
    mkdirSync(this.dir, { recursive: true });
    const synced = syncedFolderOf(this.dir);
    if (synced && !cfg.allowSyncedFolder && process.env.SPR_ALLOW_SYNCED_FOLDER !== "1")
      throw new Error(`The book's folder ${this.dir} is inside ${synced}, which syncs to the cloud: the private key would be uploaded, and two machines syncing one book would not see each other's lock. Choose a folder outside it, or pass allowSyncedFolder: true (SPR_ALLOW_SYNCED_FOLDER=1) if you accept that.`);
    this.keyFile = cfg.key ? null : join(this.dir, "key.pem");
    this.lockDepth = 0;
    this.reset();
    this.locked(() => {
      if (cfg.key) this.key = typeof cfg.key === "string" ? createPrivateKey(cfg.key) : cfg.key;
      else if (existsSync(this.keyFile)) { warnIfOpen(this.keyFile); this.key = createPrivateKey(readFileSync(this.keyFile, "utf8")); }
      else {
        this.key = generateKeyPairSync("ed25519").privateKey;
        writeFileSync(this.keyFile, this.key.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
        protectKeyFile(this.keyFile);
      }
      if (this.key.asymmetricKeyType !== "ed25519") throw new Error("The book's key must be Ed25519");
      this.keyId = L.keyIdFor(this.key);
      if (TEST_KEY_IDS.has(this.keyId)) throw new Error(`Key ${this.keyId} is a published test key from the SPR vectors; anyone can sign with it. Use a key of your own`);
      this.checkNotRetired();
      if (!this.keyring.has(this.keyId))
        this.append("keys.jsonl", { key_id: this.keyId, algorithm: "ed25519", public_pem: L.publicKeyPemOf(this.key), created_at: iso(this.now()), owner: this.cfg.entity });
    });
  }

  now() { return this.cfg.now(); }

  // ---- the folder ----
  // What is in memory, rebuilt from the files. Each file is read from where the last read stopped, so a write by
  // another process is picked up and a large book is not read again on every call.
  reset() {
    this.offsets = {};
    this.keyring = new Map();       // key_id -> keys.jsonl row
    this.intents = new Map();       // intent_id -> sealed intent
    this.byNonce = new Map();       // intent nonce (seq 0) -> sealed intent
    this.cancellations = new Map(); // intent_id -> sealed withdrawal
    this.records = [];              // every version, in the order sealed
    this.byPayment = new Map();     // entity:rail:source -> current version
    this.labels = [];
    this.approvedChecks = [];       // pre-payment checks that approved, for the duplicate check
    this.buyerIntents = new Map();  // payload hash -> { intent, key }: buyers' own sealed intents, kept by a merchant
    this.periods = [];              // sealed period statements, every version (RFC 0003)
  }
  refresh() {
    for (const n of FILES) {
      const f = join(this.dir, n);
      if (!existsSync(f)) { if (this.offsets[n]) { this.reset(); return this.refresh(); } continue; }
      const size = statSync(f).size, from = this.offsets[n] ?? 0;
      if (size < from) { this.reset(); return this.refresh(); }
      if (size === from) continue;
      const buf = Buffer.alloc(size - from), fd = openSync(f, "r");
      try { readSync(fd, buf, 0, buf.length, from); } finally { closeSync(fd); }
      const end = buf.lastIndexOf(10);   // only whole lines; a line being written is read next time
      if (end < 0) continue;
      this.offsets[n] = from + end + 1;
      for (const l of buf.subarray(0, end + 1).toString("utf8").split("\n")) if (l.trim()) this.ingest(n, JSON.parse(l));
    }
  }
  ingest(name, row) {
    if (name === "keys.jsonl") this.keyring.set(row.key_id, row);
    else if (name === "intents.jsonl") { this.intents.set(row.payload.intent_id, row); this.byNonce.set(L.intentNonce(row.seal.payload_sha256), row); }
    else if (name === "cancellations.jsonl") this.cancellations.set(row.payload.intent_id, row);
    else if (name === "records.jsonl") { this.records.push(row); this.byPayment.set(paymentKey(row.payload), row); }
    else if (name === "labels.jsonl") this.labels.push(row);
    else if (name === "checks.jsonl" && row.payload?.decision === "approve") this.approvedChecks.push(row.payload);
    else if (name === "buyer-intents.jsonl") this.buyerIntents.set(L.normalizeSeal(row.intent.seal).payload_sha256, row);
    else if (name === "periods.jsonl") this.periods.push(row);
  }
  locked(fn) {
    if (this.lockDepth > 0) { this.lockDepth++; try { return fn(); } finally { this.lockDepth--; } }
    const lock = join(this.dir, "book.lock"), deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try { writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() }), { flag: "wx" }); break; }
      catch (e) {
        // On Windows a lock another process is letting go of can refuse the open with EPERM or EACCES for a moment.
        if (e.code !== "EEXIST" && !(BUSY_CODES.has(e.code) && Date.now() <= deadline)) throw e;
        if (e.code === "EEXIST" && lockOwnerGone(lock)) { rmSync(lock, { force: true }); continue; }
        try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { force: true }); continue; } } catch { Atomics.wait(SLEEP, 0, 0, 5); continue; }
        if (Date.now() > deadline) throw new Error(`The book at ${this.dir} is busy: another process has held book.lock for over ${LOCK_WAIT_MS / 1000} seconds. If no other process is using the book, delete book.lock.`);
        Atomics.wait(SLEEP, 0, 0, 20);
      }
    }
    this.lockDepth = 1;
    try {
      this.refresh();
      if (this.key) this.checkNotRetired();
      return fn();
    } finally { this.lockDepth = 0; rmSync(lock, { force: true, maxRetries: 50, retryDelay: 20 }); }
  }
  // Another process may have rotated the key: pick up the new key from key.pem, or stop if the key was passed in.
  checkNotRetired() {
    for (;;) {
      const next = [...this.keyring.values()].find((k) => k.rotation?.payload?.from === this.keyId);
      if (!next) return;
      if (!this.keyFile) throw new Error(`The book's key ${this.keyId} was rotated to ${next.key_id}; open the book with the new key`);
      const k = createPrivateKey(readFileSync(this.keyFile, "utf8"));
      if (L.keyIdFor(k) === this.keyId) throw new Error(`The book's key ${this.keyId} was rotated to ${next.key_id}, but key.pem still holds the old key`);
      this.key = k; this.keyId = L.keyIdFor(k);
    }
  }
  append(name, row) {
    const file = join(this.dir, name);
    setAsideTornTail(file);
    const fd = openSync(file, "a");
    try { writeSync(fd, JSON.stringify(row) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
    this.refresh();
  }
  // The agent and the principal as sealed in intents and records: the optional profile facts only when set.
  agentInfo() {
    const c = this.cfg;
    return { id: c.agentId, owner: c.owner, ...(c.agentType ? { type: c.agentType } : {}), ...(c.agentProvider ? { provider: c.agentProvider } : {}), ...(c.agentVersion ? { version: c.agentVersion } : {}) };
  }
  principalInfo() {
    const id = identifierOf(this.cfg.entityIdentifier);
    return this.cfg.entityType || id ? { principal: { type: this.cfg.entityType ?? null, identifier: id } } : {};
  }
  // xBRL-CSV of the book's payments (the draft Machine Payment Profile): a metadata file and a CSV, in a folder of
  // their own outside the book's folder.
  exportXbrlCsv(outDir, opts = {}) {
    const out = resolve(outDir);
    if (out === resolve(this.dir)) throw new Error("Export to a folder of its own, outside the book's folder, which holds the private key");
    const csvName = "mpp-payments.csv", metaName = "mpp-report.json";
    if (!opts.overwrite && (existsSync(join(out, csvName)) || existsSync(join(out, metaName))))
      throw new Error(`${outDir} already holds an xBRL-CSV export; choose another folder, or pass overwrite: true to replace it`);
    const rows = this.locked(() => this.current().map((r) => mppRow(r, r.payload.intent?.intent_id ? this.intents.get(r.payload.intent.intent_id) : null, this)));
    mkdirSync(out, { recursive: true });
    const names = MPP_COLUMNS.map(([n]) => n);
    writeFileSync(join(out, csvName), [names.join(","), ...rows.map((r) => names.map((n, k) => csvCell(r[n], MPP_COLUMNS[k][2])).join(","))].join("\r\n") + "\r\n");
    writeFileSync(join(out, metaName), JSON.stringify(mppMetadata(csvName), null, 2) + "\n");
    return { folder: outDir, files: [metaName, csvName], rows: rows.length, namespace: MPP_NAMESPACE };
  }
  sealRow(payload) { return { payload, seal: L.sealWith(payload, this.key) }; }
  mandate() {
    const f = join(this.dir, "mandate.json");
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
  }
  localDate(at) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: this.cfg.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  }

  // The mandate's limits, checked against the most the agent could pay.
  // With a payee given (undefined skips it), a mandate that lists its payees is checked against it too.
  mandateChecks(amount, currency, at, payee) {
    const m = this.mandate();
    if (!m) return { decision: "none", authority: "none", checks: [], mandate_id: null };
    const checks = [];
    if (m.currency) checks.push({ check: "currency", ok: !currency || currency === m.currency, detail: `Mandate in ${m.currency}; intent in ${currency ?? "no currency"}` });
    if (m.max_per_payment_minor !== undefined) checks.push({ check: "per_payment", ok: amount === null || amount <= m.max_per_payment_minor, detail: `Limit ${m.max_per_payment_minor}; up to ${amount ?? "no amount given"}` });
    if (m.valid_from || m.valid_until) checks.push({ check: "in_date", ok: (!m.valid_from || at >= new Date(m.valid_from)) && (!m.valid_until || at <= new Date(m.valid_until)),
      detail: `Valid ${m.valid_from ?? "any time"} to ${m.valid_until ?? "no end"}` });
    if (Array.isArray(m.payees) && payee !== undefined) {
      const listed = m.payees.map((x) => payeeKey(typeof x === "object" && x !== null && !x.value ? x.id : x)).filter(Boolean);
      checks.push({ check: "approved_payee", ok: payee !== null && listed.includes(payee),
        detail: payee === null ? "No payee given, and the mandate pays only the payees it lists" : listed.includes(payee) ? `${payee} is on the mandate's list of payees` : `${payee} is not on the mandate's list of payees` });
    }
    return { decision: checks.every((c) => c.ok) ? "within_mandate" : "outside_mandate", authority: SELF_DECLARED, checks, mandate_id: m.mandate_id ?? null };
  }

  // ---- before paying ----
  declare(input) { return this.recordIntent(input); }
  recordIntent(input) { return this.locked(() => this._recordIntent(input)); }
  _recordIntent(input) {
    if (!input?.purpose?.trim()) throw new Error("purpose is required: why you are paying, in one sentence");
    const cap = input.max_amount_minor ?? null;
    if (cap !== null && (!Number.isSafeInteger(cap) || cap <= 0)) throw new Error("max_amount_minor must be a positive integer in minor units");
    if (cap !== null && input.expected_amount_minor != null && input.expected_amount_minor > cap) throw new Error("expected_amount_minor is above max_amount_minor");
    const now = this.now();
    const ttl = input.expires_in ? durationMs(input.expires_in) : (input.expires_in_hours ?? 72) * 3600_000;
    const currency = input.currency ? input.currency.toUpperCase() : null;
    const payee = input.payee_id ? identifierOf(input.payee_id) : null;
    const pre = this.mandateChecks(cap ?? input.expected_amount_minor ?? null, currency, now, payee ? payeeKey(payee) : undefined);
    const payload = {
      schema: INTENT_SCHEMA, intent_id: `int_${hex(10)}`,
      agent: this.agentInfo(), entity: this.cfg.entity, ...this.principalInfo(), mandate_id: pre.mandate_id ?? null,
      ...(this.mandate() ? { mandate: mandateRefOf(this.mandate()) } : {}),
      purpose: input.purpose.trim(), counterparty: input.counterparty ?? null, ...(payee ? { payee } : {}),
      expected_amount_minor: input.expected_amount_minor ?? null, max_amount_minor: cap, currency,
      rail: input.rail ?? null, rail_ref: input.rail_ref ?? null, terms: input.terms ?? null, ...(input.product ? { product: String(input.product) } : {}),
      declared_at: iso(now), expires_at: iso(new Date(now.getTime() + ttl)),
      precheck: { decision: pre.decision, authority: pre.authority, checks: pre.checks }, producer: this.cfg.producer,
    };
    const row = this.sealRow(payload);
    this.append("intents.jsonl", row);
    return {
      intent_id: payload.intent_id, decision: pre.decision, authority: pre.authority, checks: pre.checks, declared_at: payload.declared_at, expires_at: payload.expires_at,
      max_amount_minor: cap, seal: row.seal,
      binding: this.cfg.binding ? { scheme: L.INTENT_NONCE_SCHEME, nonce: L.intentNonce(row.seal.payload_sha256) } : null,
    };
  }
  // The intent's nonce, whether or not the book returns it on declare.
  nonceFor(intentId, seq = 0) {
    const i = this.intents.get(intentId);
    if (!i) throw new Error(`No intent ${intentId} in this book`);
    return L.intentNonce(i.seal.payload_sha256, seq);
  }

  cancelIntent(intentId, reason) { return this.locked(() => this._cancelIntent(intentId, reason)); }
  _cancelIntent(intentId, reason) {
    const i = this.intents.get(intentId);
    if (!i) throw new Error(`No intent ${intentId} in this book`);
    if (!reason?.trim()) throw new Error("Say why the intent is withdrawn");
    if (this.cancellations.has(intentId)) return this.cancellations.get(intentId).payload;
    const row = this.sealRow({ schema: "luca.intent-cancellation/0.1", intent_id: intentId, intent_payload_sha256: i.seal.payload_sha256,
      by: this.cfg.agentId, reason: reason.trim(), cancelled_at: iso(this.now()), producer: this.cfg.producer });
    this.append("cancellations.jsonl", row);
    return row.payload;
  }

  getIntent(intentId) {
    this.refresh();
    const i = this.intents.get(intentId);
    if (!i) throw new Error(`No intent ${intentId} in this book`);
    const paid = this.current().filter((r) => r.payload.intent?.intent_id === intentId).map((r) => r.payload.record_id);
    const status = this.cancellations.has(intentId) ? "withdrawn" : paid.length ? "matched" : new Date(i.payload.expires_at) < this.now() ? "expired" : "open";
    return { ...i.payload, status, records: paid, seal: i.seal };
  }

  intentFor(intentId, nonce) {
    if (intentId) return this.intents.get(intentId) ?? null;
    if (nonce) return this.byNonce.get(nonce.toLowerCase()) ?? null;
    return null;
  }

  // Before paying: is this payment inside an open intent and the mandate? The answer is sealed and kept.
  checkPayment(input) { return this.locked(() => this._checkPayment(input)); }
  _checkPayment(input) {
    const now = this.now();
    const currency = String(input.currency ?? "").toUpperCase();
    const i = this.intentFor(input.intent_id, input.nonce);
    const consent = i ? this.consent(i, { at: now, amount: input.amount_minor, currency, nonce: input.nonce ?? null, use: { request: input } }) : null;
    const payee = payeeKey(input.payee_id);
    const m = this.mandateChecks(Math.abs(input.amount_minor), currency, now, payee);
    const intentPayee = i?.payload.payee ? payeeKey(i.payload.payee) : null;
    const checks = [
      { check: "open_intent", ok: Boolean(i), detail: i ? `Intent ${i.payload.intent_id}` : "No intent named or matched by the nonce" },
      ...(consent?.checks ?? []).filter((c) => c.severity === "hard"),
      ...(intentPayee ? [{ check: "payee_matches_intent", ok: payee === intentPayee,
        detail: payee === intentPayee ? `Paying ${payee}, the payee the intent named` : `The intent named ${intentPayee}; this payment is to ${payee ?? "a payee not given"}` }] : []),
      ...m.checks,
      ...this.duplicateChecks({ invoice: refText(input.invoice_ref), payee, counterparty: input.counterparty ?? null, amount: Math.abs(input.amount_minor), currency, at: now, intentId: i?.payload.intent_id ?? null }),
    ];
    const row = this.sealRow({ schema: "luca.payment-check/0.1", id: `pck_${hex(8)}`, checked_at: iso(now), agent: this.cfg.agentId, intent_id: i?.payload.intent_id ?? null,
      request: { ...input },
     
      decision: checks.every((c) => c.ok) ? "approve" : "decline", authority: m.authority, checks, producer: this.cfg.producer });
    this.append("checks.jsonl", row);
    if (row.payload.decision === "approve") this.approvedChecks.push(row.payload);
    return { id: row.payload.id, decision: row.payload.decision, authority: m.authority, checks, reasons: checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.detail}`), seal: row.seal };
  }

  // The same invoice paid twice, or (where the mandate sets duplicate_window) the same amount to the same payee again
  // within the window. Payments already recorded count, and so do approvals under another intent, since a payment
  // approved a moment ago may not be recorded yet. A retry under the same intent is not a duplicate.
  duplicateChecks(p) {
    const out = [];
    const partyOf = (payee, counterparty) => payee ?? (counterparty ? `name:${counterparty}` : null);
    const party = partyOf(p.payee, p.counterparty);
    const recPartyOf = (r) => partyOf(payeeKey(r.counterparty_ref?.identifier ?? null), r.counterparty ?? null);
    const chkPartyOf = (c) => partyOf(payeeKey(c.request?.payee_id ?? null), c.request?.counterparty ?? null);
    const otherIntent = (c) => (c.intent_id ?? c.request?.intent_id ?? null) !== p.intentId;
    const outflows = this.current().map((r) => r.payload).filter((r) => r.direction !== "inflow" && r.state !== "refunded");
    if (p.invoice) {
      const same = (x) => !party || !x || x === party;
      const paid = outflows.find((r) => r.payment_refs?.invoice_ref === p.invoice && same(recPartyOf(r)));
      const approved = this.approvedChecks.find((c) => refText(c.request?.invoice_ref) === p.invoice && otherIntent(c) && same(chkPartyOf(c)));
      out.push({ check: "not_already_paid", ok: !paid && !approved,
        detail: paid ? `Invoice ${p.invoice} was already paid: ${paid.record_id}` : approved ? `Invoice ${p.invoice} was already approved for payment: ${approved.id}` : `Invoice ${p.invoice} has not been paid before` });
    }
    const w = this.mandate()?.duplicate_window;
    if (w && party) {
      let ms;
      try { ms = durationMs(w); } catch { throw new Error(`duplicate_window in mandate.json must be an ISO 8601 duration such as P1D or PT12H, got ${w}`); }
      const since = p.at.getTime() - ms;
      const sameAmount = (a, c) => Math.abs(a) === p.amount && String(c ?? "").toUpperCase() === p.currency;
      const paid = outflows.find((r) => recPartyOf(r) === party && sameAmount(r.amount_minor, r.currency) && Date.parse(r.occurred_at) >= since);
      const approved = this.approvedChecks.find((c) => chkPartyOf(c) === party && otherIntent(c) && sameAmount(c.request?.amount_minor ?? 0, c.request?.currency) && Date.parse(c.checked_at) >= since);
      const hit = paid?.record_id ?? approved?.id ?? null;
      out.push({ check: "not_a_repeat", ok: !hit, detail: hit ? `The same amount to ${party} within ${w}: ${hit}` : `No payment of the same amount to ${party} within ${w}` });
    }
    return out;
  }


  // What is already used under an intent's cap: payments recorded under it and approvals given under it that are not
  // yet paid. A new check is the same payment as an earlier approval only with the same nonce or invoice reference,
  // the same amount and the same payee, and only until that approval is paid. When recording a payment, only
  // payments made before it count, so a later payment never changes an earlier record's answer.
  useUnder(intentId, currency, { request = null, excludeKey = null, before = null } = {}) {
    let paid = 0, open = 0, repeatOf = null;
    const nonces = new Set(), invoices = new Set();
    for (const row of this.current()) {
      const r = row.payload;
      if (r.intent?.intent_id !== intentId || r.direction === "inflow" || r.state === "refunded") continue;
      const n = lowerOrNull(r.rail_authorization?.[0]?.reference ?? r.consent?.binding?.nonce ?? null);
      if (n) nonces.add(n);
      if (r.payment_refs?.invoice_ref) invoices.add(r.payment_refs.invoice_ref);
      if (excludeKey && paymentKey(r) === excludeKey) continue;
      if (before && !(Date.parse(r.occurred_at) < before.getTime() || (Date.parse(r.occurred_at) === before.getTime() && excludeKey && paymentKey(r) < excludeKey))) continue;
      if (currency && String(r.currency).toUpperCase() !== currency) continue;
      paid += spendOf(r);
    }
    const counted = new Set(), ids = new Set();
    if (!before) for (const c of this.approvedChecks) {
      if ((c.intent_id ?? null) !== intentId || ids.has(c.id)) continue;
      ids.add(c.id);
      const n = lowerOrNull(c.request?.nonce), inv = refText(c.request?.invoice_ref);
      if ((n && nonces.has(n)) || (inv && invoices.has(inv))) continue;
      // Approvals of the same payment (same reference, amount and payee) count once.
      const same = (n || inv) ? `${n ?? ""}|${inv ?? ""}|${Math.abs(c.request?.amount_minor ?? 0)}|${payeeKey(c.request?.payee_id ?? null) ?? ""}` : null;
      if (same && counted.has(same)) continue;
      if (same) counted.add(same);
      if (request && !repeatOf) {
        const sameRef = (n && n === lowerOrNull(request.nonce)) || (inv && inv === refText(request.invoice_ref));
        const sameAmount = Math.abs(c.request?.amount_minor ?? 0) === Math.abs(request.amount_minor ?? 0);
        const samePayee = payeeKey(c.request?.payee_id ?? null) === payeeKey(request.payee_id ?? null);
        if (sameRef && sameAmount && samePayee) { repeatOf = c.id; continue; }
      }
      if (currency && String(c.request?.currency ?? "").toUpperCase() !== currency) continue;
      open += spendOf({ ...c.request, currency });
    }
    return { used: paid + open, paid, open, repeatOf };
  }

  consent(i, p) {
    const ip = i.payload;
    const checks = [];
    const hard = (check, ok, detail) => checks.push({ check, ok, detail, severity: "hard" });
    hard("declared_before_payment", p.at.getTime() + CLOCK_SKEW_MS >= Date.parse(ip.declared_at), `Intent declared ${ip.declared_at}; paid ${iso(p.at)}`);
    hard("before_intent_expiry", p.at.getTime() <= Date.parse(ip.expires_at), `Intent expires ${ip.expires_at}; paid ${iso(p.at)}`);
    const c = this.cancellations.get(ip.intent_id);
    if (c) hard("not_withdrawn", p.at.getTime() < Date.parse(c.payload.cancelled_at), `Intent withdrawn ${c.payload.cancelled_at}; paid ${iso(p.at)}`);
    if (ip.max_amount_minor !== null) {
      const authorized = Math.abs(p.amount);
      const comparable = !ip.currency || ip.currency === p.currency;
      const use = this.useUnder(ip.intent_id, ip.currency ?? p.currency, p.use ?? {});
      const already = use.used;
      hard("within_intent_cap", comparable && already + authorized <= ip.max_amount_minor, comparable
        ? `Cap ${ip.max_amount_minor}; paid ${authorized} (${p.currency} minor units)${usedText(use)}`
        : `Paid in ${p.currency}, which cannot be compared with the ${ip.currency} cap here`);
    }
    const expected = L.intentNonce(i.seal.payload_sha256);
    const binding = p.nonce
      ? { scheme: L.INTENT_NONCE_SCHEME, status: p.nonce.toLowerCase() === expected ? "bound" : "unbound", nonce: p.nonce.toLowerCase(), expected, seq: 0 }
      : { scheme: L.INTENT_NONCE_SCHEME, status: "not_applicable", nonce: null, expected, seq: 0 };
    return { intent_id: ip.intent_id, within_consent: checks.every((x) => x.ok), checks, binding };
  }

  current() {
    return [...this.byPayment.values()];
  }

  // ---- after paying ----
  seal(input) { return this.recordSettlement(input); }
  // A payment the agent made (or received), sealed as reported_by "agent". Reporting the same payment again
  // with different facts makes a new version that names the one it replaces; the same facts return the record.
  recordSettlement(input) { return this.locked(() => this._recordSettlement(input)); }
  _recordSettlement(input) {
    if (!input?.rail || !input.source_id) throw new Error("rail and source_id are required");
    if (!Number.isSafeInteger(input.amount_minor)) throw new Error("amount_minor must be an integer in minor units");
    if (!input.currency) throw new Error("currency is required");
    const currency = input.currency.toUpperCase();
    const sourceId = /^0x[0-9a-f]+$/i.test(input.source_id) ? input.source_id.toLowerCase() : input.source_id;
    const item = input.source_item ?? input.sourceItem;
    const sourceItem = item === undefined || item === null ? undefined : String(item);
    if (sourceItem !== undefined && !L.SOURCE_ITEM.test(sourceItem)) throw new Error("source_item is 1 to 128 visible ASCII characters, such as a transfer's log index");
    const key = `${this.cfg.entity}:${input.rail}:${sourceId}${sourceItem !== undefined ? `#${sourceItem}` : ""}`;
    // One reference is one payment, or several named by item, never both (SPEC section 6).
    const base = `${this.cfg.entity}:${input.rail}:${sourceId}`;
    for (const k of this.byPayment.keys()) {
      if (sourceItem === undefined ? k.startsWith(`${base}#`) : k === base)
        throw new Error(sourceItem === undefined
          ? `${sourceId} already has payments named by source_item in this book; give this one its source_item too`
          : `${sourceId} is already recorded as one payment without a source_item in this book`);
    }
    const earlier = this.byPayment.get(key) ?? null;
    // Without occurred_at the record says so and takes the time of sealing; a retry keeps the time first sealed.
    const timeGiven = input.occurred_at !== undefined && input.occurred_at !== null;
    const at = timeGiven ? instant(input.occurred_at, "occurred_at") : earlier ? new Date(earlier.payload.occurred_at) : this.now();
    const timeNote = timeGiven ? null : earlier ? (earlier.payload.occurred_at_source ?? null) : "not given: the time the book sealed it";
    const nonce = (input.nonce ?? input.x402?.authorization?.nonce ?? null)?.toLowerCase() ?? null;
    const i = this.intentFor(input.intent_id, nonce);
    if (input.intent_id && !i) throw new Error(`No intent ${input.intent_id} in this book`);
    const direction = input.direction ?? "outflow";
    const refs = paymentRefsOf(input, earlier?.payload);
    const network = settlementNetworkOf(input);
    // The authorization the purchase was made under, held by a platform or a mandate (an AP2 Checkout Receipt's reference).
    const authRef = input.authorization_reference ?? null;
    if (authRef !== null && !L.isAuthorizationReference(authRef))
      throw new Error("authorization_reference is { scheme, value }: a reverse-domain scheme and 1 to 512 visible ASCII characters, as in UCP's intent_reference");
    const authorizationRef = authRef ? { scheme: authRef.scheme, value: authRef.value } : earlier?.payload.authorization_reference ?? null;
    // At a merchant: the buyer's own sealed intent, checked with the buyer's key, and how the buyer authenticated.
    const buyer = input.buyer_intent ? this.buyerIntentOf(input.buyer_intent, input.buyer_key, { at, amount: input.amount_minor, currency }) : null;
    const buyerIntent = buyer?.ref ?? earlier?.payload.buyer_intent ?? null;
    const buyerAuth = buyerAuthOf(input.buyer_authentication) ?? earlier?.payload.buyer_authentication ?? null;
    const consent = i && direction === "outflow" ? this.consent(i, { at, amount: input.amount_minor, currency, nonce, use: { excludeKey: key, before: at } }) : null;

    const facts = {
      direction, state: input.amount_minor < 0 ? "refunded" : input.state === "pending" ? "pending" : "cleared",
      amount_minor: input.amount_minor, currency, occurred_at: iso(at), counterparty: input.counterparty ?? null,
      memo: input.memo ?? null, intent: i ? { intent_id: i.payload.intent_id, payload_sha256: i.seal.payload_sha256 } : null,
      ...(refs ? { payment_refs: refs } : {}),
      ...(network ? { settlement_network: network } : {}),
      ...(authorizationRef ? { authorization_reference: authorizationRef } : {}),
      ...(buyerIntent ? { buyer_intent: buyerIntent } : {}),
      ...(buyerAuth ? { buyer_authentication: buyerAuth } : {}),
    };
    // The same facts again are a retry. Different facts under the same payment are a correction, and need a reason;
    // only a pending payment clearing is taken as it comes.
    let correction = null;
    if (earlier) {
      const changed = Object.keys(facts).filter((k) => L.canonicalize(facts[k] ?? null) !== L.canonicalize(earlier.payload[k] ?? null));
      if (!changed.length) return { status: "unchanged", record_id: earlier.payload.record_id, seal: earlier.seal };
      // Taken as it comes: a pending payment clearing, and an order or processor reference added where none was sealed.
      const added = (k) => (k === "payment_refs" && Object.keys(earlier.payload.payment_refs ?? {}).every((f) => earlier.payload.payment_refs[f] === refs?.[f]))
        || ((k === "buyer_intent" || k === "buyer_authentication" || k === "settlement_network" || k === "authorization_reference") && earlier.payload[k] === undefined);
      const clearing = changed.every((k) => (k === "state" && earlier.payload.state === "pending") || added(k));
      const reason = typeof input.correction?.reason === "string" ? input.correction.reason.trim() : "";
      if (!clearing && !reason)
        return { status: "conflict", record_id: earlier.payload.record_id, sealed: false,
          differs: changed.map((k) => ({ field: k, sealed: earlier.payload[k] ?? null, given: facts[k] ?? null })),
          how: "Nothing was sealed. If the sealed record is wrong, call again with correction: { reason }. If this is another payment, give it its own source_id." };
      if (reason) correction = { reason };
    }
    const version = earlier ? earlier.payload.version + 1 : 1;
    const payload = {
      schema: RECORD_SCHEMA,
      record_id: `LR-${input.rail.toUpperCase()}-${L.sha256Hex(key).slice(0, 10).toUpperCase()}-v${version}`,
      version, supersedes: earlier?.payload.record_id ?? null,
      changed: earlier ? Object.keys(facts).filter((k) => L.canonicalize(facts[k] ?? null) !== L.canonicalize(earlier.payload[k] ?? null)) : [],
      entity: this.cfg.entity, entity_id: this.cfg.entity, rail: input.rail, reported_by: "agent",
      source: { id: sourceId, ...(sourceItem !== undefined ? { item: sourceItem } : {}), payload_sha256: L.hashSourcePayload(input) },
      ...facts,
      ...(timeNote ? { occurred_at_source: timeNote } : {}),
      ...(correction ? { correction } : {}),
      time_zone: this.cfg.timeZone, settled_on: this.localDate(at),
      agent: this.agentInfo(),
      rail_authorization: nonce ? [{ scheme: `${input.rail}_payment`, reference: nonce }] : [],
      consent, evidence: evidenceOf(input), ...this.principalInfo(), ...profileFactsOf(input), producer: this.cfg.producer,
    };
    const grade = settlementGradeOf(input, payload.evidence, sourceId);
    if (grade) payload.settlement_grade = grade;
    const problems = L.checkRecord(payload).problems;
    if (problems.length) throw new Error(`The record would not meet SPR: ${problems.join("; ")}`);
    if (buyer && !this.buyerIntents.has(buyer.ref.payload_sha256)) {
      const b = { intent: buyer.intent, key: buyer.key };
      this.append("buyer-intents.jsonl", b);
      this.buyerIntents.set(buyer.ref.payload_sha256, b);
    }
    const row = this.sealRow(payload);
    this.append("records.jsonl", row);
    return { status: earlier ? "new_version" : "recorded", record_id: payload.record_id, within_consent: consent?.within_consent ?? null,
      binding: consent?.binding.status ?? null, checks: consent?.checks ?? [],
      seal: row.seal };
  }

  // The buyer's sealed intent as a merchant receives it at checkout, with the buyer's public key. Its seal must check
  // with that key; then it is compared with the payment: declared before it, not expired, and within its cap.
  buyerIntentOf(intent, key, p) {
    const pem = typeof key === "string" ? key : key?.public_pem;
    if (!pem) throw new Error("buyer_key is the buyer's public key (PEM, or { public_pem }), so the buyer's intent can be checked");
    let keyId;
    try { keyId = L.keyIdFor(pem); } catch { throw new Error("buyer_key is not a public key SPR can read (Ed25519, PEM)"); }
    const s = L.normalizeSeal(intent?.seal ?? {});
    if (s.key_id !== keyId) throw new Error(`The buyer's intent is sealed by ${s.key_id}, not by the buyer key given (${keyId})`);
    if (!L.verifySeal(intent.payload, s, pem, key?.algorithm ?? s.algorithm).ok) throw new Error("The buyer's intent does not check with the buyer's key: it was changed, or sealed by another key");
    const c = L.checkIntent(intent.payload);
    if (!c.ok) throw new Error(`The buyer's intent is missing SPR's core fields: ${c.problems.join("; ")}`);
    const ip = intent.payload, checks = [];
    checks.push({ check: "declared_before_payment", ok: p.at.getTime() + CLOCK_SKEW_MS >= Date.parse(ip.declared_at), detail: `Declared ${ip.declared_at}; paid ${iso(p.at)}` });
    checks.push({ check: "before_intent_expiry", ok: p.at.getTime() <= Date.parse(ip.expires_at), detail: `Expires ${ip.expires_at}; paid ${iso(p.at)}` });
    if (ip.max_amount_minor != null) {
      const comparable = !ip.currency || ip.currency === p.currency;
      checks.push({ check: "within_intent_cap", ok: comparable && Math.abs(p.amount) <= ip.max_amount_minor,
        detail: comparable ? `Cap ${ip.max_amount_minor}; paid ${Math.abs(p.amount)} (${p.currency} minor units)` : `Paid in ${p.currency}, which cannot be compared with the ${ip.currency} cap` });
    }
    const k = { key_id: keyId, algorithm: key?.algorithm ?? "ed25519", public_pem: L.publicKeyPemOf(pem), ...(key?.entity ?? ip.entity ? { entity: key?.entity ?? ip.entity } : {}) };
    return { intent: { payload: ip, seal: intent.seal }, key: k,
      ref: { intent_id: ip.intent_id, payload_sha256: s.payload_sha256, key_id: keyId, entity: ip.entity ?? key?.entity ?? null, agent: ip.agent?.id ?? null,
        purpose: ip.purpose, within_intent: checks.every((x) => x.ok), checks } };
  }

  // ---- disputes (SPR section 8.1) ----
  // One payment's evidence for a chargeback response: every version of its record, the buyer's sealed intent and key,
  // a sealed statement of what the evidence shows, and the same statement in plain words, under a sealed manifest.
  // Luca supplies the evidence; the merchant decides whether and how to submit it, and the card network decides.
  disputePackFiles(recordId, opts = {}) {
    return this.locked(() => {
      const base = String(recordId ?? "").replace(/-v\d+$/, "");
      const cur = this.current().find((r) => r.payload.record_id.replace(/-v\d+$/, "") === base);
      if (!cur) throw new Error(`No record ${recordId} in this book`);
      const key = paymentKey(cur.payload);
      const chain = this.records.filter((r) => paymentKey(r.payload) === key);
      const line = (row) => JSON.stringify(row) + "\n";
      const files = { "keys.jsonl": [...this.keyring.values()].map(line).join("") };
      const ids = new Set(chain.map((r) => r.payload.intent?.intent_id).filter(Boolean));
      const intents = [...ids].map((id) => this.intents.get(id)).filter(Boolean);
      if (intents.length) files["intents.jsonl"] = intents.map(line).join("");
      const cancels = [...ids].map((id) => this.cancellations.get(id)).filter(Boolean);
      if (cancels.length) files["cancellations.jsonl"] = cancels.map(line).join("");
      files["records.jsonl"] = chain.map(line).join("");
      const buyers = [...new Set(chain.map((r) => r.payload.buyer_intent?.payload_sha256).filter(Boolean))].map((h) => this.buyerIntents.get(h)).filter(Boolean);
      if (buyers.length) files["buyer-intents.jsonl"] = buyers.map(line).join("");
      const p = cur.payload, delivery = opts.delivery ?? null;
      const summary = disputeSummary(p, delivery, this.keyId);
      const dispute = { schema: L.DISPUTE_SCHEMA, entity: this.cfg.entity, record_id: p.record_id, records: chain.map((r) => r.payload.record_id),
        payment: { rail: p.rail, source_id: p.source.id, amount_minor: p.amount_minor, currency: p.currency, occurred_at: p.occurred_at, direction: p.direction },
        payment_refs: p.payment_refs ?? null, buyer_intent: p.buyer_intent ?? null, buyer_authentication: p.buyer_authentication ?? null,
        delivery, note: opts.note ?? null, generated_at: iso(this.now()), producer: this.cfg.producer, summary_sha256: L.sha256Hex(Buffer.from(summary, "utf8")) };
      files["dispute.json"] = JSON.stringify({ dispute, seal: L.sealWith(dispute, this.key) }, null, 2) + "\n";
      files["summary.txt"] = summary;
      return this.sealPackage(files);
    });
  }
  exportDisputePack(recordId, outDir, opts = {}) {
    const out = resolve(outDir);
    if (out === resolve(this.dir)) throw new Error("Export to a folder of its own, outside the book's folder, which holds the private key");
    if (existsSync(out) && !opts.overwrite && L.PACKAGE_FILES.some((n) => existsSync(join(out, n))))
      throw new Error(`${outDir} already holds an export; choose another folder, or pass overwrite: true to replace it`);
    const files = this.disputePackFiles(recordId, opts);
    mkdirSync(outDir, { recursive: true });
    for (const [n, text] of Object.entries(files)) writeFileSync(join(outDir, n), text);
    const check = L.verifyPackage((n) => existsSync(join(outDir, n)) ? readFileSync(join(outDir, n)) : null, { expectedKeys: [this.keyId] });
    return { folder: outDir, files: Object.keys(files), verified: check.ok, passed: check.passed, failed: check.failed, summary: files["summary.txt"] };
  }

  // ---- period statements (SPR RFC 0003, proposed) ----
  // Closes an accounting period: seals a statement of every record dated in it (how many, their Merkle root and the
  // totals by currency and direction), naming the statement of the period before. Periods close in order, with no gap.
  // A record dated in a closed period and sealed after it closed makes the statement out of date: closing the period
  // again with a reason seals a restated version that names the one it replaces.
  livePeriods() {
    const replaced = new Set(this.periods.map((r) => r.payload.supersedes).filter(Boolean));
    return this.periods.filter((r) => !replaced.has(r.seal.payload_sha256)).sort((a, b) => (a.payload.from < b.payload.from ? -1 : 1));
  }
  closePeriod(from, to, opts = {}) { return this.locked(() => this._closePeriod(from, to, opts)); }
  _closePeriod(from, to, opts) {
    const DAY = /^\d{4}-\d{2}-\d{2}$/;
    if (!DAY.test(from ?? "") || !DAY.test(to ?? "") || from > to) throw new Error("Give the period as two dates, YYYY-MM-DD, the first on or before the second");
    const live = this.livePeriods(), records = this.records.map((r) => r.payload);
    const same = live.find((r) => r.payload.from === from && r.payload.to === to);
    const closer = opts.closingKey ? this.closingKeyOf(opts.closingKey) : null;
    const base = { entity: this.cfg.entity, from, to, timeZone: this.cfg.timeZone, records, closedAt: iso(this.now()), producer: this.cfg.producer };
    let payload;
    if (same) {
      const fresh = L.buildPeriod({ ...base, previous: null });
      const unchanged = fresh.records.root === same.payload.records.root && L.canonicalize(fresh.totals) === L.canonicalize(same.payload.totals);
      // A period closed with the book's own key, closed again by finance with the closing key: the same records, restated
      // so the current statement is the closing key's.
      const reseal = unchanged && closer && L.keyRoleOf(same.seal.key_id, this.keyring) !== "closing";
      if (unchanged && !reseal) return { status: "unchanged", period: same.payload, seal: same.seal };
      const reason = typeof opts.reason === "string" && opts.reason.trim() ? opts.reason.trim() : reseal ? "Closed with the closing key" : "";
      if (!reason) return { status: "changed", sealed: false, period: same.payload,
        how: `Records dated ${from} to ${to} changed after the period closed (now ${fresh.records.count}, the statement counts ${same.payload.records.count}). To seal a restated statement, call again with { reason }.` };
      payload = { ...L.buildPeriod({ ...base, supersedes: same.payload }), previous: same.payload.previous, reason };
    } else {
      const overlap = live.find((r) => r.payload.from <= to && r.payload.to >= from);
      if (overlap) throw new Error(`${from} to ${to} overlaps the closed period ${overlap.payload.from} to ${overlap.payload.to}`);
      const last = live[live.length - 1];
      if (last && from < last.payload.from) throw new Error(`Periods close in order; ${last.payload.from} to ${last.payload.to} is already closed`);
      const next = last ? new Date(Date.parse(`${last.payload.to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : null;
      if (last && from !== next) throw new Error(`The next period starts ${next}, the day after ${last.payload.to}; a gap would leave records outside every statement`);
      payload = L.buildPeriod({ ...base, previous: last?.payload ?? null });
    }
    // Sealed with the closing key when one is given (rule P7): a key the company gave the closing role, held by finance
    // and never by the agent. Without one, the book's own key seals it, and a checker reports that under P7.
    const row = closer ? { payload, seal: L.sealWith(payload, closer) } : this.sealRow(payload);
    this.append("periods.jsonl", row);
    return { status: payload.version > 1 ? "restated" : "closed", period: payload, seal: row.seal, closed_by: row.seal.key_id, closing_key: Boolean(closer) };
  }
  // RFC 0003 (proposed): the book's key gives a key the closing role. Pass finance's public key; finance keeps the private
  // key, so the agent's key can seal records and never close a period. keys.jsonl gains the key with the grant, sealed
  // by the book's key. The book's key stays the book's key.
  addClosingKey(publicKey) {
    return this.locked(() => {
      const pem = L.publicKeyPemOf(typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey);
      const id = L.keyIdFor(pem);
      if (id === this.keyId) throw new Error("The closing key must be a key other than the book's own key, which seals the records");
      if (TEST_KEY_IDS.has(id)) throw new Error(`Key ${id} is a published test key from the SPR vectors; use a key of your own`);
      const have = this.keyring.get(id);
      if (have) {
        if (L.keyRoleOf(id, this.keyring) === "closing") return { key_id: id, status: "unchanged" };
        throw new Error(`Key ${id} is already in this book with another role`);
      }
      const grant = { schema: L.KEY_ROLE_SCHEMA, from: this.keyId, to: id, to_public_pem: pem, role: "closing", at: iso(this.now()), entity: this.cfg.entity };
      this.append("keys.jsonl", { key_id: id, algorithm: "ed25519", public_pem: pem, created_at: grant.at, owner: this.cfg.entity,
        delegation: { payload: grant, seal: L.sealWith(grant, this.key) } });
      return { key_id: id, status: "added", role: "closing" };
    });
  }
  closingKeyOf(key) {
    const k = typeof key === "string" ? createPrivateKey(key) : key;
    if (k?.type !== "private") throw new Error("Give the closing key's private key to close a period with it");
    const id = L.keyIdFor(k);
    if (L.keyRoleOf(id, this.keyring) !== "closing") throw new Error(`Key ${id} has not been given the closing role in this book; call addClosingKey with its public key first`);
    return k;
  }
  // A package for one closed period: every version of each record dated in it, the intents and withdrawals they name,
  // the statements before it (periods.jsonl) and its own statement (period.json), under a sealed manifest.
  periodPackFiles(from, to) {
    return this.locked(() => {
      const cur = this.livePeriods().find((r) => r.payload.from === from && r.payload.to === to);
      if (!cur) throw new Error(`The period ${from} to ${to} is not closed; close it first (closePeriod)`);
      const line = (row) => JSON.stringify(row) + "\n";
      const inside = this.records.filter((r) => typeof r.payload.settled_on === "string" && r.payload.settled_on >= from && r.payload.settled_on <= to);
      const files = { "keys.jsonl": [...this.keyring.values()].map(line).join("") };
      const ids = new Set(inside.map((r) => r.payload.intent?.intent_id).filter(Boolean));
      const intents = [...ids].map((id) => this.intents.get(id)).filter(Boolean);
      if (intents.length) files["intents.jsonl"] = intents.map(line).join("");
      const cancels = [...ids].map((id) => this.cancellations.get(id)).filter(Boolean);
      if (cancels.length) files["cancellations.jsonl"] = cancels.map(line).join("");
      files["records.jsonl"] = inside.map(line).join("");
      const before = this.periods.filter((r) => r.payload.to < from);
      if (before.length) files["periods.jsonl"] = before.map(line).join("");
      files["period.json"] = JSON.stringify({ period: cur.payload, seal: cur.seal }, null, 2) + "\n";
      return this.sealPackage(files);
    });
  }
  exportPeriod(from, to, outDir, opts = {}) {
    const out = resolve(outDir);
    if (out === resolve(this.dir)) throw new Error("Export to a folder of its own, outside the book's folder, which holds the private key");
    if (existsSync(out) && !opts.overwrite && L.PACKAGE_FILES.some((n) => existsSync(join(out, n))))
      throw new Error(`${outDir} already holds an export; choose another folder, or pass overwrite: true to replace it`);
    const files = this.periodPackFiles(from, to);
    mkdirSync(outDir, { recursive: true });
    for (const [n, text] of Object.entries(files)) writeFileSync(join(outDir, n), text);
    const check = L.verifyPackage((n) => existsSync(join(outDir, n)) ? readFileSync(join(outDir, n)) : null, { expectedKeys: [this.keyId] });
    return { folder: outDir, files: Object.keys(files), verified: check.ok, passed: check.passed, failed: check.failed, within_consent: check.consent.ok,
      closed_by_closing_key: check.periods.findings.length === 0 };
  }

  // ---- the label (SPR section 7) ----
  // The company's side: the shared fields of a record, signed with the company's key. The counterparty signs
  // the same signing input with its own key to agree; counterpartySignature checks that.
  label(recordId, opts) { return this.locked(() => this._label(recordId, opts)); }
  _label(recordId, opts) {
    const r = this.current().find((x) => x.payload.record_id === recordId || x.payload.record_id.replace(/-v\d+$/, "") === recordId.replace(/-v\d+$/, ""));
    if (!r) throw new Error(`No record ${recordId} in this book`);
    if (!opts?.counterparty) throw new Error("Name the counterparty the label is for");
    const p = r.payload;
    const labelId = `lbl_${L.sha256Hex(`${p.entity}|${p.rail}|${p.source.id}|${opts.counterparty}`).slice(0, 20)}`;
    const inflow = p.direction === "inflow";
    const shared = {
      schema: L.LABEL_SCHEMA, label_id: labelId,
      payment: { rail: p.rail, id: p.source.id, network: opts.network ?? p.evidence?.network ?? null },
      amount_minor: p.amount_minor, currency: p.currency, accounting_date: p.settled_on,
      payer: inflow ? opts.counterparty : p.entity, payee: inflow ? p.entity : opts.counterparty,
      product: opts.product ?? null, tax: { jurisdiction: opts.tax?.jurisdiction ?? null, treatment: opts.tax?.treatment ?? null },
      ...(opts.service_period ? { service_period: opts.service_period } : {}),
    };
    const sharedSha = L.labelSharedSha256(shared);
    const ours = { party: "company", key_id: this.keyId, alg: "EdDSA", signature: L.signLabel(this.key, labelId, sharedSha) };
    const row = { label_id: labelId, record_id: p.record_id, shared, shared_sha256: sharedSha, sign_this: L.labelSigningInput(labelId, sharedSha), signatures: [ours] };
    this.append("labels.jsonl", row);
    return row;
  }
  // Records the counterparty's signature once it checks against its public key; the label is then agreed.
  counterpartySignature(labelId, jwk, signature) { return this.locked(() => this._counterpartySignature(labelId, jwk, signature)); }
  _counterpartySignature(labelId, jwk, signature) {
    const l = [...this.labels].reverse().find((x) => x.label_id === labelId);
    if (!l) throw new Error(`No label ${labelId} in this book`);
    const pub = L.checkPublicJwk(jwk);
    if (!L.verifyLabelSignature(pub, labelId, l.shared_sha256, signature)) throw new Error("The signature does not verify with that key over sign_this");
    const row = { ...l, signatures: [...l.signatures, { party: "counterparty", key_thumbprint: L.jwkThumbprint(pub), jwk: pub, alg: pub.kty === "OKP" ? "EdDSA" : "ES256", signature }], state: "agreed" };
    this.append("labels.jsonl", row);
    return row;
  }

  verifyRecord(recordId) {
    this.refresh();
    const r = this.records.find((x) => x.payload.record_id === recordId);
    if (!r) throw new Error(`No record ${recordId} in this book`);
    // Checked with the key that sealed it, which may be an earlier key of the book.
    const keyId = L.normalizeSeal(r.seal).key_id, k = this.keyring.get(keyId);
    const v = k ? L.verifySeal(r.payload, r.seal, k.public_pem) : { ok: false, hash_matches: false, signature_valid: false };
    const core = L.checkRecord(r.payload);
    return { record_id: recordId, ...v, ok: v.ok && core.ok, core_fields: core, key_id: keyId,
      how_to_check: "SHA-256 of the canonical JSON (RFC 8785) of payload is seal.payload_sha256; the Ed25519 signature over that canonical JSON verifies with the public key in keys.jsonl. Run: spr-verify <folder>" };
  }

  listRecords(opts = {}) {
    this.refresh();
    return (opts.all ? this.records : this.current()).map(recordSummary);
  }

  // One page of the book's payments, oldest first. The cursor is a position in the book, which only grows, so a page
  // never repeats or skips a payment that was already there; filters are applied within the page's range.
  pageRecords(opts = {}) {
    this.refresh();
    const base = opts.all ? this.records : this.current();
    const limit = pageLimit(opts.limit), start = cursorOf(opts.cursor);
    const from = opts.from ? String(opts.from).slice(0, 10) : null, to = opts.to ? String(opts.to).slice(0, 10) : null;
    const rail = opts.rail ? String(opts.rail) : null, out = [];
    let i = start;
    for (; i < base.length && out.length < limit; i++) {
      const p = base[i].payload, day = String(p.settled_on ?? "").slice(0, 10);
      if ((from && day < from) || (to && day > to) || (rail && p.rail !== rail)) continue;
      out.push(recordSummary(base[i]));
    }
    return { records: out, next_cursor: i < base.length ? `o:${i}` : null };
  }

  // One payment's record: its current version (or a named version) with the seal, and how many versions it has.
  getRecord(recordId) {
    this.refresh();
    const r = this.records.find((x) => x.payload.record_id === recordId);
    if (!r) throw new Error(`No record ${recordId} in this book`);
    const versions = this.records.filter((x) => paymentKey(x.payload) === paymentKey(r.payload));
    const latest = versions[versions.length - 1];
    return { payload: r.payload, seal: r.seal, current: latest === r, versions: versions.map((x) => x.payload.record_id) };
  }

  // The book's intents, oldest first, each with its status (open, matched, expired or withdrawn) and the records paid
  // under it. status narrows the list; the cursor works as in pageRecords.
  listIntents(opts = {}) {
    this.refresh();
    const paid = new Map();
    for (const r of this.current()) { const id = r.payload.intent?.intent_id; if (id) { if (!paid.has(id)) paid.set(id, []); paid.get(id).push(r.payload.record_id); } }
    const all = [...this.intents.values()], now = this.now();
    const want = opts.status ? String(opts.status) : null;
    if (want && !INTENT_STATUSES.includes(want)) throw new Error(`status is one of ${INTENT_STATUSES.join(", ")}`);
    const limit = pageLimit(opts.limit), start = cursorOf(opts.cursor), out = [];
    let i = start;
    for (; i < all.length && out.length < limit; i++) {
      const p = all[i].payload, records = paid.get(p.intent_id) ?? [];
      const status = this.cancellations.has(p.intent_id) ? "withdrawn" : records.length ? "matched" : new Date(p.expires_at) < now ? "expired" : "open";
      if (want && status !== want) continue;
      out.push({ intent_id: p.intent_id, status, purpose: p.purpose, counterparty: p.counterparty ?? null, payee: p.payee ?? null,
        max_amount_minor: p.max_amount_minor ?? null, currency: p.currency ?? null, declared_at: p.declared_at, expires_at: p.expires_at, records,
        payload_sha256: all[i].seal.payload_sha256 });
    }
    return { intents: out, next_cursor: i < all.length ? `o:${i}` : null };
  }

  // The book's public key: what finance registers with Luca once, so the book can be sent (sendToLuca).
  publicKey() { return { key_id: this.keyId, public_pem: L.publicKeyPemOf(this.key), entity: this.cfg.entity, agent_id: this.cfg.agentId }; }

  // The book as a package (SPR section 8): each file by name, as text, with a sealed manifest of their hashes.
  packageFiles() {
    return this.locked(() => {
      const names = FILES.filter((n) => existsSync(join(this.dir, n)));
      return this.sealPackage(Object.fromEntries(names.map((n) => [n, readFileSync(join(this.dir, n), "utf8")])));
    });
  }
  sealPackage(files, part = null) {
    const names = Object.keys(files);
    const pkg = { schema: "luca.local-package/0.1", entity: this.cfg.entity, generated_at: iso(this.now()), producer: this.cfg.producer, format: L.SPEC_VERSION,
      ...(part ? { part } : {}), files: names.map((name) => ({ name, sha256: L.sha256Hex(Buffer.from(files[name], "utf8")) })) };
    return { ...files, "manifest.json": JSON.stringify({ package: pkg, seal: L.sealWith(pkg, this.key) }, null, 2) + "\n" };
  }
  // The book in parts that each stand on their own: every version of a payment stays in one part, with the intents
  // and withdrawals its records name, and the book's keys. A book under the limits is one part, the whole book.
  packageParts(opts = {}) {
    const maxRecords = opts.maxRecords ?? PART_MAX_RECORDS, maxBytes = opts.maxBytes ?? PART_MAX_BYTES;
    return this.locked(() => {
      const whole = FILES.filter((n) => existsSync(join(this.dir, n))).reduce((t, n) => t + statSync(join(this.dir, n)).size, 0);
      if (this.records.length <= maxRecords && whole <= maxBytes) return [this.packageFiles()];
      const line = (row) => JSON.stringify(row) + "\n";
      const chains = new Map();
      for (const r of this.records) { const k = paymentKey(r.payload); if (!chains.has(k)) chains.set(k, []); chains.get(k).push(r); }
      const keysText = [...this.keyring.values()].map(line).join("");
      const groups = [];
      let cur = { records: [], bytes: 0 };
      for (const chain of chains.values()) {
        const bytes = chain.reduce((t, r) => t + Buffer.byteLength(line(r)), 0);
        if (cur.records.length && (cur.records.length + chain.length > maxRecords || cur.bytes + bytes > maxBytes)) { groups.push(cur); cur = { records: [], bytes: 0 }; }
        cur.records.push(...chain); cur.bytes += bytes;
      }
      if (cur.records.length) groups.push(cur);
      return groups.map((g, i) => {
        const ids = new Set(g.records.map((r) => r.payload.intent?.intent_id).filter(Boolean));
        const files = { "keys.jsonl": keysText };
        const intents = [...ids].map((id) => this.intents.get(id)).filter(Boolean);
        if (intents.length) files["intents.jsonl"] = intents.map(line).join("");
        const cancels = [...ids].map((id) => this.cancellations.get(id)).filter(Boolean);
        if (cancels.length) files["cancellations.jsonl"] = cancels.map(line).join("");
        files["records.jsonl"] = g.records.map(line).join("");
        const buyers = [...new Set(g.records.map((r) => r.payload.buyer_intent?.payload_sha256).filter(Boolean))].map((h) => this.buyerIntents.get(h)).filter(Boolean);
        if (buyers.length) files["buyer-intents.jsonl"] = buyers.map(line).join("");
        return this.sealPackage(files, { index: i + 1, of: groups.length });
      });
    });
  }

  // A copy of the book for an auditor, a counterparty or Luca: the files and a sealed manifest of their hashes.
  // An export never goes into the book's own folder, and never replaces an earlier export unless asked (overwrite).
  exportPackage(outDir, opts = {}) {
    const out = resolve(outDir);
    if (out === resolve(this.dir)) throw new Error("Export to a folder of its own, outside the book's folder, which holds the private key");
    if (existsSync(out) && !opts.overwrite && L.PACKAGE_FILES.some((n) => existsSync(join(out, n))))
      throw new Error(`${outDir} already holds an export; choose another folder, or pass overwrite: true to replace it`);
    mkdirSync(outDir, { recursive: true });
    const files = this.packageFiles();
    for (const [n, text] of Object.entries(files)) writeFileSync(join(outDir, n), text);
    const check = L.verifyPackage((n) => existsSync(join(outDir, n)) ? readFileSync(join(outDir, n)) : null);
    return { folder: outDir, files: Object.keys(files), verified: check.ok, passed: check.passed, failed: check.failed };
  }

  // ---- the key ----
  // A new key for the book, handed over by the old one: keys.jsonl gains the new public key with a handover sealed by
  // the old key, so anyone can check that the same company holds both. Records sealed before stay checkable with the
  // old public key. The book's own key.pem is replaced; a key passed in (opts.key) is the caller's to keep.
  rotateKey(opts = {}) {
    return this.locked(() => {
      const next = opts.key ? (typeof opts.key === "string" ? createPrivateKey(opts.key) : opts.key) : generateKeyPairSync("ed25519").privateKey;
      if (next.asymmetricKeyType !== "ed25519") throw new Error("The book's key must be Ed25519");
      if (!this.keyFile && !opts.key) throw new Error("This book's key was passed in; pass the new one as rotateKey({ key })");
      const handover = { schema: "luca.key-rotation/0.1", from: this.keyId, to: L.keyIdFor(next), to_public_pem: L.publicKeyPemOf(next),
        at: iso(this.now()), entity: this.cfg.entity, ...(opts.reason ? { reason: String(opts.reason) } : {}) };
      if (handover.to === handover.from) throw new Error("The new key is the key the book already has");
      if (TEST_KEY_IDS.has(handover.to)) throw new Error(`Key ${handover.to} is a published test key from the SPR vectors; use a key of your own`);
      if (this.keyFile) {
        writeFileSync(this.keyFile + ".new", next.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
        protectKeyFile(this.keyFile + ".new");
        renameSync(this.keyFile + ".new", this.keyFile);
      }
      this.append("keys.jsonl", { key_id: handover.to, algorithm: "ed25519", public_pem: handover.to_public_pem, created_at: handover.at,
        owner: this.cfg.entity, rotation: { payload: handover, seal: L.sealWith(handover, this.key) } });
      this.key = next; this.keyId = handover.to;
      return { from: handover.from, to: handover.to, at: handover.at, key_file: this.keyFile,
        next: "If Luca keeps this book, send it again: the handover registers the new key" };
    });
  }

  // The book's keys as the document a company publishes at https://<its domain>/.well-known/spr-keys.json (RFC 0008,
  // proposed): every key it has sealed with, each with its JWK; a key handed over from is retired at the handover.
  keysDocument() {
    const rows = [...this.keyring.values()];
    const retired = new Map(rows.filter((k) => k.rotation?.payload?.from).map((k) => [k.rotation.payload.from, k.rotation.payload.at]));
    return L.buildKeysDocument({ entity: this.cfg.entity, keys: rows.map((k) => retired.has(k.key_id) && !k.retired_at ? { ...k, retired_at: retired.get(k.key_id) } : k) });
  }

  // ---- Luca, the hosted service (optional) ----
  // Sends the book to Luca's hosted service, which checks every seal before it stores anything. The book's key is
  // registered with Luca first (registerWithLuca). Sending the same book again changes nothing. A book over one
  // import's limits goes in parts, one after the other.
  async sendToLuca(opts = {}) {
    const parts = this.packageParts(opts);
    if (parts.length === 1) return lucaCall(opts, "/v1/spr/import", { files: parts[0] });
    const results = [];
    for (const files of parts) results.push(await lucaCall(opts, "/v1/spr/import", { files }));
    const sum = (k) => results.reduce((t, r) => t + (r[k] ?? 0), 0);
    return { parts: results.length, created: sum("created"), versioned: sum("versioned"), unchanged: sum("unchanged"),
      read_from_rail: sum("read_from_rail"), differs_from_rail: sum("differs_from_rail"), held_for_key_approval: sum("held_for_key_approval"), results };
  }
  // Asks Luca to accept this book's key for one of the company's entities, with a finance user's key.
  // agentOnly limits the key to this book's agent.
  async registerWithLuca(opts = {}) {
    const k = this.publicKey();
    return lucaCall(opts, "/v1/spr/keys", { public_pem: k.public_pem, entity_id: opts.entityId, book_entity: this.cfg.entity,
      ...(opts.agentOnly ? { agent_id: this.cfg.agentId } : {}) });
  }
}

// The book and the API key go to Luca only over HTTPS. Plain HTTP is allowed to this computer alone, and only when
// asked for (allowInsecureLocal, or LUCA_ALLOW_INSECURE_LOCAL=1), for local development. Redirects are refused, so
// the key is never sent on to another address.
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function lucaUrl(url, path, opts = {}) {
  let u;
  try { u = new URL(path, url); } catch { throw new Error(`Luca's address is not a URL: ${url}`); }
  if (u.protocol === "https:") return u;
  const local = u.protocol === "http:" && LOOPBACK.has(u.hostname);
  if (local && (opts.allowInsecureLocal || process.env.LUCA_ALLOW_INSECURE_LOCAL === "1")) return u;
  throw new Error(local
    ? `Refusing to send the book and the API key over plain HTTP to ${u.host}. For local development only, set LUCA_ALLOW_INSECURE_LOCAL=1 or pass allowInsecureLocal: true`
    : `Luca's address must start with https:// (got ${u.protocol}//${u.host}): the book and the API key are never sent unencrypted`);
}
async function lucaCall(opts, path, body) {
  const url = opts.url ?? process.env.LUCA_URL;
  const apiKey = opts.apiKey ?? process.env.LUCA_API_KEY;
  if (!url || !apiKey) throw new Error("Give Luca's address and an API key: { url, apiKey }, or LUCA_URL and LUCA_API_KEY");
  const target = lucaUrl(url, path, opts);
  const res = await (opts.fetch ?? globalThis.fetch)(target.toString(), { redirect: "manual",
    method: "POST", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))
    throw Object.assign(new Error("Luca's address answered with a redirect; refused, so the book and the API key are not sent on"), { status: res.status });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(out?.error ?? `Luca answered ${res.status}`), { status: res.status, detail: out });
  return out;
}
