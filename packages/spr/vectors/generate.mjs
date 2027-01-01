// Writes vectors.json. Run when the format changes: node lib/spr/vectors/generate.mjs
// The Ed25519 key is RFC 8032's published test key 1 (section 7.1), so anyone can reproduce every
// signature. The P-256 key is RFC 6979's published test key (appendix A.2.5). ES256 signatures are not
// deterministic, so an earlier vectors.json's P-256 signature is kept while it still checks; the file then
// changes only when the format does.
import { writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicKey, createPrivateKey } from "node:crypto";
import * as L from "../index.mjs";
import { ed25519FromSeed } from "./run.mjs";

const SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const PUB = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const priv = ed25519FromSeed(SEED);
const pubJwk = createPublicKey(priv).export({ format: "jwk" });
const h = (s) => L.sha256Hex(s);

const canonical = [
  ["empty object", {}],
  ["keys sorted, undefined dropped", { b: 1, a: [true, null, "x"], c: undefined }],
  ["nested objects and arrays keep array order", { z: [{ y: 2, x: 1 }, [3, 2, 1]], a: { d: { c: null } } }],
  ["negative and large safe integers", { minus: -4050, big: 9007199254740991, zero: 0 }],
  ["keys sorted by UTF-16 code unit (digits, upper case, lower case, then é)", { "é": 1, z: 2, Z: 3, "10": 4, "9": 5 }],
  // Sorting by code point (Python's default) puts U+E000 and U+FFFF before the emoji; UTF-16 order puts the emoji first.
  ["keys outside the basic plane sort by UTF-16 code unit (emoji, a surrogate pair, before U+E000 and U+FFFF)", { "\uffff": 1, "😀": 2, a: 3, "\ue000": 4 }],
  ["string escapes", { s: "quote \" backslash \\ tab \t newline \n control \u0001 line sep   emoji 😀" }],
  ["a record-shaped payload", { schema: "luca.record/0.7", record_id: "LR-X402-0123456789-v1", version: 1, supersedes: null, amount_minor: 1500000, currency: "USDC" }],
].map(([name, input]) => ({ name, input, canonical: L.canonicalize(input), sha256: h(L.canonicalize(input)) }));

const canonical_rejects = [
  { name: "a float", input_json: "{\"amount\":12.5}" },
  { name: "an integer beyond 2^53 - 1", input_json: "{\"amount\":9007199254740993}" },
];

const recordPayload = {
  schema: "luca.record/0.7", record_id: "LR-X402-AB12CD34EF-v1", version: 1, supersedes: null,
  entity: "Example Co", entity_id: "example-co", rail: "x402", direction: "outflow", reported_by: "agent",
  source: { id: "0x5f2c0000000000000000000000000000000000000000000000000000000000aa" },
  state: "cleared", amount_minor: 250000, currency: "USDC",
  occurred_at: "2026-10-21T17:04:05Z", time_zone: "UTC", settled_on: "2026-10-21", counterparty: "data.example",
};
const seals = ["ed25519", "ed25519-digest"].map((algorithm) => ({
  name: `${algorithm} over a record`, key: "rfc8032_test1", algorithm, payload: recordPayload,
  seal: L.sealWith(recordPayload, priv, { algorithm }), tampered: { ...recordPayload, amount_minor: 250001 },
}));

// A seal whose algorithm this version does not know never verifies, and is never checked as Ed25519 (section 3). A
// reader that registered the key with its algorithm uses that algorithm, whatever the seal says.
const goodSeal = L.sealWith(recordPayload, priv);
const { algorithm: _absent, ...noAlgorithm } = goodSeal;
const unknown_algorithms = [
  { name: "a good ed25519 seal relabeled ml-dsa-65", seal: { ...goodSeal, algorithm: "ml-dsa-65" }, registered_algorithm: null, verifies: false, algorithm_known: false },
  { name: "the algorithm left out, which means ed25519", seal: noAlgorithm, registered_algorithm: null, verifies: true, algorithm_known: true },
  { name: "a relabeled seal, the key registered as ed25519", seal: { ...goodSeal, algorithm: "ml-dsa-65" }, registered_algorithm: "ed25519", verifies: true, algorithm_known: true },
  { name: "a good seal, the key registered with an unknown algorithm", seal: goodSeal, registered_algorithm: "ml-dsa-65", verifies: false, algorithm_known: false },
].map((c) => ({ ...c, key: "rfc8032_test1", payload: recordPayload }));

const leaves = ["a", "b", "c", "d", "e"].map((x) => h(x));
const merkle = [
  { name: "no leaves", leaves: [] },
  { name: "one leaf", leaves: leaves.slice(0, 1) },
  { name: "two leaves", leaves: leaves.slice(0, 2) },
  { name: "five leaves (an odd node carried up)", leaves },
].map((m) => ({ ...m, root: L.merkleRoot(m.leaves), paths: m.leaves.map((_, i) => ({ index: i, path: L.merklePath(m.leaves, i) })) }));

