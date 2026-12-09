// RFC 0009 (open for comment): settlement grade. The proposed vectors, a book that writes the grade its evidence
// supports, the checker's --min-grade, and a record that claims more than its facts show.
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
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

test("the library gives the answers in RFC 0009's vectors, and the cases that must fail do", () => {
  const out = runVectors({ ...proposed, consent_cases: [], period_cases: [], period_chains: [], closing_cases: [], key_window_rows: [], key_window_cases: [] });
  assert.equal(out.failed, 0, out.results.filter((r) => !r.ok).map((r) => `${r.what}: ${r.detail}`).join("\n"));
  assert.ok(proposed.settlement_grade_cases.filter((c) => !c.ok).length >= 5);
  assert.deepEqual(new Set(proposed.settlement_grade_cases.filter((c) => c.ok).map((c) => c.grade)), new Set(L.SETTLEMENT_GRADES));
});

test("a book writes the grade its evidence supports, and --min-grade lists what is below it", () => {
  const dir = tmp("spr-grade-"), out = tmp("spr-grade-out-");
  try {
    const book = new SprBook({ dir, agentId: "agt_ops", entity: "Example Co" });
    const tx = "0x" + "ef".repeat(32);
    book.seal({ rail: "x402", source_id: tx, amount_minor: 10000, currency: "USDC", evidence_type: "onchain", network: "base", counterparty: "Data Co" });
    book.seal({ rail: "stripe", source_id: "pi_g_1", amount_minor: 2500, currency: "USD", counterparty: "Tools Inc", confirmed_by: "stripe" });
    const alone = book.seal({ rail: "stripe", source_id: "pi_g_2", amount_minor: 1800, currency: "USD", counterparty: "Tools Inc" });
    book.exportPackage(out, { overwrite: true });
    const v = L.verifyPackage(readDir(out), { minGrade: "rail_confirmed" });
    assert.equal(v.ok, true, v.results.filter((r) => !r.ok).map((r) => `${r.what}: ${r.detail}`).join("\n"));
    assert.deepEqual(v.settlement.counts, { self_reported: 1, rail_confirmed: 1, rail_anchored: 1 });
    assert.deepEqual(v.settlement.below.map((x) => x.record_id), [alone.record_id]);
    const plain = spawnSync(process.execPath, [VERIFY, out], { encoding: "utf8" });
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /Settlement grades \(RFC 0009, proposed\): 1 rail-anchored, 1 rail-confirmed, 1 self-reported\./);
    const strict = spawnSync(process.execPath, [VERIFY, out, "--min-grade", "rail_confirmed"], { encoding: "utf8" });
    assert.equal(strict.status, 3, strict.stdout + strict.stderr);
    assert.match(strict.stdout, /BELOW GRADE {2}record .*: self_reported, below rail_confirmed/);
    assert.equal(spawnSync(process.execPath, [VERIFY, out, "--min-grade", "posted"], { encoding: "utf8" }).status, 2);
  } finally { for (const d of [dir, out]) rmSync(d, { recursive: true, force: true }); }
});

test("a record that claims a firmer grade than its facts show fails the package (rule G1)", () => {
  const dir = tmp("spr-grade-bad-");
  try {
    const key = ed25519FromSeed("01".repeat(32));
    const c = proposed.settlement_grade_cases.find((x) => x.name === "must fail: rail_anchored with a provider reference");
    const k = { key_id: L.keyIdFor(key), algorithm: "ed25519", public_pem: L.publicKeyPemOf(key) };
    const files = { "keys.jsonl": JSON.stringify(k) + "\n", "records.jsonl": JSON.stringify({ payload: c.record, seal: L.sealWith(c.record, key) }) + "\n" };
    for (const [n, t] of Object.entries(files)) writeFileSync(join(dir, n), t);
    const pkg = { schema: "luca.local-package/0.1", entity: "Example Co", generated_at: "2026-12-01T00:00:00Z", format: L.SPEC_VERSION,
      files: Object.entries(files).map(([name, t]) => ({ name, sha256: L.sha256Hex(Buffer.from(t, "utf8")) })) };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ package: pkg, seal: L.sealWith(pkg, key) }));
    const v = L.verifyPackage(readDir(dir));
    assert.equal(v.ok, false);
    assert.ok(v.results.some((r) => !r.ok && /claims only the settlement grade its facts show \(rule G1\)/.test(r.what)));
    assert.equal(v.settlement.counts.self_reported, 1, "a failed claim counts as self_reported");
    assert.equal(spawnSync(process.execPath, [VERIFY, dir], { encoding: "utf8" }).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
