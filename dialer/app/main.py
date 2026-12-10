"""Apex power-dialer HTTP app. Shared Start/Stop for phone and PC."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.sessions import SessionMiddleware

from . import config
from . import leads as leadsmod
from . import quo
from .state import Dialer

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("dialer")

STATIC = Path(__file__).resolve().parent.parent / "static"
dialer = Dialer()


@asynccontextmanager
async def lifespan(app: FastAPI):
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    log.info(
        "dialer up local_mode=%s bind=%s:%s dry_run=%s quo=%s notion=%s apex=%s",
        config.LOCAL_MODE,
        config.HOST,
        config.PORT,
        config.DRY_RUN,
        bool(config.QUO_API_KEY),
        bool(config.NOTION_TOKEN),
        bool(config.APEX_APP_EMAIL or config.APEX_APP_JARED_EMAIL),
    )

    def _boot() -> None:
        try:
            # Safety net for the 8:30 AM Calls for Today move: if it has not run
            # yet today, run it now (it refreshes the lists itself).
            if dialer.maybe_daily_move(source="startup") is None:
                dialer.refresh_lists()
        except Exception:
            log.exception("boot refresh / calls-for-today move")
            try:
                dialer.refresh_lists()
            except Exception:
                log.exception("boot refresh")
        try:
            dialer._ensure_poller()
        except Exception:
            log.exception("boot poller")

    threading.Thread(target=_boot, name="boot-refresh", daemon=True).start()
    yield
    dialer.shutdown()


app = FastAPI(title="Apex Power Dialer", docs_url=None, redoc_url=None, lifespan=lifespan)
app.add_middleware(
    SessionMiddleware,
    secret_key=config.SESSION_SECRET,
    same_site="lax",
    https_only=False,  # local http; Fly terminates TLS in front
    session_cookie="apex_dialer",
    max_age=60 * 60 * 14,
)


@app.middleware("http")
async def refuse_non_local(request: Request, call_next):
    """When bound to loopback, reject anything that is not a local request."""
    if _loopback_only() and not is_local_request(request):
        return JSONResponse(
            {"error": "This dialer only accepts connections from this computer."},
            status_code=403,
        )
    response = await call_next(request)
    path = request.url.path or ""
    if path == "/" or path.endswith((".html", ".js", ".css")) or path.endswith("sw.js"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
    return response


_LOCAL_IPS = {"127.0.0.1", "::1", "::ffff:127.0.0.1"}
_LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


def _loopback_only() -> bool:
    """True for the local PC install: bound to loopback, no password gate."""
    return bool(config.LOCAL_MODE or config.HOST in {"127.0.0.1", "::1"})


def _request_hostname(request: Request) -> str:
    raw = (request.headers.get("host") or "").strip().lower()
    if raw.startswith("["):
        end = raw.find("]")
        return raw[: end + 1] if end != -1 else raw
    # host:port (IPv4 or localhost)
    if raw.count(":") == 1:
        return raw.split(":", 1)[0]
    return raw


def is_local_request(request: Request) -> bool:
    """Trust the socket peer, not X-Forwarded-For. Host header must also be local."""
    peer = (request.client.host if request.client else "") or ""
    peer = peer.lower().strip()
    host = _request_hostname(request)
    return peer in (_LOCAL_IPS | {"localhost"}) and host in _LOCAL_HOSTS


def _authed(request: Request) -> bool:
    # Local PC mode: any request that actually came from this machine is allowed.
    # Apex credentials are used only server-side to load leads, never as a login.
    if _loopback_only():
        return is_local_request(request)
    return bool(request.session.get("user"))


def _need_auth(request: Request) -> JSONResponse | None:
    if _authed(request):
        return None
    if _loopback_only():
        return JSONResponse(
            {"error": "This dialer only accepts connections from this computer."},
            status_code=403,
        )
    return JSONResponse({"error": "auth_required"}, status_code=401)


@app.get("/health")
def health():
    return {
        "ok": True,
        "dryRun": config.DRY_RUN,
        "localMode": config.LOCAL_MODE,
        "quo": bool(config.QUO_API_KEY),
        "notion": bool(config.NOTION_TOKEN),
        "apex": bool(config.APEX_APP_EMAIL or config.APEX_APP_JARED_EMAIL),
    }


@app.get("/")
def index(request: Request):
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache, no-store, must-revalidate"})


@app.post("/api/login")
async def login(request: Request):
    # Local PC mode has no login screen; this endpoint is unused.
    if _loopback_only():
        if not is_local_request(request):
            return JSONResponse({"error": "local_only"}, status_code=403)
        return {"ok": True, "user": {"email": "local"}, "localMode": True, "noPassword": True}
    body = await request.json()
    email = (body.get("email") or "").strip()
    password = body.get("password") or ""
    if not password:
        return JSONResponse({"error": "Password required."}, status_code=400)

    ok = False
    who = None
    # 1) Shared dialer password, if configured.
    if config.DIALER_PASSWORD and secrets.compare_digest(password, config.DIALER_PASSWORD):
        ok = True
        who = email or "jared"
    # 2) Apex app login, so Jared can use the password he already has.
    if not ok:
        # If no email given, try Jared's known accounts — the password is what matters.
        candidates = []
        if email:
            candidates.append(email)
        for e in (config.APEX_APP_JARED_EMAIL, config.APEX_APP_EMAIL):
            if e and e not in candidates:
                candidates.append(e)
        for e in candidates:
            if leadsmod.verify_apex_login(e, password):
                ok = True
                who = e
                break
    if not ok:
        return JSONResponse({"error": "That password didn't work."}, status_code=401)
    request.session["user"] = {"email": who}
    return {"ok": True, "user": {"email": who}}


@app.get("/api/employee-auth")
def employee_auth():
    from . import identity

    session = identity.load_session() if identity.employee_required() else None
    user = (session or {}).get("user")
    return {
        "required": identity.employee_required(),
        "loggedIn": bool(session),
        "user": user,
        "envLogin": identity.env_configured(),
    }


@app.post("/api/employee-login")
async def employee_login(request: Request):
    from . import identity

    if identity.env_configured() and not config.EMPLOYEE_LOGIN:
        return {"ok": True, "mode": "env"}
    body = await request.json()
    identifier = (body.get("identifier") or body.get("email") or "").strip()
    password = body.get("password") or ""
    if not identifier or not password:
        return JSONResponse({"error": "Enter your Quo number or name, and a password."}, status_code=400)
    try:
        with httpx.Client() as client:
            response = client.post(
                f"{config.APEX_API_BASE}/auth/login",
                json={"identifier": identifier, "password": password},
                timeout=30,
            )
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": f"Could not reach APEX: {type(exc).__name__}"}, status_code=502)
    data = response.json() if response.content else {}
    if response.status_code >= 400 or not data.get("token"):
        return JSONResponse({"error": data.get("error") or "That login didn't work."}, status_code=401)
    identity.save_session(data["token"], data.get("user") or {})
    identity.apply_line(data.get("user") or {})
    return {"ok": True, "user": data.get("user")}


@app.post("/api/employee-onboarding")
async def employee_onboarding(request: Request):
    body = await request.json()
    step = body.get("step") or "start"
    path = "/auth/onboarding/start" if step == "start" else "/auth/onboarding/finish"
    payload = {k: v for k, v in body.items() if k != "step"}
    try:
        with httpx.Client() as client:
            response = client.post(f"{config.APEX_API_BASE}{path}", json=payload, timeout=30)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": f"Could not reach APEX: {type(exc).__name__}"}, status_code=502)
    data = response.json() if response.content else {}
    if response.status_code >= 400:
        return JSONResponse({"error": data.get("error") or "Onboarding failed."}, status_code=response.status_code)
    if data.get("token"):
        from . import identity

        identity.save_session(data["token"], data.get("user") or {})
        identity.apply_line(data.get("user") or {})
    return data


@app.post("/api/employee-logout")
def employee_logout():
    from . import identity

    identity.clear_session()
    return {"ok": True}


@app.post("/api/logout")
async def logout(request: Request):
    request.session.clear()
    # Local mode has no login wall; logging out is a no-op for access.
    return {"ok": True, "localMode": _loopback_only()}


@app.get("/api/me")
def me(request: Request):
    if not _authed(request):
        return JSONResponse({"error": "auth_required"}, status_code=401)
    return {
        "user": request.session.get("user") or ({"email": "local"} if _loopback_only() else None),
        "quoConfigured": bool(config.QUO_API_KEY),
        "notionConfigured": bool(config.NOTION_TOKEN),
        "dryRun": config.DRY_RUN,
        "fromNumber": config.QUO_FROM_NUMBER,
        "countdownSeconds": config.COUNTDOWN_SECONDS,
        "localMode": config.LOCAL_MODE,
        "noPassword": _loopback_only(),
        "host": config.HOST,
        "port": config.PORT,
    }


@app.get("/api/state")
def get_state(request: Request):
    if (err := _need_auth(request)):
        return err
    return dialer.snapshot()


@app.post("/api/refresh")
def refresh(request: Request):
    if (err := _need_auth(request)):
        return err
    try:
        counts = dialer.refresh_lists()
        return {"ok": True, **counts, "state": dialer.snapshot()}
    except Exception:
        log.exception("refresh failed")
        return JSONResponse({"error": "Could not load leads."}, status_code=502)


@app.post("/api/dial-list")
async def set_dial_list(request: Request):
    if (err := _need_auth(request)):
        return err
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    name = (body or {}).get("list") or (body or {}).get("dialList")
    try:
        return dialer.set_dial_list(name)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=400)


@app.get("/api/calls-today")
def calls_today_status(request: Request):
    if (err := _need_auth(request)):
        return err
    return dialer.calls_today_status()


@app.post("/api/calls-today/move")
async def calls_today_move(request: Request):
    """Move every Follow Up lead dated today (America/Denver) into Calls for Today.

    Used by the 8:30 AM Windows scheduled task. Idempotent. Changes nothing in the Apex app.
    """
    if (err := _need_auth(request)):
        return err
    source = request.query_params.get("source") or "manual"
    try:
        return await asyncio.get_event_loop().run_in_executor(
            None, lambda: dialer.move_todays_followups(source=source[:32])
        )
    except Exception:
        log.exception("calls-today move failed")
        return JSONResponse({"error": "Could not load leads from the Apex app."}, status_code=502)


@app.post("/api/select")
async def select_lead(request: Request):
    if (err := _need_auth(request)):
        return err
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    lead_id = (body or {}).get("leadId") or (body or {}).get("id")
    if not lead_id:
        return JSONResponse({"error": "leadId is required"}, status_code=400)
    try:
        return dialer.select_lead(lead_id)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=404)


@app.post("/api/call-one")
async def call_one(request: Request):
    if (err := _need_auth(request)):
        return err
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    lead_id = (body or {}).get("leadId") or (body or {}).get("id")
    device = (body or {}).get("deviceId") or request.headers.get("x-device-id") or "desktop"
    if not lead_id:
        return JSONResponse({"error": "leadId is required"}, status_code=400)
    try:
        return dialer.call_one(lead_id, device)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=404)
    except RuntimeError as e:
        return JSONResponse({"error": str(e)}, status_code=409)


@app.post("/api/claim")
async def claim(request: Request):
    """Claim a New Lead as Jared. The Apex API moves it to Active (claimed)."""
    if (err := _need_auth(request)):
        return err
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    lead_id = (body or {}).get("leadId") or (body or {}).get("id")
    if not lead_id:
        return JSONResponse({"error": "leadId is required"}, status_code=400)
    # Never dry-run from the UI — Jared's Claim button is live. Tests call claim_lead(dry_run=True) directly.
    try:
        snap = dialer.claim_new_lead(lead_id, dry_run=False)
    except Exception:
        log.exception("claim failed")
        return JSONResponse({"error": "Could not claim this lead."}, status_code=502)
    result = snap.get("claimResult") or {}
    if not result.get("ok"):
        return JSONResponse({"error": result.get("error") or "Could not claim this lead.", "state": snap}, status_code=409)
    return snap


@app.post("/api/claim-uploaded")
async def claim_uploaded(request: Request):
    """Take up to 20 Uploaded Leads onto Active for the signed-in user."""
    if (err := _need_auth(request)):
        return err
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    try:
        count = int((body or {}).get("count") or 20)
    except (TypeError, ValueError):
        count = 20
    try:
        snap = dialer.claim_uploaded_leads(count, dry_run=False)
    except Exception:
        log.exception("uploaded claim failed")
        return JSONResponse({"error": "Could not claim uploaded leads."}, status_code=502)
    result = snap.get("claimResult") or {}
    if not result.get("ok"):
        return JSONResponse({"error": result.get("error") or "Could not claim uploaded leads.", "state": snap}, status_code=409)
    return snap


@app.post("/api/bad-phone")
async def bad_phone(request: Request):
    """Remove one number from a lead and record it in Bad Phone Number."""
    if (err := _need_auth(request)):
        return err
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    lead_id = str((body or {}).get("leadId") or "").strip()
    phone = str((body or {}).get("phone") or "").strip()
    if not lead_id or not phone:
        return JSONResponse({"error": "Choose a lead and a phone number."}, status_code=400)
    try:
        return dialer.mark_bad_phone(lead_id, phone, note=(body or {}).get("note"))
    except Exception:
        log.exception("bad phone failed")
        return JSONResponse({"error": "Could not mark that number."}, status_code=502)


@app.post("/api/set-status")
async def set_status(request: Request):
    """Didn't Answer, Follow Up, or Follow-up No Answer — same Apex endpoints the phone app uses, as Jared."""
    if (err := _need_auth(request)):
        return err
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    action = (body or {}).get("action")
    note = (body or {}).get("note")
    lead_id = (body or {}).get("leadId")
    follow_up_date = (body or {}).get("date") or (body or {}).get("followUpDate")
    inbound = bool((body or {}).get("inbound"))
    manual = bool((body or {}).get("manual"))
    view = bool((body or {}).get("view"))
    if not action:
        return JSONResponse({"error": "action is required (no_answer, follow_up, or follow_up_no_answer)"}, status_code=400)
    try:
        snap = dialer.apply_status(
            action, note=note, follow_up_date=follow_up_date, dry_run=False, lead_id=lead_id, inbound=inbound, manual=manual, view=view
        )
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    except RuntimeError as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    except Exception:
        log.exception("set-status failed")
        return JSONResponse({"error": "Could not update this lead."}, status_code=502)
    result = snap.get("statusResult") or {}
    if result and not result.get("ok"):
        return JSONResponse({"error": result.get("error") or "Could not update this lead.", "state": snap}, status_code=409)
    return snap