const recs = [{ id: "LR-B-v1", payload_sha256: h("b") }, { id: "LR-A-v1", payload_sha256: h("a") }, { id: "LR-C-v2", payload_sha256: h("c") }];
const records_root = [{ name: "three records, given out of order", records: recs, root: L.recordsRoot(recs) }];

const intentHash = L.payloadSha256({ schema: "luca.intent/0.1", intent_id: "int_00000000000000000001", purpose: "Market data for the pricing model" });
const intent_nonce = [0, 1, 7].map((seq) => ({ name: `sequence ${seq}`, intent_payload_sha256: intentHash, seq, nonce: L.intentNonce(intentHash, seq) }));

const b64u = (hex) => Buffer.from(hex, "hex").toString("base64url");
const p256Jwk = { kty: "EC", crv: "P-256",
  x: b64u("60FED4BA255A9D31C961EB74C6356D68C049B8923B61FA6CE669622E60F29FB6"),
  y: b64u("7903FE1008B8BC99A41AE9E95628BC64F2F1B20C2D7E9F5177A3C294D4462299") };
const p256 = { privateKey: createPrivateKey({ key: { ...p256Jwk, d: b64u("C9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721") }, format: "jwk" }) };
const outPath = join(dirname(fileURLToPath(import.meta.url)), "vectors.json");
const earlierEs256 = (labelId, sha) => {
  try {
    const sig = JSON.parse(readFileSync(outPath, "utf8")).labels?.[0]?.signatures?.find((s) => s.alg === "ES256" && s.jwk?.x === p256Jwk.x)?.signature;
    return sig && L.verifyLabelSignature(p256Jwk, labelId, sha, sig) ? sig : null;
  } catch { return null; }
};
const shared = {
  schema: "luca.label/1", label_id: "lbl_0123456789abcdef0123",
  payment: { rail: "x402", id: recordPayload.source.id, network: "eip155:8453" },
  amount_minor: 250000, currency: "USDC", accounting_date: "2026-10-21", payer: "Example Co", payee: "Data Example Ltd",
  product: { code: "data_access", label: "Data access" }, tax: { jurisdiction: "US-CA", treatment: "exempt" },
};
const sharedSha = L.labelSharedSha256(shared);
const labels = [{
  name: "an x402 purchase of data", label_id: shared.label_id, shared, shared_sha256: sharedSha,
  signing_input: L.labelSigningInput(shared.label_id, sharedSha),
  signatures: [
    { alg: "EdDSA", key: "rfc8032_test1", jwk: { kty: "OKP", crv: "Ed25519", x: pubJwk.x }, signature: L.signLabel(priv, shared.label_id, sharedSha) },
    { alg: "ES256", jwk: { kty: "EC", crv: "P-256", x: p256Jwk.x, y: p256Jwk.y }, signature: earlierEs256(shared.label_id, sharedSha) ?? L.signLabel(p256.privateKey, shared.label_id, sharedSha) },
  ],
}];
const jwk_thumbprints = [
  { name: "Ed25519", jwk: { kty: "OKP", crv: "Ed25519", x: pubJwk.x } },
  { name: "P-256", jwk: { kty: "EC", crv: "P-256", x: p256Jwk.x, y: p256Jwk.y } },
].map((t) => ({ ...t, thumbprint: L.jwkThumbprint(t.jwk) }));

const records = [
  { name: "a complete record", payload: recordPayload, ok: true },
  { name: "a correction names the version it replaces", payload: { ...recordPayload, record_id: "LR-X402-AB12CD34EF-v2", version: 2, supersedes: "LR-X402-AB12CD34EF-v1" }, ok: true },
  // source.item (SPR 0.7.1, RFC 0010): a payment's place within a rail reference that carries several.
  { name: "a transfer within a batch transaction, named by its log index", payload: { ...recordPayload, source: { ...recordPayload.source, item: "18" } }, ok: true },
  { name: "must fail: an empty source.item", payload: { ...recordPayload, source: { ...recordPayload.source, item: "" } }, ok: false },
  { name: "must fail: a source.item with a space", payload: { ...recordPayload, source: { ...recordPayload.source, item: "log 18" } }, ok: false },
  { name: "must fail: a source.item that is a number", payload: { ...recordPayload, source: { ...recordPayload.source, item: 18 } }, ok: false },
  // authorization_reference (SPR 0.7.2): the authorization a purchase was made under, held by a platform or a mandate.
  { name: "an AP2 purchase, naming its Checkout Receipt reference", payload: { ...recordPayload, authorization_reference: { scheme: "network.luca.ap2.checkout-mandate.1", value: "kjFJHx6UyAjcHwA_epgpYcWymzGZLlfhSlFTdVW1s-w" } }, ok: true },
  { name: "must fail: an authorization_reference value with a space", payload: { ...recordPayload, authorization_reference: { scheme: "network.luca.ap2.checkout-mandate.1", value: "kjFJ Hx6U" } }, ok: false },
  { name: "must fail: an authorization_reference scheme that is not a reverse-domain name", payload: { ...recordPayload, authorization_reference: { scheme: "AP2 checkout mandate", value: "kjFJHx6UyAjcHwA_epgpYcWymzGZLlfhSlFTdVW1s-w" } }, ok: false },
  { name: "must fail: an authorization_reference with a member of its own", payload: { ...recordPayload, authorization_reference: { scheme: "network.luca.ap2.checkout-mandate.1", value: "kjFJHx6UyAjcHwA_epgpYcWymzGZLlfhSlFTdVW1s-w", note: "approved" } }, ok: false },
  { name: "version 2 with nothing replaced", payload: { ...recordPayload, version: 2 }, ok: false },
  { name: "an amount in decimal units", payload: { ...recordPayload, amount_minor: "2.50" }, ok: false },
  { name: "a local time with no offset", payload: { ...recordPayload, occurred_at: "2026-10-21T17:04:05" }, ok: false },
  { name: "no direction", payload: { ...recordPayload, direction: undefined }, ok: false },
];
const intentPayload = { schema: "luca.intent/0.1", intent_id: "int_00000000000000000001", purpose: "Market data for the pricing model",
  max_amount_minor: 300000, currency: "USDC", declared_at: "2026-10-21T17:00:00Z", expires_at: "2026-10-24T17:00:00Z" };
