"""Per-employee dialer sign-in. Jared's .env login wins when it is configured."""

from __future__ import annotations

import json
from typing import Any

from . import config


def env_configured() -> bool:
    return bool(
        (config.APEX_APP_JARED_EMAIL and config.APEX_APP_JARED_PASSWORD)
        or (config.APEX_APP_EMAIL and config.APEX_APP_PASSWORD)
    )


def session_path():
    return config.DATA_DIR / "employee_session.json"


def load_session() -> dict[str, Any] | None:
    path = session_path()
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or not data.get("token"):
        return None
    return data


def save_session(token: str, user: dict) -> None:
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    session_path().write_text(json.dumps({"token": token, "user": user}), encoding="utf-8")


def clear_session() -> None:
    try:
        session_path().unlink()
    except OSError:
        pass


def employee_required() -> bool:
    return bool(config.EMPLOYEE_LOGIN and not env_configured())


def session_auth() -> tuple[str, dict] | None:
    """Token for the signed-in employee. Unused when Jared's .env login is set or the flag is off."""
    if not config.EMPLOYEE_LOGIN or env_configured():
        return None
    data = load_session()
    if not data:
        return None
    return str(data["token"]), data.get("user") or {}


def apply_line(user: dict | None) -> None:
    """Point Quo filters at this employee's line. Only when the proxy flag is on."""
    if not config.QUO_PROXY or not user:
        return
    pn = user.get("quoPhoneNumberId") or ""
    number = user.get("quoNumber") or ""
    if pn:
        config.QUO_PHONE_NUMBER_ID = pn
    if number:
        config.QUO_FROM_NUMBER = number
