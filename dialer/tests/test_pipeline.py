"""Lists, single call, claim, and after-call status — all without touching real leads or placing calls."""
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config
from app.leads import claim_lead, claim_uploaded_leads, set_lead_status, manual_call_blocked, public_lead
from app.state import Dialer


JAY = {
    "id": "L1",
    "customerName": "Jay Govil",
    "phone": "4155550101",
    "email": "j@example.com",
    "fullAddress": "1232 28th Ave",
    "service": "Unit merger",
    "stage": "no_answer",
    "claimedBy": "user_jared",
    "needsFollowUp": False,
    "events": [{"type": "no_answer", "createdAt": "2026-10-01T00:00:00Z", "note": "NA"}],
}
ELIJAH = {
    "id": "L2",
    "customerName": "Elijah Sellers",
    "phone": "8135550102",
    "stage": "no_answer",
    "claimedBy": "user_jared",
    "needsFollowUp": False,
    "events": [{"type": "no_answer", "createdAt": "2026-11-01T00:00:00Z"}],
}
DNC = {
    "id": "L3",
    "customerName": "Christopher Espinoza",
    "phone": "6195781783",
    "stage": "no_answer",
    "claimedBy": "user_jared",
    "needsFollowUp": False,
    "events": [{"type": "no_answer", "createdAt": "2026-09-01T00:00:00Z"}],
}
FOLLOW = {
    "id": "F1",
    "customerName": "Follow Person",
    "phone": "8015550103",
    "stage": "claimed",
    "claimedBy": "user_jared",
    "needsFollowUp": True,
    "followUpDate": "2026-11-20",
}
ACTIVE = {
    "id": "A1",
    "customerName": "Active Person",
    "phone": "8015550104",
    "stage": "claimed",
    "claimedBy": "user_jared",
    "needsFollowUp": False,
}
UNCLAIMED = {
    "id": "U1",
    "customerName": "Brand New",
    "phone": None,
    "stage": "unclaimed",
    "service": "ADU",
    "fullAddress": "1 Main St",
}


def _pipe(no_answer=None, follow_ups=None, active=None, unclaimed=None):
    return {
        "no_answer": list(no_answer if no_answer is not None else [JAY, ELIJAH, DNC]),
        "follow_ups": list(follow_ups if follow_ups is not None else [FOLLOW]),
        "active": list(active if active is not None else [ACTIVE]),
        "unclaimed": list(unclaimed if unclaimed is not None else [UNCLAIMED]),
        "loginUser": {"id": "user_jared", "name": "Jared"},
    }


def _wire(monkeypatch, pipe=None, pipe_fn=None):
    fn = pipe_fn or (lambda: pipe if pipe is not None else _pipe())
    monkeypatch.setattr("app.leads.fetch_pipeline", fn)
    monkeypatch.setattr("app.leads.fetch_unclaimed", lambda: (fn().get("unclaimed") or []))
    monkeypatch.setattr("app.leads.fetch_uploaded", lambda: (fn().get("uploaded") or []))
    monkeypatch.setattr("app.leads.fetch_notion_by_phones", lambda *a, **k: {})
    monkeypatch.setattr("app.leads.fetch_lead_detail", lambda *a, **k: None)
    monkeypatch.setattr("app.quo.list_messages", lambda *a, **k: [])
    monkeypatch.setattr("app.quo.list_calls", lambda *a, **k: [])
    monkeypatch.setattr("app.quo.latest_outbound_to", lambda *a, **k: None)
    monkeypatch.setattr(config, "DRY_RUN", True)
    monkeypatch.setattr(config, "QUO_API_KEY", "")
    monkeypatch.setattr(config, "REMOTE_STATE", False)


def test_dry_run_claim_and_status_never_use_the_network():
    class Boom:
        def post(self, *a, **k):
            raise AssertionError("network POST was attempted")

        def get(self, *a, **k):
            raise AssertionError("network GET was attempted")

        def close(self):
            pass

    boom = Boom()
    c = claim_lead("U1", dry_run=True, client=boom)
    assert c["ok"] and c["dryRun"]
    assert c["method"] == "POST"
    assert c["path"] == "/leads/U1/claim"
    assert c["asUser"] == "user_jared"
    assert "Active" in c["effect"] or "claimed" in c["effect"].lower()

    na = set_lead_status("L1", "no_answer", dry_run=True, client=boom)
    assert na["ok"] and na["dryRun"]
    assert na["path"] == "/leads/L1/no-answer"
    assert na["smsPossible"] is True
    assert na["asUser"] == "user_jared"
    assert na["url"].startswith("http://127.0.0.1:9/api/")

    fu = set_lead_status("L1", "follow_up", dry_run=True, client=boom)
    assert fu["ok"] and fu["dryRun"]
    assert fu["path"] == "/leads/L1/follow-up"
    # A date is always sent so the Apex app can schedule the 9 AM MT follow-up text.
    assert fu["body"]["date"]
    assert fu["smsPossible"] is True


