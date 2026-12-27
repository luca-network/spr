import json
import os
import unittest

from spr.ucp import UCP_INTENT_REFERENCE_SCHEME, check_intent_reference, intent_reference_for

HERE = os.path.dirname(__file__)
CANDIDATES = [os.path.join(HERE, "..", "..", "..", "lib", "spr", "vectors", "ucp-intent-reference.json"),
              os.path.join(HERE, "..", "spr", "ucp-intent-reference.json")]
VECTORS = next(p for p in CANDIDATES if os.path.exists(p))


class UcpIntentReference(unittest.TestCase):
    def test_published_vectors(self):
        with open(VECTORS, encoding="utf-8") as f:
            doc = json.load(f)
        self.assertEqual(doc["scheme"], UCP_INTENT_REFERENCE_SCHEME)
        for v in doc["vectors"]:
            got = check_intent_reference(**v["input"])
            self.assertEqual({k: got[k] for k in ("reference_check", "in_force_check", "coverage_check")},
                             {k: v["expect"][k] for k in ("reference_check", "in_force_check", "coverage_check")}, v["id"])

    def test_reference_for(self):
        r = intent_reference_for("ab" * 32, 1)
        self.assertEqual(r["scheme"], UCP_INTENT_REFERENCE_SCHEME)
        self.assertRegex(r["value"], r"^0x[0-9a-f]{64}$")
