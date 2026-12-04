"""Search bar + open-any-lead card: read-only lookups and the no-call status view mode."""
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from app import leads as leadsmod
from app.state import Dialer
from test_pipeline import _pipe, _wire, _spy_status, _awaiting_after_call


def _dialer(tmp_path, monkeypatch, name="sv.sqlite"):
    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    monkeypatch.setattr("app.leads.fetch_archive", lambda *a, **k: [
        {"id": "S1", "customerName": "Sold Sally", "phone": "(909) 555-0199", "stage": "sold", "claimedBy": "user_jared"},
        {"id": "X1", "customerName": "Lost Larry", "phone": "9095550177", "stage": "lost", "claimedBy": "user_jared"},
    ])
    d = Dialer(db_path=tmp_path / name)
    d.refresh_lists()
    return d, store


@pytest.mark.parametrize("q", ["4155550101", "415-555-0101", "(415) 555-0101", "+1 415 555 0101", "1-415-555-0101", "+14155550101"])
def test_search_phone_formats(tmp_path, monkeypatch, q):
    d, _ = _dialer(tmp_path, monkeypatch)
    r = d.search_leads(q)
    assert [x["id"] for x in r["results"]] == ["L1"]
    assert r["results"][0]["bucketLabel"] == "Didn't Answer"
    d.shutdown()


def test_search_every_bucket_and_name(tmp_path, monkeypatch):
    d, _ = _dialer(tmp_path, monkeypatch)
    assert d.search_leads("801-555-0103")["results"][0]["bucket"] in {"follow_ups", "calls_today"}
    assert d.search_leads("8015550104")["results"][0]["bucket"] == "active"
    sold = d.search_leads("909 555 0199")["results"]
    assert sold and sold[0]["bucket"] == "sold" and sold[0]["readOnly"]
    assert d.search_leads("9095550177")["results"][0]["bucket"] == "lost"
    # New Leads: name matches, but the phone-less public view never exposes contact info
    nl = d.search_leads("brand")["results"][0]
    assert nl["bucket"] == "unclaimed" and nl["bucketLabel"] == "New Leads by Angi"
    assert nl["phone"] is None and nl["address"] is None
    # several matches -> a list
    many = d.search_leads("o")  # one letter is a name search
    assert many["total"] >= 2
    assert d.search_leads("no such person")["results"] == []
    assert d.search_leads("0000000")["results"] == []
    assert d.search_leads("12")["tooShort"] is True
    d.shutdown()


def test_parse_search_query():
    p = leadsmod.parse_search_query
    assert p("+1 (909) 904-3286")["digits"] == "9099043286"
    assert p("904-3286")["digits"] == "9043286"
    assert p("Jay  Gov")["words"] == ["jay", "gov"]
    assert p("")["digits"] == "" and p("")["words"] == []


def test_lead_view_is_read_only(tmp_path, monkeypatch):
    d, _ = _dialer(tmp_path, monkeypatch)
    before = d.snapshot()
    v = d.lead_view("F1")
    assert v["lead"]["id"] == "F1" and v["card"] and v["readOnly"] is False
    assert d.lead_view("U1")["limited"] is True
    assert d.lead_view("S1")["readOnly"] is True
    with pytest.raises(ValueError):
        d.lead_view("nope")
    after = d.snapshot()
    for k in ("current", "selectedId", "phase", "running", "awaitingStatus", "queueLength", "singleCall"):
        assert before[k] == after[k], k
    d.shutdown()


def test_view_status_does_not_disturb_live_call_or_counts(tmp_path, monkeypatch):
    d, store = _dialer(tmp_path, monkeypatch)
    d.start("pc-1")
    d.countdown_ends_at = time.time() - 1
    d.fire_countdown_if_due()
    d.confirm_dialed("pc-1")
    live_before = d.snapshot()
    assert live_before["phase"] == "dialing" and live_before["current"]["id"] == "L1"
    attempts_before = d.attempt_count("L2")
    live = []
    _spy_status(monkeypatch, store, live)
    snap = d.apply_status("follow_up", lead_id="L2", follow_up_date="2999-01-01", note="x", manual=True, view=True)
    assert [c["id"] for c in live] == ["L2"]
    assert live[0]["action"] == "follow_up" and live[0]["dry_run"] is False
    assert snap["statusResult"]["ok"]
    assert snap["phase"] == "dialing" and snap["current"]["id"] == "L1" and snap["running"] is True
    assert d.attempt_count("L2") == attempts_before
    assert not any(r.get("lead_id") == "L2" for r in d.today_log())
    # Same for Didn't Answer on a lead that is not the current call
    snap = d.apply_status("no_answer", lead_id="F1", manual=True, view=True)
    assert snap["current"]["id"] == "L1" and snap["phase"] == "dialing"
    assert d.attempt_count("F1") == 0
    d.shutdown()


def test_view_status_keeps_awaiting_status_and_never_advances(tmp_path, monkeypatch):
    d, store = _dialer(tmp_path, monkeypatch)
    _awaiting_after_call(d)
    live = []
    _spy_status(monkeypatch, store, live)
    for action, lid in (("lost", "L2"), ("sold", "F1"), ("follow_up", "A1")):
        kwargs = {"follow_up_date": "2999-01-01"} if action == "follow_up" else {}
        snap = d.apply_status(action, lead_id=lid, manual=True, view=True, **kwargs)
        assert snap["awaitingStatus"] is True, action
        assert snap["current"]["id"] == "L1", action
        assert snap["phase"] != "awaiting_tap", action
    d.shutdown()


def test_view_status_while_idle_does_not_select_or_call(tmp_path, monkeypatch):
    d, store = _dialer(tmp_path, monkeypatch)
    live = []
    _spy_status(monkeypatch, store, live)
    snap = d.apply_status("follow_up", lead_id="L2", follow_up_date="2999-01-01", manual=True, view=True)
    assert snap["current"] is None and snap["phase"] == "idle" and snap["running"] is False
    assert snap["dialUrlDesktop"] is None
    d.shutdown()


def test_view_status_needs_an_open_lead(tmp_path, monkeypatch):
    d, store = _dialer(tmp_path, monkeypatch)
    live = []
    _spy_status(monkeypatch, store, live)
    with pytest.raises(RuntimeError):
        d.apply_status("follow_up", lead_id="S1", follow_up_date="2999-01-01", view=True)
    with pytest.raises(RuntimeError):
        d.apply_status("lost", view=True)  # no lead id: never falls back to the current call
    assert live == []
    d.shutdown()


def test_view_never_text_block_still_applies(tmp_path, monkeypatch):
    d, store = _dialer(tmp_path, monkeypatch)
    dnc = dict(store["pipe"]["no_answer"][2], id="D1", stage="claimed", needsFollowUp=False)
    store["pipe"]["active"] = store["pipe"]["active"] + [dnc]
    d.refresh_lists()
    live = []
    _spy_status(monkeypatch, store, live)
    snap = d.apply_status("no_answer", lead_id="D1", manual=True, view=True)  # do-not-contact name
    assert snap["statusResult"]["ok"] is False and snap["statusResult"].get("blockedText")
    assert live == []
    d.shutdown()