@app.get("/api/search")
def search_leads(request: Request, q: str = ""):
    """Find leads by phone number (any format) or name. Read-only."""
    if (err := _need_auth(request)):
        return err
    try:
        return dialer.search_leads(q[:80])
    except Exception:
        log.exception("search failed")
        return JSONResponse({"error": "Search failed. Try again."}, status_code=502)


@app.get("/api/lead/{lead_id}")
def view_lead(lead_id: str, request: Request):
    """Full client card for one lead without selecting it or touching the call/queue. Read-only."""
    if (err := _need_auth(request)):
        return err
    try:
        return dialer.lead_view(lead_id)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=404)
    except Exception:
        log.exception("lead view failed")
        return JSONResponse({"error": "Could not load this lead."}, status_code=502)


@app.post("/api/skip-status")
async def skip_status(request: Request):
    if (err := _need_auth(request)):
        return err
    return dialer.skip_status()


@app.post("/api/dismiss-inbound")
async def dismiss_inbound(request: Request):
    if (err := _need_auth(request)):
        return err
    body = {}
    try:
        if request.headers.get("content-type", "").startswith("application/json"):
            body = await request.json() or {}
    except Exception:
        body = {}
    return dialer.dismiss_inbound((body or {}).get("callId"))


@app.post("/api/ack-new-leads")
async def ack_new(request: Request):
    if (err := _need_auth(request)):
        return err
    return dialer.acknowledge_new_leads()


