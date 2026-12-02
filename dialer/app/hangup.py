"""Optional: hang up the active Quo desktop call when Jared presses "This is voicemail".

There is NO Quo API or deep link that ends a normal call (the API is read-only for calls;
`openphone://` only supports dial and message, and `cancel-agent-call` is for Sona AI calls).
The only supported way is the Quo desktop app's own hang-up keyboard shortcut, so this module
brings the Quo window forward, sends that one shortcut with Windows SendInput (plain ctypes,
no AutoHotkey), and puts focus back where it was.

OFF by default (HANGUP_ON_VOICEMAIL=0). Windows only. It never types anything unless the Quo
window really became the foreground window first.
"""

from __future__ import annotations

import logging
import sys
import time

from . import config

log = logging.getLogger("apex-dialer.hangup")

_VK = {"ctrl": 0x11, "control": 0x11, "shift": 0x10, "alt": 0x12, "win": 0x5B}


def parse_hotkey(spec: str) -> list[int]:
    """'ctrl+shift+h' -> virtual-key codes [0x11, 0x10, 0x48]. Raises ValueError on junk."""
    keys: list[int] = []
    for part in (spec or "").lower().replace(" ", "").split("+"):
        if not part:
            continue
        if part in _VK:
            keys.append(_VK[part])
        elif len(part) == 1 and part.isalnum():
            keys.append(ord(part.upper()))
        elif part.startswith("f") and part[1:].isdigit() and 1 <= int(part[1:]) <= 12:
            keys.append(0x70 + int(part[1:]) - 1)
        else:
            raise ValueError(f"Unsupported hotkey part: {part!r}")
    if len(keys) < 2:
        raise ValueError("Hotkey needs at least one modifier and one key")
    return keys


def hangup_active_call() -> dict:
    """Send the Quo hang-up shortcut. Never raises; returns {ok, reason}."""
    if not sys.platform.startswith("win"):
        return {"ok": False, "reason": "unsupported_platform"}
    try:
        keys = parse_hotkey(config.HANGUP_HOTKEY)
        return _windows_hangup(keys)
    except Exception as e:  # never let a hang-up problem break the status change
        log.exception("hang-up failed")
        return {"ok": False, "reason": f"error: {type(e).__name__}"}


def _windows_hangup(keys: list[int]) -> dict:  # pragma: no cover - needs a real Windows desktop
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    quo_exes = {n.lower() for n in config.HANGUP_QUO_PROCESSES}
    skip_fg = {n.lower() for n in config.HANGUP_SKIP_IF_FOREGROUND}

    def exe_of(hwnd) -> str:
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        h = kernel32.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(520)
            size = wintypes.DWORD(520)
            if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                return buf.value.replace("/", "\\").rsplit("\\", 1)[-1].lower()
            return ""
        finally:
            kernel32.CloseHandle(h)

    fg = user32.GetForegroundWindow()
    if fg and exe_of(fg) in skip_fg:
        return {"ok": False, "reason": "skipped_foreground_app"}

    found: list[int] = []
    EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(hwnd, _lp):
        if user32.IsWindowVisible(hwnd) and user32.GetWindowTextLengthW(hwnd) > 0 and exe_of(hwnd) in quo_exes:
            found.append(hwnd)
        return True

    user32.EnumWindows(EnumProc(cb), 0)
    if not found:
        return {"ok": False, "reason": "quo_window_not_found"}
    target = found[0]

    if user32.IsIconic(target):
        user32.ShowWindow(target, 9)  # SW_RESTORE
    me = kernel32.GetCurrentThreadId()
    fg_thread = user32.GetWindowThreadProcessId(fg, None) if fg else 0
    attached = bool(fg_thread and fg_thread != me and user32.AttachThreadInput(me, fg_thread, True))
    try:
        user32.SetForegroundWindow(target)
    finally:
        if attached:
            user32.AttachThreadInput(me, fg_thread, False)
    time.sleep(0.2)
    if user32.GetForegroundWindow() != target:
        return {"ok": False, "reason": "could_not_focus_quo"}  # type nothing into the wrong window

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                    ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

    class _U(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT), ("pad", ctypes.c_byte * 32)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", wintypes.DWORD), ("u", _U)]

    def send(vk: int, up: bool) -> None:
        inp = INPUT(type=1, u=_U(ki=KEYBDINPUT(vk, 0, 0x0002 if up else 0, 0, 0)))
        user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))

    for vk in keys:
        send(vk, False)
    for vk in reversed(keys):
        send(vk, True)
    time.sleep(0.15)
    if fg and fg != target:
        user32.SetForegroundWindow(fg)  # give focus back
    return {"ok": True, "reason": "sent"}