const intents = [
  { name: "a complete intent", payload: intentPayload, ok: true },
  { name: "no purpose", payload: { ...intentPayload, purpose: "" }, ok: false },
  { name: "a cap of zero", payload: { ...intentPayload, max_amount_minor: 0 }, ok: false },
];

// Key handovers (section 3): RFC 8032's test key 1 hands over to its test key 2.
const SEED2 = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const priv2 = ed25519FromSeed(SEED2);
const key1 = { key_id: L.keyIdFor(priv), algorithm: "ed25519", public_pem: L.publicKeyPemOf(priv) };
const handover = { schema: L.KEY_ROTATION_SCHEMA, from: key1.key_id, to: L.keyIdFor(priv2), to_public_pem: L.publicKeyPemOf(priv2), at: "2026-10-28T12:00:00Z", entity: "Example Co", reason: "Yearly rotation" };
const key2 = { key_id: handover.to, algorithm: "ed25519", public_pem: handover.to_public_pem, rotation: { payload: handover, seal: L.sealWith(handover, priv) } };
const key_handovers = [
  { name: "sealed by the earlier key", key: key2, keys: [key1, key2], ok: true },
  { name: "changed after sealing", key: { ...key2, rotation: { ...key2.rotation, payload: { ...handover, reason: "Something else" } } }, keys: [key1], ok: false },
  { name: "sealed by the new key itself", key: { ...key2, rotation: { payload: handover, seal: { ...L.sealWith(handover, priv2) } } }, keys: [key1, key2], ok: false },
  { name: "the earlier key is not in the list", key: key2, keys: [], ok: false },
];

// Record sets (section 6): one record ID with two contents, or two records of one version, means two writers.
const v1 = { ...recordPayload }, v2 = { ...recordPayload, record_id: "LR-X402-AB12CD34EF-v2", version: 2, supersedes: "LR-X402-AB12CD34EF-v1" };
const record_sets = [
  { name: "a payment and its correction", records: [v1, v2], ok: true },
  { name: "the same record twice", records: [v1, { ...v1 }], ok: true },
  { name: "one record ID, two amounts", records: [v1, { ...v1, amount_minor: v1.amount_minor + 1 }], ok: false },
  { name: "two version 1 records of one payment", records: [v1, { ...v1, record_id: "LR-X402-FFFFFFFFFF-v1" }], ok: false },
  // RFC 0010: two transfers in one batch transaction are two payments, each named by its item.
  { name: "two transfers in one transaction, each with its own item", records: [{ ...v1, record_id: "LR-X402-1A2B3C4D5E-v1", source: { ...v1.source, item: "18" }, counterparty: "0x0000000000000000000000000000000000c666" }, { ...v1, record_id: "LR-X402-6F7A8B9C0D-v1", source: { ...v1.source, item: "20" }, counterparty: "0x0000000000000000000000000000000000007476" }], ok: true },
  { name: "must fail: records of one transaction with and without source.item", records: [{ ...v1, record_id: "LR-X402-1A2B3C4D5E-v1", source: { ...v1.source, item: "18" }, counterparty: "0x0000000000000000000000000000000000c666" }, { ...v1, record_id: "LR-X402-AB12CD34EF-v1" }], ok: false },
  { name: "must fail: two version 1 records of one transfer within a transaction", records: [{ ...v1, record_id: "LR-X402-1A2B3C4D5E-v1", source: { ...v1.source, item: "18" }, counterparty: "0x0000000000000000000000000000000000c666" }, { ...{ ...v1, record_id: "LR-X402-1A2B3C4D5E-v1", source: { ...v1.source, item: "18" }, counterparty: "0x0000000000000000000000000000000000c666" }, record_id: "LR-X402-FFFFFFFFFF-v1" }], ok: false },
];

