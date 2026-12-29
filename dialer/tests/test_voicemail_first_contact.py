"""Voicemail / Didn't Answer rules by bucket (patch: first-contact text + Follow Up No answer)."""
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from app import config
from app.leads import next_business_day
from app.state import Dialer
from test_pipeline import ACTIVE, FOLLOW, JAY, _pipe, _wire


def _spy_factory(store, live):
    """Fake Apex API: records every call and moves the lead like the real endpoints do."""

    def spy(lead_id, action, *, note=None, follow_up_date=None, dry_run=False, client=None, skip_sms=False):
        live.append({"id": lead_id, "action": action, "note": note, "date": follow_up_date, "dry_run": dry_run})
        if dry_run:
            return {"ok": True, "dryRun": True, "path": f"/leads/{lead_id}/{action}", "smsPossible": False}
        pipe = store["pipe"]
        moved = None
        for key in ("no_answer", "follow_ups", "active"):
            keep = []
            for l in pipe[key]:
                if l.get("id") == lead_id:
                    moved = dict(l)
                else:
                    keep.append(l)
            pipe[key] = keep
        if moved:
            if action == "no_answer":
                moved.update(stage="no_answer", needsFollowUp=False)
                moved["events"] = list(moved.get("events") or []) + [{"type": "no_answer", "createdAt": "2026-12-02T00:00:00Z"}]
                pipe["no_answer"].append(moved)
            elif action == "follow_up":
                moved.update(stage="claimed", needsFollowUp=True, followUpDate=follow_up_date)
                pipe["follow_ups"].append(moved)
        return {"ok": True, "dryRun": dry_run, "path": f"/leads/{lead_id}/{action}", "smsPossible": action == "no_answer",
                "sms": {"status": "sent", "detail": "stub"} if action == "no_answer" else None}

    return spy


def _install(monkeypatch, store, live):
    spy = _spy_factory(store, live)
    monkeypatch.setattr("app.leads.set_lead_status", spy)
    monkeypatch.setattr("app.state.leadsmod.set_lead_status", spy)


def test_suite_never_points_at_production():
    """A real dialer .env must not leak into tests or call the live API."""
    assert config.APEX_API_BASE == "http://127.0.0.1:9/api"
    assert "fly.dev" not in config.APEX_API_BASE
    assert not os.environ.get("QUO_API_KEY")


def test_voicemail_on_follow_up_lead_is_follow_up_no_answer(tmp_path, monkeypatch):
    """Follow Ups: stays in Follow Ups, counter +1, next business day, no Didn't Answer, no 5-strike count."""
    store = {"pipe": _pipe(no_answer=[], active=[])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "fu-vm.sqlite")
    d.refresh_lists()
    live = []
    _install(monkeypatch, store, live)
    d.reset_attempts("F1")
    for _ in range(4):
        d.record_attempt("F1", source="test")  # a 5th strike would have auto-Lost
    snap = d.apply_status("no_answer", note="Voicemail (Apex Dialer)", lead_id="F1")
    res = snap["statusResult"]
    assert res["action"] == "follow_up_no_answer"
    assert res["followUpDate"] == next_business_day()
    assert res["followUpNoAnswerCount"] == 1
    assert [c["action"] for c in live] == ["follow_up"]  # never /no-answer => never a text
    assert live[0]["note"].startswith("Voicemail (Apex Dialer)")
    assert d.attempt_count("F1") == 4 and snap.get("autoLost") is None
    assert any(l["id"] == "F1" for l in snap["lists"]["follow_ups"])
    assert not any(l["id"] == "F1" for l in snap["lists"]["no_answer"])
    # Didn't Answer button behaves the same, and the counter keeps climbing without ever auto-Losting.
    for n in range(2, 8):
        s = d.apply_status("no_answer", lead_id="F1")
        assert s["statusResult"]["followUpNoAnswerCount"] == n
    assert all(c["action"] == "follow_up" for c in live)
    assert d.attempt_count("F1") == 4
    d.shutdown()


def test_voicemail_on_calls_for_today_lead_is_follow_up_no_answer(tmp_path, monkeypatch):
    today = datetime.now(timezone.utc).astimezone().date().isoformat()
    fu = dict(FOLLOW, id="F9", customerName="Today Person", phone="8015550199", followUpDate=today)
    store = {"pipe": _pipe(no_answer=[], active=[], follow_ups=[fu])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "ct-vm.sqlite")
    d.refresh_lists()
    live = []
    _install(monkeypatch, store, live)
    snap = d.apply_status("no_answer", note="Voicemail (Apex Dialer)", lead_id="F9")
    assert snap["statusResult"]["action"] == "follow_up_no_answer"
    assert [c["action"] for c in live] == ["follow_up"]
    d.shutdown()


def test_manual_card_move_to_didnt_answer_on_follow_up_is_unchanged(tmp_path, monkeypatch):
    """An explicit card 'Move to Didn't Answer' is still a real move (Jared chose it)."""
    store = {"pipe": _pipe(no_answer=[], active=[])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "manual.sqlite")
    d.refresh_lists()
    live = []
    _install(monkeypatch, store, live)
    snap = d.apply_status("no_answer", lead_id="F1", manual=True, view=True)
    assert [c["action"] for c in live] == ["no_answer"]
    assert any(l["id"] == "F1" for l in snap["lists"]["no_answer"])
    d.shutdown()


