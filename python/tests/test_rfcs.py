"""RFC 0002 (consent rules, SPEC section 5.1) and RFC 0003 (period statements, deferred)."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone

import spr
from spr import SprBook

HERE = os.path.dirname(__file__)
PROPOSED = os.path.join(HERE, "..", "..", "packages", "spr", "vectors", "proposed.json")
VECTORS = os.path.join(HERE, "..", "..", "packages", "spr", "vectors", "vectors.json")


class Clock:
    def __init__(self, at):
        self.set(at)

    def set(self, at):
        self.t = datetime.fromisoformat(at.replace("Z", "+00:00"))

    def __call__(self):
        return self.t


class ProposedVectors(unittest.TestCase):
    def test_every_proposed_vector(self):
        with open(PROPOSED, encoding="utf-8") as f:
            v = json.load(f)
        out = spr.run_vectors(v)
        self.assertEqual(out["failed"], 0, [r for r in out["results"] if not r["ok"]])
        self.assertNotIn("consent_cases", v)
        with open(VECTORS, encoding="utf-8") as f:
            v = json.load(f)
        broken = {x["rule"] for c in v["consent_cases"] for x in c["violations"] + c["misstated"]}
        self.assertEqual(broken, set(spr.CONSENT_RULES))

    def test_packed_proposed_vectors_are_the_repository_vectors(self):
        with open(PROPOSED, encoding="utf-8") as a, open(os.path.join(os.path.dirname(spr.__file__), "proposed.json"), encoding="utf-8") as b:
            self.assertEqual(json.load(a), json.load(b))

    def test_the_rules_are_the_same_in_both_languages(self):
        with open(VECTORS, encoding="utf-8") as f:
            v = json.load(f)
        self.assertEqual(v["consent_rules"], spr.CONSENT_RULES)
        with open(PROPOSED, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["period_rules"], spr.PERIOD_RULES)


class ConsentInAPackage(unittest.TestCase):
    def setUp(self):
        self.dir, self.out = tempfile.mkdtemp(), tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)
        shutil.rmtree(self.out, ignore_errors=True)

    def test_payments_that_break_rules_are_named_by_rule(self):
        now = Clock("2026-11-02T10:00:00Z")
        book = SprBook(dir=self.dir, agent_id="agt_research", entity="Example Co", now=now)
        i = book.declare(purpose="Market data", max_amount_minor=30000, currency="USDC", payee_id="wallet:0xAbC0000000000000000000000000000000000001")
        for n, at in (("0xaa01", "2026-11-02T10:05:00Z"), ("0xaa02", "2026-11-02T10:06:00Z")):
            now.set(at)
            book.seal(rail="x402", source_id=n, amount_minor=20000, currency="USDC", intent_id=i["intent_id"], invoice_ref="INV-7",
                      counterparty_id="wallet:0xabc0000000000000000000000000000000000001")
        # A third payment with nothing declared before it: never silent.
        now.set("2026-11-02T10:07:00Z")
        book.seal(rail="x402", source_id="0xaa03", amount_minor=5000, currency="USDC", counterparty_id="wallet:0xbee0000000000000000000000000000000000003")
        book.export_package(self.out, overwrite=True)
        v = spr.verify_folder(self.out, expected_keys=[book.key_id])
        self.assertTrue(v["ok"], [r for r in v["results"] if not r["ok"]])
        self.assertEqual(sorted(x["rule"] for x in v["consent"]["violations"]), ["C7", "C8"])
        self.assertEqual(len(v["consent"]["no_intent"]), 1)
        self.assertEqual(sorted(x["rule"] for x in v["consent"]["unverified"]), sorted(spr.RULES_NEEDING_AN_INTENT))
        cli = subprocess.run([sys.executable, "-m", "spr", self.out, "--key", book.key_id], capture_output=True, text=True,
                             cwd=os.path.join(HERE, ".."))
        # Listed either way; the exit code says so only when asked, since the book truthfully recorded both payments.
        self.assertEqual(cli.returncode, 0, cli.stdout + cli.stderr)
        self.assertIn("rule C7 (within_intent_total)", cli.stdout)
        self.assertIn("NO INTENT", cli.stdout)
        self.assertTrue(cli.stdout.strip().splitlines()[-1].startswith("Consent rules (section 5.1): 2 rules broken, 1 outflow with no intent. Add --consent"))
        strict = subprocess.run([sys.executable, "-m", "spr", self.out, "--key", book.key_id, "--consent"], capture_output=True,
                                text=True, cwd=os.path.join(HERE, ".."))
        self.assertEqual(strict.returncode, 3, strict.stdout + strict.stderr)


class Periods(unittest.TestCase):
    def setUp(self):
        self.dir, self.out = tempfile.mkdtemp(), tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)
        shutil.rmtree(self.out, ignore_errors=True)

    def test_close_restate_and_export(self):
        now = Clock("2026-10-05T12:00:00Z")
        book = SprBook(dir=self.dir, agent_id="agt_ops", entity="Example Co", now=now)
        book.seal(rail="stripe", source_id="ch_1", amount_minor=1200, currency="USD")
        now.set("2026-10-20T12:00:00Z")
        book.seal(rail="stripe", source_id="ch_2", amount_minor=800, currency="USD")
        now.set("2026-11-03T09:00:00Z")
        book.seal(rail="stripe", source_id="ch_3", amount_minor=500, currency="USD")
        oct_ = book.close_period("2026-10-01", "2026-10-31")
        self.assertEqual(oct_["status"], "closed")
        self.assertEqual(oct_["period"]["records"]["count"], 2)
        self.assertEqual(oct_["period"]["totals"], [{"currency": "USD", "direction": "outflow", "amount_minor": 2000, "payments": 2}])
        self.assertEqual(book.close_period("2026-10-01", "2026-10-31")["status"], "unchanged")
        with self.assertRaisesRegex(ValueError, "next period starts 2026-11-01"):
            book.close_period("2026-11-05", "2026-11-30")
        ex = book.export_period("2026-10-01", "2026-10-31", self.out, overwrite=True)
        self.assertTrue(ex["verified"])

        book.seal(rail="stripe", source_id="ch_4", amount_minor=300, currency="USD", occurred_at="2026-10-30T15:00:00Z")
        whole = tempfile.mkdtemp()
        try:
            book.export_package(whole, overwrite=True)
            v = spr.verify_folder(whole, expected_keys=[book.key_id])
            self.assertFalse(v["ok"])
            self.assertTrue(any(not r["ok"] and "rule P3" in r["what"] for r in v["results"]))
        finally:
            shutil.rmtree(whole, ignore_errors=True)
        self.assertEqual(book.close_period("2026-10-01", "2026-10-31")["status"], "changed")
        restated = book.close_period("2026-10-01", "2026-10-31", reason="A payment reported late")
        self.assertEqual((restated["status"], restated["period"]["version"], restated["period"]["records"]["count"]), ("restated", 2, 3))
        now.set("2026-12-02T09:00:00Z")
        nov = book.close_period("2026-11-01", "2026-11-30")
        self.assertEqual(nov["period"]["previous"]["sha256"], spr.payload_sha256(restated["period"]))
        self.assertTrue(book.export_period("2026-11-01", "2026-11-30", self.out, overwrite=True)["verified"])

    def test_statements_match_the_javascript_library(self):
        """The same records give the same statement in both languages: the vectors' statements were built in JavaScript."""
        with open(PROPOSED, encoding="utf-8") as f:
            v = json.load(f)
        case = v["period_cases"][0]
        p = case["period"]
        built = spr.build_period(p["entity"], p["from"], p["to"], case["records"], p["closed_at"], producer=p["producer"])
        self.assertEqual(built, p)