// Consent rules (SPEC section 5.1, RFC 0002). Each case is a set of sealed payloads; a checker works out the rules
// itself and must give the same violations, misstatements and unverified rules, each by its rule ID.
const ci = { schema: "luca.intent/0.1", intent_id: "int_consent_000000000001", purpose: "Market data for the pricing model",
  max_amount_minor: 300000, currency: "USDC", declared_at: "2026-10-21T17:00:00Z", expires_at: "2026-10-24T17:00:00Z",
  payee: { scheme: "wallet", value: "0xAbC0000000000000000000000000000000000001" },
  mandate: { id: "mdt_research", valid_from: "2026-10-01T00:00:00Z", valid_until: "2026-10-31T23:59:59Z" } };
const ciHash = L.payloadSha256(ci);
const cRec = (n, over = {}) => {
  const base = { schema: "luca.record/0.7", record_id: `LR-X402-C0000000${String(n).padStart(2, "0")}-v1`, version: 1, supersedes: null,
    entity: "Example Co", rail: "x402", direction: "outflow", source: { id: `0xc0${String(n).padStart(62, "0")}` }, state: "cleared",
    amount_minor: 100000, currency: "USDC", occurred_at: "2026-10-22T10:00:00Z", settled_on: "2026-10-22",
    counterparty_ref: { type: "organization", identifier: { scheme: "wallet", value: "0xabc0000000000000000000000000000000000001" } },
    intent: { intent_id: ci.intent_id, payload_sha256: ciHash } };
  const p = { ...base, ...over };
  const nonce = L.intentNonce(ciHash, 0);
  const consent = over.consent === undefined ? { intent_id: ci.intent_id, within_consent: true,
    checks: [{ check: "declared_before_payment", ok: true }, { check: "before_intent_expiry", ok: true }, { check: "within_intent_cap", ok: true }],
    binding: { scheme: L.INTENT_NONCE_SCHEME, status: "not_applicable", nonce: null, expected: nonce, seq: 0 } } : over.consent;
  return { ...p, consent };
};
const honest = (p) => {
  // The consent a truthful producer seals for p: each claimed check as it really is.
  const r = L.checkConsent({ intents: [ci], records: [{ ...p, consent: { checks: [] } }] });
  const broken = new Set(r.violations.filter((v) => v.record_id === p.record_id).map((v) => v.rule));
  const checks = [["declared_before_payment", "C1"], ["before_intent_expiry", "C2"], ["within_intent_cap", "C4"]].map(([check, id]) => ({ check, ok: !broken.has(id) }));
  return { ...p, consent: { ...p.consent, within_consent: checks.every((c) => c.ok), checks } };
};
const bound = (p, seq = 0) => ({ ...p, consent: { ...p.consent, binding: { scheme: L.INTENT_NONCE_SCHEME, status: "bound", nonce: L.intentNonce(ciHash, seq), expected: L.intentNonce(ciHash, seq), seq } } });
const withdrawal = { schema: "luca.intent-cancellation/0.1", intent_id: ci.intent_id, intent_payload_sha256: ciHash, reason: "Supplier changed", cancelled_at: "2026-10-22T09:00:00Z" };
const v = (rule, record_id) => ({ rule, record_id });
const consent_cases = [
  { name: "a payment inside its intent", intents: [ci], records: [cRec(1)], violations: [], misstated: [], unverified: [] },
  { name: "paid before the intent was declared", intents: [ci], records: [honest(cRec(2, { occurred_at: "2026-10-21T16:50:00Z", settled_on: "2026-10-21" }))], violations: [v("C1", cRec(2).record_id)], misstated: [], unverified: [] },
  { name: "paid within the 120 seconds of clock difference before the intent", intents: [ci], records: [cRec(3, { occurred_at: "2026-10-21T16:59:00Z", settled_on: "2026-10-21" })], violations: [], misstated: [], unverified: [] },
  { name: "paid after the intent expired", intents: [ci], records: [honest(cRec(4, { occurred_at: "2026-10-25T10:00:00Z", settled_on: "2026-10-25" }))], violations: [v("C2", cRec(4).record_id)], misstated: [], unverified: [] },
  { name: "paid after the intent was withdrawn", intents: [ci], withdrawals: [withdrawal], records: [{ ...cRec(5), consent: { ...cRec(5).consent, within_consent: false, checks: [...cRec(5).consent.checks, { check: "not_withdrawn", ok: false }] } }], violations: [v("C3", cRec(5).record_id)], misstated: [], unverified: [] },
  { name: "over the cap", intents: [ci], records: [honest(cRec(6, { amount_minor: 300001 }))], violations: [v("C4", cRec(6).record_id)], misstated: [], unverified: [] },
  { name: "paid in a currency other than the cap's", intents: [ci], records: [honest(cRec(7, { currency: "EURC" }))], violations: [v("C4", cRec(7).record_id)], misstated: [], unverified: [] },
  { name: "paid to a payee the intent did not name", intents: [ci], records: [cRec(8, { counterparty_ref: { type: "organization", identifier: { scheme: "wallet", value: "0xdead000000000000000000000000000000000002" } } })], violations: [v("C5", cRec(8).record_id)], misstated: [], unverified: [] },
  { name: "the intent's payee written in other letter case", intents: [ci], records: [cRec(9, { counterparty_ref: { type: "organization", identifier: "wallet:0xABC0000000000000000000000000000000000001" } })], violations: [], misstated: [], unverified: [] },
  { name: "one intent nonce bound to two payments (a replayed intent)", intents: [ci], records: [bound(cRec(10)), bound(cRec(11, { occurred_at: "2026-10-22T11:00:00Z" }))], violations: [v("C6", cRec(11).record_id)], misstated: [], unverified: [] },
  { name: "two payments under one intent, each with its own sequence number", intents: [ci], records: [bound(cRec(12), 1), bound(cRec(13, { occurred_at: "2026-10-22T11:00:00Z" }), 2)], violations: [], misstated: [], unverified: [] },
  { name: "payments under one intent that together exceed its cap", intents: [ci], records: [cRec(14, { amount_minor: 200000 }), cRec(15, { amount_minor: 150000, occurred_at: "2026-10-22T11:00:00Z" })], violations: [v("C7", cRec(15).record_id)], misstated: [], unverified: [] },
  { name: "the same invoice from the same payee paid twice", intents: [ci], records: [cRec(16, { payment_refs: { invoice_ref: "INV-1042" } }), cRec(17, { payment_refs: { invoice_ref: "INV-1042" }, occurred_at: "2026-10-22T11:00:00Z" })], violations: [v("C8", cRec(17).record_id)], misstated: [], unverified: [] },
  { name: "paid after the mandate ended", intents: [{ ...ci, mandate: { ...ci.mandate, valid_until: "2026-10-21T23:59:59Z" } }],
    records: [{ ...cRec(18), intent: { intent_id: ci.intent_id, payload_sha256: L.payloadSha256({ ...ci, mandate: { ...ci.mandate, valid_until: "2026-10-21T23:59:59Z" } }) } }], violations: [v("C9", cRec(18).record_id)], misstated: [], unverified: [] },
  { name: "one intent ID sealed with two contents (a duplicate intent)", intents: [ci, { ...ci, max_amount_minor: 900000 }], records: [], violations: [{ rule: "I1", intent_id: ci.intent_id }], misstated: [], unverified: [] },
  { name: "marked bound with a nonce that is not the intent nonce", intents: [ci], records: [{ ...cRec(19), consent: { ...cRec(19).consent, binding: { scheme: L.INTENT_NONCE_SCHEME, status: "bound", nonce: `0x${"1".repeat(64)}`, expected: L.intentNonce(ciHash, 0), seq: 0 } } }], violations: [], misstated: [v("B1", cRec(19).record_id)], unverified: [] },
  { name: "claims to be within the cap when it is over", intents: [ci], records: [cRec(20, { amount_minor: 450000 })], violations: [v("C4", cRec(20).record_id)], misstated: [v("M1", cRec(20).record_id), v("M1", cRec(20).record_id)], unverified: [] },
  { name: "a payment with no time", intents: [ci], records: [cRec(21, { occurred_at: null })], violations: [], misstated: [], unverified: ["C1", "C2", "C3", "C9"].map((r) => v(r, cRec(21).record_id)) },
  { name: "the intent names a payee and the record names none", intents: [ci], records: [cRec(22, { counterparty_ref: undefined })], violations: [], misstated: [], unverified: [v("C5", cRec(22).record_id)] },
  { name: "a correction brings an over-cap payment inside the cap", intents: [ci],
    records: [honest(cRec(23, { amount_minor: 350000 })), { ...cRec(23), record_id: "LR-X402-C000000023-v2", version: 2, supersedes: cRec(23).record_id }], violations: [], misstated: [], unverified: [] },
  // An outflow with nothing declared before it is never silent: every rule that needs an intent is unsettled.
  { name: "a payment with no intent declared", intents: [ci], records: [cRec(24, { intent: null, consent: null })], violations: [], misstated: [],
    unverified: L.RULES_NEEDING_AN_INTENT.map((r) => v(r, cRec(24).record_id)), no_intent: [cRec(24).record_id] },
  { name: "a payment naming an intent that is not in the set", intents: [], records: [cRec(25, { consent: null })], violations: [], misstated: [],
    unverified: L.RULES_NEEDING_AN_INTENT.map((r) => v(r, cRec(25).record_id)), no_intent: [cRec(25).record_id] },
  { name: "a payment received, with no intent", intents: [ci], records: [cRec(26, { direction: "inflow", intent: null, consent: null })], violations: [], misstated: [], unverified: [], no_intent: [] },
];

