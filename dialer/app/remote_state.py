"""Shared dialer state client for the Apex app (Fly) API.

Reads and writes 10-strike attempts, Follow Up no-answer counts, Calls for Today
membership, today's outcome log, and short in-call locks. Local sqlite remains
a fallback/backup when the API is unreachable. Nothing here places a call or
sends a text. Values are never logged.
"""
from __future__ import annotations

import logging
from typing import Any

import httpx

from . import config
from . import leads as leadsmod

log = logging.getLogger("dialer.remote")


def _headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


def _client(client: httpx.Client | None) -> tuple[httpx.Client, bool]:
    if client is not None:
        return client, False
    return httpx.Client(timeout=30), True


def _auth(client: httpx.Client) -> str | None:
    try:
        token, _user = leadsmod._apex_auth(client, jared_only=True)
        return token
    except Exception:
        log.exception("remote state auth failed")
        return None


def fetch_state(day: str | None = None, client: httpx.Client | None = None) -> dict | None:
    """GET /dialer/state. Returns the payload or None on failure."""
    c, own = _client(client)
    try:
        token = _auth(c)
        if not token:
            return None
        params = {"day": day} if day else None
        r = c.get(f"{config.APEX_API_BASE}/dialer/state", headers=_headers(token), params=params, timeout=30)
        if r.status_code >= 400:
            log.warning("GET /dialer/state failed status=%s", r.status_code)
            return None
        data = r.json()
        return data if isinstance(data, dict) else None
    except Exception:
        log.exception("GET /dialer/state failed")
        return None
    finally:
        if own:
            c.close()


def post(path: str, body: dict, client: httpx.Client | None = None) -> dict | None:
    """POST /dialer/<path>. Returns JSON or None on failure. Never logs body contents."""
    c, own = _client(client)
    try:
        token = _auth(c)
        if not token:
            return None
        r = c.post(
            f"{config.APEX_API_BASE}/dialer/{path.lstrip('/')}",
            headers=_headers(token),
            json=body,
            timeout=30,
        )
        if r.status_code >= 400 and r.status_code != 409:
            log.warning("POST /dialer/%s failed status=%s", path, r.status_code)
            return None
        try:
            data = r.json()
        except Exception:
            return None
        if r.status_code == 409:
            data = data if isinstance(data, dict) else {}
            data["ok"] = False
            data["conflict"] = True
        return data if isinstance(data, dict) else None
    except Exception:
        log.exception("POST /dialer/%s failed", path)
        return None
    finally:
        if own:
            c.close()


def set_attempt(lead_id: str, *, inc: bool = False, count: int | None = None, client: httpx.Client | None = None) -> dict | None:
    body: dict[str, Any] = {"leadId": lead_id}
    if inc:
        body["inc"] = True
    else:
        body["count"] = int(count or 0)
    return post("attempts", body, client=client)


def set_followup_no_answer(lead_id: str, *, inc: bool = False, count: int | None = None, client: httpx.Client | None = None) -> dict | None:
    body: dict[str, Any] = {"leadId": lead_id}
    if inc:
        body["inc"] = True
    else:
        body["count"] = int(count or 0)
    return post("followup-no-answers", body, client=client)


def put_calls_today(
    members: dict[str, dict],
    last_move_day: str | None = None,
    *,
    mode: str = "replace",
    remove_lead_id: str | None = None,
    client: httpx.Client | None = None,
) -> dict | None:
    payload = {
        "mode": mode if mode in {"union", "replace"} else "replace",
        "members": [
            {
                "leadId": lid,
                "addedAt": (row or {}).get("addedAt") or (row or {}).get("added_at"),
                "source": (row or {}).get("source"),
            }
            for lid, row in (members or {}).items()
            if lid
        ],
    }
    if last_move_day:
        payload["lastMoveDay"] = last_move_day
    if remove_lead_id:
        payload["removeLeadId"] = remove_lead_id
    return post("calls-today", payload, client=client)


def put_outcome(row: dict, client: httpx.Client | None = None) -> dict | None:
    body = {
        "ts": row.get("ts"),
        "day": row.get("day"),
        "leadId": row.get("lead_id") or row.get("leadId"),
        "name": row.get("name"),
        "phone": row.get("phone"),
        "outcome": row.get("outcome"),
        "duration": row.get("duration"),
        "callId": row.get("call_id") or row.get("callId"),
        "details": row.get("details") if isinstance(row.get("details"), dict) else None,
        "sessionId": row.get("session_id") or row.get("sessionId"),
    }
    return post("outcomes", body, client=client)


def acquire_lock(
    lead_id: str,
    *,
    session_id: str | None,
    ttl_seconds: int | None = None,
    source: str = "dial",
    client: httpx.Client | None = None,
) -> dict | None:
    return post(
        "locks",
        {
            "action": "acquire",
            "leadId": lead_id,
            "sessionId": session_id,
            "ttlSeconds": int(ttl_seconds or getattr(config, "DIAL_LOCK_SECONDS", 120)),
            "source": source,
        },
        client=client,
    )


def release_lock(lead_id: str, *, session_id: str | None = None, client: httpx.Client | None = None) -> dict | None:
    return post(
        "locks",
        {"action": "release", "leadId": lead_id, "sessionId": session_id},
        client=client,
    )


def migrate(payload: dict, client: httpx.Client | None = None) -> dict | None:
    return post("migrate", payload, client=client)


def locked_lead_ids(state: dict | None, *, except_session: str | None = None) -> set[str]:
    """Lead ids with a live lock held by another session."""
    out: set[str] = set()
    if not state:
        return out
    locks = state.get("locks") or {}
    if not isinstance(locks, dict):
        return out
    for lead_id, row in locks.items():
        if not lead_id:
            continue
        if except_session and isinstance(row, dict) and row.get("sessionId") == except_session:
            continue
        out.add(str(lead_id))
    return out


def outcome_lead_ids(state: dict | None) -> set[str]:
    ids: set[str] = set()
    if not state:
        return ids
    for row in state.get("outcomesToday") or []:
        if not isinstance(row, dict):
            continue
        if (row.get("outcome") or "") in {"canceled", "incoming", "inbound"}:
            continue
        details = row.get("details") or {}
        if isinstance(details, dict) and str(details.get("direction") or "").lower() in {"incoming", "inbound"}:
            continue
        lid = row.get("leadId") or row.get("lead_id")
        if lid:
            ids.add(str(lid))
    return ids
