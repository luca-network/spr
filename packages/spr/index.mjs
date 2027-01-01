// SPR, the Sealed Payment Record (SPEC.md), as a library with no dependencies. Apache-2.0 (LICENSE).
//
// Everything a party needs to make or check a Luca record without Luca: canonical JSON, hashes, seals,
// key IDs, Merkle roots and paths, the intent nonce, two-sided labels, the record and intent core
// fields, and a check of a whole local package. Node's own crypto only; Node 20 or later.
//
// Luca's own service seals with this library, so do the SPR SDKs, and the test vectors in
// vectors/vectors.json are produced and checked with it. Another implementation conforms when it gives
// the same answers on those vectors.
import { createHash, createPrivateKey, createPublicKey, sign, verify, X509Certificate } from "node:crypto";

export const SPEC_VERSION = "spr/draft-1";

// ---- 1. canonical JSON ---------------------------------------------------------------------------------
// RFC 8785 (JCS) for the value types Luca signs: strings, integers, booleans, null, arrays and objects.
// Object members are sorted by UTF-16 code unit; members whose value is undefined are left out. Numbers
// must be safe integers: money is always integer minor units, so a float is an error, never rounded.
export function canonicalize(value) {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value)) throw new Error(`canonicalize: only safe integers can be signed, got ${value}`);
      return String(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`canonicalize: unsupported type ${typeof value}`);
  }
}

// ---- 2. hashes -------------------------------------------------------------------------------------------
// SHA-256, lower-case hex. Text is hashed as UTF-8.
export function sha256Hex(data) {
  return createHash("sha256").update(typeof data === "string" ? Buffer.from(data, "utf8") : data).digest("hex");
}
export const payloadSha256 = (payload) => sha256Hex(canonicalize(payload));

// A rail's own payload may hold floats, so it is hashed from sorted-key JSON that keeps numbers as JSON
// writes them. The hash ties a record to what the rail sent; it is not a seal.
export function hashSourcePayload(value) {
  const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
  return sha256Hex(JSON.stringify(sortKeys(value)));
}

// ---- 3. keys and seals -----------------------------------------------------------------------------------
const asPublic = (key) => typeof key === "string" ? createPublicKey(key) : key.type === "private" ? createPublicKey(key) : key;
const asPrivate = (key) => typeof key === "string" ? createPrivateKey(key) : key;

// A key's ID: "ed25519:" and the first 16 hex characters of the SHA-256 of the base64 text of its
// SubjectPublicKeyInfo (DER).
export function keyIdFor(key) {
  const der = asPublic(key).export({ type: "spki", format: "der" });
  return "ed25519:" + sha256Hex(der.toString("base64")).slice(0, 16);
}
export const publicKeyPemOf = (key) => asPublic(key).export({ type: "spki", format: "pem" }).toString();

// Two seal algorithms. "ed25519" signs the canonical JSON itself. "ed25519-digest" signs the fixed text
// "luca.seal/1:" followed by the payload's SHA-256, for keys held in a hardware module that signs at most
// a few kilobytes; it binds the same content.
export const SEAL_DIGEST_PREFIX = "luca.seal/1:";
export const digestMessage = (hash) => Buffer.from(`${SEAL_DIGEST_PREFIX}${hash}`, "utf8");
export const SEAL_ALGORITHMS = ["ed25519", "ed25519-digest"];

export function sealWith(payload, privateKey, options = {}) {
  const algorithm = options.algorithm ?? "ed25519";
  if (!SEAL_ALGORITHMS.includes(algorithm)) throw new Error(`unknown seal algorithm ${algorithm}`);
  const priv = asPrivate(privateKey);
  if (priv.asymmetricKeyType !== "ed25519") throw new Error(`a seal key must be Ed25519, got ${priv.asymmetricKeyType}`);
  const canonical = canonicalize(payload);
  const hash = sha256Hex(canonical);
  const message = algorithm === "ed25519-digest" ? digestMessage(hash) : Buffer.from(canonical, "utf8");
  return { payload_sha256: hash, signature: sign(null, message, priv).toString("base64"), key_id: options.keyId ?? keyIdFor(priv), algorithm };
}

// A seal may be written with snake_case names (the format) or camelCase (as some services keep it).
export function normalizeSeal(seal) {
  return {
    payload_sha256: seal.payload_sha256 ?? seal.payloadHash ?? seal.payload_hash,
    signature: seal.signature,
    key_id: seal.key_id ?? seal.keyId,
    algorithm: seal.algorithm ?? "ed25519",
  };
}

// Checks a seal with a public key. key_matches is false when that key is not the one the seal names.
// `algorithm` overrides the seal's own, for a reader that registered the key with its algorithm.
// The algorithm in use (the registered key's, else the seal's) must be one this version knows. An unknown one fails
// the seal, with algorithm_known false; it is never checked as if it were Ed25519 (section 3).
export function verifySeal(payload, seal, publicKey, algorithm) {
  const s = normalizeSeal(seal);
  const alg = algorithm ?? s.algorithm;
  const algorithm_known = SEAL_ALGORITHMS.includes(alg);
  let canonical;
  try { canonical = canonicalize(payload); } catch { return { ok: false, algorithm_known, hash_matches: false, signature_valid: false, key_matches: false }; }
  const hash_matches = sha256Hex(canonical) === s.payload_sha256;
  let pub = null;
  try { pub = publicKey ? asPublic(publicKey) : null; } catch { pub = null; }
  let key_matches = false;
  try { key_matches = Boolean(pub) && (!s.key_id || keyIdFor(pub) === s.key_id); } catch { key_matches = false; }
  let signature_valid = false;
  try {
    if (pub && algorithm_known) signature_valid = verify(null, alg === "ed25519-digest" ? digestMessage(s.payload_sha256) : Buffer.from(canonical, "utf8"), pub, Buffer.from(s.signature, "base64"));
  } catch { signature_valid = false; }
  return { ok: algorithm_known && hash_matches && signature_valid && key_matches, algorithm_known, hash_matches, signature_valid, key_matches };
}