// Period statements (SPEC section 8.2, RFC 0003).
const pr = (n, over = {}) => ({ schema: "luca.record/0.7", record_id: `LR-X402-P0000000${String(n).padStart(2, "0")}-v1`, version: 1, supersedes: null,
  entity: "Example Co", rail: "x402", direction: "outflow", source: { id: `0xd0${String(n).padStart(62, "0")}` }, state: "cleared",
  amount_minor: 10000 * n, currency: "USDC", occurred_at: `2026-10-${String(n).padStart(2, "0")}T12:00:00Z`, settled_on: `2026-10-${String(n).padStart(2, "0")}`, ...over });
const octRecords = [pr(3), pr(9, { direction: "inflow" }), pr(17), pr(17, { record_id: "LR-X402-P000000017-v2", version: 2, supersedes: "LR-X402-P000000017-v1", amount_minor: 165000 })];
const novRecord = pr(1, { record_id: "LR-X402-P0000000N1-v1", source: { id: `0xe0${"0".repeat(62)}` }, occurred_at: "2026-11-04T12:00:00Z", settled_on: "2026-11-04" });
const oct = L.buildPeriod({ entity: "Example Co", from: "2026-10-01", to: "2026-10-31", records: [...octRecords, novRecord], closedAt: "2026-11-03T18:00:00Z", producer: "vectors" });
const nov = L.buildPeriod({ entity: "Example Co", from: "2026-11-01", to: "2026-11-30", records: [...octRecords, novRecord], previous: oct, closedAt: "2026-12-02T18:00:00Z", producer: "vectors" });
const late = pr(28, { record_id: "LR-X402-P000000028-v1" });
const period_cases = [
  { name: "every record dated in the period, and one from the next month left out", period: oct, records: [...octRecords, novRecord], problems: [] },
  { name: "a record left out", period: oct, records: [octRecords[0], octRecords[2], octRecords[3]], problems: ["P3", "P4"] },
  { name: "a record dated in the period added after it closed", period: oct, records: [...octRecords, late], problems: ["P3", "P4"] },
  { name: "the same number of records, one swapped for another", period: oct, records: [octRecords[0], octRecords[1], octRecords[2], late], problems: ["P3", "P4"] },
  { name: "totals that do not add up", period: { ...oct, totals: oct.totals.map((t) => ({ ...t, amount_minor: t.amount_minor + 1 })) }, records: octRecords, problems: ["P4"] },
  { name: "a period that ends before it starts", period: { ...oct, from: "2026-10-31", to: "2026-10-01" }, records: octRecords, problems: ["P2"] },
];
const dec = L.buildPeriod({ entity: "Example Co", from: "2026-12-01", to: "2026-12-31", records: [], previous: nov, closedAt: "2027-01-04T18:00:00Z", producer: "vectors" });
const decAfterGap = L.buildPeriod({ entity: "Example Co", from: "2026-12-05", to: "2026-12-31", records: [], previous: nov, closedAt: "2027-01-04T18:00:00Z", producer: "vectors" });
const novOther = { ...nov, previous: { sha256: "0".repeat(64), to: "2026-10-31" } };
const novOverlap = L.buildPeriod({ entity: "Example Co", from: "2026-10-25", to: "2026-11-30", records: [...octRecords, novRecord], previous: oct, closedAt: "2026-12-02T18:00:00Z", producer: "vectors" });
const novRestated = L.buildPeriod({ entity: "Example Co", from: "2026-11-01", to: "2026-11-30", records: [...octRecords, novRecord], previous: oct, closedAt: "2026-12-09T18:00:00Z", producer: "vectors", supersedes: nov });
const period_chains = [
  { name: "October, November and December, each naming the one before", periods: [dec, oct, nov], problems: [] },
  { name: "November names another statement for October", periods: [oct, novOther], problems: ["P5"] },
  { name: "a gap between November and December", periods: [oct, nov, decAfterGap], problems: ["P6"] },
  { name: "November starts before October ends", periods: [oct, novOverlap], problems: ["P6"] },
  { name: "a restated November replaces the first", periods: [oct, nov, novRestated], problems: [] },
  { name: "a restated November, with December naming the first November", periods: [oct, nov, novRestated, dec], problems: [] },
];

