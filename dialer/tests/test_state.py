import sys
import time
from pathlib import Path
from datetime import datetime, timezone

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.state import Dialer
from app import config


def test_start_stop_and_answered_popup(tmp_path, monkeypatch):
    # Never hit real networks.
    def _pipe():
        leads = [
            {
                "id": "L1",
                "customerName": "Jay Govil",
                "phone": "4155550101",
                "email": "j@example.com",
                "fullAddress": "1232 28th Ave",
                "service": "Unit merger",
                "stage": "no_answer",
                "claimedBy": "user_jared",
                "events": [{"type": "no_answer", "createdAt": "2026-10-01T00:00:00Z", "note": "NA"}],
            },
            {
                "id": "L2",
                "customerName": "Elijah Sellers",
                "phone": "8135550102",
                "stage": "no_answer",
                "claimedBy": "user_jared",
                "events": [{"type": "no_answer", "createdAt": "2026-11-01T00:00:00Z"}],
            },
            {
                "id": "L3",
                "customerName": "Christopher Espinoza",
                "phone": "6195781783",
                "stage": "no_answer",
                "claimedBy": "user_jared",
                "events": [{"type": "no_answer", "createdAt": "2026-09-01T00:00:00Z"}],
            },
        ]
        return {"no_answer": leads, "follow_ups": [], "active": [], "unclaimed": [], "loginUser": {"id": "user_jared"}}
    monkeypatch.setattr("app.leads.fetch_pipeline", _pipe)
    monkeypatch.setattr("app.leads.fetch_unclaimed", lambda: [])
    monkeypatch.setattr("app.leads.fetch_uploaded", lambda: [])
    monkeypatch.setattr("app.leads.fetch_notion_by_phones", lambda phones, client=None: {})
    monkeypatch.setattr("app.leads.fetch_lead_detail", lambda lead_id, client=None: None)
    monkeypatch.setattr("app.quo.list_messages", lambda *a, **k: [])
    monkeypatch.setattr("app.quo.list_calls", lambda *a, **k: [])
    monkeypatch.setattr("app.quo.latest_outbound_to", lambda *a, **k: None)
    monkeypatch.setattr(config, "DRY_RUN", True)
    monkeypatch.setattr(config, "QUO_API_KEY", "")  # skip live skip checks / polling

    d = Dialer(db_path=tmp_path / "t.sqlite")
    snap = d.start("phone-1")
    assert snap["running"] is True
    assert snap["callerDeviceId"] == "phone-1"
    # DNC lead must not be in the queue
    names = [l["name"] for l in snap["queue"]] + ([snap["current"]["name"]] if snap["current"] else [])
    assert "Christopher Espinoza" not in names
    # Oldest NA first: Jay (Oct) before Elijah (Nov)
    assert snap["current"]["name"] == "Jay Govil"
    assert snap["phase"] == "countdown"
    # Companion start does not steal caller role
    snap2 = d.start("pc-1")
    assert snap2["callerDeviceId"] == "phone-1"
    assert snap2["running"] is True

    # Fast-forward countdown
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    snap = d.snapshot()
    assert snap["phase"] == "awaiting_tap"
    assert snap["dialUrlPhone"].startswith("/dry-run/")  # DRY_RUN, never a real link
    assert snap["dialUrlDesktop"].startswith("/dry-run/")

    d.confirm_dialed("phone-1")
    assert d.snapshot()["phase"] == "dialing"

    # Preload a card, then simulate Quo saying the call was answered.
    d.current_card = {
        "name": "Jay Govil",
        "phone": "4155550101",
        "address": "1232 28th Ave",
        "scope": "Unit merger",
        "notion": {"notes": "Deed restriction"},
    }
    events = []
    q = d.subscribe()
    d.on_call_update({
        "id": "AC-test",
        "direction": "outgoing",
        "status": "in-progress",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "duration": None,
    }, source="test")
    snap = d.snapshot()
    assert snap["phase"] == "answered"
    assert snap["card"]["name"] == "Jay Govil"
    # SSE should have an 'answered' event so BOTH devices pop the card.
    found = False
    while not q.empty():
        ev, data = q.get_nowait()
        events.append(ev)
        if ev == "answered":
            found = True
            assert data["phase"] == "answered"
            assert data["card"]["name"] == "Jay Govil"
    assert found, events

    # Stop on the companion must stop auto-advance on both, without clearing the card mid-call.
    d.stop()
    snap = d.snapshot()
    assert snap["running"] is False
    assert snap["phase"] == "answered"
    assert snap["current"]["name"] == "Jay Govil"

    # Completing the call after Stop should NOT dial the next person;
    # it should pause for a status pick instead.
    d.on_call_update({
        "id": "AC-test",
        "direction": "outgoing",
        "status": "completed",
        "answeredAt": datetime.now(timezone.utc).isoformat(),
        "completedAt": datetime.now(timezone.utc).isoformat(),
        "duration": 42,
    }, source="test")
    snap = d.snapshot()
    assert snap["running"] is False
    assert snap["awaitingStatus"] is True
    assert snap["phase"] == "awaiting_status"
    assert snap["current"]["name"] == "Jay Govil"
    # Outcome recorded
    log = d.today_log()
    assert any(r["outcome"] == "answered" and r["lead_id"] == "L1" for r in log)

    d.shutdown()


def test_skip_and_manual_hold(tmp_path, monkeypatch):
    def _pipe2():
        leads = [
            {"id": "A", "customerName": "Ann", "phone": "4155550001", "stage": "no_answer", "claimedBy": "user_jared",
             "events": [{"type": "no_answer", "createdAt": "2026-10-01T00:00:00Z"}]},
            {"id": "B", "customerName": "Bob", "phone": "4155550002", "stage": "no_answer", "claimedBy": "user_jared",
             "events": [{"type": "no_answer", "createdAt": "2026-10-02T00:00:00Z"}]},
        ]
        return {"no_answer": leads, "follow_ups": [], "active": [], "unclaimed": [], "loginUser": {"id": "user_jared"}}
    monkeypatch.setattr("app.leads.fetch_pipeline", _pipe2)
    monkeypatch.setattr("app.leads.fetch_unclaimed", lambda: [])
    monkeypatch.setattr("app.leads.fetch_uploaded", lambda: [])
    monkeypatch.setattr("app.leads.fetch_notion_by_phones", lambda *a, **k: {})
    monkeypatch.setattr("app.quo.list_messages", lambda *a, **k: [])
    monkeypatch.setattr("app.quo.list_calls", lambda *a, **k: [])
    monkeypatch.setattr(config, "QUO_API_KEY", "")
    monkeypatch.setattr(config, "DRY_RUN", True)
    d = Dialer(db_path=tmp_path / "t2.sqlite")
    d.start("x")
    assert d.snapshot()["current"]["name"] == "Ann"
    d.cancel_countdown()
    snap = d.snapshot()
    assert snap["manualHold"] is True or snap["phase"] != "countdown"
    d.skip("skipped")
    snap = d.snapshot()
    assert snap["current"]["name"] == "Bob"
    d.shutdown()
