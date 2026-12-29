"""Load Didn't Answer leads, apply exclusions, and build the client-info card."""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from . import config

log = logging.getLogger("dialer.leads")

STOP_RE = re.compile(r"^\s*(stop|unsubscribe|quit|cancel|end)\b", re.I)
MT = ZoneInfo(config.MOUNTAIN)

def _norm_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (name or "").lower()).strip()


def e164(phone: str | None) -> str | None:
    digits = re.sub(r"\D", "", phone or "")
    if len(digits) == 10:
        return "+1" + digits
    if len(digits) == 11 and digits[0] == "1":
        return "+" + digits
    if len(digits) >= 11 and digits.startswith("1") is False and len(digits) <= 15:
        return "+" + digits
    return None


def last10(phone: str | None) -> str | None:
    digits = re.sub(r"\D", "", phone or "")
    return digits[-10:] if len(digits) >= 10 else None


def is_do_not_contact(name: str | None, phone: str | None = None) -> bool:
    n = _norm_name(name or "")
    if not n:
        return False
    parts = n.split()
    for blocked in config.DO_NOT_CONTACT_NAMES:
        b = _norm_name(blocked)
        bp = b.split()
        if n == b:
            return True
        # "P Taggart" should match "Patricia Taggart" or "P. Taggart" by last name
        # plus a first-name initial, not every Taggart in the world if we only have a last name...
        # For a single-letter first token, match last name + first initial.
        if len(bp) >= 2 and len(bp[0]) == 1 and len(parts) >= 2:
            if parts[-1] == bp[-1] and parts[0].startswith(bp[0]):
                return True
        # Full first+last contained in the lead name (Christopher Espinoza).
        if len(bp) >= 2 and bp[0] in parts and bp[-1] == parts[-1]:
            return True
        if n == b or b in n:
            # Require the blocked last name to be a name token to avoid
            # "Christopher" matching a longer unrelated name via `b in n` on first name only.
            if bp[-1] in parts and (len(bp) == 1 or bp[0] in parts or (len(bp[0]) == 1 and parts[0].startswith(bp[0]))):
                return True
    return False


def is_stop_text(text: str | None) -> bool:
    return bool(STOP_RE.search(text or ""))


def incoming_stop(messages: list[dict]) -> bool:
    for m in messages or []:
        direction = (m.get("direction") or "").lower()
        if direction in {"incoming", "inbound"} and is_stop_text(m.get("text") or m.get("body") or m.get("content")):
            return True
    return False


def created_at(obj: dict) -> datetime | None:
    raw = obj.get("createdAt") or obj.get("created_at") or obj.get("at")
    if not raw:
        return None
    try:
        return datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None


def is_today_mountain(ts: datetime | None, now: datetime | None = None) -> bool:
    if ts is None:
        return False
    now = now or datetime.now(timezone.utc)
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    return ts.astimezone(MT).date() == now.astimezone(MT).date()


def outbound_called_today(calls: list[dict], now: datetime | None = None) -> bool:
    for c in calls or []:
        direction = (c.get("direction") or "").lower()
        if direction not in {"outgoing", "outbound"}:
            continue
        if is_today_mountain(created_at(c), now):
            return True
    return False


def last_no_answer_at(lead: dict) -> datetime | None:
    times: list[datetime] = []
    for e in lead.get("events") or []:
        if (e.get("type") or "") == "no_answer":
            t = created_at(e)
            if t:
                times.append(t)
    if times:
        return max(times)
    t = created_at({"createdAt": lead.get("updatedAt") or lead.get("updated_at")})
    return t


def _apex_login(client: httpx.Client) -> str:
    """Return a bearer token. Prefer Jared's own account when configured."""
    from . import identity

    employee = identity.session_auth()
    if employee:
        return employee[0]
    attempts = []
    if config.APEX_APP_JARED_EMAIL and config.APEX_APP_JARED_PASSWORD:
        attempts.append((config.APEX_APP_JARED_EMAIL, config.APEX_APP_JARED_PASSWORD))
    if config.APEX_APP_EMAIL and config.APEX_APP_PASSWORD:
        attempts.append((config.APEX_APP_EMAIL, config.APEX_APP_PASSWORD))
    last_err: Exception | None = None
    for email, password in attempts:
        try:
            r = client.post(
                f"{config.APEX_API_BASE}/auth/login",
                json={"email": email, "password": password},
                timeout=30,
            )
            r.raise_for_status()
            token = r.json().get("token")
            if token:
                return token
        except Exception as e:  # noqa: BLE001 — try the next account
            last_err = e
            log.warning("Apex login failed for a configured account")
    raise RuntimeError(f"Apex login failed: {last_err}")


def fetch_no_answer_leads(client: httpx.Client | None = None) -> list[dict]:
    own = client is None
    client = client or httpx.Client()
    try:
        token = _apex_login(client)
        headers = {"Authorization": f"Bearer {token}"}
        leads: dict[str, dict] = {}
        for path in ("/leads/no-answer", "/leads/mine"):
            r = client.get(f"{config.APEX_API_BASE}{path}", headers=headers, timeout=45)
            r.raise_for_status()
            body = r.json()
            rows = body.get("leads") if isinstance(body, dict) else body
            for lead in rows or []:
                if lead.get("stage") == "no_answer" and lead.get("claimedBy") == config.JARED_CLAIMED_BY:
                    leads[lead["id"]] = lead
        return list(leads.values())
    finally:
        if own:
            client.close()


def fetch_lead_detail(lead_id: str, client: httpx.Client | None = None) -> dict | None:
    own = client is None
    client = client or httpx.Client()
    try:
        token = _apex_login(client)
        r = client.get(
            f"{config.APEX_API_BASE}/leads/{lead_id}",
            headers={"Authorization": f"Bearer {token}"},
            timeout=30,
        )
        if r.status_code == 404:
            return None
        r.raise_for_status()
        body = r.json()
        return body.get("lead", body)
    except Exception:
        log.exception("Failed to fetch lead detail")
        return None
    finally:
        if own:
            client.close()


def verify_apex_login(email: str, password: str, client: httpx.Client | None = None) -> bool:
    own = client is None
    client = client or httpx.Client()
    try:
        r = client.post(
            f"{config.APEX_API_BASE}/auth/login",
            json={"email": email, "password": password},
            timeout=20,
        )
        if r.status_code >= 400:
            return False
        return bool(r.json().get("token"))
    except Exception:
        return False
    finally:
        if own:
            client.close()



def notion_status(lead: dict) -> str | None:
    notion = lead.get("notion") if isinstance(lead.get("notion"), dict) else {}
    return notion.get("status") or lead.get("pipelineStatus") or lead.get("status")


def is_current_client(lead: dict, notion: dict | None = None) -> bool:
    status = (notion or {}).get("status") if notion else notion_status(lead)
    if (lead.get("stage") or "").lower() == "sold":
        return True
    return (status or "") in config.CURRENT_CLIENT_STATUSES


def never_text_reason(lead: dict, messages: list[dict] | None = None) -> str | None:
    """Why this lead must not be texted, or None if a text is allowed.

    Covers the standing never-text list (named DNC contacts), STOP/opt-out,
    Sold, and current clients (Notion pipeline statuses like Final Set).
    """
    if not lead:
        return None
    name = lead.get("customerName") or lead.get("name")
    phone = lead.get("phone") or lead.get("e164")
    if lead.get("doNotContact") or is_do_not_contact(name, phone):
        return "do_not_contact"
    skip = lead.get("skipReason")
    if skip == "stop" or incoming_stop(messages or []):
        return "stop"
    if skip in {"sold", "current_client"}:
        return skip
    if (lead.get("stage") or "").lower() == "sold" or lead.get("currentClient") or is_current_client(lead):
        return "sold" if (lead.get("stage") or "").lower() == "sold" else "current_client"
    return None


def never_text_message(reason: str | None, name: str | None = None) -> str:
    who = (name or "").strip() or "This lead"
    if reason == "do_not_contact":
        return f"{who} is on the never-text list. The move was not made and no text was sent."
    if reason == "stop":
        return f"{who} opted out (STOP). The move was not made and no text was sent."
    if reason == "sold":
        return f"{who} is marked Sold. The move was not made and no text was sent."
    if reason == "current_client":
        return f"{who} is a current client. The move was not made and no text was sent."
    return f"{who} must not be texted. The move was not made and no text was sent."



_US_STATE_NAMES = {
    "ALABAMA": "AL", "ALASKA": "AK", "ARIZONA": "AZ", "ARKANSAS": "AR",
    "CALIFORNIA": "CA", "COLORADO": "CO", "CONNECTICUT": "CT", "DELAWARE": "DE",
    "FLORIDA": "FL", "GEORGIA": "GA", "HAWAII": "HI", "IDAHO": "ID",
    "ILLINOIS": "IL", "INDIANA": "IN", "IOWA": "IA", "KANSAS": "KS",
    "KENTUCKY": "KY", "LOUISIANA": "LA", "MAINE": "ME", "MARYLAND": "MD",
    "MASSACHUSETTS": "MA", "MICHIGAN": "MI", "MINNESOTA": "MN", "MISSISSIPPI": "MS",
    "MISSOURI": "MO", "MONTANA": "MT", "NEBRASKA": "NE", "NEVADA": "NV",
    "NEW HAMPSHIRE": "NH", "NEW JERSEY": "NJ", "NEW MEXICO": "NM", "NEW YORK": "NY",
    "NORTH CAROLINA": "NC", "NORTH DAKOTA": "ND", "OHIO": "OH", "OKLAHOMA": "OK",
    "OREGON": "OR", "PENNSYLVANIA": "PA", "RHODE ISLAND": "RI", "SOUTH CAROLINA": "SC",
    "SOUTH DAKOTA": "SD", "TENNESSEE": "TN", "TEXAS": "TX", "UTAH": "UT",
    "VERMONT": "VT", "VIRGINIA": "VA", "WASHINGTON": "WA", "WEST VIRGINIA": "WV",
    "WISCONSIN": "WI", "WYOMING": "WY", "DISTRICT OF COLUMBIA": "DC",
    "WASHINGTON DC": "DC", "WASHINGTON D C": "DC",
}
_US_ABBR = set(_US_STATE_NAMES.values())


