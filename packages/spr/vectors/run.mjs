// Runs the test vectors against this library. Another implementation conforms when it gives the same
// answers; this file is also a worked example of what each vector asks.
import { createPrivateKey, createPublicKey } from "node:crypto";
import * as L from "../index.mjs";

// An Ed25519 private key from its 32-byte seed (RFC 8032), wrapped as PKCS#8.
export const ed25519FromSeed = (seedHex) =>
  createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });

export function runVectors(v) {
  const results = [];
  const check = (what, ok, detail = "") => results.push({ what, ok: Boolean(ok), detail });
  const same = (what, got, want) => check(what, got === want, `got ${got}, want ${want}`);

  const keys = {};
  for (const [name, k] of Object.entries(v.keys)) {
    const priv = ed25519FromSeed(k.seed_hex);
    keys[name] = { priv, pub: createPublicKey(priv) };
    same(`key ${name}: public key from the seed`, createPublicKey(priv).export({ format: "jwk" }).x, Buffer.from(k.public_hex, "hex").toString("base64url"));
    same(`key ${name}: key ID`, L.keyIdFor(createPublicKey(priv)), k.key_id);
  }
  for (const c of v.canonical) {
    same(`canonical: ${c.name}`, L.canonicalize(c.input), c.canonical);
    same(`canonical: ${c.name}, SHA-256`, L.sha256Hex(c.canonical), c.sha256);
  }
  for (const c of v.canonical_rejects) {
    let threw = false;
    try { L.canonicalize(JSON.parse(c.input_json)); } catch { threw = true; }
    check(`canonical rejects: ${c.name}`, threw, "it was accepted");
  }
  for (const s of v.seals) {
    const k = keys[s.key];
    const made = L.sealWith(s.payload, k.priv, { algorithm: s.algorithm });
    same(`seal ${s.name}: payload hash`, made.payload_sha256, s.seal.payload_sha256);
    same(`seal ${s.name}: signature (Ed25519 is deterministic)`, made.signature, s.seal.signature);
    check(`seal ${s.name}: verifies`, L.verifySeal(s.payload, s.seal, k.pub).ok);
    check(`seal ${s.name}: a changed payload fails`, !L.verifySeal(s.tampered, s.seal, k.pub).ok);
  }
  for (const u of v.unknown_algorithms ?? []) {
    const r = L.verifySeal(u.payload, u.seal, keys[u.key].pub, u.registered_algorithm ?? undefined);
    check(`unknown algorithm: ${u.name}: verifies only when it should`, r.ok === u.verifies, `got ${r.ok}, want ${u.verifies}`);
    same(`unknown algorithm: ${u.name}: algorithm known`, r.algorithm_known, u.algorithm_known);
  }
  for (const m of v.merkle) {
    same(`merkle ${m.name}: root`, L.merkleRoot(m.leaves), m.root);
    for (const p of m.paths) {
      check(`merkle ${m.name}: path of leaf ${p.index}`, JSON.stringify(L.merklePath(m.leaves, p.index)) === JSON.stringify(p.path), JSON.stringify(L.merklePath(m.leaves, p.index)));
      same(`merkle ${m.name}: leaf ${p.index} reaches the root`, L.rootFromPath(m.leaves[p.index], p.path), m.root);
    }
  }
  for (const r of v.records_root) same(`records root: ${r.name}`, L.recordsRoot(r.records), r.root);
  for (const n of v.intent_nonce) same(`intent nonce: ${n.name}`, L.intentNonce(n.intent_payload_sha256, n.seq), n.nonce);
  for (const t of v.jwk_thumbprints) same(`JWK thumbprint: ${t.name}`, L.jwkThumbprint(t.jwk), t.thumbprint);
  for (const l of v.labels) {
    same(`label ${l.name}: shared SHA-256`, L.labelSharedSha256(l.shared), l.shared_sha256);
    same(`label ${l.name}: what is signed`, L.labelSigningInput(l.label_id, l.shared_sha256), l.signing_input);
    for (const s of l.signatures) {
      check(`label ${l.name}: ${s.alg} signature verifies`, L.verifyLabelSignature(s.jwk, l.label_id, l.shared_sha256, s.signature));
      check(`label ${l.name}: ${s.alg} signature fails on another digest`, !L.verifyLabelSignature(s.jwk, l.label_id, "0".repeat(64), s.signature));
      if (s.key && keys[s.key]) same(`label ${l.name}: ${s.alg} signature (deterministic)`, L.signLabel(keys[s.key].priv, l.label_id, l.shared_sha256), s.signature);
    }
  }
  for (const r of v.records) {
    const c = L.checkRecord(r.payload);
    check(`record core fields: ${r.name}`, c.ok === r.ok, c.problems.join("; ") || "it passed");
  }
  for (const r of v.intents) {
    const c = L.checkIntent(r.payload);
    check(`intent core fields: ${r.name}`, c.ok === r.ok, c.problems.join("; ") || "it passed");
  }
  for (const r of v.record_sets ?? []) {
    const c = L.checkRecordSet(r.records);
    check(`record set: ${r.name}`, c.ok === r.ok, c.problems.join("; ") || "it passed");
  }
  for (const c of v.settlement_networks ?? []) {
    const g = L.checkSettlementNetwork(c.record);
    check(`settlement network: ${c.name}`, g.ok === c.ok && g.network === c.network, g.problems.join("; ") || "it passed");
  }
  for (const k of v.key_handovers ?? []) {
    const c = L.checkKeyHandover(k.key, new Map(k.keys.map((x) => [x.key_id, x])));
    check(`key handover: ${k.name}`, c.ok === k.ok, c.detail || "it passed");
  }
  // Consent rules (section 5.1): the same violations, misstatements and unverified rules, by rule ID.
  const ids = (xs) => xs.map((x) => `${x.rule}:${x.record_id ?? x.intent_id}`).sort().join(" ");
  for (const c of v.consent_cases ?? []) {
    const r = L.checkConsent({ intents: c.intents, withdrawals: c.withdrawals ?? [], records: c.records });
    same(`consent: ${c.name}: rules broken`, ids(r.violations), ids(c.violations));
    same(`consent: ${c.name}: claims beyond the facts`, ids(r.misstated), ids(c.misstated));
    same(`consent: ${c.name}: rules the facts cannot settle`, ids(r.unverified), ids(c.unverified));
    if (c.no_intent) same(`consent: ${c.name}: outflows with no intent`, [...r.no_intent].sort().join(" "), [...c.no_intent].sort().join(" "));
  }
  // Period statements (section 8.2): the same problems, by rule ID; a statement built from the records is the same.
  for (const c of v.period_cases ?? []) {
    const r = L.checkPeriod(c.period, c.records);
    same(`period: ${c.name}`, r.problems.map((x) => x.rule).sort().join(" "), [...c.problems].sort().join(" "));
  }
  for (const c of v.period_chains ?? []) {
    const r = L.checkPeriodChain(c.periods);
    same(`period chain: ${c.name}`, r.problems.map((x) => x.rule).sort().join(" "), [...c.problems].sort().join(" "));
  }
  // Who closed each period (rule P7): the periods not closed by a closing key, and anything else a closing key sealed.
  for (const c of v.closing_cases ?? []) {
    const r = L.checkClosing({ keys: c.keys, statements: c.statements, records: c.records, others: c.others ?? [] });
    same(`closing: ${c.name}: periods not closed by a closing key`, r.findings.map((x) => `${x.from}..${x.to}`).sort().join(" "), [...c.findings].sort().join(" "));
    same(`closing: ${c.name}: sealed by a closing key, other than a statement`, r.misused.map((x) => x.what).sort().join(" "), [...c.misused].sort().join(" "));
  }
  // RFC 0008 (proposed): key windows and time anchors. Each case names the key that sealed it, and the certificate the
  // checker chose ("test", "other", or none).
  for (const k of v.key_window_rows ?? []) {
    const c = L.checkKeyWindow(k.row);
    check(`key window row: ${k.name}`, c.ok === k.ok, c.problems.join("; ") || "it passed");
  }
  for (const c of v.key_window_cases ?? []) {
    const key = v.key_window_keys[c.key];
    const s = L.verifySeal(c.sealed.payload, c.sealed.seal, key.public_pem, key.algorithm);
    check(`key window: ${c.name}: the seal is good`, s.ok);
    const a = L.checkTimeAnchor(c.sealed.anchor, L.payloadSha256(c.sealed.payload), c.tsa_cert ? [v.tsa_certs[c.tsa_cert]] : []);
    same(`key window: ${c.name}: anchor`, a.anchor, c.anchor);
    same(`key window: ${c.name}: anchored time`, a.anchor_time ?? null, c.anchor_time);
    const w = L.sealWeight({ key, time: L.payloadTimeOf(c.sealed.payload), anchor: a });
    same(`key window: ${c.name}: carries weight`, w.weight, c.weight);
    same(`key window: ${c.name}: on what`, w.basis, c.basis);
  }
  // RFC 0009 (proposed): settlement grade.
  for (const c of v.settlement_grade_cases ?? []) {
    const g = L.checkSettlementGrade(c.record);
    check(`settlement grade: ${c.name}`, g.grade === c.grade && g.ok === c.ok, `got ${g.grade} (${g.ok ? "ok" : g.problems.join("; ")})`);
  }
  return { spec: v.spec, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}
