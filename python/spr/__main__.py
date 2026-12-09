"""python -m spr <package folder> [--key <public key file or key ID>]... [--buyer-key <public key file or key ID>]... [--closing-key <public key file or key ID>]... [--tsa-cert <certificate file>]... [--keys-document <file>] [--min-grade <grade>] [--consent] [--key-windows] [--json]  |  python -m spr --vectors [--proposed] [<vectors.json>] [--json]

Without --key the result shows the package is consistent with the keys it carries: anyone can make a consistent
package with a key of their own. With the company's public key (from the company, not from the package), every seal
must be by that key or a key it handed over to. With --buyer-key, every buyer's intent in a merchant's package must be
sealed by that buyer key. With --vectors and no file, the vectors packed with this package run; with --proposed, the
vectors of RFCs still open for comment.

The consent rules (RFC 0002) are worked out from the sealed facts, and every payment that breaks one is listed by rule ID.
Each period statement must be sealed by a key the company gave the closing role (RFC 0003, rule P7); with --closing-key
(finance's public key, from finance), every statement must be sealed by that key.
Exit code 0 when every check passes, 1 when a check fails, 2 when the command is wrong. With --consent, also 3 when the
package is intact but a payment breaks a consent rule, an outflow has no intent, or a period was not closed by a closing
key. Keys may carry a window (RFC 0008, proposed): a seal whose payload's time falls outside its key's window carries no
weight and is listed; an RFC 3161 anchor proves a time only under a time-stamp authority certificate you give with
--tsa-cert. --keys-document takes the company's published key list (/.well-known/spr-keys.json, from its own domain):
its windows replace the package's own, and its keys are the expected keys unless --key is given. With --key-windows, also 3 when a seal carries no weight. Without these flags the findings are listed and
counted, and the code stays 0, since a book may truthfully hold them. A record may state its settlement grade (RFC 0009,
proposed); one that claims more than its facts show fails. With --min-grade, outflows below that grade are listed and the
exit code is 3 when there are any."""
import json
import os
import re
import sys

from . import run_vectors, verify_folder
from .format import _certificate
from .format import RULES_NEEDING_AN_INTENT, SETTLEMENT_GRADES, consent_summary, key_window_summary, period_summary, settlement_line

args = sys.argv[1:]
as_json = "--json" in args
keys, buyers, closers, tsa_files, rest, i = [], [], [], [], [], 0
doc_file = None
min_grade = None
while i < len(args):
    if args[i] == "--min-grade":
        if i + 1 >= len(args) or args[i + 1] not in SETTLEMENT_GRADES:
            print(f"--min-grade is one of {', '.join(SETTLEMENT_GRADES)}")
            sys.exit(2)
        min_grade = args[i + 1]
        i += 2
        continue
    if args[i] == "--keys-document":
        if i + 1 >= len(args):
            print("--keys-document needs a file")
            sys.exit(2)
        doc_file = args[i + 1]
        i += 2
        continue
    if args[i] == "--tsa-cert":
        if i + 1 >= len(args):
            print("--tsa-cert needs a certificate file")
            sys.exit(2)
        tsa_files.append(args[i + 1])
        i += 2
        continue
    if args[i] in ("--key", "--buyer-key", "--closing-key"):
        if i + 1 >= len(args):
            print(f"{args[i]} needs a public key file or a key ID")
            sys.exit(2)
        (keys if args[i] == "--key" else buyers if args[i] == "--buyer-key" else closers).append(args[i + 1])
        i += 2
        continue
    if not args[i].startswith("--"):
        rest.append(args[i])
    i += 1
if "--vectors" in args:
    path = rest[0] if rest else os.path.join(os.path.dirname(__file__), "proposed.json" if "--proposed" in args else "vectors.json")
    if not os.path.exists(path):
        print(f"No test vectors at {path}; give the path to a vectors.json")
        sys.exit(2)
    with open(path, encoding="utf-8") as f:
        out = run_vectors(json.load(f))
