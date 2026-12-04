"""Calls for Today bucket: the 8:30 AM move of today's Follow Ups."""
from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from app import config
from app.state import Dialer

MT = ZoneInfo("America/Denver")


def _days(n: int) -> str:
    return (datetime.now(MT).date() + timedelta(days=n)).isoformat()


def _fu(i: str, name: str, day: str, at: str = "2026-11-10T10:00:00Z") -> dict:
    return {
        "id": i, "customerName": name, "phone": f"80155501{i[-2:]}", "stage": "claimed",
        "claimedBy": "user_jared", "needsFollowUp": True, "followUpDate": day, "followUpAt": at,
    }


def _wire(monkeypatch, store):
    def pipe():
        return {"no_answer": list(store["na"]), "follow_ups": list(store["fu"]), "active": [], "unclaimed": [],
                "loginUser": {"id": "user_jared"}}
    monkeypatch.setattr("app.leads.fetch_pipeline", pipe)
    monkeypatch.setattr("app.leads.fetch_unclaimed", lambda: [])
    monkeypatch.setattr("app.leads.fetch_uploaded", lambda: [])
    monkeypatch.setattr("app.leads.fetch_notion_by_phones", lambda *a, **k: {})
    monkeypatch.setattr("app.leads.fetch_lead_detail", lambda *a, **k: None)
    monkeypatch.setattr("app.quo.list_messages", lambda *a, **k: [])
    monkeypatch.setattr("app.quo.list_calls", lambda *a, **k: [])
    monkeypatch.setattr("app.quo.latest_outbound_to", lambda *a, **k: None)
    monkeypatch.setattr(config, "DRY_RUN", True)
    monkeypatch.setattr(config, "QUO_API_KEY", "")


def test_move_today_only_idempotent_and_leftovers(tmp_path, monkeypatch):
    t1 = _fu("F01", "Today One", _days(0), "2026-11-15T10:00:00Z")
    t2 = _fu("F02", "Today Two", _days(0), "2026-11-14T10:00:00Z")
    old = _fu("F03", "Overdue", _days(-3))
    fut = _fu("F04", "Future", _days(2))
    store = {"na": [], "fu": [t1, t2, old, fut]}
    _wire(monkeypatch, store)
    d = Dialer(db_path=tmp_path / "t.sqlite")
    d.refresh_lists()
    assert d.list_counts["calls_today"] == 0
    r = d.move_todays_followups(source="test")
    assert r["added"] == 2 and r["total"] == 2 and r["leftovers"] == 0
    assert r["overdueNotMoved"] == 1
    snap = d.snapshot()
    names = [l["name"] for l in snap["lists"]["calls_today"]]
    assert names == ["Today Two", "Today One"]  # scheduled earlier first
    assert all(l["listName"] == "calls_today" and l["needsFollowUp"] for l in snap["lists"]["calls_today"])
    assert {l["name"] for l in snap["lists"]["follow_ups"]} == {"Overdue", "Future"}
    # Dialable like other buckets.
    snap = d.set_dial_list("calls_today")
    assert [l["name"] for l in snap["queue"]] == ["Today Two", "Today One"]
    # Idempotent: second run adds nothing new.
    r2 = d.move_todays_followups(source="test")
    assert r2["total"] == 2 and r2["alreadyInBucket"] == 2
    assert d.calls_today_status()["ranToday"] is True
    assert d.maybe_daily_move(source="startup") is None
    # Survives a restart (persisted in sqlite).
    d2 = Dialer(db_path=tmp_path / "t.sqlite")
    d2.refresh_lists()
    assert d2.list_counts["calls_today"] == 2
    # Next day: an uncalled lead stays as a leftover (its date is now in the past).
    t1_y = dict(t1, followUpDate=_days(-1))
    store["fu"] = [t1_y, old, fut]
    store["na"] = [dict(t2, stage="no_answer", needsFollowUp=False)]  # Didn't Answer -> leaves bucket
    d2.kv_set("calls_today_last_move_day", _days(-1))
    r3 = d2.move_todays_followups(source="test")
    assert r3["leftovers"] == 1 and r3["leftoverNames"] == ["Today One"]
    assert r3["added"] == 0 and r3["total"] == 1
    # Rescheduled to a future date -> leaves the bucket, back in Follow Ups.
    store["fu"] = [dict(t1, followUpDate=_days(3)), old, fut]
    d2.refresh_lists()
    assert d2.list_counts["calls_today"] == 0
    assert "F01" not in d2.calls_today_members()
    d.shutdown(); d2.shutdown()
