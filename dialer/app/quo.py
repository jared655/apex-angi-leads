"""Read-only Quo/OpenPhone client: list calls and messages, register webhooks.

This module never places a call or sends a text. Dialing is done by handing a
deep link to Jared's Quo app on the device that pressed Start.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import time
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from . import config
from .leads import e164

log = logging.getLogger("dialer.quo")


def _headers() -> dict[str, str]:
    return {
        "Authorization": config.QUO_API_KEY,
        "Accept": "application/json",
        "User-Agent": "apex-power-dialer/1.0",
        "Quo-Api-Version": "2026-03-30",
    }


class QuoError(RuntimeError):
    pass


def _proxy_get(path: str, params: dict | None) -> dict:
    """Read Quo through the Fly API so an employee PC never holds the workspace key."""
    from . import identity

    session = identity.load_session()
    if not session or not session.get("token"):
        raise QuoError("Sign in before reading call history")
    query = {}
    for key in ("participant", "participants[]", "from", "to[all]"):
        if params and params.get(key):
            query["participant"] = params[key]
            break
    headers = {"Authorization": f"Bearer {session['token']}"}
    url = f"{config.APEX_API_BASE}/quo/{path}"
    with httpx.Client() as client:
        response = client.get(url, params=query, headers=headers, timeout=30)
    if response.status_code >= 400:
        raise QuoError(f"Quo proxy HTTP {response.status_code}")
    body = response.json()
    return body if isinstance(body, dict) else {"data": body}


def _get(path: str, params: dict | None = None, timeout: int = 30) -> dict:
    if not config.QUO_API_KEY:
        if config.QUO_PROXY:
            return _proxy_get(path, params)
        raise QuoError("QUO_API_KEY is not set")
    last: Exception | None = None
    params = {k: v for k, v in (params or {}).items() if v is not None}
    for base in config.QUO_API_BASES:
        url = base.rstrip("/") + "/" + path.lstrip("/")
        for attempt in range(5):
            try:
                with httpx.Client() as client:
                    r = client.get(url, params=params, headers=_headers(), timeout=timeout)
                if r.status_code == 429:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                if r.status_code == 404:
                    last = QuoError(f"404 at {base}")
                    break  # try next base
                if r.status_code >= 400:
                    # Don't include body in logs — it may contain phone numbers.
                    last = QuoError(f"Quo HTTP {r.status_code} at {path}")
                    if r.status_code in {401, 403}:
                        raise last
                    break
                return r.json()
            except httpx.HTTPError as e:
                last = e
                time.sleep(0.4 * (attempt + 1))
        # try next base
    raise QuoError(f"Quo GET {path} failed: {last}")


def _post(path: str, body: dict, timeout: int = 30) -> dict:
    if not config.QUO_API_KEY:
        raise QuoError("QUO_API_KEY is not set")
    last: Exception | None = None
    for base in config.QUO_API_BASES:
        url = base.rstrip("/") + "/" + path.lstrip("/")
        try:
            with httpx.Client() as client:
                r = client.post(url, json=body, headers={**_headers(), "Content-Type": "application/json"}, timeout=timeout)
            if r.status_code == 404:
                last = QuoError(f"404 at {base}")
                continue
            if r.status_code >= 400:
                raise QuoError(f"Quo HTTP {r.status_code} at {path}")
            return r.json() if r.content else {}
        except httpx.HTTPError as e:
            last = e
    raise QuoError(f"Quo POST {path} failed: {last}")


def list_calls(
    participant: str | None = None,
    *,
    created_after: str | None = None,
    limit: int = 20,
    include: str | None = "summary,voicemail",
) -> list[dict]:
    """Newest first. Uses both the 2026 and legacy query styles."""
    e = e164(participant) if participant else None
    # Try the 2026-03-30 parameter names first, then the legacy OpenPhone ones.
    attempts = []
    modern = {
        "phoneNumberId": config.QUO_PHONE_NUMBER_ID,
        "limit": min(max(limit, 1), 50),
    }
    if e:
        modern["participant"] = e
    if created_after:
        modern["createdAt[gte]"] = created_after
    if include:
        modern["include"] = include
    attempts.append(modern)
    legacy = {
        "phoneNumberId": config.QUO_PHONE_NUMBER_ID,
        "maxResults": min(max(limit, 1), 100),
    }
    if e:
        legacy["participants[]"] = e
    attempts.append(legacy)

    last_err: Exception | None = None
    for params in attempts:
        try:
            data = _get("calls", params)
            rows = data.get("data", data.get("calls", data if isinstance(data, list) else []))
            rows = list(rows or [])
            if e:
                rows = [c for c in rows if involves_participant(c, e) and involves_our_line(c)]
            return rows
        except QuoError as err:
            last_err = err
            continue
    if last_err:
        log.warning("list_calls failed: %s", last_err)
    return []


def _record_phone_blobs(record: dict | None) -> list[str]:
    """Collect every phone-like value on a Quo message or call record."""
    if not record:
        return []
    blobs: list[str] = []

    def take(v):
        if not v:
            return
        if isinstance(v, str):
            blobs.append(v)
            return
        if isinstance(v, dict):
            for k in ("phoneNumber", "number", "phone", "e164", "from", "to"):
                if v.get(k):
                    take(v.get(k))
            return
        if isinstance(v, list):
            for item in v:
                take(item)

    for k in (
        "from", "to", "fromPhoneNumber", "toPhoneNumber",
        "phoneNumber", "phone", "participants", "externalNumber", "destination",
    ):
        take(record.get(k))
    return blobs


def _record_e164s(record: dict | None) -> set[str]:
    out = set()
    for b in _record_phone_blobs(record):
        n = e164(b)
        if n:
            out.add(n)
    return out


def involves_participant(record: dict | None, participant: str | None) -> bool:
    """True only when this record clearly involves the given E.164 number."""
    target = e164(participant) if participant else None
    if not record or not target:
        return False
    return target in _record_e164s(record)


def involves_our_line(record: dict | None) -> bool:
    """True when the record is on Jared's Quo line (id or from-number)."""
    if not record:
        return False
    pid = record.get("phoneNumberId")
    if pid and config.QUO_PHONE_NUMBER_ID and pid == config.QUO_PHONE_NUMBER_ID:
        return True
    ours = e164(getattr(config, "QUO_FROM_NUMBER", None))
    return bool(ours and ours in _record_e164s(record))


