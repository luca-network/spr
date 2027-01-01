"""SPR, the Sealed Payment Record (lib/spr/SPEC.md), in Python. Apache-2.0.

The same answers as the JavaScript reference library on every test vector: canonical JSON, hashes, seals and
key IDs, Merkle roots and paths, the intent nonce, two-sided labels, the core fields of records and
intents, and the check of a package. Needs the `cryptography` package.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
from typing import Any, Callable, Optional

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature

SPEC_VERSION = "spr/draft-1"
MAX_SAFE = 2**53 - 1

# ---- 1. canonical JSON ---------------------------------------------------------------------------------
# Object members sorted by UTF-16 code unit (not by code point, Python's default), no whitespace, strings
# written as JavaScript's JSON.stringify writes them, and safe integers only.
_ESC = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def _string(s: str) -> str:
    out = ['"']
    for ch in s:
        o = ord(ch)
        if ch in _ESC:
            out.append(_ESC[ch])
        elif o < 0x20 or 0xD800 <= o <= 0xDFFF:   # control characters and lone surrogates
            out.append("\\u%04x" % o)
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _utf16_key(k: str) -> bytes:
    return k.encode("utf-16-be", "surrogatepass")


def canonicalize(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        if abs(v) > MAX_SAFE:
            raise ValueError(f"canonicalize: only safe integers can be signed, got {v}")
        return str(v)
    if isinstance(v, float):
        # A JSON reader in JavaScript reads 2.0 as the integer 2; anything with a fraction is refused.
        if v.is_integer() and abs(v) <= MAX_SAFE:
            return str(int(v))
        raise ValueError(f"canonicalize: only safe integers can be signed, got {v}")
    if isinstance(v, str):
        return _string(v)
    if isinstance(v, (list, tuple)):
        return "[" + ",".join(canonicalize(x) for x in v) + "]"
    if isinstance(v, dict):
        keys = sorted(v.keys(), key=_utf16_key)
        return "{" + ",".join(_string(k) + ":" + canonicalize(v[k]) for k in keys) + "}"
    raise TypeError(f"canonicalize: unsupported type {type(v).__name__}")


# ---- 2. hashes -------------------------------------------------------------------------------------------
def sha256_hex(data: str | bytes) -> str:
    return hashlib.sha256(data.encode("utf-8") if isinstance(data, str) else data).hexdigest()


def payload_sha256(payload: Any) -> str:
    return sha256_hex(canonicalize(payload))


def _is_index(k: str) -> bool:
    return k.isdigit() and (k == "0" or not k.startswith("0")) and int(k) < 2**32 - 1


def hash_source_payload(v: Any) -> str:
    """A rail's own payload, hashed as the reference library does: JSON with members sorted, numbers as written.
    JavaScript lists integer-like member names first, in numeric order; that is followed here."""
    def order(o):
        if isinstance(o, list):
            return [order(x) for x in o]
        if isinstance(o, dict):
            ks = sorted(o.keys(), key=_utf16_key)
            ks = sorted([k for k in ks if _is_index(k)], key=int) + [k for k in ks if not _is_index(k)]
            return {k: order(o[k]) for k in ks}
        return o
    return sha256_hex(json.dumps(order(v), separators=(",", ":"), ensure_ascii=False))


# ---- 3. keys and seals -----------------------------------------------------------------------------------
SEAL_DIGEST_PREFIX = "luca.seal/1:"
SEAL_ALGORITHMS = ("ed25519", "ed25519-digest")


def _public(key):
    if isinstance(key, (str, bytes)):
        key = serialization.load_pem_public_key(key.encode() if isinstance(key, str) else key)
    if isinstance(key, (ed25519.Ed25519PrivateKey, ec.EllipticCurvePrivateKey)):
        key = key.public_key()
    return key


def key_id_for(key) -> str:
    der = _public(key).public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return "ed25519:" + sha256_hex(base64.b64encode(der).decode("ascii"))[:16]


def public_key_pem_of(key) -> str:
    return _public(key).public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode("ascii")


def ed25519_from_seed(seed_hex: str) -> ed25519.Ed25519PrivateKey:
    return ed25519.Ed25519PrivateKey.from_private_bytes(bytes.fromhex(seed_hex))


def digest_message(h: str) -> bytes:
    return (SEAL_DIGEST_PREFIX + h).encode("utf-8")


def seal_with(payload: Any, private_key, algorithm: str = "ed25519", key_id: Optional[str] = None) -> dict:
    if algorithm not in SEAL_ALGORITHMS:
        raise ValueError(f"unknown seal algorithm {algorithm}")
    if isinstance(private_key, (str, bytes)):
        private_key = serialization.load_pem_private_key(private_key.encode() if isinstance(private_key, str) else private_key, None)
    if not isinstance(private_key, ed25519.Ed25519PrivateKey):
        raise ValueError("a seal key must be Ed25519")
    can = canonicalize(payload)
    h = sha256_hex(can)
    msg = digest_message(h) if algorithm == "ed25519-digest" else can.encode("utf-8")
    return {"payload_sha256": h, "signature": base64.b64encode(private_key.sign(msg)).decode("ascii"),
            "key_id": key_id or key_id_for(private_key), "algorithm": algorithm}


def normalize_seal(s: dict) -> dict:
    return {"payload_sha256": s.get("payload_sha256") or s.get("payloadHash") or s.get("payload_hash"), "signature": s.get("signature"),
            "key_id": s.get("key_id") or s.get("keyId"), "algorithm": s.get("algorithm") or "ed25519"}


def verify_seal(payload: Any, seal: dict, public_key, algorithm: Optional[str] = None) -> dict:
    # The algorithm in use (the registered key's, else the seal's) must be one this version knows. An unknown one
    # fails the seal, with algorithm_known False; it is never checked as if it were Ed25519 (section 3).
    s = normalize_seal(seal)
    alg = algorithm or s["algorithm"]
    algorithm_known = alg in SEAL_ALGORITHMS
    try:
        can = canonicalize(payload)
    except (ValueError, TypeError):
        return {"ok": False, "algorithm_known": algorithm_known, "hash_matches": False, "signature_valid": False, "key_matches": False}
    hash_matches = sha256_hex(can) == s["payload_sha256"]
    try:
        pub = _public(public_key) if public_key is not None else None
    except Exception:
        pub = None
    try:
        key_matches = pub is not None and (not s["key_id"] or key_id_for(pub) == s["key_id"])
    except Exception:
        key_matches = False
    signature_valid = False
    if algorithm_known and isinstance(pub, ed25519.Ed25519PublicKey):
        try:
            pub.verify(base64.b64decode(s["signature"]), digest_message(s["payload_sha256"]) if alg == "ed25519-digest" else can.encode("utf-8"))
            signature_valid = True
        except (InvalidSignature, ValueError, TypeError):
            signature_valid = False
    ok = algorithm_known and hash_matches and signature_valid and key_matches
    return {"ok": ok, "algorithm_known": algorithm_known, "hash_matches": hash_matches, "signature_valid": signature_valid, "key_matches": key_matches}


# ---- 4. Merkle trees -------------------------------------------------------------------------------------
def _pair(l: str, r: str) -> str:
    return sha256_hex(bytes.fromhex(l + r))


def merkle_root(leaves: list[str]) -> str:
    if not leaves:
        return sha256_hex("")
    level = list(leaves)
    while len(level) > 1:
        level = [(_pair(level[i], level[i + 1]) if i + 1 < len(level) else level[i]) for i in range(0, len(level), 2)]
    return level[0]


def merkle_path(leaves: list[str], index: int) -> list[dict]:
    path, level, i = [], list(leaves), index
    while len(level) > 1:
        j = i + 1 if i % 2 == 0 else i - 1
        if j < len(level):
            path.append({"sibling": level[j], "side": "right" if i % 2 == 0 else "left"})
        level = [(_pair(level[k], level[k + 1]) if k + 1 < len(level) else level[k]) for k in range(0, len(level), 2)]
        i //= 2
    return path


def root_from_path(leaf: str, path: list[dict]) -> str:
    h = leaf
    for p in path:
        h = _pair(h, p["sibling"]) if p["side"] == "right" else _pair(p["sibling"], h)
    return h


def records_root(records: list[dict]) -> str:
    return merkle_root([r["payload_sha256"] for r in sorted(records, key=lambda r: _utf16_key(r["id"]))])


# ---- 5. the intent nonce ---------------------------------------------------------------------------------
INTENT_NONCE_SCHEME = "luca.intent-nonce/1"


def intent_nonce(intent_payload_sha256: str, seq: int = 0) -> str:
    if not re.fullmatch(r"[0-9a-fA-F]{64}", intent_payload_sha256 or ""):
        raise ValueError("intent payload hash must be 64 hex characters")
    if not isinstance(seq, int) or isinstance(seq, bool) or seq < 0:
        raise ValueError("seq must be a whole number")
    return "0x" + sha256_hex(f"{INTENT_NONCE_SCHEME}:{intent_payload_sha256.lower()}:{seq}")


# ---- 6. two-sided labels ---------------------------------------------------------------------------------
LABEL_SCHEMA = "luca.label/1"


def label_shared_sha256(shared: Any) -> str:
    return payload_sha256(shared)


def label_signing_input(label_id: str, shared_sha256: str) -> str:
    return canonicalize({"schema": LABEL_SCHEMA, "label_id": label_id, "shared_sha256": shared_sha256})


def _b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def _unb64(s: str) -> bytes:
    s = s.replace("-", "+").replace("_", "/")
    return base64.b64decode(s + "=" * (-len(s) % 4))


def jwk_thumbprint(jwk: dict) -> str:
    members = {"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"]} if jwk.get("kty") == "OKP" else {"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"], "y": jwk["y"]}
    return _b64u(hashlib.sha256(json.dumps(members, separators=(",", ":")).encode()).digest())


def _jwk_key(jwk: dict):
    if jwk.get("kty") == "OKP" and jwk.get("crv") == "Ed25519":
        return ed25519.Ed25519PublicKey.from_public_bytes(_unb64(jwk["x"]))
    if jwk.get("kty") == "EC" and jwk.get("crv") == "P-256":
        return ec.EllipticCurvePublicNumbers(int.from_bytes(_unb64(jwk["x"]), "big"), int.from_bytes(_unb64(jwk["y"]), "big"), ec.SECP256R1()).public_key()
    raise ValueError("the JWK must be an Ed25519 (kty OKP) or P-256 (kty EC) public key")


def check_public_jwk(jwk: Any) -> dict:
    if not isinstance(jwk, dict):
        raise ValueError("a public JWK is required")
    if "d" in jwk or "p" in jwk:
        raise ValueError("the JWK holds a private key; only the public key is accepted")
    _jwk_key(jwk)
    return {"kty": "OKP", "crv": "Ed25519", "x": jwk["x"]} if jwk["kty"] == "OKP" else {"kty": "EC", "crv": "P-256", "x": jwk["x"], "y": jwk["y"]}


def sign_label(private_key, label_id: str, shared_sha256: str) -> str:
    msg = label_signing_input(label_id, shared_sha256).encode("utf-8")
    if isinstance(private_key, ed25519.Ed25519PrivateKey):
        return _b64u(private_key.sign(msg))
    r, s = decode_dss_signature(private_key.sign(msg, ec.ECDSA(hashes.SHA256())))
    return _b64u(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


def verify_label_signature(jwk: dict, label_id: str, shared_sha256: str, signature: str) -> bool:
    if not isinstance(signature, str) or not signature:
        return False
    msg = label_signing_input(label_id, shared_sha256).encode("utf-8")
    try:
        key, sig = _jwk_key(jwk), _unb64(signature)
        if isinstance(key, ed25519.Ed25519PublicKey):
            key.verify(sig, msg)
        else:
            if len(sig) != 64:
                return False
            key.verify(encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")), msg, ec.ECDSA(hashes.SHA256()))
        return True
    except Exception:
        return False


def _safe_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and abs(v) <= MAX_SAFE




# ---- 8. core fields --------------------------------------------------------------------------------------
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_INSTANT = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$")
RECORD_SCHEMA_PATTERN = re.compile(r"^luca\.record/\d+\.\d+$")
INTENT_SCHEMA_PATTERN = re.compile(r"^luca\.intent/\d+\.\d+$")
_str = lambda v: isinstance(v, str) and len(v) > 0


def check_record(p: Any) -> dict:
    if not isinstance(p, dict):
        return {"ok": False, "problems": ["a record payload is an object"]}
    problems = []
    def need(ok, what):
        if not ok:
            problems.append(what)
    need(isinstance(p.get("schema"), str) and bool(RECORD_SCHEMA_PATTERN.match(p["schema"])), "schema is luca.record/<major>.<minor>")
    need(_str(p.get("record_id")), "record_id is a non-empty string")
    need(_safe_int(p.get("version")) and p["version"] >= 1, "version is an integer from 1")
    need(p.get("supersedes") is None or _str(p.get("supersedes")), "supersedes is the record_id of the version replaced, or null")
    need((p.get("version") == 1) == (p.get("supersedes") is None), "version 1 supersedes nothing; a later version names the one it replaces")
    need(_str(p.get("entity")), "entity names the company whose record this is")
    need(_str(p.get("rail")), "rail names the payment rail")
    need(p.get("direction") in ("inflow", "outflow"), "direction is inflow or outflow")
    need(isinstance(p.get("source"), dict) and _str(p["source"].get("id")), "source.id is the rail's own reference for the payment")
    need(not isinstance(p.get("source"), dict) or "item" not in p["source"] or _source_item(p["source"]["item"]),
         "source.item, where given, is 1 to 128 visible ASCII characters naming one payment within source.id")
    need("authorization_reference" not in p or is_authorization_reference(p["authorization_reference"]),
         "authorization_reference, where given, is { scheme, value }: a reverse-domain scheme and 1 to 512 visible ASCII characters, as in UCP's intent_reference")
    need(_str(p.get("state")), "state is given")
    need(_safe_int(p.get("amount_minor")), "amount_minor is an integer in the currency's minor unit")
    need(_str(p.get("currency")), "currency is given")
    need(p.get("occurred_at") is None or (isinstance(p["occurred_at"], str) and bool(_INSTANT.match(p["occurred_at"]))), "occurred_at is an ISO 8601 instant with its offset, or null")
    need(p.get("settled_on") is None or (isinstance(p["settled_on"], str) and bool(_DATE.match(p["settled_on"]))), "settled_on is a date (YYYY-MM-DD), or null")
    if p.get("intent"):
        need(_str(p["intent"].get("intent_id")), "intent.intent_id names the intent the payment was made under")
    return {"ok": not problems, "problems": problems}


def check_intent(p: Any) -> dict:
    if not isinstance(p, dict):
        return {"ok": False, "problems": ["an intent payload is an object"]}
    problems = []
    def need(ok, what):
        if not ok:
            problems.append(what)
    need(isinstance(p.get("schema"), str) and bool(INTENT_SCHEMA_PATTERN.match(p["schema"])), "schema is luca.intent/<major>.<minor>")
    need(_str(p.get("intent_id")), "intent_id is a non-empty string")
    need(_str(p.get("purpose")), "purpose says, in a sentence, why the payment is made")
    need(isinstance(p.get("declared_at"), str) and bool(_INSTANT.match(p["declared_at"])), "declared_at is an ISO 8601 instant")
    need(isinstance(p.get("expires_at"), str) and bool(_INSTANT.match(p["expires_at"])), "expires_at is an ISO 8601 instant")
    cap = p.get("max_amount_minor")
    need(cap is None or (_safe_int(cap) and cap > 0), "max_amount_minor is a positive integer, or null")
    need(p.get("currency") is None or _str(p.get("currency")), "currency is given, or null")
    return {"ok": not problems, "problems": problems}


# ---- 5.1 consent rules a checker works out for itself (RFC 0002) ---------------------------------------
# A record says whether its payment kept to its intent. A checker does not take the record's word for it: from the
# sealed intents, withdrawals and records it works out each rule, reports every payment that breaks one, and fails any
# record that claims a rule was kept when it was not. The same answers as the JavaScript library.
CONSENT_SKEW_SECONDS = 120
CONSENT_RULES = {
    "C1": {"name": "declared_before_payment", "text": "the payment was made after its intent was declared (allowing 120 seconds of clock difference)"},
    "C2": {"name": "before_intent_expiry", "text": "the payment was made before its intent expired"},
    "C3": {"name": "not_withdrawn", "text": "the payment was made before any sealed withdrawal of its intent"},
    "C4": {"name": "within_intent_cap", "text": "the payment is in the cap's currency and no more than the cap"},
    "C5": {"name": "payee_matches_intent", "text": "where the intent names a payee, the payment went to that payee"},
    "C6": {"name": "nonce_used_once", "text": "an intent nonce binds one payment only; a second payment bound to the same nonce is a replay"},
    "C7": {"name": "within_intent_total", "text": "all the payments made under one intent add up to no more than its cap"},
    "C8": {"name": "invoice_paid_once", "text": "one invoice from one payee is paid by one payment only"},
    "C9": {"name": "within_mandate_period", "text": "where the intent names its mandate's dates, the payment was made inside them"},
    "I1": {"name": "intent_id_unique", "text": "one intent ID is sealed with one content only"},
    "B1": {"name": "bound_only_with_the_intent_nonce", "text": "a record says bound exactly when the nonce the rail recorded is the intent nonce"},
    "M1": {"name": "claims_match_the_facts", "text": "a record that says a rule was kept, or that the payment was within consent, is right"},
}
_CLAIMED = {"declared_before_payment": "C1", "before_intent_expiry": "C2", "not_withdrawn": "C3", "within_intent_cap": "C4"}
_HEX0X = re.compile(r"0x[0-9a-f]+", re.I)


# ---- 3.1 key windows and time anchors (RFC 0008, proposed) ---------------------------------------------
# A key in the published list may say when it could seal: not_before, retired_at and revoked_at with a
# revocation_reason. A seal carries weight only when the time of what it sealed falls inside its key's window. A
# payload may travel with an RFC 3161 anchor over its payload hash; it proves a time only when the token's signature
# verifies under a time-stamp authority certificate the checker chooses. A seal under a revoked key carries weight
# only with such an anchor, dated before revoked_at.
_ABSENT = object()
KEY_REVOCATION_REASONS = ("key_compromise", "superseded", "cessation_of_operation", "unspecified")
ANCHOR_OUTCOMES = ("absent", "binding_failed", "tsa_not_checked", "tsa_invalid", "verified")
PAYLOAD_TIME_MEMBERS = {"luca.intent": "declared_at", "luca.record": "occurred_at", "luca.intent-cancellation": "cancelled_at",
                        "luca.payment-check": "checked_at", "luca.local-package": "generated_at", "luca.dispute-pack": "generated_at",
                        "luca.period": "closed_at", "luca.key-rotation": "at", "luca.key-role": "at"}
KEYS_DOCUMENT_SCHEMA = "luca.keys/0.1"
KEY_WINDOW_MEMBERS = ("not_before", "retired_at", "revoked_at", "revocation_reason")
_KEY_ROW_MEMBERS = ("key_id", "algorithm", "public_pem", "not_before", "retired_at", "revoked_at", "revocation_reason", "rotation", "delegation")


def payload_time_of(payload) -> Optional[str]:
    family = str((payload or {}).get("schema") or "").split("/")[0] if isinstance(payload, dict) else ""
    member = PAYLOAD_TIME_MEMBERS.get(family)
    v = payload.get(member) if member else None
    return v if isinstance(v, str) and _INSTANT.match(v) else None


def key_jwk_of(key) -> dict:
    raw = _public(key).public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return {"kty": "OKP", "crv": "Ed25519", "x": _b64u(raw)}


def check_key_window(row: dict) -> dict:
    problems = []
    def when(m):
        v = row.get(m)
        if v is None:
            return None
        if not isinstance(v, str) or not _INSTANT.match(v):
            problems.append(f"{m} is an ISO 8601 instant with its offset")
            return None
        return _ms(v)
    nb, ret, rev = when("not_before"), when("retired_at"), when("revoked_at")
    if nb is not None and ret is not None and ret <= nb:
        problems.append("retired_at is after not_before")
    if nb is not None and rev is not None and rev <= nb:
        problems.append("revoked_at is after not_before")
    if row.get("revoked_at") is not None and row.get("revocation_reason") not in KEY_REVOCATION_REASONS:
        problems.append(f"revocation_reason is one of {', '.join(KEY_REVOCATION_REASONS)}")
    if row.get("revoked_at") is None and row.get("revocation_reason") is not None:
        problems.append("revocation_reason is given only with revoked_at")
    if "jwk" in row:
        try:
            x = key_jwk_of(row.get("public_pem"))["x"]
        except Exception:
            x = None
        j = row.get("jwk")
        if not isinstance(j, dict) or j.get("kty") != "OKP" or j.get("crv") != "Ed25519" or j.get("x") != x:
            problems.append("jwk is the same public key, as an Ed25519 JWK")
    return {"ok": not problems, "problems": problems}


def has_key_window(k) -> bool:
    return bool(k and (k.get("not_before") or k.get("retired_at") or k.get("revoked_at")))


def build_keys_document(entity: str, keys: list) -> dict:
    """The document a company publishes at https://<its domain>/.well-known/spr-keys.json."""
    out = []
    for k in keys:
        row = {m: k[m] for m in _KEY_ROW_MEMBERS if k.get(m) is not None}
        row["algorithm"] = row.get("algorithm") or "ed25519"
        row["jwk"] = key_jwk_of(k["public_pem"])
        out.append(row)
    return {"schema": KEYS_DOCUMENT_SCHEMA, "entity": entity, "keys": out}