class ClosingKey(unittest.TestCase):
    def setUp(self):
        self.dir, self.out = tempfile.mkdtemp(), tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)
        shutil.rmtree(self.out, ignore_errors=True)

    def cli(self, *extra):
        return subprocess.run([sys.executable, "-m", "spr", self.out, *extra], capture_output=True, text=True, cwd=os.path.join(HERE, ".."))

    def test_finance_closes_the_month_with_a_closing_key(self):
        from cryptography.hazmat.primitives.asymmetric import ed25519
        now = Clock("2026-10-05T12:00:00Z")
        book = SprBook(dir=self.dir, agent_id="agt_ops", entity="Example Co", now=now)
        book.seal(rail="stripe", source_id="ch_1", amount_minor=1200, currency="USD")
        now.set("2026-11-02T09:00:00Z")
        self.assertFalse(book.close_period("2026-10-01", "2026-10-31")["closing_key"])
        book.export_package(self.out, overwrite=True)
        v = spr.verify_folder(self.out, expected_keys=[book.key_id])
        self.assertTrue(v["ok"], [r for r in v["results"] if not r["ok"]])
        self.assertEqual([x["rule"] for x in v["periods"]["findings"]], ["P7"])
        plain = self.cli("--key", book.key_id)
        self.assertEqual(plain.returncode, 0, plain.stdout)
        self.assertTrue(plain.stdout.strip().splitlines()[-1].startswith("Period statements (RFC 0003, proposed): 1 of 1 not closed by a closing key (rule P7). Add --consent"))
        self.assertEqual(self.cli("--key", book.key_id, "--consent").returncode, 3)

        finance = ed25519.Ed25519PrivateKey.generate()
        self.assertEqual(book.add_closing_key(finance.public_key())["status"], "added")
        self.assertEqual(book.add_closing_key(spr.public_key_pem_of(finance))["status"], "unchanged")
        with self.assertRaises(ValueError):
            book.add_closing_key(book.key)
        with self.assertRaises(ValueError):
            book.close_period("2026-10-01", "2026-10-31", closing_key=ed25519.Ed25519PrivateKey.generate())
        re_ = book.close_period("2026-10-01", "2026-10-31", closing_key=finance)
        self.assertEqual((re_["status"], re_["closing_key"], re_["period"]["version"]), ("restated", True, 2))
        book.export_package(self.out, overwrite=True)
        v = spr.verify_folder(self.out, expected_keys=[book.key_id])
        self.assertTrue(v["ok"], [r for r in v["results"] if not r["ok"]])
        self.assertEqual(v["trust"], "expected-key")
        self.assertEqual(v["periods"]["findings"], [])
        fid = spr.key_id_for(finance)
        closed = self.cli("--key", book.key_id, "--closing-key", fid)
        self.assertEqual(closed.returncode, 0, closed.stdout)
        self.assertEqual(closed.stdout.strip().splitlines()[-1], "Period statements (RFC 0003, proposed): closed by a closing key")
        self.assertEqual(self.cli("--key", book.key_id, "--closing-key", spr.key_id_for(ed25519.Ed25519PrivateKey.generate())).returncode, 1)

    def test_an_outflow_with_no_intent_exits_3_with_consent(self):
        book = SprBook(dir=self.dir, agent_id="agt_ops", entity="Example Co", now=Clock("2026-11-02T10:00:00Z"))
        book.seal(rail="x402", source_id="0xbb01", amount_minor=5000, currency="USDC")
        book.export_package(self.out, overwrite=True)
        plain = self.cli("--key", book.key_id)
        self.assertEqual(plain.returncode, 0)
        self.assertIn("1 outflow with no intent. Add --consent to exit with 3", plain.stdout)
        self.assertEqual(self.cli("--key", book.key_id, "--consent").returncode, 3)

    def test_a_javascript_closing_key_checks_in_python(self):
        """The closing cases were sealed in JavaScript; Python gives the same answers."""
        with open(PROPOSED, encoding="utf-8") as f:
            v = json.load(f)
        out = spr.run_vectors(v)
        closing = [r for r in out["results"] if r["what"].startswith("closing: ")]
        self.assertEqual([r for r in closing if not r["ok"]], [])
        self.assertEqual(len(closing), 2 * len(v["closing_cases"]))


if __name__ == "__main__":
    unittest.main()
