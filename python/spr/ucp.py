"""The UCP intent_reference scheme network.luca.spr.intent-nonce.1: an Order's reference to the company's sealed SPR
intent, checked from the intent, its sequence number, the company's public key and any sealed withdrawals. Three
separate results: whether the reference matches the intent, whether the intent was in force when the Checkout
completed (consent rules C1, C2, C3 and C9 of SPEC section 5.1), and whether the order was within the intent's
limits (C4, C5). The total across every purchase under the intent (C7) and nonce reuse (C6) need the company's full
book. Specification and vectors: https://luca.network/ucp/schemes/spr-intent-nonce/ . Apache-2.0."""
import re
from datetime import datetime, timedelta
from typing import Optional

from . import format as L

UCP_INTENT_REFERENCE_SCHEME = "network.luca.spr.intent-nonce.1"
_VALUE = re.compile(r"0x[0-9a-f]{64}")
_INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})")


def _t(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


AP2_CHECKOUT_MANDATE_SCHEME = "network.luca.ap2.checkout-mandate.1"
_JWT = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")


def ap2_checkout_mandate_reference(presentation: str) -> dict:
    """The reference to a closed AP2 Checkout Mandate: SHA-256 of its issuer-signed JWT, base64url without padding,
    the same value as AP2's Checkout Receipt reference. https://luca.network/ucp/schemes/ap2-checkout-mandate/"""
    if not isinstance(presentation, str) or "~~" not in presentation:
        raise ValueError("presentation is the closed Checkout Mandate as AP2 presents it (an SD-JWT chain with ~~)")
    jwt = presentation.rsplit("~~", 1)[-1].split("~", 1)[0]
    if not _JWT.fullmatch(jwt):
        raise ValueError("the closed mandate's issuer-signed JWT is not a compact JWT")
    import base64, hashlib
    return {"scheme": AP2_CHECKOUT_MANDATE_SCHEME, "value": base64.urlsafe_b64encode(hashlib.sha256(jwt.encode("ascii")).digest()).rstrip(b"=").decode("ascii")}


def intent_reference_for(intent_payload_sha256: str, seq: int = 0) -> dict:
    """The reference an Order carries for purchase number seq under a sealed intent."""
    return {"scheme": UCP_INTENT_REFERENCE_SCHEME, "value": L.intent_nonce(intent_payload_sha256, seq)}


def check_intent_reference(reference: Optional[dict], evidence: Optional[dict] = None, order: Optional[dict] = None) -> dict:
    out = {"reference_check": None, "in_force_check": "not_evaluated", "coverage_check": "not_evaluated", "problems": []}

    def fail(result, why):
        out["reference_check"] = result
        out["problems"].append(why)
        return out

    if not reference or reference.get("scheme") != UCP_INTENT_REFERENCE_SCHEME:
        return fail("scheme_not_this", f"scheme is {(reference or {}).get('scheme') or 'absent'}; this checker reads {UCP_INTENT_REFERENCE_SCHEME}")
    value = reference.get("value")
    if not isinstance(value, str) or not _VALUE.fullmatch(value):
        return fail("malformed", "value is not 0x followed by 64 lower-case hexadecimal characters")
    intent = (evidence or {}).get("intent") or {}
    if not intent.get("payload") or not intent.get("seal"):
        return fail("record_not_produced", "no sealed intent was produced")
    payload, seal = intent["payload"], intent["seal"]
    key = evidence.get("key_pem")
    if not key:
        return fail("key_unavailable", "the company's public key was not given or could not be read")
    s = L.verify_seal(payload, seal, key)
    if not s["key_matches"]:
        return fail("not_the_companys_key", "the intent is not sealed by the key given")
    if not s["ok"]:
        return fail("seal_invalid", "the seal's signature does not verify" if s["hash_matches"] else "the intent's content does not match its seal")
    ci = L.check_intent(payload)
    if not ci["ok"]:
        return fail("intent_invalid", "; ".join(ci["problems"]))
    seq = evidence.get("seq")
    if not isinstance(seq, int) or isinstance(seq, bool) or seq < 0:
        return fail("seq_missing", "the sequence number of this purchase under the intent was not given")
    h = L.payload_sha256(payload)
    if value != L.intent_nonce(h, seq):
        return fail("mismatch", f"the value is not the intent nonce for sequence {seq}")
    out["reference_check"] = "matched"

    order = order or {}
    completed = order.get("completed_at")
    if not (isinstance(completed, str) and _INSTANT.fullmatch(completed)):
        out["in_force_check"] = "unresolved"
        out["problems"].append("the order gives no completion time")
    else:
        t, broken = _t(completed), []
        if t + timedelta(seconds=L.CONSENT_SKEW_SECONDS) < _t(payload["declared_at"]):
            broken.append("not_yet_declared")
        if t > _t(payload["expires_at"]):
            broken.append("expired")
        ws = []
        for w in evidence.get("withdrawals") or []:
            if not (isinstance(w, dict) and w.get("payload") and w.get("seal")) or not L.verify_seal(w["payload"], w["seal"], key)["ok"]:
                continue
            wp = w["payload"]
            if (wp.get("intent_payload_sha256") == h) if wp.get("intent_payload_sha256") else (wp.get("intent_id") == payload.get("intent_id")):
                try:
                    ws.append(_t(wp["cancelled_at"]))
                except (KeyError, ValueError, AttributeError):
                    pass
        if ws and t >= min(ws):
            broken.append("withdrawn")
        m = payload.get("mandate") or {}
        if (m.get("valid_from") and t < _t(m["valid_from"])) or (m.get("valid_until") and t > _t(m["valid_until"])):
            broken.append("outside_mandate_period")
        out["in_force_check"] = broken[0] if broken else "in_force"
        if broken:
            out["problems"].append(f"not in force at completion: {', '.join(broken)}")

    amount, currency = order.get("amount_minor"), order.get("currency")
    if not (isinstance(amount, int) and not isinstance(amount, bool)) or not isinstance(currency, str):
        out["coverage_check"] = "unresolved"
        out["problems"].append("the order gives no amount and currency")
    else:
        broken = []
        if payload.get("currency") and payload["currency"] != currency:
            broken.append("currency_differs")
        elif isinstance(payload.get("max_amount_minor"), int) and amount > payload["max_amount_minor"]:
            broken.append("over_cap")
        if payload.get("payee") and order.get("payee") is not None and L.payee_key(payload["payee"]) != L.payee_key(order["payee"]):
            broken.append("payee_differs")
        out["coverage_check"] = broken[0] if broken else "within_limits"
        if broken:
            out["problems"].append(f"outside the intent's limits: {', '.join(broken)}")
    return out