def check_keys_document(doc) -> dict:
    if not isinstance(doc, dict) or not isinstance(doc.get("keys"), list):
        return {"ok": False, "problems": ["a keys document is an object with a keys list"]}
    problems = []
    if "schema" in doc and doc["schema"] != KEYS_DOCUMENT_SCHEMA:
        problems.append(f"schema is {KEYS_DOCUMENT_SCHEMA}")
    if not isinstance(doc.get("entity"), str) or not doc["entity"]:
        problems.append("entity names the company")
    seen = set()
    for i, k in enumerate(doc["keys"]):
        try:
            id_ok = key_id_for(k["public_pem"]) == k.get("key_id")
        except Exception:
            id_ok = False
        if not id_ok:
            problems.append(f"keys[{i}]: key_id is the key ID of public_pem")
        if k.get("key_id") in seen:
            problems.append(f"keys[{i}]: key {k.get('key_id')} is listed twice")
        seen.add(k.get("key_id"))
        problems += [f"keys[{i}]: {m}" for m in check_key_window(k)["problems"]]
    return {"ok": not problems, "problems": problems}


class _Der:
    __slots__ = ("tag", "content", "raw", "end")

    def __init__(self, buf: bytes, off: int = 0):
        if off + 2 > len(buf):
            raise ValueError("truncated")
        tag, n, head = buf[off], buf[off + 1], 2
        if n & 0x80:
            k = n & 0x7F
            if k < 1 or k > 4 or off + 2 + k > len(buf):
                raise ValueError("bad length")
            n = int.from_bytes(buf[off + 2:off + 2 + k], "big")
            head = 2 + k
        if off + head + n > len(buf):
            raise ValueError("truncated")
        self.tag, self.content, self.raw, self.end = tag, buf[off + head:off + head + n], buf[off:off + head + n], off + head + n

    def kids(self) -> list:
        out, o = [], 0
        while o < len(self.content):
            c = _Der(self.content, o)
            out.append(c)
            o = c.end
        return out

    def oid(self) -> str:
        if self.tag != 0x06:
            raise ValueError("not an OID")
        b = self.content
        first = min(2, b[0] // 40)
        a, v = [first, b[0] - 40 * first], 0
        for x in b[1:]:
            v = v * 128 + (x & 0x7F)
            if not x & 0x80:
                a.append(v)
                v = 0
        return ".".join(map(str, a))


_OID = {"sha1": "1.3.14.3.2.26", "sha256": "2.16.840.1.101.3.4.2.1", "sha384": "2.16.840.1.101.3.4.2.2", "sha512": "2.16.840.1.101.3.4.2.3",
        "signedData": "1.2.840.113549.1.7.2", "tstInfo": "1.2.840.113549.1.9.16.1.4", "contentType": "1.2.840.113549.1.9.3",
        "messageDigest": "1.2.840.113549.1.9.4", "signingCert": "1.2.840.113549.1.9.16.2.12", "signingCertV2": "1.2.840.113549.1.9.16.2.47",
        "timeStamping": "1.3.6.1.5.5.7.3.8", "ecdsaSha256": "1.2.840.10045.4.3.2", "ecdsaSha384": "1.2.840.10045.4.3.3",
        "ecdsaSha512": "1.2.840.10045.4.3.4", "ecPublicKey": "1.2.840.10045.2.1", "rsa": "1.2.840.113549.1.1.1",
        "rsaSha256": "1.2.840.113549.1.1.11", "rsaSha384": "1.2.840.113549.1.1.12", "rsaSha512": "1.2.840.113549.1.1.13", "ed25519": "1.3.101.112"}
_HASH_OF = {_OID["sha1"]: "sha1", _OID["sha256"]: "sha256", _OID["sha384"]: "sha384", _OID["sha512"]: "sha512"}


def _generalized_time(s: str) -> str:
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?Z", s)
    if not m:
        raise ValueError("genTime is not a UTC GeneralizedTime")
    return f"{m[1]}-{m[2]}-{m[3]}T{m[4]}:{m[5]}:{m[6]}{m[7] or ''}Z"


def _certificate(c):
    from cryptography import x509
    if isinstance(c, x509.Certificate):
        return c
    data = c.encode() if isinstance(c, str) else bytes(c)
    return x509.load_pem_x509_certificate(data) if data.lstrip().startswith(b"-----") else x509.load_der_x509_certificate(data)


def check_time_anchor(anchor, payload_hash: Optional[str], tsa_certs: Optional[list] = None) -> dict:
    """An anchor ({type: "rfc3161", hash_algorithm: "sha256", hashed: "payload_sha256", token_der_base64}) checked against
    the payload hash it should bind and, with certificates the checker chose, the time-stamp authority's signature."""
    if not anchor:
        return {"anchor": "absent"}
    try:
        if anchor.get("type") != "rfc3161" or anchor.get("hash_algorithm", "sha256") != "sha256" or anchor.get("hashed", "payload_sha256") != "payload_sha256":
            return {"anchor": "binding_failed", "detail": "the anchor is not an RFC 3161 token over the SHA-256 payload hash"}
        ci = _Der(base64.b64decode(str(anchor.get("token_der_base64") or ""))).kids()
        if ci[0].oid() != _OID["signedData"]:
            return {"anchor": "binding_failed", "detail": "the token is not CMS SignedData"}
        sd = ci[1].kids()[0].kids()
        encap = sd[2].kids()
        if encap[0].oid() != _OID["tstInfo"]:
            return {"anchor": "binding_failed", "detail": "the token does not hold a TSTInfo"}
        tst_der = encap[1].kids()[0].content
        tst = _Der(tst_der).kids()
        alg, hashed = tst[2].kids()
        anchor_time = _generalized_time(tst[4].content.decode("latin-1"))
        if alg.kids()[0].oid() != _OID["sha256"] or hashed.content.hex() != payload_hash:
            return {"anchor": "binding_failed", "anchor_time": anchor_time, "detail": "the token's message imprint is not this payload's hash"}
        infos = sd[-1].kids()
        if len(infos) != 1:
            return {"anchor": "tsa_invalid", "anchor_time": anchor_time, "detail": "the token has more than one signer"}
        si = infos[0].kids()
        digest_alg = _HASH_OF.get(si[2].kids()[0].oid())
        signed_attrs = si[3]
        if signed_attrs.tag != 0xA0:
            return {"anchor": "tsa_invalid", "anchor_time": anchor_time, "detail": "the token's signer has no signed attributes"}
        sig_alg = si[4].kids()[0].oid()
    except Exception as e:
        return {"anchor": "binding_failed", "detail": f"the token cannot be read: {e}"}
    if not tsa_certs:
        return {"anchor": "tsa_not_checked", "anchor_time": anchor_time}
    try:
        attrs = {}
        for a in signed_attrs.kids():
            t, v = a.kids()
            attrs[t.oid()] = v.kids()[0]
    except Exception:
        return {"anchor": "tsa_invalid", "anchor_time": anchor_time, "detail": "the signed attributes cannot be read"}
    for_sig = b"\x31" + signed_attrs.raw[1:]
    detail = "no certificate you gave verifies the token's signature"
    from cryptography import x509
    from cryptography.hazmat.primitives.asymmetric import padding, rsa
    from datetime import datetime, timezone
    for given in tsa_certs:
        try:
            cert = _certificate(given)
        except Exception:
            detail = "a certificate you gave cannot be read"
            continue
        try:
            if not digest_alg or digest_alg == "sha1":
                detail = "the signer's digest algorithm is not SHA-2"
                continue
            ct, md = attrs.get(_OID["contentType"]), attrs.get(_OID["messageDigest"])
            if not ct or ct.oid() != _OID["tstInfo"]:
                detail = "the signed content type is not TSTInfo"
                continue
            if not md or md.content.hex() != hashlib.new(digest_alg, tst_der).hexdigest():
                detail = "the signed message digest is not the TSTInfo's"
                continue
            raw = cert.public_bytes(serialization.Encoding.DER)
            named = None
            if _OID["signingCertV2"] in attrs:
                i = attrs[_OID["signingCertV2"]].kids()[0].kids()[0].kids()
                h = _HASH_OF.get(i[0].kids()[0].oid()) if i[0].tag == 0x30 else "sha256"
                named = (h, (i[1] if i[0].tag == 0x30 else i[0]).content.hex())
            elif _OID["signingCert"] in attrs:
                named = ("sha1", attrs[_OID["signingCert"]].kids()[0].kids()[0].kids()[0].content.hex())
            if not named or not named[0] or named[1] != hashlib.new(named[0], raw).hexdigest():
                detail = "the token names another certificate"
                continue
            hash_for = {_OID["ecdsaSha256"]: "sha256", _OID["ecdsaSha384"]: "sha384", _OID["ecdsaSha512"]: "sha512", _OID["rsaSha256"]: "sha256",
                        _OID["rsaSha384"]: "sha384", _OID["rsaSha512"]: "sha512", _OID["rsa"]: digest_alg, _OID["ecPublicKey"]: digest_alg, _OID["ed25519"]: None}
            if sig_alg not in hash_for:
                detail = "the token's signature algorithm is not one this version knows"
                continue
            pub, h = cert.public_key(), hash_for[sig_alg]
            hcls = {"sha256": hashes.SHA256, "sha384": hashes.SHA384, "sha512": hashes.SHA512}.get(h) if h else None
            try:
                if isinstance(pub, ed25519.Ed25519PublicKey) and h is None:
                    pub.verify(si[5].content, for_sig)
                elif isinstance(pub, ec.EllipticCurvePublicKey) and hcls:
                    pub.verify(si[5].content, for_sig, ec.ECDSA(hcls()))
                elif isinstance(pub, rsa.RSAPublicKey) and hcls:
                    pub.verify(si[5].content, for_sig, padding.PKCS1v15(), hcls())
                else:
                    raise InvalidSignature()
            except InvalidSignature:
                detail = "the signature does not verify under the certificate"
                continue
            try:
                eku = cert.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
                eku_ok = any(u.dotted_string == _OID["timeStamping"] for u in eku)
            except x509.ExtensionNotFound:
                eku_ok = False
            if not eku_ok:
                detail = "the certificate is not for time stamping"
                continue
            t = _ms(anchor_time) / 1000
            nb = cert.not_valid_before_utc.timestamp() if hasattr(cert, "not_valid_before_utc") else cert.not_valid_before.replace(tzinfo=timezone.utc).timestamp()
            na = cert.not_valid_after_utc.timestamp() if hasattr(cert, "not_valid_after_utc") else cert.not_valid_after.replace(tzinfo=timezone.utc).timestamp()
            if not (nb <= t <= na):
                detail = "the certificate was not valid at the anchored time"
                continue
            return {"anchor": "verified", "anchor_time": anchor_time, "tsa_cert_sha256": hashlib.sha256(raw).hexdigest()}
        except Exception as e:
            detail = f"the token does not verify: {e}"
    return {"anchor": "tsa_invalid", "anchor_time": anchor_time, "detail": detail}


def _utc_iso(ms: float) -> str:
    from datetime import datetime, timezone
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def seal_weight(key: dict, time: Optional[str] = None, anchor: Optional[dict] = None, retired_by: Optional[str] = None) -> dict:
    """Whether a good seal carries weight for the time of what it sealed (see seal_weight in the JavaScript library)."""
    anchor = anchor or {"anchor": "absent"}
    frm = _ms(key.get("not_before")) if key.get("not_before") else float("-inf")
    ends = [_ms(x) for x in (key.get("retired_at"), retired_by) if x]
    until = min(ends) if ends else float("inf")
    verified = anchor.get("anchor") == "verified"
    kid = key.get("key_id")
    if key.get("revoked_at"):
        if not verified:
            return {"weight": False, "basis": "none", "time": time, "detail": f"key {kid} was revoked on {key['revoked_at']} ({key.get('revocation_reason')}); without an anchor verified under a time-stamp authority you trust, nothing proves the seal was made before then"}
        t, rev = _ms(anchor["anchor_time"]), _ms(key["revoked_at"])
        ok = frm <= t < rev and t < until
        return {"weight": ok, "basis": "anchor", "time": anchor["anchor_time"],
                "detail": "" if ok else f"the anchor dates the payload {anchor['anchor_time']}, after key {kid} was revoked on {key['revoked_at']}" if t >= rev else f"the anchored time {anchor['anchor_time']} is outside key {kid}'s window"}
    at = anchor["anchor_time"] if verified else time
    if not at:
        return {"weight": False, "basis": "none", "time": None, "detail": "the payload states no time, and no verified anchor gives one"}
    t = _ms(at)
    ok = frm <= t < until
    return {"weight": ok, "basis": "anchor" if verified else "payload_time", "time": at,
            "detail": "" if ok else f"{at} is before key {kid}'s not_before {key.get('not_before')}" if t < frm else f"{at} is after key {kid} was retired ({_utc_iso(until)})"}


def key_window_summary(kw: Optional[dict], strict: bool = False) -> Optional[str]:
    if not kw or (not kw["findings"] and not kw["anchors"]):
        return None
    n, verified = len(kw["findings"]), sum(1 for a in kw["anchors"] if a["anchor"] == "verified")
    na = len(kw["anchors"])
    part = f", {na} anchor{'' if na == 1 else 's'} ({verified} verified{'' if kw.get('tsa_certs') else '; no --tsa-cert given, so none can be'})" if na else ""
    tail = " Add --key-windows to exit with 3 on these." if n and not strict else ""
    return f"Key windows (RFC 0008, proposed): {n} seal{'' if n == 1 else 's'} with no weight{part}.{tail}"


# ---- 6.1 settlement grade (RFC 0009, proposed) ---------------------------------------------------------
SETTLEMENT_GRADES = ("self_reported", "rail_confirmed", "rail_anchored")


def settlement_grade_rank(g) -> int:
    return SETTLEMENT_GRADES.index(g or "self_reported")


def _nonempty(v) -> bool:
    return isinstance(v, str) and bool(v.strip())


def check_settlement_grade(p) -> dict:
    sg = (p or {}).get("settlement_grade") if isinstance(p, dict) else None
    if sg is None:
        return {"grade": "self_reported", "stated": False, "ok": True, "problems": []}
    problems = []
    if not isinstance(sg, dict) or sg.get("grade") not in SETTLEMENT_GRADES:
        problems.append(f"settlement_grade.grade is one of {', '.join(SETTLEMENT_GRADES)}")
    elif sg["grade"] == "rail_confirmed" and not _nonempty(sg.get("confirmed_by")):
        problems.append("a rail_confirmed settlement names who confirmed it in settlement_grade.confirmed_by")
    elif sg["grade"] == "rail_anchored":
        ev = p.get("evidence") or {}
        if ev.get("kind") != "onchain" or not _nonempty(ev.get("chain")) or not _nonempty(ev.get("tx_hash")):
            problems.append("a rail_anchored settlement gives the chain and the transaction in evidence (kind onchain, chain, tx_hash)")
        elif str(ev["tx_hash"]).lower() != str((p.get("source") or {}).get("id") or "").lower():
            problems.append("a rail_anchored settlement's evidence.tx_hash is the payment's own source.id")
        elif "item" in (p.get("source") or {}) and "log_index" in ev and str(ev["log_index"]) != str(p["source"]["item"]):
            problems.append("a rail_anchored settlement's evidence.log_index is the payment's own source.item")
    return {"grade": "self_reported" if problems else sg["grade"], "stated": True, "ok": not problems, "problems": problems}


def settlement_summary(payloads: list, min_grade: Optional[str] = None) -> dict:
    counts = {g: 0 for g in SETTLEMENT_GRADES}
    below = []
    for p in payloads:
        c = check_settlement_grade(p)
        counts[c["grade"]] += 1
        if min_grade and (p or {}).get("direction", "outflow") == "outflow" and settlement_grade_rank(c["grade"]) < settlement_grade_rank(min_grade):
            below.append({"record_id": p.get("record_id"), "grade": c["grade"], "amount_minor": p.get("amount_minor"), "currency": p.get("currency")})
    return {"counts": counts, "min_grade": min_grade, "below": below}


def settlement_line(st: Optional[dict]) -> Optional[str]:
    if not st:
        return None
    stated = st["counts"]["rail_confirmed"] + st["counts"]["rail_anchored"]
    if not stated and not st["min_grade"]:
        return None
    n = len(st["below"])
    return (f"Settlement grades (RFC 0009, proposed): {st['counts']['rail_anchored']} rail-anchored, {st['counts']['rail_confirmed']} rail-confirmed, "
            f"{st['counts']['self_reported']} self-reported" + (f"; {n} outflow{'' if n == 1 else 's'} below {st['min_grade']}" if st["min_grade"] else "") + ".")


def payee_key(v) -> Optional[str]:
    """One payee, however it is written: wallet addresses, domains and email addresses do not depend on case."""
    if v is None or v == "":
        return None
    scheme = None
    if isinstance(v, dict):
        if not v.get("value"):
            return None
        scheme = str(v["scheme"]) if v.get("scheme") else None
        value = str(v["value"])
    else:
        s, i = str(v), str(v).find(":")
        if i > 0:
            scheme, value = s[:i], s[i + 1:]
        else:
            value = s
    sc = (scheme or "").lower()
    val = value.strip().lower() if sc in ("wallet", "domain", "email") or _HEX0X.fullmatch(value) else value.strip()
    return f"{sc}:{val}" if sc else val


def _ms(s) -> Optional[float]:
    """An ISO 8601 instant with its offset, in milliseconds since 1970, as JavaScript's Date.parse reads it."""
    if not isinstance(s, str) or not _INSTANT.match(s):
        return None
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$", s)
    frac = (m.group(3) or "")[1:]
    text = f"{m.group(1)}:{m.group(2) or '00'}{('.' + (frac + '000000')[:6]) if frac else ''}{'+00:00' if m.group(4) == 'Z' else m.group(4)}"
    from datetime import datetime
    return datetime.fromisoformat(text).timestamp() * 1000


def _iso_ms(ms: float) -> str:
    from datetime import datetime, timezone
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def current_versions(payloads: list) -> list:
    """The versions no other version in the set replaces."""
    replaced = {p.get("supersedes") for p in payloads if isinstance(p, dict) and p.get("supersedes")}
    return [p for p in payloads if isinstance(p, dict) and p.get("record_id") not in replaced]


# One payment: the entity, the rail and the rail's reference, with source.item where one reference carries several
# payments, such as two transfers in one batch transaction (SPR 0.7.1, RFC 0010).
SOURCE_ITEM = re.compile(r"[\x21-\x7E]{1,128}")


# The authorization a purchase was made under, held by a platform or a mandate, named as UCP's intent_reference
# names it: {scheme, value} (SPR 0.7.2). An AP2 purchase carries its Checkout Receipt reference under
# network.luca.ap2.checkout-mandate.1.
REVERSE_DOMAIN = re.compile(r"[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9_-]*)+")
REFERENCE_VALUE = re.compile(r"[\x21-\x7E]{1,512}")


def is_authorization_reference(r: Any) -> bool:
    return (isinstance(r, dict) and set(r) <= {"scheme", "value"} and isinstance(r.get("scheme"), str) and len(r["scheme"]) <= 256
            and REVERSE_DOMAIN.fullmatch(r["scheme"]) is not None and isinstance(r.get("value"), str) and REFERENCE_VALUE.fullmatch(r["value"]) is not None)


def _source_item(v) -> bool:
    return isinstance(v, str) and SOURCE_ITEM.fullmatch(v) is not None


def _payment_of(p) -> str:
    src = (p or {}).get("source") or {}
    return f"{p.get('entity')}|{p.get('rail')}|{src.get('id')}" + (f"#{src['item']}" if "item" in src else "")


def _payment_rules(p, ip, withdrawals):
    broken, unverified = [], []
    t = _ms(p.get("occurred_at"))
    def rule(i, ok, detail):
        if not ok:
            broken.append({"rule": i, "detail": detail})
    if t is None:
        for i in ("C1", "C2", "C3", "C9"):
            unverified.append({"rule": i, "detail": "the record gives no time for the payment"})
    else:
        rule("C1", t + CONSENT_SKEW_SECONDS * 1000 >= _ms(ip.get("declared_at")), f"intent declared {ip.get('declared_at')}; paid {p.get('occurred_at')}")
        rule("C2", t <= _ms(ip.get("expires_at")), f"intent expired {ip.get('expires_at')}; paid {p.get('occurred_at')}")
        ws = sorted(x for x in (_ms(w.get("cancelled_at")) for w in withdrawals) if x is not None)
        if ws:
            rule("C3", t < ws[0], f"intent withdrawn {_iso_ms(ws[0])}; paid {p.get('occurred_at')}")
        m = ip.get("mandate")
        if isinstance(m, dict) and (m.get("valid_from") or m.get("valid_until")):
            rule("C9", (not m.get("valid_from") or t >= _ms(m["valid_from"])) and (not m.get("valid_until") or t <= _ms(m["valid_until"])),
                 f"mandate valid {m.get('valid_from') or 'any time'} to {m.get('valid_until') or 'no end'}; paid {p.get('occurred_at')}")
    if ip.get("max_amount_minor") is not None:
        comparable = not ip.get("currency") or ip.get("currency") == p.get("currency")
        rule("C4", comparable and abs(p["amount_minor"]) <= ip["max_amount_minor"],
             f"cap {ip['max_amount_minor']}; paid {abs(p['amount_minor'])} ({p.get('currency')} minor units)" if comparable
             else f"paid in {p.get('currency')}; the cap is in {ip.get('currency')}")
    if ip.get("payee"):
        want, got = payee_key(ip["payee"]), payee_key((p.get("counterparty_ref") or {}).get("identifier"))
        if got is None:
            unverified.append({"rule": "C5", "detail": f"the intent names {want}; the record names no payee"})
        else:
            rule("C5", got == want, f"the intent names {want}; paid {got}")
    return broken, unverified


RULES_NEEDING_AN_INTENT = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C9"]


def consent_summary(consent: Optional[dict], strict: bool = False) -> str:
    """The last line a checker prints about consent, whatever its exit code."""
    consent = consent or {}
    violations, unverified, no_intent = consent.get("violations") or [], consent.get("unverified") or [], consent.get("no_intent") or []
    def plural(n, one, many):
        return f"{n} {one if n == 1 else many}"
    if not violations and not unverified:
        return "Consent rules (section 5.1): every payment kept them"
    bare = set(no_intent)
    parts = []
    if violations:
        parts.append(plural(len(violations), "rule broken", "rules broken"))
    if no_intent:
        parts.append(plural(len(no_intent), "outflow with no intent", "outflows with no intent"))
    other = len([x for x in unverified if x.get("record_id") not in bare])
    if other:
        parts.append(plural(other, "rule unsettled", "rules unsettled"))
    return "Consent rules (section 5.1): " + ", ".join(parts) + (
        ". Add --consent to exit with 3" if (violations or no_intent) and not strict else "")


def check_consent(intents: Optional[list] = None, withdrawals: Optional[list] = None, records: Optional[list] = None) -> dict:
    """The consent rules over sealed payloads: intents, withdrawals of intents and records (every version).
    violations: payments (or intents) that break a rule; misstated: records that claim more than their facts show
    (M1, B1); unverified: rules the facts in the set cannot settle. ok when there are no violations and no misstatements."""
    intents, withdrawals, records = intents or [], withdrawals or [], records or []
    violations, misstated, unverified, no_intent = [], [], [], []
    def named(x):
        return {**x, "name": CONSENT_RULES[x["rule"]]["name"]}
    by_id = {}
    for ip in intents:
        h, seen = payload_sha256(ip), by_id.get(ip.get("intent_id"))
        if seen and seen != h:
            violations.append(named({"rule": "I1", "intent_id": ip["intent_id"], "detail": f"intent {ip['intent_id']} is sealed with two different contents"}))
        if not seen:
            by_id[ip.get("intent_id")] = h
    by_hash = {payload_sha256(ip): ip for ip in intents}
    def intent_of(p):
        h = (p.get("intent") or {}).get("payload_sha256")
        return by_hash.get(h) if h else None
    def withdrawals_of(ip):
        h = payload_sha256(ip)
        return [w for w in withdrawals if isinstance(w, dict) and (w.get("intent_payload_sha256") == h if w.get("intent_payload_sha256") else w.get("intent_id") == ip.get("intent_id"))]
    for p in records:
        if not isinstance(p, dict) or not (p.get("intent") or {}).get("intent_id"):
            continue
        ip = intent_of(p)
        if not ip:
            continue  # a record whose intent is missing fails the package check itself
        b = (p.get("consent") or {}).get("binding") or {}
        if b.get("nonce"):
            expected = intent_nonce(payload_sha256(ip), b["seq"] if isinstance(b.get("seq"), int) and not isinstance(b.get("seq"), bool) else 0)
            if (b.get("status") == "bound") != (str(b["nonce"]).lower() == expected):
                misstated.append(named({"rule": "B1", "record_id": p["record_id"], "detail": f"says {b.get('status')} with nonce {b['nonce']}; the intent nonce is {expected}"}))
        if p.get("direction") != "outflow" or not p.get("consent"):
            continue
        broken, _ = _payment_rules(p, ip, withdrawals_of(ip))
        ids = {x["rule"] for x in broken}
        for c in p["consent"].get("checks") or []:
            i = _CLAIMED.get((c or {}).get("check"))
            if i and c.get("ok") is True and i in ids:
                d = next(x["detail"] for x in broken if x["rule"] == i)
                misstated.append(named({"rule": "M1", "record_id": p["record_id"], "detail": f"claims {c['check']} ({i}) was kept; {d}"}))
        hard = [x for x in broken if x["rule"] in _CLAIMED.values()]
        if p["consent"].get("within_consent") is True and hard:
            misstated.append(named({"rule": "M1", "record_id": p["record_id"], "detail": f"claims the payment was within consent; it breaks {', '.join(x['rule'] for x in hard)}"}))
    cur = [p for p in current_versions(records) if p.get("direction") == "outflow"]
    cur.sort(key=lambda p: (_ms(p.get("occurred_at")) or 0, p.get("record_id") or ""))
    totals, nonces, invoices = {}, {}, {}
    for p in cur:
        ip = intent_of(p) if (p.get("intent") or {}).get("intent_id") else None
        # An outflow with nothing declared before it: every rule that needs an intent is unsettled, and the payment is
        # counted on its own so the report never reads clean.
        if not ip:
            iid = (p.get("intent") or {}).get("intent_id")
            why = f"its intent {iid} is not in the set" if iid else "no intent was declared for this payment"
            no_intent.append(p["record_id"])
            unverified += [named({"rule": r, "record_id": p["record_id"], "detail": why}) for r in RULES_NEEDING_AN_INTENT]
        if ip:
            broken, u = _payment_rules(p, ip, withdrawals_of(ip))
            violations += [named({**x, "record_id": p["record_id"]}) for x in broken]
            unverified += [named({**x, "record_id": p["record_id"]}) for x in u]
            if ip.get("max_amount_minor") is not None and (not ip.get("currency") or ip.get("currency") == p.get("currency")):
                h = payload_sha256(ip)
                before = totals.get(h, 0)
                after = before + abs(p["amount_minor"])
                totals[h] = after
                if before > 0 and after > ip["max_amount_minor"] and abs(p["amount_minor"]) <= ip["max_amount_minor"]:
                    violations.append(named({"rule": "C7", "record_id": p["record_id"], "detail": f"cap {ip['max_amount_minor']}; this payment brings the total under intent {ip['intent_id']} to {after}"}))
        b = (p.get("consent") or {}).get("binding") or {}
        if b.get("status") == "bound" and b.get("nonce"):
            n = str(b["nonce"]).lower()
            first = nonces.get(n)
            if first and first[0] != _payment_of(p):
                violations.append(named({"rule": "C6", "record_id": p["record_id"], "detail": f"nonce {n} already bound payment {first[1]}"}))
            elif not first:
                nonces[n] = (_payment_of(p), p["record_id"])
        inv = (p.get("payment_refs") or {}).get("invoice_ref")
        inv = inv.strip() if isinstance(inv, str) else ""
        if inv:
            party = payee_key((p.get("counterparty_ref") or {}).get("identifier")) or (f"name:{p['counterparty']}" if p.get("counterparty") else "")
            k = f"{party}|{inv}"
            first = invoices.get(k)
            if first and first[0] != _payment_of(p):
                violations.append(named({"rule": "C8", "record_id": p["record_id"], "detail": f"invoice {inv} was already paid by {first[1]}"}))
            elif not first:
                invoices[k] = (_payment_of(p), p["record_id"])
    return {"ok": not violations and not misstated, "violations": violations, "misstated": misstated, "unverified": unverified, "no_intent": no_intent}


# ---- 8.2 period statements (RFC 0003) --------------------------------------------------------------------
PERIOD_SCHEMA = "luca.period/0.1"
PERIOD_RULES = {
    "P1": {"name": "period_sealed", "text": "the period statement is sealed with the company's key"},
    "P2": {"name": "period_fields", "text": "the statement has its core fields, and the period ends on or after the day it starts"},
    "P3": {"name": "period_records_complete", "text": "the records dated in the period are exactly the ones the statement counts: the same number and the same Merkle root"},
    "P4": {"name": "period_totals", "text": "the totals are the sum of the current version of each payment dated in the period"},
    "P5": {"name": "period_chain", "text": "a statement names the statement of the period before by its payload hash"},
    "P6": {"name": "period_contiguous", "text": "each period starts the day after the one before ends: no gap and no overlap"},
    "P7": {"name": "closed_by_a_closing_key", "text": "the statement is sealed by a key the company gave the closing role, which sealed no record dated in the period"},
}
_HEX64 = re.compile(r"[0-9a-f]{64}")


def _next_day(d: str) -> str:
    from datetime import date, timedelta
    return (date.fromisoformat(d) + timedelta(days=1)).isoformat()


def records_in_period(payloads: list, start: str, end: str) -> list:
    return [p for p in payloads if isinstance(p, dict) and isinstance(p.get("settled_on"), str) and start <= p["settled_on"] <= end]


def period_totals(payloads: list) -> list:
    """The current version of each payment, by currency and direction, sorted."""
    t = {}
    for p in current_versions(payloads):
        k = (p.get("currency"), p.get("direction"))
        x = t.setdefault(k, {"currency": p.get("currency"), "direction": p.get("direction"), "amount_minor": 0, "payments": 0})
        x["amount_minor"] += p["amount_minor"]
        x["payments"] += 1
    return sorted(t.values(), key=lambda x: f"{x['currency']}{x['direction']}")


def _records_root_of(payloads: list) -> str:
    return records_root([{"id": p["record_id"], "payload_sha256": payload_sha256(p)} for p in payloads])


def build_period(entity: str, start: str, end: str, records: list, closed_at: str, time_zone: str = "UTC",
                 previous: Optional[dict] = None, producer=None, supersedes: Optional[dict] = None) -> dict:
    """The statement for a period (start and end are dates), from every record payload of the book."""
    inside = records_in_period(records, start, end)
    return {
        "schema": PERIOD_SCHEMA, "entity": entity, "from": start, "to": end, "time_zone": time_zone, "closed_at": closed_at,
        "version": supersedes["version"] + 1 if supersedes else 1, "supersedes": payload_sha256(supersedes) if supersedes else None,
        "records": {"count": len(inside), "root": _records_root_of(inside)},
        "totals": period_totals(inside),
        "previous": {"sha256": payload_sha256(previous), "to": previous["to"]} if previous else None,
        "producer": producer,
    }


def check_period(period: Any, records: Optional[list] = None) -> dict:
    """One statement against the records at hand (those dated in the period are compared)."""
    problems = []
    def fail(rule, detail):
        problems.append({"rule": rule, "name": PERIOD_RULES[rule]["name"], "detail": detail})
    p = period if isinstance(period, dict) else {}
    recs, prev = p.get("records") if isinstance(p.get("records"), dict) else {}, p.get("previous")
    fields_ok = (p.get("schema") == PERIOD_SCHEMA and _str(p.get("entity")) and isinstance(p.get("from"), str) and bool(_DATE.match(p["from"]))
                 and isinstance(p.get("to"), str) and bool(_DATE.match(p["to"])) and p["from"] <= p["to"]
                 and isinstance(p.get("closed_at"), str) and bool(_INSTANT.match(p["closed_at"])) and _safe_int(recs.get("count"))
                 and isinstance(recs.get("root"), str) and bool(_HEX64.fullmatch(recs["root"])) and isinstance(p.get("totals"), list)
                 and (prev is None or (isinstance(prev, dict) and isinstance(prev.get("sha256"), str) and bool(_HEX64.fullmatch(prev["sha256"]))
                                       and isinstance(prev.get("to"), str) and bool(_DATE.match(prev["to"])))))
    if not fields_ok:
        fail("P2", "schema, entity, from, to (from on or before to), closed_at, records.count, records.root, totals and previous are required")
        return {"ok": False, "problems": problems}
    inside = records_in_period(records or [], p["from"], p["to"])
    root = _records_root_of(inside)
    if len(inside) != recs["count"] or root != recs["root"]:
        fail("P3", f"the statement counts {recs['count']} records dated {p['from']} to {p['to']}; {len(inside)} are here" if len(inside) != recs["count"]
             else f"the same number of records, but not the same records: root {root}, the statement's {recs['root']}")
    totals = period_totals(inside)
    if canonicalize(totals) != canonicalize(p["totals"]):
        fail("P4", f"the records add up to {json.dumps(totals)}; the statement says {json.dumps(p['totals'])}")
    return {"ok": not problems, "problems": problems}


def check_period_chain(periods: Optional[list] = None) -> dict:
    """A run of statements for one entity, in any order: each names a version of the one before by hash (P5), and the
    periods follow on with no gap or overlap (P6). A statement replaced by a later version is left out of the run."""
    periods = periods or []
    problems = []
    def fail(rule, detail):
        problems.append({"rule": rule, "name": PERIOD_RULES[rule]["name"], "detail": detail})
    replaced = {p.get("supersedes") for p in periods if p.get("supersedes")}
    run = sorted((p for p in periods if payload_sha256(p) not in replaced), key=lambda p: p.get("from") or "")
    for prev, cur in zip(run, run[1:]):
        if cur.get("from") != _next_day(prev["to"]):
            fail("P6", f"{cur.get('from')} to {cur.get('to')} overlaps {prev['from']} to {prev['to']}" if cur.get("from") <= prev["to"]
                 else f"nothing covers {_next_day(prev['to'])} to the day before {cur.get('from')}")
        versions = [payload_sha256(p) for p in periods if p.get("from") == prev.get("from") and p.get("to") == prev.get("to")]
        if ((cur.get("previous") or {}).get("sha256")) not in versions:
            fail("P5", f"the statement for {cur.get('from')} to {cur.get('to')} does not name the statement for {prev['from']} to {prev['to']}")
    return {"ok": not problems, "problems": problems}


# ---- 9. a package ----------------------------------------------------------------------------------------
KEY_ROTATION_SCHEMA = "luca.key-rotation/0.1"


def check_key_handover(row: dict, keys: dict) -> dict:
    """A key row that carries a handover, sealed by the earlier key it names, found in keys (key_id -> row)."""
    rot = (row or {}).get("rotation") or {}
    h, seal = rot.get("payload"), rot.get("seal")
    if not h or not seal:
        return {"ok": False, "detail": "no handover"}
    if h.get("schema") != KEY_ROTATION_SCHEMA:
        return {"ok": False, "detail": f"the handover's schema is not {KEY_ROTATION_SCHEMA}"}
    if h.get("to") != row.get("key_id") or h.get("to_public_pem") != row.get("public_pem") or key_id_for(row["public_pem"]) != row["key_id"]:
        return {"ok": False, "detail": "the handover does not name this key"}
    s = normalize_seal(seal)
    if s["key_id"] != h.get("from") or h.get("from") == h.get("to"):
        return {"ok": False, "detail": "the handover is not sealed by the earlier key it names"}
    prev = keys.get(h["from"])
    if not prev:
        return {"ok": False, "detail": f"key {h['from']} is not in the list of keys"}
    v = verify_seal(h, s, prev["public_pem"], prev.get("algorithm") or s["algorithm"])
    return {"ok": v["ok"], "detail": "" if v["ok"] else "the seal names an algorithm this version does not know" if not v["algorithm_known"] else "the handover is not the one sealed" if not v["hash_matches"] else "the earlier key's signature does not verify"}


# A key the company gives one job (RFC 0003, proposed). The key row carries the grant, sealed by the company's key that
# gives the role; the giving key stays the book's key. The only role so far is "closing": a closing key seals period
# statements and nothing else.
KEY_ROLE_SCHEMA = "luca.key-role/0.1"
KEY_ROLES = ["closing"]


def check_key_role(row: dict, keys: dict) -> dict:
    """A key row that carries a grant of a role, sealed by the key it names as giving it, found in keys (key_id -> row)."""
    g = (row or {}).get("delegation") or {}
    d, seal = g.get("payload"), g.get("seal")
    if not d or not seal:
        return {"ok": False, "detail": "no role is given to this key"}
    if d.get("schema") != KEY_ROLE_SCHEMA:
        return {"ok": False, "detail": f"the grant's schema is not {KEY_ROLE_SCHEMA}"}
    if d.get("role") not in KEY_ROLES:
        return {"ok": False, "detail": f"the role {d.get('role')} is not one of {', '.join(KEY_ROLES)}"}
    if d.get("to") != row.get("key_id") or d.get("to_public_pem") != row.get("public_pem") or key_id_for(row["public_pem"]) != row["key_id"]:
        return {"ok": False, "detail": "the grant does not name this key"}
    s = normalize_seal(seal)
    if s["key_id"] != d.get("from") or d.get("from") == d.get("to"):
        return {"ok": False, "detail": "the grant is not sealed by the key it names as giving the role"}
    prev = keys.get(d["from"])
    if not prev:
        return {"ok": False, "detail": f"key {d['from']} is not in the list of keys"}
    if prev.get("delegation"):
        return {"ok": False, "detail": f"key {d['from']} has a role of its own and cannot give one"}
    v = verify_seal(d, s, prev["public_pem"], prev.get("algorithm") or s["algorithm"])
    return {"ok": v["ok"], "detail": "" if v["ok"] else "the seal names an algorithm this version does not know" if not v["algorithm_known"] else "the grant is not the one sealed" if not v["hash_matches"] else "the giving key's signature does not verify"}


def key_role_of(key_id: str, keys) -> str:
    """"closing" where a valid grant gives it, "records" for every other key."""
    m = keys if isinstance(keys, dict) else {k["key_id"]: k for k in (keys or [])}
    k = m.get(key_id)
    return k["delegation"]["payload"]["role"] if k and k.get("delegation") and check_key_role(k, m)["ok"] else "records"


def check_closing(keys: Optional[list] = None, statements: Optional[list] = None, records: Optional[list] = None, others: Optional[list] = None) -> dict:
    """Who closed each period (rule P7), and whether a closing key sealed anything other than a period statement.
    findings: current statements (those no restatement replaced) not closed by a closing key, or closed by one that also
    sealed a record dated in the period.
    misused: anything a closing key sealed other than a period statement; a checker fails the package for each."""
    m = {k["key_id"]: k for k in (keys or [])}
    def by(seal):
        return normalize_seal(seal or {}).get("key_id")
    findings, misused = [], []
    for r in records or []:
        if key_role_of(by(r.get("seal")), m) == "closing":
            misused.append({"key_id": by(r.get("seal")), "what": f"record {(r.get('payload') or {}).get('record_id')}"})
    for o in others or []:
        if key_role_of(by(o.get("seal")), m) == "closing":
            misused.append({"key_id": by(o.get("seal")), "what": o["what"]})
    name = PERIOD_RULES["P7"]["name"]
    # A statement a restatement replaced is history: P7 applies to the statements no other statement replaces.
    replaced = {(e.get("payload") or {}).get("supersedes") for e in statements or [] if (e.get("payload") or {}).get("supersedes")}
    for e in statements or []:
        kid, p = by(e.get("seal")), e.get("payload") or {}
        if payload_sha256(p) in replaced:
            continue
        here = [r for r in records or [] if by(r.get("seal")) == kid and isinstance((r.get("payload") or {}).get("settled_on"), str)
                and p.get("from") <= r["payload"]["settled_on"] <= p.get("to")] if isinstance(p.get("from"), str) and isinstance(p.get("to"), str) else []
        if key_role_of(kid, m) != "closing":
            findings.append({"rule": "P7", "name": name, "from": p.get("from"), "to": p.get("to"), "key_id": kid,
                             "detail": f"sealed by key {kid}, which the company did not give the closing role"})
        elif here:
            findings.append({"rule": "P7", "name": name, "from": p.get("from"), "to": p.get("to"), "key_id": kid,
                             "detail": f"sealed by key {kid}, which also sealed {len(here)} record{'' if len(here) == 1 else 's'} dated in the period"})
    return {"ok": not findings and not misused, "findings": findings, "misused": misused}


def period_summary(periods: Optional[dict], strict: bool = False) -> Optional[str]:
    """The last line a checker prints about period statements, or None when the package holds none."""
    periods = periods or {}
    n, findings = periods.get("statements") or 0, periods.get("findings") or []
    if not n:
        return None
    if not findings:
        return "Period statements (RFC 0003, proposed): " + ("closed" if n == 1 else f"all {n} closed") + " by a closing key"
    return f"Period statements (RFC 0003, proposed): {len(findings)} of {n} not closed by a closing key (rule P7)" + ("" if strict else ". Add --consent to exit with 3")


PACKAGE_FILES = ["manifest.json", "keys.jsonl", "intents.jsonl", "cancellations.jsonl", "checks.jsonl", "records.jsonl", "labels.jsonl",
                 "buyer-intents.jsonl", "dispute.json", "summary.txt", "period.json", "periods.jsonl"]
DISPUTE_SCHEMA = "luca.dispute-pack/0.1"
_KEY_ID = re.compile(r"ed25519:[0-9a-f]{16}")


def check_record_set(payloads: list) -> dict:
    """One record ID with two different contents, or two records of one payment with the same version, means two
    writers sealed different facts (section 6)."""
    problems, by_id, by_version, item_use = [], {}, {}, {}
    for p in payloads:
        h = payload_sha256(p)
        rid = (p or {}).get("record_id")
        if rid in by_id and by_id[rid] != h:
            problems.append(f"record {rid} appears twice with different content")
        by_id[rid] = h
        source = (p or {}).get("source") or {}
        src = source.get("id")
        name = f"{src} item {source['item']}" if "item" in source else src
        k = (_payment_of(p), p.get("version"))
        if k in by_version and by_version[k] != rid:
            problems.append(f"payment {name} on {p.get('rail')} has two version {p.get('version')} records: {by_version[k]} and {rid}")
        by_version.setdefault(k, rid)
        # One reference is either one payment or several named by item, never both.
        u = item_use.setdefault((p.get("entity"), p.get("rail"), src), {"with": False, "without": False})
        u["with" if "item" in source else "without"] = True
    for (_, rail, src), u in item_use.items():
        if u["with"] and u["without"]:
            problems.append(f"payment {src} on {rail} has records with and without source.item, so it is unclear which payment a record without one is")
    return {"ok": not problems, "problems": problems}


def verify_package(read: Callable[[str], Optional[bytes]], expected_keys: Optional[list] = None, buyer_keys: Optional[list] = None,
                   closing_keys: Optional[list] = None, tsa_certs: Optional[list] = None, keys_document: Optional[dict] = None,
                   min_grade: Optional[str] = None) -> dict:
    """Every check of a package (section 8). Without expected_keys the result shows the package is consistent with the
    keys it carries (trust "consistency-only"). With the company's public keys or key IDs, every seal must be by one
    of them or by a key one of them handed over to (trust "expected-key"); any other signer fails."""
    results = []
    def check(what, ok, detail=""):
        results.append({"what": what, "ok": bool(ok), "detail": detail})
        return ok
    cache = {}
    def get(name):
        if name not in cache:
            try:
                cache[name] = read(name)
            except Exception as e:  # a name outside the package, a link, an unreadable file
                check(f"{name} can be read", False, str(e))
                cache[name] = None
        return cache[name]
    def jsonl(name):
        b = get(name)
        return [json.loads(l) for l in b.decode("utf-8").split("\n") if l.strip()] if b else []
    holds_key = bool(get("key.pem"))
    kind = "book" if holds_key and not get("manifest.json") else "package"
    if kind == "book":
        check("this is a book's own folder: its seals and fields are checked below; it holds the private key, so share an export of it instead", True)
    elif holds_key:
        check("the package holds no private key", False, "key.pem is a private key and must never be shared")
    keys = {k["key_id"]: k for k in jsonl("keys.jsonl")}
    # The company's published keys document (RFC 0008), fetched from its own domain: its windows replace the package's own.
    if keys_document is not None:
        c = check_keys_document(keys_document)
        check("the keys document you gave is well formed (RFC 0008)", c["ok"], "; ".join(c["problems"]))
        for d in keys_document.get("keys") or [] if isinstance(keys_document, dict) else []:
            k = keys.get((d or {}).get("key_id"))
            if not k:
                continue
            merged = dict(k)
            for m in KEY_WINDOW_MEMBERS:
                if d.get(m) is None:
                    merged.pop(m, None)
                else:
                    merged[m] = d[m]
            keys[k["key_id"]] = merged
    signers = []
    def seal_ok(payload, seal):
        s = normalize_seal(seal or {})
        if s["key_id"] not in signers:
            signers.append(s["key_id"])
        k = keys.get(s["key_id"])
        if not k:
            return False, f"key {s['key_id']} is not in keys.jsonl"
        v = verify_seal(payload, s, k["public_pem"], k.get("algorithm") or s["algorithm"])
        return v["ok"], "" if v["ok"] else ("the seal names an algorithm this version does not know" if not v["algorithm_known"] else "the payload's hash is not the sealed hash" if not v["hash_matches"] else "the signature does not verify with that key")
    good_handover = set()
    for k in keys.values():
        if not k.get("rotation"):
            continue
        c = check_key_handover(k, keys)
        if c["ok"]:
            good_handover.add(k["key_id"])
        check(f"key {k['key_id']} was handed over by key {(k['rotation'].get('payload') or {}).get('from')}, which sealed the handover", c["ok"], c["detail"])
    # A key given a role by the company's key carries the grant, sealed by the giving key (RFC 0003).
    good_grant = set()
    for k in keys.values():
        if not k.get("delegation"):
            continue
        c = check_key_role(k, keys)
        if c["ok"]:
            good_grant.add(k["key_id"])
        g = k["delegation"].get("payload") or {}
        check(f"key {k['key_id']} was given the {g.get('role')} role by key {g.get('from')}, which sealed the grant", c["ok"], c["detail"])
    mb = get("manifest.json")
    if kind == "package" and check("manifest.json is present", bool(mb)):
        m = json.loads(mb.decode("utf-8"))
        ok, why = seal_ok(m.get("package"), m.get("seal"))
        check("the manifest is sealed", ok, why)
        for f in (m.get("package") or {}).get("files", []):
            name = (f or {}).get("name")
            if not isinstance(name, str) or name not in PACKAGE_FILES or name == "manifest.json":
                check("the manifest names only the package's own files", False, f"{json.dumps(name)} is not one of {', '.join(PACKAGE_FILES[1:])}")
                continue
            b = get(name)
            check(f"{name} is the file the manifest names", bool(b) and sha256_hex(b) == f["sha256"], "its SHA-256 differs" if b else "missing")
    intents, records = jsonl("intents.jsonl"), jsonl("records.jsonl")
    by_intent = {}
    for i in intents:
        p = i.get("payload") or {}
        ok, why = seal_ok(p, i.get("seal"))
        check(f"intent {p.get('intent_id')} is sealed", ok, why)
        c = check_intent(p)
        check(f"intent {p.get('intent_id')} has the core fields", c["ok"], "; ".join(c["problems"]))
        by_intent[p.get("intent_id")] = i
    for name in ["cancellations.jsonl", "checks.jsonl"]:
        for row in jsonl(name):
            p = row.get("payload") or {}
            ok, why = seal_ok(p, row.get("seal"))
            check(f"{'pre-payment check' if name == 'checks.jsonl' else 'withdrawal of intent'} {p.get('id') or p.get('intent_id')} is sealed", ok, why)
    by_record = {(r.get("payload") or {}).get("record_id"): r for r in records}
    for r in records:
        p = r.get("payload") or {}
        ok, why = seal_ok(p, r.get("seal"))
        check(f"record {p.get('record_id')} is sealed", ok, why)
        c = check_record(p)
        check(f"record {p.get('record_id')} has the core fields", c["ok"], "; ".join(c["problems"]))
        if p.get("supersedes"):
            check(f"record {p['record_id']} replaces a version in the package", p["supersedes"] in by_record, p["supersedes"])
        it = (p.get("intent") or {}).get("intent_id")
        if it:
            i = by_intent.get(it)
            check(f"record {p['record_id']}: its intent is in the package", bool(i), it)
            if i:
                check(f"record {p['record_id']}: it names the intent's sealed hash", normalize_seal(i["seal"])["payload_sha256"] == p["intent"].get("payload_sha256"))
            b = (p.get("consent") or {}).get("binding") or {}
            if i and b.get("nonce"):
                expected = intent_nonce(normalize_seal(i["seal"])["payload_sha256"], b["seq"] if isinstance(b.get("seq"), int) else 0)
                check(f"record {p['record_id']}: bound only when the nonce is the intent's fingerprint (rule B1)", (b.get("status") == "bound") == (b["nonce"].lower() == expected), f"expected {expected}")
    # RFC 0009 (proposed): a record claims no firmer settlement grade than its facts show (rule G1).
    for r in records:
        g = check_settlement_grade(r.get("payload"))
        if g["stated"]:
            check(f"record {(r.get('payload') or {}).get('record_id')} claims only the settlement grade its facts show (rule G1)", g["ok"], "; ".join(g["problems"]))
    if min_grade is not None and min_grade not in SETTLEMENT_GRADES:
        raise ValueError(f"min_grade is one of {', '.join(SETTLEMENT_GRADES)}")
    rs = check_record_set([r.get("payload") or {} for r in records])
    check("no record ID holds two different records, and no payment has two records of one version", rs["ok"], "; ".join(rs["problems"]))

    # RFC 0002: the consent rules, worked out from the sealed facts. A record that claims more than its facts show fails
    # the package (M1; B1 is checked above). A payment that breaks a rule is reported in "consent".
    consent = check_consent([i.get("payload") or {} for i in intents], [w.get("payload") or {} for w in jsonl("cancellations.jsonl")],
                            [r.get("payload") or {} for r in records])
    claims = [m for m in consent["misstated"] if m["rule"] == "M1"]
    for m in claims:
        check(f"record {m['record_id']} claims only what its facts show (rule M1)", False, m["detail"])
    if not claims and any((r.get("payload") or {}).get("consent") for r in records):
        check("every record's consent claims match the facts (rule M1)", True)

    # RFC 0003: sealed statements of accounting periods. period.json is the statement for the period this package
    # covers; periods.jsonl holds the statements before it (or, in an export of a whole book, every statement).
    pb = get("period.json")
    current = json.loads(pb.decode("utf-8")) if pb else None
    statements = jsonl("periods.jsonl")
    for e in statements + ([{"payload": current.get("period"), "seal": current.get("seal")}] if current else []):
        ep = e.get("payload") or {}
        ok, why = seal_ok(ep, e.get("seal"))
        check(f"the statement for {ep.get('from')} to {ep.get('to')} is sealed (rule P1)", ok, why)
    record_payloads = [r.get("payload") or {} for r in records]
    whole_book = not current and not ((json.loads(mb.decode("utf-8")) if mb else {}).get("package") or {}).get("part")
    replaced_statements = {(e.get("payload") or {}).get("supersedes") for e in statements if (e.get("payload") or {}).get("supersedes")}
    to_check = [current.get("period") or {}] if current else [e.get("payload") or {} for e in statements if payload_sha256(e.get("payload") or {}) not in replaced_statements] if whole_book else []
    for pp in to_check:
        c = check_period(pp, record_payloads)
        if c["ok"]:
            check(f"period {pp.get('from')} to {pp.get('to')}: every record dated in it is here, and only those, and the totals add up (rules P2 to P4)", True)
        for x in c["problems"]:
            check(f"period {pp.get('from')} to {pp.get('to')}: rule {x['rule']}, {x['name']}", False, x["detail"])
    every = [e.get("payload") or {} for e in statements] + ([current.get("period") or {}] if current else [])
    if len(every) > 1:
        ch = check_period_chain(every)
        if ch["ok"]:
            check("each period statement names the one before, with no gap or overlap (rules P5 and P6)", True)
        for x in ch["problems"]:
            check(f"period statements: rule {x['rule']}, {x['name']}", False, x["detail"])
    prev = ((current or {}).get("period") or {}).get("previous")
    if prev and not any(payload_sha256(e.get("payload") or {}) == prev.get("sha256") for e in statements):
        check("the statement before this period is in periods.jsonl (rule P5)", False, f"previous {prev.get('sha256')}")
    # Who closed each period (rule P7). A closing key seals period statements and nothing else; anything else it sealed
    # fails the package. A statement sealed by another key is reported: the book may hold it.
    all_statements = statements + ([{"payload": current.get("period"), "seal": current.get("seal")}] if current else [])
    manifest_row = json.loads(mb.decode("utf-8")) if mb else None
    others = ([{"what": f"intent {(i.get('payload') or {}).get('intent_id')}", "seal": i.get("seal")} for i in intents]
              + [{"what": f"withdrawal of intent {(w.get('payload') or {}).get('intent_id')}", "seal": w.get("seal")} for w in jsonl("cancellations.jsonl")]
              + [{"what": f"pre-payment check {(c.get('payload') or {}).get('id')}", "seal": c.get("seal")} for c in jsonl("checks.jsonl")]
              + ([{"what": "the manifest", "seal": manifest_row["seal"]}] if manifest_row and manifest_row.get("seal") else []))
    closing = check_closing(list(keys.values()), all_statements, records, others)
    for x in closing["misused"]:
        check(f"{x['what']} is sealed by a key whose role lets it seal records (rule P7)", False, f"sealed by closing key {x['key_id']}, which seals only period statements")
    closers = [k if isinstance(k, str) and _KEY_ID.fullmatch(k) else key_id_for(k) for k in (closing_keys or [])]
    # With finance's key in hand, every statement in force must be sealed by it; one a restatement replaced is history.
    replaced_all = {(e.get("payload") or {}).get("supersedes") for e in all_statements if (e.get("payload") or {}).get("supersedes")}
    if closers:
        for e in [x for x in all_statements if payload_sha256(x.get("payload") or {}) not in replaced_all]:
            kid, ep = normalize_seal(e.get("seal") or {}).get("key_id"), e.get("payload") or {}
            check(f"the statement for {ep.get('from')} to {ep.get('to')} is sealed by the closing key you gave", kid in closers, f"sealed by {kid}")

    # A merchant's records may name the buyer's own sealed intent (section 8.1). Each is sealed with the buyer's key,
    # which travels beside it, and is checked with that key alone; the buyer's keys never count as the company's.
    buyer_by_hash, buyer_signers = {}, []
    for b in jsonl("buyer-intents.jsonl"):
        it = (b or {}).get("intent") or {}
        s, k, iid = normalize_seal(it.get("seal") or {}), (b or {}).get("key") or {}, (it.get("payload") or {}).get("intent_id")
        try:
            key_ok = bool(_KEY_ID.fullmatch(k.get("key_id") or "")) and key_id_for(k["public_pem"]) == k["key_id"] and s["key_id"] == k["key_id"]
        except Exception:
            key_ok = False
        v = verify_seal(it.get("payload"), s, k["public_pem"], k.get("algorithm") or s["algorithm"]) if key_ok else None
        why = ("the key beside it is not the key that sealed it" if not key_ok else "" if v["ok"]
               else "the seal names an algorithm this version does not know" if not v["algorithm_known"]
               else "the payload's hash is not the sealed hash" if not v["hash_matches"] else "the signature does not verify with that key")
        check(f"the buyer's intent {iid} is sealed by the buyer's key {k.get('key_id')}", bool(v and v["ok"]), why)
        c = check_intent(it.get("payload"))
        check(f"the buyer's intent {iid} has the core fields", c["ok"], "; ".join(c["problems"]))
        if s.get("key_id") and s["key_id"] not in buyer_signers:
            buyer_signers.append(s["key_id"])
        buyer_by_hash[s.get("payload_sha256")] = b
    for r in records:
        bi = (r.get("payload") or {}).get("buyer_intent")
        if not bi:
            continue
        b = buyer_by_hash.get(bi.get("payload_sha256"))
        check(f"record {r['payload']['record_id']}: the buyer's intent it names is in the package",
              bool(b) and b["intent"]["payload"].get("intent_id") == bi.get("intent_id") and b["key"].get("key_id") == bi.get("key_id"),
              f"{bi.get('intent_id')} ({bi.get('payload_sha256')})")
    expected_buyer = [k if isinstance(k, str) and _KEY_ID.fullmatch(k) else key_id_for(k) for k in (buyer_keys or [])]
    if expected_buyer:
        check(f"every buyer's intent is sealed by an expected buyer key {' or '.join(expected_buyer)}", all(k in expected_buyer for k in buyer_signers),
              ", ".join(k for k in buyer_signers if k not in expected_buyer))

    # RFC 0008 (proposed): key windows and time anchors, as in the JavaScript library.
    tsa_certs = list(tsa_certs or [])
    retired_by = {}
    for kid in good_handover:
        h = keys[kid]["rotation"]["payload"]
        was = retired_by.get(h.get("from"))
        if isinstance(h.get("at"), str) and (not was or _ms(h["at"]) < _ms(was)):
            retired_by[h["from"]] = h["at"]
    for k in keys.values():
        if not has_key_window(k) and "revocation_reason" not in k and "jwk" not in k:
            continue
        c = check_key_window(k)
        check(f"key {k['key_id']}: its window and JWK are well formed (RFC 0008)", c["ok"], "; ".join(c["problems"]))
    dbw = get("dispute.json")
    dispute_sealed = json.loads(dbw.decode("utf-8")) if dbw else None
    def item(what, row, payload_key="payload"):
        return {"what": what, "payload": row.get(payload_key), "seal": row.get("seal"), "anchor": row.get("anchor", _ABSENT)}
    sealed_items = ([item(f"intent {(i.get('payload') or {}).get('intent_id')}", i) for i in intents]
                    + [item(f"withdrawal of intent {(w.get('payload') or {}).get('intent_id')}", w) for w in jsonl("cancellations.jsonl")]
                    + [item(f"pre-payment check {(c.get('payload') or {}).get('id')}", c) for c in jsonl("checks.jsonl")]
                    + [item(f"record {(r.get('payload') or {}).get('record_id')}", r) for r in records]
                    + [item(f"the statement for {(e.get('payload') or {}).get('from')} to {(e.get('payload') or {}).get('to')}", e) for e in statements]
                    + ([item(f"the statement for {(current.get('period') or {}).get('from')} to {(current.get('period') or {}).get('to')}", current, "period")] if current else [])
                    + ([item("the manifest", manifest_row, "package")] if manifest_row and manifest_row.get("seal") else [])
                    + ([item("dispute.json", dispute_sealed, "dispute")] if dispute_sealed and dispute_sealed.get("seal") else []))
    window_findings, anchors = [], []
    for it in sealed_items:
        sn = normalize_seal(it["seal"] or {})
        k = keys.get(sn.get("key_id"))
        a = {"anchor": "absent"}
        if it["anchor"] is not _ABSENT:
            try:
                h = payload_sha256(it["payload"] or {})
            except Exception:
                h = None
            a = check_time_anchor(it["anchor"], h, tsa_certs)
            anchors.append({"what": it["what"], "key_id": sn.get("key_id"), **a})
            if a["anchor"] == "binding_failed":
                check(f"{it['what']}: its anchor is a time-stamp token over its payload hash (RFC 0008)", False, a.get("detail", ""))
        if not k or (not has_key_window(k) and k["key_id"] not in retired_by):
            continue
        w = seal_weight(k, payload_time_of(it["payload"]), a, retired_by.get(k["key_id"]))
        if not w["weight"]:
            window_findings.append({"what": it["what"], "key_id": k["key_id"], "basis": w["basis"], "time": w["time"], "anchor": a["anchor"], "detail": w["detail"]})

    # A dispute package: its sealed statement names records in the package, and its summary is the text it hashed.
    db = get("dispute.json")
    if db:
        d = json.loads(db.decode("utf-8"))
        ok, why = seal_ok(d.get("dispute"), d.get("seal"))
        check("dispute.json is sealed", ok, why)
        check("dispute.json is a dispute package statement", (d.get("dispute") or {}).get("schema") == DISPUTE_SCHEMA, str((d.get("dispute") or {}).get("schema")))
        for rid in (d.get("dispute") or {}).get("records", []):
            check(f"dispute.json: record {rid} is in the package", rid in by_record)
        summary = get("summary.txt")
        check("summary.txt is the summary dispute.json was sealed with", bool(summary) and sha256_hex(summary) == (d.get("dispute") or {}).get("summary_sha256"),
              "its SHA-256 differs" if summary else "missing")
    given = list(expected_keys or [])
    if not given and isinstance(keys_document, dict) and isinstance(keys_document.get("keys"), list):
        given = [k.get("key_id") for k in keys_document["keys"] if isinstance(k, dict) and isinstance(k.get("key_id"), str) and _KEY_ID.fullmatch(k["key_id"])]
    expected = [k if isinstance(k, str) and _KEY_ID.fullmatch(k) else key_id_for(k) for k in given]
    trust = "consistency-only"
    if expected:
        trusted, grew = set(expected), True
        while grew:
            grew = False
            for kid in good_handover:
                if kid not in trusted and keys[kid]["rotation"]["payload"]["from"] in trusted:
                    trusted.add(kid)
                    grew = True
            for kid in good_grant:
                if kid not in trusted and keys[kid]["delegation"]["payload"]["from"] in trusted:
                    trusted.add(kid)
                    grew = True
        strangers = [k for k in signers if k not in trusted]
        trust = "expected-key" if check(f"every seal is by the company's expected key {' or '.join(expected)}, or a key it handed over to", not strangers,
                                        f"sealed by {', '.join(strangers)}, which the expected key did not hand over to" if strangers else "") else "untrusted"
    failed = sum(1 for r in results if not r["ok"])
    return {"kind": kind, "ok": failed == 0, "trust": trust, "signers": signers, "expected_keys": expected, "buyer_signers": buyer_signers,
            "passed": len(results) - failed, "failed": failed, "results": results,
            "consent": {"ok": not consent["violations"], "violations": consent["violations"], "unverified": consent["unverified"], "no_intent": consent["no_intent"]},
            "periods": {"statements": sum(1 for x in all_statements if payload_sha256(x.get("payload") or {}) not in replaced_all), "findings": closing["findings"]},
            "key_windows": {"findings": window_findings, "anchors": anchors, "tsa_certs": len(tsa_certs)},
            "settlement": settlement_summary(current_versions([r.get("payload") or {} for r in records]), min_grade)}


# ---- the vectors -----------------------------------------------------------------------------------------
# The network a payment settled on (SPR 0.6.1), as a CAIP-2 chain identifier: eip155:8453 for Base. A record MAY carry
# it as settlement_network; where given it is in CAIP-2 form and agrees with evidence.network and evidence.chain
# wherever those are in CAIP-2 form too. A payment routed across chains names the chain the payee was paid on.
CAIP2 = re.compile(r"[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}")


def check_settlement_network(p) -> dict:
    n = (p or {}).get("settlement_network")
    if n is None:
        return {"network": None, "ok": True, "problems": []}
    if not isinstance(n, str) or not CAIP2.fullmatch(n):
        return {"network": None, "ok": False, "problems": ["settlement_network is a CAIP-2 chain identifier such as eip155:8453"]}
    problems = []
    ev = p.get("evidence") if isinstance(p.get("evidence"), dict) else {}
    for f in ("network", "chain"):
        e = ev.get(f)
        if isinstance(e, str) and CAIP2.fullmatch(e) and e != n:
            problems.append(f"settlement_network {n} differs from evidence.{f} {e}")
    return {"network": n, "ok": not problems, "problems": problems}


def run_vectors(v: dict) -> dict:
    results = []
    def check(what, ok, detail=""):
        results.append({"what": what, "ok": bool(ok), "detail": detail})
    def same(what, got, want):
        check(what, got == want, f"got {got}, want {want}")
    keys = {}
    for name, k in v["keys"].items():
        priv = ed25519_from_seed(k["seed_hex"])
        keys[name] = priv
        same(f"key {name}: public key from the seed", priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex(), k["public_hex"])
        same(f"key {name}: key ID", key_id_for(priv), k["key_id"])
    for c in v["canonical"]:
        same(f"canonical: {c['name']}", canonicalize(c["input"]), c["canonical"])
        same(f"canonical: {c['name']}, SHA-256", sha256_hex(c["canonical"]), c["sha256"])
    for c in v["canonical_rejects"]:
        try:
            canonicalize(json.loads(c["input_json"]))
            check(f"canonical rejects: {c['name']}", False, "it was accepted")
        except (ValueError, TypeError):
            check(f"canonical rejects: {c['name']}", True)
    for s in v["seals"]:
        made = seal_with(s["payload"], keys[s["key"]], s["algorithm"])
        same(f"seal {s['name']}: payload hash", made["payload_sha256"], s["seal"]["payload_sha256"])
        same(f"seal {s['name']}: signature (Ed25519 is deterministic)", made["signature"], s["seal"]["signature"])
        check(f"seal {s['name']}: verifies", verify_seal(s["payload"], s["seal"], keys[s["key"]])["ok"])
        check(f"seal {s['name']}: a changed payload fails", not verify_seal(s["tampered"], s["seal"], keys[s["key"]])["ok"])
    for u in v.get("unknown_algorithms", []):
        r = verify_seal(u["payload"], u["seal"], keys[u["key"]], u.get("registered_algorithm") or None)
        check(f"unknown algorithm: {u['name']}: verifies only when it should", r["ok"] == u["verifies"], f"got {r['ok']}, want {u['verifies']}")
        same(f"unknown algorithm: {u['name']}: algorithm known", r["algorithm_known"], u["algorithm_known"])
    for m in v["merkle"]:
        same(f"merkle {m['name']}: root", merkle_root(m["leaves"]), m["root"])
        for p in m["paths"]:
            same(f"merkle {m['name']}: path of leaf {p['index']}", merkle_path(m["leaves"], p["index"]), p["path"])
            same(f"merkle {m['name']}: leaf {p['index']} reaches the root", root_from_path(m["leaves"][p["index"]], p["path"]), m["root"])
    for r in v["records_root"]:
        same(f"records root: {r['name']}", records_root(r["records"]), r["root"])
    for n in v["intent_nonce"]:
        same(f"intent nonce: {n['name']}", intent_nonce(n["intent_payload_sha256"], n["seq"]), n["nonce"])
    for t in v["jwk_thumbprints"]:
        same(f"JWK thumbprint: {t['name']}", jwk_thumbprint(t["jwk"]), t["thumbprint"])
    for l in v["labels"]:
        same(f"label {l['name']}: shared SHA-256", label_shared_sha256(l["shared"]), l["shared_sha256"])
        same(f"label {l['name']}: what is signed", label_signing_input(l["label_id"], l["shared_sha256"]), l["signing_input"])
        for s in l["signatures"]:
            check(f"label {l['name']}: {s['alg']} signature verifies", verify_label_signature(s["jwk"], l["label_id"], l["shared_sha256"], s["signature"]))
            check(f"label {l['name']}: {s['alg']} signature fails on another digest", not verify_label_signature(s["jwk"], l["label_id"], "0" * 64, s["signature"]))
            if s.get("key") in keys:
                same(f"label {l['name']}: {s['alg']} signature (deterministic)", sign_label(keys[s["key"]], l["label_id"], l["shared_sha256"]), s["signature"])
    for r in v["records"]:
        c = check_record(r["payload"])
        check(f"record core fields: {r['name']}", c["ok"] == r["ok"], "; ".join(c["problems"]) or "it passed")
    for r in v["intents"]:
        c = check_intent(r["payload"])
        check(f"intent core fields: {r['name']}", c["ok"] == r["ok"], "; ".join(c["problems"]) or "it passed")
    for r in v.get("record_sets", []):
        c = check_record_set(r["records"])
        check(f"record set: {r['name']}", c["ok"] == r["ok"], "; ".join(c["problems"]) or "it passed")
    for c in v.get("settlement_networks", []):
        g = check_settlement_network(c["record"])
        check(f"settlement network: {c['name']}", g["ok"] == c["ok"] and g["network"] == c["network"], "; ".join(g["problems"]) or "it passed")
    for k in v.get("key_handovers", []):
        c = check_key_handover(k["key"], {x["key_id"]: x for x in k["keys"]})
        check(f"key handover: {k['name']}", c["ok"] == k["ok"], c["detail"] or "it passed")
    def ids(xs):
        return " ".join(sorted(f"{x['rule']}:{x.get('record_id') or x.get('intent_id')}" for x in xs))
    for c in v.get("consent_cases", []):
        got = check_consent(c["intents"], c.get("withdrawals", []), c["records"])
        same(f"consent: {c['name']}: rules broken", ids(got["violations"]), ids(c["violations"]))
        same(f"consent: {c['name']}: claims beyond the facts", ids(got["misstated"]), ids(c["misstated"]))
        same(f"consent: {c['name']}: rules the facts cannot settle", ids(got["unverified"]), ids(c["unverified"]))
        if "no_intent" in c:
            same(f"consent: {c['name']}: outflows with no intent", " ".join(sorted(got["no_intent"])), " ".join(sorted(c["no_intent"])))
    for c in v.get("period_cases", []):
        got = check_period(c["period"], c["records"])
        same(f"period: {c['name']}", " ".join(sorted(x["rule"] for x in got["problems"])), " ".join(sorted(c["problems"])))
    for c in v.get("period_chains", []):
        got = check_period_chain(c["periods"])
        same(f"period chain: {c['name']}", " ".join(sorted(x["rule"] for x in got["problems"])), " ".join(sorted(c["problems"])))
    for c in v.get("closing_cases", []):
        got = check_closing(c["keys"], c["statements"], c["records"], c.get("others", []))
        same(f"closing: {c['name']}: periods not closed by a closing key", " ".join(sorted(f"{x['from']}..{x['to']}" for x in got["findings"])), " ".join(sorted(c["findings"])))
        same(f"closing: {c['name']}: sealed by a closing key, other than a statement", " ".join(sorted(x["what"] for x in got["misused"])), " ".join(sorted(c["misused"])))
    # RFC 0008 (proposed): key windows and time anchors.
    for k in v.get("key_window_rows", []):
        c = check_key_window(k["row"])
        check(f"key window row: {k['name']}", c["ok"] == k["ok"], "; ".join(c["problems"]) or "it passed")
    for c in v.get("key_window_cases", []):
        key = v["key_window_keys"][c["key"]]
        sv = verify_seal(c["sealed"]["payload"], c["sealed"]["seal"], key["public_pem"], key.get("algorithm"))
        check(f"key window: {c['name']}: the seal is good", sv["ok"])
        a = check_time_anchor(c["sealed"].get("anchor"), payload_sha256(c["sealed"]["payload"]), [v["tsa_certs"][c["tsa_cert"]]] if c.get("tsa_cert") else [])
        same(f"key window: {c['name']}: anchor", a["anchor"], c["anchor"])
        same(f"key window: {c['name']}: anchored time", a.get("anchor_time"), c["anchor_time"])
        w = seal_weight(key, payload_time_of(c["sealed"]["payload"]), a)
        same(f"key window: {c['name']}: carries weight", w["weight"], c["weight"])
        same(f"key window: {c['name']}: on what", w["basis"], c["basis"])
    # RFC 0009 (proposed): settlement grade.
    for c in v.get("settlement_grade_cases", []):
        g = check_settlement_grade(c["record"])
        check(f"settlement grade: {c['name']}", g["grade"] == c["grade"] and g["ok"] == c["ok"], f"got {g['grade']} ({'ok' if g['ok'] else '; '.join(g['problems'])})")
    failed = sum(1 for r in results if not r["ok"])
    return {"spec": v.get("spec"), "passed": len(results) - failed, "failed": failed, "results": results}
