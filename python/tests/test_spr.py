"""python -m unittest discover -s tests   (from python/)"""
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives.asymmetric import ec

import spr
from spr import SprBook

VECTORS = os.path.join(os.path.dirname(__file__), "..", "..", "packages", "spr", "vectors", "vectors.json")


class Vectors(unittest.TestCase):
    def test_every_vector(self):
        with open(VECTORS, encoding="utf-8") as f:
            out = spr.run_vectors(json.load(f))
        self.assertEqual(out["failed"], 0, [r for r in out["results"] if not r["ok"]])

    def test_packed_vectors_are_the_repository_vectors(self):
        packed = os.path.join(os.path.dirname(spr.__file__), "vectors.json")
        with open(VECTORS, encoding="utf-8") as a, open(packed, encoding="utf-8") as b:
            self.assertEqual(json.load(a), json.load(b))

    def test_two_transfers_in_one_transaction(self):
        # SPR 0.7.1 (RFC 0010): each transfer of a batch transaction is its own payment, named by source_item.
        import hashlib
        from spr.format import check_record, check_record_set
        tx = "0x" + "ab" * 32
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_batch", entity="Example Co")
            a = book.seal(rail="x402", source_id=tx, source_item="18", amount_minor=20000, currency="USDC", occurred_at="2026-12-31T21:39:42Z")
            b = book.seal(rail="x402", source_id=tx, source_item=20, amount_minor=20000, currency="USDC", occurred_at="2026-12-31T21:39:42Z")
            self.assertNotEqual(a["record_id"], b["record_id"])
            payloads = [r["payload"] for r in book.records]
            self.assertEqual([p["source"]["item"] for p in payloads], ["18", "20"])
            self.assertTrue(all(check_record(p)["ok"] for p in payloads))
            self.assertTrue(check_record_set(payloads)["ok"])
            with self.assertRaises(ValueError):
                book.seal(rail="x402", source_id=tx, amount_minor=20000, currency="USDC")
            other = "0x" + "cd" * 32
            c = book.seal(rail="x402", source_id=other, amount_minor=500, currency="USDC", occurred_at="2026-12-31T21:40:00Z")
            expected = "LR-X402-" + hashlib.sha256(f"Example Co:x402:{other}".encode()).hexdigest()[:10].upper() + "-v1"
            self.assertEqual(c["record_id"], expected)

    def test_authorization_reference(self):
        # SPR 0.7.2: an AP2 purchase names its Checkout Receipt reference, the same value as the JavaScript helper's.
        import base64, hashlib
        from spr.format import check_record
        from spr.ucp import ap2_checkout_mandate_reference, AP2_CHECKOUT_MANDATE_SCHEME
        jwt = "eyJhbGciOiJFUzI1NiJ9.eyJjaGVja291dF9oYXNoIjoiYWJjIn0.c2lnbmF0dXJl"
        pres = "eyJvcGVuIjp0cnVlfQ.e30.c2ln~WyJhIiwiYiJd~~" + jwt + "~WyJzYWx0IiwiaXRlbSIsMV0~eyJhbGciOiJFUzI1NiJ9.eyJub25jZSI6IjEifQ.a2I"
        ref = ap2_checkout_mandate_reference(pres)
        self.assertEqual(ref["scheme"], AP2_CHECKOUT_MANDATE_SCHEME)
        self.assertEqual(ref["value"], base64.urlsafe_b64encode(hashlib.sha256(jwt.encode()).digest()).rstrip(b"=").decode())
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_office", entity="Example Co")
            book.seal(rail="card", source_id="ch_3Q1", amount_minor=4299, currency="USD", occurred_at="2027-01-01T18:00:00Z")
            r = book.seal(rail="card", source_id="ch_3Q1", amount_minor=4299, currency="USD", occurred_at="2027-01-01T18:00:00Z", authorization_reference=ref)
            self.assertEqual(r["status"], "new_version")
            p = book.records[-1]["payload"]
            self.assertEqual(p["authorization_reference"], ref)
            self.assertTrue(check_record(p)["ok"])
            with self.assertRaises(ValueError):
                book.seal(rail="card", source_id="ch_3Q2", amount_minor=1, currency="USD", authorization_reference={"scheme": "AP2", "value": "x y"})

    def test_python_default_key_order_is_not_spr(self):
        d = {"￿": 1, "\U0001F600": 2, "a": 3, "": 4}
        self.assertNotEqual(json.dumps(d, sort_keys=True, separators=(",", ":"), ensure_ascii=False), spr.canonicalize(d))


