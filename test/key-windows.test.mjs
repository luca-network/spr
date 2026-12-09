// RFC 0008 (open for comment): key windows and time anchors. The proposed vectors, a package checked against the
// company's published keys document, and a package whose intent carries an RFC 3161 anchor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as L from "../packages/spr/index.mjs";
import { runVectors, ed25519FromSeed } from "../packages/spr/vectors/run.mjs";

const { SprBook } = await import("@luca-network/spr-sdk");
const VERIFY = fileURLToPath(new URL("../packages/spr/bin/spr-verify.mjs", import.meta.url));
const proposed = JSON.parse(readFileSync(new URL("../packages/spr/vectors/proposed.json", import.meta.url), "utf8"));
const readDir = (dir) => (n) => existsSync(join(dir, n)) ? readFileSync(join(dir, n)) : null;
const clock = (start) => { let t = Date.parse(start); const now = () => new Date(t); now.set = (s) => { t = Date.parse(s); }; return now; };
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

test("the library gives the answers in RFC 0008's vectors, and every anchor outcome has a case", () => {
  const out = runVectors({ ...proposed, consent_cases: [], period_cases: [], period_chains: [], closing_cases: [] });
  assert.equal(out.failed, 0, out.results.filter((r) => !r.ok).map((r) => `${r.what}: ${r.detail}`).join("\n"));
  assert.deepEqual(new Set(proposed.key_window_cases.map((c) => c.anchor)), new Set(L.ANCHOR_OUTCOMES));
  assert.ok(proposed.key_window_cases.some((c) => c.weight) && proposed.key_window_cases.some((c) => !c.weight));
});

test("a book publishes its keys, and a key handed over from is retired at the handover", () => {
  const dir = tmp("spr-kw-");
  try {
    const now = clock("2026-11-01T10:00:00Z");
    const book = new SprBook({ dir, agentId: "agt_research", entity: "Example Co", now });
    const first = book.keyId;
    now.set("2026-11-05T10:00:00Z");
    const { at } = book.rotateKey({ reason: "scheduled" });
    const doc = book.keysDocument();
    assert.equal(doc.schema, L.KEYS_DOCUMENT_SCHEMA);
    assert.deepEqual(L.checkKeysDocument(doc), { ok: true, problems: [] });
    assert.equal(doc.keys.find((k) => k.key_id === first).retired_at, at);
    assert.equal(doc.keys.find((k) => k.key_id === book.keyId).retired_at, undefined);
    for (const k of doc.keys) assert.deepEqual(k.jwk, L.keyJwkOf(k.public_pem));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("with the company's keys document, records sealed under a revoked key carry no weight, and the checker says so", () => {
  const dir = tmp("spr-kw-"), out = tmp("spr-kw-out-"), docDir = tmp("spr-kw-doc-");
  try {
    const now = clock("2026-11-02T10:00:00Z");
    const book = new SprBook({ dir, agentId: "agt_research", entity: "Example Co", now });
    const i = book.declare({ purpose: "Market data", max_amount_minor: 30000, currency: "USDC", payee_id: "wallet:0xabc0000000000000000000000000000000000001" });
    now.set("2026-11-02T10:05:00Z");
    const rec = book.seal({ rail: "x402", source_id: "0xaa01", amount_minor: 20000, currency: "USDC", intent_id: i.intent_id, counterparty_id: "wallet:0xabc0000000000000000000000000000000000001" });
    book.exportPackage(out, { overwrite: true });
    // Without a keys document nothing changes: the package's own key rows carry no window.
    const plain = L.verifyPackage(readDir(out));
    assert.equal(plain.ok, true);
    assert.deepEqual(plain.key_windows.findings, []);
    // The company says, on its own domain, that the key was compromised on 1 November.
    const doc = book.keysDocument();
    doc.keys[0] = { ...doc.keys[0], revoked_at: "2026-11-01T00:00:00Z", revocation_reason: "key_compromise" };
    const v = L.verifyPackage(readDir(out), { keysDocument: doc });
    assert.equal(v.ok, true, v.results.filter((r) => !r.ok).map((r) => `${r.what}: ${r.detail}`).join("\n"));
    assert.equal(v.trust, "expected-key");
    assert.deepEqual(v.key_windows.findings.map((f) => f.what).sort(), ["intent " + i.intent_id, "record " + rec.record_id, "the manifest"].sort());
    const docFile = join(docDir, "spr-keys.json");
    writeFileSync(docFile, JSON.stringify(doc));
    const listed = spawnSync(process.execPath, [VERIFY, out, "--keys-document", docFile], { encoding: "utf8" });
    assert.equal(listed.status, 0, listed.stdout + listed.stderr);
    assert.match(listed.stdout, /NO WEIGHT/);
    assert.match(listed.stdout, /Key windows \(RFC 0008, proposed\): 3 seals with no weight\. Add --key-windows/);
    const strict = spawnSync(process.execPath, [VERIFY, out, "--keys-document", docFile, "--key-windows"], { encoding: "utf8" });
    assert.equal(strict.status, 3, strict.stdout + strict.stderr);
    // A keys document whose JWK is of another key is refused.
    const bad = { ...doc, keys: [{ ...doc.keys[0], jwk: proposed.key_window_keys.current.jwk }] };
    assert.equal(L.verifyPackage(readDir(out), { keysDocument: bad }).ok, false);
  } finally { for (const d of [dir, out, docDir]) rmSync(d, { recursive: true, force: true }); }
});

// A package whose one intent is sealed by the revoked key of the vectors and carries an anchor; its manifest is sealed
// by the current key. Both keys come from the vectors' published seeds: test keys only.
function anchoredPackage(dir, caseName) {
  const c = proposed.key_window_cases.find((x) => x.name === caseName);
  const keys = proposed.key_window_keys, current = ed25519FromSeed("01".repeat(32));
  const files = {
    "keys.jsonl": [keys.current, keys.revoked].map((k) => JSON.stringify(k) + "\n").join(""),
    "intents.jsonl": JSON.stringify(c.sealed) + "\n",
  };
  for (const [n, t] of Object.entries(files)) writeFileSync(join(dir, n), t);
  const pkg = { schema: "luca.local-package/0.1", entity: "example-buyer.test", generated_at: "2026-12-01T00:00:00Z", format: L.SPEC_VERSION,
    files: Object.entries(files).map(([name, t]) => ({ name, sha256: L.sha256Hex(Buffer.from(t, "utf8")) })) };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ package: pkg, seal: L.sealWith(pkg, current) }));
  return c;
}

