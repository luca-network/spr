// RFC 0002 (consent rules, SPEC section 5.1) and RFC 0003 (period statements, deferred): their vectors, a package whose payments break the rules, a record that claims more than its facts show, and a
// book that closes periods, restates one, and exports a period for an auditor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import * as L from "../packages/spr/index.mjs";
import { runVectors } from "../packages/spr/vectors/run.mjs";

const { SprBook } = await import("@luca-network/spr-sdk");
const VERIFY = fileURLToPath(new URL("../packages/spr/bin/spr-verify.mjs", import.meta.url));
const proposed = JSON.parse(readFileSync(new URL("../packages/spr/vectors/proposed.json", import.meta.url), "utf8"));
const vectors = JSON.parse(readFileSync(new URL("../packages/spr/vectors/vectors.json", import.meta.url), "utf8"));
const readDir = (dir) => (n) => existsSync(join(dir, n)) ? readFileSync(join(dir, n)) : null;
const clock = (start) => { let t = Date.parse(start); const now = () => new Date(t); now.set = (s) => { t = Date.parse(s); }; return now; };

test("the library gives the answers in the vectors, and every consent and period rule has a case that must break it", () => {
  const out = runVectors(proposed);
  assert.equal(out.failed, 0, out.results.filter((r) => !r.ok).map((r) => `${r.what}: ${r.detail}`).join("\n"));
  assert.equal(proposed.consent_cases, undefined, "the consent cases are in vectors.json");
  const broken = new Set(vectors.consent_cases.flatMap((c) => [...c.violations, ...c.misstated].map((x) => x.rule)));
  for (const id of Object.keys(L.CONSENT_RULES)) assert.ok(broken.has(id), `no vector breaks rule ${id}`);
  const periodBroken = new Set([...proposed.period_cases, ...proposed.period_chains].flatMap((c) => c.problems));
  for (const id of ["P2", "P3", "P4", "P5", "P6"]) assert.ok(periodBroken.has(id), `no vector breaks rule ${id}`);
  const ok = execFileSync(process.execPath, [VERIFY, "--vectors", "--proposed", "--json"], { encoding: "utf8" });
  assert.equal(JSON.parse(ok).failed, 0);
});