class Book(unittest.TestCase):
    def test_declare_check_seal_label_export(self):
        with tempfile.TemporaryDirectory() as d:
            t = [datetime(2026, 10, 28, 15, 0, tzinfo=timezone.utc)]
            book = SprBook(dir=d, agent_id="agt_py", entity="Example Co", time_zone="America/Los_Angeles", now=lambda: t[0])
            intent = book.declare(purpose="Market data for the pricing model", max_amount_minor=300000, currency="usdc")
            nonce = book.nonce_for(intent["intent_id"])
            self.assertEqual(book.check_payment(250000, "USDC", nonce=nonce)["decision"], "approve")
            self.assertEqual(book.check_payment(300001, "USDC", nonce=nonce)["decision"], "decline")
            t[0] = t[0] + timedelta(minutes=5)
            r = book.seal(rail="x402", source_id="0x" + "AB" * 32, amount_minor=250000, currency="USDC", occurred_at="2026-10-28T08:04:05-07:00", nonce=nonce)
            self.assertEqual((r["status"], r["binding"], r["within_consent"]), ("recorded", "bound", True))
            self.assertEqual(book.get_intent(intent["intent_id"])["status"], "matched")
            self.assertTrue(book.verify_record(r["record_id"])["ok"])
            again = book.seal(rail="x402", source_id="0x" + "ab" * 32, amount_minor=250000, currency="USDC", occurred_at="2026-10-28T15:04:05Z", nonce=nonce)
            self.assertEqual(again["status"], "unchanged")
            args = dict(rail="x402", source_id="0x" + "ab" * 32, amount_minor=240000, currency="USDC", occurred_at="2026-10-28T15:04:05Z", nonce=nonce)
            # A different amount for a payment already sealed is refused unless it says why.
            clash = book.seal(**args)
            self.assertEqual((clash["status"], clash["sealed"]), ("conflict", False))
            self.assertEqual(clash["differs"][0]["field"], "amount_minor")
            self.assertEqual(len(book.records), 1)
            v2 = book.seal(**args, correction={"reason": "The seller refunded 0.01 USDC before settlement"})
            self.assertTrue(v2["record_id"].endswith("-v2"))
            self.assertEqual(book.records[-1]["payload"]["correction"]["reason"], "The seller refunded 0.01 USDC before settlement")
            label = book.label(v2["record_id"], counterparty="Data Example Ltd", product={"code": "data_access", "label": "Data access"})
            cp = ec.generate_private_key(ec.SECP256R1())
            n = cp.public_key().public_numbers()
            b64 = lambda i: spr.format._b64u(i.to_bytes(32, "big"))
            jwk = {"kty": "EC", "crv": "P-256", "x": b64(n.x), "y": b64(n.y)}
            self.assertEqual(book.counterparty_signature(label["label_id"], jwk, spr.sign_label(cp, label["label_id"], label["shared_sha256"]))["state"], "agreed")
            out = book.export_package(os.path.join(d, "export"))
            self.assertTrue(out["verified"], out)
            p = os.path.join(d, "export", "records.jsonl")
            with open(p, encoding="utf-8") as f:
                text = f.read().replace('"amount_minor":240000', '"amount_minor":24')
            with open(p, "w", encoding="utf-8") as f:
                f.write(text)
            self.assertFalse(spr.verify_folder(os.path.join(d, "export"))["ok"])


class SendToLuca(unittest.TestCase):
    def test_the_book_goes_as_a_package_that_checks_and_a_refusal_is_an_error(self):
        import http.server
        import threading
        seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                seen.append((self.path, self.headers["authorization"], body))
                if self.headers["authorization"] == "Bearer moved":
                    self.send_response(302)
                    self.send_header("location", "http://elsewhere.example/v1/spr/import")
                    self.end_headers()
                    return
                refused = self.headers["authorization"] == "Bearer bad"
                out = json.dumps({"error": "Key is not registered with Luca"} if refused else {"import_id": "spi_1", "created": 1}).encode()
                self.send_response(403 if refused else 201)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *a):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            with tempfile.TemporaryDirectory() as d:
                book = SprBook(dir=d, agent_id="agt_research", entity="Example Co")
                book.seal(rail="stripe", source_id="pi_1", amount_minor=4900, currency="USD")
                # Plain HTTP is refused, even to this computer, unless local development is asked for.
                with self.assertRaises(ValueError):
                    book.send_to_luca(url=url, api_key="k_1")
                with self.assertRaises(ValueError):
                    book.send_to_luca(url="http://luca.example", api_key="k_1")
                self.assertEqual(seen, [])
                os.environ["LUCA_ALLOW_INSECURE_LOCAL"] = "1"
                self.addCleanup(os.environ.pop, "LUCA_ALLOW_INSECURE_LOCAL", None)
                self.assertEqual(book.send_to_luca(url=url, api_key="k_1")["created"], 1)
                path, auth, body = seen[0]
                self.assertEqual((path, auth), ("/v1/spr/import", "Bearer k_1"))
                files = body["files"]
                self.assertEqual(sorted(files), ["keys.jsonl", "manifest.json", "records.jsonl"])
                self.assertTrue(spr.verify_package(lambda n: files[n].encode() if n in files else None)["ok"])
                self.assertFalse(any("PRIVATE KEY" in t for t in files.values()))
                book.register_with_luca("ent_1", url=url, api_key="k_fin")
                self.assertEqual(seen[1][2]["public_pem"], book.public_key()["public_pem"])
                with self.assertRaises(spr.LucaError) as e:
                    book.send_to_luca(url=url, api_key="bad")
                self.assertEqual(e.exception.status, 403)
                with self.assertRaises(spr.LucaError) as e:
                    book.send_to_luca(url=url, api_key="moved")
                self.assertIn("redirect", str(e.exception))
        finally:
            server.shutdown()