// ---- 4. Merkle trees -------------------------------------------------------------------------------------
// Leaves are SHA-256 hashes in hex. A parent is the SHA-256 of the two children's bytes (left then right).
// An odd node at the end of a level is carried up unchanged. The root of no leaves is the SHA-256 of "".
const pair = (l, r) => sha256Hex(Buffer.from(l + r, "hex"));
export function merkleRoot(leaves) {
  if (!leaves.length) return sha256Hex("");
  let level = leaves.slice();
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? pair(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}
// The path from leaf `index` to the root: each step names the sibling and the side it sits on.
export function merklePath(leaves, index) {
  const path = [];
  let level = leaves.slice(), i = index;
  while (level.length > 1) {
    const j = i % 2 === 0 ? i + 1 : i - 1;
    if (j < level.length) path.push({ sibling: level[j], side: i % 2 === 0 ? "right" : "left" });
    const next = [];
    for (let k = 0; k < level.length; k += 2) next.push(k + 1 < level.length ? pair(level[k], level[k + 1]) : level[k]);
    level = next; i = Math.floor(i / 2);
  }
  return path;
}
export const rootFromPath = (leaf, path) => path.reduce((h, p) => p.side === "right" ? pair(h, p.sibling) : pair(p.sibling, h), leaf);

// A journal entry's commitment to its records: the Merkle root over their payload hashes, records in
// order of ID.
export function recordsRoot(records) {
  return merkleRoot([...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((r) => r.payload_sha256));
}

// ---- 5. the intent nonce ---------------------------------------------------------------------------------
// The value a payer signs as the payer-chosen nonce of a rail's transfer authorization (EIP-3009 and the
// like), which binds the payment to the sealed intent: SHA-256 of "luca.intent-nonce/1:", the intent's
// payload hash in hex, ":" and a sequence number (0 for one payment; 1, 2… where an intent covers several).
export const INTENT_NONCE_SCHEME = "luca.intent-nonce/1";
export function intentNonce(intentPayloadSha256, seq = 0) {
  if (!/^[0-9a-f]{64}$/i.test(intentPayloadSha256)) throw new Error("intent payload hash must be 64 hex characters");
  if (!Number.isInteger(seq) || seq < 0) throw new Error("seq must be a whole number");
  return `0x${sha256Hex(`${INTENT_NONCE_SCHEME}:${intentPayloadSha256.toLowerCase()}:${seq}`)}`;
}

// ---- 6. two-sided labels ---------------------------------------------------------------------------------
export const LABEL_SCHEMA = "luca.label/1";
export const labelSharedSha256 = (shared) => payloadSha256(shared);
// What each side signs: the canonical JSON of {schema, label_id, shared_sha256}, as UTF-8.
export const labelSigningInput = (labelId, sharedSha256) => canonicalize({ schema: LABEL_SCHEMA, label_id: labelId, shared_sha256: sharedSha256 });

// RFC 7638 thumbprint of an Ed25519 (OKP) or P-256 (EC) public JWK, base64url.
export function jwkThumbprint(jwk) {
  const members = jwk.kty === "OKP" ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x } : { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
  return createHash("sha256").update(JSON.stringify(members)).digest("base64url");
}
// A counterparty's public key: Ed25519 or P-256, never a private key. Returns the key reduced to its
// public members.
export function checkPublicJwk(jwk) {
  if (!jwk || typeof jwk !== "object") throw new Error("a public JWK is required");
  if ("d" in jwk || "p" in jwk) throw new Error("the JWK holds a private key; only the public key is accepted");
  const ok = (jwk.kty === "OKP" && jwk.crv === "Ed25519" && jwk.x) || (jwk.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y);
  if (!ok) throw new Error("the JWK must be an Ed25519 (kty OKP) or P-256 (kty EC) public key");
  createPublicKey({ key: jwk, format: "jwk" });
  return jwk.kty === "OKP" ? { kty: "OKP", crv: "Ed25519", x: jwk.x } : { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}
// Signs a label: Ed25519 (EdDSA), or P-256 (ES256, signature as r||s). base64url.
export function signLabel(privateKey, labelId, sharedSha256) {
  const priv = asPrivate(privateKey);
  const msg = Buffer.from(labelSigningInput(labelId, sharedSha256), "utf8");
  const sig = priv.asymmetricKeyType === "ed25519" ? sign(null, msg, priv) : sign("sha256", msg, { key: priv, dsaEncoding: "ieee-p1363" });
  return sig.toString("base64url");
}
export function verifyLabelSignature(jwk, labelId, sharedSha256, signature) {
  if (typeof signature !== "string" || !signature) return false;
  const msg = Buffer.from(labelSigningInput(labelId, sharedSha256), "utf8");
  const sig = Buffer.from(signature.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  try {
    const key = createPublicKey({ key: jwk, format: "jwk" });
    return jwk.kty === "OKP" ? verify(null, msg, key, sig) : verify("sha256", msg, { key, dsaEncoding: "ieee-p1363" }, sig);
  } catch { return false; }
}

// ---- 8. core fields of records and intents ---------------------------------------------------------------
// The fields every record carries, whoever made it. A producer may add any other member; a reader keeps
// what it does not understand, since the seal covers it.
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const isStr = (v) => typeof v === "string" && v.length > 0;
const isInt = (v) => Number.isSafeInteger(v);

export const RECORD_SCHEMA_PATTERN = /^luca\.record\/\d+\.\d+$/;
export function checkRecord(p) {
  const problems = [];
  const need = (ok, what) => { if (!ok) problems.push(what); };
  if (!p || typeof p !== "object") return { ok: false, problems: ["a record payload is an object"] };
  need(typeof p.schema === "string" && RECORD_SCHEMA_PATTERN.test(p.schema), "schema is luca.record/<major>.<minor>");
  need(isStr(p.record_id), "record_id is a non-empty string");
  need(isInt(p.version) && p.version >= 1, "version is an integer from 1");
  need(p.supersedes === null || isStr(p.supersedes), "supersedes is the record_id of the version replaced, or null");
  need((p.version === 1) === (p.supersedes === null), "version 1 supersedes nothing; a later version names the one it replaces");
  need(isStr(p.entity), "entity names the company whose record this is");
  need(isStr(p.rail), "rail names the payment rail");
  need(["inflow", "outflow"].includes(p.direction), "direction is inflow or outflow");
  need(p.source && isStr(p.source.id), "source.id is the rail's own reference for the payment");
  need(p.source?.item === undefined || isSourceItem(p.source.item), "source.item, where given, is 1 to 128 visible ASCII characters naming one payment within source.id");
  need(p.authorization_reference === undefined || isAuthorizationReference(p.authorization_reference),
    "authorization_reference, where given, is { scheme, value }: a reverse-domain scheme and 1 to 512 visible ASCII characters, as in UCP's intent_reference");
  need(isStr(p.state), "state is given");
  need(isInt(p.amount_minor), "amount_minor is an integer in the currency's minor unit");
  need(isStr(p.currency), "currency is given");
  need(p.occurred_at === null || (typeof p.occurred_at === "string" && INSTANT.test(p.occurred_at)), "occurred_at is an ISO 8601 instant with its offset, or null");
  need(p.settled_on === null || p.settled_on === undefined || (typeof p.settled_on === "string" && DATE.test(p.settled_on)), "settled_on is a date (YYYY-MM-DD), or null");
  if (p.intent) need(isStr(p.intent.intent_id), "intent.intent_id names the intent the payment was made under");
  return { ok: problems.length === 0, problems };
}

export const INTENT_SCHEMA_PATTERN = /^luca\.intent\/\d+\.\d+$/;
export function checkIntent(p) {
  const problems = [];
  const need = (ok, what) => { if (!ok) problems.push(what); };
  if (!p || typeof p !== "object") return { ok: false, problems: ["an intent payload is an object"] };
  need(typeof p.schema === "string" && INTENT_SCHEMA_PATTERN.test(p.schema), "schema is luca.intent/<major>.<minor>");
  need(isStr(p.intent_id), "intent_id is a non-empty string");
  need(isStr(p.purpose), "purpose says, in a sentence, why the payment is made");
  need(typeof p.declared_at === "string" && INSTANT.test(p.declared_at), "declared_at is an ISO 8601 instant");
  need(typeof p.expires_at === "string" && INSTANT.test(p.expires_at), "expires_at is an ISO 8601 instant");
  need(p.max_amount_minor === null || p.max_amount_minor === undefined || (isInt(p.max_amount_minor) && p.max_amount_minor > 0), "max_amount_minor is a positive integer, or null");
  need(p.currency === null || p.currency === undefined || isStr(p.currency), "currency is given, or null");
  return { ok: problems.length === 0, problems };
}

export const KEY_ROTATION_SCHEMA = "luca.key-rotation/0.1";
// A key row that carries a handover: { key_id, public_pem, rotation: { payload, seal } }. The handover names the
// earlier key (from) and this one (to, to_public_pem), and is sealed by the earlier key, found in keys (key_id -> row).
export function checkKeyHandover(row, keys) {
  const h = row?.rotation?.payload, seal = row?.rotation?.seal;
  if (!h || !seal) return { ok: false, detail: "no handover" };
  if (h.schema !== KEY_ROTATION_SCHEMA) return { ok: false, detail: `the handover's schema is not ${KEY_ROTATION_SCHEMA}` };
  if (h.to !== row.key_id || h.to_public_pem !== row.public_pem || keyIdFor(row.public_pem) !== row.key_id) return { ok: false, detail: "the handover does not name this key" };
  const s = normalizeSeal(seal);
  if (s.key_id !== h.from || h.from === h.to) return { ok: false, detail: "the handover is not sealed by the earlier key it names" };
  const prev = keys instanceof Map ? keys.get(h.from) : keys?.[h.from];
  if (!prev) return { ok: false, detail: `key ${h.from} is not in the list of keys` };
  const v = verifySeal(h, s, prev.public_pem, prev.algorithm ?? s.algorithm);
  return { ok: v.ok, detail: v.ok ? "" : !v.algorithm_known ? "the seal names an algorithm this version does not know" : !v.hash_matches ? "the handover is not the one sealed" : "the earlier key's signature does not verify" };
}

// A key the company gives one job (RFC 0003, proposed). The key row carries the grant: { key_id, public_pem,
// delegation: { payload, seal } }, where the payload names the company's key that gives the role (from), this key (to,
// to_public_pem) and the role, and is sealed by the giving key. The giving key stays the book's key: a grant is not a
// handover. The only role so far is "closing": a closing key seals period statements and nothing else.
export const KEY_ROLE_SCHEMA = "luca.key-role/0.1";
export const KEY_ROLES = ["closing"];
export function checkKeyRole(row, keys) {
  const d = row?.delegation?.payload, seal = row?.delegation?.seal;
  if (!d || !seal) return { ok: false, detail: "no role is given to this key" };
  if (d.schema !== KEY_ROLE_SCHEMA) return { ok: false, detail: `the grant's schema is not ${KEY_ROLE_SCHEMA}` };
  if (!KEY_ROLES.includes(d.role)) return { ok: false, detail: `the role ${d.role} is not one of ${KEY_ROLES.join(", ")}` };
  if (d.to !== row.key_id || d.to_public_pem !== row.public_pem || keyIdFor(row.public_pem) !== row.key_id) return { ok: false, detail: "the grant does not name this key" };
  const s = normalizeSeal(seal);
  if (s.key_id !== d.from || d.from === d.to) return { ok: false, detail: "the grant is not sealed by the key it names as giving the role" };
  const prev = keys instanceof Map ? keys.get(d.from) : keys?.[d.from];
  if (!prev) return { ok: false, detail: `key ${d.from} is not in the list of keys` };
  if (prev.delegation) return { ok: false, detail: `key ${d.from} has a role of its own and cannot give one` };
  const v = verifySeal(d, s, prev.public_pem, prev.algorithm ?? s.algorithm);
  return { ok: v.ok, detail: v.ok ? "" : !v.algorithm_known ? "the seal names an algorithm this version does not know" : !v.hash_matches ? "the grant is not the one sealed" : "the giving key's signature does not verify" };
}
// The role of each key: "closing" where a valid grant gives it, "records" for every other key.
export function keyRoleOf(keyId, keys) {
  const map = keys instanceof Map ? keys : new Map((keys ?? []).map((k) => [k.key_id, k]));
  const k = map.get(keyId);
  return k?.delegation && checkKeyRole(k, map).ok ? k.delegation.payload.role : "records";
}

// ---- 3.1 key windows and time anchors (RFC 0008, proposed) ---------------------------------------------
// A key in the published list may say when it could seal: not_before, retired_at (replaced in the ordinary way) and
// revoked_at with a revocation_reason (taken out of use early, usually because it was compromised). A seal carries
// weight only when the time of what it sealed falls inside its key's window.
//
// The payload's own time is written by whoever holds the key, so after a compromise it proves nothing. A payload may
// travel with an anchor: an RFC 3161 time-stamp token over its payload hash. The anchor proves a time only when the
// token's signature verifies under a time-stamp authority certificate the checker chooses; a token that merely binds
// the hash can be made by anyone. A seal under a revoked key carries weight only with such an anchor, dated before
// revoked_at.
export const KEY_REVOCATION_REASONS = ["key_compromise", "superseded", "cessation_of_operation", "unspecified"];
export const ANCHOR_OUTCOMES = ["absent", "binding_failed", "tsa_not_checked", "tsa_invalid", "verified"];

// The time each kind of sealed payload states for itself, by schema.
export const PAYLOAD_TIME_MEMBERS = { "luca.intent": "declared_at", "luca.record": "occurred_at", "luca.intent-cancellation": "cancelled_at",
  "luca.payment-check": "checked_at", "luca.local-package": "generated_at", "luca.dispute-pack": "generated_at", "luca.period": "closed_at",
  "luca.key-rotation": "at", "luca.key-role": "at" };
export function payloadTimeOf(payload) {
  const family = String(payload?.schema ?? "").split("/")[0];
  const member = PAYLOAD_TIME_MEMBERS[family];
  const v = member ? payload[member] : undefined;
  return typeof v === "string" && INSTANT.test(v) ? v : null;
}

// The public key as an Ed25519 JWK (RFC 8037), the form a key list also gives each key in.
export const keyJwkOf = (key) => { const j = asPublic(key).export({ format: "jwk" }); return { kty: j.kty, crv: j.crv, x: j.x }; };

// The window members of one key row, and its JWK where given. Problems only; a row with none of them is fine.
export function checkKeyWindow(row) {
  const problems = [];
  const when = (m) => {
    if (row[m] === undefined || row[m] === null) return null;
    if (typeof row[m] !== "string" || !INSTANT.test(row[m])) { problems.push(`${m} is an ISO 8601 instant with its offset`); return null; }
    return Date.parse(row[m]);
  };
  const nb = when("not_before"), ret = when("retired_at"), rev = when("revoked_at");
  if (nb !== null && ret !== null && ret <= nb) problems.push("retired_at is after not_before");
  if (nb !== null && rev !== null && rev <= nb) problems.push("revoked_at is after not_before");
  if (row.revoked_at != null && !KEY_REVOCATION_REASONS.includes(row.revocation_reason)) problems.push(`revocation_reason is one of ${KEY_REVOCATION_REASONS.join(", ")}`);
  if (row.revoked_at == null && row.revocation_reason != null) problems.push("revocation_reason is given only with revoked_at");
  if (row.jwk !== undefined) {
    let x = null;
    try { x = keyJwkOf(row.public_pem).x; } catch {}
    if (!row.jwk || row.jwk.kty !== "OKP" || row.jwk.crv !== "Ed25519" || row.jwk.x !== x) problems.push("jwk is the same public key, as an Ed25519 JWK");
  }
  return { ok: problems.length === 0, problems };
}

// The document a company publishes at https://<its domain>/.well-known/spr-keys.json: every key it has sealed with,
// retired and revoked ones included, so old records stay checkable.
export const KEYS_DOCUMENT_SCHEMA = "luca.keys/0.1";
export const KEY_WINDOW_MEMBERS = ["not_before", "retired_at", "revoked_at", "revocation_reason"];
const KEY_ROW_MEMBERS = ["key_id", "algorithm", "public_pem", "not_before", "retired_at", "revoked_at", "revocation_reason", "rotation", "delegation"];
export function buildKeysDocument({ entity, keys }) {
  return { schema: KEYS_DOCUMENT_SCHEMA, entity, keys: keys.map((k) => {
    const row = Object.fromEntries(KEY_ROW_MEMBERS.filter((m) => k[m] !== undefined && k[m] !== null).map((m) => [m, k[m]]));
    return { ...row, algorithm: row.algorithm ?? "ed25519", jwk: keyJwkOf(k.public_pem) };
  }) };
}
export function checkKeysDocument(doc) {
  const problems = [];
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.keys)) return { ok: false, problems: ["a keys document is an object with a keys list"] };
  if (doc.schema !== undefined && doc.schema !== KEYS_DOCUMENT_SCHEMA) problems.push(`schema is ${KEYS_DOCUMENT_SCHEMA}`);
  if (typeof doc.entity !== "string" || !doc.entity) problems.push("entity names the company");
  const seen = new Set();
  doc.keys.forEach((k, i) => {
    let idOk = false;
    try { idOk = keyIdFor(k.public_pem) === k.key_id; } catch {}
    if (!idOk) problems.push(`keys[${i}]: key_id is the key ID of public_pem`);
    if (seen.has(k.key_id)) problems.push(`keys[${i}]: key ${k.key_id} is listed twice`);
    seen.add(k.key_id);
    for (const m of checkKeyWindow(k).problems) problems.push(`keys[${i}]: ${m}`);
  });
  return { ok: problems.length === 0, problems };
}

// -- a small DER reader, enough for a time-stamp token --
const derAt = (buf, off) => {
  if (off + 2 > buf.length) throw new Error("truncated");
  const tag = buf[off]; let len = buf[off + 1], head = 2;
  if (len & 0x80) { const n = len & 0x7f; if (n < 1 || n > 4 || off + 2 + n > buf.length) throw new Error("bad length"); len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[off + 2 + i]; head = 2 + n; }
  if (off + head + len > buf.length) throw new Error("truncated");
  return { tag, content: buf.subarray(off + head, off + head + len), raw: buf.subarray(off, off + head + len), end: off + head + len };
};
const derKids = (el) => { const out = []; for (let o = 0; o < el.content.length;) { const c = derAt(el.content, o); out.push(c); o = c.end; } return out; };
const derOid = (el) => {
  if (el.tag !== 0x06) throw new Error("not an OID");
  const b = el.content, a = [Math.min(2, Math.floor(b[0] / 40)), b[0] - 40 * Math.min(2, Math.floor(b[0] / 40))]; let v = 0;
  for (const x of b.subarray(1)) { v = v * 128 + (x & 0x7f); if (!(x & 0x80)) { a.push(v); v = 0; } }
  return a.join(".");
};
const OID = { sha1: "1.3.14.3.2.26", sha256: "2.16.840.1.101.3.4.2.1", sha384: "2.16.840.1.101.3.4.2.2", sha512: "2.16.840.1.101.3.4.2.3",
  signedData: "1.2.840.113549.1.7.2", tstInfo: "1.2.840.113549.1.9.16.1.4", contentType: "1.2.840.113549.1.9.3", messageDigest: "1.2.840.113549.1.9.4",
  signingCert: "1.2.840.113549.1.9.16.2.12", signingCertV2: "1.2.840.113549.1.9.16.2.47", timeStamping: "1.3.6.1.5.5.7.3.8",
  ecdsaSha256: "1.2.840.10045.4.3.2", ecdsaSha384: "1.2.840.10045.4.3.3", ecdsaSha512: "1.2.840.10045.4.3.4", ecPublicKey: "1.2.840.10045.2.1",
  rsa: "1.2.840.113549.1.1.1", rsaSha256: "1.2.840.113549.1.1.11", rsaSha384: "1.2.840.113549.1.1.12", rsaSha512: "1.2.840.113549.1.1.13", ed25519: "1.3.101.112" };
const HASH_OF = { [OID.sha1]: "sha1", [OID.sha256]: "sha256", [OID.sha384]: "sha384", [OID.sha512]: "sha512" };
const generalizedTime = (s) => {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/.exec(s);
  if (!m) throw new Error("genTime is not a UTC GeneralizedTime");
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ""}Z`;
};
// A certificate from PEM text or DER bytes, or one already read.
const toCertificate = (c) => c instanceof X509Certificate ? c : new X509Certificate(c);

// Checks an anchor ({ type: "rfc3161", hash_algorithm: "sha256", hashed: "payload_sha256", token_der_base64 }) against
// the payload hash it should bind, and, with certificates the checker chose, the time-stamp authority's signature.
// Returns { anchor: one of ANCHOR_OUTCOMES, anchor_time?, tsa_cert_sha256?, detail? }.
export function checkTimeAnchor(anchor, payloadHash, tsaCerts = []) {
  if (!anchor) return { anchor: "absent" };
  let anchorTime, tstDer, si, sigAlg, signedAttrs, digestAlg;
  try {
    if (anchor.type !== "rfc3161" || (anchor.hash_algorithm ?? "sha256") !== "sha256" || (anchor.hashed ?? "payload_sha256") !== "payload_sha256")
      return { anchor: "binding_failed", detail: "the anchor is not an RFC 3161 token over the SHA-256 payload hash" };
    const ci = derKids(derAt(Buffer.from(String(anchor.token_der_base64 ?? ""), "base64"), 0));
    if (derOid(ci[0]) !== OID.signedData) return { anchor: "binding_failed", detail: "the token is not CMS SignedData" };
    const sd = derKids(derKids(ci[1])[0]);
    const encap = derKids(sd[2]);
    if (derOid(encap[0]) !== OID.tstInfo) return { anchor: "binding_failed", detail: "the token does not hold a TSTInfo" };
    tstDer = derKids(encap[1])[0].content;
    const tst = derKids(derAt(tstDer, 0));
    const [alg, hashed] = derKids(tst[2]);
    anchorTime = generalizedTime(tst[4].content.toString("latin1"));
    if (derOid(derKids(alg)[0]) !== OID.sha256 || hashed.content.toString("hex") !== payloadHash)
      return { anchor: "binding_failed", anchor_time: anchorTime, detail: "the token's message imprint is not this payload's hash" };
    const infos = derKids(sd[sd.length - 1]);
    if (infos.length !== 1) return { anchor: "tsa_invalid", anchor_time: anchorTime, detail: "the token has more than one signer" };
    si = derKids(infos[0]);
    digestAlg = HASH_OF[derOid(derKids(si[2])[0])];
    signedAttrs = si[3];
    if (signedAttrs.tag !== 0xa0) return { anchor: "tsa_invalid", anchor_time: anchorTime, detail: "the token's signer has no signed attributes" };
    sigAlg = derOid(derKids(si[4])[0]);
  } catch (e) { return { anchor: "binding_failed", detail: `the token cannot be read: ${e.message}` }; }
  if (!tsaCerts.length) return { anchor: "tsa_not_checked", anchor_time: anchorTime };
  let attrs;
  try { attrs = Object.fromEntries(derKids(signedAttrs).map((a) => { const [t, v] = derKids(a); return [derOid(t), derKids(v)[0]]; })); }
  catch { return { anchor: "tsa_invalid", anchor_time: anchorTime, detail: "the signed attributes cannot be read" }; }
  const forSig = Buffer.concat([Buffer.from([0x31]), signedAttrs.raw.subarray(1)]);
  let detail = "no certificate you gave verifies the token's signature";
  for (const given of tsaCerts) {
    let cert;
    try { cert = toCertificate(given); } catch { detail = "a certificate you gave cannot be read"; continue; }
    try {
      if (!digestAlg || digestAlg === "sha1") { detail = "the signer's digest algorithm is not SHA-2"; continue; }
      const ct = attrs[OID.contentType], md = attrs[OID.messageDigest];
      if (!ct || derOid(ct) !== OID.tstInfo) { detail = "the signed content type is not TSTInfo"; continue; }
      if (!md || md.content.toString("hex") !== createHash(digestAlg).update(tstDer).digest("hex")) { detail = "the signed message digest is not the TSTInfo's"; continue; }
      // ESSCertIDv2 (any SHA-2, default SHA-256) or ESSCertID (SHA-1): the token names the certificate it was signed under.
      let named = null;
      if (attrs[OID.signingCertV2]) {
        const id = derKids(derKids(derKids(attrs[OID.signingCertV2])[0])[0]);
        const h = id[0].tag === 0x30 ? HASH_OF[derOid(derKids(id[0])[0])] : "sha256";
        named = { h, v: (id[0].tag === 0x30 ? id[1] : id[0]).content.toString("hex") };
      } else if (attrs[OID.signingCert]) named = { h: "sha1", v: derKids(derKids(derKids(attrs[OID.signingCert])[0])[0])[0].content.toString("hex") };
      if (!named || !named.h || named.v !== createHash(named.h).update(cert.raw).digest("hex")) { detail = "the token names another certificate"; continue; }
      const hashFor = { [OID.ecdsaSha256]: "sha256", [OID.ecdsaSha384]: "sha384", [OID.ecdsaSha512]: "sha512", [OID.rsaSha256]: "sha256",
        [OID.rsaSha384]: "sha384", [OID.rsaSha512]: "sha512", [OID.rsa]: digestAlg, [OID.ecPublicKey]: digestAlg, [OID.ed25519]: null };
      if (!(sigAlg in hashFor)) { detail = "the token's signature algorithm is not one this version knows"; continue; }
      if (!verify(hashFor[sigAlg], forSig, cert.publicKey, si[5].content)) { detail = "the signature does not verify under the certificate"; continue; }
      if (!(cert.keyUsage ?? []).includes(OID.timeStamping)) { detail = "the certificate is not for time stamping"; continue; }
      const t = Date.parse(anchorTime);
      if (!(t >= Date.parse(cert.validFrom) && t <= Date.parse(cert.validTo))) { detail = "the certificate was not valid at the anchored time"; continue; }
      return { anchor: "verified", anchor_time: anchorTime, tsa_cert_sha256: createHash("sha256").update(cert.raw).digest("hex") };
    } catch (e) { detail = `the token does not verify: ${e.message}`; }
  }
  return { anchor: "tsa_invalid", anchor_time: anchorTime, detail };
}

// Whether a good seal carries weight for the time of what it sealed. key is the key row; time is the payload's own
// time (payloadTimeOf), anchor the result of checkTimeAnchor. A handover from this key also ends its window, at the
// handover's time (give it as retiredBy). Returns { weight, basis, time, detail }.
export function sealWeight({ key, time = null, anchor = { anchor: "absent" }, retiredBy = null }) {
  const from = key.not_before ? Date.parse(key.not_before) : -Infinity;
  const ends = [key.retired_at, retiredBy].filter(Boolean).map(Date.parse);
  const until = ends.length ? Math.min(...ends) : Infinity;
  const verified = anchor.anchor === "verified";
  if (key.revoked_at) {
    if (!verified) return { weight: false, basis: "none", time, detail: `key ${key.key_id} was revoked on ${key.revoked_at} (${key.revocation_reason}); without an anchor verified under a time-stamp authority you trust, nothing proves the seal was made before then` };
    const t = Date.parse(anchor.anchor_time), rev = Date.parse(key.revoked_at);
    const ok = t >= from && t < rev && t < until;
    return { weight: ok, basis: "anchor", time: anchor.anchor_time, detail: ok ? "" : t >= rev ? `the anchor dates the payload ${anchor.anchor_time}, after key ${key.key_id} was revoked on ${key.revoked_at}` : `the anchored time ${anchor.anchor_time} is outside key ${key.key_id}'s window` };
  }
  const at = verified ? anchor.anchor_time : time;
  if (!at) return { weight: false, basis: "none", time: null, detail: "the payload states no time, and no verified anchor gives one" };
  const t = Date.parse(at), ok = t >= from && t < until;
  return { weight: ok, basis: verified ? "anchor" : "payload_time", time: at,
    detail: ok ? "" : t < from ? `${at} is before key ${key.key_id}'s not_before ${key.not_before}` : `${at} is after key ${key.key_id} was retired (${new Date(until).toISOString()})` };
}
// The line a checker prints for key-window findings, or null when there are none and no anchors were met.
export function keyWindowSummary(kw, strict = false) {
  if (!kw || (!kw.findings.length && !kw.anchors.length)) return null;
  const n = kw.findings.length, verified = kw.anchors.filter((a) => a.anchor === "verified").length;
  const anchorsPart = kw.anchors.length ? `, ${kw.anchors.length} anchor${kw.anchors.length === 1 ? "" : "s"} (${verified} verified${kw.tsa_certs ? "" : "; no --tsa-cert given, so none can be"})` : "";
  return `Key windows (RFC 0008, proposed): ${n} seal${n === 1 ? "" : "s"} with no weight${anchorsPart}.${n && !strict ? " Add --key-windows to exit with 3 on these." : ""}`;
}
// The line a checker prints for settlement grades, or null when no record states one and none was asked for.
export function settlementLine(st) {
  if (!st) return null;
  const stated = st.counts.rail_confirmed + st.counts.rail_anchored;
  if (!stated && !st.min_grade) return null;
  const n = st.below.length;
  return `Settlement grades (RFC 0009, proposed): ${st.counts.rail_anchored} rail-anchored, ${st.counts.rail_confirmed} rail-confirmed, ${st.counts.self_reported} self-reported` +
    (st.min_grade ? `; ${n} outflow${n === 1 ? "" : "s"} below ${st.min_grade}` : "") + ".";
}
// True when a key row says anything about its window, or was handed over from.
export const hasKeyWindow = (k) => Boolean(k && (k.not_before || k.retired_at || k.revoked_at));