def _normalize_state(raw: str | None) -> str | None:
    if not raw:
        return None
    s = " ".join(str(raw).replace(".", " ").split()).strip()
    if not s:
        return None
    up = s.upper()
    if len(up) == 2 and up in _US_ABBR:
        return up
    if up in _US_STATE_NAMES:
        return _US_STATE_NAMES[up]
    return None


def lead_region(lead: dict) -> str | None:
    """US state abbreviation from the lead's state field, or parsed from the address."""
    import re as _re

    if not isinstance(lead, dict):
        return None
    for key in ("state", "region", "st"):
        n = _normalize_state(lead.get(key))
        if n:
            return n
    addr = (
        lead.get("fullAddress")
        or lead.get("address")
        or " ".join(
            x
            for x in [
                lead.get("addressLine1"),
                lead.get("city"),
                lead.get("state"),
                lead.get("zip"),
            ]
            if x
        )
        or ""
    )
    addr = str(addr).strip()
    if not addr:
        return None
    m = _re.search(r",\s*([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*$", addr)
    if m:
        n = _normalize_state(m.group(1))
        if n:
            return n
    m = _re.search(r",\s*([A-Za-z][A-Za-z .]{2,})(?:\s+\d{5}(?:-\d{4})?)?\s*$", addr)
    if m:
        n = _normalize_state(m.group(1))
        if n:
            return n
    m = _re.search(r"\b([A-Za-z]{2})\s+\d{5}(?:-\d{4})?\s*$", addr)
    if m:
        return _normalize_state(m.group(1))
    return None