def _is_our_conversation(record: dict | None, participant: str | None) -> bool:
    """Message/call is between Jared's line and this lead, and no one else."""
    if not involves_participant(record, participant):
        return False
    if not involves_our_line(record):
        return False
    target = e164(participant)
    ours = e164(getattr(config, "QUO_FROM_NUMBER", None))
    nums = _record_e164s(record)
    extras = nums - {n for n in (target, ours) if n}
    # A 1:1 thread should only have the lead and (optionally) our number.
    return not extras


def list_messages(participant: str, *, limit: int = 30) -> list[dict]:
    """Texts between Jared's Quo line and THIS lead only, newest first.

    The 2026 Quo API ignores a bare `participant` query and returns the whole
    inbox — that is what put other people's texts on the client card. Incoming
    is `from=<lead>`, outgoing is `to[all]=<lead>`. Every row is then checked
    against the lead's E.164 and our line id, so a missed filter never leaks.
    """
    e = e164(participant)
    if not e:
        return []
    want = max(1, min(int(limit or 10), 50))
    # Fetch a bit extra so a merge of both directions still fills `want`.
    fetch = min(max(want * 3, 20), 50)
    rows: list[dict] = []
    seen: set[str] = set()

    def _add(batch):
        for m in batch or []:
            if not isinstance(m, dict):
                continue
            mid = str(m.get("id") or "")
            if mid and mid in seen:
                continue
            if not _is_our_conversation(m, e):
                continue
            if mid:
                seen.add(mid)
            rows.append(m)

    queries = [
        {"phoneNumberId": config.QUO_PHONE_NUMBER_ID, "from": e, "limit": fetch},
        {"phoneNumberId": config.QUO_PHONE_NUMBER_ID, "to[all]": e, "limit": fetch},
        # Legacy OpenPhone: required `participants`; still filter client-side.
        {"phoneNumberId": config.QUO_PHONE_NUMBER_ID, "participants[]": e, "maxResults": fetch},
    ]
    for params in queries:
        try:
            data = _get("messages", params)
            batch = data.get("data", data.get("messages", data if isinstance(data, list) else []))
            _add(batch)
        except QuoError:
            continue
    rows.sort(key=lambda m: m.get("createdAt") or m.get("created_at") or "", reverse=True)
    return rows[:want]