else:
    if not rest:
        print(__doc__)
        sys.exit(2)
    def load(ks):
        got = []
        for k in ks:
            if re.fullmatch(r"ed25519:[0-9a-f]{16}", k):
                got.append(k)
            else:
                with open(k, encoding="utf-8") as f:
                    got.append(f.read())
        return got
    tsa_certs = []
    for f in tsa_files:
        try:
            with open(f, "rb") as fh:
                tsa_certs.append(_certificate(fh.read()))
        except Exception as e:
            print(f"--tsa-cert: {e}")
            sys.exit(2)
    keys_document = None
    if doc_file:
        try:
            with open(doc_file, encoding="utf-8") as fh:
                keys_document = json.load(fh)
        except Exception as e:
            print(f"--keys-document: {e}")
            sys.exit(2)
    out = verify_folder(rest[0], load(keys), load(buyers), load(closers), tsa_certs, keys_document, min_grade)
if as_json:
    print(json.dumps(out, indent=2))
else:
    if "signers" in out:
        print(f"  Sealed by: {', '.join(out['signers']) or 'nothing sealed'}")
    for r in out["results"]:
        print(f"  {'PASS' if r['ok'] else 'FAIL'}  {r['what']}" + ("" if r["ok"] or not r["detail"] else f"\n        {r['detail']}"))
    trust = out.get("trust")
    tail = ("" if trust is None else
            " · NOT sealed by the company key you gave" if trust == "untrusted" else
            " · the package fails these checks" if out["failed"] else
            " · verified against the company key you gave" if trust == "expected-key" else
            " · consistency only: these checks use the keys inside the package; pass --key with the company's public key to check whose it is")
    print(f"\n{out['passed']} passed, {out['failed']} failed{tail}")
    consent = out.get("consent")
    if consent:
        # Listed, and counted on the last line, whatever the exit code.
        bare = set(consent.get("no_intent") or [])
        if consent["violations"] or consent["unverified"]:
            print("\n  Consent rules (RFC 0002, proposed)")
        for x in consent["violations"]:
            print(f"  BREAKS     rule {x['rule']} ({x['name']}): {x.get('record_id') or 'intent ' + str(x.get('intent_id'))}\n        {x['detail']}")
        for rid in consent.get("no_intent") or []:
            why = next((x["detail"] for x in consent["unverified"] if x.get("record_id") == rid), "")
            print(f"  NO INTENT  {rid}: rules {', '.join(RULES_NEEDING_AN_INTENT)} unsettled\n        {why}")
        for x in consent["unverified"]:
            if x.get("record_id") not in bare:
                print(f"  UNSETTLED  rule {x['rule']} ({x['name']}): {x['record_id']}\n        {x['detail']}")
        pf = (out.get("periods") or {}).get("findings") or []
        if pf:
            print("\n  Period statements (RFC 0003, proposed)")
        for x in pf:
            print(f"  NOT CLOSED BY A CLOSING KEY  {x['from']} to {x['to']} (rule P7)\n        {x['detail']}")
        kw = out.get("key_windows") or {"findings": [], "anchors": []}
        if kw["findings"] or kw["anchors"]:
            print("\n  Key windows and anchors (RFC 0008, proposed)")
        for x in kw["anchors"]:
            print(f"  ANCHOR     {x['what']}: {x['anchor']}" + (f" {x['anchor_time']}" if x.get("anchor_time") else "") + (f"\n        {x['detail']}" if x.get("detail") else ""))
        for x in kw["findings"]:
            print(f"  NO WEIGHT  {x['what']}, sealed by key {x['key_id']}\n        {x['detail']}")
        st = out.get("settlement")
        for x in (st or {}).get("below") or []:
            print(f"  BELOW GRADE  record {x['record_id']}: {x['grade']}, below {min_grade}")
        sl = settlement_line(st)
        if sl:
            print(sl)
        ks = key_window_summary(kw, "--key-windows" in args)
        if ks:
            print(ks)
        print(consent_summary(consent, "--consent" in args))
        ps = period_summary(out.get("periods"), "--consent" in args)
        if ps:
            print(ps)
# With --consent, any finding a book may hold exits with 3: a broken consent rule, an outflow with no intent, or a period
# not closed by a closing key.
c = out.get("consent") or {}
findings = len(c.get("violations") or []) + len(c.get("no_intent") or []) + len((out.get("periods") or {}).get("findings") or [])
weightless = len((out.get("key_windows") or {}).get("findings") or [])
below = len((out.get("settlement") or {}).get("below") or [])
sys.exit(1 if out["failed"] else 3 if ("--consent" in args and findings) or ("--key-windows" in args and weightless) or (min_grade and below) else 0)