test("a package whose payments break consent rules is intact, and the checker names each rule", () => {
  const dir = mkdtempSync(join(tmpdir(), "spr-rfc-")), out = mkdtempSync(join(tmpdir(), "spr-rfc-out-"));
  try {
    const now = clock("2026-11-02T10:00:00Z");
    const book = new SprBook({ dir, agentId: "agt_research", entity: "Example Co", now });
    const i = book.declare({ purpose: "Market data", max_amount_minor: 30000, currency: "USDC", payee_id: "wallet:0xAbC0000000000000000000000000000000000001" });
    now.set("2026-11-02T10:05:00Z");
    book.seal({ rail: "x402", source_id: "0xaa01", amount_minor: 20000, currency: "USDC", intent_id: i.intent_id, invoice_ref: "INV-7",
      counterparty_id: "wallet:0xabc0000000000000000000000000000000000001" });
    now.set("2026-11-02T10:06:00Z");
    // Each payment is inside the cap, so each record truthfully says so; together they are not (C7), and the second
    // pays the same invoice again (C8).
    book.seal({ rail: "x402", source_id: "0xaa02", amount_minor: 20000, currency: "USDC", intent_id: i.intent_id, invoice_ref: "INV-7",
      counterparty_id: "wallet:0xabc0000000000000000000000000000000000001" });
    // A third payment with nothing declared before it: never silent.
    now.set("2026-11-02T10:07:00Z");
    book.seal({ rail: "x402", source_id: "0xaa03", amount_minor: 5000, currency: "USDC", counterparty_id: "wallet:0xbee0000000000000000000000000000000000003" });
    book.exportPackage(out, { overwrite: true });
    const v = L.verifyPackage(readDir(out), { expectedKeys: [book.keyId] });
    assert.equal(v.ok, true, v.results.filter((r) => !r.ok).map((r) => `${r.what}: ${r.detail}`).join("\n"));
    assert.deepEqual(v.consent.violations.map((x) => x.rule).sort(), ["C7", "C8"]);
    assert.equal(v.consent.no_intent.length, 1);
    assert.deepEqual(v.consent.unverified.map((x) => x.rule).sort(), [...L.RULES_NEEDING_AN_INTENT].sort());
    // Listed either way; the exit code says so only when asked, since the book truthfully recorded both payments.
    const cli = spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stdout);
    assert.match(cli.stdout, /rule C7 \(within_intent_total\)/);
    assert.match(cli.stdout, /rule C8 \(invoice_paid_once\)/);
    assert.match(cli.stdout, /NO INTENT/);
    // The count is the last line, whatever the exit code.
    assert.match(cli.stdout.trim().split("\n").pop(), /^Consent rules \(section 5\.1\): 2 rules broken, 1 outflow with no intent\. Add --consent/);
    assert.equal(spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId, "--consent"], { encoding: "utf8" }).status, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("a record sealed with a claim its facts do not support fails the package (rule M1)", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const intent = { schema: "luca.intent/0.1", intent_id: "int_m1", purpose: "Market data", max_amount_minor: 1000, currency: "USDC",
    declared_at: "2026-11-02T10:00:00Z", expires_at: "2026-11-03T10:00:00Z" };
  const iseal = L.sealWith(intent, privateKey);
  const record = { schema: "luca.record/0.7", record_id: "LR-X402-M1-v1", version: 1, supersedes: null, entity: "Example Co", rail: "x402",
    direction: "outflow", source: { id: "0xm1" }, state: "cleared", amount_minor: 5000, currency: "USDC", occurred_at: "2026-11-02T11:00:00Z",
    settled_on: "2026-11-02", intent: { intent_id: "int_m1", payload_sha256: iseal.payload_sha256 },
    consent: { intent_id: "int_m1", within_consent: true, checks: [{ check: "within_intent_cap", ok: true }] } };
  const files = {
    "keys.jsonl": JSON.stringify({ key_id: L.keyIdFor(privateKey), algorithm: "ed25519", public_pem: L.publicKeyPemOf(privateKey) }) + "\n",
    "intents.jsonl": JSON.stringify({ payload: intent, seal: iseal }) + "\n",
    "records.jsonl": JSON.stringify({ payload: record, seal: L.sealWith(record, privateKey) }) + "\n",
  };
  const pkg = { schema: "luca.local-package/0.1", entity: "Example Co", files: Object.entries(files).map(([name, t]) => ({ name, sha256: L.sha256Hex(Buffer.from(t)) })) };
  files["manifest.json"] = JSON.stringify({ package: pkg, seal: L.sealWith(pkg, privateKey) });
  const v = L.verifyPackage((n) => (files[n] ? Buffer.from(files[n]) : null));
  assert.equal(v.ok, false);
  const fails = v.results.filter((r) => !r.ok);
  assert.equal(fails.length, 2, JSON.stringify(fails));
  assert.ok(fails.every((r) => /rule M1/.test(r.what)));
  assert.deepEqual(v.consent.violations.map((x) => x.rule), ["C4"]);
});