// ---- 6.1 settlement grade (RFC 0009, proposed) ---------------------------------------------------------
// How firm a record's evidence that the money moved is: self_reported (the agent or producer says so), rail_confirmed
// (the rail, a processor or a facilitator confirmed it, and the record names who), rail_anchored (the payment is on a
// public ledger anyone can read, and the record gives the chain and the transaction). A record with no grade is
// self_reported. A record that claims a firmer grade than its facts show breaks rule G1 and fails the package.
export const SETTLEMENT_GRADES = ["self_reported", "rail_confirmed", "rail_anchored"];
export const settlementGradeRank = (g) => SETTLEMENT_GRADES.indexOf(g ?? "self_reported");
export function checkSettlementGrade(p) {
  const sg = p?.settlement_grade;
  if (sg === undefined || sg === null) return { grade: "self_reported", stated: false, ok: true, problems: [] };
  const problems = [];
  if (typeof sg !== "object" || Array.isArray(sg) || !SETTLEMENT_GRADES.includes(sg.grade)) problems.push(`settlement_grade.grade is one of ${SETTLEMENT_GRADES.join(", ")}`);
  else if (sg.grade === "rail_confirmed" && !isStr(sg.confirmed_by)) problems.push("a rail_confirmed settlement names who confirmed it in settlement_grade.confirmed_by");
  else if (sg.grade === "rail_anchored") {
    const ev = p.evidence ?? {};
    if (ev.kind !== "onchain" || !isStr(ev.chain) || !isStr(ev.tx_hash)) problems.push("a rail_anchored settlement gives the chain and the transaction in evidence (kind onchain, chain, tx_hash)");
    else if (String(ev.tx_hash).toLowerCase() !== String(p.source?.id ?? "").toLowerCase()) problems.push("a rail_anchored settlement's evidence.tx_hash is the payment's own source.id");
    else if (p.source?.item !== undefined && ev.log_index !== undefined && String(ev.log_index) !== String(p.source.item)) problems.push("a rail_anchored settlement's evidence.log_index is the payment's own source.item");
  }
  return { grade: problems.length ? "self_reported" : sg.grade, stated: true, ok: problems.length === 0, problems };
}
// The network a payment settled on (SPR 0.6.1), as a CAIP-2 chain identifier: eip155:8453 for Base, eip155:84532 for
// Base Sepolia, solana:<genesis hash prefix> for Solana. A record MAY carry it as settlement_network. Where it is given
// it is in CAIP-2 form, and it agrees with evidence.network and evidence.chain wherever those are in CAIP-2 form too.
// A payment routed across chains names the chain the payee was paid on.
export const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;
export function checkSettlementNetwork(p) {
  const n = p?.settlement_network;
  if (n === undefined || n === null) return { network: null, ok: true, problems: [] };
  if (typeof n !== "string" || !CAIP2.test(n)) return { network: null, ok: false, problems: ["settlement_network is a CAIP-2 chain identifier such as eip155:8453"] };
  const problems = [];
  for (const f of ["network", "chain"]) {
    const e = p.evidence?.[f];
    if (typeof e === "string" && CAIP2.test(e) && e !== n) problems.push(`settlement_network ${n} differs from evidence.${f} ${e}`);
  }
  return { network: n, ok: problems.length === 0, problems };
}
// Counts by grade, and the outflows below a grade the checker asks for (counted as self_reported where a claim fails).
export function settlementSummary(payloads, minGrade = null) {
  const counts = Object.fromEntries(SETTLEMENT_GRADES.map((g) => [g, 0]));
  const below = [];
  for (const p of payloads) {
    const c = checkSettlementGrade(p);
    counts[c.grade]++;
    if (minGrade && (p?.direction ?? "outflow") === "outflow" && settlementGradeRank(c.grade) < settlementGradeRank(minGrade))
      below.push({ record_id: p?.record_id, grade: c.grade, amount_minor: p?.amount_minor, currency: p?.currency });
  }
  return { counts, min_grade: minGrade, below };
}

