"""Move today's Follow Ups into the dialer's "Calls for Today" bucket.

Run by the Windows scheduled task "Apex Dialer - Calls for Today" at 8:30 AM
(America/Denver) every day. Safe to run any number of times a day.

- If the dialer is running, it asks the dialer (POST /api/calls-today/move) so the
  open page updates right away.
- If the dialer is not running, it does the same move directly against the
  dialer's local database; the dialer shows the bucket next time it starts.

Nothing here places a call, sends a text, or changes a lead in the Apex app.
Prints one JSON line with the result (names only, no phone numbers) and appends
it to data/calls-today.log.
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

URL = "http://127.0.0.1:8787"
LOG = ROOT / "data" / "calls-today.log"


def _log(line: str) -> None:
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + line + "\n")
    except OSError:
        pass


def _server_up() -> bool:
    try:
        with urllib.request.urlopen(URL + "/health", timeout=2) as r:
            return 200 <= r.status < 300
    except Exception:
        return False


def via_server(source: str) -> dict:
    req = urllib.request.Request(
        f"{URL}/api/calls-today/move?source={source}",
        data=b"{}",
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        out = json.loads(r.read().decode("utf-8"))
    out["via"] = "dialer"
    return out


def direct(source: str) -> dict:
    from app.state import Dialer

    d = Dialer()
    out = d.move_todays_followups(source=source)
    out["via"] = "direct"
    return out


def main() -> int:
    source = "scheduled" if "--scheduled" in sys.argv else "manual"
    try:
        out = via_server(source) if _server_up() else direct(source)
        code = 0 if out.get("ok") else 1
    except Exception as e:  # never print secrets; only the error type/message
        out = {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}
        code = 1
    line = json.dumps(out, default=str)
    _log(line)
    print(line)
    return code


if __name__ == "__main__":
    sys.exit(main())
