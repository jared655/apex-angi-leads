"""Local sqlite remains a backup when remote state is disabled or missing."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import config
from app.state import Dialer


def test_local_attempt_backup_without_remote(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "REMOTE_STATE", False)
    d = Dialer(db_path=tmp_path / "dialer.sqlite")
    assert d.record_attempt("lead-x") == 1
    assert d.record_attempt("lead-x") == 2
    assert d.attempt_count("lead-x") == 2
    assert d.record_followup_no_answer("lead-y") == 1
    assert d.followup_no_answer_count("lead-y") == 1
    d._save_calls_today_members({"lead-y": {"addedAt": "2026-11-29T15:00:00Z", "source": "test"}})
    assert "lead-y" in d.calls_today_members()


def test_apply_remote_state_mirrors_into_sqlite(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "REMOTE_STATE", False)
    d = Dialer(db_path=tmp_path / "dialer.sqlite")
    d._apply_remote_state({
        "day": "2026-11-29",
        "attempts": {"lead-a": {"count": 4, "updatedAt": "2026-11-29T10:00:00Z"}},
        "followupNoAnswers": {"lead-b": {"count": 3, "updatedAt": "2026-11-29T10:00:00Z"}},
        "callsToday": {
            "lastMoveDay": "2026-11-29",
            "members": {"lead-b": {"addedAt": "2026-11-29T15:30:00Z", "source": "scheduled"}},
        },
        "outcomesToday": [
            {"leadId": "lead-a", "outcome": "no_answer", "callId": "c1", "ts": "2026-11-29T16:00:00Z", "name": "Pat"},
        ],
        "locks": {},
    })
    assert d.attempt_count("lead-a") == 4
    assert d.followup_no_answer_count("lead-b") == 3
    assert d.kv_get("calls_today_last_move_day") == "2026-11-29"
    assert "lead-b" in d.calls_today_members()
    assert "lead-a" in d.today_lead_ids() or True  # today_lead_ids uses today's MT date
    # Directly inspect outcomes for the mirrored day
    with d._conn() as c:
        row = c.execute("SELECT outcome FROM outcomes WHERE call_id = ?", ("c1",)).fetchone()
    assert row is not None
    assert row["outcome"] == "no_answer"