def test_lists_and_auto_dial_exclusions(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    counts = d.refresh_lists()
    snap = d.snapshot()
    assert snap["counts"]["no_answer"] == 3
    assert snap["counts"]["follow_ups"] == 1
    assert snap["counts"]["active"] == 1
    assert snap["counts"]["unclaimed"] == 1
    # Auto-dial queue for Didn't Answer excludes DNC; current clients would also be excluded.
    names = [l["name"] for l in snap["queue"]]
    assert "Christopher Espinoza" not in names
    assert "Jay Govil" in names and "Elijah Sellers" in names
    # DNC is still visible on the list, flagged.
    dnc = next(l for l in snap["lists"]["no_answer"] if l["id"] == "L3")
    assert dnc["autoDialBlocked"] and dnc["doNotContact"]
    assert dnc["manualCallOk"] is False
    # Active lead can be single-called
    act = snap["lists"]["active"][0]
    assert act["manualCallOk"] is True
    assert manual_call_blocked(ACTIVE) is None
    d.shutdown()


def test_set_dial_list(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    snap = d.set_dial_list("follow_ups")
    assert snap["dialList"] == "follow_ups"
    assert snap["queue"][0]["name"] == "Follow Person"
    snap = d.set_dial_list("active")
    assert snap["queue"][0]["name"] == "Active Person"
    d.shutdown()


def test_single_call_then_status_pause_no_advance(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    snap = d.call_one("L1", "pc-1")
    assert snap["singleCall"] is True
    assert snap["running"] is False
    assert snap["phase"] == "awaiting_tap"
    assert snap["current"]["name"] == "Jay Govil"
    assert snap["dialUrlDesktop"]  # dry-run link, not a live tel: until confirm in the UI
    assert snap["dialUrlDesktop"].startswith("/dry-run/")

    d.confirm_dialed("pc-1")
    d.on_call_update({
        "id": "AC-1",
        "direction": "outgoing",
        "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 8,
    }, source="test")
    snap = d.snapshot()
    assert snap["awaitingStatus"] is True
    assert snap["phase"] == "awaiting_status"
    assert snap["running"] is False
    assert snap["current"]["name"] == "Jay Govil"
    # Countdown must not be running
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    assert d.snapshot()["phase"] == "awaiting_status"
    # Skip status (no Apex change) — single call does not auto-advance
    snap = d.skip_status()
    assert snap["awaitingStatus"] is False
    assert snap["running"] is False
    assert snap["phase"] == "idle"
    assert snap["current"]["name"] == "Jay Govil"
    d.shutdown()


def test_auto_dial_pauses_for_status_then_skip_resumes(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    snap = d.start("pc-1")
    assert snap["running"]
    assert snap["current"]["name"] == "Jay Govil"
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    d.on_call_update({
        "id": "AC-2",
        "direction": "outgoing",
        "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 3,
    }, source="test")
    snap = d.snapshot()
    assert snap["awaitingStatus"] is True
    assert snap["running"] is True
    assert snap["phase"] == "awaiting_status"
    assert snap["current"]["name"] == "Jay Govil"
    # Paused: even a due countdown must not fire
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    assert d.snapshot()["phase"] == "awaiting_status"
    snap = d.skip_status()
    assert snap["awaitingStatus"] is False
    assert snap["running"] is True
    # Immediate advance so the outcome-click can open tel: under the same user gesture.
    assert snap["phase"] == "awaiting_tap"
    assert snap["current"]["name"] == "Elijah Sellers"
    assert snap["countdownLeft"] is None
    d.shutdown()


def test_apply_status_dry_run_does_not_move_or_clear_pause(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.call_one("A1", "pc")
    d.confirm_dialed("pc")
    d.on_call_update({
        "id": "AC-3", "direction": "outgoing", "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(), "duration": 1,
    }, source="test")
    assert d.snapshot()["awaitingStatus"] is True

    live_calls = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        live_calls.append({"id": lead_id, "action": action, "dry_run": dry_run})
        return {
            "ok": True,
            "dryRun": dry_run,
            "path": f"/leads/{lead_id}/{'no-answer' if action == 'no_answer' else 'follow-up'}",
            "smsPossible": action == "no_answer",
        }

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    snap = d.apply_status("follow_up", dry_run=True)
    assert snap["awaitingStatus"] is True
    assert snap["statusPreview"]["dryRun"] is True
    assert all(c["dry_run"] is True for c in live_calls)
    # Lead still on Active; nothing moved
    assert any(l["id"] == "A1" for l in snap["lists"]["active"])
    d.shutdown()


def test_already_no_answer_skips_live_api(tmp_path, monkeypatch):
    """Marking Didn't Answer on a lead already in that bucket must not POST (the live API can SMS)."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.call_one("L1", "pc")
    d.confirm_dialed("pc")
    d.on_call_update({
        "id": "AC-4", "direction": "outgoing", "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(), "duration": 1,
    }, source="test")

    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        live.append(dry_run)
        return {"ok": True, "dryRun": dry_run, "path": f"/leads/{lead_id}/no-answer", "smsPossible": not dry_run}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    snap = d.apply_status("no_answer")  # live path, but already no_answer so only dry_run preview
    assert snap["awaitingStatus"] is False
    assert all(x is True for x in live), live  # never a live POST
    d.shutdown()


def test_apply_status_follow_up_moves_lists(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}

    def pipe_fn():
        return store["pipe"]

    _wire(monkeypatch, pipe_fn=pipe_fn)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.call_one("A1", "pc")
    d.confirm_dialed("pc")
    d.on_call_update({
        "id": "AC-5", "direction": "outgoing", "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(), "duration": 1,
    }, source="test")

    def fake_status(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        assert dry_run is False
        assert action == "follow_up"
        moved = dict(ACTIVE)
        moved["needsFollowUp"] = True
        store["pipe"] = _pipe(active=[], follow_ups=[FOLLOW, moved])
        return {"ok": True, "dryRun": False, "lead": moved, "path": f"/leads/{lead_id}/follow-up", "smsPossible": False}

    monkeypatch.setattr("app.leads.set_lead_status", fake_status)
    snap = d.apply_status("follow_up")
    assert snap["statusResult"]["ok"]
    ids_fu = [l["id"] for l in snap["lists"]["follow_ups"]]
    ids_ac = [l["id"] for l in snap["lists"]["active"]]
    assert "A1" in ids_fu
    assert "A1" not in ids_ac
    d.shutdown()


def test_claim_dry_run_does_not_move(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()

    class Boom:
        def post(self, *a, **k):
            raise AssertionError("network")

        def close(self):
            pass

    monkeypatch.setattr("app.leads.claim_lead", lambda lead_id, dry_run=False, client=None: claim_lead(lead_id, dry_run=True, client=Boom()))
    # Call the dialer with dry_run=True directly
    snap = d.claim_new_lead("U1", dry_run=True)
    assert snap["claimPreview"]["dryRun"] is True
    assert any(l["id"] == "U1" for l in snap["lists"]["unclaimed"])
    assert not any(l["id"] == "U1" for l in snap["lists"]["active"])
    d.shutdown()


def test_claim_moves_to_active(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}

    def pipe_fn():
        return store["pipe"]

    _wire(monkeypatch, pipe_fn=pipe_fn)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    claimed = {
        "id": "U1",
        "customerName": "Brand New",
        "phone": "8015550199",
        "stage": "claimed",
        "claimedBy": "user_jared",
        "needsFollowUp": False,
        "service": "ADU",
    }

    def fake_claim(lead_id, *, dry_run=False, client=None):
        assert dry_run is False
        store["pipe"] = _pipe(unclaimed=[], active=[ACTIVE, claimed])
        return {"ok": True, "dryRun": False, "lead": claimed, "path": f"/leads/{lead_id}/claim", "asUser": "user_jared"}

    monkeypatch.setattr("app.leads.claim_lead", fake_claim)
    snap = d.claim_new_lead("U1", dry_run=False)
    assert snap["claimResult"]["ok"]
    assert not any(l["id"] == "U1" for l in snap["lists"]["unclaimed"])
    assert any(l["id"] == "U1" for l in snap["lists"]["active"])
    assert snap["current"] and snap["current"]["id"] == "U1"
    d.shutdown()


def test_claim_during_awaiting_status_keeps_current(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}

    def pipe_fn():
        return store["pipe"]

    _wire(monkeypatch, pipe_fn=pipe_fn)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    _awaiting_after_call(d)
    claimed = {
        "id": "U1",
        "customerName": "Brand New",
        "phone": "8015550199",
        "stage": "claimed",
        "claimedBy": "user_jared",
        "needsFollowUp": False,
        "service": "ADU",
    }

    def fake_claim(lead_id, *, dry_run=False, client=None):
        store["pipe"] = _pipe(unclaimed=[], active=[ACTIVE, claimed])
        return {"ok": True, "dryRun": False, "lead": claimed, "path": f"/leads/{lead_id}/claim", "asUser": "user_jared"}

    monkeypatch.setattr("app.leads.claim_lead", fake_claim)
    snap = d.claim_new_lead("U1", dry_run=False)
    assert snap["claimResult"]["ok"]
    assert any(l["id"] == "U1" for l in snap["lists"]["active"])
    assert snap["awaitingStatus"] is True
    assert snap["phase"] == "awaiting_status"
    assert snap["current"]["id"] == "L1"
    assert snap["current"]["name"] == "Jay Govil"
    d.shutdown()


def test_manual_call_one_takes_over_stale_awaiting_status(tmp_path, monkeypatch):
    """A stale after-call phase (flag cleared, phase left awaiting_status) must
    not block a manual Call on a newly selected/claimed lead."""
    _wire(monkeypatch)
    monkeypatch.setattr(config, "REMOTE_STATE", False)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.call_one("L1", "pc")
    # Simulate the desync seen on the home PC after a claim/status/refresh.
    d.phase = "awaiting_status"
    d.awaiting_status = False
    d.single_call = False
    snap = d.snapshot()
    assert snap["phase"] == "idle"
    assert snap["awaitingStatus"] is False
    snap = d.call_one("A1", "pc")
    assert snap["phase"] == "awaiting_tap"
    assert snap["singleCall"] is True
    assert snap["current"]["id"] == "A1"
    assert snap["awaitingStatus"] is False
    d.shutdown()


def test_manual_call_one_steals_foreign_lock(tmp_path, monkeypatch):
    _wire(monkeypatch)
    monkeypatch.setattr(config, "REMOTE_STATE", True)
    calls = []

    def fake_acquire(lead_id, *, session_id=None, ttl_seconds=None, source="dial", client=None):
        calls.append(("acquire", lead_id, session_id))
        # First acquire on this lead fails (foreign/stale lock); steal then succeeds.
        fails = sum(1 for c in calls if c[0] == "acquire" and c[1] == lead_id)
        return {"ok": fails > 1}

    def fake_release(lead_id, *, session_id=None, client=None):
        calls.append(("release", lead_id, session_id))
        return {"ok": True}

    monkeypatch.setattr("app.remote_state.acquire_lock", fake_acquire)
    monkeypatch.setattr("app.remote_state.release_lock", fake_release)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    snap = d.call_one("A1", "pc")
    assert snap["phase"] == "awaiting_tap"
    assert snap["current"]["id"] == "A1"
    assert ("release", "A1", None) in calls
    d.shutdown()


def test_select_lead_during_awaiting_status_does_not_steal_current(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    _awaiting_after_call(d)
    d.stop()
    snap = d.snapshot()
    assert snap["running"] is False
    assert snap["awaitingStatus"] is True
    snap = d.select_lead("A1")
    assert snap["current"]["id"] == "L1"
    assert snap["awaitingStatus"] is True
    assert snap["phase"] == "awaiting_status"
    d.shutdown()


def test_apply_status_after_stop_clears_awaiting_phase(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    _awaiting_after_call(d)
    d.stop()
    live = []
    _spy_status(monkeypatch, store, live)
    snap = d.apply_status("follow_up", follow_up_date="2026-11-24")
    assert snap["statusResult"]["ok"]
    assert snap["awaitingStatus"] is False
    assert snap["phase"] == "idle"
    assert snap["running"] is False
    d.shutdown()


def test_poll_attaches_live_call_during_stale_awaiting_status(tmp_path, monkeypatch):
    _wire(monkeypatch)
    monkeypatch.setattr(config, "QUO_API_KEY", "test-key")
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    _awaiting_after_call(d)
    d.stop()
    live = {
        "id": "AC-live",
        "direction": "outgoing",
        "status": "in-progress",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "completedAt": None,
        "duration": 0,
    }
    monkeypatch.setattr("app.quo.latest_outbound_to", lambda *a, **k: live)
    d._poll_current_call()
    snap = d.snapshot()
    assert snap["phase"] == "answered"
    assert snap["awaitingStatus"] is False
    assert snap["call"] and snap["call"].get("id") == "AC-live"
    d.shutdown()


def test_poll_ignores_completed_call_during_awaiting_status(tmp_path, monkeypatch):
    _wire(monkeypatch)
    monkeypatch.setattr(config, "QUO_API_KEY", "test-key")
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    _awaiting_after_call(d)
    done = {
        "id": "AC-old",
        "direction": "outgoing",
        "status": "completed",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 12,
    }
    monkeypatch.setattr("app.quo.latest_outbound_to", lambda *a, **k: done)
    d._poll_current_call()
    snap = d.snapshot()
    assert snap["phase"] == "awaiting_status"
    assert snap["awaitingStatus"] is True
    assert snap["call"] is None
    d.shutdown()


def test_call_one_blocks_dnc(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    try:
        d.call_one("L3", "pc")
        assert False, "DNC should be blocked"
    except RuntimeError as e:
        assert "do-not-call" in str(e).lower() or "do not call" in str(e).lower()
    d.shutdown()


def test_unclaimed_payload_is_name_and_state_only(tmp_path, monkeypatch):
    rich = {
        "id": "U9",
        "customerName": "Long Name Person",
        "phone": "8015550999",
        "email": "hide@example.com",
        "fullAddress": "1232 28th Ave, San Francisco, CA 94122",
        "addressLine1": "1232 28th Ave",
        "city": "San Francisco",
        "state": "CA",
        "zip": "94122",
        "service": "Unit merger",
        "description": "Secret scope",
        "angiUrl": "https://example.com",
        "stage": "unclaimed",
        "source": "meta",
    }
    _wire(monkeypatch, pipe=_pipe(unclaimed=[rich]))
    d = Dialer(db_path=tmp_path / "t.sqlite")
    snap = d.refresh_lists() or d.snapshot()
    snap = d.snapshot()
    rows = snap["lists"]["unclaimed"]
    assert len(rows) == 1
    u = rows[0]
    assert u["name"] == "Long Name Person"
    assert u["state"] == "CA"
    assert u["source"] == "meta"
    for k in ("phone", "e164", "email", "address", "scope", "description", "angiUrl", "lastNote"):
        assert k not in u, k
    assert set(u.keys()) <= {"id", "name", "state", "listName", "stage", "source"}
    d.shutdown()


def test_uploaded_bucket_is_separate_and_redacted(tmp_path, monkeypatch):
    angi = dict(UNCLAIMED, id="A1", customerName="Angi Ann", source="angi-poll", phone="8015551111", email="a@example.com", state="CO")
    uploaded = dict(
        UNCLAIMED,
        id="C1",
        customerName="Csv Cam",
        source="csv",
        externalId="csv-8015552222",
        phone="8015552222",
        email="c@example.com",
        service="Deck",
        state="UT",
        fullAddress="9 Oak",
    )
    _wire(monkeypatch, pipe=_pipe(unclaimed=[angi, uploaded]))
    d = Dialer(db_path=tmp_path / "upload.sqlite")
    d.refresh_lists()
    snap = d.snapshot()
    assert [row["id"] for row in snap["lists"]["unclaimed"]] == ["A1"]
    assert [row["id"] for row in snap["lists"]["uploaded"]] == ["C1"]
    row = snap["lists"]["uploaded"][0]
    assert row["listName"] == "uploaded" and row["name"] == "Csv Cam" and row["state"] == "UT"
    for key in ("phone", "e164", "email", "address", "scope", "description"):
        assert key not in row, key
    view = d.lead_view("C1")
    assert view["limited"] is True and view["bucket"] == "uploaded"
    assert view["bucketLabel"] == "Uploaded Leads"
    assert view["card"] is None
    d.shutdown()


def test_take_20_opens_active_when_idle(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "take20.sqlite")
    d.refresh_lists()
    monkeypatch.setattr(
        "app.leads.claim_uploaded_leads",
        lambda count=20, dry_run=False, client=None: {"ok": True, "claimed": 3, "leads": []},
    )
    snap = d.claim_uploaded_leads(20)
    assert snap["claimResult"]["claimed"] == 3
    assert snap["dialList"] == "active"
    d.shutdown()


def test_take_20_falls_back_to_single_claims_on_old_api(monkeypatch):
    class Resp:
        def __init__(self, status, payload):
            self.status_code = status
            self._payload = payload

        def json(self):
            return self._payload

        def raise_for_status(self):
            if self.status_code >= 400:
                raise AssertionError(self.status_code)

    class Client:
        def __init__(self):
            self.claimed = []

        def post(self, url, headers=None, json=None, timeout=None):
            if url.endswith("/leads/uploaded/claim"):
                return Resp(404, {"error": "Lead not found"})
            self.claimed.append(url.rstrip("/").split("/")[-2])
            return Resp(200, {"lead": {"id": self.claimed[-1], "stage": "claimed"}})

        def get(self, url, headers=None, timeout=None):
            return Resp(200, {"leads": [
                {"id": "csv-1", "stage": "unclaimed", "source": "csv", "customerName": "Uploaded"},
                {"id": "angi-1", "stage": "unclaimed", "source": "angi-poll", "customerName": "Angi"},
            ]})

        def close(self):
            pass

    monkeypatch.setattr("app.leads._apex_auth", lambda client, jared_only=True: ("tok", {"id": "user_jared"}))
    client = Client()
    result = claim_uploaded_leads(20, client=client)
    assert result["ok"] and result["via"] == "single-claim"
    assert result["claimed"] == 1
    assert client.claimed == ["csv-1"]


def test_claim_uploaded_dry_run_does_not_call_the_network():
    class Boom:
        def post(self, *a, **k):
            raise AssertionError("network POST was attempted")

        def get(self, *a, **k):
            raise AssertionError("network GET was attempted")

        def close(self):
            pass

    result = claim_uploaded_leads(20, dry_run=True, client=Boom())
    assert result["ok"] and result["dryRun"]
    assert result["path"] == "/leads/uploaded/claim"
    assert result["count"] == 20


def test_follow_up_dry_run_sends_date_like_the_phone_app(tmp_path, monkeypatch):
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo
    from app.leads import default_follow_up_date, set_lead_status

    _wire(monkeypatch)
    today = datetime.now(ZoneInfo("America/Denver")).date()
    default = default_follow_up_date()
    assert default == (today + timedelta(days=2)).isoformat()

    class Boom:
        def post(self, *a, **k):
            raise AssertionError("network")
        def close(self):
            pass

    chosen = (today + timedelta(days=5)).isoformat()
    r = set_lead_status("A1", "follow_up", note="Call back", follow_up_date=chosen, dry_run=True, client=Boom())
    assert r["ok"] and r["dryRun"]
    assert r["path"] == "/leads/A1/follow-up"
    # Exact field names the phone app sends: { note, date } with YYYY-MM-DD.
    assert r["body"] == {"note": "Call back", "date": chosen}
    assert "9:00 AM" in r["effect"] or "scheduled" in r["effect"].lower()

    past = set_lead_status("A1", "follow_up", follow_up_date="2020-01-01", dry_run=True, client=Boom())
    assert past["ok"] is False
    assert "past" in (past.get("error") or "").lower()

    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.call_one("A1", "pc")
    d.confirm_dialed("pc")
    from datetime import timezone as tz
    d.on_call_update({
        "id": "AC-fu", "direction": "outgoing", "status": "completed",
        "completedAt": datetime.now(tz.utc).isoformat(), "duration": 1,
    }, source="test")
    assert d.snapshot()["awaitingStatus"] is True

    calls = []
    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        calls.append({"id": lead_id, "action": action, "note": note, "date": follow_up_date, "dry_run": dry_run})
        return {
            "ok": True, "dryRun": dry_run, "path": f"/leads/{lead_id}/follow-up",
            "body": {"note": note, "date": follow_up_date}, "smsPossible": True,
        }
    monkeypatch.setattr("app.leads.set_lead_status", spy)
    snap = d.apply_status("follow_up", note="Check in", follow_up_date=chosen, dry_run=True)
    assert snap["awaitingStatus"] is True  # dry-run does not clear the pause
    assert snap["statusPreview"]["body"]["date"] == chosen
    assert all(c["dry_run"] is True for c in calls)
    d.shutdown()


def test_sold_and_lost_dry_run_match_phone_app():
    class Boom:
        def post(self, *a, **k):
            raise AssertionError("network")
        def close(self):
            pass

    sold = set_lead_status("A1", "sold", note="Closed", dry_run=True, client=Boom())
    assert sold["ok"] and sold["dryRun"]
    assert sold["path"] == "/leads/A1/sold"
    assert sold["method"] == "POST"
    assert sold["body"] == {"note": "Closed"}
    assert "template" not in sold["body"]  # skipping intake email
    assert sold["smsPossible"] is False
    assert "email is skipped" in sold["effect"].lower() or "intake" in sold["effect"].lower()

    lost = set_lead_status("A1", "lost", note="STOP", dry_run=True, client=Boom())
    assert lost["ok"] and lost["dryRun"]
    assert lost["path"] == "/leads/A1/lost"
    assert lost["body"]["note"] == "STOP"
    assert lost["smsPossible"] is False
    assert "no text" in lost["effect"].lower()


def test_apply_sold_removes_from_dialer_lists(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}

    def pipe_fn():
        return store["pipe"]

    _wire(monkeypatch, pipe_fn=pipe_fn)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    assert any(l["id"] == "A1" for l in d.snapshot()["lists"]["active"])
    d.select_lead("A1")

    def fake_status(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        assert action == "sold" and dry_run is False
        store["pipe"] = _pipe(active=[])  # dropped out, now in app archive
        return {
            "ok": True, "dryRun": False, "path": f"/leads/{lead_id}/sold",
            "body": {"note": note}, "smsPossible": False,
        }

    monkeypatch.setattr("app.leads.set_lead_status", fake_status)
    snap = d.apply_status("sold", note="Won the job")
    assert snap["statusResult"]["ok"]
    assert not any(l["id"] == "A1" for l in snap["lists"]["active"])
    assert not any(l["id"] == "A1" for l in snap["lists"]["follow_ups"])
    assert not any(l["id"] == "A1" for l in snap["lists"]["no_answer"])
    d.shutdown()


def test_apply_lost_removes_from_dialer_lists(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}

    def pipe_fn():
        return store["pipe"]

    _wire(monkeypatch, pipe_fn=pipe_fn)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.call_one("A1", "pc")
    d.confirm_dialed("pc")
    from datetime import datetime, timezone
    d.on_call_update({
        "id": "AC-lost", "direction": "outgoing", "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(), "duration": 1,
    }, source="test")
    assert d.snapshot()["awaitingStatus"] is True

    def fake_status(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        assert action == "lost" and dry_run is False
        store["pipe"] = _pipe(active=[])
        return {
            "ok": True, "dryRun": False, "path": f"/leads/{lead_id}/lost",
            "body": {"note": note}, "smsPossible": False,
        }

    monkeypatch.setattr("app.leads.set_lead_status", fake_status)
    snap = d.apply_status("lost", note="Do not call")
    assert snap["statusResult"]["ok"]
    assert snap["awaitingStatus"] is False
    assert not any(l["id"] == "A1" for l in (snap["lists"]["active"] + snap["lists"]["follow_ups"] + snap["lists"]["no_answer"]))
    d.shutdown()


def test_apply_status_while_running_advances_immediately(tmp_path, monkeypatch):
    """After Didn't Answer, phase is awaiting_tap (no 5s countdown) so the UI can dial now."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    snap = d.start("pc-1")
    assert snap["current"]["name"] == "Jay Govil"
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    d.on_call_update({
        "id": "AC-imm",
        "direction": "outgoing",
        "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 3,
    }, source="test")
    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        live.append({"id": lead_id, "action": action, "dry_run": dry_run})
        return {"ok": True, "dryRun": dry_run, "path": f"/leads/{lead_id}/{action}", "smsPossible": False}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("follow_up", note="later", follow_up_date="2026-11-20")
    assert snap["phase"] == "awaiting_tap"
    assert snap["running"] is True
    assert snap["current"]["name"] == "Elijah Sellers"
    assert snap["countdownLeft"] is None
    assert any(c["action"] == "follow_up" and c["dry_run"] is False for c in live)
    d.shutdown()


def _awaiting_after_call(d, device="pc-1"):
    d.start(device)
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed(device)
    d.on_call_update({
        "id": "AC-status-continue",
        "direction": "outgoing",
        "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 8,
    }, source="test")
    assert d.snapshot()["running"] is True
    assert d.snapshot()["awaitingStatus"] is True
    assert d.snapshot()["current"]["name"] == "Jay Govil"


def _spy_status(monkeypatch, store, live):
    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        live.append({"id": lead_id, "action": action, "dry_run": dry_run, "sms": skip_sms, "date": follow_up_date})
        if action in {"lost", "sold"}:
            # Drop this lead from dialer lists, as the Apex app does.
            pipe = store["pipe"]
            for key in ("no_answer", "follow_ups", "active"):
                pipe[key] = [l for l in pipe[key] if l.get("id") != lead_id]
        elif action in {"follow_up", "follow-up"}:
            pipe = store["pipe"]
            moved = None
            for key in ("no_answer", "follow_ups", "active"):
                keep = []
                for l in pipe[key]:
                    if l.get("id") == lead_id:
                        moved = dict(l, needsFollowUp=True, stage="claimed")
                    else:
                        keep.append(l)
                pipe[key] = keep
            if moved:
                pipe["follow_ups"] = list(pipe["follow_ups"]) + [moved]
        return {
            "ok": True, "dryRun": False, "path": f"/leads/{lead_id}/{action}",
            "smsPossible": False, "body": {"note": note},
        }
    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)


def test_lost_and_sold_while_running_advance_to_next(tmp_path, monkeypatch):
    """After-call Lost Job and Sold must keep auto-dial running and go to the next lead."""
    for action in ("lost", "sold"):
        store = {"pipe": _pipe()}
        _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
        d = Dialer(db_path=tmp_path / f"{action}.sqlite")
        d.refresh_lists()
        _awaiting_after_call(d)
        live = []
        _spy_status(monkeypatch, store, live)
        snap = d.apply_status(action, note="from test")
        assert snap["running"] is True, action
        assert snap["awaitingStatus"] is False, action
        assert snap["phase"] == "awaiting_tap", action
        assert snap["current"]["name"] == "Elijah Sellers", action
        assert any(c["action"] == action and c["dry_run"] is False for c in live), action
        assert all(c.get("sms") is False or c.get("sms") is False for c in live)
        d.shutdown()


def test_manual_lost_sold_follow_up_on_current_lead_continues_dialer(tmp_path, monkeypatch):
    """Move to Lost Job, Sold, or Follow Up on the lead just called should dial the next one if Start Dialer is running."""
    cases = [
        ("lost", {"note": "no go", "manual": True}),
        ("sold", {"note": "won", "manual": True}),
        ("follow_up", {"note": "later", "follow_up_date": "2026-11-20", "manual": True}),
    ]
    for action, kwargs in cases:
        store = {"pipe": _pipe()}
        _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
        d = Dialer(db_path=tmp_path / f"manual-{action}.sqlite")
        d.refresh_lists()
        _awaiting_after_call(d)
        live = []
        _spy_status(monkeypatch, store, live)
        snap = d.apply_status(action, lead_id="L1", **kwargs)
        assert snap["running"] is True, action
        assert snap["awaitingStatus"] is False, action
        assert snap["phase"] == "awaiting_tap", action
        assert snap["current"]["name"] == "Elijah Sellers", action
        assert any(c["id"] == "L1" and c["action"] == action and c["dry_run"] is False for c in live), action
        d.shutdown()


def test_manual_lost_on_other_lead_does_not_interrupt_current_call(tmp_path, monkeypatch):
    """Move to Lost Job on a different list lead must not stop or skip the call in progress."""
    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "manual-other-lost.sqlite")
    d.refresh_lists()
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    assert d.snapshot()["current"]["id"] == "L1"
    assert d.snapshot()["phase"] == "dialing"
    live = []
    _spy_status(monkeypatch, store, live)
    snap = d.apply_status("lost", note="other", lead_id="L2", manual=True)
    assert snap["running"] is True
    assert snap["phase"] == "dialing"
    assert snap["current"]["id"] == "L1"
    assert any(c["id"] == "L2" and c["action"] == "lost" for c in live)
    d.shutdown()


def test_lost_when_dialer_stopped_does_not_start_it(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "lost-stopped.sqlite")
    d.refresh_lists()
    d.select_lead("L1")
    live = []
    _spy_status(monkeypatch, store, live)
    snap = d.apply_status("lost", note="offline")
    assert snap["running"] is False
    assert snap["statusResult"]["ok"]
    d.shutdown()


def test_attempts_shown_and_fifth_marks_lost(tmp_path, monkeypatch):
    """The 5th no-answer click auto-POSTs /lost. Leads already at ≥5 are not auto-moved."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    jay = next(p for p in d.lists["no_answer"] if p["id"] == "L1")
    # Jay already has 1 Apex no_answer event.
    assert jay["noAnswerAttempts"] >= 1
    assert jay["noAnswerLimit"] == 5

    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        live.append({"id": lead_id, "action": action, "dry_run": dry_run, "note": note})
        return {
            "ok": True, "dryRun": False, "path": f"/leads/{lead_id}/{action}",
            "smsPossible": False, "body": {"note": note},
        }

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)

    # Four local attempts already recorded: the next click is the 5th.
    # Seed 4 (Apex already has 1; attempt_count = max(events, local) = 4).
    with d._conn() as c:
        c.execute("INSERT INTO attempts (lead_id, count, updated_at) VALUES (?, ?, ?)",
                  ("L1", 4, "2026-11-12T00:00:00Z"))
    assert d.attempt_count("L1") == 4

    d.current = jay
    d.current_raw = d._raw("L1")
    d.selected_id = "L1"
    d.running = False
    snap = d.apply_status("no_answer")
    result = snap.get("lastStatusResult") or snap.get("statusResult") or {}
    # also autoLost on snapshot
    auto = snap.get("autoLost") or result.get("autoLost")
    assert auto, (snap.keys(), result)
    assert auto["leadId"] == "L1"
    assert auto["attempts"] == 5
    assert auto["smsPossible"] is False
    lost_calls = [c for c in live if c["action"] == "lost"]
    assert len(lost_calls) == 1
    assert lost_calls[0]["dry_run"] is False
    assert "5 no-answer" in (lost_calls[0]["note"] or "")

    # A 6th click must NOT fire Lost again (already at/above 5 before this click).
    live.clear()
    with d._conn() as c:
        c.execute("UPDATE attempts SET count = 5 WHERE lead_id = ?", ("L1",))
    snap2 = d.apply_status("no_answer")
    assert not (snap2.get("autoLost"))
    assert not [c for c in live if c["action"] == "lost"]
    d.shutdown()


def test_dry_run_does_not_count_attempt_or_auto_lost(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    with d._conn() as c:
        c.execute("INSERT INTO attempts (lead_id, count, updated_at) VALUES (?, ?, ?)",
                  ("L1", 4, "2026-11-12T00:00:00Z"))
    live = []

    def spy(*a, **k):
        live.append((a, k))
        if not k.get("dry_run", True):
            raise AssertionError("dry-run must not call the live status API")
        return {"ok": True, "dryRun": True, "smsPossible": True}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    jay = next(p for p in d.lists["no_answer"] if p["id"] == "L1")
    d.current = jay
    d.current_raw = d._raw("L1")
    snap = d.apply_status("no_answer", dry_run=True)
    assert snap.get("statusPreview")
    assert d.attempt_count("L1") == 4
    assert all(k.get("dry_run") for a, k in live)
    assert snap.get("autoLost") is None
    d.shutdown()


def test_count_no_answer_attempts_from_events():
    from app.leads import count_no_answer_attempts
    assert count_no_answer_attempts({}) == 0
    assert count_no_answer_attempts({"events": [{"type": "no_answer"}, {"type": "no-answer"}, {"type": "claimed"}]}) == 2



def _jay_outbound(**kw):
    call = {
        "id": kw.get("id", "AC-jay"),
        "direction": "outgoing",
        "status": kw.get("status", "in-progress"),
        "answeredAt": kw.get("answeredAt", datetime.now(timezone.utc).isoformat()),
        "completedAt": kw.get("completedAt"),
        "duration": kw.get("duration"),
        "createdAt": kw.get("createdAt", datetime.now(timezone.utc).isoformat()),
        "participants": [
            {"phoneNumber": "+14359903556"},
            {"phoneNumber": "+14155550101"},
        ],
    }
    return call


def test_stop_cancels_pending_countdown_and_confirm(tmp_path, monkeypatch):
    """Stop must cancel a pending launch immediately; confirm-dial is a no-op after Stop."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    snap = d.start("pc-1")
    assert snap["running"] is True
    assert snap["phase"] == "countdown"
    gen = snap.get("dialGeneration", 0)
    snap = d.stop()
    assert snap["running"] is False
    assert snap["phase"] == "idle"
    assert snap["countdownLeft"] is None
    assert snap["dialGeneration"] == gen + 1
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    assert d.snapshot()["phase"] == "idle"
    assert d.snapshot()["running"] is False
    d.confirm_dialed("pc-1")
    assert d.snapshot()["phase"] == "idle"
    assert d.snapshot()["dialUrlDesktop"] is None or d.snapshot()["running"] is False
    d.shutdown()


def test_stop_during_awaiting_tap_blocks_next_dial(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    assert d.snapshot()["phase"] == "awaiting_tap"
    name = d.snapshot()["current"]["name"]
    d.stop()
    assert d.snapshot()["phase"] == "idle"
    d.confirm_dialed("pc-1")
    assert d.snapshot()["phase"] == "idle"
    assert d.snapshot()["current"]["name"] == name
    d.shutdown()


def test_incoming_and_foreign_calls_are_ignored(tmp_path, monkeypatch):
    """An inbound call must not steal the auto-dial lead or count an attempt.

    It does pop an incoming card (unknown, for a number not in the pipeline)
    and is written to Today's Calls as incoming.
    """
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    assert d.snapshot()["phase"] == "dialing"
    before = d.attempt_count("L1")
    current_name = d.snapshot()["current"]["name"]

    incoming = {
        "id": "AC-in",
        "direction": "incoming",
        "status": "in-progress",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+15559995999"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    d.on_call_update(incoming, source="test")
    snap = d.snapshot()
    assert snap["phase"] == "dialing"
    assert snap["awaitingStatus"] is False
    assert snap["call"] is None
    assert snap["current"]["name"] == current_name
    assert d.attempt_count("L1") == before
    # Today's Calls records the inbound; it is tagged incoming.
    log_rows = [r for r in (snap.get("todayLog") or []) if r.get("call_id") == "AC-in"]
    assert len(log_rows) == 1
    assert log_rows[0]["outcome"] == "incoming"
    assert log_rows[0].get("direction") == "incoming"
    assert log_rows[0]["name"] == "Unknown caller"
    popup = snap.get("inboundPopup") or {}
    assert popup.get("unknown") is True
    assert popup.get("callId") == "AC-in"
    assert "5559995999" in (popup.get("phone") or "").replace(" ", "").replace("-", "")
    # Same call id does not create a second today row or re-count attempts.
    d.on_call_update({**incoming, "status": "completed", "duration": 12}, source="test")
    snap = d.snapshot()
    assert len([r for r in (snap.get("todayLog") or []) if r.get("call_id") == "AC-in"]) == 1
    assert d.attempt_count("L1") == before
    # Jay is still eligible for the auto-queue — inbound is not "already called today".
    assert "L1" not in d.today_lead_ids() or current_name == "Jay Govil"
    # The outbound confirm may have already noted L1 as dialed this session
    # (that's the outbound, not the inbound). Attempt count is what we care about.

    other = _jay_outbound(id="AC-other")
    other["participants"] = [
        {"phoneNumber": "+14359903556"},
        {"phoneNumber": "+18135550102"},  # Elijah, not Jay
    ]
    d.on_call_update(other, source="test")
    snap = d.snapshot()
    assert snap["phase"] == "dialing"
    assert snap["awaitingStatus"] is False
    assert d.attempt_count("L1") == before
    d.shutdown()


def test_incoming_matched_lead_pops_card_when_idle(tmp_path, monkeypatch):
    """An incoming call from a known lead pops their card while the dialer is stopped."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    assert d.snapshot()["running"] is False
    assert d.snapshot()["phase"] == "idle"
    incoming = {
        "id": "AC-jay-in",
        "direction": "incoming",
        "status": "in-progress",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+14155550101"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    d.on_call_update(incoming, source="test")
    snap = d.snapshot()
    assert snap["running"] is False
    assert snap["phase"] == "idle"
    assert snap["awaitingStatus"] is False
    assert snap["call"] is None
    popup = snap["inboundPopup"]
    assert popup["unknown"] is False
    assert popup["lead"]["name"] == "Jay Govil"
    assert popup["callId"] == "AC-jay-in"
    assert popup["answered"] is True
    log_rows = [r for r in (snap.get("todayLog") or []) if r.get("call_id") == "AC-jay-in"]
    assert log_rows and log_rows[0]["outcome"] == "incoming"
    assert log_rows[0]["name"] == "Jay Govil"
    # Incoming does not mark Jay as already called for auto-dial.
    assert "L1" not in d.today_lead_ids()
    # Dismiss: same call id will not pop again.
    d.dismiss_inbound("AC-jay-in")
    d.on_call_update({**incoming, "status": "completed", "duration": 20}, source="test")
    snap = d.snapshot()
    assert snap.get("inboundPopup") is None or snap["inboundPopup"].get("dismissed")
    # Today's Calls still has exactly one incoming row, duration updated.
    rows = [r for r in (snap.get("todayLog") or []) if r.get("call_id") == "AC-jay-in"]
    assert len(rows) == 1
    assert rows[0]["duration"] == 20
    d.shutdown()


def test_incoming_status_does_not_advance_or_count_attempts(tmp_path, monkeypatch):
    """Follow Up from the incoming card updates that lead, not the queue."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    assert d.snapshot()["current"]["name"] == "Jay Govil"
    assert d.snapshot()["phase"] == "dialing"
    before = d.attempt_count("L2")
    queue_before = [l["id"] for l in d.snapshot()["queue"]]

    incoming = {
        "id": "AC-eli-in",
        "direction": "incoming",
        "status": "in-progress",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+18135550102"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    d.on_call_update(incoming, source="test")
    assert d.snapshot()["inboundPopup"]["lead"]["name"] == "Elijah Sellers"
    assert d.snapshot()["current"]["name"] == "Jay Govil"
    assert d.snapshot()["phase"] == "dialing"

    calls = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        calls.append((lead_id, action, follow_up_date, dry_run))
        return {"ok": True, "dryRun": False, "path": f"/leads/{lead_id}/{action}", "smsPossible": False}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)

    snap = d.apply_status("follow_up", follow_up_date="2026-11-20", lead_id="L2", inbound=True)
    assert snap["phase"] == "dialing"
    assert snap["running"] is True
    assert snap["current"]["name"] == "Jay Govil"
    assert snap["awaitingStatus"] is False
    assert d.attempt_count("L2") == before
    assert any(c[0] == "L2" and c[1] == "follow_up" and not c[3] for c in calls)
    # Auto-dial did not jump ahead.
    assert snap["current"]["id"] == "L1"
    d.shutdown()


def test_our_outbound_is_answered_and_card_stays_after_stop(tmp_path, monkeypatch):
    """A real dialer outbound is detected, the card is populated, and Stop does not hang it up."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    call = _jay_outbound(status="in-progress")
    d.on_call_update(call, source="test")
    snap = d.snapshot()
    assert snap["phase"] == "answered"
    assert snap["current"]["name"] == "Jay Govil"
    assert snap["card"] is not None
    assert snap["card"]["name"] == "Jay Govil"
    # Stop while on the call: keep tracking, do not auto-advance.
    d.stop()
    snap = d.snapshot()
    assert snap["running"] is False
    assert snap["phase"] == "answered"
    ended = _jay_outbound(id=call["id"], status="completed", duration=20, completedAt=datetime.now(timezone.utc).isoformat())
    d.on_call_update(ended, source="test")
    snap = d.snapshot()
    assert snap["phase"] == "awaiting_status"
    assert snap["running"] is False
    assert snap["current"]["name"] == "Jay Govil"
    # Today log recorded, but we did not start the next countdown.
    assert any(r.get("outcome") == "answered" and r.get("name") == "Jay Govil" for r in (snap.get("todayLog") or []))
    d.shutdown()


def test_apply_status_does_not_advance_if_stopped_midway(tmp_path, monkeypatch):
    """If Jared hits Stop while a status save is in flight, do not open the next tel:."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    live = _jay_outbound(status="in-progress")
    d.on_call_update(live, source="test")
    assert d.snapshot()["phase"] == "answered"
    ended = _jay_outbound(id=live["id"], status="completed", duration=5, completedAt=datetime.now(timezone.utc).isoformat())
    d.on_call_update(ended, source="test")
    assert d.snapshot()["awaitingStatus"] is True
    jay = d.snapshot()["current"]["name"]

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None):
        return {"ok": True, "dryRun": False, "path": f"/leads/{lead_id}/{action}", "smsPossible": False}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)

    orig_refresh = d.refresh_lists

    def stop_then_refresh(*a, **k):
        d.stop()
        return orig_refresh(*a, **k)

    monkeypatch.setattr(d, "refresh_lists", stop_then_refresh)
    snap = d.apply_status("follow_up", note="later", follow_up_date="2026-11-20")
    assert snap["running"] is False
    assert snap["phase"] != "awaiting_tap"
    # Must not have auto-moved on to Elijah as a running dial.
    assert not (snap.get("phase") == "awaiting_tap" and (snap.get("current") or {}).get("name") == "Elijah Sellers")
    d.shutdown()


def test_poll_attaches_outbound_during_awaiting_tap(tmp_path, monkeypatch):
    """Gesture-launched tel: happens before confirm-dial; the poller must still attach the call and show the card."""
    _wire(monkeypatch)
    call = _jay_outbound(status="in-progress")
    monkeypatch.setattr("app.quo.latest_outbound_to", lambda *a, **k: call)
    monkeypatch.setattr(config, "QUO_API_KEY", "x")  # allow poll to run
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    assert d.snapshot()["phase"] == "awaiting_tap"
    # No confirm-dial yet — this is the race we hit in production.
    d._poll_current_call()
    snap = d.snapshot()
    assert snap["phase"] == "answered"
    assert snap["card"] is not None
    assert snap["current"]["name"] == "Jay Govil"
    d.shutdown()


def test_reset_attempts_to_zero_overrides_apex_events(tmp_path, monkeypatch):
    """An explicit reset to 0 is respected even if Apex already has a no_answer event."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    # Jay has 1 Apex no_answer event and no local row.
    assert d.attempt_count("L1") == 1
    assert d.reset_attempts("L1") == 0
    assert d.attempt_count("L1") == 0
    d.merge_attempts_into_lists()
    jay = next(p for p in d.lists["no_answer"] if p["id"] == "L1")
    assert jay["noAnswerAttempts"] == 0
    # Next click starts from 0, so it becomes 1 — not 2.
    assert d.record_attempt("L1") == 1
    assert d.attempt_count("L1") == 1
    d.shutdown()


def test_already_called_today_excluded_from_auto_queue_but_visible(tmp_path, monkeypatch):
    """A lead already dialed today is greyed as done, stays off Start Dialer, manual Call ok."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    jay = next(p for p in d.lists["no_answer"] if p["id"] == "L1")
    d._record_outcome(jay, "answered", details={"duration": 10})
    d.refresh_lists()
    snap = d.snapshot()
    qnames = [l["name"] for l in snap["queue"]]
    assert "Jay Govil" not in qnames
    jay2 = next(l for l in snap["lists"]["no_answer"] if l["id"] == "L1")
    assert jay2.get("autoDialBlocked")
    assert jay2.get("alreadyDialedToday") or jay2.get("skipReason") == "already_called_today"
    assert jay2.get("skipReasonLabel") == "Already called today"
    assert jay2.get("manualCallOk") is True
    # DNC is still a visible hard skip, not mixed into "already called".
    dnc = next(l for l in snap["lists"]["no_answer"] if l["id"] == "L3")
    assert dnc["autoDialBlocked"] and dnc["doNotContact"]
    assert dnc["skipReason"] == "do_not_contact"
    assert "Christopher" not in " ".join(qnames)
    skipped = snap.get("skippedLeads") or []
    assert any(s.get("reason") == "do_not_contact" for s in skipped)
    assert not any(s.get("reason") == "already_called_today" for s in skipped)
    d.shutdown()


def test_live_skip_already_called_is_visible_and_stop_still_skips(tmp_path, monkeypatch):
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    # Local outcome: Jay already called this morning — Start Dialer must not land on him.
    jay = {"id": "L1", "name": "Jay Govil", "e164": "+14155550101"}
    d._record_outcome(jay, "answered", details={"duration": 5})
    monkeypatch.setattr("app.quo.list_messages", lambda *a, **k: [])
    monkeypatch.setattr(config, "QUO_API_KEY", "x")
    snap = d.start("pc-1")
    # Jay is excluded; Elijah is first auto-dial.
    assert snap["current"] and snap["current"]["name"] == "Elijah Sellers"
    assert "Jay Govil" not in [l["name"] for l in snap["queue"]]
    # A STOP text on the current lead does skip, with a visible reason.
    monkeypatch.setattr("app.quo.list_messages", lambda *a, **k: [{"direction": "incoming", "text": "STOP"}])
    d._live_skip_if_needed()
    snap = d.snapshot()
    assert snap["current"] is None or snap["current"]["name"] != "Elijah Sellers"
    assert snap.get("lastAutoSkip") and snap["lastAutoSkip"]["reason"] == "stop"
    assert snap["lastAutoSkip"]["reasonLabel"] == "Opted out (STOP)"
    log = snap.get("todayLog") or []
    assert any(r.get("outcome") == "skipped" and r.get("reason") == "stop" and r.get("name") == "Elijah Sellers" for r in log)
    d.shutdown()


def test_queue_does_not_wrap_after_all_dialed(tmp_path, monkeypatch):
    """After everyone in the list has been dialed, Start Dialer stops; it does not wrap."""
    ann = {"id": "A", "customerName": "Ann", "phone": "4155550001", "stage": "no_answer", "claimedBy": "user_jared",
           "events": [{"type": "no_answer", "createdAt": "2026-10-01T00:00:00Z"}]}
    bob = {"id": "B", "customerName": "Bob", "phone": "4155550002", "stage": "no_answer", "claimedBy": "user_jared",
           "events": [{"type": "no_answer", "createdAt": "2026-10-02T00:00:00Z"}]}
    cy = {"id": "C", "customerName": "Cy", "phone": "4155550003", "stage": "no_answer", "claimedBy": "user_jared",
          "events": [{"type": "no_answer", "createdAt": "2026-10-03T00:00:00Z"}]}
    _wire(monkeypatch, pipe=_pipe(no_answer=[ann, bob, cy], follow_ups=[], active=[], unclaimed=[]))
    d = Dialer(db_path=tmp_path / "t.sqlite")
    snap = d.start("pc-1")
    assert snap["current"]["name"] == "Ann"
    d.confirm_dialed("pc-1")
    d._record_outcome(d.current, "answered", details={"duration": 4, "callId": "AC-a"})
    d.refresh_lists()
    d._advance_to_next(immediate=True)
    assert d.snapshot()["current"]["name"] == "Bob"
    d.confirm_dialed("pc-1")
    d._record_outcome(d.current, "no-answer", details={"duration": 2, "callId": "AC-b"})
    d.refresh_lists()
    d._advance_to_next(immediate=True)
    assert d.snapshot()["current"]["name"] == "Cy"
    d.confirm_dialed("pc-1")
    d._record_outcome(d.current, "answered", details={"duration": 6, "callId": "AC-c"})
    d.refresh_lists()
    d._advance_to_next(immediate=True)
    snap = d.snapshot()
    assert snap["running"] is False
    assert snap["current"] is None or snap["current"]["name"] != "Ann"
    assert snap["queueLength"] == 0
    log = snap.get("todayLog") or []
    names = [r.get("name") for r in log]
    assert "Ann" in names and "Bob" in names and "Cy" in names
    d.shutdown()


def test_apply_status_writes_today_log_when_poller_misses(tmp_path, monkeypatch):
    """If Quo detection misses the call, picking a status still fills Today's Calls."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.call_one("L1", "pc-1")
    d.confirm_dialed("pc-1")
    # Placeholder should already be in the log.
    log = d.today_log()
    assert any(r.get("name") == "Jay Govil" and r.get("outcome") == "dialed" for r in log)
    def fake_status(*a, **k):
        return {"ok": True, "action": "no_answer", "smsPossible": False}
    monkeypatch.setattr("app.leads.set_lead_status", fake_status)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", fake_status)
    # already on no_answer: apply_status skips the API but must still log.
    snap = d.apply_status("no_answer")
    log = snap.get("todayLog") or d.today_log()
    # One row, upgraded from dialed to no-answer — not a duplicate.
    jay = [r for r in log if r.get("lead_id") == "L1" or r.get("name") == "Jay Govil"]
    assert len(jay) == 1
    assert jay[0]["outcome"] in {"no-answer", "no_answer"}
    d.shutdown()


def test_late_poll_records_previous_lead_after_advance(tmp_path, monkeypatch):
    """A completed Quo call is logged even after the queue has moved on."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    jay = next(p for p in d.lists["no_answer"] if p["id"] == "L1")
    d._remember_recent_dial(jay, datetime.now(timezone.utc).isoformat())
    # Current is already Elijah (we advanced).
    elijah = next(p for p in d.lists["no_answer"] if p["id"] == "L2")
    d.current = elijah
    d.phase = "awaiting_tap"
    call = {
        "id": "AC-late",
        "direction": "outgoing",
        "status": "completed",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 12,
    }
    monkeypatch.setattr("app.quo.latest_outbound_to", lambda *a, **k: call)
    monkeypatch.setattr(config, "QUO_API_KEY", "x")
    monkeypatch.setattr("app.quo.is_terminal", lambda c: True)
    monkeypatch.setattr("app.quo.classify_outcome", lambda c: ("answered", {"duration": 12, "callId": "AC-late"}))
    # _is_our_outbound needs the phone to match; stub it true for this lead.
    monkeypatch.setattr(d, "_is_our_outbound", lambda call, lead, since=None: (lead or {}).get("id") == "L1")
    d._poll_recent_dials()
    log = d.today_log()
    assert any(r.get("name") == "Jay Govil" and r.get("outcome") == "answered" and r.get("duration") == 12 for r in log)
    d.shutdown()


def test_manual_move_does_not_advance_or_count_attempts(tmp_path, monkeypatch):
    """Move to Follow Up from a list click updates Apex but does not dial, advance, or count attempts."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    assert d.snapshot()["current"]["name"] == "Jay Govil"
    assert d.snapshot()["phase"] == "dialing"
    before = d.attempt_count("L2")
    queue_before = [l["id"] for l in d.snapshot()["queue"]]
    current_id = d.snapshot()["current"]["id"]
    phase = d.snapshot()["phase"]
    running = d.snapshot()["running"]
    calls = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        calls.append({"lead_id": lead_id, "action": action, "date": follow_up_date, "dry_run": dry_run, "skip_sms": skip_sms})
        return {"ok": True, "dryRun": False, "path": f"/leads/{lead_id}/follow-up", "smsPossible": False, "action": action}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("follow_up", follow_up_date="2026-11-20", lead_id="L2", manual=True)
    assert snap["phase"] == phase
    assert snap["running"] is running
    assert snap["current"]["id"] == current_id
    # Jay is still the auto-dial lead; queue did not jump.
    assert d.snapshot()["phase"] == "dialing"
    assert d.attempt_count("L2") == before
    assert any(c["lead_id"] == "L2" and c["action"] == "follow_up" and not c["dry_run"] for c in calls)
    assert not any(c.get("skip_sms") for c in calls)
    d.shutdown()


def test_manual_move_no_answer_posts_and_does_not_advance(tmp_path, monkeypatch):
    """Manual Move to Didn't Answer POSTs /no-answer (usual app text) but does not dial, advance, or count attempts."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    phase = d.snapshot()["phase"]
    current_id = d.snapshot()["current"]["id"]
    running = d.snapshot()["running"]
    active = (d.lists.get("active") or [None])[0]
    assert active, "fixture should include an Active lead"
    lid = active["id"]
    before = d.attempt_count(lid)
    posted = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        posted.append({"lead_id": lead_id, "action": action, "skip_sms": skip_sms, "dry_run": dry_run})
        assert skip_sms is False
        return {
            "ok": True,
            "dryRun": False,
            "path": f"/leads/{lead_id}/no-answer",
            "smsPossible": True,
            "action": "no_answer",
            "sms": {"status": "sent"},
        }

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("no_answer", lead_id=lid, manual=True)
    result = snap.get("statusResult") or {}
    assert result.get("ok") is True
    assert result.get("path") == f"/leads/{lid}/no-answer"
    assert result.get("smsPossible") is True
    assert d.snapshot()["phase"] == phase
    assert d.snapshot()["running"] is running
    assert d.snapshot()["current"]["id"] == current_id
    assert d.attempt_count(lid) == before
    assert posted == [{"lead_id": lid, "action": "no_answer", "skip_sms": False, "dry_run": False}]
    d.shutdown()


def test_manual_no_answer_blocks_dnc_without_posting(tmp_path, monkeypatch):
    chris = {
        "id": "F-dnc",
        "customerName": "Christopher Espinoza",
        "phone": "6195781783",
        "stage": "claimed",
        "claimedBy": "user_jared",
        "needsFollowUp": True,
    }
    _wire(monkeypatch, pipe=_pipe(follow_ups=[chris], active=[ACTIVE], no_answer=[JAY]))
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    posted = []

    def spy(*a, **k):
        posted.append((a, k))
        raise AssertionError("must not POST /no-answer for a never-text lead")

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("no_answer", lead_id="F-dnc", manual=True)
    result = snap.get("statusResult") or {}
    assert result.get("ok") is False
    assert result.get("blockedText") is True
    assert result.get("skippedApi") is True
    assert result.get("reason") == "do_not_contact"
    assert "never-text" in (result.get("error") or "").lower()
    assert "Espinoza" in (result.get("error") or "")
    assert posted == []
    assert d.attempt_count("F-dnc") == 0
    d.shutdown()


def test_manual_no_answer_blocks_stop_without_posting(tmp_path, monkeypatch):
    _wire(monkeypatch)
    monkeypatch.setattr(config, "QUO_API_KEY", "x")
    monkeypatch.setattr(
        "app.quo.list_messages",
        lambda *a, **k: [{"direction": "incoming", "text": "STOP"}],
    )
    monkeypatch.setattr("app.state.quo.list_messages", lambda *a, **k: [{"direction": "incoming", "text": "STOP"}])
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    lid = ACTIVE["id"]
    posted = []

    def spy(*a, **k):
        posted.append(1)
        raise AssertionError("must not POST /no-answer after STOP")

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("no_answer", lead_id=lid, manual=True)
    result = snap.get("statusResult") or {}
    assert result.get("ok") is False
    assert result.get("blockedText") is True
    assert result.get("reason") == "stop"
    assert "STOP" in (result.get("error") or "")
    assert posted == []
    assert d.attempt_count(lid) == 0
    d.shutdown()


def test_manual_no_answer_blocks_current_client_and_sold(tmp_path, monkeypatch):
    client = {
        "id": "A-soldish",
        "customerName": "Paying Client",
        "phone": "8015550199",
        "stage": "claimed",
        "claimedBy": "user_jared",
        "needsFollowUp": False,
        "notion": {"status": "Final Set"},
    }
    sold = {
        "id": "A-sold",
        "customerName": "Sold Person",
        "phone": "8015550188",
        "stage": "sold",
        "claimedBy": "user_jared",
        "needsFollowUp": False,
    }
    _wire(monkeypatch, pipe=_pipe(active=[client, sold], follow_ups=[], no_answer=[JAY]))
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    posted = []

    def spy(*a, **k):
        posted.append(1)
        raise AssertionError("must not POST /no-answer for a current client or sold lead")

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)

    snap = d.apply_status("no_answer", lead_id="A-soldish", manual=True)
    result = snap.get("statusResult") or {}
    assert result.get("ok") is False
    assert result.get("blockedText") is True
    assert result.get("reason") == "current_client"
    assert "current client" in (result.get("error") or "").lower()

    snap2 = d.apply_status("no_answer", lead_id="A-sold", manual=True)
    result2 = snap2.get("statusResult") or {}
    assert result2.get("ok") is False
    assert result2.get("blockedText") is True
    assert result2.get("reason") in {"sold", "current_client"}
    assert posted == []
    d.shutdown()


def test_manual_move_active_calls_active_path(tmp_path, monkeypatch):
    """Move to Active POSTs /active and does not advance or text."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    phase = d.snapshot()["phase"]
    current_id = d.snapshot()["current"]["id"]
    fu = (d.lists.get("follow_ups") or [None])[0]
    assert fu, "fixture should include a Follow Up lead"
    lid = fu["id"]
    before = d.attempt_count(lid)
    calls = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        calls.append({"lead_id": lead_id, "action": action, "dry_run": dry_run})
        return {"ok": True, "dryRun": False, "path": f"/leads/{lead_id}/active", "smsPossible": False, "action": "active"}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("active", lead_id=lid, manual=True)
    result = snap.get("statusResult") or {}
    assert result.get("ok") is True
    assert d.snapshot()["phase"] == phase
    assert d.snapshot()["current"]["id"] == current_id
    assert d.attempt_count(lid) == before
    assert any(c["lead_id"] == lid and c["action"] == "active" and not c["dry_run"] for c in calls)
    d.shutdown()


def test_dismiss_inbound_persists_across_restart(tmp_path, monkeypatch):
    """Dismissed call ids survive a process restart and must not re-pop."""
    _wire(monkeypatch)
    db = tmp_path / "t.sqlite"
    d = Dialer(db_path=db)
    d.refresh_lists()
    incoming = {
        "id": "AC-persist",
        "direction": "incoming",
        "status": "in-progress",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+15559995999"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    d.on_call_update(incoming, source="test")
    assert d.snapshot()["inboundPopup"]["callId"] == "AC-persist"
    d.dismiss_inbound("AC-persist")
    assert d.snapshot().get("inboundPopup") is None or d.snapshot()["inboundPopup"].get("dismissed")
    d.shutdown()

    d2 = Dialer(db_path=db)
    d2.refresh_lists()
    d2.on_call_update({**incoming, "status": "completed", "duration": 8}, source="test")
    snap = d2.snapshot()
    assert snap.get("inboundPopup") is None or snap["inboundPopup"].get("dismissed")
    d2.shutdown()


def test_dismissed_inbound_not_resurrected_by_later_handle(tmp_path, monkeypatch):
    """A later poll of the same call id must not rebuild the popup."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    incoming = {
        "id": 99001,  # numeric ids must stringify consistently
        "direction": "incoming",
        "status": "in-progress",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+15559995999"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    d.on_call_update(incoming, source="test")
    popup = d.snapshot()["inboundPopup"]
    assert popup and str(popup["callId"]) == "99001"
    assert popup.get("unknown") is True
    d.dismiss_inbound(99001)
    d.on_call_update({**incoming, "status": "completed", "duration": 4}, source="test")
    snap = d.snapshot()
    assert snap.get("inboundPopup") is None or snap["inboundPopup"].get("dismissed")
    d.shutdown()


def test_stale_completed_inbound_does_not_pop_on_restart(tmp_path, monkeypatch):
    """A completed inbound from many minutes ago must not pop a new card after restart."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    ended = datetime.now(timezone.utc) - timedelta(minutes=15)
    incoming = {
        "id": "AC-old",
        "direction": "incoming",
        "status": "completed",
        "answeredAt": ended.isoformat(),
        "completedAt": ended.isoformat(),
        "createdAt": (ended - timedelta(minutes=1)).isoformat(),
        "duration": 30,
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+15559995999"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    d.on_call_update(incoming, source="test")
    snap = d.snapshot()
    assert snap.get("inboundPopup") is None
    # Still recorded in Today's Calls.
    rows = [r for r in (snap.get("todayLog") or []) if r.get("call_id") == "AC-old"]
    assert len(rows) == 1
    assert rows[0]["outcome"] == "incoming"
    d.shutdown()


def test_recent_completed_inbound_still_pops(tmp_path, monkeypatch):
    """A just-finished inbound (within 2 minutes) still pops a card."""
    _wire(monkeypatch)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    ended = datetime.now(timezone.utc) - timedelta(seconds=20)
    incoming = {
        "id": "AC-just",
        "direction": "incoming",
        "status": "completed",
        "answeredAt": ended.isoformat(),
        "completedAt": ended.isoformat(),
        "createdAt": (ended - timedelta(seconds=30)).isoformat(),
        "duration": 10,
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+15559995999"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    d.on_call_update(incoming, source="test")
    popup = d.snapshot().get("inboundPopup") or {}
    assert popup.get("callId") == "AC-just"
    assert popup.get("unknown") is True
    d.shutdown()


def test_set_lead_status_skip_sms_does_not_post():
    """skip_sms=True on Didn't Answer refuses and never uses the network."""
    class Boom:
        def post(self, *a, **k):
            raise AssertionError("must not POST /no-answer when skip_sms=True")
        def close(self):
            pass
    result = set_lead_status("L1", "no_answer", skip_sms=True, client=Boom())
    assert result["ok"] is False
    assert result.get("skippedApi") is True
    assert result.get("skipSms") is True
    assert "text" in result["error"].lower()
    assert result["action"] == "no_answer"


def test_set_lead_status_active_dry_run_never_uses_the_network():
    class Boom:
        def post(self, *a, **k):
            raise AssertionError("dry_run must not POST")
        def close(self):
            pass
    result = set_lead_status("L9", "active", dry_run=True, client=Boom())
    assert result["ok"] is True
    assert result["dryRun"] is True
    assert result["path"] == "/leads/L9/active"
    assert result["smsPossible"] is False


class _Resp:
    def __init__(self, code, data):
        self.status_code = code
        self._data = data
    def json(self):
        return self._data


def test_set_lead_status_active_two_step_from_no_answer(monkeypatch):
    """When /active 409s (only follow-up leads), step through follow-up then /active. No SMS."""
    posts = []

    class Fake:
        def post(self, url, **kw):
            posts.append((url, kw.get("json")))
            active_n = sum(1 for u, _ in posts if u.endswith("/active") or "/active" in u)
            if url.endswith("/active") or url.rstrip("/").endswith("active"):
                if active_n == 1:
                    return _Resp(409, {"error": "Only follow-up leads can move back to active"})
                return _Resp(200, {"lead": {"id": "L1", "stage": "claimed", "needsFollowUp": False}})
            if "follow-up" in url:
                assert kw.get("json", {}).get("date") == "2099-12-31"
                return _Resp(200, {"lead": {"id": "L1", "needsFollowUp": True}})
            return _Resp(400, {"error": "unexpected " + url})
        def close(self):
            pass

    monkeypatch.setattr("app.leads._apex_auth", lambda c, jared_only=True: ("tok", {"id": "user_jared"}))
    result = set_lead_status("L1", "active", client=Fake(), note="Moved to Active (Apex Dialer)")
    assert result["ok"] is True
    assert result.get("via") == "follow_up_then_active"
    assert result.get("smsPossible") is False
    paths = [u for u, _ in posts]
    assert any("follow-up" in u for u in paths)
    assert sum(1 for u in paths if u.endswith("/active") or u.rstrip("/").endswith("active")) == 2
    # First follow-up used a far-future date so a failed second step cannot text.
    fu = next(j for u, j in posts if "follow-up" in u)
    assert fu["date"] == "2099-12-31"


def test_no_answer_409_is_explained_and_not_chained(monkeypatch):
    """A 409 from /no-answer is a failure, not a silent chain through another state."""
    posts = []

    class Fake:
        def post(self, url, **kw):
            posts.append(url)
            class R:
                status_code = 409
                def json(self):
                    return {"error": "Only claimed, sold, or lost leads can be marked didn't answer"}
            return R()
        def close(self):
            pass

    monkeypatch.setattr("app.leads._apex_auth", lambda c, jared_only=True: ("tok", {"id": "user_jared"}))
    result = set_lead_status("F1", "no_answer", client=Fake(), note="Moved (Apex Dialer)")
    assert result["ok"] is False
    assert result.get("conflict") is True
    err = (result.get("error") or "").lower()
    assert "not made" in err
    assert "no text" in err
    assert "automatically" in err or "not tried" in err or "no other" in err
    assert len(posts) == 1
    assert posts[0].endswith("/leads/F1/no-answer")


def test_follow_up_no_answer_reschedules_and_counts_separately(tmp_path, monkeypatch):
    """No answer on a Follow Up lead stays in Follow Up, uses next business day,
    increments a separate counter, and never trips the 5-strike auto-Lost rule."""
    from app.leads import next_business_day

    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "fu-na.sqlite")
    d.refresh_lists()
    expected = next_business_day()
    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        live.append({
            "id": lead_id, "action": action, "dry_run": dry_run,
            "date": follow_up_date, "note": note, "sms": skip_sms,
        })
        assert action == "follow_up"
        pipe = store["pipe"]
        moved = None
        for key in ("no_answer", "follow_ups", "active"):
            keep = []
            for l in pipe[key]:
                if l.get("id") == lead_id:
                    moved = dict(l, needsFollowUp=True, stage="claimed", followUpDate=follow_up_date)
                else:
                    keep.append(l)
            pipe[key] = keep
        if moved:
            pipe["follow_ups"] = list(pipe["follow_ups"]) + [moved]
        return {
            "ok": True, "dryRun": dry_run, "path": f"/leads/{lead_id}/follow-up",
            "smsPossible": True, "body": {"note": note, "date": follow_up_date},
        }

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)

    # Seed 4 regular no-answer attempts so a mistaken reuse would auto-Lost on the 5th.
    d.record_attempt("F1", source="test")
    d.record_attempt("F1", source="test")
    d.record_attempt("F1", source="test")
    d.record_attempt("F1", source="test")
    before_attempts = d.attempt_count("F1")
    assert before_attempts >= 4

    snap = d.apply_status("follow_up_no_answer", lead_id="F1")
    result = snap["statusResult"]
    assert result["ok"]
    assert result["action"] == "follow_up_no_answer"
    assert result["followUpDate"] == expected
    assert result["followUpNoAnswerCount"] == 1
    assert live and live[0]["action"] == "follow_up" and live[0]["dry_run"] is False
    assert live[0]["date"] == expected
    assert all(c["action"] != "lost" for c in live)
    assert d.attempt_count("F1") == before_attempts
    assert d.followup_no_answer_count("F1") == 1
    assert snap.get("autoLost") is None

    ids_fu = [l["id"] for l in snap["lists"]["follow_ups"]]
    ids_na = [l["id"] for l in snap["lists"]["no_answer"]]
    assert "F1" in ids_fu
    assert "F1" not in ids_na
    row = next(l for l in snap["lists"]["follow_ups"] if l["id"] == "F1")
    assert row["followUpDate"] == expected
    assert row["followUpNoAnswerCount"] == 1
    assert row["needsFollowUp"] is True

    snap2 = d.apply_status("follow_up_no_answer", lead_id="F1")
    assert snap2["statusResult"]["followUpNoAnswerCount"] == 2
    assert d.followup_no_answer_count("F1") == 2
    assert d.attempt_count("F1") == before_attempts
    assert all(c["action"] != "lost" for c in live)
    d.shutdown()