def inbound_caller(call: dict | None) -> str | None:
    """The caller's E.164 on an incoming call — everyone except Jared's line."""
    if not call:
        return None
    ours = e164(getattr(config, "QUO_FROM_NUMBER", None))
    # Prefer an explicit from / external number.
    for key in ("from", "fromPhoneNumber", "externalNumber", "externalPhoneNumber"):
        v = call.get(key)
        n = e164(v if isinstance(v, str) else ((v or {}).get("phoneNumber") if isinstance(v, dict) else None))
        if n and n != ours:
            return n
    others = [n for n in _record_e164s(call) if n and n != ours]
    if len(others) == 1:
        return others[0]
    if others:
        return others[0]
    return None


def recent_inbound(*, since_iso: str | None = None, limit: int = 15) -> list[dict]:
    """Recent incoming calls on Jared's Quo line, newest first."""
    rows = list_calls(None, created_after=since_iso, limit=max(limit, 10))
    out = []
    for c in rows:
        direction = (c.get("direction") or "").lower()
        if direction not in {"incoming", "inbound"}:
            continue
        if not involves_our_line(c):
            # list_calls already scoped by phoneNumberId; still drop clearly-foreign.
            pid = c.get("phoneNumberId")
            if pid and config.QUO_PHONE_NUMBER_ID and pid != config.QUO_PHONE_NUMBER_ID:
                continue
        out.append(c)
    return out[: max(1, min(int(limit or 15), 30))]


def latest_outbound_to(participant: str, *, since_iso: str | None = None) -> dict | None:
    """The most recent outbound call from Jared's line to this number."""
    e = e164(participant)
    if not e:
        return None
    calls = list_calls(e, created_after=since_iso, limit=20)
    target = e
    for c in calls:
        direction = (c.get("direction") or "").lower()
        if direction not in {"outgoing", "outbound"}:
            continue
        if since_iso and (c.get("createdAt") or "") < since_iso:
            # createdAt[gte] may have been ignored by the legacy API
            continue
        if _call_involves(c, target):
            return c
    return None


def _call_involves(call: dict, e164_number: str) -> bool:
    """Whether this call involves the given number.

    If the record lists participants, require a real E.164 match (never
    attach some other lead's call). If it lists none — a detect/test payload
    already scoped to the current lead — trust the caller.
    """
    target = e164(e164_number)
    if not call or not target:
        return False
    nums = _record_e164s(call)
    if not nums:
        return True
    return target in nums