def denver_today(now=None) -> str:
    """YYYY-MM-DD in America/Denver."""
    from datetime import datetime
    from zoneinfo import ZoneInfo

    dt = now or datetime.now(ZoneInfo("America/Denver"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=ZoneInfo("America/Denver"))
    else:
        dt = dt.astimezone(ZoneInfo("America/Denver"))
    return dt.date().isoformat()


def next_business_day(now=None) -> str:
    """Next Monday-Friday after today, America/Denver.

    Saturday and Sunday skip to Monday. Friday also skips to Monday.
    Monday through Thursday return the following calendar day.
    """
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo

    dt = now or datetime.now(ZoneInfo("America/Denver"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=ZoneInfo("America/Denver"))
    else:
        dt = dt.astimezone(ZoneInfo("America/Denver"))
    day = dt.date() + timedelta(days=1)
    while day.weekday() >= 5:  # 5=Saturday, 6=Sunday
        day += timedelta(days=1)
    return day.isoformat()


def default_follow_up_date(now=None) -> str:
    """Two days from today, America/Denver."""
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo

    dt = now or datetime.now(ZoneInfo("America/Denver"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=ZoneInfo("America/Denver"))
    else:
        dt = dt.astimezone(ZoneInfo("America/Denver"))
    return (dt.date() + timedelta(days=2)).isoformat()


def validate_follow_up_date(value: str | None, *, now=None) -> str:
    """Require YYYY-MM-DD on or after today (America/Denver). Same format the phone app sends."""
    from datetime import date as date_cls

    raw = (value or "").strip()
    if not raw:
        raise ValueError("Pick a follow-up date.")
    if len(raw) >= 10 and raw[4] == "-" and raw[7] == "-":
        iso = raw[:10]
    else:
        raise ValueError("Follow-up date must be YYYY-MM-DD, same as the phone app.")
    try:
        y, m, d = (int(p) for p in iso.split("-"))
        parsed = date_cls(y, m, d)
    except ValueError as e:
        raise ValueError("Follow-up date must be a real calendar day (YYYY-MM-DD).") from e
    today = date_cls.fromisoformat(denver_today(now))
    if parsed < today:
        raise ValueError("Follow-up date can't be in the past.")
    return parsed.isoformat()



def count_no_answer_attempts(lead: dict) -> int:
    """How many didn't-answer marks the Apex app has recorded on this lead (events).

    The Apex API has no dedicated attempt-count field. Each successful
    POST /leads/:id/no-answer appends a no_answer event — but that endpoint
    409s when the lead is already in the no_answer stage, so later dialer
    attempts are tracked locally in the dialer database.
    """
    n = 0
    for e in lead.get("events") or []:
        t = (e.get("type") or "").replace("-", "_").lower()
        if t == "no_answer":
            n += 1
    return n


def is_uploaded_lead(lead: dict | None) -> bool:
    """Admin lead-list CSV upload. Angi exports (source angi-csv) are not uploads."""
    if not lead:
        return False
    inbox = str(lead.get("inbox") or "").strip().lower()
    if inbox == "upload":
        return True
    if inbox == "angi":
        return False
    source = str(lead.get("source") or "").strip().lower()
    external = str(lead.get("externalId") or lead.get("external_id") or "").strip().lower()
    return source == "csv" or external.startswith("csv-")


def new_inbox_name(lead: dict | None, list_name: str | None) -> str | None:
    """'unclaimed' or 'uploaded' when this row is still a new-leads inbox, else None."""
    if list_name in {"active", "no_answer", "follow_ups", "calls_today", "sold", "lost", "bad_phone"}:
        return None
    stage = (lead or {}).get("stage")
    if list_name not in {"unclaimed", "uploaded"} and stage != "unclaimed":
        return None
    if list_name == "uploaded" or is_uploaded_lead(lead):
        return "uploaded"
    return "unclaimed"


def _lead_phones(lead: dict) -> list[str]:
    raw = lead.get("phones")
    if isinstance(raw, list):
        phones = [str(phone).strip() for phone in raw if str(phone or "").strip()]
        if phones:
            return phones
    one = str(lead.get("phone") or "").strip()
    return [one] if one else []


def public_lead(lead: dict, *, skip_reason: str | None = None, list_name: str | None = None) -> dict:
    """Safe subset for the UI.

    New Leads by Angi and Uploaded Leads only expose name and state (plus id)
    until someone claims them. Phone, email, address, and project details are
    not sent to the browser for those lists.
    """
    inbox_name = new_inbox_name(lead, list_name)
    region = lead_region(lead)
    if inbox_name:
        return {
            "id": lead.get("id"),
            "name": lead.get("customerName") or lead.get("name") or "Unknown",
            "state": region,
            "listName": inbox_name,
            "stage": "unclaimed",
            "source": lead.get("source"),
        }

    lna = last_no_answer_at(lead)
    current = is_current_client(lead)
    auto_block = skip_reason
    return {
        "id": lead.get("id"),
        "name": lead.get("customerName") or lead.get("name") or "Unknown",
        "state": region,
        "phone": lead.get("phone"),
        "phones": _lead_phones(lead),
        "e164": e164(lead.get("phone")),
        "email": lead.get("email"),
        "address": lead.get("fullAddress")
        or " ".join(
            x
            for x in [
                lead.get("addressLine1"),
                lead.get("city"),
                lead.get("state"),
                lead.get("zip"),
            ]
            if x
        ).strip()
        or None,
        "scope": lead.get("service"),
        "description": lead.get("description"),
        "angiUrl": lead.get("angiUrl"),
        "stage": lead.get("stage"),
        "source": lead.get("source"),
        "lastNoAnswerAt": lna.isoformat() if lna else None,
        "updatedAt": lead.get("updatedAt"),
        "skipReason": auto_block,
        "skipReasonLabel": skip_reason_label(auto_block),
        "autoDialBlocked": bool(auto_block),
        "alreadyDialedToday": auto_block == "already_called_today",
        "currentClient": current,
        "manualCallOk": (not is_do_not_contact(lead.get("customerName") or lead.get("name"), lead.get("phone")))
        and bool(e164(lead.get("phone"))),
        "doNotContact": is_do_not_contact(lead.get("customerName") or lead.get("name"), lead.get("phone")),
        "listName": list_name,
        "notionUrl": (lead.get("notion") or {}).get("url") if isinstance(lead.get("notion"), dict) else lead.get("notionUrl"),
        "quoteAmount": (lead.get("notion") or {}).get("quoteAmount") if isinstance(lead.get("notion"), dict) else lead.get("quoteAmount"),
        "pipelineStatus": (lead.get("notion") or {}).get("status") if isinstance(lead.get("notion"), dict) else lead.get("pipelineStatus"),
        "lastContacted": (lead.get("notion") or {}).get("lastContacted") if isinstance(lead.get("notion"), dict) else lead.get("lastContacted"),
        "lastNote": _last_note(lead),
        "needsFollowUp": bool(lead.get("needsFollowUp")),
        "followUpAt": lead.get("followUpAt") or lead.get("follow_up_at"),
        "followUpDate": lead.get("followUpDate") or lead.get("follow_up_date"),
        "createdAt": lead.get("createdAt") or lead.get("created_at"),
        "claimedBy": lead.get("claimedBy"),
        "claimedByName": lead.get("claimedByName"),
        "noAnswerAttempts": count_no_answer_attempts(lead),
        "noAnswerLimit": getattr(config, "NO_ANSWER_LOST_AFTER", 10),
    }


def _last_note(lead: dict) -> str | None:
    notes = []
    notion = lead.get("notion") if isinstance(lead.get("notion"), dict) else {}
    if notion.get("notes"):
        notes.append(str(notion["notes"]).strip())
    for e in reversed(lead.get("events") or []):
        note = (e.get("note") or "").strip()
        if note and e.get("type") not in {"imported", "email_captured"}:
            notes.append(note)
            break
    # Prefer a short preview.
    text = "\n\n".join(n for n in notes if n).strip()
    if not text:
        return None
    return text if len(text) <= 600 else text[:580] + "…"



def extract_angi_interview(lead: dict | None, detail: dict | None = None) -> list[dict]:
    """Angi intake questions and the customer's answers, if the Apex record has them."""
    merged = dict(lead or {})
    if detail:
        merged.update({k: v for k, v in detail.items() if v not in (None, "", [], {})})
    interview = (
        merged.get("interview")
        or merged.get("angiInterview")
        or merged.get("answers")
        or merged.get("questions")
        or []
    )
    rows = []
    if isinstance(interview, list):
        for item in interview:
            if isinstance(item, dict):
                q = item.get("question") or item.get("q") or item.get("prompt") or ""
                a = item.get("answer") or item.get("a") or item.get("response") or item.get("value") or ""
                if q or a:
                    rows.append({"question": str(q).strip(), "answer": str(a).strip()})
            elif isinstance(item, str) and item.strip():
                rows.append({"question": "", "answer": item.strip()})
    return rows


def extract_angi_notes(lead: dict | None, detail: dict | None = None, notion: dict | None = None, *, cache: dict | None = None) -> dict:
    """The notes / message the customer entered on their Angi lead.

    Apex lead fields (description, comments, angiNotice, interview) come
    first. Those are empty on angi-poll imports, so we also read the
    Customer Pipeline "Notes" property (live Notion when NOTION_TOKEN is
    set, otherwise a local cache). Notes are stored as
    "Angi Job #N. <customer comments>. NOTE: <staff file note>".
    """
    merged = dict(lead or {})
    if detail:
        for k, v in detail.items():
            if v not in (None, "", [], {}):
                merged[k] = v
    interview = extract_angi_interview(merged)
    # Field names the Apex / Angi payload has used for the customer's own words.
    text_keys = (
        "description",
        "angiNotice",
        "angiNotes",
        "angi_notes",
        "customerComments",
        "customerComment",
        "customerMessage",
        "customerNotes",
        "additionalComments",
        "additionalComment",
        "jobDetails",
        "jobDescription",
        "jobNotes",
        "comments",
        "comment",
        "message",
        "notes",  # lead-level, not Notion
    )
    parts: list[str] = []
    seen: set[str] = set()
    for k in text_keys:
        v = merged.get(k)
        if not v or not isinstance(v, str):
            continue
        s = v.strip()
        if not s or s in seen:
            continue
        # Skip obvious system lines — not something the customer typed.
        low = s.lower()
        if low in {"synced from angi-poll", "imported from angi", "imported via angi-poll"}:
            continue
        seen.add(s)
        parts.append(s)
    text = "\n\n".join(parts).strip() or None
    staff_note = None
    angi_job = None
    source = "apex" if text else None
    known_empty = False

    # If Apex did not carry the customer's Angi comments, take them from
    # the Notion Customer Pipeline Notes property (or the local cache).
    if not text:
        parsed = lookup_pipeline_angi_notes(merged, notion=notion, cache=cache)
        if parsed:
            text = parsed.get("text") or None
            staff_note = parsed.get("staffNote") or None
            angi_job = parsed.get("angiJobNumber")
            if text:
                source = parsed.get("source") or "notion"
            known_empty = bool(parsed.get("knownEmpty"))
    return {
        "text": text,
        "interview": interview,
        "notice": (merged.get("angiNotice") or None) if isinstance(merged.get("angiNotice"), str) else None,
        "staffNote": staff_note,
        "angiJobNumber": angi_job,
        "source": source,
        "knownEmpty": known_empty and not text,
        "empty": not (text or interview),
    }


_ANGI_JOB_RE = re.compile(r"Angi\s+Job\s*#\s*(\d+)\s*\.?\s*", re.I)
_NO_COMMENTS_RE = re.compile(
    r"^no customer comments provided(?:\s+in\s+(?:the\s+)?lead email)?\.?\s*",
    re.I,
)
_GENERIC_LEAD_RE = re.compile(
    r"^(?:draftsperson/?cadd lead(?:\s+from\s+angi)?|"
    r"draftsperson or cadd expert(?:\s*\([^)]*\))?)\.?\s*",
    re.I,
)
# Staff file notes use a standalone "NOTE:" label. Do not split on
# "Customer note:" (the customer's own words).
_STAFF_SPLIT_RE = re.compile(r"(?:^|\s+|\n+)(?<![Cc]ustomer\s)NOTE:\s+", re.I)
_CUSTOMER_NOTE_LABEL = re.compile(
    r"customer note:\s*['\"]?(.*?)['\"]?\s*$", re.I | re.S
)
_ALT_PHONE_RE = re.compile(r"(?:^|\s+)Alt phone:.*$", re.I)


def parse_pipeline_angi_notes(notes: str | None) -> dict:
    """Pull the customer's Angi comments out of a Customer Pipeline Notes value.

    Typical shape:
    ``Angi Job #332278639. I am wanting to build a detached garage. NOTE: filed New Build...``
    Returns empty text (and knownEmpty=True) when the row is an Angi lead
    that had no customer comments, or only a generic service stub.
    Notes that are not Angi-formatted (e.g. a later staff memo) are ignored
    so they are not shown as something the customer typed on Angi.
    """
    raw = (notes or "").strip()
    empty = {
        "text": None,
        "staffNote": None,
        "angiJobNumber": None,
        "full": raw or None,
        "empty": True,
        "knownEmpty": False,
        "source": None,
    }
    if not raw:
        return empty
    m = _ANGI_JOB_RE.search(raw)
    if not m:
        return empty
    angi_job = m.group(1)
    after = raw[m.end() :]
    staff = None
    sm = _STAFF_SPLIT_RE.search(after)
    if sm:
        customer = after[: sm.start()].strip()
        staff = after[sm.end() :].strip() or None
    else:
        customer = after.strip()
    customer = _ALT_PHONE_RE.sub("", customer or "").strip()
    if customer and _NO_COMMENTS_RE.match(customer):
        customer = _NO_COMMENTS_RE.sub("", customer).strip()
        customer = _ALT_PHONE_RE.sub("", customer).strip() or None
        known_empty = not customer
    else:
        known_empty = False
    if customer and _GENERIC_LEAD_RE.match(customer):
        rest = _GENERIC_LEAD_RE.sub("", customer).strip()
        cm = _CUSTOMER_NOTE_LABEL.search(rest) if rest else None
        if cm:
            s = cm.group(1).strip().strip("'\"").rstrip(".").strip().strip("'\"")
            customer = s or None
        elif not rest:
            customer = None
            known_empty = True
        else:
            customer = rest
    return {
        "text": customer or None,
        "staffNote": staff,
        "angiJobNumber": angi_job,
        "full": raw,
        "empty": not bool(customer),
        "knownEmpty": known_empty or (not customer and bool(angi_job)),
        "source": "notion" if (customer or staff or angi_job) else None,
    }


# Local snapshot of Customer Pipeline Notes, used when NOTION_TOKEN is
# not set on this machine. Matched by last-10 phone, full name, Job ID,
# or Angi job #. Never written back to Notion.
_cache_lock = threading.Lock()
_cache_mem: dict | None = None
_cache_mtime: float | None = None
_cache_override: dict | None = None
_cache_disable_disk = False


def angi_notes_cache_path() -> Path:
    return Path(config.DATA_DIR) / "angi_notes_cache.json"


def set_angi_notes_cache_for_tests(
    cache: dict | None, *, disable_disk: bool = True
) -> None:
    """Unit tests inject a cache and skip the on-disk snapshot."""
    global _cache_override, _cache_disable_disk, _cache_mem, _cache_mtime
    _cache_override = cache
    _cache_disable_disk = disable_disk
    _cache_mem = None
    _cache_mtime = None


def _index_angi_notes_cache(rows: list[dict]) -> dict:
    by_last10: dict[str, dict] = {}
    by_name: dict[str, list[dict]] = {}
    by_job: dict[str, dict] = {}
    by_angi: dict[str, dict] = {}
    for raw in rows or []:
        if not isinstance(raw, dict):
            continue
        notes = raw.get("notes") or raw.get("Notes") or ""
        name = raw.get("name") or raw.get("Customer Name") or ""
        job = raw.get("jobId") or raw.get("Job ID") or raw.get("job_id")
        if isinstance(job, int):
            job = f"JOB-{job}"
        job_s = str(job).strip().upper() if job else ""
        if job_s and job_s.isdigit():
            job_s = f"JOB-{job_s}"
        last = last10(raw.get("last10") or raw.get("phone") or raw.get("Phone"))
        parsed = parse_pipeline_angi_notes(notes) if notes else {}
        angi = raw.get("angiJobNumber") or raw.get("angi_job") or (parsed or {}).get("angiJobNumber")
        row = {
            "name": name,
            "jobId": job_s or None,
            "last10": last,
            "notes": notes,
            "angiJobNumber": str(angi) if angi else None,
            "leadSource": raw.get("leadSource") or raw.get("Lead Source"),
        }
        if last:
            by_last10[last] = row
        if job_s:
            by_job[job_s] = row
            by_job[job_s.replace("JOB-", "")] = row
        if row["angiJobNumber"]:
            by_angi[str(row["angiJobNumber"])] = row
        nn = _norm_name(name)
        if nn:
            by_name.setdefault(nn, []).append(row)
    return {
        "by_last10": by_last10,
        "by_name": by_name,
        "by_job": by_job,
        "by_angi": by_angi,
        "rows": rows,
    }


def load_angi_notes_cache(*, force: bool = False) -> dict:
    """In-memory index of the local Customer Pipeline Notes snapshot."""
    if _cache_override is not None:
        indexed = _cache_override
        if "by_last10" not in indexed:
            indexed = _index_angi_notes_cache(indexed.get("rows") or [])
        return indexed
    if _cache_disable_disk:
        return _index_angi_notes_cache([])
    path = angi_notes_cache_path()
    try:
        mtime = path.stat().st_mtime if path.is_file() else None
    except OSError:
        mtime = None
    with _cache_lock:
        if (
            not force
            and _cache_mem is not None
            and _cache_mtime == mtime
        ):
            return _cache_mem
        rows: list[dict] = []
        if path.is_file():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    rows = data.get("rows") or []
                elif isinstance(data, list):
                    rows = data
            except Exception:
                log.exception("angi notes cache failed to load")
                rows = []
        indexed = _index_angi_notes_cache(rows)
        globals()["_cache_mem"] = indexed
        globals()["_cache_mtime"] = mtime
        return indexed


def match_angi_notes_cache(lead: dict | None, cache: dict | None = None) -> dict | None:
    """Find a cache row for this lead. Full name only — never last-name-only."""
    if not lead:
        return None
    idx = cache if cache and "by_last10" in (cache or {}) else load_angi_notes_cache()
    if cache and "by_last10" not in cache:
        idx = _index_angi_notes_cache(cache.get("rows") or cache if isinstance(cache, list) else [])
    last = last10(lead.get("phone") or lead.get("e164") or lead.get("Phone"))
    if last and idx["by_last10"].get(last):
        return idx["by_last10"][last]
    # Angi lead id (Apex externalId / angiUrl) or Angi job #.
    angi_ids: list[str] = []
    for k in ("externalId", "angiId", "angi_id", "angiJobNumber", "callId"):
        v = lead.get(k)
        if v:
            angi_ids.append(re.sub(r"\D", "", str(v)))
    url = lead.get("angiUrl") or lead.get("angi_url") or ""
    m = re.search(r"/leads/(\d+)", str(url))
    if m:
        angi_ids.append(m.group(1))
    notes_blob = " ".join(str(lead.get(k) or "") for k in ("description", "notes", "angiNotice"))
    for m in _ANGI_JOB_RE.finditer(notes_blob):
        angi_ids.append(m.group(1))
    for aid in angi_ids:
        if aid and idx["by_angi"].get(aid):
            return idx["by_angi"][aid]
    job = lead.get("jobId") or lead.get("job_id") or lead.get("Job ID")
    if job:
        js = str(job).strip().upper()
        if js.isdigit():
            js = f"JOB-{js}"
        if idx["by_job"].get(js) or idx["by_job"].get(js.replace("JOB-", "")):
            return idx["by_job"].get(js) or idx["by_job"].get(js.replace("JOB-", ""))
    nn = _norm_name(
        lead.get("customerName") or lead.get("name") or lead.get("Customer Name") or ""
    )
    if nn:
        hits = idx["by_name"].get(nn) or []
        if len(hits) == 1:
            return hits[0]
        # Multiple exact full-name hits: only use if a phone also agrees,
        # otherwise refuse to guess.
        if last:
            for h in hits:
                if h.get("last10") == last:
                    return h
    return None


def lookup_pipeline_angi_notes(
    lead: dict | None,
    notion: dict | None = None,
    cache: dict | None = None,
) -> dict | None:
    """Best Customer Pipeline Notes for this lead, already parsed.

    Preference: a Notion page already attached to the lead (live API),
    then the local cache by phone / name / job / Angi id.
    """
    notion = notion or ((lead or {}).get("notion") if isinstance((lead or {}).get("notion"), dict) else None) or {}
    parsed = parse_pipeline_angi_notes(notion.get("notes") if isinstance(notion, dict) else None)
    if parsed and parsed.get("text"):
        return parsed
    fallback = parsed if parsed and (parsed.get("staffNote") or parsed.get("knownEmpty")) else None
    row = match_angi_notes_cache(lead, cache=cache)
    if row and row.get("notes"):
        p = parse_pipeline_angi_notes(row.get("notes"))
        if p and (p.get("text") or p.get("staffNote") or p.get("knownEmpty")):
            return p
    return fallback


def build_recent_conversation(
    messages: list[dict] | None,
    calls: list[dict] | None,
    *,
    limit: int = 10,
) -> list[dict]:
    """Unified thread of texts and calls with this lead, newest first."""
    items: list[dict] = []
    for m in messages or []:
        pub = _public_message(m)
        at = pub.get("at") or ""
        items.append({**pub, "kind": "text", "at": at})
    for c in calls or []:
        pub = _public_call(c)
        at = pub.get("at") or pub.get("answeredAt") or pub.get("completedAt") or ""
        items.append({**pub, "kind": "call", "at": at})
    items.sort(key=lambda r: r.get("at") or "", reverse=True)
    return items[: max(1, min(int(limit or 10), 10))]


def build_client_card(
    lead: dict,
    *,
    detail: dict | None = None,
    notion: dict | None = None,
    messages: list[dict] | None = None,
    calls: list[dict] | None = None,
    emails: list[dict] | None = None,
) -> dict:
    """Everything we have on this client, for the answered-call popup on both devices."""
    merged = dict(lead)
    if detail:
        for k, v in detail.items():
            if v not in (None, "", [], {}):
                merged[k] = v
    if notion:
        merged["notion"] = notion

    interview_rows = extract_angi_interview(merged, detail)
    angi = extract_angi_notes(merged, detail, notion=notion)
    recent_texts = [_public_message(m) for m in (messages or [])][:10]
    recent_calls = [_public_call(c) for c in (calls or [])][:10]
    recent_messages = build_recent_conversation(messages or [], calls or [], limit=10)
    recent_emails = emails or []

    notion = notion or merged.get("notion") or {}
    return {
        **public_lead(merged),
        "interview": interview_rows,
        "angiNotes": angi,
        "angiNotice": merged.get("angiNotice") or angi.get("notice"),
        "source": merged.get("source"),
        "claimedByName": merged.get("claimedByName"),
        "claimedAt": merged.get("claimedAt"),
        "events": [
            {
                "type": e.get("type"),
                "note": e.get("note"),
                "at": e.get("createdAt") or e.get("created_at"),
                "userName": e.get("userName"),
            }
            for e in (merged.get("events") or [])[-12:]
        ],
        "notion": {
            "url": notion.get("url"),
            "status": notion.get("status"),
            "notes": notion.get("notes"),
            "quoteAmount": notion.get("quoteAmount"),
            "amountPaid": notion.get("amountPaid"),
            "lastContacted": notion.get("lastContacted"),
            "salesRep": notion.get("salesRep"),
            "jobId": notion.get("jobId"),
            "projectType": notion.get("projectType"),
        }
        if notion
        else None,
        "recentTexts": recent_texts,
        "recentCalls": recent_calls,
        "recentMessages": recent_messages,
        "recentEmails": recent_emails,
        "emailsAvailable": bool(recent_emails),
    }


def _public_message(m: dict) -> dict:
    return {
        "direction": m.get("direction"),
        "at": m.get("createdAt") or m.get("created_at"),
        "text": m.get("text") or m.get("body") or m.get("content"),
        "status": m.get("status"),
    }


def _public_call(c: dict) -> dict:
    summary = c.get("summary")
    if isinstance(summary, dict):
        summary_text = summary.get("text") or summary.get("summary") or summary.get("content")
    else:
        summary_text = summary
    vm = c.get("voicemail")
    return {
        "direction": c.get("direction"),
        "status": c.get("status"),
        "at": c.get("createdAt") or c.get("created_at"),
        "answeredAt": c.get("answeredAt"),
        "completedAt": c.get("completedAt"),
        "duration": c.get("duration"),
        "summary": summary_text,
        "hasVoicemail": bool(vm),
    }


def reason_to_skip(
    lead: dict,
    *,
    calls: list[dict] | None = None,
    messages: list[dict] | None = None,
    notion: dict | None = None,
    already_logged_ids: set[str] | None = None,
    now: datetime | None = None,
) -> str | None:
    """Return a skip reason or None if this lead belongs in today's queue."""
    name = lead.get("customerName") or lead.get("name")
    phone = lead.get("phone")
    if is_do_not_contact(name, phone):
        return "do_not_contact"
    if not e164(phone):
        return "no_phone"
    stage = (lead.get("stage") or "").lower()
    if stage == "sold":
        return "sold"
    status = (notion or lead.get("notion") or {}).get("status")
    if status in config.CURRENT_CLIENT_STATUSES:
        return "current_client"
    if status == "Lost":
        return "lost"
    if incoming_stop(messages or []):
        return "stop"
    if outbound_called_today(calls or [], now=now):
        return "already_called_today"
    if already_logged_ids and lead.get("id") in already_logged_ids:
        return "already_called_today"
    return None


def sort_queue(leads: list[dict]) -> list[dict]:
    """Oldest didn't-answer first, so stale leads get the next try."""

    def key(lead: dict):
        t = last_no_answer_at(lead)
        if t is None:
            return datetime.max.replace(tzinfo=timezone.utc)
        if t.tzinfo is None:
            t = t.replace(tzinfo=timezone.utc)
        return t

    return sorted(leads, key=key)



# ---------------------------------------------------------------------------
# Apex pipeline lists, claim, and status (same API the phone app uses).
# ---------------------------------------------------------------------------

LIST_NO_ANSWER = "no_answer"
LIST_FOLLOW_UPS = "follow_ups"
LIST_ACTIVE = "active"
LIST_UNCLAIMED = "unclaimed"
LIST_UPLOADED = "uploaded"
DIAL_LISTS = (LIST_NO_ANSWER, LIST_FOLLOW_UPS, LIST_ACTIVE)
UPLOAD_CLAIM_BATCH = 20


def _transient_network_error(exc: Exception) -> bool:
    """DNS failures and dropped connections that a short retry can ride out."""
    if isinstance(exc, httpx.HTTPStatusError):
        return False
    if isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout, httpx.TimeoutException, httpx.TransportError)):
        return True
    if isinstance(exc, OSError):
        codes = {getattr(exc, "winerror", None), getattr(exc, "errno", None)}
        return bool(codes & {11001, 11002, 10060, 10054, 10061, 101, 8})
    cause = getattr(exc, "__cause__", None) or getattr(exc, "__context__", None)
    return bool(cause and cause is not exc and _transient_network_error(cause))


def _apex_auth(client: httpx.Client, *, jared_only: bool = False) -> tuple[str, dict]:
    """Log in to the Apex app. Claim/status always use Jared's account only."""
    from . import identity

    employee = identity.session_auth()
    if employee:
        return employee
    attempts: list[tuple[str, str, str]] = []
    if config.APEX_APP_JARED_EMAIL and config.APEX_APP_JARED_PASSWORD:
        attempts.append((config.APEX_APP_JARED_EMAIL, config.APEX_APP_JARED_PASSWORD, "jared"))
    if not jared_only and config.APEX_APP_EMAIL and config.APEX_APP_PASSWORD:
        pair = (config.APEX_APP_EMAIL, config.APEX_APP_PASSWORD, "fallback")
        if pair[:2] not in [(a, b) for a, b, _ in attempts]:
            attempts.append(pair)
    if jared_only and not attempts:
        raise RuntimeError("APEX_APP_JARED_EMAIL / APEX_APP_JARED_PASSWORD are required to claim or change status as Jared.")
    last_err: Exception | None = None
    for email, password, _tag in attempts:
        for try_n in range(3):
            try:
                r = client.post(
                    f"{config.APEX_API_BASE}/auth/login",
                    json={"email": email, "password": password},
                    timeout=30,
                )
                r.raise_for_status()
                data = r.json()
                token = data.get("token")
                user = data.get("user") or {}
                if not token:
                    break
                uid = user.get("id")
                if jared_only and uid and uid != config.JARED_CLAIMED_BY:
                    raise RuntimeError("Refusing this action: the Apex login is not Jared's account.")
                if jared_only and not uid:
                    # Token works; /auth/me confirms the user.
                    me = client.get(
                        f"{config.APEX_API_BASE}/auth/me",
                        headers={"Authorization": f"Bearer {token}"},
                        timeout=20,
                    )
                    if me.status_code < 400:
                        user = (me.json().get("user") or user)
                        uid = user.get("id")
                    if uid and uid != config.JARED_CLAIMED_BY:
                        raise RuntimeError("Refusing this action: the Apex login is not Jared's account.")
                return token, user
            except RuntimeError:
                raise
            except Exception as e:  # noqa: BLE001
                last_err = e
                if try_n < 2 and _transient_network_error(e):
                    time.sleep(0.6 * (try_n + 1))
                    continue
                log.warning("Apex login failed for a configured account")
                break
    raise RuntimeError(f"Apex login failed: {last_err}")


def _rows(body) -> list[dict]:
    if isinstance(body, dict):
        return list(body.get("leads") or [])
    return list(body or [])


def fetch_pipeline(client: httpx.Client | None = None) -> dict:
    """Load Jared's Didn't Answer, Follow Ups, Active, and the shared unclaimed inbox.

    Follow Ups = /leads/mine where stage is claimed and needsFollowUp is true.
    Active     = /leads/mine where stage is claimed and needsFollowUp is false.
    These are the same buckets the Apex phone app uses.
    """
    own = client is None
    client = client or httpx.Client()
    try:
        # Prefer Jared so mine/no-answer are his pipeline. Unclaimed is shared.
        try:
            token, user = _apex_auth(client, jared_only=True)
        except RuntimeError:
            token, user = _apex_auth(client, jared_only=False)
        headers = {"Authorization": f"Bearer {token}"}
        out = {
            LIST_NO_ANSWER: [],
            LIST_FOLLOW_UPS: [],
            LIST_ACTIVE: [],
            LIST_UNCLAIMED: [],
            LIST_UPLOADED: [],
            "loginUser": user,
        }

        def get(path: str) -> list[dict]:
            r = client.get(f"{config.APEX_API_BASE}{path}", headers=headers, timeout=45)
            r.raise_for_status()
            return _rows(r.json())

        for lead in get("/leads/no-answer"):
            if lead.get("stage") == "no_answer" and lead.get("claimedBy") == config.JARED_CLAIMED_BY:
                out[LIST_NO_ANSWER].append(lead)
        for lead in get("/leads/mine"):
            if lead.get("stage") != "claimed" or lead.get("claimedBy") != config.JARED_CLAIMED_BY:
                continue
            if lead.get("needsFollowUp"):
                out[LIST_FOLLOW_UPS].append(lead)
            else:
                out[LIST_ACTIVE].append(lead)
        unclaimed_rows = [lead for lead in get("/leads/unclaimed") if lead.get("stage") == "unclaimed"]
        uploaded_rows: list[dict] = []
        uploaded_missing = False
        try:
            uploaded_rows = [lead for lead in get("/leads/uploaded") if lead.get("stage") == "unclaimed"]
        except httpx.HTTPStatusError as exc:
            if exc.response is not None and exc.response.status_code == 404:
                uploaded_missing = True
            else:
                raise
        if uploaded_missing:
            uploaded_rows = [lead for lead in unclaimed_rows if is_uploaded_lead(lead)]
            unclaimed_rows = [lead for lead in unclaimed_rows if not is_uploaded_lead(lead)]
        else:
            seen = {lead.get("id") for lead in uploaded_rows}
            angi_rows = []
            for lead in unclaimed_rows:
                if is_uploaded_lead(lead) and lead.get("id") not in seen:
                    uploaded_rows.append(lead)
                    seen.add(lead.get("id"))
                elif not is_uploaded_lead(lead):
                    angi_rows.append(lead)
            unclaimed_rows = angi_rows
        out[LIST_UNCLAIMED] = unclaimed_rows
        out[LIST_UPLOADED] = uploaded_rows
        bad_rows: list[dict] = []
        try:
            bad = client.get(
                f"{config.APEX_API_BASE}/leads/bad-phones",
                headers=headers,
                timeout=45,
            )
            if bad.status_code != 404:
                bad.raise_for_status()
                body = bad.json()
                bad_rows = list((body or {}).get("records") or [])
        except httpx.HTTPStatusError as exc:
            if exc.response is None or exc.response.status_code != 404:
                raise
        out["bad_phone"] = [
            {
                "id": f"bad:{row.get('id')}",
                "leadId": row.get("leadId"),
                "name": row.get("name") or "Unknown",
                "state": row.get("state"),
                "phone": row.get("phone"),
                "phones": [row.get("phone")] if row.get("phone") else [],
                "listName": "bad_phone",
                "stage": row.get("stage"),
                "manualCallOk": False,
                "badPhone": True,
                "leadMoved": bool(row.get("leadMoved")),
            }
            for row in bad_rows
        ]
        return out
    finally:
        if own:
            client.close()


def fetch_archive(client: httpx.Client | None = None) -> list[dict]:
    """Jared's Sold and Lost leads (GET /leads/archive). Read-only; used by search."""
    own = client is None
    client = client or httpx.Client()
    try:
        try:
            token, _user = _apex_auth(client, jared_only=True)
        except RuntimeError:
            token, _user = _apex_auth(client, jared_only=False)
        r = client.get(
            f"{config.APEX_API_BASE}/leads/archive",
            headers={"Authorization": f"Bearer {token}"},
            timeout=45,
        )
        r.raise_for_status()
        return [
            x for x in _rows(r.json())
            if x.get("stage") in {"sold", "lost"} and x.get("claimedBy") == config.JARED_CLAIMED_BY
        ]
    finally:
        if own:
            client.close()


def parse_search_query(q: str | None) -> dict:
    """Split a search box value into a phone-digit needle and/or name words.

    Accepts digits, dashes, parens, spaces, dots and a leading +1. Returns
    {"digits": "9099043286" | "", "words": ["jess", ...]}.
    """
    text = (q or "").strip()
    digits = re.sub(r"\D", "", text)
    has_alpha = bool(re.search(r"[A-Za-z]", text))
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    words: list[str] = []
    if has_alpha:
        words = [w for w in re.split(r"\s+", re.sub(r"[^A-Za-z'\- ]", " ", text).lower()) if w]
        digits = ""
    return {"digits": digits if len(digits) >= 3 else "", "words": words}


def lead_matches_query(lead: dict, parsed: dict) -> bool:
    """True when a raw or public lead matches the parsed search query."""
    digits = parsed.get("digits") or ""
    words = parsed.get("words") or []
    if digits:
        numbers = list(lead.get("phones") or [])
        if lead.get("phone"):
            numbers.append(lead.get("phone"))
        for number in numbers:
            d = re.sub(r"\D", "", number or "")
            if len(d) == 11 and d.startswith("1"):
                d = d[1:]
            if d and (d == digits if len(digits) >= 10 else digits in d):
                return True
        return False
    if words:
        name = (lead.get("customerName") or lead.get("name") or "").lower()
        return bool(name) and all(w in name for w in words)
    return False


# Hard skips: Start Dialer and live-advance never dial these, and the UI
# shows a skip reason. Already-called-today is a separate queue exclusion
# (greyed as done, manual Call still allowed) — see auto_queue_block_reason.
AUTO_DIAL_SKIP_REASONS = ("do_not_contact", "stop", "no_phone")
# After a dial today (any outcome) or in this session, do not auto-dial again
# and do not wrap the queue back to them.
AUTO_QUEUE_BLOCK_REASONS = AUTO_DIAL_SKIP_REASONS + ("already_called_today", "in_call")

SKIP_REASON_LABELS = {
    "do_not_contact": "Do not contact",
    "stop": "Opted out (STOP)",
    "no_phone": "No phone number",
    "already_called_today": "Already called today",
    "in_call": "Already being called on another PC",
    "sold": "Sold",
    "lost": "Lost",
    "current_client": "Current client",
    "skipped": "Skipped",
}


def skip_reason_label(reason: str | None) -> str | None:
    if not reason:
        return None
    return SKIP_REASON_LABELS.get(reason, reason.replace("_", " "))


def auto_dial_skip_reason(
    lead: dict,
    *,
    calls: list[dict] | None = None,
    messages: list[dict] | None = None,
    notion: dict | None = None,
    already_logged_ids: set[str] | None = None,
    now=None,
) -> str | None:
    """Reasons a lead is pulled out of Start Dialer.

    Only do-not-contact, STOP/opt-out, and a missing phone number. Having
    already been called today is not a skip — Jared expects to redial the
    Didn't Answer list.
    """
    reason = reason_to_skip(
        lead,
        calls=calls,
        messages=messages,
        notion=notion,
        already_logged_ids=already_logged_ids,
        now=now,
    )
    if reason in AUTO_DIAL_SKIP_REASONS:
        return reason
    return None


def auto_queue_block_reason(
    lead: dict,
    *,
    calls: list[dict] | None = None,
    messages: list[dict] | None = None,
    notion: dict | None = None,
    already_logged_ids: set[str] | None = None,
    locked_ids: set[str] | None = None,
    now=None,
) -> str | None:
    """Why Start Dialer must not auto-dial this lead.

    Hard skips (DNC, STOP, no phone) plus already-called-today / already
    dialed this session, and a short in-call lock from another PC.
    Sold, lost, and current-client are not auto-blocked.
    """
    lid = str(lead.get("id") or "")
    if locked_ids and lid and lid in locked_ids:
        return "in_call"
    reason = reason_to_skip(
        lead,
        calls=calls,
        messages=messages,
        notion=notion,
        already_logged_ids=already_logged_ids,
        now=now,
    )
    if reason in AUTO_QUEUE_BLOCK_REASONS:
        return reason
    return None


def manual_call_blocked(lead: dict, messages: list[dict] | None = None) -> str | None:
    """Block manual Call only for do-not-contact, STOP, or missing phone."""
    name = lead.get("customerName") or lead.get("name")
    phone = lead.get("phone")
    if is_do_not_contact(name, phone):
        return "do_not_contact"
    if not e164(phone):
        return "no_phone"
    if incoming_stop(messages or []):
        return "stop"
    return None


CLAIM_PATH = "/leads/{id}/claim"
UPLOADED_CLAIM_PATH = "/leads/uploaded/claim"
NO_ANSWER_PATH = "/leads/{id}/no-answer"
FOLLOW_UP_PATH = "/leads/{id}/follow-up"
SOLD_PATH = "/leads/{id}/sold"
LOST_PATH = "/leads/{id}/lost"
ACTIVE_PATH = "/leads/{id}/active"



def fetch_uploaded(client: httpx.Client | None = None) -> list[dict] | None:
    """Uploaded Leads inbox. None means this API has no /leads/uploaded route yet."""
    own = client is None
    client = client or httpx.Client()
    try:
        try:
            token, _user = _apex_auth(client, jared_only=True)
        except RuntimeError:
            token, _user = _apex_auth(client, jared_only=False)
        r = client.get(
            f"{config.APEX_API_BASE}/leads/uploaded",
            headers={"Authorization": f"Bearer {token}"},
            timeout=30,
        )
        if r.status_code == 404:
            return None
        r.raise_for_status()
        return [l for l in _rows(r.json()) if (l.get("stage") or "unclaimed") == "unclaimed"]
    finally:
        if own:
            client.close()


def fetch_unclaimed(client: httpx.Client | None = None) -> list[dict]:
    """New Leads by Angi — incoming Angi leads, not admin uploads."""
    own = client is None
    client = client or httpx.Client()
    try:
        try:
            token, _user = _apex_auth(client, jared_only=True)
        except RuntimeError:
            token, _user = _apex_auth(client, jared_only=False)
        r = client.get(
            f"{config.APEX_API_BASE}/leads/unclaimed",
            headers={"Authorization": f"Bearer {token}"},
            timeout=30,
        )
        r.raise_for_status()
        return [l for l in _rows(r.json()) if (l.get("stage") or "unclaimed") == "unclaimed"]
    finally:
        if own:
            client.close()


def claim_lead(lead_id: str, *, dry_run: bool = False, client: httpx.Client | None = None) -> dict:
    """POST /leads/:id/claim as Jared. The phone app uses this exact endpoint.

    The Apex API sets stage=claimed and needs_follow_up=0, which is the Active list.
    action='sold' -> POST /leads/:id/sold with { note } (no template, so no intake email).
        No SMS. Amount is not required or sent.
    action='lost' -> POST /leads/:id/lost with { note }. No SMS and no email.

    dry_run=True builds the request but does not send it.
    """
    path = CLAIM_PATH.format(id=lead_id)
    url = f"{config.APEX_API_BASE}{path}"
    preview = {
        "method": "POST",
        "path": path,
        "url": url,
        "asUser": config.JARED_CLAIMED_BY,
        "effect": "Lead becomes claimed/Active for Jared; the phone app shows the same.",
    }
    if dry_run:
        return {"ok": True, "dryRun": True, **preview}
    own = client is None
    client = client or httpx.Client()
    try:
        token, user = _apex_auth(client, jared_only=True)
        preview["loginUserId"] = user.get("id")
        r = client.post(
            url,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            json={},
            timeout=30,
        )
        body = {}
        try:
            body = r.json()
        except Exception:
            body = {}
        if r.status_code == 409:
            return {
                "ok": False,
                "error": body.get("error") or "This lead was already claimed",
                "lead": body.get("lead"),
                **preview,
            }
        if r.status_code >= 400:
            return {"ok": False, "error": body.get("error") or f"Claim failed (HTTP {r.status_code})", **preview}
        lead = body.get("lead", body)
        return {"ok": True, "dryRun": False, "lead": lead, **preview}
    finally:
        if own:
            client.close()


def claim_uploaded_leads(count: int = UPLOAD_CLAIM_BATCH, *, dry_run: bool = False, client: httpx.Client | None = None) -> dict:
    """POST /leads/uploaded/claim. Takes up to 20 uploaded leads onto Active for this user."""
    n = UPLOAD_CLAIM_BATCH if count is None else max(0, min(UPLOAD_CLAIM_BATCH, int(count)))
    path = UPLOADED_CLAIM_PATH
    url = f"{config.APEX_API_BASE}{path}"
    preview = {
        "method": "POST",
        "path": path,
        "url": url,
        "count": n,
        "effect": "Up to 20 uploaded leads become claimed/Active for this user. Angi leads are not included.",
    }
    if dry_run:
        return {"ok": True, "dryRun": True, "claimed": 0, **preview}
    own = client is None
    client = client or httpx.Client()
    try:
        token, user = _apex_auth(client, jared_only=True)
        preview["loginUserId"] = user.get("id")
        r = client.post(
            url,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            json={"count": n},
            timeout=45,
        )
        body = {}
        try:
            body = r.json()
        except Exception:
            body = {}
        if r.status_code == 404:
            # Older API has no batch route; POST /leads/uploaded/claim is read as a claim of lead id "uploaded".
            return _claim_uploaded_one_by_one(client, token, n, preview)
        if r.status_code >= 400:
            return {"ok": False, "error": body.get("error") or f"Claim failed (HTTP {r.status_code})", **preview}
        return {"ok": True, "dryRun": False, "claimed": int(body.get("claimed") or 0), "leads": body.get("leads") or [], **preview}
    finally:
        if own:
            client.close()


def _claim_uploaded_one_by_one(client: httpx.Client, token: str, count: int, preview: dict) -> dict:
    """Claim the newest uploaded leads with the existing single-claim route."""
    headers = {"Authorization": f"Bearer {token}"}
    listed = client.get(f"{config.APEX_API_BASE}/leads/unclaimed", headers=headers, timeout=30)
    listed.raise_for_status()
    rows = [
        lead
        for lead in _rows(listed.json())
        if is_uploaded_lead(lead) and (lead.get("stage") or "unclaimed") == "unclaimed"
    ]
    claimed: list[dict] = []
    for lead in rows:
        if len(claimed) >= count:
            break
        lead_id = lead.get("id")
        if not lead_id:
            continue
        one = client.post(
            f"{config.APEX_API_BASE}/leads/{lead_id}/claim",
            headers={**headers, "Content-Type": "application/json"},
            json={},
            timeout=30,
        )
        if one.status_code == 409:
            continue
        payload = {}
        try:
            payload = one.json()
        except Exception:
            payload = {}
        if one.status_code >= 400:
            if claimed:
                break
            return {"ok": False, "error": payload.get("error") or f"Claim failed (HTTP {one.status_code})", "claimed": 0, **preview}
        claimed.append(payload.get("lead") or payload)
    return {"ok": True, "dryRun": False, "claimed": len(claimed), "leads": claimed, "via": "single-claim", **preview}



def _active_via_follow_up(client: httpx.Client, token: str, lead_id: str, note: str | None, active_url: str, active_body: dict, preview: dict) -> dict:
    """Move a non-follow-up lead to Active without sending a text.

    POST /active is 409 unless the lead is already on Follow Up. Follow-up
    itself does not text immediately; it only schedules a date. We use a
    far-future date, then immediately POST /active, which clears follow_up_date
    and follow_up_sent_at so the daily cron will not send.
    """
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    fu_path = FOLLOW_UP_PATH.format(id=lead_id)
    fu_url = f"{config.APEX_API_BASE}{fu_path}"
    fu_date = "2099-12-31"
    fu_body = {"note": note or "Moved to Active (Apex Dialer)", "date": fu_date}
    try:
        r2 = client.post(fu_url, headers=headers, json=fu_body, timeout=30)
        data2 = {}
        try:
            data2 = r2.json()
        except Exception:
            data2 = {}
    except Exception as e:
        return {
            "ok": False,
            "error": f"Could not move this lead to Active ({e}). No text was sent.",
            "via": "follow_up_then_active",
            "followUpOk": False,
            **preview,
        }
    if r2.status_code >= 400:
        return {
            "ok": False,
            "error": data2.get("error") or f"Could not move this lead to Active (HTTP {r2.status_code}). No text was sent.",
            "via": "follow_up_then_active",
            "followUpOk": False,
            **preview,
        }
    try:
        r3 = client.post(active_url, headers=headers, json=active_body, timeout=30)
        data3 = {}
        try:
            data3 = r3.json()
        except Exception:
            data3 = {}
    except Exception as e:
        return {
            "ok": False,
            "error": (
                "This lead was moved to Follow Up as a step toward Active, but "
                f"the Active step failed ({e}). It may be on Follow Up with date "
                f"{fu_date}; no text will be sent until then. You can try Move to Active again."
            ),
            "via": "follow_up_then_active",
            "followUpOk": True,
            **preview,
        }
    if r3.status_code >= 400:
        return {
            "ok": False,
            "error": (
                "This lead was moved to Follow Up as a step toward Active, but "
                f"the Active step failed ({data3.get('error') or 'HTTP ' + str(r3.status_code)}). "
                f"It may be on Follow Up with date {fu_date}; no text will be sent until then. "
                "You can try Move to Active again."
            ),
            "via": "follow_up_then_active",
            "followUpOk": True,
            **preview,
        }
    lead = data3.get("lead", data3)
    return {
        "ok": True,
        "dryRun": False,
        "lead": lead,
        "via": "follow_up_then_active",
        "smsPossible": False,
        **preview,
    }


def mark_bad_phone(lead_id: str, phone: str, *, note: str | None = None, client: httpx.Client | None = None) -> dict:
    """Remove one number from a lead and record it in Bad Phone Number."""
    own = client is None
    client = client or httpx.Client()
    try:
        token, user = _apex_auth(client, jared_only=False)
        response = client.post(
            f"{config.APEX_API_BASE}/leads/{lead_id}/bad-phone",
            json={"phone": phone, "note": note or ""},
            headers={"Authorization": f"Bearer {token}"},
            timeout=45,
        )
        data = response.json() if response.content else {}
        if response.status_code >= 400:
            return {"ok": False, "error": data.get("error") or f"HTTP {response.status_code}", "user": user}
        data["ok"] = True
        data["user"] = user
        return data
    finally:
        if own:
            client.close()


def post_call_outcome(lead_id: str, action: str, *, note: str | None = None, follow_up_date: str | None = None, client: httpx.Client | None = None) -> dict:
    """Ask the API to apply the after-call rules. Used when USE_SERVER_OUTCOMES=1."""
    own = client is None
    client = client or httpx.Client()
    try:
        token, user = _apex_auth(client, jared_only=False)
        body: dict = {"action": action, "note": note or ""}
        if follow_up_date:
            body["date"] = follow_up_date
        response = client.post(
            f"{config.APEX_API_BASE}/leads/{lead_id}/call-outcome",
            json=body,
            headers={"Authorization": f"Bearer {token}"},
            timeout=45,
        )
        data = response.json() if response.content else {}
        if response.status_code >= 400:
            return {"ok": False, "error": data.get("error") or f"HTTP {response.status_code}", "user": user}
        data["ok"] = True
        data["user"] = user
        return data
    finally:
        if own:
            client.close()


def set_lead_status(lead_id: str, action: str, *, note: str | None = None, follow_up_date: str | None = None, dry_run: bool = False, client: httpx.Client | None = None, skip_sms: bool = False) -> dict:
    """Set pipeline status the same way the phone app does, as Jared.

    action='no_answer' -> POST /leads/:id/no-answer
        Moves the lead to Didn't Answer. The live Apex API ALWAYS also sends
        the same automatic follow-up text the phone app sends (trySendNoAnswerSms).
        There is no skip-SMS flag. The endpoint returns 409 if the lead is
        already on Didn't Answer (or is not claimed/sold/lost).
        skip_sms=True refuses this action and does not POST, so no text is
        sent. Manual Move to Didn't Answer does not use this flag — it POSTs
        /no-answer (which sends the usual app text) unless the lead is on
        the never-text list.
    action='follow_up' -> POST /leads/:id/follow-up
        Moves the lead to Follow Ups (stage=claimed, needsFollowUp=true).
        This does not send a text now. A daily 9:00 AM America/Denver job
        texts leads whose follow_up_date has arrived.
    action='active' -> POST /leads/:id/active
        Moves a Follow Up lead back to Active. No SMS. From Didn't Answer,
        the live API rejects /active (409: only follow-up leads), so we
        briefly POST follow-up with a far-future date then immediately
        POST /active, which clears the date so the cron will not text.
    action='sold' -> POST /leads/:id/sold with { note } (no template, so no intake email).
        No SMS. Amount is not required or sent.
    action='lost' -> POST /leads/:id/lost with { note }. No SMS and no email.

    dry_run=True builds the request but does not send it.
    """
    action = (action or "").strip()
    if action in {"no_answer", "no-answer", "didnt_answer"}:
        path = NO_ANSWER_PATH.format(id=lead_id)
        effect = (
            "Lead moves to Didn't Answer in the app (and on the phone). "
            "The Apex API may also send the usual didn't-answer follow-up text, same as the phone app."
        )
        sms_possible = True
        body = {"note": note or "Didn't answer (Apex Dialer)"}
        action = "no_answer"
    elif action in {"follow_up", "follow-up", "followup"}:
        path = FOLLOW_UP_PATH.format(id=lead_id)
        try:
            date = validate_follow_up_date(follow_up_date or default_follow_up_date())
        except ValueError as e:
            return {"ok": False, "error": str(e), "action": "follow_up"}
        # Same payload the phone app sends: { "note", "date" } with date as YYYY-MM-DD.
        # The Apex API stores this as follow_up_date and clears follow_up_sent_at.
        # A daily 9:00 AM America/Denver job texts leads whose follow_up_date has arrived.
        body = {"note": note or "Follow-up (Apex Dialer)", "date": date}
        effect = (
            f"Lead moves to Follow Ups in the app (and on the phone). "
            f"A follow-up text is scheduled for {date} at 9:00 AM Mountain Time, same as the phone app."
        )
        sms_possible = True  # scheduled by the Apex app, not sent immediately
        action = "follow_up"
    elif action in {"sold"}:
        path = SOLD_PATH.format(id=lead_id)
        # Same as the phone app with no template: mark sold and skip the intake email.
        # Amount is not a field on this endpoint. No SMS is sent.
        # Including a template would send an intake EMAIL (not a text); we omit it.
        body = {"note": note or "Sold (Apex Dialer)"}
        effect = (
            "Lead is marked Sold in the app (and on the phone). "
            "No text is sent. The intake email is skipped — same as skipping it in the phone app."
        )
        sms_possible = False
        action = "sold"
    elif action in {"lost", "lost_job", "lost-job"}:
        path = LOST_PATH.format(id=lead_id)
        # Same as the phone app: POST { note }. markLost does not send SMS or email.
        body = {"note": note or "Lost job (Apex Dialer)"}
        effect = (
            "Lead is marked Lost in the app (and on the phone). "
            "No text is sent."
        )
        sms_possible = False
        action = "lost"
    elif action in {"active", "claimed", "back_to_active"}:
        path = ACTIVE_PATH.format(id=lead_id)
        body = {"note": note or "Moved to Active (Apex Dialer)"}
        effect = (
            "Lead moves to Active in the app (and on the phone). "
            "No text is sent."
        )
        sms_possible = False
        action = "active"
    else:
        return {"ok": False, "error": f"Unknown status action: {action}"}
    if skip_sms and action == "no_answer":
        # Manual Move to Didn't Answer: there is no Apex path that changes
        # the stage to no_answer without trySendNoAnswerSms. Do not POST.
        return {
            "ok": False,
            "error": (
                "The Apex /no-answer endpoint always sends the usual follow-up text "
                "and has no skip-SMS flag. It also returns 409 if the lead is already "
                "on Didn't Answer. This move was not made, so no text was sent."
            ),
            "action": "no_answer",
            "smsPossible": True,
            "skippedApi": True,
            "skipSms": True,
            "path": path,
        }
    url = f"{config.APEX_API_BASE}{path}"
    preview = {
        "method": "POST",
        "path": path,
        "url": url,
        "action": action,
        "asUser": config.JARED_CLAIMED_BY,
        "effect": effect,
        "smsPossible": sms_possible,
        "body": body,
    }
    if dry_run:
        return {"ok": True, "dryRun": True, **preview}
    own = client is None
    client = client or httpx.Client()
    try:
        token, user = _apex_auth(client, jared_only=True)
        preview["loginUserId"] = user.get("id")
        r = client.post(
            url,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            json=body,
            timeout=30,
        )
        data = {}
        try:
            data = r.json()
        except Exception:
            data = {}
        if r.status_code == 409 and action == "active":
            # /active only accepts Follow Up leads. From Didn't Answer, step
            # through follow-up (far-future date, no SMS now) then /active,
            # which clears the date so the 9 AM cron will not text.
            return _active_via_follow_up(
                client, token, lead_id, note, url, body, preview
            )
        if r.status_code == 409 and action == "no_answer":
            # 409 happens before any stage change or SMS: already on
            # Didn't Answer, or the lead is not claimed/sold/lost.
            # Follow Up and Active are stage=claimed, so they usually succeed.
            # Do not chain through another state automatically.
            api_err = data.get("error") or "HTTP 409"
            return {
                "ok": False,
                "conflict": True,
                "error": (
                    f"The Apex app could not move this lead to Didn't Answer ({api_err}). "
                    "Follow Up and Active leads are already in a claimed state the app "
                    "normally accepts; a 409 usually means the lead is already on Didn't "
                    "Answer or is not in a state that endpoint can move. "
                    "The move was not made and no text was sent. "
                    "No other status was tried automatically."
                ),
                "lead": data.get("lead"),
                **preview,
            }
        if r.status_code == 409:
            # Already on that list for follow-up / sold / lost / active (handled above for active).
            return {
                "ok": True,
                "already": True,
                "error": data.get("error"),
                "lead": data.get("lead"),
                **preview,
            }
        if r.status_code >= 400:
            return {"ok": False, "error": data.get("error") or f"Status change failed (HTTP {r.status_code})", **preview}
        lead = data.get("lead", data)
        return {"ok": True, "dryRun": False, "lead": lead, "sms": data.get("sms"), **preview}
    finally:
        if own:
            client.close()


# ---------------------------------------------------------------------------
# Optional Notion enrichment. Only used when NOTION_TOKEN is set.
# ---------------------------------------------------------------------------

NOTION_VERSION = "2022-06-28"


def fetch_notion_by_phones(
    phones: list[str],
    client: httpx.Client | None = None,
) -> dict[str, dict]:
    """Map last-10 phone digits -> Notion properties. Empty if no token."""
    if not config.NOTION_TOKEN or not config.NOTION_DATA_SOURCE_ID:
        return {}
    own = client is None
    client = client or httpx.Client()
    out: dict[str, dict] = {}
    try:
        # Query the data source; page through. We filter in Python so a
        # missing "Didn't Answer" status (Notion has no such status) is fine.
        payload: dict[str, Any] = {"page_size": 100}
        # Official API: POST /v1/data_sources/{id}/query  (2025+) or databases query.
        url = f"https://api.notion.com/v1/data_sources/{config.NOTION_DATA_SOURCE_ID}/query"
        headers = {
            "Authorization": f"Bearer {config.NOTION_TOKEN}",
            "Notion-Version": "2025-09-03",
            "Content-Type": "application/json",
        }
        wanted = {last10(p) for p in phones if last10(p)}
        cursor = None
        for _ in range(20):
            body = dict(payload)
            if cursor:
                body["start_cursor"] = cursor
            r = client.post(url, headers=headers, json=body, timeout=45)
            if r.status_code == 404:
                # Fall back to the older databases endpoint.
                db_id = config.NOTION_DATA_SOURCE_ID.replace("-", "")
                url = f"https://api.notion.com/v1/databases/{db_id}/query"
                headers["Notion-Version"] = NOTION_VERSION
                r = client.post(url, headers=headers, json=body, timeout=45)
            if r.status_code >= 400:
                log.warning("Notion query failed with HTTP %s", r.status_code)
                break
            data = r.json()
            for page in data.get("results") or []:
                parsed = _parse_notion_page(page)
                key = last10(parsed.get("phone"))
                if key and (not wanted or key in wanted):
                    out[key] = parsed
            if not data.get("has_more"):
                break
            cursor = data.get("next_cursor")
            if not cursor:
                break
        return out
    except Exception:
        log.exception("Notion enrichment failed")
        return out
    finally:
        if own:
            client.close()


def _plain(prop: dict | None) -> str | None:
    if not prop:
        return None
    t = prop.get("type")
    if t == "title":
        return "".join(r.get("plain_text", "") for r in prop.get("title") or []) or None
    if t == "rich_text":
        return "".join(r.get("plain_text", "") for r in prop.get("rich_text") or []) or None
    if t == "email":
        return prop.get("email")
    if t == "phone_number":
        return prop.get("phone_number")
    if t == "select":
        return (prop.get("select") or {}).get("name")
    if t == "status":
        return (prop.get("status") or {}).get("name")
    if t == "number":
        n = prop.get("number")
        return n
    if t == "url":
        return prop.get("url")
    if t == "date":
        d = prop.get("date") or {}
        return d.get("start")
    if t == "people":
        names = [p.get("name") for p in (prop.get("people") or []) if p.get("name")]
        return ", ".join(names) or None
    if t == "unique_id":
        u = prop.get("unique_id") or {}
        prefix = u.get("prefix") or ""
        num = u.get("number")
        if num is None:
            return None
        return f"{prefix}{num}" if prefix else str(num)
    return None


def _parse_notion_page(page: dict) -> dict:
    props = page.get("properties") or {}
    def g(*names):
        for n in names:
            if n in props:
                return _plain(props[n])
        return None
    return {
        "url": page.get("url"),
        "name": g("Customer Name", "Name", "Title"),
        "phone": g("Phone"),
        "email": g("Email"),
        "status": g("Status"),
        "notes": g("Notes", "notes"),
        "quoteAmount": g("Quote Amount"),
        "amountPaid": g("Amount Paid"),
        "lastContacted": g("Last Contacted"),
        "salesRep": g("Sales Rep"),
        "jobId": g("Job ID"),
        "projectType": g("Project Type"),
        "address": g("Project Address"),
    }


def append_notion_note(page_id_or_url: str, text: str, client: httpx.Client | None = None) -> bool:
    """Append a note to the Notion Notes property. Does not change Status."""
    if not config.NOTION_TOKEN or not text.strip():
        return False
    # We only append when we have a page URL/id from a previous fetch.
    page_id = page_id_or_url
    m = re.search(r"([0-9a-f]{32})", page_id_or_url.replace("-", ""), re.I)
    if m:
        raw = m.group(1)
        page_id = f"{raw[0:8]}-{raw[8:12]}-{raw[12:16]}-{raw[16:20]}-{raw[20:32]}"
    own = client is None
    client = client or httpx.Client()
    try:
        headers = {
            "Authorization": f"Bearer {config.NOTION_TOKEN}",
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
        }
        r = client.get(f"https://api.notion.com/v1/pages/{page_id}", headers=headers, timeout=20)
        if r.status_code >= 400:
            log.warning("Notion page fetch failed with HTTP %s", r.status_code)
            return False
        props = r.json().get("properties") or {}
        notes_prop = props.get("Notes") or props.get("notes")
        if not notes_prop or notes_prop.get("type") != "rich_text":
            # Add a comment instead if there's no Notes property we can edit.
            c = client.post(
                "https://api.notion.com/v1/comments",
                headers=headers,
                json={
                    "parent": {"page_id": page_id},
                    "rich_text": [{"type": "text", "text": {"content": text[:1900]}}],
                },
                timeout=20,
            )
            return c.status_code < 400
        existing = "".join(x.get("plain_text", "") for x in notes_prop.get("rich_text") or [])
        new = (existing.rstrip() + "\n\n" + text.strip()).strip()
        # Notion rich_text items max out around 2000 chars; keep a tail if huge.
        if len(new) > 1900:
            new = "…" + new[-1890:]
        u = client.patch(
            f"https://api.notion.com/v1/pages/{page_id}",
            headers=headers,
            json={"properties": {"Notes": {"rich_text": [{"type": "text", "text": {"content": new}}]}}},
            timeout=20,
        )
        return u.status_code < 400
    except Exception:
        log.exception("Notion note append failed")
        return False
    finally:
        if own:
            client.close()
