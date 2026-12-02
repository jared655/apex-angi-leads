"""Extract shared dialer state from a local dialer.sqlite (office is authoritative).

Default is a dry run that prints counts only (no names or phone numbers) and
writes a JSON payload with phones stripped. Use --apply only after the Apex
API change is deployed and Jared is off calls. Never prints secrets.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _rows(conn: sqlite3.Connection, sql: str, params=()):
    conn.row_factory = sqlite3.Row
    return conn.execute(sql, params).fetchall()


def extract(sqlite_path: Path) -> dict:
    conn = sqlite3.connect(str(sqlite_path))
    try:
        attempts = [
            {"leadId": r["lead_id"], "count": int(r["count"] or 0), "updatedAt": r["updated_at"]}
            for r in _rows(conn, "SELECT lead_id, count, updated_at FROM attempts")
            if r["lead_id"]
        ]
        fu = []
        try:
            fu = [
                {"leadId": r["lead_id"], "count": int(r["count"] or 0), "updatedAt": r["updated_at"]}
                for r in _rows(conn, "SELECT lead_id, count, updated_at FROM followup_no_answers")
                if r["lead_id"]
            ]
        except sqlite3.OperationalError:
            pass
        kv = {r["k"]: r["v"] for r in _rows(conn, "SELECT k, v FROM kv")}
        members = []
        raw_members = kv.get("calls_today_members") or "{}"
        try:
            data = json.loads(raw_members)
        except Exception:
            data = {}
        if isinstance(data, dict):
            for lid, row in data.items():
                if not lid:
                    continue
                members.append({
                    "leadId": lid,
                    "addedAt": (row or {}).get("addedAt") or (row or {}).get("added_at"),
                    "source": (row or {}).get("source"),
                })
        outcomes = []
        try:
            for r in _rows(
                conn,
                "SELECT ts, day, lead_id, name, phone, outcome, duration, call_id, details_json, session_id "
                "FROM outcomes ORDER BY id",
            ):
                details = None
                if r["details_json"]:
                    try:
                        details = json.loads(r["details_json"])
                    except Exception:
                        details = None
                outcomes.append({
                    "ts": r["ts"],
                    "day": r["day"],
                    "leadId": r["lead_id"],
                    "name": r["name"],
                    "phone": r["phone"],
                    "outcome": r["outcome"],
                    "duration": r["duration"],
                    "callId": r["call_id"],
                    "details": details,
                    "sessionId": r["session_id"],
                })
        except sqlite3.OperationalError:
            pass
        return {
            "attempts": attempts,
            "followupNoAnswers": fu,
            "callsToday": {
                "lastMoveDay": kv.get("calls_today_last_move_day"),
                "members": members,
            },
            "outcomes": outcomes,
        }
    finally:
        conn.close()


def strip_phones(payload: dict) -> dict:
    out = json.loads(json.dumps(payload))
    for row in out.get("outcomes") or []:
        if isinstance(row, dict):
            row.pop("phone", None)
            row.pop("name", None)
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sqlite", type=Path, help="Path to office dialer.sqlite")
    parser.add_argument("--out", type=Path, help="Write payload JSON (phones stripped unless --include-phones)")
    parser.add_argument("--include-phones", action="store_true", help="Keep phone/name in the payload file")
    parser.add_argument("--apply", action="store_true", help="POST to the Apex API (requires deploy + credentials)")
    args = parser.parse_args()
    if not args.sqlite.is_file():
        print(f"sqlite not found: {args.sqlite}", file=sys.stderr)
        return 1
    payload = extract(args.sqlite)
    print(
        "extracted "
        f"attempts={len(payload['attempts'])} "
        f"followupNoAnswers={len(payload['followupNoAnswers'])} "
        f"callsTodayMembers={len(payload['callsToday']['members'])} "
        f"lastMoveDay={payload['callsToday']['lastMoveDay']!r} "
        f"outcomes={len(payload['outcomes'])}"
    )
    to_write = payload if args.include_phones else strip_phones(payload)
    if args.out:
        args.out.write_text(json.dumps(to_write, indent=2))
        print(f"wrote {args.out}")
    if args.apply:
        from app import remote_state
        result = remote_state.migrate(payload)
        if not result or not result.get("ok"):
            print("apply failed; local sqlite was not changed", file=sys.stderr)
            return 1
        imported = result.get("imported") or {}
        print(
            "migrated "
            f"attempts={imported.get('attempts')} "
            f"followupNoAnswers={imported.get('followupNoAnswers')} "
            f"callsTodayMembers={imported.get('callsTodayMembers')} "
            f"outcomes={imported.get('outcomes')}"
        )
    else:
        print("dry run only; pass --apply after the API is deployed and Jared is off calls")
    return 0


if __name__ == "__main__":
    sys.exit(main())
