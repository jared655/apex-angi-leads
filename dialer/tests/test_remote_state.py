"""Shared dialer-state helpers and in-call lock skip reasons. No live API calls."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import leads
from app import remote_state


def test_locked_lead_ids_skips_own_session():
    state = {
        "locks": {
            "lead-a": {"sessionId": "office", "until": "2099-01-01T00:00:00Z"},
            "lead-b": {"sessionId": "home", "until": "2099-01-01T00:00:00Z"},
        }
    }
    assert remote_state.locked_lead_ids(state, except_session="office") == {"lead-b"}
    assert remote_state.locked_lead_ids(state, except_session="home") == {"lead-a"}
    assert remote_state.locked_lead_ids(state) == {"lead-a", "lead-b"}
    assert remote_state.locked_lead_ids(None) == set()


def test_outcome_lead_ids_ignores_inbound_and_canceled():
    state = {
        "outcomesToday": [
            {"leadId": "a", "outcome": "no_answer"},
            {"leadId": "b", "outcome": "canceled"},
            {"leadId": "c", "outcome": "follow_up", "details": {"direction": "inbound"}},
            {"leadId": "d", "outcome": "dialed"},
            {"outcome": "sold"},
        ]
    }
    assert remote_state.outcome_lead_ids(state) == {"a", "d"}


def test_in_call_blocks_auto_queue_not_dnc():
    lead = {"id": "lead-a", "customerName": "Pat Example", "phone": "4355550100"}
    assert leads.auto_queue_block_reason(lead, locked_ids={"lead-a"}) == "in_call"
    assert leads.auto_queue_block_reason(lead, locked_ids={"other"}) is None
    assert leads.skip_reason_label("in_call") == "Already being called on another PC"


def test_put_calls_today_payload_shape():
    # Just ensure the helper builds members list; post is mocked.
    captured = {}

    def fake_post(path, body, client=None):
        captured["path"] = path
        captured["body"] = body
        return {"ok": True}

    original = remote_state.post
    remote_state.post = fake_post  # type: ignore
    try:
        remote_state.put_calls_today(
            {"lead-1": {"addedAt": "2026-11-29T15:00:00Z", "source": "scheduled"}},
            "2026-11-29",
            mode="replace",
        )
    finally:
        remote_state.post = original
    assert captured["path"] == "calls-today"
    assert captured["body"]["lastMoveDay"] == "2026-11-29"
    assert captured["body"]["members"][0]["leadId"] == "lead-1"
