"""RFC 0008 (open for comment): key windows and time anchors, as in test/key-windows.test.mjs."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime

import spr
from spr import SprBook

HERE = os.path.dirname(__file__)
PROPOSED = os.path.join(HERE, "..", "..", "packages", "spr", "vectors", "proposed.json")
with open(PROPOSED, encoding="utf-8") as _f:
    V = json.load(_f)


class Clock:
    def __init__(self, at):
        self.set(at)

    def set(self, at):
        self.t = datetime.fromisoformat(at.replace("Z", "+00:00"))

    def __call__(self):
        return self.t


def anchored_package(folder, case_name):
    c = next(x for x in V["key_window_cases"] if x["name"] == case_name)
    keys, current = V["key_window_keys"], spr.ed25519_from_seed("01" * 32)
    files = {"keys.jsonl": "".join(json.dumps(k) + "\n" for k in (keys["current"], keys["revoked"])),
             "intents.jsonl": json.dumps(c["sealed"]) + "\n"}
    for n, t in files.items():
        with open(os.path.join(folder, n), "w", encoding="utf-8", newline="") as f:
            f.write(t)
    pkg = {"schema": "luca.local-package/0.1", "entity": "example-buyer.test", "generated_at": "2026-12-01T00:00:00Z", "format": spr.SPEC_VERSION,
           "files": [{"name": n, "sha256": spr.sha256_hex(t.encode("utf-8"))} for n, t in files.items()]}
    with open(os.path.join(folder, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump({"package": pkg, "seal": spr.seal_with(pkg, current)}, f)
    return c


class KeyWindows(unittest.TestCase):
    def setUp(self):
        self.dirs = [tempfile.mkdtemp() for _ in range(3)]

    def tearDown(self):
        for d in self.dirs:
            shutil.rmtree(d, ignore_errors=True)

    def cli(self, *args):
        return subprocess.run([sys.executable, "-m", "spr", *args], capture_output=True, text=True, cwd=os.path.join(HERE, ".."))

    def test_every_anchor_outcome_has_a_case(self):
        self.assertEqual({c["anchor"] for c in V["key_window_cases"]}, set(spr.ANCHOR_OUTCOMES))

    def test_a_book_publishes_its_keys_and_a_key_handed_over_from_is_retired(self):
        now = Clock("2026-11-01T10:00:00Z")
        book = SprBook(dir=self.dirs[0], agent_id="agt_research", entity="Example Co", now=now)
        first = book.key_id
        now.set("2026-11-05T10:00:00Z")
        at = book.rotate_key(reason="scheduled")["at"]
        doc = book.keys_document()
        self.assertEqual(spr.check_keys_document(doc), {"ok": True, "problems": []})
        self.assertEqual(next(k for k in doc["keys"] if k["key_id"] == first)["retired_at"], at)
        self.assertNotIn("retired_at", next(k for k in doc["keys"] if k["key_id"] == book.key_id))

    def test_a_revoked_key_in_the_keys_document(self):
        book_dir, out, doc_dir = self.dirs
        now = Clock("2026-11-02T10:00:00Z")
        book = SprBook(dir=book_dir, agent_id="agt_research", entity="Example Co", now=now)
        i = book.declare(purpose="Market data", max_amount_minor=30000, currency="USDC", payee_id="wallet:0xabc0000000000000000000000000000000000001")
        now.set("2026-11-02T10:05:00Z")
        book.seal(rail="x402", source_id="0xaa01", amount_minor=20000, currency="USDC", intent_id=i["intent_id"],
                  counterparty_id="wallet:0xabc0000000000000000000000000000000000001")
        book.export_package(out, overwrite=True)
        self.assertEqual(spr.verify_folder(out)["key_windows"]["findings"], [])
        doc = book.keys_document()
        doc["keys"][0] = {**doc["keys"][0], "revoked_at": "2026-11-01T00:00:00Z", "revocation_reason": "key_compromise"}
        v = spr.verify_folder(out, keys_document=doc)
        self.assertTrue(v["ok"], [r for r in v["results"] if not r["ok"]])
        self.assertEqual(v["trust"], "expected-key")
        self.assertEqual(len(v["key_windows"]["findings"]), 3)
        doc_file = os.path.join(doc_dir, "spr-keys.json")
        with open(doc_file, "w", encoding="utf-8") as f:
            json.dump(doc, f)
        listed = self.cli(out, "--keys-document", doc_file)
        self.assertEqual(listed.returncode, 0, listed.stdout + listed.stderr)
        self.assertIn("Key windows (RFC 0008, proposed): 3 seals with no weight. Add --key-windows", listed.stdout)
        self.assertEqual(self.cli(out, "--keys-document", doc_file, "--key-windows").returncode, 3)

    def test_an_anchor_proves_a_time_only_under_the_certificate_you_give(self):
        folder, certs = self.dirs[0], self.dirs[1]
        anchored_package(folder, "a revoked key, anchored before revoked_at")
        for name in ("test", "other"):
            with open(os.path.join(certs, f"{name}.crt"), "w", encoding="utf-8") as f:
                f.write(V["tsa_certs"][name])
        v = spr.verify_folder(folder, tsa_certs=[V["tsa_certs"]["test"]])
        self.assertTrue(v["ok"], [r for r in v["results"] if not r["ok"]])
        self.assertEqual(v["key_windows"]["findings"], [])
        for args, outcome in (((), "tsa_not_checked"), (("--tsa-cert", os.path.join(certs, "other.crt")), "tsa_invalid")):
            r = self.cli(folder, "--key-windows", "--json", *args)
            self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
            self.assertEqual(json.loads(r.stdout)["key_windows"]["anchors"][0]["anchor"], outcome)
        ok = self.cli(folder, "--key-windows", "--tsa-cert", os.path.join(certs, "test.crt"))
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        self.assertIn(": verified 2026-11-12T18:00:00Z", ok.stdout)

    def test_an_anchor_that_does_not_bind_its_payload_fails(self):
        anchored_package(self.dirs[0], "an anchor attached to a payload it does not bind")
        self.assertFalse(spr.verify_folder(self.dirs[0], tsa_certs=[V["tsa_certs"]["test"]])["ok"])
        self.assertEqual(self.cli(self.dirs[0]).returncode, 1)


if __name__ == "__main__":
    unittest.main()