@app.post("/api/start")
async def start(request: Request):
    if (err := _need_auth(request)):
        return err
    body = {}
    try:
        body = await request.json()
    except Exception:
        body = {}
    device_id = (body.get("deviceId") or "").strip() or "unknown"
    try:
        return dialer.start(device_id)
    except Exception:
        log.exception("start failed")
        return JSONResponse({"error": "Couldn't start the dialer. Try Refresh, then Start again."}, status_code=502)


@app.post("/api/stop")
async def stop(request: Request):
    if (err := _need_auth(request)):
        return err
    return dialer.stop()


@app.post("/api/cancel-countdown")
async def cancel_countdown(request: Request):
    if (err := _need_auth(request)):
        return err
    return dialer.cancel_countdown()


@app.post("/api/skip")
async def skip(request: Request):
    if (err := _need_auth(request)):
        return err
    return dialer.skip("skipped")


@app.post("/api/mark")
async def mark(request: Request):
    if (err := _need_auth(request)):
        return err
    body = await request.json()
    outcome = (body.get("outcome") or "").strip()
    allowed = {
        "answered",
        "no-answer",
        "voicemail",
        "skipped",
        "failed",
        "busy",
        "canceled",
    }
    if outcome not in allowed:
        return JSONResponse({"error": "Unknown outcome."}, status_code=400)
    return dialer.mark(outcome, note=body.get("note"))