def classify_outcome(call: dict | None) -> tuple[str, dict]:
    """Map a Quo call record to a dialer outcome.

    Returns (outcome, details). Outcomes: answered, no-answer, voicemail, missed, failed, unknown.
    `call.answered` also fires when voicemail picks up — we prefer the completed
    record's voicemail field when deciding the final outcome.
    """
    if not call:
        return "unknown", {}
    status = (call.get("status") or "").lower()
    duration = call.get("duration")
    answered_at = call.get("answeredAt")
    voicemail = call.get("voicemail")
    details = {
        "callId": call.get("id"),
        "status": call.get("status"),
        "duration": duration,
        "answeredAt": answered_at,
        "completedAt": call.get("completedAt"),
        "hasVoicemail": bool(voicemail),
        "direction": call.get("direction"),
    }
    if status in {"no-answer", "no_answer", "unanswered"}:
        return "no-answer", details
    if status in {"missed"}:
        return "missed", details
    if status in {"failed", "busy", "canceled", "cancelled", "rejected"}:
        return "failed" if status == "failed" else status.replace("cancelled", "canceled"), details
    if voicemail and (not duration or duration < 8 or not answered_at):
        return "voicemail", details
    if voicemail and answered_at:
        # Connected, then a voicemail was left (unusual for outbound) — still flag it.
        details["note"] = "Voicemail present; may have been a machine pickup."
        return "voicemail", details
    if answered_at or status in {"in-progress", "in_progress", "answered", "completed"}:
        if answered_at or (isinstance(duration, (int, float)) and duration >= 5):
            return "answered", details
        if status == "completed" and not answered_at:
            return "no-answer", details
        return "answered", details
    if status in {"ringing", "initiated", "queued"}:
        return "ringing", details
    return "unknown", details


def is_terminal(call: dict | None) -> bool:
    if not call:
        return False
    status = (call.get("status") or "").lower()
    return status in {
        "completed",
        "no-answer",
        "no_answer",
        "missed",
        "failed",
        "busy",
        "canceled",
        "cancelled",
        "rejected",
        "voicemail",
    }


def is_answered(call: dict | None) -> bool:
    if not call:
        return False
    status = (call.get("status") or "").lower()
    if call.get("answeredAt") and status not in {"no-answer", "no_answer", "missed"}:
        return True
    return status in {"in-progress", "in_progress", "answered"}


def phone_dial_url(e164_number: str) -> str:
    """Quo mobile deep link that auto-dials from Jared's line. Mobile only."""
    number = e164(e164_number) or e164_number
    # `from` is the Quo number in E.164 (the public docs call it "Quo number").
    qs = urlencode({"number": number, "from": config.QUO_FROM_NUMBER, "action": "call"})
    return f"openphone://dial?{qs}"


def desktop_dial_url(e164_number: str) -> str:
    """tel: link for the Quo desktop app (must be the OS default caller)."""
    number = e164(e164_number) or e164_number
    return f"tel:{number}"


def dry_run_url(kind: str, e164_number: str) -> str:
    """A non-dialing placeholder so tests and DRY_RUN never trigger a real call."""
    number = e164(e164_number) or e164_number
    return f"/dry-run/{kind}?number={quote(number)}"


def verify_webhook_signature(
    raw_body: bytes,
    headers: dict[str, str],
    secret: str | None = None,
) -> bool:
    """Verify a Quo (2026) or legacy OpenPhone webhook signature.

    Returns True if valid, or if no secret is configured (first-run setup).
    When a secret IS configured, invalid signatures are rejected.
    """
    secret = secret if secret is not None else config.QUO_WEBHOOK_KEY
    if not secret:
        # During first-run, accept so we can finish setup; the endpoint should
        # still be unguessable and we log a warning.
        log.warning("Webhook received with no QUO_WEBHOOK_KEY configured; skipping verify")
        return True

    # New (Standard Webhooks / Svix style)
    wid = _header(headers, "webhook-id")
    wts = _header(headers, "webhook-timestamp")
    wsig = _header(headers, "webhook-signature")
    if wid and wts and wsig:
        try:
            ts = int(wts)
        except ValueError:
            return False
        if abs(time.time() - ts) > 5 * 60:
            return False
        key_b64 = secret[6:] if secret.startswith("whsec_") else secret
        try:
            key = base64.b64decode(key_b64)
        except Exception:
            key = secret.encode()
        signed = f"{wid}.{wts}.".encode() + raw_body
        expected = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
        for entry in wsig.split():
            entry = entry.strip()
            if "," in entry:
                ver, sig = entry.split(",", 1)
            elif "=" in entry:
                ver, sig = entry.split("=", 1)
            else:
                ver, sig = "v1", entry
            if ver != "v1":
                continue
            if hmac.compare_digest(sig, expected):
                return True
        return False

    # Legacy OpenPhone: OpenPhone-Signature: hmac;1;{timestamp_ms};{signature}
    legacy = _header(headers, "openphone-signature") or _header(headers, "OpenPhone-Signature")
    if legacy:
        parts = [p.strip() for p in legacy.split(";")]
        if len(parts) >= 4:
            ts, sig = parts[2], parts[3]
            try:
                ts_n = int(ts)
                # milliseconds
                if ts_n > 10_000_000_000:
                    ts_n = ts_n / 1000.0
                if abs(time.time() - ts_n) > 5 * 60:
                    return False
            except ValueError:
                return False
            signed = f"{ts}.".encode() + raw_body
            expected = hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
            return hmac.compare_digest(sig, expected)
    return False