test("a book closes periods in order, notices a record added after close, restates, and exports a period", () => {
  const dir = mkdtempSync(join(tmpdir(), "spr-period-")), out = mkdtempSync(join(tmpdir(), "spr-period-out-"));
  try {
    const now = clock("2026-10-05T12:00:00Z");
    const book = new SprBook({ dir, agentId: "agt_ops", entity: "Example Co", now });
    book.seal({ rail: "stripe", source_id: "ch_1", amount_minor: 1200, currency: "USD" });
    now.set("2026-10-20T12:00:00Z");
    book.seal({ rail: "stripe", source_id: "ch_2", amount_minor: 800, currency: "USD" });
    now.set("2026-11-03T09:00:00Z");
    book.seal({ rail: "stripe", source_id: "ch_3", amount_minor: 500, currency: "USD" });
    const oct = book.closePeriod("2026-10-01", "2026-10-31");
    assert.equal(oct.status, "closed");
    assert.equal(oct.period.records.count, 2);
    assert.deepEqual(oct.period.totals, [{ currency: "USD", direction: "outflow", amount_minor: 2000, payments: 2 }]);
    assert.equal(book.closePeriod("2026-10-01", "2026-10-31").status, "unchanged");
    assert.throws(() => book.closePeriod("2026-11-05", "2026-11-30"), /next period starts 2026-11-01/);
    assert.throws(() => book.closePeriod("2026-10-15", "2026-11-15"), /overlaps/);

    const ex = book.exportPeriod("2026-10-01", "2026-10-31", out, { overwrite: true });
    assert.equal(ex.verified, true);
    assert.ok(ex.files.includes("period.json"));

    // A payment dated in October sealed after October closed: the statement no longer covers every record.
    book.seal({ rail: "stripe", source_id: "ch_4", amount_minor: 300, currency: "USD", occurred_at: "2026-10-30T15:00:00Z" });
    const whole = mkdtempSync(join(tmpdir(), "spr-period-whole-"));
    try {
      book.exportPackage(whole, { overwrite: true });
      const v = L.verifyPackage(readDir(whole), { expectedKeys: [book.keyId] });
      assert.equal(v.ok, false);
      assert.ok(v.results.some((r) => !r.ok && /rule P3/.test(r.what)), JSON.stringify(v.results.filter((r) => !r.ok)));
    } finally { rmSync(whole, { recursive: true, force: true }); }
    const changed = book.closePeriod("2026-10-01", "2026-10-31");
    assert.equal(changed.status, "changed");
    assert.equal(changed.sealed, false);
    const restated = book.closePeriod("2026-10-01", "2026-10-31", { reason: "A refund-processor payment reported late" });
    assert.equal(restated.status, "restated");
    assert.equal(restated.period.version, 2);
    assert.equal(restated.period.records.count, 3);

    now.set("2026-12-02T09:00:00Z");
    const nov = book.closePeriod("2026-11-01", "2026-11-30");
    assert.equal(nov.period.previous.sha256, L.payloadSha256(restated.period));
    const ex2 = book.exportPeriod("2026-11-01", "2026-11-30", out, { overwrite: true });
    assert.equal(ex2.verified, true);
    const v2 = L.verifyPackage(readDir(out), { expectedKeys: [book.keyId] });
    assert.ok(v2.results.some((r) => r.ok && /rules P5 and P6/.test(r.what)));

    // A package for one period that lost a record fails, naming rule P3.
    const files = book.periodPackFiles("2026-11-01", "2026-11-30");
    const lines = files["records.jsonl"].split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const cut = { ...files, "records.jsonl": "" };
    const pkg = JSON.parse(cut["manifest.json"]).package;
    const repacked = { ...pkg, files: pkg.files.map((f) => f.name === "records.jsonl" ? { ...f, sha256: L.sha256Hex(Buffer.from("")) } : f) };
    cut["manifest.json"] = JSON.stringify({ package: repacked, seal: L.sealWith(repacked, readFileSync(join(dir, "key.pem"), "utf8")) });
    const v3 = L.verifyPackage((n) => (cut[n] !== undefined ? Buffer.from(cut[n]) : null), { expectedKeys: [book.keyId] });
    assert.ok(v3.results.some((r) => !r.ok && /rule P3/.test(r.what)), JSON.stringify(v3.results.filter((r) => !r.ok)));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("a period package from JavaScript checks in Python, and one from Python checks in JavaScript", (t) => {
  const pyDir = fileURLToPath(new URL("../python", import.meta.url));
  if (spawnSync("python3", ["-c", "import cryptography"], { encoding: "utf8" }).status !== 0) { t.skip("python3 with the cryptography package is not installed"); return; }
  const dir = mkdtempSync(join(tmpdir(), "spr-xl-")), out = mkdtempSync(join(tmpdir(), "spr-xl-out-"));
  try {
    const now = clock("2026-10-05T12:00:00Z");
    const book = new SprBook({ dir, agentId: "agt_ops", entity: "Example Co", now });
    book.seal({ rail: "stripe", source_id: "ch_1", amount_minor: 1200, currency: "USD" });
    now.set("2026-11-02T12:00:00Z");
    book.closePeriod("2026-10-01", "2026-10-31");
    book.exportPeriod("2026-10-01", "2026-10-31", out, { overwrite: true });
    const py = spawnSync("python3", ["-m", "spr", out, "--key", book.keyId, "--json"], { cwd: pyDir, encoding: "utf8" });
    assert.equal(py.status, 0, py.stdout + py.stderr);
    assert.ok(JSON.parse(py.stdout).results.some((r) => r.ok && /rules P2 to P4/.test(r.what)));
    // Python closes November in the same book; JavaScript checks Python's statement and its link to October.
    const code = `import spr, datetime
b = spr.SprBook(dir=${JSON.stringify(dir)}, agent_id="agt_ops", entity="Example Co", now=lambda: datetime.datetime(2026, 12, 2, 9, tzinfo=datetime.timezone.utc))
b.seal(rail="stripe", source_id="ch_9", amount_minor=700, currency="USD", occurred_at="2026-11-12T10:00:00Z")
print(b.close_period("2026-11-01", "2026-11-30")["status"])
b.export_period("2026-11-01", "2026-11-30", ${JSON.stringify(out)}, overwrite=True)`;
    const made = spawnSync("python3", ["-c", code], { cwd: pyDir, encoding: "utf8" });
    assert.equal(made.stdout.trim(), "closed", made.stderr);
    const v = L.verifyPackage(readDir(out), { expectedKeys: [book.keyId] });
    assert.equal(v.ok, true, JSON.stringify(v.results.filter((r) => !r.ok)));
    assert.ok(v.results.some((r) => r.ok && /rules P5 and P6/.test(r.what)));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("a closing key: finance closes the month with a key the book's key gave the closing role (rule P7)", () => {
  const dir = mkdtempSync(join(tmpdir(), "spr-close-")), out = mkdtempSync(join(tmpdir(), "spr-close-out-"));
  try {
    const now = clock("2026-10-05T12:00:00Z");
    const book = new SprBook({ dir, agentId: "agt_ops", entity: "Example Co", now });
    book.seal({ rail: "stripe", source_id: "ch_1", amount_minor: 1200, currency: "USD" });
    now.set("2026-11-02T09:00:00Z");
    // The agent closes October with its own key: the statement is sealed, and the checker reports it under P7.
    assert.equal(book.closePeriod("2026-10-01", "2026-10-31").closing_key, false);
    book.exportPackage(out, { overwrite: true });
    let v = L.verifyPackage(readDir(out), { expectedKeys: [book.keyId] });
    assert.equal(v.ok, true, JSON.stringify(v.results.filter((r) => !r.ok)));
    assert.deepEqual(v.periods.findings.map((x) => x.rule), ["P7"]);
    let cli = spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stdout);
    assert.match(cli.stdout, /NOT CLOSED BY A CLOSING KEY/);
    assert.match(cli.stdout.trim().split("\n").pop(), /^Period statements \(RFC 0003, proposed\): 1 of 1 not closed by a closing key \(rule P7\)\. Add --consent/);
    assert.equal(spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId, "--consent"], { encoding: "utf8" }).status, 3);

    // Finance's key is given the closing role; the agent's book never holds its private key.
    const finance = generateKeyPairSync("ed25519");
    const added = book.addClosingKey(L.publicKeyPemOf(finance.privateKey));
    assert.equal(added.status, "added");
    assert.equal(book.addClosingKey(L.publicKeyPemOf(finance.privateKey)).status, "unchanged");
    assert.throws(() => book.addClosingKey(L.publicKeyPemOf(book.key)), /other than the book's own key/);
    assert.throws(() => book.closePeriod("2026-10-01", "2026-10-31", { closingKey: generateKeyPairSync("ed25519").privateKey }), /has not been given the closing role/);
    // The same records, closed again by finance: restated so the current statement is the closing key's.
    const re = book.closePeriod("2026-10-01", "2026-10-31", { closingKey: finance.privateKey });
    assert.deepEqual([re.status, re.closing_key, re.period.version], ["restated", true, 2]);
    assert.equal(book.closePeriod("2026-10-01", "2026-10-31", { closingKey: finance.privateKey }).status, "unchanged");
    book.exportPackage(out, { overwrite: true });
    v = L.verifyPackage(readDir(out), { expectedKeys: [book.keyId] });
    assert.equal(v.ok, true, JSON.stringify(v.results.filter((r) => !r.ok)));
    assert.equal(v.trust, "expected-key");
    assert.deepEqual(v.periods.findings, []);
    assert.ok(v.results.some((r) => r.ok && /was given the closing role by key/.test(r.what)));
    // The verifier holds finance's key, from finance: every statement must be sealed by it.
    const fid = L.keyIdFor(finance.privateKey);
    cli = spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId, "--closing-key", fid], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stdout);
    assert.match(cli.stdout.trim().split("\n").pop(), /^Period statements \(RFC 0003, proposed\): closed by a closing key/);
    const other = L.keyIdFor(generateKeyPairSync("ed25519").privateKey);
    assert.equal(spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId, "--closing-key", other], { encoding: "utf8" }).status, 1);
    // An exported period says whether it was closed by a closing key.
    const pe = mkdtempSync(join(tmpdir(), "spr-close-pe-"));
    try { assert.equal(book.exportPeriod("2026-10-01", "2026-10-31", pe, { overwrite: true }).closed_by_closing_key, true); }
    finally { rmSync(pe, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("with --consent, an outflow with no intent exits with 3", () => {
  const dir = mkdtempSync(join(tmpdir(), "spr-nointent-")), out = mkdtempSync(join(tmpdir(), "spr-nointent-out-"));
  try {
    const book = new SprBook({ dir, agentId: "agt_ops", entity: "Example Co", now: clock("2026-11-02T10:00:00Z") });
    book.seal({ rail: "x402", source_id: "0xbb01", amount_minor: 5000, currency: "USDC" });
    book.exportPackage(out, { overwrite: true });
    const plain = spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId], { encoding: "utf8" });
    assert.equal(plain.status, 0);
    assert.match(plain.stdout, /1 outflow with no intent\. Add --consent to exit with 3/);
    assert.equal(spawnSync(process.execPath, [VERIFY, out, "--key", book.keyId, "--consent"], { encoding: "utf8" }).status, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});