def test_voicemail_on_didnt_answer_lead_makes_no_call_and_counts_attempt(tmp_path, monkeypatch):
    store = {"pipe": _pipe(follow_ups=[], active=[])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "na-vm.sqlite")
    d.refresh_lists()
    live = []
    _install(monkeypatch, store, live)
    before = d.attempt_count("L1")
    snap = d.apply_status("no_answer", note="Voicemail (Apex Dialer)", lead_id="L1")
    assert all(c["dry_run"] for c in live)  # preview only, no live POST => no text
    assert d.attempt_count("L1") == before + 1 == snap["statusResult"]["attempts"]
    assert any(l["id"] == "L1" for l in snap["lists"]["no_answer"])
    d.shutdown()


def test_ten_new_active_leads_in_one_session_each_move_and_count_once(tmp_path, monkeypatch):
    """Dialer side of the 10-lead run: every Active voicemail POSTs /no-answer for ITS OWN lead id.
    (The named text per lead is built by the Fly app; see fly-api/src/firstContactSms.test.ts.)"""
    leads = [
        dict(ACTIVE, id=f"N{i:02d}", customerName=f"Person{i:02d} Example", phone=f"80155502{i:02d}")
        for i in range(10)
    ]
    store = {"pipe": _pipe(no_answer=[], follow_ups=[], active=list(leads), unclaimed=[])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "ten.sqlite")
    d.refresh_lists()
    live = []
    _install(monkeypatch, store, live)
    for lead in leads:
        snap = d.apply_status("no_answer", note="Voicemail (Apex Dialer)", lead_id=lead["id"])
        res = snap["statusResult"]
        assert res["ok"] and res.get("action") != "follow_up_no_answer"
        assert res["attempts"] == 1
        assert snap.get("autoLost") is None
    posts = [c for c in live if not c["dry_run"]]
    assert [c["id"] for c in posts] == [l["id"] for l in leads]
    assert all(c["action"] == "no_answer" for c in posts)
    assert len({c["id"] for c in posts}) == 10
    final = d.snapshot()
    assert sorted(l["id"] for l in final["lists"]["no_answer"]) == sorted(l["id"] for l in leads)
    assert final["lists"]["active"] == []
    assert all(d.attempt_count(l["id"]) == 1 for l in leads)
    d.shutdown()


def test_fifth_voicemail_on_didnt_answer_lead_still_auto_lost(tmp_path, monkeypatch):
    """Existing 10-miss rule is untouched for Didn't Answer / Active leads."""
    store = {"pipe": _pipe(follow_ups=[], active=[])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / "five.sqlite")
    d.refresh_lists()
    live = []
    _install(monkeypatch, store, live)
    d.reset_attempts("L1")
    for _ in range(9):
        d.record_attempt("L1", source="test")
    assert d.attempt_count("L1") == 9
    snap = d.apply_status("no_answer", note="Voicemail (Apex Dialer)", lead_id="L1")
    assert snap["statusResult"]["attempts"] == 10
    assert any(c["action"] == "lost" for c in live)
    d.shutdown()


# ---- optional Quo hang-up on "This is voicemail" (off by default) ----

def _live_call(d):
    d.current_call = {"id": "AC-live", "direction": "outgoing", "status": "in-progress"}


def _run_hangup_case(tmp_path, monkeypatch, *, enabled, action="no_answer", note="Voicemail (Apex Dialer)", manual=False, call=True, lead="A1"):
    import threading
    from app import hangup

    calls = []
    done = threading.Event()
    monkeypatch.setattr(config, "HANGUP_ON_VOICEMAIL", enabled, raising=False)
    monkeypatch.setattr(hangup, "hangup_active_call", lambda: (calls.append(1), done.set(), {"ok": True, "reason": "sent"})[2])
    store = {"pipe": _pipe(no_answer=[], follow_ups=[FOLLOW])}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    d = Dialer(db_path=tmp_path / f"hang-{enabled}-{action}-{manual}-{call}.sqlite")
    d.refresh_lists()
    _install(monkeypatch, store, [])
    if call:
        _live_call(d)
    kw = {"manual": True} if manual else {}
    d.apply_status(action, note=note, lead_id=lead, **kw)
    done.wait(0.5)
    d.shutdown()
    return len(calls)


def test_hangup_is_off_by_default_and_sends_nothing(tmp_path, monkeypatch):
    assert getattr(config, "HANGUP_ON_VOICEMAIL") is False
    assert _run_hangup_case(tmp_path, monkeypatch, enabled=False) == 0


def test_hangup_fires_once_for_voicemail_on_live_call_when_enabled(tmp_path, monkeypatch):
    assert _run_hangup_case(tmp_path, monkeypatch, enabled=True) == 1
    # Also for a Follow Up lead (converted to Follow Up No answer) — the call is still live.
    assert _run_hangup_case(tmp_path, monkeypatch, enabled=True, lead="F1") == 1


def test_hangup_not_for_plain_didnt_answer_manual_or_ended_call(tmp_path, monkeypatch):
    assert _run_hangup_case(tmp_path, monkeypatch, enabled=True, note=None) == 0  # Didn't Answer button
    assert _run_hangup_case(tmp_path, monkeypatch, enabled=True, manual=True) == 0  # card "Move to"
    assert _run_hangup_case(tmp_path, monkeypatch, enabled=True, call=False) == 0  # nothing live


def test_hotkey_parser_and_nonwindows_is_safe():
    from app import hangup
    assert hangup.parse_hotkey("ctrl+shift+h") == [0x11, 0x10, 0x48]
    for bad in ("h", "ctrl+", "ctrl+bogus"):
        try:
            hangup.parse_hotkey(bad)
        except ValueError:
            continue
        raise AssertionError(bad)
    import sys
    if not sys.platform.startswith("win"):
        assert hangup.hangup_active_call() == {"ok": False, "reason": "unsupported_platform"}
