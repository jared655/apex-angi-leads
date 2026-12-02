"""Start the Apex Dialer locally (hidden) and open it in Google Chrome.

If the server is already running on 127.0.0.1, this only opens the page.
Pass --no-browser when launch.vbs will open Chrome itself.
Nothing in this launcher places a call or sends a text.
"""
from __future__ import annotations

import os
import sys
import time
import traceback
import urllib.request
import webbrowser
from pathlib import Path

# Make sure we run from the app root, with the venv's site-packages.
ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

LOG = ROOT / "data" / "server.log"
HOST = "127.0.0.1"
PORT = 8787
URL = f"http://{HOST}:{PORT}"
HEALTH = f"{URL}/health"
CREATE_NO_WINDOW = 0x08000000
DETACHED = 0x00000008


def _log(msg: str) -> None:
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
    except OSError:
        pass


def _alert(title: str, msg: str) -> None:
    """Show a Windows message box (works even when launched with pythonw)."""
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(0, msg, title, 0x10)
    except Exception:
        _log(f"ALERT {title}: {msg}")


def healthy() -> bool:
    try:
        with urllib.request.urlopen(HEALTH, timeout=1.5) as r:
            return 200 <= r.status < 300
    except Exception:
        return False


def venv_python() -> Path:
    if os.name == "nt":
        return ROOT / ".venv" / "Scripts" / "python.exe"
    return ROOT / ".venv" / "bin" / "python"


def start_server() -> None:
    py = venv_python()
    if not py.is_file():
        raise FileNotFoundError(
            f"The Python environment is missing at {py}. Re-run the installer, or tell Grok Bot."
        )
    LOG.parent.mkdir(parents=True, exist_ok=True)
    # Let the app read HOST/PORT from .env; pass them as well so a bad .env
    # cannot accidentally bind a public interface.
    env = os.environ.copy()
    env.setdefault("HOST", HOST)
    env.setdefault("PORT", str(PORT))
    env.setdefault("LOCAL_MODE", "1")
    popen_kw = dict(
        args=[
            str(py),
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            HOST,
            "--port",
            str(PORT),
            "--log-level",
            "info",
        ],
        cwd=str(ROOT),
        env=env,
        close_fds=True,
    )
    if os.name == "nt":
        # Hidden console, survives closing the browser.
        import subprocess

        with LOG.open("a", encoding="utf-8") as logf:
            logf.write(time.strftime("%Y-%m-%d %H:%M:%S ") + "starting server\n")
            logf.flush()
            subprocess.Popen(
                **popen_kw,
                stdout=logf,
                stderr=subprocess.STDOUT,
                creationflags=CREATE_NO_WINDOW | DETACHED,
                stdin=subprocess.DEVNULL,
            )
    else:
        import subprocess

        with LOG.open("a", encoding="utf-8") as logf:
            subprocess.Popen(
                **popen_kw,
                stdout=logf,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                stdin=subprocess.DEVNULL,
            )


def wait_until_up(seconds: float = 20.0) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        if healthy():
            return True
        time.sleep(0.25)
    return False


def find_chrome() -> Path | None:
    """Return chrome.exe from the usual Windows locations, or None."""
    candidates: list[Path] = []
    pf = os.environ.get("ProgramFiles") or r"C:\Program Files"
    pfx = os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)"
    local = os.environ.get("LOCALAPPDATA") or ""
    candidates += [
        Path(pf) / "Google" / "Chrome" / "Application" / "chrome.exe",
        Path(pfx) / "Google" / "Chrome" / "Application" / "chrome.exe",
    ]
    if local:
        candidates.append(Path(local) / "Google" / "Chrome" / "Application" / "chrome.exe")
    if os.name == "nt":
        try:
            import winreg

            for root, sub in (
                (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"),
                (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"),
                (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"),
            ):
                try:
                    with winreg.OpenKey(root, sub) as key:
                        val, _ = winreg.QueryValueEx(key, "")
                    if val:
                        candidates.insert(0, Path(val))
                except OSError:
                    pass
        except Exception:
            pass
    seen: set[str] = set()
    for path in candidates:
        try:
            resolved = str(path.resolve()) if path.exists() else ""
        except OSError:
            resolved = ""
        if resolved and resolved.lower() not in seen and Path(resolved).is_file():
            return Path(resolved)
        seen.add(resolved.lower())
    return None


def open_page() -> None:
    """Open the dialer in Google Chrome; fall back to the default browser."""
    import subprocess

    chrome = find_chrome()
    if chrome is not None:
        _log(f"opening in Chrome ({chrome.name})")
        if os.name == "nt":
            # Do not use CREATE_NO_WINDOW — that would hide Chrome itself.
            subprocess.Popen(
                [str(chrome), URL],
                close_fds=True,
                creationflags=DETACHED,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            subprocess.Popen([str(chrome), URL], start_new_session=True)
        return
    _log("Chrome not found; falling back to the default browser")
    webbrowser.open(URL)


def main() -> int:
    try:
        no_browser = "--no-browser" in sys.argv
        already = healthy()
        if already:
            _log("server already running" + ("" if no_browser else "; opening Chrome"))
        else:
            _log("server not running; starting")
            start_server()
            if not wait_until_up():
                _alert(
                    "Apex Dialer",
                    "The dialer did not start. The log is in the ApexDialer\\data folder. "
                    "You can also tell Grok Bot and I'll take a look.",
                )
                return 1
        if not no_browser:
            open_page()
        return 0
    except Exception:
        _log(traceback.format_exc())
        _alert("Apex Dialer", "Could not start the dialer. Check ApexDialer\\data\\server.log, or tell Grok Bot.")
        return 1


if __name__ == "__main__":
    sys.exit(main())