@app.post("/api/confirm-dial")
async def confirm_dial(request: Request):
    if (err := _need_auth(request)):
        return err
    body = {}
    try:
        body = await request.json()
    except Exception:
        body = {}
    return dialer.confirm_dialed((body.get("deviceId") or "").strip())


@app.get("/api/events")
async def sse(request: Request):
    if not _authed(request):
        return JSONResponse({"error": "auth_required"}, status_code=401)
    q = dialer.subscribe()

    async def gen():
        try:
            yield "event: hello\ndata: {}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    event, data = await asyncio.get_event_loop().run_in_executor(None, lambda: q.get(timeout=25))
                except Exception:
                    yield "event: ping\ndata: {}\n\n"
                    continue
                payload = json.dumps(data, default=str)
                yield f"event: {event}\ndata: {payload}\n\n"
        finally:
            dialer.unsubscribe(q)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )


@app.post("/webhooks/quo")
async def quo_webhook(request: Request):
    raw = await request.body()
    headers = {k: v for k, v in request.headers.items()}
    # Prefer a stored webhook key (from /api/setup-webhook) over the env var.
    secret = dialer.kv_get("quo_webhook_key") or config.QUO_WEBHOOK_KEY
    if not secret:
        # Do not process unsigned webhooks. Polling still detects call state.
        # After "Connect Quo call updates" a signing key is stored and this path verifies.
        log.warning("Ignoring Quo webhook — no signing key configured yet")
        return {"ok": True, "ignored": True}
    if not quo.verify_webhook_signature(raw, headers, secret=secret):
        log.warning("Rejected Quo webhook with invalid signature")
        return JSONResponse({"error": "invalid signature"}, status_code=401)
    try:
        payload = json.loads(raw.decode("utf-8") or "{}")
    except json.JSONDecodeError:
        return JSONResponse({"error": "bad json"}, status_code=400)
    event = quo.extract_webhook_event(payload if isinstance(payload, dict) else {})
    try:
        dialer.on_webhook(event)
    except Exception:
        log.exception("webhook handler failed")
    return {"ok": True}


