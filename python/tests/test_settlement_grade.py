"""RFC 0009 (open for comment): settlement grade, as in test/settlement-grade.test.mjs."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import spr
from spr import SprBook

HERE = os.path.dirname(__file__)
with open(os.path.join(HERE, "..", "..", "packages", "spr", "vectors", "proposed.json"), encoding="utf-8") as _f:
    V = json.load(_f)


class SettlementGrade(unittest.TestCase):
    def setUp(self):
        self.dir, self.out = tempfile.mkdtemp(), tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)
        shutil.rmtree(self.out, ignore_errors=True)

    def test_every_case(self):
        for c in V["settlement_grade_cases"]:
            g = spr.check_settlement_grade(c["record"])
            self.assertEqual((g["grade"], g["ok"]), (c["grade"], c["ok"]), c["name"])

    def test_a_book_writes_the_grade_and_min_grade_lists_what_is_below(self):
        book = SprBook(dir=self.dir, agent_id="agt_ops", entity="Example Co")
        tx = "0x" + "ef" * 32
        book.seal(rail="x402", source_id=tx, amount_minor=10000, currency="USDC", evidence_type="onchain", network="base", counterparty="Data Co")
        book.seal(rail="stripe", source_id="pi_g_1", amount_minor=2500, currency="USD", counterparty="Tools Inc", confirmed_by="stripe")
        alone = book.seal(rail="stripe", source_id="pi_g_2", amount_minor=1800, currency="USD", counterparty="Tools Inc")
        book.export_package(self.out, overwrite=True)
        v = spr.verify_folder(self.out, min_grade="rail_confirmed")
        self.assertTrue(v["ok"], [r for r in v["results"] if not r["ok"]])
        self.assertEqual(v["settlement"]["counts"], {"self_reported": 1, "rail_confirmed": 1, "rail_anchored": 1})
        self.assertEqual([x["record_id"] for x in v["settlement"]["below"]], [alone["record_id"]])
        r = subprocess.run([sys.executable, "-m", "spr", self.out, "--min-grade", "rail_confirmed"], capture_output=True, text=True, cwd=os.path.join(HERE, ".."))
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("Settlement grades (RFC 0009, proposed): 1 rail-anchored, 1 rail-confirmed, 1 self-reported; 1 outflow below rail_confirmed.", r.stdout)


if __name__ == "__main__":
    unittest.main()