if __name__ == "__main__":
    unittest.main()


class Times(unittest.TestCase):
    def test_a_time_without_its_offset_is_refused_and_the_accounting_date_follows_the_book(self):
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_py", entity="Example Co")
            with self.assertRaises(ValueError) as e:
                book.seal(rail="stripe", source_id="pi_1", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00")
            self.assertIn("offset", str(e.exception))
            self.assertEqual(book.records, [])
            # 23:30 in Los Angeles is the next day in UTC, the default.
            r = book.seal(rail="stripe", source_id="pi_2", amount_minor=100, currency="USD", occurred_at="2026-10-28T23:30:00-07:00")
            p = book.records[-1]["payload"]
            self.assertEqual((p["occurred_at"], p["time_zone"], p["settled_on"]), ("2026-10-29T06:30:00Z", "UTC", "2026-10-29"))
        with tempfile.TemporaryDirectory() as d:
            la = SprBook(dir=d, agent_id="agt_py", entity="Example Co", time_zone="America/Los_Angeles")
            la.seal(rail="stripe", source_id="pi_2", amount_minor=100, currency="USD", occurred_at="2026-10-28T23:30:00-07:00")
            self.assertEqual(la.records[-1]["payload"]["settled_on"], "2026-10-28")
            # No time given: the record says so, and a retry keeps the first time.
            first = la.seal(rail="stripe", source_id="pi_3", amount_minor=100, currency="USD")
            self.assertEqual(la.records[-1]["payload"]["occurred_at_source"], "not given: the time the book sealed it")
            self.assertEqual(la.seal(rail="stripe", source_id="pi_3", amount_minor=100, currency="USD")["status"], "unchanged")


class Authority(unittest.TestCase):
    def test_the_books_own_limits_are_reported_as_self_declared(self):
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_py", entity="Example Co")
            i = book.declare(purpose="Data", max_amount_minor=500, currency="USD")
            self.assertEqual((i["decision"], i["authority"]), ("none", "none"))
            with open(os.path.join(d, "mandate.json"), "w") as f:
                json.dump({"currency": "USD", "max_per_payment_minor": 1000}, f)
            c = book.check_payment(400, "USD", intent_id=i["intent_id"])
            self.assertEqual((c["decision"], c["authority"]), ("approve", "self-declared"))


class BookFolder(unittest.TestCase):
    def test_a_books_own_folder_checks_as_a_book_and_a_package_with_the_key_fails(self):
        import shutil
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_py", entity="Example Co")
            book.seal(rail="stripe", source_id="pi_1", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            out = spr.verify_folder(d)
            self.assertEqual((out["kind"], out["ok"]), ("book", True), out)
            self.assertIn("share an export", out["results"][0]["what"])
            exp = os.path.join(d, "export")
            book.export_package(exp)
            self.assertEqual(spr.verify_folder(exp)["kind"], "package")
            shutil.copyfile(os.path.join(d, "key.pem"), os.path.join(exp, "key.pem"))
            leaked = spr.verify_folder(exp)
            self.assertFalse(leaked["ok"])
            self.assertTrue(any(r["what"] == "the package holds no private key" and not r["ok"] for r in leaked["results"]))


class OneWriter(unittest.TestCase):
    def test_four_processes_sealing_into_one_book_lose_nothing(self):
        import subprocess
        import sys
        here = os.path.dirname(os.path.dirname(os.path.abspath(spr.__file__)))
        code = (
            "import sys; from spr import SprBook\n"
            "d, who = sys.argv[1], sys.argv[2]\n"
            "b = SprBook(dir=d, agent_id='agt_many', entity='Example Co')\n"
            "for k in range(40):\n"
            "    b.seal(rail='stripe', source_id=f'{who}-{k}', amount_minor=100 + k, currency='USD', occurred_at='2026-10-28T12:00:00Z')\n"
            "    b.seal(rail='stripe', source_id=f'shared-{k % 10}', amount_minor=1 if who == 'w0' else 2, currency='USD', occurred_at='2026-10-28T12:00:00Z')\n"
        )
        with tempfile.TemporaryDirectory() as d:
            SprBook(dir=d, agent_id="agt_many", entity="Example Co")
            ps = [subprocess.Popen([sys.executable, "-c", code, d, w], cwd=here) for w in ["w0", "w1", "w2", "w3"]]
            self.assertEqual([p.wait() for p in ps], [0, 0, 0, 0])
            with open(os.path.join(d, "records.jsonl"), encoding="utf-8") as f:
                rows = [json.loads(l) for l in f if l.strip()]
            self.assertEqual(len(rows), 4 * 40 + 10)
            self.assertEqual(len({r["payload"]["record_id"] for r in rows}), len(rows))
            self.assertTrue(spr.verify_folder(d)["ok"])


class Rotation(unittest.TestCase):
    def test_the_new_key_is_handed_over_and_old_records_still_check(self):
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_rot", entity="Example Co")
            other = SprBook(dir=d, agent_id="agt_rot", entity="Example Co")
            r1 = book.seal(rail="stripe", source_id="pi_1", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            r = book.rotate_key(reason="Yearly rotation")
            self.assertTrue(book.verify_record(r1["record_id"])["ok"])
            r2 = other.seal(rail="stripe", source_id="pi_2", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            self.assertEqual(r2["seal"]["key_id"], r["to"])
            v = spr.verify_folder(d)
            self.assertTrue(v["ok"], v)
            self.assertTrue(any(x["what"] == f"key {r['to']} was handed over by key {r['from']}, which sealed the handover" for x in v["results"]))
            p = os.path.join(d, "keys.jsonl")
            with open(p, encoding="utf-8") as f:
                text = f.read()
            with open(p, "w", encoding="utf-8") as f:
                f.write(text.replace("Yearly rotation", "Forged"))
            self.assertFalse(spr.verify_folder(d)["ok"])


class LargeBook(unittest.TestCase):
    def test_parts_each_check_on_their_own(self):
        import time as _t
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_big", entity="Example Co")

            # Three batches of 50 into a nearly empty book, then three into the 1,600-record book; the fastest batch of
            # each is compared, so a slow or busy machine slows both and only a cost that grows with the book fails.
            def batch(tag):
                t = _t.perf_counter()
                for k in range(50):
                    book.seal(rail="stripe", source_id=f"pi_{tag}_{k}", amount_minor=1, currency="USD", occurred_at="2026-10-28T12:00:00Z")
                return _t.perf_counter() - t

            early = min(batch(f"early{n}") for n in range(3))
            for k in range(1300):
                book.seal(rail="stripe", source_id=f"pi_{k}", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            late = min(batch(f"late{n}") for n in range(3))
            self.assertLess(late, early * 3 + 0.25, f"the fastest of 3 batches of 50 seals took {early:.3f} s early and {late:.3f} s late")
            parts = book.package_parts(max_records=500)
            self.assertEqual(len(parts), 4)
            for p in parts:
                self.assertTrue(spr.verify_package(lambda n, p=p: p[n].encode() if n in p else None)["ok"])


class GroupOne(unittest.TestCase):
    def test_whose_package_it_is(self):
        with tempfile.TemporaryDirectory() as d:
            company = SprBook(dir=os.path.join(d, "company"), agent_id="agt", entity="Example Co")
            company.seal(rail="stripe", source_id="pi_1", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            forger = SprBook(dir=os.path.join(d, "forger"), agent_id="agt", entity="Example Co")
            forger.seal(rail="stripe", source_id="pi_1", amount_minor=999999, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            forger.export_package(os.path.join(d, "forged"))
            loose = spr.verify_folder(os.path.join(d, "forged"))
            self.assertEqual((loose["ok"], loose["trust"]), (True, "consistency-only"))
            pem = company.public_key()["public_pem"]
            strict = spr.verify_folder(os.path.join(d, "forged"), [pem])
            self.assertEqual((strict["ok"], strict["trust"]), (False, "untrusted"))
            company.export_package(os.path.join(d, "real"))
            self.assertEqual(spr.verify_folder(os.path.join(d, "real"), [company.key_id])["trust"], "expected-key")

    def test_the_checker_stays_inside_the_package(self):
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=os.path.join(d, "book"), agent_id="agt", entity="Example Co")
            book.seal(rail="stripe", source_id="pi_1", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            with open(os.path.join(d, "secret.txt"), "w") as f:
                f.write("not part of any package")
            exp = os.path.join(d, "export")
            book.export_package(exp)
            with open(os.path.join(exp, "manifest.json"), encoding="utf-8") as f:
                m = json.load(f)
            for name in ["../secret.txt", os.path.join(d, "secret.txt"), "C:\\\\Windows\\\\win.ini", "sub/records.jsonl"]:
                m["package"]["files"].append({"name": name, "sha256": "0"})
            with open(os.path.join(exp, "manifest.json"), "w", encoding="utf-8") as f:
                json.dump(m, f)
            out = spr.verify_folder(exp)
            self.assertFalse(out["ok"])
            self.assertEqual(sum(1 for r in out["results"] if r["what"] == "the manifest names only the package's own files"), 4)
            self.assertFalse(any("secret.txt is the file" in r["what"] for r in out["results"]))
            exp2 = os.path.join(d, "export2")
            book.export_package(exp2)
            recs = os.path.join(exp2, "records.jsonl")
            os.replace(recs, os.path.join(d, "elsewhere.jsonl"))
            try:
                os.symlink(os.path.join(d, "elsewhere.jsonl"), recs)
            except OSError:
                return  # Windows lets only administrators and Developer Mode make links
            out2 = spr.verify_folder(exp2)
            self.assertFalse(out2["ok"])
            self.assertTrue(any("is a link" in r["detail"] for r in out2["results"]))

    def test_unknown_time_zone_is_refused_when_the_book_opens(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                SprBook(dir=d, agent_id="agt", entity="Example Co", time_zone="Mars/Olympus")
            self.assertEqual(SprBook(dir=d, agent_id="agt", entity="Example Co", time_zone="Europe/London").time_zone, "Europe/London")

    def test_synced_folders_test_keys_and_exports(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                SprBook(dir=os.path.join(d, "Dropbox", "books"), agent_id="agt", entity="Example Co")
            SprBook(dir=os.path.join(d, "Dropbox", "books"), agent_id="agt", entity="Example Co", allow_synced_folder=True)
            from cryptography.hazmat.primitives.asymmetric import ed25519
            test1 = ed25519.Ed25519PrivateKey.from_private_bytes(bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"))
            with self.assertRaises(ValueError):
                SprBook(dir=os.path.join(d, "t"), agent_id="agt", entity="Example Co", key=test1)
            book = SprBook(dir=os.path.join(d, "book"), agent_id="agt", entity="Example Co")
            book.seal(rail="stripe", source_id="pi_1", amount_minor=100, currency="USD", occurred_at="2026-10-28T12:00:00Z")
            book.export_package(os.path.join(d, "e"))
            with self.assertRaises(ValueError):
                book.export_package(os.path.join(d, "e"))
            self.assertTrue(book.export_package(os.path.join(d, "e"), overwrite=True)["verified"])
            with self.assertRaises(ValueError):
                book.export_package(os.path.join(d, "book"))


class Crashes(unittest.TestCase):
    def test_a_torn_last_line_is_set_aside_and_the_book_opens(self):
        with tempfile.TemporaryDirectory() as d:
            at = "2026-10-31T12:00:00Z"
            SprBook(dir=d, agent_id="agt_torn", entity="Example Co").seal(rail="stripe", source_id="pi_one", amount_minor=100, currency="USD", occurred_at=at)
            with open(os.path.join(d, "records.jsonl"), "a", encoding="utf-8") as f:
                f.write('{"payload":{"record_id":"LR-HALF')
            book = SprBook(dir=d, agent_id="agt_torn", entity="Example Co")
            self.assertEqual(book.seal(rail="stripe", source_id="pi_two", amount_minor=200, currency="USD", occurred_at=at)["status"], "recorded")
            with open(os.path.join(d, "records.jsonl"), encoding="utf-8") as f:
                self.assertEqual(len([json.loads(l) for l in f.read().strip().split("\n")]), 2)
            with open(os.path.join(d, "records.jsonl.torn"), encoding="utf-8") as f:
                self.assertEqual(f.read(), '{"payload":{"record_id":"LR-HALF\n')
            self.assertEqual(len(SprBook(dir=d, agent_id="agt_torn", entity="Example Co").list_records()), 2)

    @unittest.skipIf(os.name == "nt", "on Windows a crashed lock is taken back after 30 seconds")
    def test_a_lock_left_by_an_ended_process_is_taken_back(self):
        import socket
        import subprocess
        import sys
        import time
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=d, agent_id="agt_lock", entity="Example Co")
            p = subprocess.Popen([sys.executable, "-c", ""])
            p.wait()
            with open(os.path.join(d, "book.lock"), "w", encoding="utf-8") as f:
                json.dump({"pid": p.pid, "host": socket.gethostname(), "at": "2026-10-31T12:00:00Z"}, f)
            t0 = time.monotonic()
            self.assertEqual(book.seal(rail="stripe", source_id="pi_lock", amount_minor=100, currency="USD", occurred_at="2026-10-31T12:00:00Z")["status"], "recorded")
            self.assertLess(time.monotonic() - t0, 5)


class MachinePaymentProfile(unittest.TestCase):
    def test_optional_facts_are_sealed_only_when_given(self):
        from datetime import datetime, timezone
        with tempfile.TemporaryDirectory() as d:
            plain = SprBook(dir=os.path.join(d, "plain"), agent_id="agt_p", entity="Example Co")
            pi = plain.get_intent(plain.declare(purpose="Plain", max_amount_minor=100, currency="USD")["intent_id"])
            self.assertEqual(pi["agent"], {"id": "agt_p", "owner": None})
            self.assertFalse(any(k in pi for k in ("principal", "mandate", "product")))

            bd = os.path.join(d, "book")
            book = SprBook(dir=bd, agent_id="agt_research", entity="Northwind Analytics", agent_type="autonomous-agent", agent_provider="Example Corporation",
                           agent_version="2.3.0", entity_type="organization", entity_identifier="lei:5493001KJTIIGC8Y1R12")
            with open(os.path.join(bd, "mandate.json"), "w", encoding="utf-8") as f:
                json.dump({"mandate_id": "mandate-2026-00418", "issuer": "Northwind Analytics", "scope": "data-acquisition", "currency": "USDC", "max_per_payment_minor": 50000000}, f)
            i = book.declare(purpose="Market data for the weekly pricing report", product="pro-monthly", max_amount_minor=30000000, currency="USDC")
            ip = book.get_intent(i["intent_id"])
            self.assertEqual(ip["agent"], {"id": "agt_research", "owner": None, "type": "autonomous-agent", "provider": "Example Corporation", "version": "2.3.0"})
            self.assertEqual(ip["principal"], {"type": "organization", "identifier": {"scheme": "lei", "value": "5493001KJTIIGC8Y1R12"}})
            self.assertEqual(ip["mandate"]["issuer"], "Northwind Analytics")
            self.assertEqual(len(ip["mandate"]["sha256"]), 64)
            self.assertEqual(ip["product"], "pro-monthly")
            tx, sha = "0x" + "AB" * 32, "c" * 64
            at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            r = book.seal(rail="x402", source_id=tx, amount_minor=24000000, currency="USDC", occurred_at=at, intent_id=i["intent_id"],
                          network="base", evidence_type="onchain", settlement_provider="facilitator.example", counterparty_type="service",
                          counterparty_id="domain:veridian.example", receipt={"ref": "receipts/123.pdf", "sha256": sha})
            self.assertEqual(r["status"], "recorded")
            rec = book.records[-1]["payload"]
            self.assertEqual(rec["evidence"], {"kind": "onchain", "network": "base", "provider": "facilitator.example", "chain": "base", "tx_hash": tx.lower()})
            self.assertEqual(rec["counterparty_ref"], {"type": "service", "identifier": {"scheme": "domain", "value": "veridian.example"}})
            self.assertEqual(rec["receipt"], {"ref": "receipts/123.pdf", "sha256": sha, "kind": None})
            self.assertTrue(book.verify_record(r["record_id"])["ok"])


class PaymentRefs(unittest.TestCase):
    def test_order_and_processor_ids_are_sealed_and_can_be_added_later(self):
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=os.path.join(d, "book"), agent_id="agt_x", entity="Example Co")
            at = "2026-11-03T12:00:00Z"
            r = book.seal(rail="stripe", source_id="pi_1", amount_minor=1999, currency="USD", occurred_at=at)
            self.assertNotIn("payment_refs", book.records[-1]["payload"])
            # Added later, with no reason needed: a new version that keeps everything else.
            r2 = book.seal(rail="stripe", source_id="pi_1", amount_minor=1999, currency="USD", occurred_at=at, order_id=" ORD-1042 ")
            self.assertEqual(r2["status"], "new_version")
            self.assertEqual(book.records[-1]["payload"]["payment_refs"], {"order_id": "ORD-1042"})
            r3 = book.seal(rail="stripe", source_id="pi_1", amount_minor=1999, currency="USD", occurred_at=at, processor_transaction_id="ch_3Pz")
            self.assertEqual(book.records[-1]["payload"]["payment_refs"], {"order_id": "ORD-1042", "processor_transaction_id": "ch_3Pz"})
            # A retry without them keeps them; a different order ID is a correction and needs a reason.
            self.assertEqual(book.seal(rail="stripe", source_id="pi_1", amount_minor=1999, currency="USD", occurred_at=at)["status"], "unchanged")
            c = book.seal(rail="stripe", source_id="pi_1", amount_minor=1999, currency="USD", occurred_at=at, order_id="ORD-9999")
            self.assertEqual(c["status"], "conflict")
            self.assertEqual(book.seal(rail="stripe", source_id="pi_1", amount_minor=1999, currency="USD", occurred_at=at, order_id="ORD-9999",
                                       correction={"reason": "Wrong order"})["status"], "new_version")
            with self.assertRaises(ValueError):
                book.seal(rail="stripe", source_id="pi_2", amount_minor=1, currency="USD", occurred_at=at, order_id="x" * 201)
            self.assertTrue(book.verify_record(r3["record_id"])["ok"])


class PayeeAndDuplicates(unittest.TestCase):
    def test_payee_list_intent_payee_and_duplicates(self):
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=os.path.join(d, "book"), agent_id="agt_ap", entity="Example Co")
            at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            i1 = book.declare(purpose="Pay invoice INV-7 from Acme", max_amount_minor=50000, currency="USD", payee_id="domain:acme.example")
            bad = book.check_payment(amount_minor=42000, currency="USD", intent_id=i1["intent_id"], payee_id="wallet:0xBAD")
            self.assertEqual(bad["decision"], "decline")
            self.assertTrue(any(r.startswith("payee_matches_intent") for r in bad["reasons"]))
            c1 = book.check_payment(amount_minor=42000, currency="USD", intent_id=i1["intent_id"], payee_id="domain:ACME.example", invoice_ref="INV-7")
            self.assertEqual(c1["decision"], "approve", c1["reasons"])
            self.assertEqual(book.check_payment(amount_minor=42000, currency="USD", intent_id=i1["intent_id"], payee_id="domain:acme.example", invoice_ref="INV-7")["decision"], "approve")
            book.seal(rail="stripe", source_id="pi_inv7", amount_minor=42000, currency="USD", occurred_at=at, intent_id=i1["intent_id"],
                      counterparty="Acme", counterparty_id="domain:acme.example", invoice_ref="INV-7")
            self.assertEqual(book.records[-1]["payload"]["payment_refs"]["invoice_ref"], "INV-7")
            i2 = book.declare(purpose="Pay Acme invoice INV-7", max_amount_minor=50000, currency="USD")
            c2 = book.check_payment(amount_minor=42000, currency="USD", intent_id=i2["intent_id"], payee_id="domain:acme.example", invoice_ref=" INV-7 ")
            self.assertEqual(c2["decision"], "decline")
            self.assertTrue(any(r.startswith("not_already_paid: Invoice INV-7 was already paid: LR-STRIPE-") for r in c2["reasons"]))
            with open(os.path.join(d, "book", "mandate.json"), "w", encoding="utf-8") as f:
                json.dump({"mandate_id": "m-ap", "duplicate_window": "P1D", "payees": ["domain:acme.example", {"id": "wallet:0x59dd", "name": "Seller"}]}, f)
            i3 = book.declare(purpose="Pay Acme again", max_amount_minor=50000, currency="USD")
            c3 = book.check_payment(amount_minor=42000, currency="USD", intent_id=i3["intent_id"], payee_id="domain:acme.example")
            self.assertEqual(c3["decision"], "decline")
            self.assertTrue(any(r.startswith("not_a_repeat: The same amount to domain:acme.example within P1D") for r in c3["reasons"]))
            self.assertEqual(book.check_payment(amount_minor=41999, currency="USD", intent_id=i3["intent_id"], payee_id="domain:acme.example")["decision"], "approve")
            self.assertEqual(book.check_payment(amount_minor=100, currency="USD", intent_id=i3["intent_id"], payee_id="wallet:0x59DD")["decision"], "approve")
            off = book.check_payment(amount_minor=100, currency="USD", intent_id=i3["intent_id"], payee_id="wallet:0xother")
            self.assertTrue(any(r.startswith("approved_payee") for r in off["reasons"]))
            self.assertEqual(book.check_payment(amount_minor=100, currency="USD", intent_id=i3["intent_id"])["decision"], "decline")


class IntentCap(unittest.TestCase):
    def test_cap_counts_paid_and_approved_and_a_retry_once(self):
        from datetime import timedelta
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=os.path.join(d, "book"), agent_id="agt_cap", entity="Example Co")
            i = book.declare(purpose="Compute for the batch job", max_amount_minor=50000, currency="USD")
            ck = lambda **k: book.check_payment(currency="USD", intent_id=i["intent_id"], payee_id="domain:gpu.example", **k)
            self.assertEqual(ck(amount_minor=42000, invoice_ref="INV-1")["decision"], "approve")
            second = ck(amount_minor=42000, invoice_ref="INV-2")
            self.assertEqual(second["decision"], "decline")
            self.assertTrue(any("0 already paid and 42000 approved under the intent" in r for r in second["reasons"]), second["reasons"])
            self.assertEqual(ck(amount_minor=42000, invoice_ref="INV-1")["decision"], "approve")
            self.assertEqual(ck(amount_minor=41000, invoice_ref="INV-1")["decision"], "decline")
            j = book.declare(purpose="Data", max_amount_minor=5000, currency="USD")
            self.assertEqual(book.check_payment(amount_minor=5000, currency="USD", intent_id=j["intent_id"])["decision"], "approve")
            self.assertEqual(book.check_payment(amount_minor=5000, currency="USD", intent_id=j["intent_id"])["decision"], "decline")
            base = datetime.now(timezone.utc)
            t = lambda s: (base + timedelta(seconds=s)).isoformat().replace("+00:00", "Z")
            book.seal(rail="stripe", source_id="pi_cap1", amount_minor=42000, currency="USD", occurred_at=t(0), intent_id=i["intent_id"],
                      counterparty_id="domain:gpu.example", invoice_ref="INV-1")
            self.assertEqual(ck(amount_minor=8000, invoice_ref="INV-3")["decision"], "approve")
            self.assertEqual(ck(amount_minor=42000, invoice_ref="INV-1")["decision"], "decline")
            k = book.declare(purpose="Three payments", max_amount_minor=5000, currency="USD")
            got = [book.seal(rail="stripe", source_id=f"pi_k{n}", amount_minor=2000, currency="USD", occurred_at=t(n), intent_id=k["intent_id"])["within_consent"]
                   for n in (1, 2, 3)]
            self.assertEqual(got, [True, True, False])
            again = book.seal(rail="stripe", source_id="pi_k1", amount_minor=2000, currency="USD", occurred_at=t(1), intent_id=k["intent_id"])
            self.assertEqual(again["status"], "unchanged")

    def test_settlement_network(self):
        with tempfile.TemporaryDirectory() as d:
            book = SprBook(dir=os.path.join(d, "book"), agent_id="agt_net", entity="Example Co")
            tx = "0x" + "34" * 32
            book.seal(rail="x402", source_id=tx, amount_minor=100, currency="USDC", network="eip155:8453", evidence_type="onchain")
            self.assertEqual(book.records[-1]["payload"]["settlement_network"], "eip155:8453")
            self.assertTrue(spr.check_settlement_network(book.records[-1]["payload"])["ok"])
            with self.assertRaises(ValueError):
                book.seal(rail="x402", source_id="0x" + "56" * 32, amount_minor=100, currency="USDC", settlement_network="base")


class DisputePack(unittest.TestCase):
    def test_buyer_intent_authentication_and_the_dispute_pack(self):
        from spr import verify_folder
        with tempfile.TemporaryDirectory() as d:
            buyer = SprBook(dir=os.path.join(d, "buyer"), agent_id="agt_buyer", entity="Northwind Analytics")
            i = buyer.declare(purpose="Annual data licence from Example Store", max_amount_minor=25000, currency="USD", payee_id="domain:store.example")
            sealed = {"payload": buyer.intents[i["intent_id"]]["payload"], "seal": buyer.intents[i["intent_id"]]["seal"]}
            bkey = {"public_pem": buyer.public_key()["public_pem"], "entity": "Northwind Analytics"}
            shop = SprBook(dir=os.path.join(d, "shop"), agent_id="agt_checkout", entity="Example Store")
            at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            sale = dict(rail="stripe", source_id="pi_shop_1", amount_minor=19999, currency="USD", occurred_at=at, direction="inflow",
                        counterparty="Northwind Analytics", order_id="ORD-1042", processor_transaction_id="ch_3PzSHOP")
            tampered = {"payload": {**sealed["payload"], "max_amount_minor": 99999}, "seal": sealed["seal"]}
            with self.assertRaisesRegex(ValueError, "does not check"):
                shop.seal(**sale, buyer_intent=tampered, buyer_key=bkey)
            with self.assertRaisesRegex(ValueError, "not by the buyer key given"):
                shop.seal(**sale, buyer_intent=sealed, buyer_key={"public_pem": shop.public_key()["public_pem"]})
            with self.assertRaisesRegex(ValueError, "method is one of"):
                shop.seal(**{**sale, "source_id": "pi_x"}, buyer_authentication={"method": "fax", "result": "ok"})
            self.assertEqual(len(shop.list_records()), 0)
            r = shop.seal(**sale, buyer_intent=sealed, buyer_key=bkey,
                          buyer_authentication={"method": "3ds", "result": "authenticated", "reference": "3ds-tx-77f1", "eci": "05", "provider": "Stripe", "at": at})
            rec = shop.records[-1]["payload"]
            self.assertEqual(rec["buyer_intent"]["key_id"], buyer.key_id)
            self.assertTrue(rec["buyer_intent"]["within_intent"])
            out = shop.export_dispute_pack(r["record_id"], os.path.join(d, "dispute"), delivery={"method": "digital", "delivered_at": at, "reference": "download-5521"})
            self.assertTrue(out["verified"], out)
            self.assertIn("order ORD-1042, processor transaction ch_3PzSHOP", out["summary"])
            self.assertIn("Northwind Analytics, through its agent agt_buyer", out["summary"])
            self.assertIn("Buyer authentication: 3ds, authenticated, reference 3ds-tx-77f1, ECI 05, by Stripe", out["summary"])
            v = verify_folder(os.path.join(d, "dispute"), [shop.key_id], [buyer.key_id])
            self.assertTrue(v["ok"], [x for x in v["results"] if not x["ok"]])
            self.assertEqual(v["buyer_signers"], [buyer.key_id])
            self.assertFalse(verify_folder(os.path.join(d, "dispute"), [shop.key_id], [shop.key_id])["ok"])
            with open(os.path.join(d, "dispute", "summary.txt"), "a", encoding="utf-8") as f:
                f.write("Also: approved by the bank.\n")
            self.assertFalse(verify_folder(os.path.join(d, "dispute"), [shop.key_id])["ok"])
            self.assertTrue(shop.export_package(os.path.join(d, "shop-export"))["verified"])
            r2 = shop.seal(**{**sale, "source_id": "pi_shop_2", "amount_minor": 30000}, buyer_intent=sealed, buyer_key=bkey)
            self.assertFalse(shop.records[-1]["payload"]["buyer_intent"]["within_intent"])
            self.assertIn("FAILED within intent cap", shop.export_dispute_pack(r2["record_id"], os.path.join(d, "dispute2"))["summary"])
            shop.seal(**{**sale, "source_id": "pi_shop_3"})
            self.assertEqual(shop.seal(**{**sale, "source_id": "pi_shop_3"}, buyer_intent=sealed, buyer_key=bkey)["status"], "new_version")

