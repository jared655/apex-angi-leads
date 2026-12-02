"""Quo history on the client card is only this lead, on Jared's line."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, quo


OURS = "+14359903556"
LEAD = "+14155550101"
OTHER = "+14155550999"
PID = "PNzFMgKCa1"


def _msg(mid, direction, other, text, at="2026-11-13T16:00:00Z"):
    if direction == "incoming":
        return {
            "id": mid,
            "direction": direction,
            "from": other,
            "to": [OURS],
            "text": text,
            "createdAt": at,
            "phoneNumberId": PID,
        }
    return {
        "id": mid,
        "direction": direction,
        "from": OURS,
        "to": [other],
        "text": text,
        "createdAt": at,
        "phoneNumberId": PID,
    }


def test_list_messages_ignores_inbox_and_keeps_this_lead_only(monkeypatch):
    monkeypatch.setattr(config, "QUO_PHONE_NUMBER_ID", PID)
    monkeypatch.setattr(config, "QUO_FROM_NUMBER", OURS)
    monkeypatch.setattr(config, "QUO_API_KEY", "x")

    inbox = [
        _msg("other-in", "incoming", OTHER, "Hi from someone else", "2026-11-13T18:00:00Z"),
        _msg("other-out", "outgoing", OTHER, "Us to someone else", "2026-11-13T17:59:00Z"),
        _msg("lead-in", "incoming", LEAD, "This is Jay", "2026-11-13T17:00:00Z"),
        _msg("lead-out", "outgoing", LEAD, "Hi Jay, it's Apex", "2026-11-13T16:00:00Z"),
    ]

    def fake_get(path, params=None, timeout=30):
        params = params or {}
        assert path == "messages"
        # Simulate the 2026 API: a bare `participant` (or legacy participants[])
        # returns the WHOLE inbox. Only from= / to[all]= are precise.
        if params.get("from") == LEAD:
            return {"data": [m for m in inbox if m["id"] == "lead-in"]}
        if params.get("to[all]") == LEAD:
            return {"data": [m for m in inbox if m["id"] == "lead-out"]}
        return {"data": inbox}

    monkeypatch.setattr(quo, "_get", fake_get)
    rows = quo.list_messages(LEAD, limit=10)
    ids = [m["id"] for m in rows]
    texts = [m["text"] for m in rows]
    assert ids == ["lead-in", "lead-out"]  # newest first
    assert "This is Jay" in texts and "Hi Jay, it's Apex" in texts
    assert "someone else" not in " ".join(texts)


def test_list_messages_empty_when_none(monkeypatch):
    monkeypatch.setattr(config, "QUO_PHONE_NUMBER_ID", PID)
    monkeypatch.setattr(config, "QUO_FROM_NUMBER", OURS)
    monkeypatch.setattr(config, "QUO_API_KEY", "x")
    monkeypatch.setattr(quo, "_get", lambda *a, **k: {"data": []})
    assert quo.list_messages(LEAD, limit=10) == []


def test_list_messages_rejects_unfiltered_api(monkeypatch):
    """If every query returns the whole inbox, client-side E.164 still drops strangers."""
    monkeypatch.setattr(config, "QUO_PHONE_NUMBER_ID", PID)
    monkeypatch.setattr(config, "QUO_FROM_NUMBER", OURS)
    monkeypatch.setattr(config, "QUO_API_KEY", "x")
    inbox = [
        _msg("other-in", "incoming", OTHER, "Wrong person"),
        _msg("lead-in", "incoming", LEAD, "Right person"),
    ]
    monkeypatch.setattr(quo, "_get", lambda *a, **k: {"data": inbox})
    rows = quo.list_messages(LEAD, limit=10)
    assert [m["id"] for m in rows] == ["lead-in"]


def test_list_calls_filters_other_numbers(monkeypatch):
    monkeypatch.setattr(config, "QUO_PHONE_NUMBER_ID", PID)
    monkeypatch.setattr(config, "QUO_FROM_NUMBER", OURS)
    monkeypatch.setattr(config, "QUO_API_KEY", "x")

    def fake_get(path, params=None, timeout=30):
        return {"data": [
            {"id": "AC-other", "direction": "outgoing", "phoneNumberId": PID,
             "participants": [{"phoneNumber": OTHER}, {"phoneNumber": OURS}],
             "createdAt": "2026-11-13T18:00:00Z", "status": "completed", "duration": 9},
            {"id": "AC-lead", "direction": "outgoing", "phoneNumberId": PID,
             "participants": [{"phoneNumber": LEAD}, {"phoneNumber": OURS}],
             "createdAt": "2026-11-13T17:00:00Z", "status": "completed", "duration": 44},
        ]}

    monkeypatch.setattr(quo, "_get", fake_get)
    rows = quo.list_calls(LEAD, limit=10)
    assert [c["id"] for c in rows] == ["AC-lead"]
    assert quo.involves_participant(rows[0], LEAD)
    assert not quo.involves_participant(rows[0], OTHER)


def test_build_card_conversation_is_lead_specific():
    from app.leads import build_client_card
    card = build_client_card(
        {"id": "x", "customerName": "Jay Govil", "phone": "4155550101",
         "description": "Two-story garage."},
        messages=[
            _msg("lead-in", "incoming", LEAD, "Can we talk Thursday?", "2026-11-13T17:00:00Z"),
        ],
        calls=[
            {"id": "AC-lead", "direction": "outgoing", "status": "completed",
             "participants": [{"phoneNumber": LEAD}],
             "createdAt": "2026-11-13T16:00:00Z", "duration": 44},
        ],
    )
    assert card["angiNotes"]["text"] == "Two-story garage."
    assert card["angiNotes"]["empty"] is False
    assert len(card["recentMessages"]) == 2
    assert card["recentMessages"][0]["text"] == "Can we talk Thursday?"
    assert card["recentMessages"][0]["kind"] == "text"
    assert card["recentMessages"][1]["kind"] == "call"


def test_inbound_caller_is_the_other_party():
    from app.quo import inbound_caller
    call = {
        "id": "C1",
        "direction": "incoming",
        "phoneNumberId": "PNzFMgKCa1",
        "participants": [
            {"phoneNumber": "+14155550101"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    assert inbound_caller(call) == "+14155550101"
    # Explicit from wins.
    call["from"] = "+18135550102"
    assert inbound_caller(call) == "+18135550102"
    unknown = {
        "direction": "incoming",
        "participants": [
            {"phoneNumber": "+15559995999"},
            {"phoneNumber": "+14359903556"},
        ],
    }
    assert inbound_caller(unknown) == "+15559995999"