// ---- 5.1 consent rules a checker works out for itself (RFC 0002) ---------------------------------------
// A record says whether its payment kept to its intent (consent.within_consent and consent.checks). A checker does
// not take the record's word for it: from the sealed intents, withdrawals and records it works out each rule below,
// reports every payment that breaks one, and fails any record that claims a rule was kept when it was not.
export const CONSENT_SKEW_SECONDS = 120;
export const CONSENT_RULES = {
  C1: { name: "declared_before_payment", text: "the payment was made after its intent was declared (allowing 120 seconds of clock difference)" },
  C2: { name: "before_intent_expiry", text: "the payment was made before its intent expired" },
  C3: { name: "not_withdrawn", text: "the payment was made before any sealed withdrawal of its intent" },
  C4: { name: "within_intent_cap", text: "the payment is in the cap's currency and no more than the cap" },
  C5: { name: "payee_matches_intent", text: "where the intent names a payee, the payment went to that payee" },
  C6: { name: "nonce_used_once", text: "an intent nonce binds one payment only; a second payment bound to the same nonce is a replay" },
  C7: { name: "within_intent_total", text: "all the payments made under one intent add up to no more than its cap" },
  C8: { name: "invoice_paid_once", text: "one invoice from one payee is paid by one payment only" },
  C9: { name: "within_mandate_period", text: "where the intent names its mandate's dates, the payment was made inside them" },
  I1: { name: "intent_id_unique", text: "one intent ID is sealed with one content only" },
  B1: { name: "bound_only_with_the_intent_nonce", text: "a record says bound exactly when the nonce the rail recorded is the intent nonce" },
  M1: { name: "claims_match_the_facts", text: "a record that says a rule was kept, or that the payment was within consent, is right" },
};
// The checks a producer seals in consent.checks, and the rule each one claims.
const CLAIMED = { declared_before_payment: "C1", before_intent_expiry: "C2", not_withdrawn: "C3", within_intent_cap: "C4" };

// One payee, however it is written: "wallet:0xAbC" and "wallet:0xabc" are the same address, and domains and email
// addresses do not depend on case. Other schemes are compared as written. Accepts "scheme:value" or { scheme, value }.
export function payeeKey(v) {
  if (v === undefined || v === null || v === "") return null;
  let scheme = null, value;
  if (typeof v === "object") { if (!v.value) return null; scheme = v.scheme ? String(v.scheme) : null; value = String(v.value); }
  else { const s = String(v), i = s.indexOf(":"); if (i > 0) { scheme = s.slice(0, i); value = s.slice(i + 1); } else value = s; }
  const sc = (scheme ?? "").toLowerCase();
  const val = ["wallet", "domain", "email"].includes(sc) || /^0x[0-9a-f]+$/i.test(value) ? value.trim().toLowerCase() : value.trim();
  return sc ? `${sc}:${val}` : val;
}

