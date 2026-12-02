"""Headless-Chrome regression test: the Follow Up date field must not be rebuilt by refreshes.

Bug: choosing Follow Up after a call (or on the open-lead card) and then reaching for the
date picker/dropdown made it close, because every SSE/poll refresh rewrote the card and
form DOM under it. The page now skips refreshes while a form is open, Esc inside the form
no longer closes the card, and quick date chips pick a date in one click.

Skipped automatically when Playwright or Chrome are not installed.
"""
import os
import shutil
import socket
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

sync_api = pytest.importorskip("playwright.sync_api")
CHROME = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
if not CHROME:
    pytest.skip("Chrome not installed", allow_module_level=True)

import uvicorn  # noqa: E402

from app import config  # noqa: E402
from app.state import Dialer  # noqa: E402
from test_pipeline import _pipe, _wire, _spy_status  # noqa: E402

COUNT_JS = """
window.__m = 0;
new MutationObserver((ms) => {
  for (const m of ms) {
    const t = m.target;
    if (t.closest && (t.closest('#answered-overlay') || t.closest('#lead-viewer'))) window.__m++;
  }
}).observe(document.body, {subtree: true, childList: true, attributes: true, characterData: true});
"""


@pytest.fixture()
def server(tmp_path, monkeypatch):
    store = {"pipe": _pipe()}
    _wire(monkeypatch, pipe_fn=lambda: store["pipe"])
    monkeypatch.setattr("app.leads.fetch_archive", lambda *a, **k: [])
    live = []
    _spy_status(monkeypatch, store, live)  # never touches the real Apex app
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "LOCAL_MODE", True)
    monkeypatch.setattr(config, "HOST", "127.0.0.1")
    from app import main
    d = Dialer(db_path=tmp_path / "ff.sqlite")
    monkeypatch.setattr(main, "dialer", d)
    d.refresh_lists()
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    srv = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=port, log_level="warning"))
    th = threading.Thread(target=srv.run, daemon=True)
    th.start()
    for _ in range(100):
        if srv.started:
            break
        time.sleep(0.1)
    stop = threading.Event()

    def ticker():  # the routine refresh traffic the real dialer produces
        while not stop.is_set():
            time.sleep(0.5)
            try:
                d._emit("log", d.snapshot())
                d._emit("queue", d.snapshot())
            except Exception:
                pass

    threading.Thread(target=ticker, daemon=True).start()
    yield {"url": f"http://127.0.0.1:{port}/", "dialer": d, "live": live}
    stop.set()
    srv.should_exit = True
    th.join(timeout=5)
    d.shutdown()


def _after_call(d):
    for i in range(4):
        d.stop()
        d.start("pc-1")
        d.countdown_ends_at = time.time() - 1
        d.fire_countdown_if_due()
        d.confirm_dialed("pc-1")
        d.on_call_update({"id": f"AC-ff{i}", "direction": "outgoing", "status": "completed",
                          "completedAt": datetime.now(timezone.utc).isoformat(), "duration": 8}, source="test")
        if d.snapshot()["awaitingStatus"]:
            return
    raise AssertionError("could not reach the after-call state")


def _page(p, url):
    b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
    pg = b.new_page(viewport={"width": 1280, "height": 900})
    pg.route("**/api/set-status", lambda r: r.abort())  # belt and braces: nothing is ever sent
    pg.route("**/api/call-one", lambda r: r.abort())
    pg.goto(url)
    return b, pg


def test_after_call_follow_up_form_survives_refreshes(server):
    _after_call(server["dialer"])
    with sync_api.sync_playwright() as p:
        b, pg = _page(p, server["url"])
        pg.wait_for_selector("#answered-overlay.show", timeout=15000)
        pg.click("#btn-status-fu")
        pg.wait_for_selector("#fu-date:visible")
        pg.click("#fu-date")
        pg.evaluate(COUNT_JS)
        node = pg.evaluate_handle("document.getElementById('fu-date')")
        pg.wait_for_timeout(4000)  # ~8 refresh ticks
        assert pg.evaluate("window.__m") == 0, "refreshes rewrote the open card/form"
        assert pg.evaluate("(n) => n === document.getElementById('fu-date') && n.isConnected", node)
        assert pg.evaluate("document.activeElement.id") == "fu-date"
        # Esc inside the date field must not throw the form away
        pg.keyboard.press("Escape")
        pg.wait_for_timeout(200)
        assert pg.is_visible("#answered-overlay.show") and pg.is_visible("#fu-date")
        # A backdrop click while the form is open must not close the card
        pg.mouse.click(4, 300)
        pg.wait_for_timeout(200)
        assert pg.is_visible("#answered-overlay.show") and pg.is_visible("#fu-date")
        # Quick chips pick a date in one click
        pg.click('#fu-chips [data-add="3"]')
        assert pg.input_value("#fu-date") != ""
        assert "9:00 AM MT" in pg.inner_text("#fu-chips .fu-picked")
        b.close()
    assert server["live"] == []  # nothing reached the Apex status API


def test_open_lead_card_follow_up_form_survives_refreshes(server):
    with sync_api.sync_playwright() as p:
        b, pg = _page(p, server["url"])
        pg.wait_for_selector("#queue-list [data-lead-id]", timeout=15000)
        lid = pg.evaluate("document.querySelector('#queue-list [data-lead-id]').dataset.leadId")
        pg.click(f'#queue-list [data-lead-id="{lid}"]')
        pg.wait_for_selector("#lead-viewer.show")
        pg.wait_for_function("!document.querySelector('.lv-loading')", timeout=15000)
        pg.click("#lv-fu")
        pg.wait_for_selector("#lv-fu-date:visible")
        pg.click("#lv-fu-date")
        pg.evaluate(COUNT_JS)
        pg.wait_for_timeout(4000)
        assert pg.evaluate("window.__m") == 0, "refreshes rewrote the open lead card/form"
        assert pg.evaluate("document.activeElement.id") == "lv-fu-date"
        pg.keyboard.press("Escape")
        pg.wait_for_timeout(200)
        assert pg.is_visible("#lead-viewer.show") and pg.is_visible("#lv-fu-date")
        pg.click('#lv-fu-chips [data-add="1"]')
        assert pg.input_value("#lv-fu-date") != ""
        # Back out; the page catches up with the refreshes it skipped
        pg.click("#lv-fu-cancel")
        assert pg.is_visible("#lv-fu")
        b.close()
    assert server["live"] == []
