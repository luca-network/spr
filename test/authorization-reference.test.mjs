// SPR 0.7.2: a payment names the authorization it was made under, held by a platform or a mandate, as UCP's
// intent_reference names it. An AP2 purchase carries its Checkout Receipt reference, so the company's own sealed copy
// of the purchase points at the same mandate the merchant and AP2's dispute rules use.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { SprBook } = await import("@luca-network/spr-sdk");
const L = await import("@luca-network/spr");
const { ap2CheckoutMandateReference, AP2_CHECKOUT_MANDATE_SCHEME } = await import("@luca-network/spr/ucp");

// A closed Checkout Mandate as AP2 presents it: an open mandate, ~~, then the closed mandate's issuer-signed JWT,
// its disclosures and a key-binding JWT. Only the issuer-signed JWT is hashed.
const jwt = "eyJhbGciOiJFUzI1NiJ9.eyJjaGVja291dF9oYXNoIjoiYWJjIn0.c2lnbmF0dXJl";
const presentation = `eyJvcGVuIjp0cnVlfQ.e30.c2ln~WyJhIiwiYiJd~~${jwt}~WyJzYWx0IiwiaXRlbSIsMV0~eyJhbGciOiJFUzI1NiJ9.eyJub25jZSI6IjEifQ.a2I`;

test("the AP2 reference is the Checkout Receipt's: SHA-256 of the closed mandate's issuer-signed JWT, base64url", async () => {
  const { createHash } = await import("node:crypto");
  const r = ap2CheckoutMandateReference(presentation);
  assert.equal(r.scheme, AP2_CHECKOUT_MANDATE_SCHEME);
  assert.equal(r.value, createHash("sha256").update(jwt).digest("base64url"));
  assert.match(r.value, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(ap2CheckoutMandateReference(presentation.replace("~WyJzYWx0IiwiaXRlbSIsMV0", "")).value, r.value, "disclosures leave it unchanged");
  assert.throws(() => ap2CheckoutMandateReference(jwt), /SD-JWT/);
});

test("a purchase made under a platform's authorization seals its reference; a retry may add it, a different one needs a reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "spr-authref-"));
  try {
    const book = new SprBook({ dir, agentId: "agt_office", entity: "Example Co" });
    const ref = ap2CheckoutMandateReference(presentation);
    const first = book.seal({ rail: "card", source_id: "ch_3Q1", amount_minor: 4299, currency: "USD", counterparty: "Staples", occurred_at: "2027-01-01T18:00:00Z" });
    const added = book.seal({ rail: "card", source_id: "ch_3Q1", amount_minor: 4299, currency: "USD", counterparty: "Staples", occurred_at: "2027-01-01T18:00:00Z", authorization_reference: ref });
    assert.equal(first.status, "recorded");
    assert.equal(added.status, "new_version", "a reference added where none was sealed is taken as it comes, as a new version");
    const p = book.records.at(-1).payload;
    assert.deepEqual(p.authorization_reference, ref);
    assert.equal(L.checkRecord(p).ok, true);
    const other = { scheme: AP2_CHECKOUT_MANDATE_SCHEME, value: "A".repeat(43) };
    const changed = book.seal({ rail: "card", source_id: "ch_3Q1", amount_minor: 4299, currency: "USD", counterparty: "Staples", occurred_at: "2027-01-01T18:00:00Z", authorization_reference: other });
    assert.equal(changed.status, "conflict");
    assert.throws(() => book.seal({ rail: "card", source_id: "ch_3Q2", amount_minor: 1, currency: "USD", authorization_reference: { scheme: "AP2", value: "x y" } }), /authorization_reference/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
