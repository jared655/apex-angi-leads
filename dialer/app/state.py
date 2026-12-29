"""In-memory dialer state, SQLite outcome log, and the call-detection loop.

Nothing in this module places a call. It only decides *when* the UI should
open a deep link, and records what Quo later reports about that call.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from queue import Queue, Full
from typing import Any, Callable
from zoneinfo import ZoneInfo

from . import config
from . import hangup as hangupmod
from . import leads as leadsmod
from . import quo
from . import remote_state
from .leads import e164, public_lead

log = logging.getLogger("dialer.state")
MT = ZoneInfo(config.MOUNTAIN)

CALLS_TODAY = "calls_today"
DIAL_LIST_NAMES = (CALLS_TODAY, "no_answer", "follow_ups", "active")
CALLS_TODAY_KV = "calls_today_members"
CALLS_TODAY_LAST_RUN_KV = "calls_today_last_move_day"
CALLS_TODAY_MOVE_AT = (8, 30)  # 8:30 AM America/Denver

FOLLOW_UP_NO_ANSWER_ACTIONS = frozenset({
    "follow_up_no_answer",
    "fu_no_answer",
    "followup_no_answer",
})

PHASES = (
    "idle",
    "countdown",
    "awaiting_tap",  # iOS may need a tap; we stay here until the caller device confirms
    "dialing",       # deep link handed to the device; waiting for a Quo call record
    "ringing",
    "answered",      # show the full client card on every device
    "wrapping",      # call ended, recording outcome, about to countdown
)


class Dialer:
    def __init__(self, db_path: Path | None = None):
        self.lock = threading.RLock()
        self.running = False
        self.phase = "idle"
        self.caller_device_id: str | None = None
        self.queue: list[dict] = []          # auto-dial waiting (selected list, exclusions applied)
        self.skipped: list[dict] = []        # {lead, reason}
        self.lists: dict[str, list[dict]] = {
            "no_answer": [],
            "calls_today": [],
            "follow_ups": [],
            "active": [],
            "unclaimed": [],
            "uploaded": [],
            "bad_phone": [],
        }
        self.list_counts: dict[str, int] = {k: 0 for k in self.lists}
        self.dial_list: str = "no_answer"
        self.single_call: bool = False
        self.awaiting_status: bool = False
        self.known_unclaimed: set[str] = set()
        self.new_unclaimed: list[dict] = []  # newly arrived since last look
        self.last_pipeline_user: dict | None = None
        self.selected_id: str | None = None
        self.last_status_result: dict | None = None
        self.auto_lost: dict | None = None
        self.dial_generation: int = 0
        self._raw_by_id: dict[str, dict] = {}
        self._last_unclaimed_poll: float = 0.0
        self.current: dict | None = None     # public lead
        self.current_card: dict | None = None
        self.current_raw: dict | None = None
        self.current_call: dict | None = None
        self.dial_started_at: str | None = None  # ISO, when we handed the deep link
        self.countdown_ends_at: float | None = None
        self.outcome_pending: dict | None = None
        self.last_error: str | None = None
        self.started_at: str | None = None
        self.detect_deadline: float | None = None
        self.manual_hold = False  # countdown cancelled; wait for Jared
        self.session_id: str | None = None
        self.last_auto_skip: dict | None = None
        self.dialed_ids: set[str] = set()
        self._dialed_day: str | None = None
        self.recent_dials: list[dict] = []
        self._card_cache: dict[str, dict] = {}
        # Incoming-call popup (independent of the auto-dial current lead).
        self.inbound_popup: dict | None = None
        self._inbound_seen: dict[str, dict] = {}
        self._listeners: list[Queue] = []
        self._stop_poll = threading.Event()
        self._poll_thread: threading.Thread | None = None
        self._enrich_thread: threading.Thread | None = None
        self.db_path = Path(db_path or (config.DATA_DIR / "dialer.sqlite"))
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._move_lock = threading.Lock()
        self._last_daily_check: float = 0.0
        self._init_db()
        self._load_inbound_dismissed()
        self._remote_state: dict | None = None
        self._last_list_refresh: float = 0.0
        self.machine_session_id = uuid.uuid4().hex

    def _init_db(self) -> None:
        with self._conn() as c:
            c.execute(
                """
                CREATE TABLE IF NOT EXISTS outcomes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts TEXT NOT NULL,
                    day TEXT NOT NULL,
                    lead_id TEXT,
                    name TEXT,
                    phone TEXT,
                    outcome TEXT NOT NULL,
                    duration INTEGER,
                    call_id TEXT,
                    details_json TEXT,
                    session_id TEXT
                )
                """
            )
            c.execute(
                """
                CREATE TABLE IF NOT EXISTS kv (
                    k TEXT PRIMARY KEY,
                    v TEXT NOT NULL
                )
                """
            )
            c.execute(
                """
                CREATE TABLE IF NOT EXISTS attempts (
                    lead_id TEXT PRIMARY KEY,
                    count INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT
                )
                """
            )

            c.execute(
                """
                CREATE TABLE IF NOT EXISTS followup_no_answers (
                    lead_id TEXT PRIMARY KEY,
                    count INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT
                )
                """
            )

    def _conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def kv_get(self, k: str) -> str | None:
        with self._conn() as c:
            row = c.execute("SELECT v FROM kv WHERE k = ?", (k,)).fetchone()
            return row["v"] if row else None

    def kv_set(self, k: str, v: str) -> None:
        with self._conn() as c:
            c.execute("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", (k, v))

    def _remote_enabled(self) -> bool:
        return bool(getattr(config, "REMOTE_STATE", True))

    def pull_remote_state(self) -> dict | None:
        """Fetch shared state from the Apex app and mirror it into local sqlite."""
        if not self._remote_enabled():
            return self._remote_state
        day = datetime.now(MT).date().isoformat()
        data = remote_state.fetch_state(day=day)
        if not data:
            return self._remote_state
        self._apply_remote_state(data)
        self._remote_state = data
        return data

    def _apply_remote_state(self, data: dict) -> None:
        """Write API state into the local backup DB. Never logs values."""
        now = datetime.now(timezone.utc).isoformat()
        attempts = data.get("attempts") or {}
        fu = data.get("followupNoAnswers") or {}
        with self._conn() as c:
            for lid, row in attempts.items():
                if not lid:
                    continue
                count = int((row or {}).get("count") or 0)
                c.execute(
                    "INSERT INTO attempts (lead_id, count, updated_at) VALUES (?, ?, ?) "
                    "ON CONFLICT(lead_id) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at",
                    (str(lid), count, (row or {}).get("updatedAt") or now),
                )
            for lid, row in fu.items():
                if not lid:
                    continue
                count = int((row or {}).get("count") or 0)
                c.execute(
                    "INSERT INTO followup_no_answers (lead_id, count, updated_at) VALUES (?, ?, ?) "
                    "ON CONFLICT(lead_id) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at",
                    (str(lid), count, (row or {}).get("updatedAt") or now),
                )
        ct = data.get("callsToday") or {}
        members = {}
        for lid, row in (ct.get("members") or {}).items():
            if not lid:
                continue
            members[str(lid)] = {
                "addedAt": (row or {}).get("addedAt") or now,
                "source": (row or {}).get("source"),
            }
        # Mirror membership even when empty so both PCs share a cleared bucket.
        self.kv_set(CALLS_TODAY_KV, json.dumps(members, sort_keys=True))
        if ct.get("lastMoveDay"):
            self.kv_set(CALLS_TODAY_LAST_RUN_KV, str(ct["lastMoveDay"]))
        day = data.get("day") or datetime.now(MT).date().isoformat()
        for row in data.get("outcomesToday") or []:
            if not isinstance(row, dict):
                continue
            self._mirror_remote_outcome(row, day)

    def _mirror_remote_outcome(self, row: dict, day: str) -> None:
        lid = row.get("leadId") or row.get("lead_id")
        call_id = row.get("callId") or row.get("call_id")
        outcome = row.get("outcome") or "dialed"
        ts = row.get("ts") or datetime.now(timezone.utc).isoformat()
        details = row.get("details") if isinstance(row.get("details"), dict) else {}
        with self._conn() as c:
            existing = None
            if call_id:
                existing = c.execute(
                    "SELECT id FROM outcomes WHERE day = ? AND call_id = ? ORDER BY id DESC LIMIT 1",
                    (day, call_id),
                ).fetchone()
            if existing is None and lid:
                existing = c.execute(
                    "SELECT id FROM outcomes WHERE day = ? AND lead_id = ? AND (call_id IS NULL OR call_id = '') ORDER BY id DESC LIMIT 1",
                    (day, lid),
                ).fetchone()
            if existing:
                c.execute(
                    "UPDATE outcomes SET ts = ?, name = ?, phone = ?, outcome = ?, duration = COALESCE(?, duration), "
                    "call_id = COALESCE(?, call_id), details_json = COALESCE(?, details_json) WHERE id = ?",
                    (
                        ts,
                        row.get("name"),
                        row.get("phone"),
                        outcome,
                        row.get("duration"),
                        call_id,
                        json.dumps(details, default=str)[:4000] if details else None,
                        existing["id"],
                    ),
                )
            else:
                c.execute(
                    "INSERT INTO outcomes (ts, day, lead_id, name, phone, outcome, duration, call_id, details_json, session_id) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        ts,
                        day,
                        lid,
                        row.get("name"),
                        row.get("phone"),
                        outcome,
                        row.get("duration"),
                        call_id,
                        json.dumps(details, default=str)[:4000] if details else None,
                        row.get("sessionId"),
                    ),
                )

    def _push_calls_today(self, members: dict[str, dict], last_move_day: str | None = None, remove_lead_id: str | None = None) -> None:
        if not self._remote_enabled():
            return
        try:
            remote_state.put_calls_today(
                members,
                last_move_day,
                mode="replace",
                remove_lead_id=remove_lead_id,
            )
        except Exception:
            log.exception("push calls-today failed")

    def _push_outcome_row(self, row: dict) -> None:
        if not self._remote_enabled():
            return
        try:
            remote_state.put_outcome(row)
        except Exception:
            log.exception("push outcome failed")

    def _acquire_remote_lock(self, lead_id: str | None, *, steal: bool = False) -> bool:
        """True if this PC may dial the lead. API down => allow (local fallback).

        steal=True is for a manual single-lead Call: take over any stale or
        foreign lock for this same user. Locks only gate auto Start Dialer.
        """
        if not lead_id or not self._remote_enabled():
            return True
        try:
            res = remote_state.acquire_lock(
                lead_id,
                session_id=self.machine_session_id,
                ttl_seconds=getattr(config, "DIAL_LOCK_SECONDS", 120),
            )
        except Exception:
            log.exception("acquire lock failed")
            return True
        if res is None or res.get("ok"):
            return True
        if not steal:
            return False
        try:
            # Omit sessionId so the API deletes any lock on this lead.
            remote_state.release_lock(lead_id, session_id=None)
            res = remote_state.acquire_lock(
                lead_id,
                session_id=self.machine_session_id,
                ttl_seconds=getattr(config, "DIAL_LOCK_SECONDS", 120),
            )
        except Exception:
            log.exception("steal lock failed")
            return True
        # Manual Call still proceeds if the API will not yield the lock.
        return True

    def _release_remote_lock(self, lead_id: str | None) -> None:
        if not lead_id or not self._remote_enabled():
            return
        try:
            remote_state.release_lock(lead_id, session_id=self.machine_session_id)
        except Exception:
            log.exception("release lock failed")

    def _locked_ids(self) -> set[str]:
        return remote_state.locked_lead_ids(self._remote_state, except_session=self.machine_session_id)

    def _load_inbound_dismissed(self) -> None:
        raw = self.kv_get("inbound_dismissed")
        if not raw:
            return
        try:
            ids = json.loads(raw)
        except Exception:
            return
        if not isinstance(ids, list):
            return
        seen = dict(getattr(self, "_inbound_seen", {}) or {})
        for cid in ids:
            cid = str(cid or "").strip()
            if not cid:
                continue
            prev = dict(seen.get(cid) or {})
            prev["dismissed"] = True
            seen[cid] = prev
        self._inbound_seen = seen

    def _remember_inbound_dismissed(self, call_id: str | None) -> None:
        cid = str(call_id or "").strip()
        if not cid:
            return
        with self.lock:
            seen = dict(getattr(self, "_inbound_seen", {}) or {})
            prev = dict(seen.get(cid) or {})
            prev["dismissed"] = True
            seen[cid] = prev
            self._inbound_seen = seen
        raw = self.kv_get("inbound_dismissed")
        ids: list[str] = []
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, list):
                    ids = [str(x) for x in parsed if x]
            except Exception:
                ids = []
        if cid not in ids:
            ids.append(cid)
        if len(ids) > 400:
            ids = ids[-400:]
        self.kv_set("inbound_dismissed", json.dumps(ids))

    def _inbound_was_dismissed(self, call_id: str | None) -> bool:
        cid = str(call_id or "").strip()
        if not cid:
            return False
        seen = getattr(self, "_inbound_seen", {}) or {}
        return bool((seen.get(cid) or {}).get("dismissed"))

    # ----- listeners (SSE) -----

    def subscribe(self) -> Queue:
        q: Queue = Queue(maxsize=50)
        with self.lock:
            self._listeners.append(q)
        try:
            q.put_nowait(("state", self.snapshot()))
        except Full:
            pass
        return q

    def unsubscribe(self, q: Queue) -> None:
        with self.lock:
            if q in self._listeners:
                self._listeners.remove(q)

    def _emit(self, event: str, data: Any = None) -> None:
        payload = data if data is not None else self.snapshot()
        dead = []
        with self.lock:
            listeners = list(self._listeners)
        for q in listeners:
            try:
                q.put_nowait((event, payload))
            except Full:
                dead.append(q)
        if dead:
            with self.lock:
                for q in dead:
                    if q in self._listeners:
                        self._listeners.remove(q)

    def snapshot(self) -> dict:
        with self.lock:
            # Heal a desynced after-call state: flag cleared but phase left
            # on awaiting_status, which disabled every Call button.
            if self.phase == "awaiting_status" and not self.awaiting_status:
                self.phase = "idle"
                self.single_call = False
            countdown_left = None
            if self.countdown_ends_at and self.phase in {"countdown"}:
                countdown_left = max(0, int(round(self.countdown_ends_at - time.time())))
            return {
                "running": self.running,
                "phase": self.phase,
                "callerDeviceId": self.caller_device_id,
                "current": self.current,
                "card": self.current_card,
                "call": _public_call(self.current_call),
                "dialUrlPhone": self._dial_url("phone") if self.current and (self.running or self.single_call) else None,
                "dialUrlDesktop": self._dial_url("desktop") if self.current and (self.running or self.single_call) else None,
                "countdownLeft": countdown_left,
                "manualHold": self.manual_hold,
                "queue": list(self.queue),
                "queueLength": len(self.queue),
                "skippedCount": len(self.skipped),
                "skippedLeads": [
                    {
                        "id": (s.get("lead") or {}).get("id"),
                        "name": (s.get("lead") or {}).get("name"),
                        "reason": s.get("reason"),
                        "reasonLabel": leadsmod.skip_reason_label(s.get("reason")),
                        "list": s.get("list"),
                    }
                    for s in (self.skipped or [])
                    if s.get("reason") in getattr(leadsmod, "AUTO_DIAL_SKIP_REASONS", ("do_not_contact", "stop", "no_phone"))
                ],
                "lastAutoSkip": getattr(self, "last_auto_skip", None),
                "dialList": self.dial_list,
                "lists": {k: list(v) for k, v in self.lists.items()},
                "counts": dict(self.list_counts),
                "singleCall": self.single_call,
                "awaitingStatus": self.awaiting_status,
                "newUnclaimed": list(self.new_unclaimed),
                "loginUser": self.last_pipeline_user,
                "selectedId": self.selected_id or ((self.current or {}).get("id")),
                "lastStatusResult": self.last_status_result,
                "autoLost": getattr(self, "auto_lost", None),
                "dialGeneration": getattr(self, "dial_generation", 0),
                "lastError": self.last_error,
                "startedAt": self.started_at,
                "sessionId": self.session_id,
                "dryRun": config.DRY_RUN,
                "localMode": config.LOCAL_MODE,
                "notionEnabled": bool(config.NOTION_TOKEN),
                "quoConfigured": bool(config.QUO_API_KEY),
                "todayLog": self.today_log(),
                "inboundPopup": self._public_inbound_popup(),
            }

    def _dial_url(self, kind: str) -> str | None:
        if not self.current:
            return None
        number = self.current.get("e164")
        if not number:
            return None
        if config.DRY_RUN:
            return quo.dry_run_url(kind, number)
        if kind == "phone":
            return quo.phone_dial_url(number)
        return quo.desktop_dial_url(number)

    # ----- queue -----

    def today_lead_ids(self) -> set[str]:
        """Lead ids already dialed today (Mountain Time), including this session.

        Used to keep Start Dialer from calling someone again or wrapping the
        queue. Canceled rows are ignored; skipped DNC/STOP still counts so we
        do not auto-dial them again.
        """
        day = datetime.now(MT).date().isoformat()
        if getattr(self, "_dialed_day", None) != day:
            self._dialed_day = day
            # Keep ids already recorded for the new day; drop yesterday's memory.
            self.dialed_ids = set()
        with self._conn() as c:
            rows = c.execute(
                "SELECT lead_id, outcome, details_json FROM outcomes WHERE day = ? AND outcome NOT IN ('canceled', 'incoming', 'inbound')",
                (day,),
            ).fetchall()
        ids = set()
        for r in rows:
            if not r["lead_id"]:
                continue
            details = {}
            raw = r["details_json"] if "details_json" in r.keys() else None
            if raw:
                try:
                    details = json.loads(raw) if isinstance(raw, str) else (raw or {})
                except Exception:
                    details = {}
            if (details.get("direction") or "").lower() in {"incoming", "inbound"}:
                continue
            ids.add(r["lead_id"])
        ids |= set(getattr(self, "dialed_ids", set()) or [])
        ids |= remote_state.outcome_lead_ids(getattr(self, "_remote_state", None))
        return ids

    def today_log(self, limit: int = 80) -> list[dict]:
        day = datetime.now(MT).date().isoformat()
        with self._conn() as c:
            rows = c.execute(
                "SELECT ts, lead_id, name, phone, outcome, duration, call_id, details_json FROM outcomes WHERE day = ? ORDER BY ts DESC, id DESC LIMIT ?",
                (day, limit),
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            details = {}
            raw = d.pop("details_json", None)
            if raw:
                try:
                    details = json.loads(raw) if isinstance(raw, str) else (raw or {})
                except Exception:
                    details = {}
            reason = details.get("reason")
            if reason:
                d["reason"] = reason
                d["reasonLabel"] = leadsmod.skip_reason_label(reason)
                d["auto"] = bool(details.get("auto"))
            direction = details.get("direction") or (
                "incoming" if (d.get("outcome") or "") in {"incoming", "inbound"} else None
            )
            if direction:
                d["direction"] = direction
            out.append(d)
        return out

    def refresh_queue(self) -> dict:
        """Pull all Apex lists and rebuild the auto-dial queue for the selected list."""
        return self.refresh_lists()

    def refresh_lists(self, *, emit_new: bool = True) -> dict:
        """Load Didn't Answer, Follow Ups, Active, and unclaimed New Leads."""
        try:
            self.pull_remote_state()
        except Exception:
            log.exception("pull remote dialer state")
        pipe = leadsmod.fetch_pipeline()
        already = self.today_lead_ids()
        locked = self._locked_ids()
        notion_map: dict[str, dict] = {}
        try:
            phones = []
            for key in ("no_answer", "follow_ups", "active"):
                for l in pipe.get(key) or []:
                    if l.get("phone"):
                        phones.append(l.get("phone"))
            notion_map = leadsmod.fetch_notion_by_phones(phones)
        except Exception:
            log.exception("Notion enrich failed")

        def decorate(lead: dict, list_name: str) -> tuple[dict, dict, str | None]:
            raw = dict(lead)
            notion = notion_map.get(leadsmod.last10(lead.get("phone")) or "") or None
            if notion:
                raw["notion"] = notion
            reason = leadsmod.auto_queue_block_reason(
                raw, notion=notion, already_logged_ids=already, locked_ids=locked
            )
            pub = public_lead(raw, skip_reason=reason, list_name=list_name)
            return raw, pub, reason

        lists_pub: dict[str, list[dict]] = {k: [] for k in ("calls_today", "no_answer", "follow_ups", "active", "unclaimed", "uploaded", "bad_phone")}
        raw_by_id: dict[str, dict] = {}
        skipped: list[dict] = []
        for name in ("no_answer", "follow_ups", "active"):
            for lead in pipe.get(name) or []:
                raw, pub, reason = decorate(lead, name)
                lists_pub[name].append(pub)
                if raw.get("id"):
                    raw_by_id[raw["id"]] = raw
                if reason:
                    skipped.append({"lead": pub, "reason": reason, "list": name})
        angi_rows: list[dict] = []
        uploaded_rows: list[dict] = []
        seen_upload: set[str] = set()
        for lead in pipe.get("uploaded") or []:
            lid = lead.get("id")
            if lid and lid in seen_upload:
                continue
            if lid:
                seen_upload.add(lid)
            uploaded_rows.append(lead)
        for lead in pipe.get("unclaimed") or []:
            if leadsmod.is_uploaded_lead(lead):
                lid = lead.get("id")
                if lid and lid in seen_upload:
                    continue
                if lid:
                    seen_upload.add(lid)
                uploaded_rows.append(lead)
            else:
                angi_rows.append(lead)
        for lead in angi_rows:
            pub = public_lead(lead, list_name="unclaimed")
            lists_pub["unclaimed"].append(pub)
            if lead.get("id"):
                raw_by_id[lead["id"]] = lead
        for lead in uploaded_rows:
            pub = public_lead(lead, list_name="uploaded")
            lists_pub["uploaded"].append(pub)
            if lead.get("id"):
                raw_by_id[lead["id"]] = lead
        for row in pipe.get("bad_phone") or []:
            lists_pub["bad_phone"].append(row)

        # Sort each list: oldest activity first for calling lists.
        for name in ("no_answer", "follow_ups", "active"):
            raws = [raw_by_id[p["id"]] for p in lists_pub[name] if p.get("id") in raw_by_id]
            order = {l["id"]: i for i, l in enumerate(leadsmod.sort_queue(raws))}
            lists_pub[name].sort(key=lambda p: order.get(p.get("id"), 10_000))

        # Calls for Today: Follow Up leads the 8:30 AM move put here. They stay
        # Follow Up in the Apex app; the dialer just shows them in their own tab.
        self._split_calls_today(lists_pub, skipped)

        new_arrivals: list[dict] = []
        with self.lock:
            prev_unclaimed = set(self.known_unclaimed)
            now_ids = {p["id"] for p in lists_pub["unclaimed"] if p.get("id")}
            if self.known_unclaimed:
                fresh = now_ids - prev_unclaimed
                new_arrivals = [p for p in lists_pub["unclaimed"] if p.get("id") in fresh]
            self.known_unclaimed = now_ids
            self.lists = lists_pub
            self.list_counts = {k: len(v) for k, v in lists_pub.items()}
            self.skipped = skipped
            self._raw_by_id = raw_by_id
            self.last_pipeline_user = pipe.get("loginUser")
            if new_arrivals:
                self.new_unclaimed = new_arrivals
            self._rebuild_auto_queue_locked()
        self.merge_attempts_into_lists()
        if new_arrivals and emit_new:
            self._emit("new_leads", self.snapshot())
        else:
            self._emit("queue")
        return {
            "queue": len(self.queue),
            "skipped": len(skipped),
            "counts": dict(self.list_counts),
            "newLeads": len(new_arrivals),
        }

    # ----- Calls for Today bucket -----

    @staticmethod
    def _fu_day(pub: dict | None) -> str | None:
        """Follow-up date as YYYY-MM-DD (the Apex app stores a plain date)."""
        raw = ((pub or {}).get("followUpDate") or "").strip()
        if len(raw) >= 10 and raw[4] == "-" and raw[7] == "-":
            return raw[:10]
        return None

    def calls_today_members(self) -> dict[str, dict]:
        raw = self.kv_get(CALLS_TODAY_KV)
        if not raw:
            return {}
        try:
            data = json.loads(raw)
        except Exception:
            return {}
        return data if isinstance(data, dict) else {}

    def _save_calls_today_members(self, members: dict[str, dict]) -> None:
        self.kv_set(CALLS_TODAY_KV, json.dumps(members, sort_keys=True))
        last = self.kv_get(CALLS_TODAY_LAST_RUN_KV)
        self._push_calls_today(members, last)

    def _split_calls_today(self, lists_pub: dict[str, list[dict]], skipped: list[dict] | None = None) -> None:
        """Move bucket members out of Follow Ups into Calls for Today.

        A member stays only while it is still a Follow Up lead in the Apex app
        with a follow-up date of today or earlier. Any outcome that changes
        that (Didn't Answer, Sold, Lost, Active, or a new future Follow Up
        date) drops it from the bucket automatically on the next refresh.
        Leads that were moved in on an earlier day and not called stay put.
        """
        members = self.calls_today_members()
        if not members:
            lists_pub[CALLS_TODAY] = []
            return
        today = datetime.now(MT).date().isoformat()
        keep_ids: set[str] = set()
        bucket: list[dict] = []
        rest: list[dict] = []
        for pub in lists_pub.get("follow_ups") or []:
            lid = pub.get("id")
            day = self._fu_day(pub)
            if lid in members and day and day <= today:
                keep_ids.add(lid)
                moved = dict(pub)
                moved["listName"] = CALLS_TODAY
                moved["needsFollowUp"] = True
                moved["callsTodayAddedDay"] = (members.get(lid) or {}).get("addedDay")
                moved["callsTodayLeftover"] = bool(day < today)
                bucket.append(moved)
            else:
                rest.append(pub)
        # Leftovers from earlier days first (oldest follow-up date), then today's,
        # each by when the follow-up was scheduled.
        bucket.sort(key=lambda p: (self._fu_day(p) or "9999-99-99", p.get("followUpAt") or "", (p.get("name") or "").lower()))
        lists_pub[CALLS_TODAY] = bucket
        lists_pub["follow_ups"] = rest
        if skipped:
            for s in skipped:
                if (s.get("lead") or {}).get("id") in keep_ids and s.get("list") == "follow_ups":
                    s["list"] = CALLS_TODAY
        dropped = set(members) - keep_ids
        if dropped and (lists_pub.get("follow_ups") is not None):
            # Only prune when the pipeline actually loaded (avoid wiping on an empty fetch).
            if lists_pub.get("follow_ups") or lists_pub.get("no_answer") or lists_pub.get("active") or bucket:
                for lid in dropped:
                    members.pop(lid, None)
                self._save_calls_today_members(members)

    def calls_today_status(self) -> dict:
        today = datetime.now(MT).date().isoformat()
        with self.lock:
            rows = list(self.lists.get(CALLS_TODAY) or [])
        return {
            "today": today,
            "lastMoveDay": self.kv_get(CALLS_TODAY_LAST_RUN_KV),
            "ranToday": self.kv_get(CALLS_TODAY_LAST_RUN_KV) == today,
            "count": len(rows),
            "names": [r.get("name") for r in rows],
        }

    def move_todays_followups(self, *, source: str = "manual") -> dict:
        """Put every Follow Up lead dated today (America/Denver) into Calls for Today.

        Idempotent: running it again the same day adds nothing new unless a
        lead was newly scheduled for today since the last run. Leftovers from
        earlier days that were not called are kept and counted.
        Does not change anything in the Apex app.
        """
        today = datetime.now(MT).date().isoformat()
        with self._move_lock:
            # Fresh pipeline first so today's follow-ups are current.
            self.refresh_lists(emit_new=False)
            with self.lock:
                bucket_now = list(self.lists.get(CALLS_TODAY) or [])
                follow_ups = list(self.lists.get("follow_ups") or [])
            members = self.calls_today_members()
            leftovers = [p for p in bucket_now if (self._fu_day(p) or today) < today]
            already = [p for p in bucket_now if self._fu_day(p) == today]
            added: list[dict] = []
            overdue_not_moved: list[dict] = []
            for pub in follow_ups:
                day = self._fu_day(pub)
                lid = pub.get("id")
                if not lid or not day:
                    continue
                if day == today:
                    if lid not in members:
                        members[lid] = {"addedDay": today, "name": pub.get("name"), "followUpDate": day, "source": source}
                    added.append(pub)
                elif day < today:
                    overdue_not_moved.append(pub)
            self._save_calls_today_members(members)
            self.kv_set(CALLS_TODAY_LAST_RUN_KV, today)
            with self.lock:
                # Re-split the in-memory lists with the new members (no refetch needed).
                lists_pub = {k: list(v) for k, v in self.lists.items()}
                lists_pub["follow_ups"] = list(lists_pub.get("follow_ups") or []) + list(lists_pub.get(CALLS_TODAY) or [])
                for p in lists_pub["follow_ups"]:
                    if p.get("listName") == CALLS_TODAY:
                        p["listName"] = "follow_ups"
                self._split_calls_today(lists_pub, self.skipped)
                self.lists = lists_pub
                self.list_counts = {k: len(v) for k, v in lists_pub.items()}
                self._rebuild_auto_queue_locked()
                bucket_after = list(self.lists.get(CALLS_TODAY) or [])
            self.merge_attempts_into_lists()
        self._emit("queue")
        result = {
            "ok": True,
            "today": today,
            "source": source,
            "addedNames": [p.get("name") for p in added],
            "added": len(added),
            "alreadyInBucket": len(already),
            "leftoverNames": [p.get("name") for p in leftovers],
            "leftovers": len(leftovers),
            "total": len(bucket_after),
            "bucketNames": [p.get("name") for p in bucket_after],
            "overdueNotMoved": len(overdue_not_moved),
        }
        log.info(
            "calls-for-today move (%s): %s new today, %s leftovers, %s total",
            source, result["added"], result["leftovers"], result["total"],
        )
        return result

    def maybe_daily_move(self, *, source: str = "auto") -> dict | None:
        """Run the move once per day: at/after 8:30 AM MT, or at startup."""
        try:
            self.pull_remote_state()
        except Exception:
            log.exception("pull remote state before daily move")
        now = datetime.now(MT)
        today = now.date().isoformat()
        if self.kv_get(CALLS_TODAY_LAST_RUN_KV) == today:
            return None
        if source != "startup" and (now.hour, now.minute) < CALLS_TODAY_MOVE_AT:
            return None
        return self.move_todays_followups(source=source)

    def _rebuild_auto_queue_locked(self) -> None:
        """Build the Start Dialer queue from the selected list, applying auto-dial exclusions."""
        if self.dial_list == "bad_phone":
            self.queue = []
            return
        current_id = (self.current or {}).get("id")
        source = list(self.lists.get(self.dial_list) or [])
        kept = []
        for pub in source:
            if pub.get("id") == current_id and (self.running or self.single_call or self.awaiting_status):
                continue
            if pub.get("autoDialBlocked"):
                continue
            kept.append(pub)
        self.queue = kept

    def set_dial_list(self, name: str) -> dict:
        if name not in (*DIAL_LIST_NAMES, "bad_phone"):
            raise ValueError("Choose Calls for Today, Didn't Answer, Follow Ups, Active, or Bad Phone Number.")
        with self.lock:
            if self.running and not self.awaiting_status:
                # Don't swap mid-run; still record the preference for after Stop.
                pass
            self.dial_list = name
            self._rebuild_auto_queue_locked()
        self._emit("queue")
        return self.snapshot()

    def select_lead(self, lead_id: str) -> dict:
        """Highlight a lead and preload its card. Does not place a call."""
        with self.lock:
            pub = self._find_public(lead_id)
            if not pub:
                raise ValueError("Lead not found in the current lists.")
            self.selected_id = lead_id
            busy = self.awaiting_status or (
                (self.running or self.single_call) and self.phase in {
                    "dialing", "ringing", "answered", "awaiting_tap", "awaiting_status",
                }
            )
            if not busy:
                self.current = pub
                self.current_raw = self._raw(lead_id)
                if not self.awaiting_status:
                    self.current_call = None
        self._preload_card_async()
        self._emit("card", self.snapshot())
        return self.snapshot()

    def call_one(self, lead_id: str, device_id: str) -> dict:
        """Call just this lead. No auto-advance. After the call, ask for a status.

        A manual Call takes over a stale local session and any remote lock.
        Only a live ringing/answered (or detected) call on this PC is blocked.
        """
        prev_id = None
        with self.lock:
            live = self.phase in {"ringing", "answered"} or (
                self.phase == "dialing" and bool(self.current_call)
            )
            if live:
                raise RuntimeError("A call is already in progress.")
            pub = self._find_public(lead_id)
            raw = self._raw(lead_id)
            if not pub:
                raise ValueError("Lead not found.")
            blocked = leadsmod.manual_call_blocked(raw or pub)
            if blocked == "do_not_contact":
                raise RuntimeError("This contact is on the do-not-call list.")
            if blocked == "no_phone":
                raise RuntimeError("This lead has no phone number.")
            if blocked == "stop":
                raise RuntimeError("This contact sent STOP.")
            prev_id = (self.current or {}).get("id")
            self.awaiting_status = False
            self.selected_id = lead_id
            self.current = pub
            self.current_raw = raw
            self.current_call = None
            self.single_call = True
            self.caller_device_id = device_id
            self.phase = "awaiting_tap"
            self.manual_hold = False
            self.last_error = None
            self.dial_started_at = None
            self.countdown_ends_at = None
        if prev_id and prev_id != lead_id:
            self._release_remote_lock(prev_id)
        if lead_id and not self._acquire_remote_lock(lead_id, steal=True):
            with self.lock:
                self.single_call = False
                self.phase = "idle"
                self.last_error = "This lead is already being called on another PC."
            self._emit("state")
            raise RuntimeError("This lead is already being called on another PC.")
        self._ensure_poller()
        self._preload_card_async()
        self._emit("ready_to_dial", self.snapshot())
        return self.snapshot()

    def claim_new_lead(self, lead_id: str, *, dry_run: bool = False) -> dict:
        """Claim a New Lead as Jared. The Apex API puts it on Active (claimed, not follow-up)."""
        result = leadsmod.claim_lead(lead_id, dry_run=dry_run)
        if dry_run:
            with self.lock:
                snap = self.snapshot()
            snap["claimPreview"] = result
            return snap
        if not result.get("ok"):
            with self.lock:
                self.last_error = result.get("error") or "Could not claim this lead."
                snap = self.snapshot()
            snap["claimResult"] = result
            self._emit("state")
            return snap
        # Refresh so it leaves the new-leads inbox and appears on Active — same as the phone app.
        try:
            self.refresh_lists(emit_new=False)
        except Exception:
            log.exception("refresh after claim")
        with self.lock:
            self.last_error = None
            self.selected_id = lead_id
            pub = self._find_public(lead_id)
            if pub:
                # Do not steal the after-call / live-call lead. Claiming during
                # awaiting_status used to pin the status overlay to the new lead
                # and block clicks, even though that lead was never dialed.
                hold_current = self.awaiting_status or self.phase in {
                    "dialing", "ringing", "answered", "awaiting_tap", "wrapping", "awaiting_status",
                }
                if not hold_current:
                    self.current = pub
                    self.current_raw = self._raw(lead_id)
                if pub.get("listName") != "active" and (pub.get("stage") == "claimed" and not pub.get("needsFollowUp")):
                    pass
        self._preload_card_async()
        snap = self.snapshot()
        snap["claimResult"] = result
        self._emit("claimed", snap)
        return snap

    def mark_bad_phone(self, lead_id: str, phone: str, *, note: str | None = None) -> dict:
        """Remove one number and record it in Bad Phone Number. Does not place a call."""
        result = leadsmod.mark_bad_phone(lead_id, phone, note=note)
        if not result.get("ok"):
            with self.lock:
                self.last_error = result.get("error") or "Could not mark that number."
                snap = self.snapshot()
            snap["badPhoneResult"] = result
            return snap
        try:
            self.refresh_lists(emit_new=False)
        except Exception:
            log.exception("refresh after bad phone")
        with self.lock:
            self.last_error = None
            if result.get("leadMoved") and (self.current or {}).get("id") == lead_id and not self.awaiting_status:
                self.current = None
                self.phase = "idle"
            snap = self.snapshot()
        snap["badPhoneResult"] = {
            "leadId": lead_id,
            "removedPhone": result.get("removedPhone") or phone,
            "remaining": result.get("remaining") or [],
            "leadMoved": bool(result.get("leadMoved")),
        }
        self._emit("state")
        return snap

    def claim_uploaded_leads(self, count: int = 20, *, dry_run: bool = False) -> dict:
        """Take up to 20 Uploaded Leads onto Active for the signed-in user. Does not touch an in-progress call."""
        result = leadsmod.claim_uploaded_leads(count, dry_run=dry_run)
        if dry_run:
            with self.lock:
                snap = self.snapshot()
            snap["claimPreview"] = result
            return snap
        if not result.get("ok"):
            with self.lock:
                self.last_error = result.get("error") or "Could not claim uploaded leads."
                snap = self.snapshot()
            snap["claimResult"] = result
            self._emit("state")
            return snap
        try:
            self.refresh_lists(emit_new=False)
        except Exception:
            log.exception("refresh after uploaded claim")
        with self.lock:
            self.last_error = None
            busy = self.awaiting_status or self.running or self.phase != "idle"
            if not busy and int(result.get("claimed") or 0) > 0:
                self.dial_list = "active"
                self._rebuild_auto_queue_locked()
        snap = self.snapshot()
        snap["claimResult"] = result
        self._emit("claimed", snap)
        return snap

    def apply_status(self, action: str, *, note: str | None = None, follow_up_date: str | None = None, dry_run: bool = False, lead_id: str | None = None, inbound: bool = False, manual: bool = False, view: bool = False) -> dict:
        """Set Didn't Answer, Follow Up, Follow-up No Answer, Active, Sold, or Lost via the Apex app API.

        The auto-dial countdown stays paused until this returns (or skip_status).
        dry_run builds the request and does not change any real lead.
        inbound=True (or a lead_id that matches the incoming-call popup) updates
        that caller without advancing the dial queue or counting an attempt.
        manual=True is a list "Move to" click: same Apex update and list refresh,
        and it never counts a no-answer attempt. Manual Didn't Answer POSTs
        /no-answer, which sends the usual app text, unless the lead is on the
        never-text list (DNC names, STOP opt-out, Sold, or a current client).
        Manual Move to Active or Didn't Answer never advances the queue.
        If auto-dial is running and Jared confirms Lost Job, Sold, Follow Up,
        or Follow-up No Answer on the lead currently in the session
        (after-call or Move to), the dialer continues to the next call.
        A Move to on a *different* lead does not interrupt the current call.
        Follow-up No Answer keeps the lead in Follow Up, sets the callback
        to the next business day (America/Denver), and increments a separate
        follow-up no-answer counter. It does not increment the 10-strike
        no-answer attempts and never auto-Lost. No text is sent by this
        action (the Apex date-picker follow-up path is used, so a 9:00 AM
        Mountain Time text may still be scheduled for the new date).
        view=True is the "open a lead without calling" card (search / list
        click). It requires lead_id, updates only that lead in the Apex app,
        refreshes the lists, and then returns. It never touches the current
        call, awaiting-status, the dial queue position, attempt counts, or
        today's call log, and never advances to a next call.
        """
        is_view = bool(view)
        if is_view:
            manual = True
            inbound = False
            if not lead_id:
                raise RuntimeError("No lead to update.")
        raw_action = (action or "").strip()
        is_fu_no_answer = raw_action.lower().replace("-", "_").replace(" ", "_") in FOLLOW_UP_NO_ANSWER_ACTIONS
        if is_fu_no_answer:
            action = "follow_up_no_answer"
            if not follow_up_date:
                follow_up_date = leadsmod.next_business_day()
            if not (note or "").strip():
                note = f"No answer (Apex Dialer) — rescheduled to {follow_up_date}"
        with self.lock:
            inbound_id = ((self.inbound_popup or {}).get("lead") or {}).get("id")
            is_inbound = (not is_view) and (bool(inbound) or bool(lead_id and inbound_id and lead_id == inbound_id))
            is_manual = bool(manual)
            lead = None if is_view else self.current
            if lead_id:
                lead = self._find_public(lead_id) or (None if is_view else lead)
                if is_view and not lead:
                    raise RuntimeError("This lead isn't in your open lists (it may be Sold or Lost), so its status can't be changed here.")
                if not lead and is_inbound and (self.inbound_popup or {}).get("lead"):
                    lead = (self.inbound_popup or {}).get("lead")
            raw = self._raw((lead or {}).get("id")) if lead else None
            lid = (lead or {}).get("id")
            stage = (lead or {}).get("stage") or (raw or {}).get("stage")
            needs_fu = bool((lead or {}).get("needsFollowUp")) or bool((raw or {}).get("needsFollowUp"))
            gen_at_start = getattr(self, "dial_generation", 0)
        if not lid:
            raise RuntimeError("No lead to update.")
        if getattr(config, "USE_SERVER_OUTCOMES", False) and not dry_run and not is_view:
            posted = leadsmod.post_call_outcome(lid, action, note=note, follow_up_date=follow_up_date)
            if not posted.get("ok", True) and posted.get("error"):
                raise RuntimeError(str(posted.get("error")))
            try:
                self.refresh_lists(emit_new=False)
            except Exception:
                log.exception("refresh after server outcome")
            with self.lock:
                self.awaiting_status = False
                self.last_status_result = posted
                if self.phase in {"awaiting_status", "wrapping"}:
                    self.phase = "idle"
            snap = self.snapshot()
            snap["statusResult"] = posted
            return snap
        # Optional hang-up: "This is voicemail" while a Quo call is still live. Fire and forget so
        # the status change is never delayed or broken by it. Off unless HANGUP_ON_VOICEMAIL=1.
        if (
            getattr(config, "HANGUP_ON_VOICEMAIL", False)
            and not dry_run and not is_view and not is_manual and not is_inbound
            and (action == "voicemail" or (action in {"no_answer", "no-answer", "didnt_answer"} and (note or "").lower().startswith("voicemail")))
        ):
            live_call = self.current_call
            if live_call and not quo.is_terminal(live_call) and (live_call.get("direction") or "outgoing") == "outgoing":
                threading.Thread(target=self._hangup_quietly, name="quo-hangup", daemon=True).start()
        # Follow Up leads (Follow Ups / Calls for Today): a dialed miss ("Didn't Answer" or
        # "This is voicemail") is a Follow Up No answer, NOT a move to Didn't Answer. The
        # lead stays in Follow Ups, the visible No answer counter goes up, the callback
        # moves to the next business day, and no text is sent by this action. Only the
        # after-call buttons do this; an explicit card "Move to" (manual), a card opened
        # without calling (view) and an incoming-call update are left exactly as before.
        if (
            not is_fu_no_answer
            and not is_view
            and not is_manual
            and not is_inbound
            and action in {"no_answer", "no-answer", "didnt_answer", "voicemail"}
            and self._is_follow_up_lead(lead, stage, needs_fu)
        ):
            was_voicemail = action == "voicemail" or (note or "").lower().startswith("voicemail")
            is_fu_no_answer = True
            action = "follow_up_no_answer"
            if not follow_up_date:
                follow_up_date = leadsmod.next_business_day()
            note = (
                f"{'Voicemail' if was_voicemail else 'No answer'} (Apex Dialer) — "
                f"rescheduled to {follow_up_date}"
            )
        # Read the strike count BEFORE the Apex call: /no-answer adds a no_answer event, and the
        # list refresh after it would otherwise make a first miss count as 2 (events + this click).
        attempts_before = (
            self.attempt_count(lid)
            if (action in {"no_answer", "no-answer", "didnt_answer", "voicemail"} and not dry_run and not is_view and not is_inbound and not is_manual)
            else None
        )
        # Already on Didn't Answer: calling the API would 409 and may not be needed.
        already = action in {"no_answer", "no-answer", "didnt_answer"} and stage == "no_answer"
        already_active = action in {"active", "claimed", "back_to_active"} and stage == "claimed" and not needs_fu
        if already_active:
            already = True
        if already:
            act = "active" if already_active else "no_answer"
            preview = leadsmod.set_lead_status(lid, act, note=note, dry_run=True)
            preview["already"] = True
            preview["skippedApi"] = True
            preview["effect"] = (
                "This lead is already on Active. No API call is made."
                if already_active
                else "This lead is already on Didn't Answer. No API call is made."
            )
            preview["smsPossible"] = False
            if dry_run:
                snap = self.snapshot()
                snap["statusPreview"] = preview
                return snap
            result = preview
        else:
            if action in {"no_answer", "no-answer", "didnt_answer"}:
                blocked = self._never_text_block(lead, raw)
                if blocked:
                    if dry_run:
                        snap = self.snapshot()
                        snap["statusPreview"] = blocked
                        return snap
                    if not is_view:
                        with self.lock:
                            self.last_error = blocked.get("error") or "This lead must not be texted."
                            self.last_status_result = blocked
                        self._emit("state")
                    snap = self.snapshot()
                    snap["statusResult"] = blocked
                    return snap
            kwargs = dict(note=note, follow_up_date=follow_up_date, dry_run=dry_run)
            api_action = "follow_up" if is_fu_no_answer else action
            result = leadsmod.set_lead_status(lid, api_action, **kwargs)
            if is_fu_no_answer:
                result = dict(result or {})
                result["action"] = "follow_up_no_answer"
                result["followUpDate"] = follow_up_date
                current_fu_na = self.followup_no_answer_count(lid)
                if dry_run:
                    result["followUpNoAnswerCount"] = current_fu_na + 1
                result["effect"] = (
                    f"Lead stays in Follow Up. The callback is set for {follow_up_date} "
                    "(next business day, America/Denver). No text is sent now. "
                    "A follow-up text may still go out at 9:00 AM Mountain Time on that date, "
                    "same as the Follow Up date picker."
                )
            if dry_run:
                snap = self.snapshot()
                snap["statusPreview"] = result
                return snap
            if not result.get("ok"):
                if not is_view:
                    with self.lock:
                        self.last_error = result.get("error") or "Could not update this lead."
                        self.last_status_result = result
                    self._emit("state")
                snap = self.snapshot()
                snap["statusResult"] = result
                return snap
        if is_fu_no_answer and result.get("ok"):
            result = dict(result or {})
            result["action"] = "follow_up_no_answer"
            result["followUpDate"] = follow_up_date
            after = self.record_followup_no_answer(lid)
            result["followUpNoAnswerCount"] = after
            result["effect"] = (
                f"Lead stays in Follow Up. The callback is set for {follow_up_date} "
                f"(next business day, America/Denver). No-answer count is now {after}. "
                "No text is sent now."
            )
        if not is_inbound and not is_manual:
            try:
                self._ensure_today_outcome(lead, action=action, call=self.current_call)
            except Exception:
                log.exception("ensure today outcome after status")
        try:
            self.refresh_lists(emit_new=False)
        except Exception:
            log.exception("refresh after status")
        if is_view:
            # Card opened without a call: leave the live call, the dial queue
            # position, awaiting-status, attempt counts, and today's log alone.
            self._card_cache_drop(lid)
            snap = self.snapshot()
            snap["statusResult"] = result
            return snap
        if lid and not is_inbound:
            self._release_remote_lock(lid)
        auto_lost = None
        # Count a no-answer / voicemail attempt. If this click is the 10th,
        # automatically mark Lost (no SMS). Do not auto-move leads that
        # already had ≥10 before this click. Incoming-call status clicks
        # never increment attempts and never auto-Lost. Bid Sent leads stay put.
        if (action in {"no_answer", "no-answer", "didnt_answer", "voicemail"} and not dry_run and lid and not is_inbound and not is_manual):
            before = attempts_before if attempts_before is not None else self.attempt_count(lid)
            after = self.record_attempt(lid, source="dialer", base=before)
            result = dict(result or {})
            result["attempts"] = after
            result["attemptLimit"] = getattr(config, "NO_ANSWER_LOST_AFTER", 10)
            limit = result["attemptLimit"]
            stage_now = str((lead or {}).get("stage") or (result.get("lead") or {}).get("stage") or "").lower()
            if before < limit and after >= limit and stage_now != "bid_sent":
                lost = leadsmod.set_lead_status(
                    lid,
                    "lost",
                    note=f"Automatically moved to Lost after {after} no-answer attempts (Apex Dialer)",
                    dry_run=False,
                )
                if lost.get("ok"):
                    auto_lost = {
                        "leadId": lid,
                        "name": (lead or {}).get("name"),
                        "attempts": after,
                        "limit": limit,
                        "smsPossible": False,
                    }
                    result["autoLost"] = auto_lost
                    try:
                        self.refresh_lists(emit_new=False)
                    except Exception:
                        log.exception("refresh after auto-lost")
        with self.lock:
            self.last_error = None
            self.last_status_result = result
            self.auto_lost = auto_lost
            if is_inbound:
                # Leave auto-dial phase / current / awaiting_status alone.
                if self.inbound_popup:
                    self.inbound_popup["dismissed"] = True
                still_running = False
            else:
                self.awaiting_status = False
                self.manual_hold = False
                if self.phase in {"awaiting_status", "wrapping"}:
                    self.phase = "idle"
                still_running = (
                    self.running
                    and getattr(self, "dial_generation", 0) == gen_at_start
                )
        if is_inbound:
            self._emit("inbound", self.snapshot())
            snap = self.snapshot()
            snap["statusResult"] = result
            return snap
        mid_other = False
        if is_manual:
            with self.lock:
                mid_session = (
                    self.running
                    or self.single_call
                    or self.awaiting_status
                    or self.phase in {"countdown", "awaiting_tap", "dialing", "ringing", "answered", "wrapping", "awaiting_status"}
                )
                mid_other = mid_session and (self.current or {}).get("id") != lid
                if self.awaiting_status and (self.current or {}).get("id") == lid:
                    self.awaiting_status = False
                    self.manual_hold = False
                    if self.phase in {"awaiting_status", "wrapping"}:
                        self.phase = "idle"
                if not mid_other:
                    pub = self._find_public(lid)
                    if pub:
                        self.current = pub
                        self.current_raw = self._raw(lid)
                        self.selected_id = lid
                # Recompute after the manual bookkeeping; Stop during the save
                # still wins because still_running requires the same generation.
                still_running = (
                    (not mid_other)
                    and action in {"lost", "sold", "follow_up", "follow-up", "follow_up_no_answer"}
                    and self.running
                    and getattr(self, "dial_generation", 0) == gen_at_start
                )
            if not still_running:
                self._emit("state")
                snap = self.snapshot()
                snap["statusResult"] = result
                return snap
        if still_running:
            self._advance_to_next(immediate=True)
        elif not self.running:
            # Stop was pressed while this status was saving — do not dial the next lead.
            with self.lock:
                self.phase = "idle" if self.phase in {"countdown", "awaiting_tap", "wrapping", "awaiting_status"} else self.phase
                self.countdown_ends_at = None
                self.single_call = False
            self._emit("state")
        else:
            with self.lock:
                self.phase = "idle"
                self.single_call = False
                # Keep the lead selected so Jared can see where it moved.
                pub = self._find_public(lid)
                if pub:
                    self.current = pub
                    self.current_raw = self._raw(lid)
                    self.selected_id = lid
            self._emit("state")
        snap = self.snapshot()
        snap["statusResult"] = result
        return snap

    # ----- search + open-without-calling (read-only) -----

    BUCKET_LABELS = {
        "calls_today": "Calls for Today",
        "no_answer": "Didn't Answer",
        "follow_ups": "Follow Up",
        "active": "Active",
        "unclaimed": "New Leads by Angi",
        "uploaded": "Uploaded Leads",
        "sold": "Sold",
        "lost": "Lost",
        "bad_phone": "Bad Phone Number",
    }
    ARCHIVE_TTL = 300.0

    def _card_cache_drop(self, lead_id: str | None) -> None:
        cache = getattr(self, "_card_cache", None)
        if cache and lead_id:
            cache.pop(lead_id, None)

    def _archive_rows(self, *, force: bool = False) -> list[dict]:
        """Sold/Lost leads from the Apex app, cached for a few minutes. Read-only."""
        with self.lock:
            entry = getattr(self, "_archive_cache", None)
        if entry and not force and time.time() - entry["at"] < self.ARCHIVE_TTL:
            return entry["rows"]
        try:
            rows = leadsmod.fetch_archive()
        except Exception:
            log.exception("archive fetch failed")
            return entry["rows"] if entry else []
        with self.lock:
            self._archive_cache = {"at": time.time(), "rows": rows}
        return rows

    def _search_hit(self, pub: dict, raw: dict | None, bucket: str) -> dict:
        limited = bucket in {"unclaimed", "uploaded"}
        return {
            "id": pub.get("leadId") or pub.get("id"),
            "name": pub.get("name") or (raw or {}).get("customerName") or "Unknown",
            "phone": None if limited else (pub.get("phone") or (raw or {}).get("phone")),
            "address": None if limited else pub.get("address"),
            "state": pub.get("state"),
            "bucket": bucket,
            "bucketLabel": self.BUCKET_LABELS.get(bucket, bucket),
            "followUpDate": pub.get("followUpDate") if not limited else None,
            "readOnly": bucket in {"sold", "lost"},
        }

    def search_leads(self, q: str | None, limit: int = 15) -> dict:
        """Find leads by phone (any format) or name across every bucket. Read-only."""
        parsed = leadsmod.parse_search_query(q)
        if not parsed["digits"] and not parsed["words"]:
            return {"query": q or "", "results": [], "total": 0, "tooShort": True}
        with self.lock:
            lists = {k: list(v) for k, v in (self.lists or {}).items()}
            raw_map = dict(getattr(self, "_raw_by_id", {}) or {})
        seen: set[str] = set()
        hits: list[dict] = []
        for bucket in ("calls_today", "no_answer", "bad_phone", "follow_ups", "active", "unclaimed", "uploaded"):
            for pub in lists.get(bucket) or []:
                lid = pub.get("id")
                if not lid or lid in seen:
                    continue
                raw = raw_map.get(lid) or {}
                probe = {
                    "phone": raw.get("phone") or pub.get("phone"),
                    "name": pub.get("name") or raw.get("customerName"),
                }
                if leadsmod.lead_matches_query(probe, parsed):
                    seen.add(lid)
                    hits.append(self._search_hit(pub, raw, bucket))
        for raw in self._archive_rows():
            lid = raw.get("id")
            if not lid or lid in seen:
                continue
            if leadsmod.lead_matches_query(raw, parsed):
                seen.add(lid)
                stage = raw.get("stage") if raw.get("stage") in {"sold", "lost"} else "lost"
                hits.append(self._search_hit(public_lead(raw, list_name=stage), raw, stage))
        return {"query": q or "", "results": hits[:limit], "total": len(hits)}

    def lead_view(self, lead_id: str) -> dict:
        """Full client card for any lead, without touching the dialer's state.

        Never changes the current call, selection, queue, or counts. Safe to
        call while a call is active or the dialer is running.
        """
        with self.lock:
            pub = None
            bucket = None
            for name, rows in (self.lists or {}).items():
                for p in rows or []:
                    if p.get("id") == lead_id:
                        pub, bucket = p, name
                        break
                if pub:
                    break
            raw = (getattr(self, "_raw_by_id", {}) or {}).get(lead_id)
        readonly = False
        if not pub:
            for r in self._archive_rows():
                if r.get("id") == lead_id:
                    raw = r
                    bucket = r.get("stage") if r.get("stage") in {"sold", "lost"} else "lost"
                    pub = public_lead(r, list_name=bucket)
                    readonly = True
                    break
        if not pub:
            raise ValueError("Lead not found.")
        label = self.BUCKET_LABELS.get(bucket, bucket)
        if bucket in {"unclaimed", "uploaded"}:
            return {"lead": pub, "card": None, "bucket": bucket, "bucketLabel": label, "limited": True, "readOnly": True}
        cached = self._cached_card(lead_id, ttl=30.0)
        if cached:
            self._stamp_local_counts(pub)
            self._stamp_local_counts(cached)
            return {"lead": pub, "card": cached, "bucket": bucket, "bucketLabel": label, "limited": False, "readOnly": readonly}
        detail = None
        try:
            detail = leadsmod.fetch_lead_detail(lead_id)
        except Exception:
            log.exception("lead detail failed")
        phone = pub.get("e164") or pub.get("phone") or (raw or {}).get("phone")
        messages, calls = [], []
        try:
            if phone and config.QUO_API_KEY:
                messages = quo.list_messages(phone, limit=10)
                calls = quo.list_calls(phone, limit=10, include="summary,voicemail")
        except Exception:
            log.exception("quo history failed")
        notion = (raw or {}).get("notion") or (pub.get("notion") if isinstance(pub.get("notion"), dict) else None)
        if not notion and phone and config.NOTION_TOKEN:
            try:
                m = leadsmod.fetch_notion_by_phones([phone])
                notion = m.get(leadsmod.last10(phone) or "")
            except Exception:
                log.exception("notion card enrich failed")
        card = leadsmod.build_client_card(raw or pub, detail=detail, notion=notion, messages=messages, calls=calls)
        self._stamp_local_counts(pub)
        self._stamp_local_counts(card)
        self._store_card_cache(lead_id, card)
        return {"lead": pub, "card": card, "bucket": bucket, "bucketLabel": label, "limited": False, "readOnly": readonly}

    def _hangup_quietly(self) -> None:
        try:
            res = hangupmod.hangup_active_call()
            log.info("voicemail hang-up: %s", res.get("reason"))
        except Exception:
            log.exception("voicemail hang-up")

    @staticmethod
    def _is_follow_up_lead(lead: dict | None, stage: str | None, needs_fu: bool) -> bool:
        """True for leads in Follow Ups / Calls for Today (not New, Active or Didn't Answer)."""
        if (stage or "") == "no_answer":
            return False
        bucket = (lead or {}).get("listName")
        return bool(needs_fu) or bucket in {"follow_ups", CALLS_TODAY}

    def _never_text_block(self, lead: dict | None, raw: dict | None) -> dict | None:
        """Refuse /no-answer (which always texts) for the standing never-text list."""
        combined = {**(raw or {}), **(lead or {})}
        messages = None
        reason = leadsmod.never_text_reason(combined, messages=None)
        if not reason:
            phone = (
                (lead or {}).get("e164")
                or (lead or {}).get("phone")
                or (raw or {}).get("phone")
            )
            if phone and getattr(config, "QUO_API_KEY", None):
                try:
                    messages = quo.list_messages(phone, limit=10)
                except Exception:
                    log.exception("never-text STOP lookup failed")
                    messages = None
                reason = leadsmod.never_text_reason(combined, messages=messages)
        if not reason:
            return None
        name = (
            (lead or {}).get("name")
            or (raw or {}).get("customerName")
            or (raw or {}).get("name")
            or "This lead"
        )
        return {
            "ok": False,
            "error": leadsmod.never_text_message(reason, name),
            "skippedApi": True,
            "blockedText": True,
            "reason": reason,
            "action": "no_answer",
            "smsPossible": False,
        }

    def skip_status(self) -> dict:
        """Leave the lead's Apex status unchanged and (if auto-dial is on) dial the next lead now."""
        with self.lock:
            lid = (self.current or {}).get("id")
            self.awaiting_status = False
            self.manual_hold = False
            still_running = self.running
            gen = getattr(self, "dial_generation", 0)
        # skip_status captured no gen_at_start — just trust running now (Stop already cleared it).
        if still_running:
            self._advance_to_next(immediate=True)
        else:
            with self.lock:
                self.phase = "idle"
                self.single_call = False
            self._emit("state")
        return self.snapshot()


    def attempt_count(self, lead_id: str) -> int:
        """Local sqlite count is authoritative when a row exists (including an explicit reset to 0).

        Otherwise fall back to the Apex no_answer event count.
        """
        if not lead_id:
            return 0
        with self._conn() as c:
            row = c.execute("SELECT count FROM attempts WHERE lead_id = ?", (lead_id,)).fetchone()
        if row is not None:
            return max(0, int(row["count"]))
        raw = self._raw(lead_id) or {}
        try:
            return leadsmod.count_no_answer_attempts(raw)
        except Exception:
            return int((self._find_public(lead_id) or {}).get("noAnswerAttempts") or 0)

    def reset_attempts(self, lead_id: str) -> int:
        """Set the local no-answer counter to 0 so the 10-attempt rule starts fresh."""
        if not lead_id:
            return 0
        now = datetime.now(timezone.utc).isoformat()
        with self._conn() as c:
            c.execute(
                "INSERT INTO attempts (lead_id, count, updated_at) VALUES (?, 0, ?) "
                "ON CONFLICT(lead_id) DO UPDATE SET count = 0, updated_at = excluded.updated_at",
                (lead_id, now),
            )
        return 0

    def record_attempt(self, lead_id: str, *, source: str = "dialer", base: int | None = None) -> int:
        """Increment the local no-answer attempt count by one from the current displayed count.

        `base` is the count read before this click's Apex call (see apply_status)."""
        now = datetime.now(timezone.utc).isoformat()
        current = self.attempt_count(lead_id) if base is None else int(base)
        nxt = current + 1
        with self._conn() as c:
            c.execute(
                "INSERT INTO attempts (lead_id, count, updated_at) VALUES (?, ?, ?) "
                "ON CONFLICT(lead_id) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at",
                (lead_id, nxt, now),
            )
        if self._remote_enabled():
            try:
                res = remote_state.set_attempt(lead_id, inc=True)
                remote = ((res or {}).get("attempt") or {})
                if remote.get("count") is not None:
                    nxt = int(remote["count"])
                    with self._conn() as c:
                        c.execute(
                            "UPDATE attempts SET count = ?, updated_at = ? WHERE lead_id = ?",
                            (nxt, now, lead_id),
                        )
            except Exception:
                log.exception("push attempt failed")
        return nxt

    def followup_no_answer_count(self, lead_id: str) -> int:
        """Local follow-up no-answer count. Separate from the 10-strike attempts table."""
        if not lead_id:
            return 0
        with self._conn() as c:
            row = c.execute(
                "SELECT count FROM followup_no_answers WHERE lead_id = ?",
                (lead_id,),
            ).fetchone()
        if row is None:
            return 0
        return max(0, int(row["count"]))

    def record_followup_no_answer(self, lead_id: str) -> int:
        """Increment the follow-up no-answer counter by one. Never touches 10-strike attempts."""
        if not lead_id:
            return 0
        now = datetime.now(timezone.utc).isoformat()
        nxt = self.followup_no_answer_count(lead_id) + 1
        with self._conn() as c:
            c.execute(
                "INSERT INTO followup_no_answers (lead_id, count, updated_at) VALUES (?, ?, ?) "
                "ON CONFLICT(lead_id) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at",
                (lead_id, nxt, now),
            )
        if self._remote_enabled():
            try:
                res = remote_state.set_followup_no_answer(lead_id, inc=True)
                remote = ((res or {}).get("followupNoAnswer") or {})
                if remote.get("count") is not None:
                    nxt = int(remote["count"])
                    with self._conn() as c:
                        c.execute(
                            "UPDATE followup_no_answers SET count = ?, updated_at = ? WHERE lead_id = ?",
                            (nxt, now, lead_id),
                        )
            except Exception:
                log.exception("push followup no-answer failed")
        with self.lock:
            if self.current and self.current.get("id") == lead_id:
                self.current["followUpNoAnswerCount"] = nxt
            if self.current_card and self.current_card.get("id") == lead_id:
                self.current_card["followUpNoAnswerCount"] = nxt
        return nxt

    def _stamp_local_counts(self, pub: dict | None) -> dict | None:
        """Attach local counters to a public lead or client card."""
        if not pub or not pub.get("id"):
            return pub
        lid = pub["id"]
        pub["noAnswerAttempts"] = self.attempt_count(lid)
        pub["noAnswerLimit"] = getattr(config, "NO_ANSWER_LOST_AFTER", 10)
        pub["followUpNoAnswerCount"] = self.followup_no_answer_count(lid)
        return pub

    def merge_attempts_into_lists(self) -> None:
        """Stamp no-answer and follow-up no-answer counts on public list rows."""
        with self.lock:
            current = self.current
            card = self.current_card
            rows_to_stamp = []
            for name, rows in self.lists.items():
                if name in {"unclaimed", "uploaded"}:
                    continue
                rows_to_stamp.extend(rows)
            if current:
                rows_to_stamp.append(current)
            if card:
                rows_to_stamp.append(card)
        # Counts hit sqlite; do I/O outside the inner field writes after collecting refs.
        for pub in rows_to_stamp:
            self._stamp_local_counts(pub)

    def refresh_unclaimed(self) -> dict:
        """Lightweight poll for New Leads by Angi and Uploaded Leads. Does not touch the other lists."""
        fresh = leadsmod.fetch_unclaimed()
        uploaded_rows: list[dict] | None
        try:
            uploaded_rows = leadsmod.fetch_uploaded()
        except Exception:
            log.exception("uploaded leads poll failed")
            uploaded_rows = None
            keep_uploaded = True
        else:
            keep_uploaded = False
        if uploaded_rows is None and not keep_uploaded:
            uploaded_rows = [lead for lead in fresh if leadsmod.is_uploaded_lead(lead)]
            fresh = [lead for lead in fresh if not leadsmod.is_uploaded_lead(lead)]
        elif uploaded_rows is not None:
            fresh = [lead for lead in fresh if not leadsmod.is_uploaded_lead(lead)]
        pubs = [public_lead(l, list_name="unclaimed") for l in fresh]
        uploaded_pubs = [public_lead(l, list_name="uploaded") for l in (uploaded_rows or [])]
        new_arrivals: list[dict] = []
        with self.lock:
            now_ids = {p["id"] for p in pubs if p.get("id")}
            if self.known_unclaimed:
                fresh_ids = now_ids - set(self.known_unclaimed)
                new_arrivals = [p for p in pubs if p.get("id") in fresh_ids]
            # First poll just seeds the set so we don't alert on everything already there.
            self.known_unclaimed = now_ids
            self.lists["unclaimed"] = pubs
            self.list_counts["unclaimed"] = len(pubs)
            if not keep_uploaded:
                self.lists["uploaded"] = uploaded_pubs
                self.list_counts["uploaded"] = len(uploaded_pubs)
            raw = dict(getattr(self, "_raw_by_id", {}))
            for l in fresh:
                if l.get("id"):
                    raw[l["id"]] = l
            if not keep_uploaded:
                for l in uploaded_rows or []:
                    if l.get("id"):
                        raw[l["id"]] = l
            self._raw_by_id = raw
            if new_arrivals:
                self.new_unclaimed = new_arrivals
        if new_arrivals:
            self._emit("new_leads", self.snapshot())
        else:
            self._emit("queue")
        return {"counts": dict(self.list_counts), "newLeads": len(new_arrivals)}

    def acknowledge_new_leads(self) -> dict:
        with self.lock:
            self.new_unclaimed = []
        self._emit("queue")
        return self.snapshot()

    def _find_public(self, lead_id: str) -> dict | None:
        for rows in self.lists.values():
            for p in rows:
                if p.get("id") == lead_id:
                    return p
        if self.current and self.current.get("id") == lead_id:
            return self.current
        return None

    def _raw(self, lead_id: str | None) -> dict | None:
        if not lead_id:
            return None
        return getattr(self, "_raw_by_id", {}).get(lead_id)

    # ----- start / stop -----

    def start(self, device_id: str) -> dict:
        with self.lock:
            if self.running and self.caller_device_id and self.caller_device_id != device_id:
                # Already running on another device — this one becomes a companion.
                return self.snapshot()
            first = not self.running
            self.running = True
            self.manual_hold = False
            self.last_error = None
            if first:
                self.started_at = datetime.now(timezone.utc).isoformat()
                self.session_id = datetime.now(MT).strftime("%Y%m%d-%H%M%S")
                self.caller_device_id = device_id
        if first:
            try:
                self.refresh_lists()
            except Exception as e:
                log.exception("refresh_lists on start")
                with self.lock:
                    self.last_error = "Could not load the lead lists."
                    self.running = False
                    self.phase = "idle"
                    self.caller_device_id = None
                self._emit("state")
                raise RuntimeError("Could not load the lead lists") from e
            self._ensure_poller()
            with self.lock:
                paused = self.awaiting_status
            if paused:
                # Stay on the just-finished lead until Jared picks a status.
                self._emit("awaiting_status", self.snapshot())
            else:
                self._advance_to_next(initial=True)
        self._emit("state")
        return self.snapshot()

    def stop(self) -> dict:
        """Cancel any pending or queued auto-dial immediately.

        Does not hang up a call already in Quo. If a dialer call is already
        ringing or answered, we keep tracking it so the client card stays up,
        but we will not open the next tel: or start a countdown.
        Incoming / non-dialer calls are never picked up as a reason to advance.
        """
        with self.lock:
            self.running = False
            self.single_call = False
            self.manual_hold = True
            self.countdown_ends_at = None
            self.dial_generation = getattr(self, "dial_generation", 0) + 1
            # If we were only waiting to launch the next call, cancel it.
            if self.phase in {"countdown", "awaiting_tap", "idle", "wrapping"}:
                self.phase = "idle"
                self.detect_deadline = None
            elif self.phase == "dialing" and not self.current_call:
                # confirm-dial happened but Quo has not seen the call yet.
                # Cancel detection so a later unrelated/inbound call is not attached.
                self.phase = "idle"
                self.detect_deadline = None
            # ringing / answered: keep phase so the card stays visible.
            self.caller_device_id = None
            current = self.current
            phase = self.phase
        # Keep the in-call lock if a call is still live so the other PC does not dial them.
        if current and phase not in {"ringing", "answered", "awaiting_status"}:
            self._release_remote_lock(current.get("id"))
        self._emit("stopped", self.snapshot())
        return self.snapshot()

    def cancel_countdown(self) -> dict:
        with self.lock:
            if self.phase == "countdown":
                self.manual_hold = True
                self.countdown_ends_at = None
                self.phase = "idle" if not self.current else "awaiting_tap"
        self._emit("state")
        return self.snapshot()

    def skip(self, reason: str = "skipped") -> dict:
        with self.lock:
            lead = self.current
        if lead:
            self._record_outcome(lead, reason, details={"manual": True})
            self._release_remote_lock(lead.get("id"))
        self._advance_to_next()
        return self.snapshot()

    def mark(self, outcome: str, note: str | None = None) -> dict:
        with self.lock:
            lead = self.current
            call = self.current_call
        if not lead:
            return self.snapshot()
        details = {"manual": True, "note": note}
        if call:
            details.update(quo.classify_outcome(call)[1])
        self._record_outcome(lead, outcome, details=details)
        if outcome and config.NOTION_TOKEN:
            try:
                card = self.current_card or {}
                notion = card.get("notion") if isinstance(card.get("notion"), dict) else {}
                lead_notion = lead.get("notion") if isinstance(lead.get("notion"), dict) else {}
                url = (notion or {}).get("url") or lead.get("notionUrl") or (lead_notion or {}).get("url")
                if url:
                    when = datetime.now(MT).strftime("%b %-d %-I:%M %p MT")
                    leadsmod.append_notion_note(url, f"Dialer {when}: {outcome}" + (f" — {note}" if note else ""))
            except Exception:
                log.exception("Notion note failed")
        # Local outcome only (today's log / Notion). Do not change Apex status
        # and do not auto-advance — Jared still picks Didn't Answer / Follow Up.
        with self.lock:
            self.current_call = None
            if self.phase in {"answered", "ringing", "dialing", "wrapping"}:
                self.awaiting_status = True
                self.phase = "awaiting_status"
                self.countdown_ends_at = None
                self.manual_hold = True
        self._emit("awaiting_status", self.snapshot())
        return self.snapshot()

    def confirm_dialed(self, device_id: str) -> dict:
        """The caller device reports it opened the deep link (or the user tapped Call)."""
        with self.lock:
            if not (self.running or self.single_call) or not self.current:
                # Stop cancels a pending confirm — do not start detection, which
                # could attach a later inbound or leftover outbound call.
                return self.snapshot()
            if self.phase in {"countdown", "awaiting_tap", "idle"}:
                self.phase = "dialing"
            if not self.dial_started_at:
                # A few seconds of slack so a slightly-early Quo record still matches.
                self.dial_started_at = datetime.now(timezone.utc).isoformat()
            self.detect_deadline = time.time() + config.CALL_DETECT_TIMEOUT_SECONDS
            self.manual_hold = False
            lead_now = self.current
            started = self.dial_started_at
        if lead_now:
            lid = lead_now.get("id")
            if lid and not self._acquire_remote_lock(lid, steal=bool(self.single_call)):
                with self.lock:
                    self.last_error = "This lead is already being called on another PC."
                    self.phase = "idle"
                    self.single_call = False
                    self.awaiting_status = False
                self._emit("state")
                return self.snapshot()
            self._note_dialed(lead_now)
            self._remember_recent_dial(lead_now, started)
            # Show this call in Today's Calls immediately; poll/status will
            # replace the placeholder with the real outcome.
            self._ensure_today_outcome(lead_now, action="dialed", allow_placeholder=True)
        self._preload_card_async()
        self._emit("dialing", self.snapshot())
        return self.snapshot()

    # ----- advance / countdown -----

    def _advance_to_next(self, initial: bool = False, immediate: bool = False) -> None:
        with self.lock:
            self.single_call = False
            self.awaiting_status = False
            self.last_status_result = None
            if not self.running:
                self.phase = "idle"
                self.current_call = None
                self.dial_started_at = None
                self.countdown_ends_at = None
                self._emit("state")
                return
            already = self.today_lead_ids()
            nxt = None
            while self.queue:
                cand = self.queue.pop(0)
                cid = (cand or {}).get("id")
                # Never wrap or auto-dial someone already tried today.
                if cid and cid in already:
                    continue
                if (cand or {}).get("autoDialBlocked"):
                    continue
                nxt = cand
                break
            self.current = nxt
            self.current_card = None
            self.current_raw = self._raw((nxt or {}).get("id")) if nxt else None
            self.current_call = None
            self.dial_started_at = None
            self.outcome_pending = None
            self.detect_deadline = None
            if not nxt:
                self.phase = "idle"
                self.running = False
                self.caller_device_id = None
                self.last_error = None
                self._emit("queue_empty", self.snapshot())
                return
            # Live Quo skip check for STOP / already-called, then countdown.
        # After an outcome click we skip the live check and the countdown so the
        # browser can open the next tel: from the same user-gesture click.
        if not immediate:
            self._live_skip_if_needed()
        with self.lock:
            if not self.running or not self.current:
                return
            if immediate:
                self.phase = "awaiting_tap"
                self.countdown_ends_at = None
                self.manual_hold = False
            else:
                self.phase = "countdown"
                # First call gets a short 2s beat so Start feels immediate; later ones get 5s.
                delay = 2 if initial else config.COUNTDOWN_SECONDS
                self.countdown_ends_at = time.time() + delay
                self.manual_hold = False
        self._preload_card_async()
        self._emit("ready_to_dial" if immediate else "countdown", self.snapshot())

    def _live_skip_if_needed(self) -> None:
        with self.lock:
            lead = self.current
            raw = self.current_raw
        if not lead:
            return
        phone = lead.get("e164") or lead.get("phone")
        try:
            messages = quo.list_messages(phone, limit=30) if phone and config.QUO_API_KEY else []
            calls = quo.list_calls(phone, limit=15) if phone and config.QUO_API_KEY else []
        except Exception:
            log.exception("live skip check failed")
            return
        # Hard skips and already-called-today (visible, never silent).
        reason = leadsmod.auto_queue_block_reason(
            raw or lead,
            calls=calls,
            messages=messages,
            already_logged_ids=self.today_lead_ids(),
        )
        if reason:
            log.info("Skipping lead for reason %s", reason)
            label = leadsmod.skip_reason_label(reason)
            self.last_auto_skip = {
                "leadId": (lead or {}).get("id"),
                "name": (lead or {}).get("name"),
                "reason": reason,
                "reasonLabel": label,
                "ts": datetime.now(timezone.utc).isoformat(),
                "auto": True,
            }
            self._record_outcome(lead, "skipped", details={"reason": reason, "auto": True})
            self._emit("auto_skip", self.snapshot())
            # Recurse carefully: pop next without recording another skip loop blowup.
            with self.lock:
                self.current = None
                self.current_card = None
                self.current_raw = None
            # Directly take next; if many are skipped this could take a moment.
            # Bound it by only auto-skipping this one here; the next countdown
            # will check the following lead.
            with self.lock:
                nxt = self.queue.pop(0) if self.queue else None
                self.current = nxt
                self.current_raw = self._raw((nxt or {}).get("id")) if nxt else None
                if not nxt:
                    self.running = False
                    self.phase = "idle"
                    self.caller_device_id = None
                    self._emit("queue_empty", self.snapshot())

    def _countdown_due(self) -> bool:
        with self.lock:
            if not self.running or self.phase != "countdown" or self.manual_hold or self.awaiting_status:
                return False
            return bool(self.countdown_ends_at and time.time() >= self.countdown_ends_at)

    def fire_countdown_if_due(self) -> None:
        if not self._countdown_due():
            return
        with self.lock:
            # Move to awaiting_tap so the caller device opens the link.
            # The device will POST /api/confirm-dial when it does (or when
            # the user taps Call on iOS). We also advertise the URL in state
            # so a well-behaved client can auto-open.
            self.phase = "awaiting_tap"
            self.countdown_ends_at = None
        self._emit("ready_to_dial", self.snapshot())

    # ----- card preload -----

    def _preload_card_async(self) -> None:
        t = threading.Thread(target=self._preload_card, name="preload-card", daemon=True)
        t.start()

    def _cached_card(self, lead_id: str | None, *, ttl: float = 120.0) -> dict | None:
        if not lead_id:
            return None
        entry = (getattr(self, "_card_cache", None) or {}).get(lead_id)
        if not entry:
            return None
        age = time.time() - float(entry.get("at") or 0)
        if age > ttl:
            return None
        return entry.get("card")

    def _store_card_cache(self, lead_id: str | None, card: dict | None) -> None:
        if not lead_id or not card:
            return
        cache = getattr(self, "_card_cache", None)
        if cache is None:
            self._card_cache = {}
            cache = self._card_cache
        cache[lead_id] = {"at": time.time(), "card": card}
        # Bound the cache so a long day of calling cannot grow forever.
        if len(cache) > 80:
            oldest = sorted(cache.items(), key=lambda kv: kv[1].get("at") or 0)
            for k, _ in oldest[: len(cache) - 80]:
                cache.pop(k, None)

    def _preload_card(self) -> None:
        with self.lock:
            lead = self.current
            raw = self.current_raw
            lead_id = (lead or {}).get("id")
        if not lead:
            return
        # Don't fetch or emit phone/address/project details for unclaimed New Leads.
        if lead.get("listName") in {"unclaimed", "uploaded"} or ((raw or {}).get("stage") == "unclaimed") or (lead.get("stage") == "unclaimed"):
            with self.lock:
                if self.current and self.current.get("id") == lead.get("id"):
                    self.current_card = None
            self._emit("card", self.snapshot())
            return
        # Serve a fresh-enough cached card immediately so the popup and
        # in-page info appear without waiting on Quo / Apex.
        cached = self._cached_card(lead_id)
        if cached:
            with self.lock:
                if self.current and self.current.get("id") == lead.get("id"):
                    self.current_card = cached
            self._emit("card", self.snapshot())
            # If the cache is young, skip a refetch this turn.
            entry = (getattr(self, "_card_cache", {}) or {}).get(lead_id) or {}
            if time.time() - float(entry.get("at") or 0) < 45:
                return
        detail = None
        try:
            if lead_id:
                detail = leadsmod.fetch_lead_detail(lead_id)
        except Exception:
            log.exception("lead detail failed")
        phone = lead.get("e164") or lead.get("phone") or (raw or {}).get("phone")
        messages, calls = [], []
        try:
            if phone and config.QUO_API_KEY:
                messages = quo.list_messages(phone, limit=10)
                calls = quo.list_calls(phone, limit=10, include="summary,voicemail")
        except Exception:
            log.exception("quo history failed")
        notion = (raw or {}).get("notion") or (lead.get("notion") if isinstance(lead.get("notion"), dict) else None)
        if not notion and phone and config.NOTION_TOKEN:
            try:
                m = leadsmod.fetch_notion_by_phones([phone])
                notion = m.get(leadsmod.last10(phone) or "")
            except Exception:
                log.exception("notion card enrich failed")
        card = leadsmod.build_client_card(
            raw or lead,
            detail=detail,
            notion=notion,
            messages=messages,
            calls=calls,
        )
        self._stamp_local_counts(card)
        self._store_card_cache(lead_id, card)
        with self.lock:
            # Only apply if we're still on the same lead.
            if self.current and self.current.get("id") == lead.get("id"):
                self.current_card = card
                # Also fold useful fields onto current for the small header.
                self.current = {**self.current, **public_lead({**lead, **({} if not notion else {"notion": notion})})}
                self._stamp_local_counts(self.current)
                if card.get("angiNotes"):
                    self.current["angiNotes"] = card["angiNotes"]
        self._emit("card", self.snapshot())

    def _ensure_poller(self) -> None:
        if self._poll_thread and self._poll_thread.is_alive():
            return
        self._stop_poll.clear()
        self._poll_thread = threading.Thread(target=self._poll_loop, name="dialer-poll", daemon=True)
        self._poll_thread.start()

    def _poll_loop(self) -> None:
        while not self._stop_poll.wait(config.POLL_SECONDS):
            try:
                self.fire_countdown_if_due()
                self._poll_current_call()
                self._poll_recent_dials()
                self._poll_inbound_calls()
                interval = getattr(config, "NEW_LEADS_POLL_SECONDS", 20)
                if time.time() - self._last_unclaimed_poll >= interval:
                    self._last_unclaimed_poll = time.time()
                    self.refresh_unclaimed()
                list_every = float(getattr(config, "LIST_REFRESH_SECONDS", 25) or 25)
                if time.time() - getattr(self, "_last_list_refresh", 0) >= list_every:
                    self._last_list_refresh = time.time()
                    try:
                        self.refresh_lists(emit_new=True)
                    except Exception:
                        log.exception("periodic list refresh")
                if time.time() - self._last_daily_check >= 60:
                    self._last_daily_check = time.time()
                    self._daily_move_async()
            except Exception:
                log.exception("poll loop error")

    def _daily_move_async(self) -> None:
        """If the dialer is left open overnight, still move today's follow-ups at 8:30."""
        if self.kv_get(CALLS_TODAY_LAST_RUN_KV) == datetime.now(MT).date().isoformat():
            return

        def _go() -> None:
            try:
                self.maybe_daily_move(source="auto")
            except Exception:
                log.exception("daily calls-for-today move")

        threading.Thread(target=_go, name="calls-today-move", daemon=True).start()

    def _poll_current_call(self) -> None:
        with self.lock:
            phase = self.phase
            lead = self.current
            since = self.dial_started_at
            running = self.running
            deadline = self.detect_deadline
        # Also poll during awaiting_tap: the client may have opened tel: from
        # the outcome-click gesture before confirm-dial arrives. We still need
        # to attach the call and show the client card.
        # Also poll during awaiting_status so a new live outbound (started from
        # Quo while the status overlay was still up) can attach and unblock the UI.
        if phase not in {"dialing", "ringing", "answered", "awaiting_tap", "awaiting_status"} or not lead:
            return
        if not config.QUO_API_KEY:
            return
        phone = lead.get("e164") or lead.get("phone")
        # Slack: 20s before dial_started so clock skew / slow deep-link open still matches.
        # If we have not yet confirmed the dial (awaiting_tap), use a short recent window
        # so we still attach THIS launch and never a call from earlier today.
        since_slack = None
        if since:
            try:
                started = datetime.fromisoformat(since.replace("Z", "+00:00"))
                since_slack = datetime.fromtimestamp(started.timestamp() - 20, tz=timezone.utc).isoformat()
            except ValueError:
                since_slack = since
        elif phase == "awaiting_tap":
            since_slack = datetime.now(timezone.utc).timestamp()
            since_slack = datetime.fromtimestamp(since_slack - 45, tz=timezone.utc).isoformat()
        elif phase == "awaiting_status":
            # Short window: only a call started after the overlay appeared.
            since_slack = datetime.fromtimestamp(time.time() - 180, tz=timezone.utc).isoformat()
        try:
            call = quo.latest_outbound_to(phone, since_iso=since_slack)
        except Exception:
            log.exception("poll calls failed")
            return
        if call:
            # Never attach an inbound or a call to a different number.
            if not self._is_our_outbound(call, lead, since_slack):
                return
            # After-call overlay: ignore completed leftovers; only a still-live call.
            if phase == "awaiting_status" and quo.is_terminal(call):
                return
            self.on_call_update(call, source="poll")
            return
        if deadline and time.time() > deadline and phase == "dialing":
            with self.lock:
                if self.phase == "dialing" and not self.current_call:
                    self.last_error = "Couldn't detect this call in Quo. Mark the outcome yourself, or tap Call again."
            self._emit("detect_timeout", self.snapshot())

    def on_webhook(self, event: dict) -> None:
        ev_type = event.get("type") or ""
        with self.lock:
            lead = self.current
            phone = (lead or {}).get("e164")
        participant = e164(event.get("participant")) if event.get("participant") else None
        # If we can match to the current lead, great. If not, and it's an
        # outbound call while we're dialing, still try an API fetch by id isn't
        # always available — fall through to a poll.
        ev_dir = (event.get("direction") or "").lower()
        if ev_dir in {"incoming", "inbound"}:
            call = {
                "id": event.get("callId") or event.get("id"),
                "direction": "incoming",
                "status": _status_from_event(ev_type, event),
                "answeredAt": event.get("answeredAt"),
                "createdAt": event.get("createdAt"),
                "completedAt": event.get("completedAt"),
                "duration": event.get("duration"),
                "phoneNumberId": event.get("phoneNumberId") or getattr(config, "QUO_PHONE_NUMBER_ID", None),
                "participants": event.get("participants") or (
                    [{"phoneNumber": participant}, {"phoneNumber": getattr(config, "QUO_FROM_NUMBER", None)}]
                    if participant else None
                ),
                "from": event.get("from") or event.get("participant") or participant,
            }
            self._handle_inbound(call, source=f"webhook:{ev_type}")
            return
        if participant and phone and participant != phone:
            # Not the current lead (maybe a leftover inbound). Ignore for auto-advance.
            return
        if ev_type in {"call.ringing", "call.answered", "call.completed", "call.missed", "call.voicemail.completed"}:
            # Fetch the full call if possible, else synthesize from the event.
            call = None
            if lead and phone:
                try:
                    call = quo.latest_outbound_to(phone, since_iso=self.dial_started_at)
                except Exception:
                    log.exception("webhook follow-up fetch failed")
            if not call:
                call = {
                    "id": event.get("callId"),
                    "direction": event.get("direction") or "outgoing",
                    "status": _status_from_event(ev_type, event),
                    "answeredAt": event.get("answeredAt"),
                    "createdAt": event.get("createdAt"),
                    "completedAt": event.get("completedAt"),
                    "duration": event.get("duration"),
                    "phoneNumberId": event.get("phoneNumberId"),
                }
            self.on_call_update(call, source=f"webhook:{ev_type}")

    def _public_inbound_popup(self) -> dict | None:
        p = getattr(self, "inbound_popup", None)
        if not p or p.get("dismissed"):
            return None
        cid = str(p.get("callId") or "")
        if cid and self._inbound_was_dismissed(cid):
            return None
        lead = p.get("lead")
        return {
            "callId": p.get("callId"),
            "call": _public_call(p.get("call")),
            "lead": lead,
            "card": p.get("card"),
            "unknown": bool(p.get("unknown")),
            "phone": p.get("phone"),
            "answered": bool(p.get("answered")),
            "name": (lead or {}).get("name") if lead else "Unknown caller",
        }

    def dismiss_inbound(self, call_id: str | None = None) -> dict:
        """Close the incoming-call card. Same call id will not pop again."""
        with self.lock:
            p = self.inbound_popup
            cid = str(call_id or (p or {}).get("callId") or "").strip()
        if cid:
            self._remember_inbound_dismissed(cid)
        with self.lock:
            p = self.inbound_popup
            if p and (not cid or str(p.get("callId") or "") == cid):
                self.inbound_popup = {**p, "dismissed": True}
        self._emit("inbound", self.snapshot())
        return self.snapshot()

    def _find_lead_by_phone(self, phone: str | None) -> tuple[dict | None, dict | None]:
        """Return (public lead, raw) matching this phone, or (None, None)."""
        want = leadsmod.last10(phone)
        if not want:
            return None, None

        def _search() -> tuple[dict | None, dict | None]:
            with self.lock:
                raw_map = dict(getattr(self, "_raw_by_id", {}) or {})
                for lid, raw in raw_map.items():
                    if leadsmod.last10((raw or {}).get("phone")) == want:
                        return (self._find_public(lid) or public_lead(raw)), raw
                for rows in (self.lists or {}).values():
                    for pub in rows or []:
                        if leadsmod.last10(pub.get("e164") or pub.get("phone")) == want:
                            return pub, self._raw(pub.get("id"))
                cur = self.current
                if cur and leadsmod.last10(cur.get("e164") or cur.get("phone")) == want:
                    return cur, self.current_raw
            return None, None

        pub, raw = _search()
        if pub:
            return pub, raw
        # Do not refetch the whole Apex pipeline on every 2s poll for an
        # unknown caller. Only fetch when lists are still empty (boot race),
        # and at most once per phone.
        with self.lock:
            has_lists = any(self.lists.get(k) for k in DIAL_LIST_NAMES)
            tried = set(getattr(self, "_inbound_lookup_tried", set()) or set())
        if has_lists or want in tried:
            return None, None
        with self.lock:
            tried = set(getattr(self, "_inbound_lookup_tried", set()) or set())
            tried.add(want)
            self._inbound_lookup_tried = tried
        try:
            pipe = leadsmod.fetch_pipeline()
        except Exception:
            log.exception("inbound lead lookup failed")
            return None, None
        for key in ("no_answer", "follow_ups", "active", "unclaimed", "uploaded"):
            for raw in pipe.get(key) or []:
                if leadsmod.last10((raw or {}).get("phone")) == want:
                    pub = public_lead(raw, list_name=key)
                    with self.lock:
                        m = dict(getattr(self, "_raw_by_id", {}) or {})
                        if raw.get("id"):
                            m[raw["id"]] = raw
                            self._raw_by_id = m
                    return pub, raw
        return None, None

    def _poll_inbound_calls(self) -> None:
        """Watch Jared's Quo line for incoming calls, even when auto-dial is stopped."""
        if not config.QUO_API_KEY:
            return
        since = datetime.now(timezone.utc) - timedelta(minutes=20)
        try:
            rows = quo.recent_inbound(since_iso=since.isoformat(), limit=15)
        except Exception:
            log.exception("inbound poll failed")
            return
        for call in rows or []:
            try:
                self._handle_inbound(call, source="poll")
            except Exception:
                log.exception("inbound handle failed")

    def _record_inbound_today(self, lead: dict | None, call: dict, caller: str | None) -> None:
        """Write or update Today's Calls for an incoming call. Does not count as a dial."""
        call_id = (call or {}).get("id") or (call or {}).get("callId")
        if not call_id:
            return
        now = datetime.now(timezone.utc)
        day = now.astimezone(MT).date().isoformat()
        duration = call.get("duration")
        name = (lead or {}).get("name") or (lead or {}).get("customerName") or "Unknown caller"
        phone = (lead or {}).get("e164") or (lead or {}).get("phone") or caller
        lid = (lead or {}).get("id")
        details = {
            "direction": "incoming",
            "source": "inbound",
            "status": call.get("status"),
            "answeredAt": call.get("answeredAt"),
            "completedAt": call.get("completedAt"),
            "callId": call_id,
        }
        with self._conn() as c:
            existing = c.execute(
                "SELECT id FROM outcomes WHERE day = ? AND call_id = ? ORDER BY id DESC LIMIT 1",
                (day, call_id),
            ).fetchone()
            if existing:
                c.execute(
                    "UPDATE outcomes SET name = ?, phone = ?, outcome = 'incoming', "
                    "duration = COALESCE(?, duration), details_json = ? WHERE id = ?",
                    (name, phone, duration, json.dumps(details, default=str)[:4000], existing["id"]),
                )
            else:
                c.execute(
                    "INSERT INTO outcomes (ts, day, lead_id, name, phone, outcome, duration, call_id, details_json, session_id) "
                    "VALUES (?, ?, ?, ?, ?, 'incoming', ?, ?, ?, ?)",
                    (
                        now.isoformat(),
                        day,
                        lid,
                        name,
                        phone,
                        duration,
                        call_id,
                        json.dumps(details, default=str)[:4000],
                        self.session_id,
                    ),
                )
        # Do NOT _note_dialed — incoming must not block the auto-queue.
        self._emit("log", self.snapshot())

    def _inbound_is_stale_completed(self, call: dict, merged: dict | None = None) -> bool:
        """True for a finished inbound that should not pop a new card after restart."""
        src = merged or call or {}
        status = str(src.get("status") or "").lower()
        active = status in {"ringing", "in-progress", "queued", "initiated", "ringing-in", "answered"}
        if active and not src.get("completedAt"):
            return False
        completedish = status in {
            "completed", "canceled", "cancelled", "busy", "failed",
            "no-answer", "no_answer", "missed", "voicemail",
        } or bool(src.get("completedAt"))
        if not completedish:
            return False
        ended_raw = src.get("completedAt") or src.get("answeredAt") or src.get("createdAt") or src.get("startedAt")
        if not ended_raw:
            return True
        try:
            ended = datetime.fromisoformat(str(ended_raw).replace("Z", "+00:00"))
            if ended.tzinfo is None:
                ended = ended.replace(tzinfo=timezone.utc)
            age = (datetime.now(timezone.utc) - ended.astimezone(timezone.utc)).total_seconds()
            return age > 120
        except Exception:
            return True

    def _handle_inbound(self, call: dict, source: str = "") -> None:
        """Pop a client card for an incoming Quo call, without touching the dial queue."""
        if not call:
            return
        direction = (call.get("direction") or "").lower()
        if direction not in {"incoming", "inbound"}:
            return
        pid = call.get("phoneNumberId")
        if pid and config.QUO_PHONE_NUMBER_ID and pid != config.QUO_PHONE_NUMBER_ID:
            return
        call_id = str(call.get("id") or call.get("callId") or "").strip()
        if not call_id:
            return
        caller = quo.inbound_caller(call)
        answered = bool(
            quo.is_answered(call)
            or call.get("answeredAt")
            or (call.get("status") or "").lower() in {"in-progress", "completed", "answered"}
        )
        with self.lock:
            seen = dict(getattr(self, "_inbound_seen", {}) or {})
            prev = dict(seen.get(call_id) or {})
            if prev.get("dismissed"):
                # Still refresh today's log duration, but do not re-pop.
                already_dismissed = True
            else:
                already_dismissed = False
            merged = _merge_call(prev.get("call"), call)
            seen[call_id] = {**prev, "call": merged, "caller": caller or prev.get("caller")}
            self._inbound_seen = seen
            first = not prev

        lead, raw = (None, None)
        if caller:
            lead, raw = self._find_lead_by_phone(caller)
        unknown = lead is None
        # Record today's calls once (upsert by call id only).
        try:
            self._record_inbound_today(lead, merged, caller)
        except Exception:
            log.exception("inbound today log failed")

        if already_dismissed or self._inbound_was_dismissed(call_id):
            return

        # After a restart, the 20-minute poll window would otherwise re-pop a
        # completed call the operator already (or never could) close. Only pop
        # a first-seen completed call if it ended recently.
        if first and self._inbound_is_stale_completed(call, merged):
            return

        # Build / update the popup. First sighting pops; later polls just refresh.
        card = None
        if lead and not first:
            with self.lock:
                cur = self.inbound_popup or {}
                if cur.get("callId") == call_id:
                    card = cur.get("card")
        popup = {
            "callId": call_id,
            "call": merged,
            "lead": lead,
            "card": card,
            "unknown": unknown,
            "phone": (lead or {}).get("e164") or (lead or {}).get("phone") or caller,
            "answered": answered,
            "dismissed": False,
            "source": source,
        }
        emit = first
        with self.lock:
            # Recheck: dismiss may have landed after this handle started.
            if self._inbound_was_dismissed(call_id):
                existing = self.inbound_popup
                if existing and str(existing.get("callId") or "") == call_id:
                    self.inbound_popup = {**existing, "dismissed": True}
                return
            existing = self.inbound_popup
            # A newer incoming call replaces an older dismissed or completed one.
            if existing and str(existing.get("callId") or "") != call_id and not existing.get("dismissed"):
                # Keep the current popup unless the new one is a fresh call.
                if not first:
                    pass
                else:
                    self.inbound_popup = popup
                    emit = True
            else:
                if existing and str(existing.get("callId") or "") == call_id:
                    if existing.get("dismissed"):
                        return
                    popup["card"] = existing.get("card") or card
                    popup["lead"] = existing.get("lead") or lead
                    if existing.get("answered") != answered:
                        emit = True
                self.inbound_popup = popup
                if first:
                    emit = True
        should_load = False
        if lead:
            with self.lock:
                loading = set(getattr(self, "_inbound_loading", set()) or set())
                have = ((self.inbound_popup or {}).get("card") if (self.inbound_popup or {}).get("callId") == call_id else None)
                if call_id not in loading and not have:
                    loading.add(call_id)
                    self._inbound_loading = loading
                    should_load = True
        if should_load:
            self._preload_inbound_card_async(call_id, lead, raw)
        if emit:
            self._emit("inbound", self.snapshot())

    def _preload_inbound_card_async(self, call_id: str, lead: dict, raw: dict | None) -> None:
        def _go() -> None:
            try:
                detail = None
                lid = (lead or {}).get("id") or (raw or {}).get("id")
                try:
                    if lid:
                        detail = leadsmod.fetch_lead_detail(lid)
                except Exception:
                    log.exception("inbound lead detail failed")
                phone = (lead or {}).get("e164") or (lead or {}).get("phone") or (raw or {}).get("phone")
                messages, calls = [], []
                try:
                    if phone and config.QUO_API_KEY:
                        messages = quo.list_messages(phone, limit=10)
                        calls = quo.list_calls(phone, limit=10, include="summary,voicemail")
                except Exception:
                    log.exception("inbound quo history failed")
                notion = (raw or {}).get("notion") if isinstance((raw or {}).get("notion"), dict) else None
                if not notion and phone and config.NOTION_TOKEN:
                    try:
                        m = leadsmod.fetch_notion_by_phones([phone])
                        notion = m.get(leadsmod.last10(phone) or "")
                    except Exception:
                        log.exception("inbound notion enrich failed")
                card = leadsmod.build_client_card(
                    raw or lead,
                    detail=detail,
                    notion=notion,
                    messages=messages,
                    calls=calls,
                )
                self._stamp_local_counts(card)
                with self.lock:
                    p = self.inbound_popup
                    if p and str(p.get("callId") or "") == call_id and not p.get("dismissed") and not self._inbound_was_dismissed(call_id):
                        p["card"] = card
                        if not p.get("lead"):
                            p["lead"] = lead
                self._emit("inbound", self.snapshot())
            except Exception:
                log.exception("inbound card preload failed")
            finally:
                with self.lock:
                    loading = set(getattr(self, "_inbound_loading", set()) or set())
                    loading.discard(call_id)
                    self._inbound_loading = loading

        threading.Thread(target=_go, name="inbound-card", daemon=True).start()

    def _is_our_outbound(self, call: dict, lead: dict | None, since_iso: str | None = None) -> bool:
        """True only for an outbound Quo call to the current lead, started for this dial."""
        if not call or not lead:
            return False
        direction = (call.get("direction") or "").lower()
        if direction in {"incoming", "inbound"}:
            return False
        if direction and direction not in {"outgoing", "outbound"}:
            return False
        phone = lead.get("e164") or lead.get("phone")
        target = e164(phone) if phone else None
        if not target:
            return False
        if not quo._call_involves(call, target):
            return False
        created = call.get("createdAt") or ""
        if since_iso and created and created < since_iso:
            return False
        return True

    def on_call_update(self, call: dict, source: str = "") -> None:
        if not call:
            return
        direction = (call.get("direction") or "").lower()
        if direction in {"incoming", "inbound"}:
            # Never treat an incoming call as the auto-dial current lead,
            # and never count it as an attempt. Do pop the client card.
            self._handle_inbound(call, source=source)
            return
        became_answered = False
        became_terminal = False
        outcome = None
        details = {}
        with self.lock:
            lead_now = self.current
            since = self.dial_started_at
            if not self._is_our_outbound(call, lead_now, None):
                return
            # If Stop already cancelled a pending launch, ignore leftover events
            # unless we are already tracking this exact call (card must stay up).
            if self.phase not in {"dialing", "ringing", "answered", "awaiting_tap", "awaiting_status"}:
                # Might be a late completed event after we already recorded.
                if self.phase in {"countdown", "idle", "wrapping"}:
                    return
            prev = self.current_call
            # Stale after-call overlay: only a new LIVE outbound should take over.
            if self.phase == "awaiting_status" and quo.is_terminal(call):
                if not prev or (prev.get("id") or prev.get("callId")) != (call.get("id") or call.get("callId")):
                    return
            self.current_call = _merge_call(prev, call)
            call = self.current_call
            was_answered = self.phase == "answered"
            if quo.is_answered(call) and self.phase in {"dialing", "ringing", "awaiting_tap", "awaiting_status"}:
                self.phase = "answered"
                self.awaiting_status = False
                self.last_error = None
                became_answered = not was_answered
            elif (call.get("status") or "").lower() in {"ringing", "initiated", "queued"} and self.phase in {"dialing", "awaiting_tap", "awaiting_status"}:
                self.phase = "ringing"
                self.awaiting_status = False
                self.last_error = None
            if quo.is_terminal(call):
                outcome, details = quo.classify_outcome(call)
                # If we already recorded this call id, don't do it again.
                became_terminal = True
                self.phase = "wrapping"

        if became_answered:
            # Make sure the card is ready, then broadcast the popup.
            if not self.current_card:
                self._preload_card()
            self._emit("answered", self.snapshot())
            return  # wait for the call to end; do not advance

        if became_terminal and outcome:
            with self.lock:
                lead = self.current
                already = False
                # Prevent double-record from webhook + poll.
                last_id = (self.outcome_pending or {}).get("callId")
                if last_id and last_id == (call or {}).get("id"):
                    already = True
                else:
                    self.outcome_pending = {"callId": (call or {}).get("id"), "outcome": outcome}
            if not already and lead:
                details = {**details, "source": source}
                self._record_outcome(lead, outcome, details=details, call=call)
                self._maybe_notion_note(lead, outcome, details)
            # Pause here: Jared picks Didn't Answer, Follow Up, or Skip before
            # the auto-dial countdown starts again (or after a single call).
            time.sleep(0.3)
            with self.lock:
                self.current_call = None
                self.single_call = False
                self.awaiting_status = True
                self.phase = "awaiting_status"
                self.countdown_ends_at = None
                self.manual_hold = True
            self._emit("awaiting_status", self.snapshot())
            return

        self._emit("call", self.snapshot())

    def _maybe_notion_note(self, lead: dict, outcome: str, details: dict) -> None:
        if not config.NOTION_TOKEN:
            return
        url = None
        card = self.current_card or {}
        notion = card.get("notion") or {}
        url = notion.get("url") or lead.get("notionUrl")
        if not url:
            return

        def _go():
            try:
                when = datetime.now(MT).strftime("%b %-d %-I:%M %p MT")
                dur = details.get("duration")
                dur_s = f", {dur}s" if isinstance(dur, (int, float)) else ""
                leadsmod.append_notion_note(url, f"Dialer {when}: {outcome}{dur_s}. Status left unchanged.")
            except Exception:
                log.exception("Notion auto-note failed")

        threading.Thread(target=_go, name="notion-note", daemon=True).start()

    def _note_dialed(self, lead: dict | None) -> None:
        """Remember this lead was dialed today so the auto-queue will not wrap to them."""
        lid = (lead or {}).get("id")
        if not lid:
            return
        day = datetime.now(MT).date().isoformat()
        if getattr(self, "_dialed_day", None) != day:
            self._dialed_day = day
            self.dialed_ids = set()
        self.dialed_ids.add(lid)

    def _remember_recent_dial(self, lead: dict | None, started: str | None) -> None:
        if not lead or not lead.get("id"):
            return
        lid = lead["id"]
        recents = list(getattr(self, "recent_dials", []) or [])
        recents = [r for r in recents if r.get("id") != lid]
        recents.append({
            "id": lid,
            "lead": dict(lead),
            "phone": lead.get("e164") or lead.get("phone"),
            "started": started or datetime.now(timezone.utc).isoformat(),
            "recorded": False,
        })
        self.recent_dials = recents[-12:]

    def _status_action_outcome(self, action: str) -> str:
        a = (action or "").strip().lower().replace(" ", "_")
        return {
            "no_answer": "no-answer",
            "no-answer": "no-answer",
            "didnt_answer": "no-answer",
            "voicemail": "voicemail",
            "follow_up": "follow_up",
            "follow-up": "follow_up",
            "follow_up_no_answer": "fu_no_answer",
            "fu_no_answer": "fu_no_answer",
            "followup_no_answer": "fu_no_answer",
            "sold": "sold",
            "lost": "lost",
            "skipped": "skipped",
            "dialed": "dialed",
            "calling": "dialed",
        }.get(a, a or "dialed")

    def _today_outcome_row(self, lead_id: str | None, call_id: str | None = None) -> dict | None:
        if not lead_id and not call_id:
            return None
        day = datetime.now(MT).date().isoformat()
        with self._conn() as c:
            if call_id:
                row = c.execute(
                    "SELECT id, outcome, call_id, lead_id FROM outcomes WHERE day = ? AND call_id = ? ORDER BY id DESC LIMIT 1",
                    (day, call_id),
                ).fetchone()
                if row:
                    return dict(row)
            if lead_id:
                row = c.execute(
                    "SELECT id, outcome, call_id, lead_id FROM outcomes WHERE day = ? AND lead_id = ? ORDER BY id DESC LIMIT 1",
                    (day, lead_id),
                ).fetchone()
                if row:
                    return dict(row)
        return None

    def _ensure_today_outcome(
        self,
        lead: dict | None,
        *,
        action: str | None = None,
        call: dict | None = None,
        allow_placeholder: bool = False,
    ) -> None:
        """Make sure Today's Calls has a row for this dial, immediately.

        Prefer an already-recorded Quo outcome. If the poller missed the call
        (common when the next tel: opens before detection finishes), write the
        status Jared just picked, or a 'dialed' placeholder at confirm time.
        """
        if not lead or not lead.get("id"):
            return
        self._note_dialed(lead)
        outcome = self._status_action_outcome(action or "dialed")
        placeholder = outcome in {"dialed", "calling"}
        if placeholder and not allow_placeholder:
            return
        existing = self._today_outcome_row(lead.get("id"), (call or {}).get("id"))
        real = {"answered", "no-answer", "no_answer", "voicemail", "follow_up", "fu_no_answer", "sold", "lost", "missed", "failed", "skipped"}
        if existing and existing.get("outcome") in real:
            # Already have a real outcome — do not downgrade to a placeholder
            # or overwrite answered with the status-button name.
            return
        if placeholder and existing and existing.get("outcome") in {"dialed", "calling"}:
            return
        details = {"source": "status" if not placeholder else "confirm", "action": action}
        if call:
            details.update({k: call.get(k) for k in ("id", "status", "duration", "answeredAt", "completedAt") if call.get(k) is not None})
            if call.get("id"):
                details["callId"] = call.get("id")
        self._record_outcome(lead, outcome, details=details, call=call)

    def _poll_recent_dials(self) -> None:
        """Attach a completed Quo call even after Start Dialer has moved on.

        Without this, a short call that ends during set-status / advance is
        never written to Today's Calls, and the lead can be re-queued.
        """
        recents = list(getattr(self, "recent_dials", []) or [])
        if not recents or not config.QUO_API_KEY:
            return
        current_id = (self.current or {}).get("id")
        current_phase = self.phase
        changed = False
        for entry in recents:
            if entry.get("recorded"):
                continue
            # Current-lead live phases are handled by _poll_current_call.
            if entry.get("id") == current_id and current_phase in {"dialing", "ringing", "answered", "awaiting_tap"}:
                continue
            phone = entry.get("phone")
            if not phone:
                continue
            since = entry.get("started")
            since_slack = since
            if since:
                try:
                    started = datetime.fromisoformat(str(since).replace("Z", "+00:00"))
                    since_slack = datetime.fromtimestamp(started.timestamp() - 45, tz=timezone.utc).isoformat()
                except ValueError:
                    since_slack = since
            try:
                call = quo.latest_outbound_to(phone, since_iso=since_slack)
            except Exception:
                log.exception("recent-dial poll failed")
                continue
            if not call or not quo.is_terminal(call):
                continue
            if not self._is_our_outbound(call, entry.get("lead") or {}, since_slack):
                continue
            outcome, details = quo.classify_outcome(call)
            if not outcome:
                continue
            details = {**details, "source": "poll_recent"}
            self._record_outcome(entry.get("lead") or {}, outcome, details=details, call=call)
            entry["recorded"] = True
            changed = True
        if changed:
            self.recent_dials = recents

    def _record_outcome(self, lead: dict, outcome: str, details: dict | None = None, call: dict | None = None) -> None:
        now = datetime.now(timezone.utc)
        day = now.astimezone(MT).date().isoformat()
        duration = (details or {}).get("duration") if details else None
        if duration is None and call:
            duration = call.get("duration")
        call_id = (details or {}).get("callId") or (call or {}).get("id")
        lid = (lead or {}).get("id")
        placeholders = {"dialed", "calling"}
        real = {"answered", "no-answer", "no_answer", "voicemail", "follow_up", "fu_no_answer", "sold", "lost", "missed", "failed", "skipped"}
        with self._conn() as c:
            existing = None
            if call_id:
                existing = c.execute(
                    "SELECT id, outcome FROM outcomes WHERE day = ? AND call_id = ? ORDER BY id DESC LIMIT 1",
                    (day, call_id),
                ).fetchone()
            if existing is None and lid:
                existing = c.execute(
                    "SELECT id, outcome FROM outcomes WHERE day = ? AND lead_id = ? ORDER BY id DESC LIMIT 1",
                    (day, lid),
                ).fetchone()
            if existing and outcome in placeholders and (existing["outcome"] or "") in real | placeholders:
                # Do not replace a real (or existing placeholder) row with another placeholder.
                pass
            elif existing and (existing["outcome"] or "") in real and outcome in placeholders:
                pass
            elif existing:
                c.execute(
                    "UPDATE outcomes SET ts = ?, name = ?, phone = ?, outcome = ?, duration = COALESCE(?, duration), "
                    "call_id = COALESCE(?, call_id), details_json = ?, session_id = COALESCE(?, session_id) WHERE id = ?",
                    (
                        now.isoformat(),
                        lead.get("name") or lead.get("customerName") or "",
                        lead.get("e164") or lead.get("phone"),
                        outcome,
                        duration,
                        call_id,
                        json.dumps(details or {}, default=str)[:4000],
                        self.session_id,
                        existing["id"],
                    ),
                )
            else:
                c.execute(
                    "INSERT INTO outcomes (ts, day, lead_id, name, phone, outcome, duration, call_id, details_json, session_id) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        now.isoformat(),
                        day,
                        lid,
                        lead.get("name") or lead.get("customerName"),
                        lead.get("e164") or lead.get("phone"),
                        outcome,
                        duration,
                        call_id,
                        json.dumps(details or {}, default=str)[:4000],
                        self.session_id,
                    ),
                )
        self._note_dialed(lead)
        # Mark matching recent-dial entries as recorded when we have a real outcome.
        if outcome not in placeholders:
            for entry in getattr(self, "recent_dials", []) or []:
                if entry.get("id") == lid or (call_id and (entry.get("lead") or {}).get("id") == lid):
                    entry["recorded"] = True
        self._push_outcome_row({
            "ts": now.isoformat(),
            "day": day,
            "lead_id": lid,
            "name": lead.get("name") or lead.get("customerName"),
            "phone": lead.get("e164") or lead.get("phone"),
            "outcome": outcome,
            "duration": duration,
            "call_id": call_id,
            "details": details or {},
            "session_id": self.session_id or self.machine_session_id,
        })
        self._emit("log", self.snapshot())

    def shutdown(self) -> None:
        self._stop_poll.set()


def _public_call(call: dict | None) -> dict | None:
    if not call:
        return None
    return {
        "id": call.get("id"),
        "status": call.get("status"),
        "direction": call.get("direction"),
        "answeredAt": call.get("answeredAt"),
        "completedAt": call.get("completedAt"),
        "duration": call.get("duration"),
        "hasVoicemail": bool(call.get("voicemail")),
    }


def _merge_call(prev: dict | None, new: dict) -> dict:
    out = dict(prev or {})
    for k, v in (new or {}).items():
        if v is not None:
            out[k] = v
    return out


def _status_from_event(ev_type: str, event: dict) -> str:
    if event.get("status"):
        return event["status"]
    return {
        "call.ringing": "ringing",
        "call.answered": "in-progress",
        "call.completed": "completed",
        "call.missed": "missed",
        "call.voicemail.completed": "completed",
    }.get(ev_type, ev_type)