// Who closed each period (rule P7). Key 1 seals the records; key 3 (RFC 8032 test key 3) is given the closing role by
// key 1; key 2 is a key key 1 handed over to, with no role. Each case gives the periods a checker must report as not
// closed by a closing key, and anything a closing key sealed other than a period statement.
const SEED3 = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
const priv3 = ed25519FromSeed(SEED3);
const grant = { schema: L.KEY_ROLE_SCHEMA, from: key1.key_id, to: L.keyIdFor(priv3), to_public_pem: L.publicKeyPemOf(priv3), role: "closing", at: "2026-10-28T12:00:00Z", entity: "Example Co" };
const key3 = { key_id: grant.to, algorithm: "ed25519", public_pem: grant.to_public_pem, delegation: { payload: grant, seal: L.sealWith(grant, priv) } };
const key3SelfGranted = { ...key3, delegation: { payload: grant, seal: L.sealWith(grant, priv3) } };
const sealedBy = (payload, k) => ({ payload, seal: L.sealWith(payload, k) });
const octRows = (k) => octRecords.map((p) => sealedBy(p, k));
const octWhat = octRecords.map((p) => `record ${p.record_id}`);
const closing_cases = [
  { name: "October closed by the key the company gave the closing role", keys: [key1, key3], statements: [sealedBy(oct, priv3)], records: octRows(priv), findings: [], misused: [] },
  { name: "October closed by the key that sealed its records", keys: [key1, key3], statements: [sealedBy(oct, priv)], records: octRows(priv), findings: ["2026-10-01..2026-10-31"], misused: [] },
  { name: "October closed by a key handed over to, which has no closing role", keys: [key1, key2], statements: [sealedBy(oct, priv2)], records: octRows(priv), findings: ["2026-10-01..2026-10-31"], misused: [] },
  { name: "a closing key that also sealed the records", keys: [key1, key3], statements: [sealedBy(oct, priv3)], records: octRows(priv3), findings: ["2026-10-01..2026-10-31"], misused: octWhat },
  { name: "a closing role the closing key granted itself", keys: [key1, key3SelfGranted], statements: [sealedBy(oct, priv3)], records: octRows(priv), findings: ["2026-10-01..2026-10-31"], misused: [] },
  { name: "October closed by the agent's key, then restated by the closing key", keys: [key1, key3],
    statements: [sealedBy(oct, priv), sealedBy({ ...oct, version: 2, supersedes: L.payloadSha256(oct), reason: "Closed with the closing key" }, priv3)], records: octRows(priv), findings: [], misused: [] },
  { name: "an intent sealed by a closing key", keys: [key1, key3], statements: [], records: [], others: [{ what: "intent int_closing_1", seal: L.sealWith({ intent_id: "int_closing_1" }, priv3) }], findings: [], misused: ["intent int_closing_1"] },
];

