// The UCP intent_reference scheme network.luca.spr.intent-nonce.1, against the vectors published with its specification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { checkIntentReference, intentReferenceFor, UCP_INTENT_REFERENCE_SCHEME } = await import("@luca-network/spr/ucp");
const doc = JSON.parse(readFileSync(new URL("../packages/spr/vectors/ucp-intent-reference.json", import.meta.url), "utf8"));

test("network.luca.spr.intent-nonce.1: every published vector gives its expected three results", () => {
  assert.equal(doc.scheme, UCP_INTENT_REFERENCE_SCHEME);
  for (const v of doc.vectors) {
    const got = checkIntentReference(v.input);
    const pick = (x) => ({ reference_check: x.reference_check, in_force_check: x.in_force_check, coverage_check: x.coverage_check });
    assert.deepEqual(pick(got), pick(v.expect), v.id);
  }
  const r = intentReferenceFor("ab".repeat(32), 1);
  assert.equal(r.scheme, UCP_INTENT_REFERENCE_SCHEME);
  assert.match(r.value, /^0x[0-9a-f]{64}$/);
});