// One payment: the entity, the rail and the rail's reference, with source.item where one reference carries several
// payments, such as two transfers in one batch transaction (SPR 0.7.1, RFC 0010).
export const SOURCE_ITEM = /^[\x21-\x7E]{1,128}$/;
// The authorization a purchase was made under, held by a platform or a mandate, named as UCP's intent_reference names
// it: { scheme, value } (SPR 0.7.2). An AP2 purchase carries its Checkout Receipt reference under
// network.luca.ap2.checkout-mandate.1. The record says which authorization; the authorization itself stays with whoever holds it.
export const REVERSE_DOMAIN = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9_-]*)+$/;
export const REFERENCE_VALUE = /^[\x21-\x7E]{1,512}$/;
export const isAuthorizationReference = (r) => r !== null && typeof r === "object" && !Array.isArray(r) && Object.keys(r).every((k) => k === "scheme" || k === "value")
  && typeof r.scheme === "string" && REVERSE_DOMAIN.test(r.scheme) && r.scheme.length <= 256 && typeof r.value === "string" && REFERENCE_VALUE.test(r.value);
export const isSourceItem = (v) => typeof v === "string" && SOURCE_ITEM.test(v);
const paymentOf = (p) => `${p?.entity}|${p?.rail}|${p?.source?.id}${p?.source?.item !== undefined ? `#${p.source.item}` : ""}`;
const timeOf = (s) => (typeof s === "string" && INSTANT.test(s) ? Date.parse(s) : NaN);
// The versions no other version in the set replaces.
export function currentVersions(payloads) {
  const replaced = new Set(payloads.map((p) => p?.supersedes).filter(Boolean));
  return payloads.filter((p) => p && !replaced.has(p.record_id));
}

// The per-payment rules (C1 to C5, C9) for one record against its intent. Returns { broken, unverified }, each a list
// of { rule, detail }.
function paymentRules(p, ip, withdrawals) {
  const broken = [], unverified = [];
  const t = timeOf(p.occurred_at);
  const rule = (id, ok, detail) => { if (!ok) broken.push({ rule: id, detail }); };
  if (Number.isNaN(t)) for (const id of ["C1", "C2", "C3", "C9"]) unverified.push({ rule: id, detail: "the record gives no time for the payment" });
  else {
    rule("C1", t + CONSENT_SKEW_SECONDS * 1000 >= Date.parse(ip.declared_at), `intent declared ${ip.declared_at}; paid ${p.occurred_at}`);
    rule("C2", t <= Date.parse(ip.expires_at), `intent expired ${ip.expires_at}; paid ${p.occurred_at}`);
    const w = withdrawals.map((x) => Date.parse(x.cancelled_at)).filter((x) => !Number.isNaN(x)).sort((a, b) => a - b)[0];
    if (w !== undefined) rule("C3", t < w, `intent withdrawn ${new Date(w).toISOString()}; paid ${p.occurred_at}`);
    const m = ip.mandate;
    if (m && (m.valid_from || m.valid_until))
      rule("C9", (!m.valid_from || t >= Date.parse(m.valid_from)) && (!m.valid_until || t <= Date.parse(m.valid_until)),
        `mandate valid ${m.valid_from ?? "any time"} to ${m.valid_until ?? "no end"}; paid ${p.occurred_at}`);
  }
  if (ip.max_amount_minor !== null && ip.max_amount_minor !== undefined) {
    const comparable = !ip.currency || ip.currency === p.currency;
    rule("C4", comparable && Math.abs(p.amount_minor) <= ip.max_amount_minor,
      comparable ? `cap ${ip.max_amount_minor}; paid ${Math.abs(p.amount_minor)} (${p.currency} minor units)` : `paid in ${p.currency}; the cap is in ${ip.currency}`);
  }
  if (ip.payee) {
    const want = payeeKey(ip.payee), got = payeeKey(p.counterparty_ref?.identifier ?? null);
    if (got === null) unverified.push({ rule: "C5", detail: `the intent names ${want}; the record names no payee` });
    else rule("C5", got === want, `the intent names ${want}; paid ${got}`);
  }
  return { broken, unverified };
}

// The consent rules over a set of sealed payloads: intents, withdrawals of intents and records (every version).
// Returns ok when no payment breaks a rule and no record claims more than the facts show.
//   violations: [{ rule, name, record_id | intent_id, detail }]   a payment (or intent) that breaks a rule
//   misstated:  [{ rule, name, record_id, detail }]               a record that claims more than its facts show (M1, B1)
//   unverified: [{ rule, name, record_id, detail }]               a rule the facts in the set cannot settle
//   no_intent:  [record_id]                                        outflows with no intent in the set, each also
//                                                                  unsettled on every rule that needs one
export const RULES_NEEDING_AN_INTENT = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C9"];
// The last line a checker prints about consent, whatever its exit code.
export function consentSummary(consent, strict = false) {
  const { violations = [], unverified = [], no_intent: noIntent = [] } = consent ?? {};
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  if (!violations.length && !unverified.length) return "Consent rules (section 5.1): every payment kept them";
  const bare = new Set(noIntent);
  const parts = [];
  if (violations.length) parts.push(plural(violations.length, "rule broken", "rules broken"));
  if (noIntent.length) parts.push(plural(noIntent.length, "outflow with no intent", "outflows with no intent"));
  const other = unverified.filter((x) => !bare.has(x.record_id)).length;
  if (other) parts.push(plural(other, "rule unsettled", "rules unsettled"));
  return `Consent rules (section 5.1): ${parts.join(", ")}` +
    ((violations.length || noIntent.length) && !strict ? ". Add --consent to exit with 3" : "");
}
export function checkConsent({ intents = [], withdrawals = [], records = [] } = {}) {
  const violations = [], misstated = [], unverified = [], noIntent = [];
  const named = (x) => ({ ...x, name: CONSENT_RULES[x.rule].name });
  // I1: one intent ID, one content.
  const byId = new Map();
  for (const ip of intents) {
    const h = payloadSha256(ip), seen = byId.get(ip?.intent_id);
    if (seen && seen !== h) violations.push(named({ rule: "I1", intent_id: ip.intent_id, detail: `intent ${ip.intent_id} is sealed with two different contents` }));
    if (!seen) byId.set(ip?.intent_id, h);
  }
  const byHash = new Map(intents.map((ip) => [payloadSha256(ip), ip]));
  const intentOf = (p) => (p.intent?.payload_sha256 && byHash.get(p.intent.payload_sha256)) || null;
  const withdrawalsOf = (ip) => {
    const h = payloadSha256(ip);
    return withdrawals.filter((w) => w && (w.intent_payload_sha256 ? w.intent_payload_sha256 === h : w.intent_id === ip.intent_id));
  };
  // Every version: its own claims (M1) and its binding (B1).
  for (const p of records) {
    if (!p?.intent?.intent_id) continue;
    const ip = intentOf(p);
    if (!ip) continue; // a record whose intent is missing fails the package check itself
    const b = p.consent?.binding;
    if (b?.nonce) {
      const expected = intentNonce(payloadSha256(ip), Number.isInteger(b.seq) ? b.seq : 0);
      if ((b.status === "bound") !== (String(b.nonce).toLowerCase() === expected))
        misstated.push(named({ rule: "B1", record_id: p.record_id, detail: `says ${b.status} with nonce ${b.nonce}; the intent nonce is ${expected}` }));
    }
    if (p.direction !== "outflow" || !p.consent) continue;
    const { broken } = paymentRules(p, ip, withdrawalsOf(ip));
    const brokenIds = new Set(broken.map((x) => x.rule));
    for (const c of p.consent.checks ?? []) {
      const id = CLAIMED[c?.check];
      if (id && c.ok === true && brokenIds.has(id))
        misstated.push(named({ rule: "M1", record_id: p.record_id, detail: `claims ${c.check} (${id}) was kept; ${broken.find((x) => x.rule === id).detail}` }));
    }
    const hard = broken.filter((x) => Object.values(CLAIMED).includes(x.rule));
    if (p.consent.within_consent === true && hard.length)
      misstated.push(named({ rule: "M1", record_id: p.record_id, detail: `claims the payment was within consent; it breaks ${hard.map((x) => x.rule).join(", ")}` }));
  }
  // The current version of each payment: the rules themselves.
  const cur = currentVersions(records).filter((p) => p.direction === "outflow");
  const order = (a, b) => (timeOf(a.occurred_at) || 0) - (timeOf(b.occurred_at) || 0) || (a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0);
  cur.sort(order);
  const totals = new Map(), nonces = new Map(), invoices = new Map();
  for (const p of cur) {
    const ip = p.intent?.intent_id ? intentOf(p) : null;
    // An outflow with nothing declared before it: no rule that needs an intent can be kept or broken, so each is
    // unsettled, and the payment is counted on its own so the report never reads clean.
    if (!ip) {
      const why = p.intent?.intent_id ? `its intent ${p.intent.intent_id} is not in the set` : "no intent was declared for this payment";
      noIntent.push(p.record_id);
      for (const id of RULES_NEEDING_AN_INTENT) unverified.push(named({ rule: id, record_id: p.record_id, detail: why }));
    }
    if (ip) {
      const { broken, unverified: u } = paymentRules(p, ip, withdrawalsOf(ip));
      for (const x of broken) violations.push(named({ ...x, record_id: p.record_id }));
      for (const x of u) unverified.push(named({ ...x, record_id: p.record_id }));
      // C7: the running total under the intent.
      if (ip.max_amount_minor !== null && ip.max_amount_minor !== undefined && (!ip.currency || ip.currency === p.currency)) {
        const h = payloadSha256(ip), before = totals.get(h) ?? 0, after = before + Math.abs(p.amount_minor);
        totals.set(h, after);
        if (before > 0 && after > ip.max_amount_minor && Math.abs(p.amount_minor) <= ip.max_amount_minor)
          violations.push(named({ rule: "C7", record_id: p.record_id, detail: `cap ${ip.max_amount_minor}; this payment brings the total under intent ${ip.intent_id} to ${after}` }));
      }
    }
    // C6: one bound nonce, one payment.
    const b = p.consent?.binding;
    if (b?.status === "bound" && b.nonce) {
      const n = String(b.nonce).toLowerCase(), first = nonces.get(n);
      if (first && first.key !== paymentOf(p)) violations.push(named({ rule: "C6", record_id: p.record_id, detail: `nonce ${n} already bound payment ${first.record_id}` }));
      else if (!first) nonces.set(n, { key: paymentOf(p), record_id: p.record_id });
    }
    // C8: one invoice from one payee, one payment.
    const inv = typeof p.payment_refs?.invoice_ref === "string" ? p.payment_refs.invoice_ref.trim() : "";
    if (inv) {
      const party = payeeKey(p.counterparty_ref?.identifier ?? null) ?? (p.counterparty ? `name:${p.counterparty}` : "");
      const k = `${party}|${inv}`, first = invoices.get(k);
      if (first && first.key !== paymentOf(p)) violations.push(named({ rule: "C8", record_id: p.record_id, detail: `invoice ${inv} was already paid by ${first.record_id}` }));
      else if (!first) invoices.set(k, { key: paymentOf(p), record_id: p.record_id });
    }
  }
  return { ok: violations.length === 0 && misstated.length === 0, violations, misstated, unverified, no_intent: noIntent };
}