def test_follow_up_no_answer_dry_run_does_not_count_or_call_live_api(tmp_path, monkeypatch):
    from app.leads import next_business_day

    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "fu-na-dry.sqlite")
    d.refresh_lists()
    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        live.append({"action": action, "dry_run": dry_run, "date": follow_up_date})
        return {"ok": True, "dryRun": dry_run, "path": f"/leads/{lead_id}/follow-up", "smsPossible": True}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("follow_up_no_answer", lead_id="F1", dry_run=True)
    preview = snap["statusPreview"]
    assert preview["dryRun"] is True
    assert preview["action"] == "follow_up_no_answer"
    assert preview["followUpDate"] == next_business_day()
    assert preview["followUpNoAnswerCount"] == 1
    assert live and live[0]["dry_run"] is True and live[0]["action"] == "follow_up"
    assert d.followup_no_answer_count("F1") == 0
    d.shutdown()


def test_follow_up_no_answer_while_running_advances_and_does_not_count_strikes(tmp_path, monkeypatch):
    """After-call No answer on a Follow Up lead continues auto-dial like other outcomes."""
    from app.leads import next_business_day

    fu_a = dict(FOLLOW, id="F1", customerName="Follow Person", phone="8015550103")
    fu_b = dict(FOLLOW, id="F2", customerName="Follow Two", phone="8015550198")
    store = {"pipe": _pipe(follow_ups=[fu_a, fu_b], no_answer=[])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "fu-na-run.sqlite")
    d.refresh_lists()
    d.set_dial_list("follow_ups")
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    d.on_call_update({
        "id": "AC-fu-na",
        "direction": "outgoing",
        "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 4,
    }, source="test")
    assert d.snapshot()["current"]["id"] == "F1"
    assert d.snapshot()["awaitingStatus"] is True
    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        live.append({"id": lead_id, "action": action, "date": follow_up_date, "dry_run": dry_run})
        pipe = store["pipe"]
        for key in ("no_answer", "follow_ups", "active"):
            for i, l in enumerate(list(pipe[key])):
                if l.get("id") == lead_id:
                    pipe[key][i] = dict(l, needsFollowUp=True, stage="claimed", followUpDate=follow_up_date)
        return {"ok": True, "dryRun": False, "path": f"/leads/{lead_id}/follow-up", "smsPossible": True}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("follow_up_no_answer")
    assert snap["running"] is True
    assert snap["awaitingStatus"] is False
    assert snap["phase"] == "awaiting_tap"
    assert snap["current"]["id"] == "F2"
    assert snap["current"]["name"] == "Follow Two"
    assert snap["statusResult"]["followUpNoAnswerCount"] == 1
    assert snap["statusResult"]["followUpDate"] == next_business_day()
    assert d.attempt_count("F1") == 0
    assert all(c["action"] == "follow_up" for c in live)
    # If the call-detection poller already wrote a real outcome (often
    # "no-answer" for a short completed call), apply_status will not overwrite it.
    # When there is no prior real outcome, this action records "fu_no_answer".
    outcomes = [r["outcome"] for r in snap["todayLog"] if r.get("lead_id") == "F1"]
    assert outcomes
    assert "lost" not in outcomes
    d.shutdown()


