#!/usr/bin/env node
// Checks an SPR package (an export of a company's book, or a book's own folder) without Luca: every seal with the
// key it names, the core fields, version chains, each record's intent, the intent nonce where a record says the
// payment was bound, and every key handover.
//
//   spr-verify <package folder> [--key <public key file or key ID>]... [--buyer-key <public key file or key ID>]...
//              [--closing-key <public key file or key ID>]... [--tsa-cert <certificate file>]... [--keys-document <file>] [--min-grade <grade>] [--consent] [--key-windows] [--json]
//   spr-verify --vectors        checks this library against vectors/vectors.json
//   spr-verify --vectors --proposed   against vectors/proposed.json: the vectors of RFCs still open for comment
//
// Without --key the result shows the package is consistent with the keys it carries: anyone can make a consistent
// package with a key of their own. With the company's public key (from the company, not from the package), every
// seal must be by that key or a key it handed over to.
//
// The consent rules (RFC 0002) are worked out from the sealed intents, withdrawals and records, and every payment that
// breaks one is listed by rule ID. A record that claims more than its facts show fails the package.
//
// Each period statement must be sealed by a key the company gave the closing role (RFC 0003, rule P7); a statement
// sealed by another key is listed. With --closing-key (finance's public key, from finance), every statement must be
// sealed by that key.
//
// Keys may carry a window (RFC 0008, proposed): not_before, retired_at, and revoked_at with a reason. A seal whose
// payload's time falls outside its key's window carries no weight, and is listed. A sealed payload may travel with an
// RFC 3161 anchor; it proves a time only when its signature verifies under a time-stamp authority certificate you give
// with --tsa-cert (from the authority, not from the package). --keys-document takes the company's published key list
// (/.well-known/spr-keys.json, fetched from its own domain): its windows replace the package's own, and its keys are the
// expected keys unless --key is given. A seal under a revoked key carries weight only with such
// an anchor dated before the revocation.
//
// A record may state its settlement grade (RFC 0009, proposed): self_reported, rail_confirmed (naming who confirmed it)
// or rail_anchored (on a public ledger, with the chain and transaction). A record that claims more than its facts show
// fails. With --min-grade, outflows below that grade are listed, and the exit code is 3 when there are any.
//
// Exit code 0 when every check passes, 1 when a check fails, 2 when the command is wrong. With --consent, also 3 when
// the package is intact but a payment breaks a consent rule, an outflow has no intent, or a period was not closed by a
// closing key. With --key-windows, also 3 when a seal carries no weight under its key's window. Without these flags the
// findings are listed and counted, and the code stays 0, since a book may truthfully hold them.
import { readFileSync, existsSync, lstatSync, realpathSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { join, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPackage, PACKAGE_FILES, RULES_NEEDING_AN_INTENT, consentSummary, periodSummary, keyWindowSummary, settlementLine, SETTLEMENT_GRADES } from "../index.mjs";
import { runVectors } from "../vectors/run.mjs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
if (args.includes("--vectors")) {
  const file = args.includes("--proposed") ? "proposed.json" : "vectors.json";
  const out = runVectors(JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), `../vectors/${file}`), "utf8")));
  if (asJson) console.log(JSON.stringify(out, null, 2));
  else { for (const r of out.results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.what}${r.ok || !r.detail ? "" : `\n        ${r.detail}`}`); console.log(`\n${out.passed} passed, ${out.failed} failed`); }
  process.exit(out.failed ? 1 : 0);
}
const keys = [], buyers = [], closers = [], tsaFiles = [], rest = [];
let docFile = null, minGrade = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--min-grade") {
    const v = args[++i];
    if (!SETTLEMENT_GRADES.includes(v)) { console.error(`--min-grade is one of ${SETTLEMENT_GRADES.join(", ")}`); process.exit(2); }
    minGrade = v;
  }
  else if (args[i] === "--keys-document") {
    const v = args[++i];
    if (!v) { console.error("--keys-document needs a file"); process.exit(2); }
    docFile = v;
  }
  else if (args[i] === "--tsa-cert") {
    const v = args[++i];
    if (!v) { console.error("--tsa-cert needs a certificate file"); process.exit(2); }
    tsaFiles.push(v);
  }
  else if (args[i] === "--key" || args[i] === "--buyer-key" || args[i] === "--closing-key") {
    const flag = args[i], v = args[++i];
    if (!v) { console.error(`${flag} needs a public key file or a key ID`); process.exit(2); }
    (flag === "--key" ? keys : flag === "--buyer-key" ? buyers : closers).push(v);
  }
  else if (!args[i].startsWith("--")) rest.push(args[i]);
}
const dir = rest[0];
if (!dir) { console.error("usage: spr-verify <package folder> [--key <public key file or key ID>]... [--buyer-key <public key file or key ID>]... [--closing-key <public key file or key ID>]... [--tsa-cert <certificate file>]... [--keys-document <file>] [--min-grade <grade>] [--consent] [--key-windows] [--json] | --vectors"); process.exit(2); }
const load = (ks) => ks.map((k) => /^ed25519:[0-9a-f]{16}$/.test(k) ? k : readFileSync(k, "utf8"));
const expectedKeys = load(keys), buyerKeys = load(buyers), closingKeys = load(closers);

// Only the package's own files, read from inside its folder: no other names, no links, nothing outside.
const root = realpathSync(resolve(dir));
const read = (name) => {
  if (![...PACKAGE_FILES, "key.pem"].includes(name)) throw new Error(`${JSON.stringify(name)} is not a file of a package`);
  const p = join(root, name);
  if (!existsSync(p)) return null;
  if (lstatSync(p).isSymbolicLink()) throw new Error(`${name} is a link; a package holds only plain files`);
  const real = realpathSync(p);
  if (!real.startsWith(root + sep)) throw new Error(`${name} is outside the package folder`);
  return readFileSync(real);
};
let tsaCerts;
try { tsaCerts = tsaFiles.map((f) => new X509Certificate(readFileSync(f))); }
catch (e) { console.error(`--tsa-cert: ${e.message}`); process.exit(2); }
let keysDocument = null;
try { keysDocument = docFile ? JSON.parse(readFileSync(docFile, "utf8")) : null; }
catch (e) { console.error(`--keys-document: ${e.message}`); process.exit(2); }
const out = verifyPackage(read, { expectedKeys, buyerKeys, closingKeys, tsaCerts, keysDocument, minGrade });
if (asJson) console.log(JSON.stringify(out, null, 2));
else {
  console.log(`  Sealed by: ${out.signers.join(", ") || "nothing sealed"}`);
  for (const r of out.results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.what}${r.ok || !r.detail ? "" : `\n        ${r.detail}`}`);
  const tail = out.trust === "untrusted" ? "NOT sealed by the company key you gave"
    : out.failed ? "the package fails these checks"
    : out.trust === "expected-key" ? "verified against the company key you gave"
    : "consistency only: these checks use the keys inside the package; pass --key with the company's public key to check whose it is";
  console.log(`\n${out.passed} passed, ${out.failed} failed · ${tail}`);
  // The consent findings are listed, and counted on the last line, whatever the exit code: a book may truthfully hold a
  // payment made outside its intent, and the count is what keeps it from being waved through.
  const { violations, unverified, no_intent: noIntent = [] } = out.consent;
  const bare = new Set(noIntent), settledElsewhere = unverified.filter((x) => !bare.has(x.record_id));
  if (violations.length || unverified.length) {
    console.log("\n  Consent rules (RFC 0002, proposed)");
    for (const x of violations) console.log(`  BREAKS     rule ${x.rule} (${x.name}): ${x.record_id ?? `intent ${x.intent_id}`}\n        ${x.detail}`);
    for (const id of noIntent) console.log(`  NO INTENT  ${id}: rules ${RULES_NEEDING_AN_INTENT.join(", ")} unsettled\n        ${unverified.find((x) => x.record_id === id)?.detail ?? ""}`);
    for (const x of settledElsewhere) console.log(`  UNSETTLED  rule ${x.rule} (${x.name}): ${x.record_id}\n        ${x.detail}`);
  }
  const pf = out.periods?.findings ?? [];
  if (pf.length) {
    console.log("\n  Period statements (RFC 0003, proposed)");
    for (const x of pf) console.log(`  NOT CLOSED BY A CLOSING KEY  ${x.from} to ${x.to} (rule P7)\n        ${x.detail}`);
  }
  const kw = out.key_windows;
  if (kw.findings.length || kw.anchors.length) {
    console.log("\n  Key windows and anchors (RFC 0008, proposed)");
    for (const x of kw.anchors) console.log(`  ANCHOR     ${x.what}: ${x.anchor}${x.anchor_time ? ` ${x.anchor_time}` : ""}${x.detail ? `\n        ${x.detail}` : ""}`);
    for (const x of kw.findings) console.log(`  NO WEIGHT  ${x.what}, sealed by key ${x.key_id}\n        ${x.detail}`);
  }
  for (const x of out.settlement.below) console.log(`  BELOW GRADE  record ${x.record_id}: ${x.grade}, below ${minGrade}`);
  const sl = settlementLine(out.settlement);
  if (sl) console.log(sl);
  const ks = keyWindowSummary(out.key_windows, args.includes("--key-windows"));
  if (ks) console.log(ks);
  console.log(consentSummary(out.consent, args.includes("--consent")));
  const ps = periodSummary(out.periods, args.includes("--consent"));
  if (ps) console.log(ps);
}
// With --consent, any finding a book may hold exits with 3: a broken consent rule, an outflow with no intent, or a
// period not closed by a closing key.
const findings = out.consent.violations.length + (out.consent.no_intent?.length ?? 0) + (out.periods?.findings?.length ?? 0);
const weightless = out.key_windows.findings.length;
process.exit(out.failed ? 1 : (args.includes("--consent") && findings) || (args.includes("--key-windows") && weightless) || (minGrade && out.settlement.below.length) ? 3 : 0);