// The settlement network on a record (SPR 0.6.1): optional, a CAIP-2 chain identifier, agreeing with the evidence.
const netBase = { schema: "luca.record/0.1", record_id: "LR-X402-1a2b3c4d5e-v1", version: 1, supersedes: null, entity: "Example Co", rail: "x402", direction: "outflow",
  source: { id: "0x" + "ef".repeat(32) }, state: "cleared", amount_minor: 20000, currency: "USDC", occurred_at: "2026-12-01T10:00:00Z", settled_on: "2026-12-01" };
const settlement_networks = [
  { name: "no settlement network", record: netBase, network: null, ok: true },
  { name: "Base", record: { ...netBase, settlement_network: "eip155:8453", evidence: { network: "eip155:8453" } }, network: "eip155:8453", ok: true },
  { name: "Base Sepolia, evidence naming the chain in another form", record: { ...netBase, settlement_network: "eip155:84532", evidence: { kind: "onchain", chain: "base-sepolia" } }, network: "eip155:84532", ok: true },
  { name: "Solana", record: { ...netBase, settlement_network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", ok: true },
  { name: "must fail: a chain name, not CAIP-2", record: { ...netBase, settlement_network: "base" }, network: null, ok: false },
  { name: "must fail: upper case namespace", record: { ...netBase, settlement_network: "EIP155:8453" }, network: null, ok: false },
  { name: "must fail: differs from the evidence", record: { ...netBase, settlement_network: "eip155:8453", evidence: { network: "eip155:1" } }, network: "eip155:8453", ok: false },
];
for (const c of settlement_networks) { const g = L.checkSettlementNetwork(c.record); if (g.network !== c.network || g.ok !== c.ok) throw new Error(`settlement network case ${c.name}`); }

const out = {
  spec: L.SPEC_VERSION,
  note: "Generated by vectors/generate.mjs. Keys rfc8032_test1 and rfc8032_test2 are the published test keys 1 and 2 of RFC 8032, section 7.1, and the P-256 key is the test key of RFC 6979, appendix A.2.5: test keys, never used for real records.",
  keys: { rfc8032_test1: { seed_hex: SEED, public_hex: PUB, key_id: L.keyIdFor(priv), public_pem: L.publicKeyPemOf(priv) },
    rfc8032_test2: { seed_hex: SEED2, public_hex: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", key_id: L.keyIdFor(priv2), public_pem: L.publicKeyPemOf(priv2) } },
  canonical, canonical_rejects, seals, unknown_algorithms, merkle, records_root, intent_nonce, jwk_thumbprints, labels,
  records, intents, key_handovers, record_sets, settlement_networks,
  consent_rules: L.CONSENT_RULES, consent_cases,
};
writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
console.log("vectors.json written");

// The vectors of RFCs not part of the draft: RFC 0003, period statements (deferred), and RFCs 0008 and 0009 (open for
// comment). They are kept apart from vectors.json, which defines conformance to the draft.
// RFC 0009: settlement grade. Each case is a record's payload and the grade its facts support; the cases that must
// fail claim a firmer grade than they show (rule G1).
const tx = "0x" + "ab".repeat(32);
const base = { schema: "luca.record/0.1", record_id: "LR-X402-0a1b2c3d4e-v1", version: 1, supersedes: null, entity: "Example Co", rail: "x402", direction: "outflow",
  source: { id: tx }, state: "cleared", amount_minor: 20000, currency: "USDC", occurred_at: "2026-12-01T10:00:00Z", settled_on: "2026-12-01" };
const onchain = { kind: "onchain", chain: "base", tx_hash: tx };
const settlement_grade_cases = [
  { name: "no grade stated", record: base, grade: "self_reported", ok: true },
  { name: "self_reported stated", record: { ...base, settlement_grade: { grade: "self_reported" } }, grade: "self_reported", ok: true },
  { name: "rail_confirmed naming who confirmed it", record: { ...base, rail: "stripe", source: { id: "ipi_1Abc" }, settlement_grade: { grade: "rail_confirmed", confirmed_by: "stripe_issuing" } }, grade: "rail_confirmed", ok: true },
  { name: "rail_anchored with the payment's own transaction", record: { ...base, evidence: onchain, settlement_grade: { grade: "rail_anchored" } }, grade: "rail_anchored", ok: true },
  { name: "rail_anchored, the hash in another case", record: { ...base, source: { id: tx.toUpperCase().replace("0X", "0x") }, evidence: onchain, settlement_grade: { grade: "rail_anchored" } }, grade: "rail_anchored", ok: true },
  { name: "must fail: rail_confirmed naming nobody", record: { ...base, settlement_grade: { grade: "rail_confirmed" } }, grade: "self_reported", ok: false },
  { name: "must fail: rail_anchored with a provider reference", record: { ...base, evidence: { kind: "provider_reference", reference: tx }, settlement_grade: { grade: "rail_anchored" } }, grade: "self_reported", ok: false },
  { name: "must fail: rail_anchored with no chain", record: { ...base, evidence: { kind: "onchain", tx_hash: tx }, settlement_grade: { grade: "rail_anchored" } }, grade: "self_reported", ok: false },
  { name: "must fail: rail_anchored to another transaction", record: { ...base, evidence: { ...onchain, tx_hash: "0x" + "cd".repeat(32) }, settlement_grade: { grade: "rail_anchored" } }, grade: "self_reported", ok: false },
  { name: "rail_anchored to one transfer of a batch, its log index matching source.item", record: { ...base, source: { id: tx, item: "18" }, evidence: { ...onchain, log_index: 18 }, settlement_grade: { grade: "rail_anchored" } }, grade: "rail_anchored", ok: true },
  { name: "must fail: rail_anchored to another transfer of the batch", record: { ...base, source: { id: tx, item: "18" }, evidence: { ...onchain, log_index: 20 }, settlement_grade: { grade: "rail_anchored" } }, grade: "self_reported", ok: false },
  { name: "must fail: a grade the format does not have", record: { ...base, settlement_grade: { grade: "bank_confirmed" } }, grade: "self_reported", ok: false },
];
for (const c of settlement_grade_cases) { const g = L.checkSettlementGrade(c.record); if (g.grade !== c.grade || g.ok !== c.ok) throw new Error(`settlement grade case ${c.name}`); }

// RFC 0008's cases carry RFC 3161 tokens signed with ECDSA, which cannot be made again byte for byte, so they are kept
// as made in key-windows.json and copied in here.
const kw = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "key-windows.json"), "utf8"));
const proposed = {
  spec: L.SPEC_VERSION, rfcs: ["0003", "0008", "0009"],
  note: "Proposed in RFC 0003 (period statements, deferred), RFC 0008 (key windows and time anchors) and RFC 0009 (settlement grade). Not part of conformance to the draft; generated by vectors/generate.mjs. closing_cases use the published test keys 1, 2 and 3 of RFC 8032, section 7.1: test keys, never used for real records. " + kw.note,
  keys: {}, canonical: [], canonical_rejects: [], seals: [], merkle: [], records_root: [], intent_nonce: [], jwk_thumbprints: [], labels: [], records: [], intents: [],
  period_rules: L.PERIOD_RULES, period_cases, period_chains, closing_cases,
  tsa_certs: kw.tsa_certs, key_window_keys: kw.keys, key_window_rows: kw.key_rows, key_window_cases: kw.cases,
  settlement_grades: L.SETTLEMENT_GRADES, settlement_grade_cases,
};
writeFileSync(join(dirname(outPath), "proposed.json"), JSON.stringify(proposed, null, 2) + "\n");
console.log("proposed.json written");