@app.post("/api/setup-webhook")
async def setup_webhook(request: Request):
    """Register (or reuse) a Quo webhook pointing at this app. Auth required.

    The signing secret is stored in the local sqlite db and never returned.
    """
    if (err := _need_auth(request)):
        return err
    if config.LOCAL_MODE:
        return {
            "ok": True,
            "created": False,
            "localMode": True,
            "message": "Local mode uses Quo API polling (every 2 seconds). Webhooks are not needed.",
        }
    if not config.QUO_API_KEY:
        return JSONResponse({"error": "QUO_API_KEY is not configured on the server."}, status_code=400)
    body = {}
    try:
        body = await request.json()
    except Exception:
        body = {}
    public = (body.get("publicUrl") or config.PUBLIC_URL or "").rstrip("/")
    if not public:
        # Infer from the request.
        public = str(request.base_url).rstrip("/")
    parsed = urlparse(public)
    if parsed.scheme != "https" or not parsed.netloc:
        return JSONResponse(
            {"error": "A public https URL is required so Quo can reach the webhook."},
            status_code=400,
        )
    hook_url = public + "/webhooks/quo"
    try:
        existing = quo.list_webhooks()
    except Exception:
        log.exception("list webhooks failed")
        existing = []
    already = False
    for h in existing:
        url = h.get("url") or (h.get("webhook") or {}).get("url")
        if url == hook_url:
            already = True
            break
    if already:
        return {"ok": True, "created": False, "url": hook_url, "message": "Webhook already registered."}
    try:
        created = quo.create_call_webhook(hook_url)
    except Exception:
        log.exception("create webhook failed")
        return JSONResponse({"error": "Quo did not accept the webhook. You can add it in the Quo dashboard instead."}, status_code=502)
    # Persist the signing key if present — never send it back to the browser.
    key = (
        created.get("key")
        or created.get("secret")
        or (created.get("data") or {}).get("key")
        or (created.get("data") or {}).get("secret")
    )
    if key:
        dialer.kv_set("quo_webhook_key", key)
    return {"ok": True, "created": True, "url": hook_url, "keySaved": bool(key)}


@app.get("/dry-run/{kind}")
def dry_run_page(kind: str, request: Request, number: str = ""):
    """Shown only when DRY_RUN=1. Does not initiate a call."""
    return JSONResponse(
        {
            "dryRun": True,
            "kind": kind,
            "message": "Dry run — no call was placed.",
            # Do not echo the number back in a way that gets auto-opened.
        }
    )


app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")


# Convenience: also serve leftover static files at the root (manifest, icon).
@app.get("/manifest.json")
def manifest():
    return FileResponse(STATIC / "manifest.json")


@app.get("/icon.svg")
def icon():
    return FileResponse(STATIC / "icon.svg")


@app.get("/sw.js")
def sw():
    return FileResponse(STATIC / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})
