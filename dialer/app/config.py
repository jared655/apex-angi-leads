"""Environment configuration. Secret values are never logged or returned to clients."""

from __future__ import annotations

import os
from pathlib import Path

# App root (folder that contains app/, static/, and the optional .env).
ROOT = Path(__file__).resolve().parent.parent


def _load_dotenv() -> None:
    """Load ROOT/.env into os.environ without overriding real env vars.

    A tiny fallback is used if python-dotenv is not installed, so a
    missing dependency cannot expose a missing-config failure as a crash
    at import time. Values are never logged.

    Tests set DIALER_SKIP_DOTENV=1 (see tests/conftest.py) so a developer's
    real .env is never read and nothing is sent at the production API.
    """
    if os.environ.get("DIALER_SKIP_DOTENV") == "1":
        return
    path = ROOT / ".env"
    try:
        from dotenv import load_dotenv

        load_dotenv(path, override=False)
        return
    except ImportError:
        pass
    if not path.is_file():
        return
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in (chr(34), chr(39)):
            val = val[1:-1]
        if key and key not in os.environ:
            os.environ[key] = val


_load_dotenv()


def _s(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def _b(name: str, default: bool = False) -> bool:
    v = _s(name, "1" if default else "0").lower()
    return v in {"1", "true", "yes", "on"}


# Tests always talk to a local stand-in, even if the shell already exported the live URL.
if os.environ.get("DIALER_SKIP_DOTENV") == "1":
    APEX_API_BASE = "http://127.0.0.1:9/api"
else:
    APEX_API_BASE = _s("APEX_API_BASE", "https://apex-angi-leads-api.fly.dev/api").rstrip("/")
APEX_APP_EMAIL = _s("APEX_APP_EMAIL")
APEX_APP_PASSWORD = _s("APEX_APP_PASSWORD")
APEX_APP_JARED_EMAIL = _s("APEX_APP_JARED_EMAIL")
APEX_APP_JARED_PASSWORD = _s("APEX_APP_JARED_PASSWORD")

QUO_API_KEY = _s("QUO_API_KEY")
QUO_PHONE_NUMBER_ID = _s("QUO_PHONE_NUMBER_ID", "PNzFMgKCa1")
QUO_FROM_NUMBER = _s("QUO_FROM_NUMBER", "+14359903556")
QUO_WEBHOOK_KEY = _s("QUO_WEBHOOK_KEY")
# Legacy OpenPhone host is what existing Apex scripts use; new host is api.quo.com.
QUO_API_BASES = [
    b
    for b in [
        _s("QUO_API_BASE"),
        "https://api.quo.com",
        "https://api.openphone.com/v1",
    ]
    if b
]

DIALER_PASSWORD = _s("DIALER_PASSWORD")
SESSION_SECRET = _s("SESSION_SECRET") or "change-me-in-production-please"
NOTION_TOKEN = _s("NOTION_TOKEN")
NOTION_DATA_SOURCE_ID = _s(
    "NOTION_DATA_SOURCE_ID", "d7ce6308-5da3-44f1-b26d-daf0e6e8e7d7"
)

DRY_RUN = _b("DRY_RUN", False)
# Local PC mode binds only to the loopback interface. A .env on Jared's
# machine sets LOCAL_MODE=1, HOST=127.0.0.1, PORT=8787.
LOCAL_MODE = _b("LOCAL_MODE", False)
HOST = _s("HOST", "127.0.0.1" if LOCAL_MODE else "0.0.0.0")
PORT = int(_s("PORT", "8787" if LOCAL_MODE else "8080") or "8080")
PUBLIC_URL = _s("PUBLIC_URL").rstrip("/")
_data = _s("DATA_DIR")
DATA_DIR = Path(_data).expanduser().resolve() if _data else (ROOT / "data")

JARED_CLAIMED_BY = "user_jared"
COUNTDOWN_SECONDS = 5
POLL_SECONDS = 2.0
# How often to refresh the unclaimed New Leads inbox.
NEW_LEADS_POLL_SECONDS = 20
# Give Quo a moment to create the call record after the deep link opens.
DIAL_GRACE_SECONDS = 8
# If no call record appears, wait for a manual mark rather than auto-skipping.
CALL_DETECT_TIMEOUT_SECONDS = 90

# Never call or text these people. Match on name (case-insensitive) and, when known, phone.
DO_NOT_CONTACT_NAMES = (
    "Christopher Espinoza",
    "Vanessa Lindskog",
    "Susan Bauckham",
    "P Taggart",
    "Lori Rampton",
)

# Notion statuses that mean this person is already a paying / active client.
CURRENT_CLIENT_STATUSES = {
    "Sold",
    "Information Gathered",
    "IC Set",
    "Awaiting Client Response",
    "Final Set",
    "Final Payment",
    "Final Client Review",
    "Post Revisions",
    "Title 24",
    "Revisions",
    "Closed Won",
}

MOUNTAIN = "America/Denver"

# After this many no-answer / voicemail attempts, auto-move the lead to Lost (no SMS).
NO_ANSWER_LOST_AFTER = 10

# Optional: when Jared presses "This is voicemail", send the Quo desktop app's hang-up
# shortcut to end the call (Windows only; see app/hangup.py). OFF unless turned on in .env.
HANGUP_ON_VOICEMAIL = _b("HANGUP_ON_VOICEMAIL", False)
# Quo's documented hang-up shortcut is Shift+Cmd+H on Mac; the Windows equivalent is assumed
# to be Ctrl+Shift+H. Verify in Quo's call window tooltip before enabling.
HANGUP_HOTKEY = _s("HANGUP_HOTKEY", "ctrl+shift+h")
HANGUP_QUO_PROCESSES = [x.strip() for x in _s("HANGUP_QUO_PROCESSES", "Quo.exe,OpenPhone.exe").split(",") if x.strip()]
# Never steal focus from these apps (e.g. OBS while streaming).
HANGUP_SKIP_IF_FOREGROUND = [x.strip() for x in _s("HANGUP_SKIP_IF_FOREGROUND", "obs64.exe,obs32.exe").split(",") if x.strip()]

# How often a running dialer re-fetches Apex lists + shared dialer state (seconds).
LIST_REFRESH_SECONDS = int(_s("LIST_REFRESH_SECONDS", "25") or "25")
# Short lock so two PCs do not auto-dial the same lead at once.
DIAL_LOCK_SECONDS = int(_s("DIAL_LOCK_SECONDS", "120") or "120")
# 1 (default) = use the Apex app as source of truth for shared dialer state.
REMOTE_STATE = _b("REMOTE_STATE", True)

# Employee PCs set EMPLOYEE_LOGIN=1 and do not put a Quo key or Jared's password in .env.
# Off by default so Jared's two PCs keep using APEX_APP_JARED_EMAIL.
EMPLOYEE_LOGIN = _b("EMPLOYEE_LOGIN", False)
# When on, and QUO_API_KEY is empty, call/text history is read through the Fly API.
QUO_PROXY = _b("QUO_PROXY", False)
# When on, after-call buttons use POST /leads/:id/call-outcome (server rules). Off keeps today's dialer rules.
USE_SERVER_OUTCOMES = _b("USE_SERVER_OUTCOMES", False)