// ---- 8.2 period statements (RFC 0003) --------------------------------------------------------------------
// A sealed statement of every record dated in an accounting period: how many there are, the Merkle root over them and
// the totals, chained to the statement of the period before. With it, a verifier can tell a record is missing, or was
// added after the period closed, instead of taking "all the records" on trust.
export const PERIOD_SCHEMA = "luca.period/0.1";
export const PERIOD_RULES = {
  P1: { name: "period_sealed", text: "the period statement is sealed with the company's key" },
  P2: { name: "period_fields", text: "the statement has its core fields, and the period ends on or after the day it starts" },
  P3: { name: "period_records_complete", text: "the records dated in the period are exactly the ones the statement counts: the same number and the same Merkle root" },
  P4: { name: "period_totals", text: "the totals are the sum of the current version of each payment dated in the period" },
  P5: { name: "period_chain", text: "a statement names the statement of the period before by its payload hash" },
  P6: { name: "period_contiguous", text: "each period starts the day after the one before ends: no gap and no overlap" },
  P7: { name: "closed_by_a_closing_key", text: "the statement is sealed by a key the company gave the closing role, which sealed no record dated in the period" },
};

// Who closed each period (rule P7), and whether a closing key sealed anything other than a period statement.
//   keys:       the rows of keys.jsonl
//   statements: [{ payload, seal }] period statements
//   records:    [{ payload, seal }] records, every version
//   others:     [{ what, seal }] anything else sealed in the package (intents, withdrawals, checks, the manifest)
// findings: current statements (those no restatement replaced) not closed by a closing key, or closed by one that also
//           sealed a record dated in the period.
// misused:  anything a closing key sealed other than a period statement; a checker fails the package for each.
export function checkClosing({ keys = [], statements = [], records = [], others = [] } = {}) {
  const map = new Map(keys.map((k) => [k.key_id, k]));
  const role = (id) => keyRoleOf(id, map);
  const by = (seal) => normalizeSeal(seal ?? {}).key_id;
  const findings = [], misused = [];
  for (const r of records) if (role(by(r.seal)) === "closing") misused.push({ key_id: by(r.seal), what: `record ${r.payload?.record_id}` });
  for (const o of others) if (role(by(o.seal)) === "closing") misused.push({ key_id: by(o.seal), what: o.what });
  const name = PERIOD_RULES.P7.name;
  // A statement a restatement replaced is history: P7 applies to the statements no other statement replaces.
  const replaced = new Set(statements.map((e) => e.payload?.supersedes).filter(Boolean));
  for (const e of statements) {
    if (replaced.has(payloadSha256(e.payload ?? {}))) continue;
    const id = by(e.seal), p = e.payload ?? {};
    const here = records.filter((r) => by(r.seal) === id && typeof r.payload?.settled_on === "string" && r.payload.settled_on >= p.from && r.payload.settled_on <= p.to);
    if (role(id) !== "closing") findings.push({ rule: "P7", name, from: p.from, to: p.to, key_id: id, detail: `sealed by key ${id}, which the company did not give the closing role` });
    else if (here.length) findings.push({ rule: "P7", name, from: p.from, to: p.to, key_id: id, detail: `sealed by key ${id}, which also sealed ${here.length} record${here.length === 1 ? "" : "s"} dated in the period` });
  }
  return { ok: !findings.length && !misused.length, findings, misused };
}
// The last line a checker prints about period statements, or null when the package holds none.
export function periodSummary(periods, strict = false) {
  const { statements = 0, findings = [] } = periods ?? {};
  if (!statements) return null;
  if (!findings.length) return `Period statements (RFC 0003, proposed): ${statements === 1 ? "closed" : `all ${statements} closed`} by a closing key`;
  return `Period statements (RFC 0003, proposed): ${findings.length} of ${statements} not closed by a closing key (rule P7)` +
    (strict ? "" : ". Add --consent to exit with 3");
}
const nextDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
export const recordsInPeriod = (payloads, from, to) => payloads.filter((p) => typeof p?.settled_on === "string" && p.settled_on >= from && p.settled_on <= to);

// The totals of a period: the current version of each payment, by currency and direction, sorted.
export function periodTotals(payloads) {
  const t = new Map();
  for (const p of currentVersions(payloads)) {
    const k = `${p.currency}|${p.direction}`, x = t.get(k) ?? { currency: p.currency, direction: p.direction, amount_minor: 0, payments: 0 };
    x.amount_minor += p.amount_minor; x.payments += 1; t.set(k, x);
  }
  return [...t.values()].sort((a, b) => (a.currency + a.direction < b.currency + b.direction ? -1 : 1));
}
const recordsRootOf = (payloads) => recordsRoot(payloads.map((p) => ({ id: p.record_id, payload_sha256: payloadSha256(p) })));

// The statement for a period, from every record payload of the book (those dated outside the period are left out).
// previous is the payload of the statement before, or null for the first.
export function buildPeriod({ entity, from, to, timeZone = "UTC", records, previous = null, closedAt, producer = null, supersedes = null }) {
  const inside = recordsInPeriod(records, from, to);
  return {
    schema: PERIOD_SCHEMA, entity, from, to, time_zone: timeZone, closed_at: closedAt,
    version: supersedes ? supersedes.version + 1 : 1, supersedes: supersedes ? payloadSha256(supersedes) : null,
    records: { count: inside.length, root: recordsRootOf(inside) },
    totals: periodTotals(inside),
    previous: previous ? { sha256: payloadSha256(previous), to: previous.to } : null,
    producer,
  };
}

// Checks one statement against the records at hand (every record payload a verifier has; the ones dated in the
// period are compared). Returns { ok, problems: [{ rule, name, detail }] }.
export function checkPeriod(period, records = []) {
  const problems = [];
  const fail = (rule, detail) => problems.push({ rule, name: PERIOD_RULES[rule].name, detail });
  const p = period ?? {};
  const fieldsOk = p.schema === PERIOD_SCHEMA && isStr(p.entity) && DATE.test(p.from ?? "") && DATE.test(p.to ?? "") && p.from <= p.to
    && typeof p.closed_at === "string" && INSTANT.test(p.closed_at) && isInt(p.records?.count) && /^[0-9a-f]{64}$/.test(p.records?.root ?? "")
    && Array.isArray(p.totals) && (p.previous === null || (/^[0-9a-f]{64}$/.test(p.previous?.sha256 ?? "") && DATE.test(p.previous?.to ?? "")));
  if (!fieldsOk) { fail("P2", "schema, entity, from, to (from on or before to), closed_at, records.count, records.root, totals and previous are required"); return { ok: false, problems }; }
  const inside = recordsInPeriod(records, p.from, p.to);
  const root = recordsRootOf(inside);
  if (inside.length !== p.records.count || root !== p.records.root)
    fail("P3", inside.length !== p.records.count
      ? `the statement counts ${p.records.count} records dated ${p.from} to ${p.to}; ${inside.length} are here`
      : `the same number of records, but not the same records: root ${root}, the statement's ${p.records.root}`);
  const totals = periodTotals(inside);
  if (canonicalize(totals) !== canonicalize(p.totals)) fail("P4", `the records add up to ${JSON.stringify(totals)}; the statement says ${JSON.stringify(p.totals)}`);
  return { ok: problems.length === 0, problems };
}

// Checks a run of statements for one entity (in any order): each names the one before by hash (P5), and the periods
// follow on with no gap or overlap (P6). A statement replaced by a later version (supersedes) is left out of the run;
// a statement may name any version of the statement before, since a later restatement does not change what was closed.
export function checkPeriodChain(periods = []) {
  const problems = [];
  const fail = (rule, detail) => problems.push({ rule, name: PERIOD_RULES[rule].name, detail });
  const replaced = new Set(periods.map((p) => p?.supersedes).filter(Boolean));
  const run = periods.filter((p) => !replaced.has(payloadSha256(p))).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  for (let i = 1; i < run.length; i++) {
    const prev = run[i - 1], cur = run[i];
    if (cur.from !== nextDay(prev.to)) fail("P6", cur.from <= prev.to ? `${cur.from} to ${cur.to} overlaps ${prev.from} to ${prev.to}` : `nothing covers ${nextDay(prev.to)} to the day before ${cur.from}`);
    const versions = periods.filter((p) => p.from === prev.from && p.to === prev.to).map((p) => payloadSha256(p));
    if (!versions.includes(cur.previous?.sha256)) fail("P5", `the statement for ${cur.from} to ${cur.to} does not name the statement for ${prev.from} to ${prev.to}`);
  }
  return { ok: problems.length === 0, problems };
}

// ---- 9. a local package ----------------------------------------------------------------------------------
// The only files a package holds (section 8). A manifest that names anything else is refused, so a package can
// never send a checker outside its own folder.
export const PACKAGE_FILES = ["manifest.json", "keys.jsonl", "intents.jsonl", "cancellations.jsonl", "checks.jsonl", "records.jsonl", "labels.jsonl",
  "buyer-intents.jsonl", "dispute.json", "summary.txt", "period.json", "periods.jsonl"];
export const DISPUTE_SCHEMA = "luca.dispute-pack/0.1";
const isKeyId = (k) => typeof k === "string" && /^ed25519:[0-9a-f]{16}$/.test(k);

// Problems in a set of records as a whole: one record ID with two different contents, or two records of one
// payment with the same version number. Either means two writers sealed different facts (section 6).
export function checkRecordSet(payloads) {
  const problems = [], byId = new Map(), byVersion = new Map(), itemUse = new Map();
  for (const p of payloads) {
    const h = payloadSha256(p);
    const seen = byId.get(p?.record_id);
    if (seen !== undefined && seen !== h) problems.push(`record ${p.record_id} appears twice with different content`);
    byId.set(p?.record_id, h);
    const k = `${paymentOf(p)}|${p?.version}`;
    const name = p?.source?.item !== undefined ? `${p?.source?.id} item ${p.source.item}` : p?.source?.id;
    const other = byVersion.get(k);
    if (other && other.id !== p?.record_id) problems.push(`payment ${name} on ${p?.rail} has two version ${p?.version} records: ${other.id} and ${p?.record_id}`);
    else if (!other) byVersion.set(k, { id: p?.record_id });
    // One reference is either one payment or several named by item, never both: a record without an item beside
    // records with one leaves it unclear which payment it is.
    const base = `${p?.entity}|${p?.rail}|${p?.source?.id}`, u = itemUse.get(base) ?? { with: false, without: false };
    if (p?.source?.item !== undefined) u.with = true; else u.without = true;
    itemUse.set(base, u);
  }
  for (const [base, u] of itemUse) if (u.with && u.without) {
    const [, rail, id] = base.split("|");
    problems.push(`payment ${id} on ${rail} has records with and without source.item, so it is unclear which payment a record without one is`);
  }
  return { ok: problems.length === 0, problems };
}