test("an anchor proves a time only under the certificate you give", () => {
  const dir = tmp("spr-kw-anchor-"), certs = tmp("spr-kw-certs-");
  try {
    const c = anchoredPackage(dir, "a revoked key, anchored before revoked_at");
    const id = c.sealed.payload.intent_id;
    writeFileSync(join(certs, "test.crt"), proposed.tsa_certs.test);
    writeFileSync(join(certs, "other.crt"), proposed.tsa_certs.other);
    const trusted = L.verifyPackage(readDir(dir), { tsaCerts: [proposed.tsa_certs.test] });
    assert.equal(trusted.ok, true, trusted.results.filter((r) => !r.ok).map((r) => `${r.what}: ${r.detail}`).join("\n"));
    assert.deepEqual(trusted.key_windows.findings, []);
    assert.equal(trusted.key_windows.anchors[0].anchor, "verified");
    for (const [args, outcome] of [[[], "tsa_not_checked"], [["--tsa-cert", join(certs, "other.crt")], "tsa_invalid"]]) {
      const r = spawnSync(process.execPath, [VERIFY, dir, "--key-windows", "--json", ...args], { encoding: "utf8" });
      assert.equal(r.status, 3, r.stdout + r.stderr);
      const j = JSON.parse(r.stdout);
      assert.equal(j.key_windows.anchors[0].anchor, outcome);
      assert.deepEqual(j.key_windows.findings.map((f) => f.what), [`intent ${id}`]);
    }
    const ok = spawnSync(process.execPath, [VERIFY, dir, "--key-windows", "--tsa-cert", join(certs, "test.crt")], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /ANCHOR {5}intent .*: verified 2026-11-12T18:00:00Z/);
  } finally { for (const d of [dir, certs]) rmSync(d, { recursive: true, force: true }); }
});

test("an anchor that does not bind its payload fails the package", () => {
  const dir = tmp("spr-kw-bad-");
  try {
    anchoredPackage(dir, "an anchor attached to a payload it does not bind");
    const v = L.verifyPackage(readDir(dir), { tsaCerts: [proposed.tsa_certs.test] });
    assert.equal(v.ok, false);
    assert.ok(v.results.some((r) => !r.ok && /its anchor is a time-stamp token over its payload hash/.test(r.what)));
    assert.equal(spawnSync(process.execPath, [VERIFY, dir], { encoding: "utf8" }).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
