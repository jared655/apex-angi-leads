import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, identity, quo


def test_jared_env_login_ignores_employee_session(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "EMPLOYEE_LOGIN", True)
    monkeypatch.setattr(config, "APEX_APP_JARED_EMAIL", "jared@example.com")
    monkeypatch.setattr(config, "APEX_APP_JARED_PASSWORD", "not-a-real-password")
    identity.save_session("employee-token", {"id": "user_other", "displayName": "Other"})
    assert identity.env_configured() is True
    assert identity.employee_required() is False
    assert identity.session_auth() is None


def test_employee_session_is_used_when_there_is_no_env_login(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "EMPLOYEE_LOGIN", True)
    monkeypatch.setattr(config, "APEX_APP_JARED_EMAIL", "")
    monkeypatch.setattr(config, "APEX_APP_JARED_PASSWORD", "")
    monkeypatch.setattr(config, "APEX_APP_EMAIL", "")
    monkeypatch.setattr(config, "APEX_APP_PASSWORD", "")
    assert identity.session_auth() is None
    identity.save_session("abc", {"id": "user_pat", "displayName": "Pat", "quoNumber": "+18015550100", "quoPhoneNumberId": "PNpat"})
    token, user = identity.session_auth()
    assert token == "abc"
    assert user["id"] == "user_pat"
    previous_pn = config.QUO_PHONE_NUMBER_ID
    previous_from = config.QUO_FROM_NUMBER
    monkeypatch.setattr(config, "QUO_PROXY", True)
    try:
        identity.apply_line(user)
        assert config.QUO_PHONE_NUMBER_ID == "PNpat"
        assert config.QUO_FROM_NUMBER == "+18015550100"
    finally:
        config.QUO_PHONE_NUMBER_ID = previous_pn
        config.QUO_FROM_NUMBER = previous_from


def test_quo_read_does_not_call_the_network_without_a_key_or_proxy(monkeypatch):
    monkeypatch.setattr(config, "QUO_API_KEY", "")
    monkeypatch.setattr(config, "QUO_PROXY", False)

    def explode(*_args, **_kwargs):
        raise AssertionError("Quo network was called")

    monkeypatch.setattr(quo.httpx, "Client", explode)
    with pytest.raises(quo.QuoError):
        quo._get("calls", {})