// A folder (or a map of file name to bytes) holding keys.jsonl, intents.jsonl, records.jsonl and a sealed
// manifest.json, as the SDKs export it. Returns every check made, and ok when all pass.
// A book's own folder holds its private key (key.pem) and no manifest: it is checked as a book, every seal and
// core field, and the answer says to export it before sharing. A package that holds a private key fails.
//
// Whose package it is: without opts.expectedKeys the check shows the package is consistent with the keys it carries,
// and says so (trust: "consistency-only"). With the company's public keys or key IDs, every seal must come from one
// of them, or from a key one of them handed over to (trust: "expected-key"); any other signer fails.
export function verifyPackage(read, opts = {}) {
  const results = [];
  const check = (what, ok, detail = "") => { results.push({ what, ok: Boolean(ok), detail }); return ok; };
  const cache = new Map();
  const get = (name) => {
    if (!cache.has(name)) {
      try { cache.set(name, read(name)); } catch (e) { check(`${name} can be read`, false, String(e?.message ?? e)); cache.set(name, null); }
    }
    return cache.get(name);
  };
  const jsonl = (name) => { const b = get(name); return b ? b.toString("utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)) : []; };
  const holdsKey = Boolean(get("key.pem"));
  const kind = holdsKey && !get("manifest.json") ? "book" : "package";
  if (kind === "book") check("this is a book's own folder: its seals and fields are checked below; it holds the private key, so share an export of it instead", true);
  else if (holdsKey) check("the package holds no private key", false, "key.pem is a private key and must never be shared");
  const keys = new Map(jsonl("keys.jsonl").map((k) => [k.key_id, k]));
  // The company's published keys document (RFC 0008), fetched from its own domain rather than taken from the package:
  // its windows replace whatever the package's own key rows say, and its keys are the expected keys unless others are given.
  const keysDoc = opts.keysDocument ?? null;
  if (keysDoc) {
    const c = checkKeysDocument(keysDoc);
    check("the keys document you gave is well formed (RFC 0008)", c.ok, c.problems.join("; "));
    for (const d of Array.isArray(keysDoc.keys) ? keysDoc.keys : []) {
      const k = keys.get(d?.key_id);
      if (!k) continue;
      const merged = { ...k };
      for (const m of KEY_WINDOW_MEMBERS) { if (d[m] === undefined || d[m] === null) delete merged[m]; else merged[m] = d[m]; }
      keys.set(k.key_id, merged);
    }
  }
  const signers = new Set();
  const sealOk = (payload, seal) => {
    const s = normalizeSeal(seal ?? {});
    signers.add(s.key_id);
    const k = keys.get(s.key_id);
    if (!k) return { ok: false, detail: `key ${s.key_id} is not in keys.jsonl` };
    const v = verifySeal(payload, s, k.public_pem, k.algorithm ?? s.algorithm);
    return { ok: v.ok, detail: v.ok ? "" : !v.algorithm_known ? "the seal names an algorithm this version does not know" : !v.hash_matches ? "the payload's hash is not the sealed hash" : "the signature does not verify with that key" };
  };
  // A key handed over from an earlier one carries the handover, sealed by the earlier key (section 3).
  const goodHandover = new Set();
  for (const k of keys.values()) {
    if (!k.rotation) continue;
    const c = checkKeyHandover(k, keys);
    if (c.ok) goodHandover.add(k.key_id);
    check(`key ${k.key_id} was handed over by key ${k.rotation.payload?.from}, which sealed the handover`, c.ok, c.detail);
  }
  // A key given a role by the company's key carries the grant, sealed by the giving key (RFC 0003).
  const goodGrant = new Set();
  for (const k of keys.values()) {
    if (!k.delegation) continue;
    const c = checkKeyRole(k, keys);
    if (c.ok) goodGrant.add(k.key_id);
    check(`key ${k.key_id} was given the ${k.delegation.payload?.role} role by key ${k.delegation.payload?.from}, which sealed the grant`, c.ok, c.detail);
  }
  const manifestBytes = get("manifest.json");
  if (kind === "package" && check("manifest.json is present", Boolean(manifestBytes))) {
    const m = JSON.parse(manifestBytes.toString("utf8"));
    const s = sealOk(m.package, m.seal);
    check("the manifest is sealed", s.ok, s.detail);
    for (const f of m.package?.files ?? []) {
      if (typeof f?.name !== "string" || !PACKAGE_FILES.includes(f.name) || f.name === "manifest.json") {
        check("the manifest names only the package's own files", false, `${JSON.stringify(f?.name)} is not one of ${PACKAGE_FILES.slice(1).join(", ")}`);
        continue;
      }
      const b = get(f.name);
      check(`${f.name} is the file the manifest names`, Boolean(b) && sha256Hex(b) === f.sha256, b ? "its SHA-256 differs" : "missing");
    }
  }
  const intents = jsonl("intents.jsonl"), records = jsonl("records.jsonl");
  const intentById = new Map();
  for (const i of intents) {
    const s = sealOk(i.payload, i.seal);
    check(`intent ${i.payload?.intent_id} is sealed`, s.ok, s.detail);
    const c = checkIntent(i.payload);
    check(`intent ${i.payload?.intent_id} has the core fields`, c.ok, c.problems.join("; "));
    intentById.set(i.payload?.intent_id, i);
  }
  for (const name of ["cancellations.jsonl", "checks.jsonl"])
    for (const row of jsonl(name)) {
      const s = sealOk(row.payload, row.seal);
      check(`${name === "checks.jsonl" ? "pre-payment check" : "withdrawal of intent"} ${row.payload?.id ?? row.payload?.intent_id} is sealed`, s.ok, s.detail);
    }
  const recById = new Map(records.map((r) => [r.payload?.record_id, r]));
  for (const r of records) {
    const p = r.payload ?? {};
    const s = sealOk(p, r.seal);
    check(`record ${p.record_id} is sealed`, s.ok, s.detail);
    const c = checkRecord(p);
    check(`record ${p.record_id} has the core fields`, c.ok, c.problems.join("; "));
    if (p.supersedes) check(`record ${p.record_id} replaces a version in the package`, recById.has(p.supersedes), p.supersedes);
    if (p.intent?.intent_id) {
      const i = intentById.get(p.intent.intent_id);
      check(`record ${p.record_id}: its intent is in the package`, Boolean(i), p.intent.intent_id);
      if (i) check(`record ${p.record_id}: it names the intent's sealed hash`, normalizeSeal(i.seal).payload_sha256 === p.intent.payload_sha256);
      const b = p.consent?.binding;
      if (i && b?.nonce) {
        const expected = intentNonce(normalizeSeal(i.seal).payload_sha256, Number.isInteger(b.seq) ? b.seq : 0);
        check(`record ${p.record_id}: bound only when the nonce is the intent's fingerprint (rule B1)`, (b.status === "bound") === (b.nonce.toLowerCase() === expected), `expected ${expected}`);
      }
    }
  }
  // RFC 0009 (proposed): a record claims no firmer settlement grade than its facts show (rule G1).
  for (const r of records) {
    const g = checkSettlementGrade(r.payload);
    if (g.stated) check(`record ${r.payload?.record_id} claims only the settlement grade its facts show (rule G1)`, g.ok, g.problems.join("; "));
  }
  if (opts.minGrade !== undefined && opts.minGrade !== null && !SETTLEMENT_GRADES.includes(opts.minGrade)) throw new Error(`minGrade is one of ${SETTLEMENT_GRADES.join(", ")}`);
  const set = checkRecordSet(records.map((r) => r.payload ?? {}));
  check("no record ID holds two different records, and no payment has two records of one version", set.ok, set.problems.join("; "));

  // RFC 0002: the consent rules, worked out from the sealed intents, withdrawals and records. A record that claims more
  // than its facts show fails the package (M1; B1 is checked above). A payment that breaks a rule is reported in
  // consent: the package can be intact and still show a payment made outside its intent.
  const consent = checkConsent({ intents: intents.map((i) => i.payload ?? {}), withdrawals: jsonl("cancellations.jsonl").map((w) => w.payload ?? {}),
    records: records.map((r) => r.payload ?? {}) });
  const claims = consent.misstated.filter((m) => m.rule === "M1");
  for (const m of claims) check(`record ${m.record_id} claims only what its facts show (rule M1)`, false, m.detail);
  if (!claims.length && records.some((r) => r.payload?.consent)) check("every record's consent claims match the facts (rule M1)", true);

  // RFC 0003: sealed statements of accounting periods. period.json is the statement for the period this package
  // covers, and its records must be exactly those dated in it. periods.jsonl holds the statements before it (or, in an
  // export of a whole book, every statement, each checked against the book's records).
  const periodBytes = get("period.json");
  const current = periodBytes ? JSON.parse(periodBytes.toString("utf8")) : null;
  const statements = jsonl("periods.jsonl");
  for (const e of [...statements, ...(current ? [{ payload: current.period, seal: current.seal }] : [])]) {
    const es = sealOk(e.payload ?? {}, e.seal);
    check(`the statement for ${e.payload?.from} to ${e.payload?.to} is sealed (rule P1)`, es.ok, es.detail);
  }
  const recordPayloads = records.map((r) => r.payload ?? {});
  const wholeBook = !current && !JSON.parse(manifestBytes?.toString("utf8") ?? "{}")?.package?.part;
  const replacedStatements = new Set(statements.map((e) => e.payload?.supersedes).filter(Boolean));
  const toCheck = current ? [current.period ?? {}] : wholeBook ? statements.map((e) => e.payload ?? {}).filter((p) => !replacedStatements.has(payloadSha256(p))) : [];
  for (const pp of toCheck) {
    const c = checkPeriod(pp, recordPayloads);
    if (c.ok) check(`period ${pp.from} to ${pp.to}: every record dated in it is here, and only those, and the totals add up (rules P2 to P4)`, true);
    for (const x of c.problems) check(`period ${pp.from} to ${pp.to}: rule ${x.rule}, ${x.name}`, false, x.detail);
  }
  const all = [...statements.map((e) => e.payload ?? {}), ...(current ? [current.period ?? {}] : [])];
  if (all.length > 1) {
    const ch = checkPeriodChain(all);
    if (ch.ok) check("each period statement names the one before, with no gap or overlap (rules P5 and P6)", true);
    for (const x of ch.problems) check(`period statements: rule ${x.rule}, ${x.name}`, false, x.detail);
  }
  if (current?.period?.previous && !statements.some((e) => payloadSha256(e.payload ?? {}) === current.period.previous.sha256))
    check("the statement before this period is in periods.jsonl (rule P5)", false, `previous ${current.period.previous.sha256}`);
  // Who closed each period (rule P7). A closing key seals period statements and nothing else; anything else it sealed
  // fails the package. A statement sealed by another key is reported, as a broken consent rule is: the book may hold it.
  const allStatements = [...statements, ...(current ? [{ payload: current.period, seal: current.seal }] : [])];
  const manifestRow = manifestBytes ? JSON.parse(manifestBytes.toString("utf8")) : null;
  const closing = checkClosing({ keys: [...keys.values()], statements: allStatements, records,
    others: [...intents.map((i) => ({ what: `intent ${i.payload?.intent_id}`, seal: i.seal })),
      ...jsonl("cancellations.jsonl").map((w) => ({ what: `withdrawal of intent ${w.payload?.intent_id}`, seal: w.seal })),
      ...jsonl("checks.jsonl").map((c) => ({ what: `pre-payment check ${c.payload?.id}`, seal: c.seal })),
      ...(manifestRow?.seal ? [{ what: "the manifest", seal: manifestRow.seal }] : [])] });
  for (const m of closing.misused) check(`${m.what} is sealed by a key whose role lets it seal records (rule P7)`, false, `sealed by closing key ${m.key_id}, which seals only period statements`);
  const closingKeys = (opts.closingKeys ?? []).map((k) => isKeyId(k) ? k : keyIdFor(k));
  // With finance's key in hand, every statement in force must be sealed by it; one a restatement replaced is history.
  const replacedAll = new Set(allStatements.map((e) => e.payload?.supersedes).filter(Boolean));
  if (closingKeys.length)
    for (const e of allStatements.filter((x) => !replacedAll.has(payloadSha256(x.payload ?? {})))) {
      const id = normalizeSeal(e.seal ?? {}).key_id;
      check(`the statement for ${e.payload?.from} to ${e.payload?.to} is sealed by the closing key you gave`, closingKeys.includes(id), `sealed by ${id}`);
    }

  // A merchant's records may name the buyer's own sealed intent (section 8.1). Each is sealed with the buyer's key,
  // which travels beside it, and is checked with that key alone; the buyer's keys never count as the company's.
  const buyerByHash = new Map(), buyerSigners = new Set();
  for (const b of jsonl("buyer-intents.jsonl")) {
    const s = normalizeSeal(b?.intent?.seal ?? {}), k = b?.key ?? {}, id = b?.intent?.payload?.intent_id;
    let keyOk = false;
    try { keyOk = isKeyId(k.key_id) && keyIdFor(k.public_pem) === k.key_id && s.key_id === k.key_id; } catch {}
    const v = keyOk ? verifySeal(b.intent.payload, s, k.public_pem, k.algorithm ?? s.algorithm) : null;
    check(`the buyer's intent ${id} is sealed by the buyer's key ${k.key_id}`, Boolean(v?.ok),
      !keyOk ? "the key beside it is not the key that sealed it" : v.ok ? "" : !v.algorithm_known ? "the seal names an algorithm this version does not know" : !v.hash_matches ? "the payload's hash is not the sealed hash" : "the signature does not verify with that key");
    const c = checkIntent(b?.intent?.payload);
    check(`the buyer's intent ${id} has the core fields`, c.ok, c.problems.join("; "));
    if (s.key_id) buyerSigners.add(s.key_id);
    buyerByHash.set(s.payload_sha256, b);
  }
  for (const r of records) {
    const bi = r.payload?.buyer_intent;
    if (!bi) continue;
    const b = buyerByHash.get(bi.payload_sha256);
    check(`record ${r.payload.record_id}: the buyer's intent it names is in the package`, Boolean(b) && b.intent.payload.intent_id === bi.intent_id && b.key.key_id === bi.key_id,
      `${bi.intent_id} (${bi.payload_sha256})`);
  }
  const expectedBuyer = (opts.buyerKeys ?? []).map((k) => isKeyId(k) ? k : keyIdFor(k));
  if (expectedBuyer.length)
    check(`every buyer's intent is sealed by an expected buyer key ${expectedBuyer.join(" or ")}`, [...buyerSigners].every((id) => expectedBuyer.includes(id)),
      [...buyerSigners].filter((id) => !expectedBuyer.includes(id)).join(", "));

  // RFC 0008 (proposed): key windows and time anchors. A key's window is its not_before, its retired_at (or the time
  // of a good handover from it, whichever is earlier) and its revoked_at. Each sealed payload's time is its own stated
  // time, or the time of an anchor verified under a time-stamp authority certificate the checker gave. A seal whose
  // time falls outside its key's window carries no weight; it is reported, as a broken consent rule is, since a book
  // may truthfully hold records sealed before a key was revoked. An anchor that does not bind its payload fails.
  const tsaCerts = opts.tsaCerts ?? [];
  const retiredBy = new Map();
  for (const id of goodHandover) {
    const h = keys.get(id).rotation.payload, was = retiredBy.get(h.from);
    if (typeof h.at === "string" && (!was || Date.parse(h.at) < Date.parse(was))) retiredBy.set(h.from, h.at);
  }
  for (const k of keys.values()) {
    if (!hasKeyWindow(k) && k.revocation_reason === undefined && k.jwk === undefined) continue;
    const c = checkKeyWindow(k);
    check(`key ${k.key_id}: its window and JWK are well formed (RFC 0008)`, c.ok, c.problems.join("; "));
  }
  const manifestSealed = manifestBytes ? JSON.parse(manifestBytes.toString("utf8")) : null;
  const disputeSealed = get("dispute.json") ? JSON.parse(get("dispute.json").toString("utf8")) : null;
  const sealedItems = [
    ...intents.map((i) => ({ what: `intent ${i.payload?.intent_id}`, payload: i.payload, seal: i.seal, anchor: i.anchor })),
    ...jsonl("cancellations.jsonl").map((w) => ({ what: `withdrawal of intent ${w.payload?.intent_id}`, payload: w.payload, seal: w.seal, anchor: w.anchor })),
    ...jsonl("checks.jsonl").map((c) => ({ what: `pre-payment check ${c.payload?.id}`, payload: c.payload, seal: c.seal, anchor: c.anchor })),
    ...records.map((r) => ({ what: `record ${r.payload?.record_id}`, payload: r.payload, seal: r.seal, anchor: r.anchor })),
    ...statements.map((e) => ({ what: `the statement for ${e.payload?.from} to ${e.payload?.to}`, payload: e.payload, seal: e.seal, anchor: e.anchor })),
    ...(current ? [{ what: `the statement for ${current.period?.from} to ${current.period?.to}`, payload: current.period, seal: current.seal, anchor: current.anchor }] : []),
    ...(manifestSealed?.seal ? [{ what: "the manifest", payload: manifestSealed.package, seal: manifestSealed.seal, anchor: manifestSealed.anchor }] : []),
    ...(disputeSealed?.seal ? [{ what: "dispute.json", payload: disputeSealed.dispute, seal: disputeSealed.seal, anchor: disputeSealed.anchor }] : []),
  ];
  const windowFindings = [], anchors = [];
  for (const it of sealedItems) {
    const s = normalizeSeal(it.seal ?? {}), k = keys.get(s.key_id);
    let a = { anchor: "absent" };
    if (it.anchor !== undefined) {
      let h = null;
      try { h = payloadSha256(it.payload ?? {}); } catch {}
      a = checkTimeAnchor(it.anchor, h, tsaCerts);
      anchors.push({ what: it.what, key_id: s.key_id, ...a });
      if (a.anchor === "binding_failed") check(`${it.what}: its anchor is a time-stamp token over its payload hash (RFC 0008)`, false, a.detail);
    }
    if (!k || (!hasKeyWindow(k) && !retiredBy.has(k.key_id))) continue;
    const w = sealWeight({ key: k, time: payloadTimeOf(it.payload), anchor: a, retiredBy: retiredBy.get(k.key_id) ?? null });
    if (!w.weight) windowFindings.push({ what: it.what, key_id: k.key_id, basis: w.basis, time: w.time, anchor: a.anchor, detail: w.detail });
  }

  // A dispute package: its sealed statement names records in the package, and its summary is the text it hashed.
  const disputeBytes = get("dispute.json");
  if (disputeBytes) {
    const d = JSON.parse(disputeBytes.toString("utf8"));
    const s = sealOk(d.dispute, d.seal);
    check("dispute.json is sealed", s.ok, s.detail);
    check("dispute.json is a dispute package statement", d.dispute?.schema === DISPUTE_SCHEMA, d.dispute?.schema);
    for (const id of d.dispute?.records ?? []) check(`dispute.json: record ${id} is in the package`, recById.has(id));
    const summary = get("summary.txt");
    check("summary.txt is the summary dispute.json was sealed with", Boolean(summary) && sha256Hex(summary) === d.dispute?.summary_sha256, summary ? "its SHA-256 differs" : "missing");
  }

  // Whose package it is.
  const expected = ((opts.expectedKeys ?? []).length ? opts.expectedKeys : keysDoc && Array.isArray(keysDoc.keys) ? keysDoc.keys.map((k) => k?.key_id).filter(isKeyId) : [])
    .map((k) => isKeyId(k) ? k : keyIdFor(k));
  let trust = "consistency-only";
  if (expected.length) {
    const trusted = new Set(expected);
    for (let grew = true; grew;) {
      grew = false;
      for (const id of goodHandover) if (!trusted.has(id) && trusted.has(keys.get(id).rotation.payload.from)) { trusted.add(id); grew = true; }
      for (const id of goodGrant) if (!trusted.has(id) && trusted.has(keys.get(id).delegation.payload.from)) { trusted.add(id); grew = true; }
    }
    const strangers = [...signers].filter((id) => !trusted.has(id));
    trust = check(`every seal is by the company's expected key ${expected.join(" or ")}, or a key it handed over to`, strangers.length === 0,
      strangers.length ? `sealed by ${strangers.join(", ")}, which the expected key did not hand over to` : "") ? "expected-key" : "untrusted";
  }
  const ok = results.every((r) => r.ok);
  return { kind, ok, trust, signers: [...signers], expected_keys: expected, buyer_signers: [...buyerSigners],
    passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results,
    consent: { ok: consent.violations.length === 0, violations: consent.violations, unverified: consent.unverified, no_intent: consent.no_intent },
    periods: { statements: allStatements.filter((x) => !replacedAll.has(payloadSha256(x.payload ?? {}))).length, findings: closing.findings },
    key_windows: { findings: windowFindings, anchors, tsa_certs: tsaCerts.length },
    settlement: settlementSummary(currentVersions(records.map((r) => r.payload ?? {})), opts.minGrade ?? null) };
}