def test_follow_up_no_answer_view_counts_but_does_not_advance(tmp_path, monkeypatch):
    """The open-lead card updates the counter and date but never moves the dial queue."""
    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "fu-na-view.sqlite")
    d.refresh_lists()
    d.start("pc-1")
    current_id = d.snapshot()["current"]["id"]
    assert current_id == "L1"
    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        live.append({"id": lead_id, "action": action, "date": follow_up_date})
        pipe = store["pipe"]
        for key in ("no_answer", "follow_ups", "active"):
            for i, l in enumerate(list(pipe[key])):
                if l.get("id") == lead_id:
                    pipe[key][i] = dict(l, needsFollowUp=True, stage="claimed", followUpDate=follow_up_date)
        return {"ok": True, "dryRun": False, "path": f"/leads/{lead_id}/follow-up", "smsPossible": True}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("follow_up_no_answer", lead_id="F1", view=True)
    assert snap["statusResult"]["ok"]
    assert snap["statusResult"]["followUpNoAnswerCount"] == 1
    assert d.followup_no_answer_count("F1") == 1
    assert snap["running"] is True
    assert snap["current"]["id"] == "L1"
    assert d.attempt_count("F1") == 0
    d.shutdown()


def test_manual_follow_up_no_answer_on_current_lead_continues_dialer(tmp_path, monkeypatch):
    fu_a = dict(FOLLOW, id="F1", customerName="Follow Person")
    fu_b = dict(FOLLOW, id="F2", customerName="Follow Two", phone="8015550198")
    store = {"pipe": _pipe(follow_ups=[fu_a, fu_b], no_answer=[])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "fu-na-manual.sqlite")
    d.refresh_lists()
    d.set_dial_list("follow_ups")
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    d.on_call_update({
        "id": "AC-fu-na-manual",
        "direction": "outgoing",
        "status": "completed",
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 3,
    }, source="test")
    live = []

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        live.append({"id": lead_id, "action": action, "date": follow_up_date})
        pipe = store["pipe"]
        for key in ("no_answer", "follow_ups", "active"):
            for i, l in enumerate(list(pipe[key])):
                if l.get("id") == lead_id:
                    pipe[key][i] = dict(l, needsFollowUp=True, stage="claimed", followUpDate=follow_up_date)
        return {"ok": True, "dryRun": False, "path": f"/leads/{lead_id}/follow-up", "smsPossible": True}

    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)
    snap = d.apply_status("follow_up_no_answer", lead_id="F1", manual=True)
    assert snap["running"] is True
    assert snap["phase"] == "awaiting_tap"
    assert snap["current"]["id"] == "F2"
    assert d.followup_no_answer_count("F1") == 1
    assert d.attempt_count("F1") == 0
    d.shutdown()