def _header(headers: dict[str, str], name: str) -> str | None:
    want = name.lower()
    for k, v in headers.items():
        if k.lower() == want:
            return v if isinstance(v, str) else (v[0] if v else None)
    return None


def list_webhooks() -> list[dict]:
    for path in ("webhooks", "v1/webhooks"):
        try:
            data = _get(path)
            rows = data.get("data", data.get("webhooks", data if isinstance(data, list) else []))
            return list(rows or [])
        except QuoError:
            continue
    return []


def create_call_webhook(url: str, events: list[str] | None = None) -> dict:
    """Register a webhook for call lifecycle events. Returns the raw API body
    (may include a `key` / `whsec_` secret — callers must not log it)."""
    events = events or [
        "call.ringing",
        "call.answered",
        "call.completed",
        "call.missed",
        "call.recording.completed",
        "call.summary.completed",
        "call.voicemail.completed",
    ]
    body: dict[str, Any] = {
        "events": events,
        "url": url,
        "resourceIds": [config.QUO_PHONE_NUMBER_ID],
        "status": "enabled",
        "label": "Apex power dialer",
    }
    return _post("webhooks", body)


def extract_webhook_event(payload: dict) -> dict:
    """Normalize new and legacy webhook envelopes into a flat event."""
    ev_type = payload.get("type") or payload.get("event") or ""
    data = payload.get("data") or {}
    resource = data.get("resource") or data.get("object") or data
    context = data.get("context") or {}
    participants = context.get("participants") or {}
    external = participants.get("external") if isinstance(participants, dict) else None
    phone = None
    if isinstance(external, list) and external:
        phone = external[0]
    elif isinstance(resource, dict):
        parts = resource.get("participants") or resource.get("to")
        if isinstance(parts, list) and parts:
            p0 = parts[0]
            phone = p0 if isinstance(p0, str) else (p0.get("phoneNumber") or p0.get("number"))
        elif isinstance(parts, str):
            phone = parts
    return {
        "type": ev_type,
        "callId": (resource or {}).get("id") if isinstance(resource, dict) else None,
        "direction": (resource or {}).get("direction") if isinstance(resource, dict) else None,
        "status": (resource or {}).get("status") if isinstance(resource, dict) else None,
        "answeredAt": (resource or {}).get("answeredAt") if isinstance(resource, dict) else None,
        "createdAt": (resource or {}).get("createdAt") if isinstance(resource, dict) else None,
        "completedAt": (resource or {}).get("completedAt") if isinstance(resource, dict) else None,
        "duration": (resource or {}).get("duration") if isinstance(resource, dict) else None,
        "phoneNumberId": context.get("phoneNumberId") or (resource or {}).get("phoneNumberId"),
        "userId": context.get("userId"),
        "participant": phone,
        "rawType": ev_type,
    }
