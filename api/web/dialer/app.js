/* Apex power dialer front end. Shared Start/Stop; only the caller device opens dial links. */
(() => {
  const $ = (id) => document.getElementById(id);
  const loginScreen = $("login-screen");
  const appScreen = $("app-screen");
  const toastEl = $("toast");

  const deviceId = (() => {
    const k = "apex-dialer-device-id";
    let v = localStorage.getItem(k);
    if (!v) {
      v = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2);
      localStorage.setItem(k, v);
    }
    return v;
  })();

  const isMobileUA = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  // Local PC mode (this install) always uses tel: links on this computer,
  // even if the UA looks odd. Set from /api/me and /api/state.
  let localMode = true;
  const isMobile = () => !localMode && isMobileUA;

  let state = null;
  let es = null;
  let pollTimer = null;
  let wakeLock = null;
  let lastPhase = null;
  let lastLeadId = null;
  let lastAnsweredId = null;
  let lastToastedSkip = null;
  let callLaunchBusy = false;
  /* Once Jared closes a card, that lead+call must never auto-reopen.
     Key is leadId:callId (callId may be empty before detect). */
  const dismissedCardKeys = new Set();
  const dismissedInbound = new Set();
  const outboundSessionByLead = Object.create(null);
  let currentOutboundSessionLead = null;
  const DISMISSED_IN_KEY = "apex-dialer-dismissed-inbound";
  function loadDismissedInbound() {
    try {
      const raw = JSON.parse(localStorage.getItem(DISMISSED_IN_KEY) || "[]");
      if (Array.isArray(raw)) raw.forEach((id) => { if (id) dismissedInbound.add(String(id)); });
    } catch (_) {}
  }
  function rememberDismissedInbound(id) {
    if (id === null || id === undefined || id === "") return;
    const s = String(id);
    dismissedInbound.add(s);
    try {
      const arr = Array.from(dismissedInbound);
      if (arr.length > 400) arr.splice(0, arr.length - 400);
      localStorage.setItem(DISMISSED_IN_KEY, JSON.stringify(arr));
    } catch (_) {}
  }
  loadDismissedInbound();
  let statusTargetId = null;
  let statusInbound = false;
  let statusManual = false;
  let openedDialFor = null; // lead id we already opened a dial URL for
  let dialGen = 0;          // increments on Stop; in-flight launches must check this
  let dialAllowed = true;   // false the instant Stop is clicked (before the API returns)
  let countdownTimer = null;
  let lastNewLeadAlertAt = 0;
  let knownNewIds = new Set();
  let statusBusy = false;
  let hardAction = null;
  const LIST_TITLES = { calls_today: "Calls for Today", no_answer: "Didn't Answer", bad_phone: "Bad Phone Number", follow_ups: "Follow Ups", active: "Active", bid_sent: "Bid Sent", sold: "Sold", lost: "Lost" };

  function toast(msg, ms = 3200) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    setTimeout(() => toastEl.classList.remove("show"), ms);
  }

  /* Write innerHTML only when it changed, so a periodic refresh never rebuilds
     (and never steals focus from, or closes a picker inside) unchanged UI. */
  function setHtml(el, html) {
    if (!el) return;
    if (el.__lastHtml === html && el.childNodes.length) return;
    el.__lastHtml = html;
    el.innerHTML = html;
  }
  function setCls(el, cls, on) {
    if (el && el.classList.contains(cls) !== !!on) el.classList.toggle(cls, !!on);
  }
  /* True while Jared is working in a follow-up / confirm form (after-call card,
     hero Move to, or the open-lead card). While true, refreshes must not touch the DOM. */
  function formInUse() {
    const vis = (id) => { const e = document.getElementById(id); return !!(e && !e.classList.contains("hidden") && e.offsetParent !== null); };
    if (vis("fu-form") || vis("hard-confirm") || vis("lv-fu-form") || vis("lv-hard")) return true;
    const a = document.activeElement;
    return !!(a && a.closest && (a.closest("#fu-form") || a.closest("#hard-confirm") || a.closest("#lv-confirm")));
  }
  let renderPending = false;
  let lastRenderSig = null;
  function renderSig(st) {
    const ib = st && st.inboundPopup;
    return [
      st.running, st.phase, st.awaitingStatus, st.singleCall,
      st.current && st.current.id, st.card && st.card.id,
      ib && (ib.callId || (ib.lead && ib.lead.id)), ib && ib.dismissed,
    ].join("|");
  }
  setInterval(() => {
    if (renderPending && state && !formInUse()) { renderPending = false; try { render(); } catch (_) {} }
  }, 700);

  async function api(path, opts = {}) {
    if (path.startsWith("/api/")) path = "/api/web-dialer" + path.slice(4);
    const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
    const token = localStorage.getItem("apex-dialer-token");
    if (token) headers.authorization = "Bearer " + token;
    const res = await fetch(path, {
      credentials: "same-origin",
      headers,
      ...opts,
    });
    if (res.status === 401) {
      const err = new Error("auth");
      err.auth = true;
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Request failed");
    }
    return data;
  }

  function showApp() {
    if (loginScreen) {
      loginScreen.classList.add("hidden");
      loginScreen.setAttribute("hidden", "");
    }
    appScreen.classList.remove("hidden");
    $("device-pill").textContent = isMobile() ? "Phone" : (localMode ? "This PC" : "Computer");
    connectSse();
    // Load the Didn't Answer queue on open. This is not Start — no calls are placed.
    loadQueue();
    requestWakeLock();
  }

  async function loadQueue() {
    try {
      const r = await api("/api/refresh", { method: "POST", body: "{}" });
      state = r.state || state;
      render();
    } catch (err) {
      if (!err.auth) toast(err.message || "Could not load the list.");
      await refreshState();
    }
  }

  let lastFocusRefresh = 0;
  function refreshListsOnFocus() {
    if (document.visibilityState && document.visibilityState !== "visible") return;
    if (!appScreen || appScreen.classList.contains("hidden")) return;
    const now = Date.now();
    if (now - lastFocusRefresh < 2000) return;
    lastFocusRefresh = now;
    loadQueue();
  }
  document.addEventListener("visibilitychange", refreshListsOnFocus);
  window.addEventListener("focus", refreshListsOnFocus);

  // ---- Start / Stop (one button, shared server state) ----
  function cancelPendingDials() {
    /* Synchronous — must run in the Stop click before any await, so a
       pending launchNextCallFromGesture / maybeAutoDial / confirm-dial
       cannot open another tel: after Jared has asked us to stop. */
    dialAllowed = false;
    dialGen += 1;
    openedDialFor = "stopped-" + dialGen;
    if (state) {
      state = Object.assign({}, state, {
        running: false,
        countdownLeft: null,
        phase: (state.phase === "answered" || state.phase === "ringing") ? state.phase : "idle",
      });
    }
  }

  $("toggle").addEventListener("click", async () => {
    try {
      if (state && state.running) {
        cancelPendingDials();
        render();
        state = await api("/api/stop", { method: "POST", body: "{}" });
        render();
      } else {
        dialAllowed = true;
        dialGen += 1;
        openedDialFor = null;
        askNotifications();
        /* Open the first call synchronously, inside this click: Chrome only
           allows a tel: launch during a user gesture. */
        const first = launchFirstCallFromGesture();
        state = await api("/api/start", {
          method: "POST",
          body: JSON.stringify({ deviceId, role: isMobile() ? "phone" : "pc", leadId: first ? first.id : undefined }),
        });
        if (dialAllowed && first && state && state.running && state.phase === "awaiting_tap" && state.current) {
          openedDialFor = state.current.id;
          try { state = await post("/api/confirm-dial", { deviceId }); } catch (_) {}
        }
        render();
      }
    } catch (err) {
      if (state && state.running && state.phase !== "awaiting_tap" && state.phase !== "ringing") state = Object.assign({}, state, { running: false });
      if (!err.auth) toast(err.message);
      try { render(); } catch (_) {}
    }
  });

  $("btn-refresh").addEventListener("click", async () => {
    try {
      const r = await api("/api/refresh", { method: "POST", body: "{}" });
      state = r.state || state;
      render();
      toast(`Queue: ${r.queue} ready, ${r.skipped} skipped.`);
    } catch (err) {
      if (!err.auth) toast(err.message);
    }
  });

  $("btn-webhook").addEventListener("click", async () => {
    try {
      const r = await api("/api/setup-webhook", {
        method: "POST",
        body: JSON.stringify({ publicUrl: location.origin }),
      });
      toast(r.message || (r.created ? "Quo will now send call updates here." : "Quo updates are connected."));
    } catch (err) {
      if (!err.auth) toast(err.message);
    }
  });

  $("btn-notify").addEventListener("click", () => askNotifications(true));

  $("call-one").addEventListener("click", async () => {
    if (!$("call-one") || $("call-one").disabled) return;
    const id = selectedId();
    if (!id) {
      toast("Click a lead first, then press Call.");
      return;
    }
    await startManualCall(id);
  });

  function dialFlags() {
    const s = viewerSeed;
    return {
      busy: !!callLaunchBusy,
      readOnly: !!(s && s.readOnly),
      limited: !!(s && s.limited),
    };
  }
  function viewerLeadForCall() {
    const s = viewerSeed;
    if (!s || !s.id) return null;
    const merged = Object.assign({}, s.pub || {}, s.lead || {}, s.card || {});
    merged.id = s.id;
    if (s.name) merged.name = s.name;
    if (!merged.phone && s.phone) merged.phone = s.phone;
    if (!merged.listName && s.bucket) merged.listName = s.bucket;
    return merged;
  }
  function setViewerKicker() {
    const el = $("lv-kicker");
    const s = viewerSeed;
    if (!el) return;
    const bucket = (s && s.bucketLabel) || "Lead";
    const lead = viewerLeadForCall();
    const phones = (window.ApexDialHelpers && ApexDialHelpers.leadPhones(lead)) || [];
    if (phones.length && s && !s.limited && window.ApexDialHelpers) {
      el.innerHTML = ApexDialHelpers.esc(bucket) + " · " + ApexDialHelpers.phoneLinesHtml(lead, state, dialFlags());
    } else {
      el.textContent = [bucket, (s && s.limited) ? "" : phones.join(", ")].filter(Boolean).join(" · ");
    }
  }
  function updateViewerPhoneDials() {
    if (!viewerOpen() || !window.ApexDialHelpers) return;
    const lead = viewerLeadForCall();
    document.querySelectorAll("#lead-viewer .phone-dial").forEach((btn) => {
      const phone = btn.getAttribute("data-phone") || ApexDialHelpers.leadPhone(lead);
      const one = Object.assign({}, lead, { phone: phone, e164: phone });
      const ok = ApexDialHelpers.canStartManualCall(one, state, dialFlags());
      const label = ApexDialHelpers.callBlockLabel(one, state, dialFlags());
      btn.disabled = !ok;
      btn.setAttribute("aria-disabled", ok ? "false" : "true");
      btn.classList.toggle("disabled", !ok);
      btn.title = label;
      btn.setAttribute("aria-label", ok && phone ? "Call " + phone : label);
    });
  }

  // Same path as the dock Call button: /api/call-one, then the usual tel: / confirm-dial flow.
  async function startManualCall(id) {
    if (!id || callLaunchBusy) return;
    const fromViewer = viewerOpen() && viewerSeed && viewerSeed.id === id;
    const lead = leadById(id) || (fromViewer ? viewerLeadForCall() : null) || (state && state.current && state.current.id === id ? state.current : null);
    const flags = fromViewer ? dialFlags() : { busy: !!callLaunchBusy };
    if (window.ApexDialHelpers && !ApexDialHelpers.canStartManualCall(lead, state, flags)) {
      toast(ApexDialHelpers.callBlockLabel(lead, state, flags));
      return;
    }
    callLaunchBusy = true;
    try { updateViewerPhoneDials(); } catch (_) {}
    const seed = fromViewer && viewerSeed ? Object.assign({}, viewerSeed) : null;
    try {
      askNotifications();
      if (lead) {
        beginOutboundCardSession(lead, { force: true });
        state = Object.assign({}, state || {}, {
          current: lead,
          phase: "awaiting_tap",
          singleCall: true,
          selectedId: id,
          card: (state && state.card && state.card.id === id) ? state.card : null,
        });
        try { render(); } catch (_) {}
      }
      if (fromViewer) closeLeadViewer();
      state = await api("/api/call-one", {
        method: "POST",
        body: JSON.stringify({ leadId: id, deviceId }),
      });
      render();
    } catch (err) {
      if (!err.auth) toast(err.message);
      if (seed) {
        try { openLeadViewer(seed); } catch (_) {}
      }
    } finally {
      callLaunchBusy = false;
      try { render(); } catch (_) {}
    }
  }

  document.getElementById("list-tabs").addEventListener("click", async (e) => {
    const tab = e.target.closest("[data-list]");
    if (!tab) return;
    const name = tab.getAttribute("data-list");
    try {
      state = await api("/api/dial-list", {
        method: "POST",
        body: JSON.stringify({ list: name }),
      });
      render();
    } catch (err) {
      if (!err.auth) toast(err.message);
    }
  });

  $("queue-list").addEventListener("click", (e) => {
    const na = e.target.closest("[data-fu-no-answer]");
    if (na) {
      e.preventDefault();
      e.stopPropagation();
      const id = na.getAttribute("data-fu-no-answer");
      if (id) submitFollowUpNoAnswer(id, { manual: true });
      return;
    }
    const item = e.target.closest("[data-lead-id]");
    if (!item) return;
    openLeadFromList(item.getAttribute("data-lead-id"));
  });

  function onNewInboxClick(e) {
    const claim = e.target.closest("[data-claim]");
    if (claim) {
      e.preventDefault();
      e.stopPropagation();
      claimLead(claim.getAttribute("data-claim"));
      return;
    }
    const item = e.target.closest("[data-lead-id]");
    if (item) openLeadFromList(item.getAttribute("data-lead-id"));
  }
  $("new-leads-list").addEventListener("click", onNewInboxClick);

  $("btn-status-na").addEventListener("click", () => { statusManual = false; setLeadStatus("no_answer"); });
  const btnFuNa = $("btn-status-fu-na");
  if (btnFuNa) btnFuNa.addEventListener("click", () => { statusManual = false; setLeadStatus("follow_up_no_answer"); });
  $("btn-status-fu").addEventListener("click", () => { statusManual = false; openFollowUpForm(); });
  $("btn-status-sold").addEventListener("click", () => { statusManual = false; openHardConfirm("sold"); });
  const btnBid = $("btn-status-bid");
  if (btnBid) btnBid.addEventListener("click", () => { statusManual = false; openHardConfirm("bid_sent"); });
  $("btn-status-lost").addEventListener("click", () => { statusManual = false; openHardConfirm("lost"); });
  $("btn-hard-cancel").addEventListener("click", () => closeHardConfirm());
  $("btn-hard-confirm").addEventListener("click", () => {
    if (!hardAction) return;
    const note = ($("hard-confirm-note") && $("hard-confirm-note").value.trim()) || undefined;
    const act = hardAction;
    setLeadStatus(act, { note });
  });
  $("btn-fu-cancel").addEventListener("click", () => {
    closeFollowUpForm();
    if (statusManual && !(state && state.awaitingStatus)) {
      const pick = $("status-pick");
      if (pick) { pick.classList.add("hidden"); pick.classList.remove("front"); }
      statusManual = false;
      renderMoveTo();
    }
  });
  $("btn-fu-confirm").addEventListener("click", () => {
    const date = ($("fu-date") && $("fu-date").value) || "";
    const note = ($("fu-note") && $("fu-note").value) || "";
    const err = $("fu-date-err");
    const today = denverToday();
    if (!date || date < today) {
      if (err) {
        err.textContent = date && date < today ? "Follow-up date can't be in the past." : "Pick a follow-up date.";
        err.classList.remove("hidden");
      }
      return;
    }
    if (err) err.classList.add("hidden");
    setLeadStatus("follow_up", { date, note: note.trim() || undefined });
  });
  $("btn-status-skip").addEventListener("click", async () => {
    if (statusBusy) return;
    statusBusy = true;
    const launched = launchNextCallFromGesture();
    try {
      state = await api("/api/skip-status", { method: "POST", body: JSON.stringify(launched ? { leadId: launched.id } : {}) });
      if (dialAllowed && state && state.running && state.phase === "awaiting_tap") {
        try { await post("/api/confirm-dial", { deviceId }); } catch (_) {}
        if (state && state.current) openedDialFor = state.current.id;
      }
      render();
    } catch (err) {
      if (!err.auth) toast(err.message);
    } finally {
      statusBusy = false;
    }
  });

  async function selectLead(id) {
    try {
      state = await api("/api/select", { method: "POST", body: JSON.stringify({ leadId: id }) });
      render();
    } catch (err) {
      if (!err.auth) toast(err.message);
    }
  }

  async function claimLead(id) {
    if (!id || statusBusy) return;
    statusBusy = true;
    try {
      state = await api("/api/claim", { method: "POST", body: JSON.stringify({ leadId: id }) });
      toast((state.current && state.current.name ? state.current.name : "Lead") + " is now Active — same as on the phone app.");
      render();
    } catch (err) {
      if (!err.auth) toast(err.message);
    } finally {
      statusBusy = false;
    }
  }

  function nextQueuedLead() {
    if (!state || !state.running) return null;
    const q = state.queue || [];
    return q[0] || null;
  }
  function telUrlFor(lead) {
    if (!lead || (state && state.dryRun)) return null;
    let n = lead.e164 || lead.phone || "";
    n = String(n).replace(/[^+\d]/g, "");
    if (!n) return null;
    if (!n.startsWith("+")) {
      const digits = n.replace(/\D/g, "");
      n = digits.length === 11 && digits.startsWith("1") ? "+" + digits : (digits.length === 10 ? "+1" + digits : null);
      if (!n) return null;
    }
    return "tel:" + n;
  }
  function launchFirstCallFromGesture() {
    /* Start Dialer click: the server hasn't picked a lead yet, so use the first
       dialable lead of the list on screen (queue[0]); the server uses the same one. */
    if (!state || state.running) return null;
    const first = (state.queue || [])[0];
    if (!first) return null;
    state = Object.assign({}, state, { running: true });
    return launchNextCallFromGesture();
  }
  function launchNextCallFromGesture() {
    /* Must run inside the click handler BEFORE any await — Chrome blocks
       a second tel: navigation without a user gesture. queue[0] is the
       next auto-dial lead (the current one is excluded while awaiting status).
       If Stop was already clicked, do not open tel:. */
    const gen = dialGen;
    if (!dialAllowed || !state || !state.running) return null;
    const next = nextQueuedLead();
    if (!next) return null;
    const url = telUrlFor(next);
    if (!url) return next;
    if (!dialAllowed || gen !== dialGen) return null;
    openedDialFor = next.id;
    // Close the previous card, pop this lead's info, then place the call.
    // Don't keep the previous lead's card payload (texts, Angi notes, etc.).
    beginOutboundCardSession(next, { force: true });
    state = Object.assign({}, state, {
      current: next,
      phase: "awaiting_tap",
      card: (state.card && state.card.id === next.id) ? state.card : null,
      selectedId: next.id,
    });
    try { render(); } catch (_) {}
    try {
      const a = document.createElement("a");
      a.href = url;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (_) {
      try { window.location.href = url; } catch (e) {}
    }
    return next;
  }

  async function setLeadStatus(action, extra) {
    if (statusBusy) return;
    statusBusy = true;
    const inboundId = (state && state.inboundPopup && state.inboundPopup.lead && state.inboundPopup.lead.id) || null;
    const isInbound = !!(statusInbound || (inboundId && statusTargetId && statusTargetId === inboundId) || (inboundId && !statusTargetId && inboundCallId(state) && !dismissedInbound.has(String(inboundCallId(state) || ""))));
    const isManual = !!(statusManual || (extra && extra.manual));
    const leadId = statusTargetId || (isInbound ? inboundId : null) || (state && state.current && state.current.id);
    const currentId = state && state.current && state.current.id;
    const midOther = !!(isManual && leadId && currentId && leadId !== currentId && state && (
      state.running || state.singleCall || state.awaitingStatus ||
      ["countdown", "awaiting_tap", "dialing", "ringing", "answered", "wrapping", "awaiting_status"].includes(state.phase)
    ));
    // After-call always continues if Start Dialer is running. Move to Lost Job,
    // Sold, or Follow Up on the current lead does too — previously those were
    // treated as manual and left the dialer running but idle (no next call).
    const continueAutoDial = !isInbound && !midOther && !!(state && state.running) && (
      !isManual || action === "lost" || action === "sold" || action === "bid_sent" || action === "follow_up" || action === "follow_up_no_answer"
    );
    const launched = continueAutoDial ? launchNextCallFromGesture() : null;
    try {
      const body = {
        action,
        leadId,
        inbound: !!isInbound,
        manual: !!isManual,
        nextLeadId: launched ? launched.id : undefined,
        ...(extra || {}),
      };
      delete body.manual; // will set explicitly below so extra.manual cannot drop it
      body.manual = !!isManual;
      body.inbound = !!isInbound;
      state = await api("/api/set-status", {
        method: "POST",
        body: JSON.stringify(body),
      });
      let msg = "Updated in the Apex app.";
      /* A dialed Didn't Answer / Voicemail on a Follow Up lead is turned into a Follow Up
         No answer by the server; show the matching message. */
      const effAction = (action === "no_answer" && state && state.statusResult && state.statusResult.action === "follow_up_no_answer") ? "follow_up_no_answer" : action;
      if (effAction === "no_answer") {
        const sms = (state && state.statusResult && state.statusResult.sms) || null;
        const smsNote = !sms ? "" : sms.status === "sent" ? " Text sent." : sms.status === "failed" ? " The text failed to send." : " No text was sent.";
        const stayedBid = state && state.statusResult && state.statusResult.lead && state.statusResult.lead.stage === "bid_sent";
        msg = stayedBid
          ? "Didn't answer. They stay in Bid Sent. No text was sent."
          : (isManual ? "Moved to Didn't Answer in the Apex app." : "Moved to Didn't Answer — same as on the phone app.") + smsNote;
      }
      else if (effAction === "follow_up_no_answer") {
        const res = (state && state.statusResult) || {};
        const n = res.followUpNoAnswerCount;
        const d = res.followUpDate || (extra && extra.date) || "the next business day";
        msg = "No answer counted" + (n != null ? " (" + n + ")" : "") + ". Follow-up rescheduled for " + d + ". No text was sent.";
      } else if (action === "follow_up") {
        msg = "Moved to Follow Ups — same as on the phone app.";
        if (extra && extra.date) msg = "Moved to Follow Ups. A text is scheduled for " + extra.date + " at 9:00 AM Mountain Time.";
      } else if (action === "sold") msg = "Marked Sold in the dialer and the Apex app. No text was sent.";
      else if (action === "bid_sent") msg = "Marked Bid Sent in the dialer and the Apex app. No text was sent.";
      else if (action === "lost") msg = "Marked Lost Job in the dialer and the Apex app. No text was sent.";
      else if (action === "active") msg = "Moved to Active in the dialer and the Apex app. No text was sent.";
      if (state && state.autoLost) {
        const al = state.autoLost;
        msg = (al.name || "This lead") + " was moved to Lost Job after " + (al.attempts || 10) + " no-answer attempts. No text was sent.";
      }
      toast(msg);
      closeFollowUpForm();
      closeHardConfirm({ keepPick: false });
      if (isInbound) {
        const cid = inboundCallId(state);
        if (cid) rememberDismissedInbound(cid);
        statusTargetId = null;
        statusInbound = false;
        const pick = $("status-pick");
        if (pick) pick.classList.remove("front");
        dismissOpenCard();
      }
      if (isManual) {
        statusTargetId = null;
        statusManual = false;
        const pick = $("status-pick");
        if (pick) { pick.classList.remove("front"); pick.classList.add("hidden"); }
      }
      if (continueAutoDial && dialAllowed && state && state.running && (state.phase === "awaiting_tap" || launched)) {
        const same = launched && state.current && state.current.id === launched.id;
        if (same || state.phase === "awaiting_tap") {
          try { await post("/api/confirm-dial", { deviceId }); } catch (_) {}
          if (state && state.current) openedDialFor = state.current.id;
        }
      }
      render();
      showAutoLost(state && state.autoLost);
    } catch (err) {
      if (!err.auth) toast(err.message);
    } finally {
      statusBusy = false;
    }
  }

  function showAutoLost(info) {
    const el = $("auto-lost-banner");
    if (!el) return;
    if (!info) { el.classList.add("hidden"); return; }
    el.textContent = (info.name || "This lead") + " was moved to Lost Job after " + (info.attempts || 10) + " no-answer attempts. No text was sent.";
    el.classList.remove("hidden");
  }

  function denverToday() {
    try {
      return new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
    } catch (_) {
      return new Date().toISOString().slice(0, 10);
    }
  }
  function addDaysIso(iso, n) {
    const [y, m, d] = (iso || denverToday()).split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + n);
    return dt.toISOString().slice(0, 10);
  }
  function nextBusinessDay(iso) {
    let day = addDaysIso(iso || denverToday(), 1);
    for (let i = 0; i < 8; i++) {
      const [y, m, d] = day.split("-").map(Number);
      const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun .. 6=Sat
      if (wd !== 0 && wd !== 6) return day;
      day = addDaysIso(day, 1);
    }
    return day;
  }
  function isFollowUpLead(lead) {
    if (!lead) return false;
    return lead.listName === "follow_ups" || lead.listName === "calls_today" || !!lead.needsFollowUp;
  }
  function syncFollowUpNoAnswerButtons(lead) {
    const show = isFollowUpLead(lead);
    ["btn-status-fu-na", "move-fu-no-answer"].forEach((id) => {
      const el = $(id);
      if (el) el.classList.toggle("hidden", !show);
    });
  }
  function submitFollowUpNoAnswer(leadId, opts) {
    if (!leadId || statusBusy) return;
    const fromManual = !!(opts && opts.manual);
    statusTargetId = leadId;
    statusManual = fromManual;
    statusInbound = false;
    setLeadStatus("follow_up_no_answer");
  }
  /* Quick follow-up dates so Jared can pick with one click instead of relying
     on the browser's calendar popup. The date field still works as before. */
  function fmtFuDay(iso) {
    try {
      const [y, m, d] = iso.split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
    } catch (_) { return iso; }
  }
  function setupFuChips(boxId, inputId) {
    const box = $(boxId), input = $(inputId);
    if (!box || !input) return;
    const opts = [["Tomorrow", 1], ["In 2 days", 2], ["In 3 days", 3], ["Next week", 7], ["In 2 weeks", 14]];
    if (!box.__built) {
      box.__built = true;
      box.innerHTML = opts.map(([l, n]) => `<button type="button" class="fu-chip" data-add="${n}">${l}</button>`).join("") + `<span class="fu-picked"></span>`;
      box.addEventListener("click", (e) => {
        const b = e.target.closest("[data-add]");
        if (!b) return;
        e.preventDefault();
        input.value = addDaysIso(denverToday(), Number(b.getAttribute("data-add")));
        syncFuChips(boxId, inputId);
      });
      input.addEventListener("input", () => syncFuChips(boxId, inputId));
      input.addEventListener("change", () => syncFuChips(boxId, inputId));
    }
    syncFuChips(boxId, inputId);
  }
  function syncFuChips(boxId, inputId) {
    const box = $(boxId), input = $(inputId);
    if (!box || !input) return;
    const today = denverToday();
    box.querySelectorAll("[data-add]").forEach((b) => {
      setCls(b, "on", input.value === addDaysIso(today, Number(b.getAttribute("data-add"))));
    });
    const lab = box.querySelector(".fu-picked");
    if (lab) lab.textContent = input.value ? "Texts " + fmtFuDay(input.value) + " at 9:00 AM MT" : "";
  }
  function openFollowUpForm() {
    const pick = $("status-pick");
    if ((statusInbound || statusManual) && pick) {
      pick.classList.remove("hidden");
      pick.classList.add("front");
    }
    const form = $("fu-form");
    const main = $("status-pick-main");
    if (main) main.classList.add("hidden");
    if (form) form.classList.remove("hidden");
    const input = $("fu-date");
    if (input) {
      const today = denverToday();
      input.min = today;
      if (!input.value || input.value < today) input.value = addDaysIso(today, 2);
    }
    const err = $("fu-date-err");
    if (err) err.classList.add("hidden");
    if ($("fu-note")) $("fu-note").value = "";
    setupFuChips("fu-chips", "fu-date");
  }
  function closeFollowUpForm() {
    const form = $("fu-form");
    const main = $("status-pick-main");
    if (form) form.classList.add("hidden");
    if (main) main.classList.remove("hidden");
  }

  function openHardConfirm(action) {
    hardAction = action;
    closeFollowUpForm();
    const pick = $("status-pick");
    const main = $("status-pick-main");
    const conf = $("hard-confirm");
    if (pick) pick.classList.remove("hidden");
    if (main) main.classList.add("hidden");
    if (conf) conf.classList.remove("hidden");
    if ((statusInbound || statusManual) && pick) pick.classList.add("front");
    const inboundName = state && state.inboundPopup && state.inboundPopup.lead && state.inboundPopup.lead.name;
    const name = (statusInbound && inboundName) || (state && state.current && state.current.name) || "this lead";
    const title = $("hard-confirm-title");
    const sub = $("hard-confirm-sub");
    const btn = $("btn-hard-confirm");
    if (action === "sold") {
      if (title) title.textContent = "Mark " + name + " as Sold?";
      if (sub) sub.textContent = "This also updates the Apex phone app and is hard to undo. No text will be sent. The intake email will be skipped — you can still send it from the phone app if you want.";
      if (btn) { btn.textContent = "Confirm Sold"; btn.className = "btn btn-status-sold"; }
    } else if (action === "bid_sent") {
      if (title) title.textContent = "Mark " + name + " as Bid Sent?";
      if (sub) sub.textContent = "This moves them to Bid Sent in the Apex app. No text will be sent. Bid Sent leads are not auto-moved to Lost Job by the no-answer rule.";
      if (btn) { btn.textContent = "Confirm Bid Sent"; btn.className = "btn btn-status-bid"; }
    } else if (action === "lost") {
      if (title) title.textContent = "Mark " + name + " as Lost Job?";
      if (sub) sub.textContent = "This also updates the Apex phone app and is hard to undo. No text will be sent.";
      if (btn) { btn.textContent = "Confirm Lost Job"; btn.className = "btn btn-status-lost"; }
    } else if (action === "active") {
      if (title) title.textContent = "Move " + name + " to Active?";
      if (sub) sub.textContent = "This updates the Apex phone app. No text will be sent, this will not count as a no-answer attempt, and it will not place a call or advance the dial queue.";
      if (btn) { btn.textContent = "Confirm — Move to Active"; btn.className = "btn"; }
    } else if (action === "no_answer") {
      if (title) title.textContent = "Move " + name + " to Didn't Answer?";
      if (sub) sub.textContent = "This will send the usual Didn't Answer text to " + name + ". This updates the Apex app. It will not count as a no-answer attempt, place a call, or advance the dial queue.";
      if (btn) { btn.textContent = "Confirm — Move to Didn't Answer"; btn.className = "btn btn-status-na"; }
    } else {
      if (title) title.textContent = "Move " + name + "?";
      if (sub) sub.textContent = "This also updates the Apex phone app.";
      if (btn) { btn.textContent = "Confirm"; btn.className = "btn"; }
    }
    if ($("hard-confirm-note")) $("hard-confirm-note").value = "";
    heroAwaiting(true);
  }

  function closeHardConfirm(opts) {
    const conf = $("hard-confirm");
    if (conf) conf.classList.add("hidden");
    const main = $("status-pick-main");
    const pick = $("status-pick");
    const awaiting = state && state.awaitingStatus;
    if (awaiting) {
      if (main) main.classList.remove("hidden");
    } else if (!opts || !opts.keepPick) {
      if (pick) pick.classList.add("hidden");
      if (main) main.classList.remove("hidden");
      heroAwaiting(false);
    }
    hardAction = null;
    if (!opts || !opts.keepPick) {
      if (! (state && state.awaitingStatus)) statusManual = false;
    }
  }

  function heroAwaiting(on) {
    const hero = $("hero");
    if (hero) hero.classList.toggle("awaiting", !!on);
  }

  function hardConfirmOpen() {
    const conf = $("hard-confirm");
    return !!(conf && !conf.classList.contains("hidden"));
  }

  function selectedId() {
    if (!state) return null;
    return state.selectedId || (state.current && state.current.id) || null;
  }

  function askNotifications(force) {
    if (!("Notification" in window)) return;
    if (Notification.permission === "granted") {
      if (force) toast("Notifications are on.");
      return;
    }
    if (Notification.permission !== "denied" || force) {
      Notification.requestPermission().then((p) => {
        if (force) toast(p === "granted" ? "Notifications are on." : "Notifications were not allowed.");
      });
    }
  }

  async function requestWakeLock() {
    try {
      if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request("screen");
    } catch (_) {}
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") requestWakeLock();
  });

  // ---- actions on current lead ----
  function action(fn) {
    return async () => {
      try {
        state = await fn();
        render();
      } catch (err) {
        if (!err.auth) toast(err.message);
      }
    };
  }

  function post(path, body) {
    return api(path, { method: "POST", body: JSON.stringify(body || {}) });
  }

  $("call-cta").addEventListener("click", () => openDial(true));
  function outboundPopPhases(st) {
    st = st || state;
    if (!st) return false;
    if (st.awaitingStatus) return true;
    return ["countdown", "awaiting_tap", "dialing", "ringing", "answered", "awaiting_status", "wrapping"].includes(st.phase);
  }
  function leadById(id) {
    if (!id || !state) return null;
    if (state.current && state.current.id === id) return state.current;
    const lists = state.lists || {};
    const all = [].concat(
      lists.calls_today || [],
      lists.no_answer || [],
      lists.follow_ups || [],
      lists.active || [],
      lists.bid_sent || [],
      lists.sold || [],
      lists.lost || [],
      state.queue || []
    );
    return all.find((l) => l && l.id === id) || (lists.bad_phone || []).find((l) => l && (l.leadId === id || l.id === id)) || null;
  }
  function cardSessionKey(current) {
    if (!current || !current.id) return null;
    return current.id + "#sess-" + (outboundSessionByLead[current.id] || 0);
  }
  function closeOverlayVisual() {
    const el = $("answered-overlay");
    if (el) { el.classList.remove("show"); el.classList.remove("incoming"); }
  }
  function beginOutboundCardSession(lead, opts) {
    const force = !!(opts && opts.force);
    if (!lead || !lead.id) return;
    if (!force && currentOutboundSessionLead === lead.id && outboundSessionByLead[lead.id]) return;
    // Auto-close the previous client's card before this dial starts.
    if (currentOutboundSessionLead && currentOutboundSessionLead !== lead.id) {
      dismissedCardKeys.add(currentOutboundSessionLead + "#sess-" + (outboundSessionByLead[currentOutboundSessionLead] || 0));
      dismissedCardKeys.add(currentOutboundSessionLead + ":dismissed");
    }
    closeOverlayVisual();
    outboundSessionByLead[lead.id] = (outboundSessionByLead[lead.id] || 0) + 1;
    currentOutboundSessionLead = lead.id;
  }
  function ensureOutboundSession(lead, st) {
    st = st || state;
    if (!lead || !outboundPopPhases(st)) return;
    beginOutboundCardSession(lead, { force: false });
  }
  function shouldPopOutbound(st) {
    st = st || state;
    const current = st && st.current;
    if (!current || !outboundPopPhases(st)) return false;
    return !cardIsDismissed(current, st);
  }
  function placeStatusPick(inOverlay) {
    const pick = $("status-pick");
    const home = $("status-pick-home");
    const card = document.querySelector("#answered-overlay .answered-card");
    const body = $("answered-body");
    if (!pick) return;
    if (inOverlay && card && body && pick.parentElement !== card) {
      card.insertBefore(pick, body);
    } else if (!inOverlay && home && pick.parentElement !== home) {
      home.appendChild(pick);
    }
  }
  function cardKey(current, st) {
    st = st || state;
    if (!current) return null;
    const callId = (st && st.call && (st.call.id || st.call.callId)) || "";
    return current.id + ":" + callId;
  }
  function inboundCallId(st) {
    st = st || state;
    const p = st && st.inboundPopup;
    const raw = (p && (p.callId || (p.call && (p.call.id || p.call.callId)))) || "";
    return raw === "" || raw === null || raw === undefined ? "" : String(raw);
  }
  function dismissOpenCard() {
    const inboundId = inboundCallId(state);
    if (inboundId) {
      rememberDismissedInbound(inboundId);
      try { post("/api/dismiss-inbound", { callId: inboundId }); } catch (_) {}
    }
    if (state && state.inboundPopup) {
      state.inboundPopup = Object.assign({}, state.inboundPopup, { dismissed: true });
    }
    const k = cardKey(state && state.current, state);
    if (k) dismissedCardKeys.add(k);
    const sess = cardSessionKey(state && state.current);
    if (sess) dismissedCardKeys.add(sess);
    /* Also remember the lead, so a finished/stale call that comes back
       without a stable call id cannot re-pop this same card. A later NEW
       outbound session (Call again, or a new auto-dial) will still show. */
    if (state && state.current && state.current.id) {
      dismissedCardKeys.add(state.current.id + ":dismissed");
    }
    const el = $("answered-overlay");
    if (el) { el.classList.remove("show"); el.classList.remove("incoming"); }
  }
  function cardIsDismissed(current, st) {
    st = st || state;
    if (!current) return false;
    const sess = cardSessionKey(current);
    if (sess && dismissedCardKeys.has(sess)) return true;
    const k = cardKey(current, st);
    if (k && dismissedCardKeys.has(k)) return true;
    /* Once an outbound session is active, only that session (or this exact
       call id) can stay dismissed. A later Call / new auto-dial increments
       the session and may pop again. */
    if (outboundSessionByLead[current.id]) return false;
    /* Fallback for a card closed before a session was assigned. */
    if (dismissedCardKeys.has(current.id + ":dismissed")) {
      const callId = (st && st.call && (st.call.id || st.call.callId)) || "";
      const seen = current.id + ":" + callId;
      if (!callId || dismissedCardKeys.has(seen)) return true;
      for (const d of dismissedCardKeys) {
        if (d.startsWith(current.id + ":") && d !== current.id + ":dismissed") {
          if (d === seen) return true;
        }
      }
    }
    return false;
  }

  $("mark-voicemail").addEventListener("click", () => {
    dismissOpenCard();
    setLeadStatus("no_answer", { note: "Voicemail (Apex Dialer)" });
  });
  $("mark-answered").addEventListener("click", () => { dismissOpenCard(); });
  function bindDismiss(id) {
    const el = $(id);
    if (!el) return;
    el.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismissOpenCard();
    });
  }
  bindDismiss("answered-close-x");
  bindDismiss("answered-close");
  bindDismiss("answered-minimize");
  function escInFormField(e) {
    /* Esc inside a date / text field (or its picker) belongs to that field. It
       must never close the whole card and throw away the form. */
    const t = e.target;
    return !!(t && t.tagName && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) && t.closest && t.closest("#status-pick, #lv-confirm"));
  }
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (escInFormField(e)) return;
    const ov = $("answered-overlay");
    if (ov && ov.classList.contains("show")) {
      e.preventDefault();
      dismissOpenCard();
    }
  });
  const overlayEl = $("answered-overlay");
  /* Backdrop click closes only when the press AND the release were both on the
     backdrop, and never while a follow-up / confirm form is open. */
  let overlayDownOnBackdrop = false;
  if (overlayEl) {
    overlayEl.addEventListener("mousedown", (e) => { overlayDownOnBackdrop = e.target === overlayEl; });
    overlayEl.addEventListener("click", (e) => {
      const ok = e.target === overlayEl && overlayDownOnBackdrop;
      overlayDownOnBackdrop = false;
      if (!ok || formInUse()) return;
      dismissOpenCard();
    });
  }
  const copyInbound = $("copy-inbound-number");
  if (copyInbound) {
    copyInbound.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const num = (state && state.inboundPopup && (state.inboundPopup.phone || (state.inboundPopup.lead && (state.inboundPopup.lead.e164 || state.inboundPopup.lead.phone)))) || "";
      if (!num) { toast("No number to copy."); return; }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(num);
          toast("Number copied.");
        } else {
          toast(num);
        }
      } catch (_) {
        toast(num);
      }
    });
  }
  function prepareManualMove() {
    statusTargetId = selectedId();
    statusManual = true;
    statusInbound = false;
  }
  function leadBucket(lead) {
    if (!lead) return "";
    if (lead.listName === "no_answer" || lead.stage === "no_answer") return "no_answer";
    if (lead.listName === "bid_sent" || lead.stage === "bid_sent") return "bid_sent";
    if (lead.listName === "follow_ups" || lead.listName === "calls_today" || lead.needsFollowUp) return "follow_up";
    if (lead.listName === "active" || lead.stage === "claimed") return "active";
    return lead.listName || "";
  }
  function renderMoveTo() {
    const box = $("move-to");
    if (!box) return;
    const pick = $("status-pick");
    const pickOpen = !!(pick && !pick.classList.contains("hidden"));
    const fuOpen = $("fu-form") && !$("fu-form").classList.contains("hidden");
    const hardOpen = hardConfirmOpen();
    const awaiting = state && state.awaitingStatus;
    const current = state && (state.current || null);
    const sel = selectedId();
    const lists = (state && state.lists) || {};
    const fromLists = []
      .concat(lists.calls_today || [], lists.no_answer || [], lists.follow_ups || [], lists.active || [], lists.bid_sent || [])
      .find((l) => l && l.id === sel);
    const lead = fromLists || (current && current.id === sel && current.listName !== "unclaimed" && current.stage !== "unclaimed" ? current : null);
    const hide = !lead || lead.listName === "unclaimed" || lead.stage === "unclaimed" || lead.doNotContact && false;
    if (hide || !sel || fuOpen || hardOpen) {
      box.classList.add("hidden");
      return;
    }
    // Keep Move to visible while awaiting a call outcome — they can still
    // move a *different* selected lead; for the current one, status-pick
    // already covers after-call marking. Show alongside unless that's messy:
    // show when a list lead is selected.
    box.classList.remove("hidden");
    const bucket = leadBucket(lead);
    const toggle = (id, hideBtn) => {
      const b = $(id);
      if (b) b.classList.toggle("hidden", !!hideBtn);
    };
    toggle("move-active", bucket === "active");
    toggle("move-fu-no-answer", bucket !== "follow_up");
    toggle("move-no-answer", bucket === "no_answer");
    toggle("move-follow-up", bucket === "follow_up");
    toggle("move-bid-sent", bucket === "bid_sent");
    toggle("move-sold", false);
    toggle("move-lost", false);
  }
  function onMove(id, fn) {
    const el = $(id);
    if (el) el.addEventListener("click", (e) => { e.preventDefault(); fn(); });
  }
  onMove("move-active", () => { prepareManualMove(); openHardConfirm("active"); });
  function neverTextLead(lead) {
    if (!lead) return null;
    if (lead.doNotContact || lead.skipReason === "do_not_contact") return "do_not_contact";
    if (lead.skipReason === "stop") return "stop";
    if (lead.stage === "sold" || lead.skipReason === "sold") return "sold";
    if (lead.currentClient || lead.skipReason === "current_client") return "current_client";
    return null;
  }
  function neverTextToast(lead) {
    const name = (lead && lead.name) || "This lead";
    const r = neverTextLead(lead);
    if (r === "do_not_contact") return name + " is on the never-text list. The move was not made and no text was sent.";
    if (r === "stop") return name + " opted out (STOP). The move was not made and no text was sent.";
    if (r === "sold") return name + " is marked Sold. The move was not made and no text was sent.";
    if (r === "current_client") return name + " is a current client. The move was not made and no text was sent.";
    return name + " must not be texted. The move was not made and no text was sent.";
  }
  onMove("move-fu-no-answer", () => {
    prepareManualMove();
    const sel = selectedId();
    if (sel) submitFollowUpNoAnswer(sel, { manual: true });
  });
  onMove("move-no-answer", () => {
    prepareManualMove();
    const sel = selectedId();
    const lists = (state && state.lists) || {};
    const lead = []
      .concat(lists.calls_today || [], lists.no_answer || [], lists.follow_ups || [], lists.active || [], lists.bid_sent || [])
      .find((l) => l && l.id === sel) || (state && state.current);
    if (neverTextLead(lead)) {
      toast(neverTextToast(lead));
      statusManual = false;
      return;
    }
    openHardConfirm("no_answer");
  });
  onMove("move-follow-up", () => { prepareManualMove(); openFollowUpForm(); });
  onMove("move-bid-sent", () => { prepareManualMove(); openHardConfirm("bid_sent"); });
  onMove("move-sold", () => { prepareManualMove(); openHardConfirm("sold"); });
  onMove("move-lost", () => { prepareManualMove(); openHardConfirm("lost"); });
  function inboundLeadId() {
    return (state && state.inboundPopup && state.inboundPopup.lead && state.inboundPopup.lead.id) || null;
  }
  function prepareInboundStatus() {
    statusTargetId = inboundLeadId();
    statusInbound = true;
    const pick = $("status-pick");
    if (pick) pick.classList.add("front");
  }
  const inNa = $("inbound-na");
  const inFu = $("inbound-fu");
  const inSold = $("inbound-sold");
  const inLost = $("inbound-lost");
  if (inNa) inNa.addEventListener("click", () => { prepareInboundStatus(); setLeadStatus("no_answer"); });
  if (inFu) inFu.addEventListener("click", () => { prepareInboundStatus(); openFollowUpForm(); });
  const inBid = $("inbound-bid");
  if (inBid) inBid.addEventListener("click", () => { prepareInboundStatus(); openHardConfirm("bid_sent"); });
  if (inSold) inSold.addEventListener("click", () => { prepareInboundStatus(); openHardConfirm("sold"); });
  if (inLost) inLost.addEventListener("click", () => { prepareInboundStatus(); openHardConfirm("lost"); });

  // ---- search bar + open-any-lead card (never places a call) ----
  const searchInput = $("lead-search");
  const searchBox = $("search-results");
  const searchClear = $("search-clear");
  let searchTimer = null;
  let searchSeq = 0;
  let viewerSeed = null;
  let viewerSeq = 0;
  let viewerBusy = false;
  let viewerHard = null;

  function searchDigits(q) {
    let d = String(q || "").replace(/\D/g, "");
    if (d.length === 11 && d[0] === "1") d = d.slice(1);
    return d;
  }
  function hideSearchResults() {
    if (searchBox) { searchBox.classList.add("hidden"); searchBox.innerHTML = ""; }
  }
  function showSearchMessage(msg) {
    if (!searchBox) return;
    searchBox.innerHTML = `<div class="search-empty">${esc(msg)}</div>`;
    searchBox.classList.remove("hidden");
  }
  async function runSearch(q, opts) {
    q = (q || "").trim();
    if (searchClear) searchClear.classList.toggle("hidden", !q);
    if (!q) { hideSearchResults(); return; }
    const hasAlpha = /[A-Za-z]/.test(q);
    if (!hasAlpha && searchDigits(q).length < 3) {
      showSearchMessage("Keep typing the phone number…");
      return;
    }
    const seq = ++searchSeq;
    let r;
    try {
      r = await api("/api/search?q=" + encodeURIComponent(q), { method: "GET" });
    } catch (err) {
      if (seq === searchSeq && !err.auth) showSearchMessage(err.message || "Search failed.");
      return;
    }
    if (seq !== searchSeq) return;
    const rows = (r && r.results) || [];
    if (!rows.length) { showSearchMessage("No lead found"); return; }
    const exactPhone = !hasAlpha && searchDigits(q).length >= 10;
    if (rows.length === 1 && (exactPhone || (opts && opts.enter))) {
      hideSearchResults();
      openLeadViewer(rows[0]);
      return;
    }
    searchBox.innerHTML = rows.map((l) => {
      const sub = [l.phone, l.address || l.state].filter(Boolean).join(" · ");
      return `<button type="button" class="search-item" data-search-id="${esc(l.id)}"><span class="si-main"><span class="si-nm">${esc(l.name)}</span>${sub ? `<span class="si-sub">${esc(sub)}</span>` : ""}</span><span class="si-badge b-${esc(l.bucket)}">${esc(l.bucketLabel || l.bucket)}</span></button>`;
    }).join("");
    searchBox.classList.remove("hidden");
    searchBox._rows = rows;
  }
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runSearch(searchInput.value), 250);
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(searchTimer);
        runSearch(searchInput.value, { enter: true });
      } else if (e.key === "Escape") {
        if (searchInput.value) { searchInput.value = ""; if (searchClear) searchClear.classList.add("hidden"); }
        hideSearchResults();
        searchInput.blur();
      }
    });
    searchInput.addEventListener("focus", () => { try { searchInput.select(); } catch (_) {} });
  }
  if (searchClear) {
    searchClear.addEventListener("click", () => {
      searchInput.value = "";
      searchClear.classList.add("hidden");
      hideSearchResults();
      searchInput.focus();
    });
  }
  if (searchBox) {
    searchBox.addEventListener("click", (e) => {
      const it = e.target.closest("[data-search-id]");
      if (!it) return;
      const id = it.getAttribute("data-search-id");
      const row = (searchBox._rows || []).find((x) => x.id === id);
      hideSearchResults();
      if (row) openLeadViewer(row);
    });
  }
  document.addEventListener("click", (e) => {
    const wrap = $("search-wrap");
    if (wrap && !wrap.contains(e.target)) hideSearchResults();
  });

  const BUCKET_LABEL = { calls_today: "Calls for Today", no_answer: "Didn't Answer", bad_phone: "Bad Phone Number", follow_ups: "Follow Up", active: "Active", bid_sent: "Bid Sent", unclaimed: "New Leads by Angi", uploaded: "Uploaded Leads", website: "New Leads by Website", thumbtack: "New Leads by Thumbtack", sold: "Sold", lost: "Lost" };

  // Click a lead in a list. The lead on the live call keeps its call card;
  // every other lead opens the full client card without calling anyone.
  function openLeadFromList(id) {
    if (!id || !state) return;
    const lead = leadById(id) || ((state.lists && state.lists.unclaimed) || []).find((l) => l && l.id === id) || ((state.lists && state.lists.uploaded) || []).find((l) => l && l.id === id) || ((state.lists && state.lists.website) || []).find((l) => l && l.id === id) || null;
    const liveCallLead = !!(state.current && state.current.id === id && (
      outboundPopPhases(state) || state.singleCall || state.awaitingStatus
    ));
    if (liveCallLead) { selectLead(id); return; }
    const idle = !state.running && !state.singleCall && !state.awaitingStatus && (state.phase || "idle") === "idle";
    // Only when nothing is happening: also select it so the dock Call button
    // points at this lead. This never places a call by itself.
    if (idle) selectLead(id);
    const bucket = (lead && (lead.listName || lead.stage)) || "";
    openLeadViewer({
      id,
      name: (lead && lead.name) || "Lead",
      bucket,
      bucketLabel: BUCKET_LABEL[bucket] || bucket,
      readOnly: bucket === "unclaimed" || bucket === "uploaded" || bucket === "website" || bucket === "thumbtack",
      pub: lead || null,
    });
  }

  function viewerOpen() {
    const el = $("lead-viewer");
    return !!(el && el.classList.contains("show"));
  }
  function closeLeadViewer() {
    const el = $("lead-viewer");
    if (el) el.classList.remove("show");
    viewerSeed = null;
    viewerSeq += 1;
    viewerHard = null;
    viewerShowActions(false);
  }
  function viewerLead() {
    return (viewerSeed && (viewerSeed.lead || viewerSeed.pub)) || viewerSeed || {};
  }
  function viewerShowActions(on) {
    const act = $("lv-actions");
    const conf = $("lv-confirm");
    if (conf) conf.classList.add("hidden");
    if ($("lv-fu-form")) $("lv-fu-form").classList.add("hidden");
    if ($("lv-hard")) $("lv-hard").classList.add("hidden");
    if (act) act.classList.toggle("hidden", !on);
  }
  function viewerRenderActions() {
    const s = viewerSeed;
    const act = $("lv-actions");
    if (!s || !act) return;
    const ro = !!s.readOnly || s.limited;
    if (ro) {
      act.classList.add("hidden");
      return;
    }
    const b = s.bucket;
    const fu = $("lv-fu");
    if (fu) fu.textContent = (b === "follow_ups" || b === "calls_today") ? "Reschedule Follow Up" : "Follow Up";
    const show = (id, on) => { const el = $(id); if (el) el.classList.toggle("hidden", !on); };
    show("lv-fu-na", b === "follow_ups" || b === "calls_today");
    show("lv-na", b !== "no_answer");
    show("lv-vm", b !== "no_answer");
    show("lv-active", b !== "active");
    show("lv-bid", b !== "bid_sent");
    viewerShowActions(true);
  }
  function viewerRenderBody() {
    const s = viewerSeed;
    const body = $("lv-body");
    if (!s || !body) return;
    const data = s.card || s.lead || s.pub || null;
    let h = "";
    if (s.limited) {
      const inboxName = s.bucket === "uploaded" ? "Uploaded Leads" : s.bucket === "website" ? "New Leads by Website" : s.bucket === "thumbtack" ? "New Leads by Thumbtack" : "New Leads by Angi";
      h = `<div class="section"><h3>${esc(inboxName)}</h3><p class="notes">${esc(s.name || "This lead")}${s.lead && s.lead.state ? " · " + esc(s.lead.state) : ""}</p><p class="empty">Claim this lead from ${esc(inboxName)} to see their phone number and project details.</p></div>`;
    } else if (data) {
      h = cardHtml(data, false, { dialable: true });
      if (!s.card && !s.error) h += `<p class="empty lv-loading">Loading recent texts and notes…</p>`;
    } else {
      h = `<p class="empty">Loading client info…</p>`;
    }
    if (s.error) h += `<p class="err">${esc(s.error)}</p>`;
    if (s.readOnly && !s.limited) h += `<p class="empty lv-ro">This lead is ${esc((s.bucketLabel || "closed").toLowerCase())}, so it is read-only here. Change it in the Apex app if you need to.</p>`;
    body.innerHTML = h;
  }
  async function openLeadViewer(seed) {
    if (!seed || !seed.id) return;
    const el = $("lead-viewer");
    if (!el) return;
    const mySeq = ++viewerSeq;
    viewerSeed = Object.assign({}, seed, { card: null, error: null });
    viewerHard = null;
    $("lv-name").textContent = seed.name || "Lead";
    setViewerKicker();
    viewerRenderActions();
    viewerRenderBody();
    el.classList.add("show");
    el.scrollTop = 0;
    try {
      const r = await api("/api/lead/" + encodeURIComponent(seed.id), { method: "GET" });
      if (mySeq !== viewerSeq || !viewerSeed) return;
      viewerSeed = Object.assign({}, viewerSeed, {
        card: r.card || null,
        lead: r.lead || null,
        bucket: r.bucket || viewerSeed.bucket,
        bucketLabel: r.bucketLabel || viewerSeed.bucketLabel,
        readOnly: !!r.readOnly,
        limited: !!r.limited,
        name: (r.lead && r.lead.name) || viewerSeed.name,
      });
      $("lv-name").textContent = viewerSeed.name || "Lead";
      setViewerKicker();
      const wasConfirming = !$("lv-confirm").classList.contains("hidden");
      if (!wasConfirming) viewerRenderActions();
      viewerRenderBody();
    } catch (err) {
      if (mySeq !== viewerSeq || !viewerSeed) return;
      if (err.auth) return;
      viewerSeed.error = err.message || "Could not load this lead.";
      viewerRenderBody();
    }
  }

  function viewerNeverText() {
    return neverTextLead(Object.assign({}, viewerSeed && viewerSeed.pub, viewerSeed && viewerSeed.lead));
  }
  function viewerOpenHard(action) {
    const name = (viewerSeed && viewerSeed.name) || "this lead";
    viewerHard = action;
    viewerShowActions(false);
    $("lv-confirm").classList.remove("hidden");
    $("lv-hard").classList.remove("hidden");
    $("lv-hard-err").classList.add("hidden");
    const title = $("lv-hard-title");
    const sub = $("lv-hard-sub");
    const btn = $("lv-hard-confirm");
    const none = " It will not place a call, count as a no-answer attempt, or move the dial queue.";
    if (action === "sold") {
      title.textContent = "Mark " + name + " as Sold?";
      sub.textContent = "This also updates the Apex phone app and is hard to undo. No text will be sent. The intake email will be skipped." + none;
      btn.textContent = "Confirm Sold"; btn.className = "btn btn-status-sold";
    } else if (action === "bid_sent") {
      title.textContent = "Mark " + name + " as Bid Sent?";
      sub.textContent = "This moves them to Bid Sent in the Apex app. No text will be sent. Bid Sent leads are not auto-moved to Lost Job." + none;
      btn.textContent = "Confirm Bid Sent"; btn.className = "btn btn-status-bid";
    } else if (action === "lost") {
      title.textContent = "Mark " + name + " as Lost Job?";
      sub.textContent = "This also updates the Apex phone app and is hard to undo. No text will be sent." + none;
      btn.textContent = "Confirm Lost Job"; btn.className = "btn btn-status-lost";
    } else if (action === "active") {
      title.textContent = "Move " + name + " to Active?";
      sub.textContent = "This updates the Apex phone app. No text will be sent." + none;
      btn.textContent = "Confirm — Move to Active"; btn.className = "btn";
    } else if (action === "follow_up_no_answer") {
      const day = nextBusinessDay();
      title.textContent = "No answer — reschedule " + name + "?";
      sub.textContent = "They stay in Follow Up. This adds one to the No answer counter and sets the callback for " + day + " (next business day). No text is sent now. This does not count toward the 10-attempt Lost Job rule." + none;
      btn.textContent = "Confirm — No answer"; btn.className = "btn btn-status-na";
    } else if (action === "voicemail") {
      title.textContent = "Mark " + name + " as Voicemail (Didn't Answer)?";
      sub.textContent = "This moves them to Didn't Answer with a Voicemail note and texts " + name + ". If it's our first time reaching out, they get the friendly first-contact text with their name." + none;
      btn.textContent = "Confirm — Voicemail"; btn.className = "btn btn-status-na";
    } else {
      title.textContent = "Move " + name + " to Didn't Answer?";
      sub.textContent = "This will send the usual Didn't Answer text to " + name + ". This updates the Apex app." + none;
      btn.textContent = "Confirm — Move to Didn't Answer"; btn.className = "btn btn-status-na";
    }
    $("lv-hard-note").value = "";
  }
  function viewerOpenFu() {
    viewerHard = null;
    viewerShowActions(false);
    $("lv-confirm").classList.remove("hidden");
    $("lv-fu-form").classList.remove("hidden");
    const input = $("lv-fu-date");
    const today = denverToday();
    input.min = today;
    if (!input.value || input.value < today) input.value = addDaysIso(today, 2);
    $("lv-fu-err").classList.add("hidden");
    $("lv-fu-note").value = "";
    setupFuChips("lv-fu-chips", "lv-fu-date");
  }
  function viewerBack() {
    viewerHard = null;
    viewerRenderActions();
    if ($("lv-confirm")) $("lv-confirm").classList.add("hidden");
    if ($("lv-fu-form")) $("lv-fu-form").classList.add("hidden");
    if ($("lv-hard")) $("lv-hard").classList.add("hidden");
  }
  async function viewerSubmit(action, extra, errEl) {
    if (viewerBusy || !viewerSeed) return;
    viewerBusy = true;
    const id = viewerSeed.id;
    const name = viewerSeed.name || "Lead";
    try {
      const apiAction = action === "voicemail" ? "no_answer" : action;
      const body = Object.assign({}, extra || {}, { action: apiAction, leadId: id, manual: true, view: true, inbound: false });
      const snap = await api("/api/set-status", { method: "POST", body: JSON.stringify(body) });
      state = snap;
      let msg = name + " updated in the Apex app.";
      const res = snap.statusResult || {};
      if (res.already) msg = name + " is already there. Nothing was changed.";
      else if (apiAction === "follow_up_no_answer") {
        const n = res.followUpNoAnswerCount;
        const d = res.followUpDate || (extra && extra.date) || "the next business day";
        msg = name + ": no answer counted" + (n != null ? " (" + n + ")" : "") + ". Follow-up rescheduled for " + d + ". No text was sent.";
      }
      else if (apiAction === "no_answer") msg = (res.lead && res.lead.stage === "bid_sent") ? name + " stayed in Bid Sent. No text was sent." : name + " moved to Didn't Answer. The usual Didn't Answer text was sent.";
      else if (apiAction === "follow_up") msg = name + " moved to Follow Ups" + (extra && extra.date ? ". A text is scheduled for " + extra.date + " at 9:00 AM Mountain Time." : ".");
      else if (apiAction === "sold") msg = name + " marked Sold in the Apex app. No text was sent.";
      else if (apiAction === "bid_sent") msg = name + " marked Bid Sent in the Apex app. No text was sent.";
      else if (apiAction === "lost") msg = name + " marked Lost Job in the Apex app. No text was sent.";
      else if (apiAction === "active") msg = name + " moved to Active in the Apex app. No text was sent.";
      toast(msg, 5000);
      closeLeadViewer();
      try { render(); } catch (_) {}
    } catch (err) {
      if (err.auth) return;
      const m = err.message || "Could not update this lead.";
      if (errEl) { errEl.textContent = m; errEl.classList.remove("hidden"); }
      toast(m, 5000);
    } finally {
      viewerBusy = false;
    }
  }
  function viewerBlockedText() {
    const r = viewerNeverText();
    if (!r) return false;
    toast(neverTextToast(Object.assign({}, viewerSeed && viewerSeed.pub, viewerSeed && viewerSeed.lead)));
    return true;
  }
  $("lv-fu").addEventListener("click", viewerOpenFu);
  const lvFuNa = $("lv-fu-na");
  if (lvFuNa) lvFuNa.addEventListener("click", () => viewerOpenHard("follow_up_no_answer"));
  $("lv-na").addEventListener("click", () => { if (!viewerBlockedText()) viewerOpenHard("no_answer"); });
  $("lv-vm").addEventListener("click", () => { if (!viewerBlockedText()) viewerOpenHard("voicemail"); });
  $("lv-active").addEventListener("click", () => viewerOpenHard("active"));
  const lvBid = $("lv-bid");
  if (lvBid) lvBid.addEventListener("click", () => viewerOpenHard("bid_sent"));
  $("lv-sold").addEventListener("click", () => viewerOpenHard("sold"));
  $("lv-lost").addEventListener("click", () => viewerOpenHard("lost"));
  $("lv-hard-cancel").addEventListener("click", viewerBack);
  $("lv-fu-cancel").addEventListener("click", viewerBack);
  $("lv-hard-confirm").addEventListener("click", () => {
    if (!viewerHard) return;
    const note = $("lv-hard-note").value.trim();
    const extra = {};
    if (viewerHard === "voicemail") extra.note = note ? "Voicemail (Apex Dialer): " + note : "Voicemail (Apex Dialer)";
    else if (note) extra.note = note;
    viewerSubmit(viewerHard, extra, $("lv-hard-err"));
  });
  $("lv-fu-confirm").addEventListener("click", () => {
    const date = $("lv-fu-date").value || "";
    const note = ($("lv-fu-note").value || "").trim();
    const err = $("lv-fu-err");
    const today = denverToday();
    if (!date || date < today) {
      err.textContent = date && date < today ? "Follow-up date can't be in the past." : "Pick a follow-up date.";
      err.classList.remove("hidden");
      return;
    }
    err.classList.add("hidden");
    viewerSubmit("follow_up", Object.assign({ date }, note ? { note } : {}), err);
  });
  ["lv-close-x", "lv-close"].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); closeLeadViewer(); });
  });
  const viewerEl = $("lead-viewer");
  if (viewerEl) {
    viewerEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-dial-lead]");
      if (!btn || !viewerEl.contains(btn)) return;
      e.preventDefault();
      e.stopPropagation();
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return;
      const id = btn.getAttribute("data-dial-lead");
      if (id) startManualCall(id);
    });
  }
  let pendingBad = null;
  function askBadPhone(btn) {
    pendingBad = {
      leadId: btn.getAttribute("data-bad-lead"),
      phone: btn.getAttribute("data-bad-phone"),
      name: btn.getAttribute("data-bad-name") || "this lead",
      only: btn.getAttribute("data-bad-only") === "1",
    };
    const box = $("bad-phone-confirm");
    const title = $("bad-phone-title");
    const sub = $("bad-phone-sub");
    const err = $("bad-phone-err");
    if (err) err.classList.add("hidden");
    if (title) title.textContent = "Mark " + pendingBad.phone + " as a bad phone number?";
    if (sub) {
      sub.textContent = pendingBad.only
        ? "This is the only number on " + pendingBad.name + ". It will be removed and " + pendingBad.name + " will move to Bad Phone Number, out of the calling lists. No text is sent."
        : "This removes " + pendingBad.phone + " from " + pendingBad.name + " and saves it under Bad Phone Number. " + pendingBad.name + " stays in this list with the other numbers. No text is sent.";
    }
    if (box) box.classList.remove("hidden");
  }
  function closeBadPhone() {
    const box = $("bad-phone-confirm");
    if (box) box.classList.add("hidden");
    pendingBad = null;
  }
  async function submitBadPhone() {
    const pending = pendingBad;
    if (!pending || !pending.leadId || !pending.phone) return;
    const err = $("bad-phone-err");
    const btn = $("bad-phone-confirm-btn");
    if (btn) btn.disabled = true;
    try {
      const snap = await api("/api/bad-phone", { method: "POST", body: JSON.stringify({ leadId: pending.leadId, phone: pending.phone }) });
      state = snap;
      const moved = !!(snap.badPhoneResult && snap.badPhoneResult.leadMoved);
      closeBadPhone();
      if (moved) {
        toast((pending.name || "This lead") + " moved to Bad Phone Number. That was the only number.");
        closeLeadViewer();
      } else {
        toast("Removed " + pending.phone + ". The other numbers are still on " + (pending.name || "this lead") + ".");
        if (viewerOpen() && viewerSeed && viewerSeed.id === pending.leadId) {
          try {
            const r = await api("/api/lead/" + encodeURIComponent(pending.leadId), { method: "GET" });
            viewerSeed = Object.assign({}, viewerSeed, {
              card: r.card || null,
              lead: r.lead || null,
              bucket: r.bucket || viewerSeed.bucket,
              bucketLabel: r.bucketLabel || viewerSeed.bucketLabel,
              readOnly: !!r.readOnly,
              limited: !!r.limited,
            });
            setViewerKicker();
            viewerRenderActions();
            viewerRenderBody();
          } catch (_) {}
        }
      }
      try { render(); } catch (_) {}
    } catch (err2) {
      if (err2.auth) return;
      if (err) { err.textContent = err2.message || "Could not mark that number."; err.classList.remove("hidden"); }
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  document.addEventListener("click", (e) => {
    const bad = e.target.closest && e.target.closest("[data-bad-phone]");
    if (!bad) return;
    e.preventDefault();
    e.stopPropagation();
    askBadPhone(bad);
  });
  async function restoreBadPhone(btn) {
    const phoneId = btn.getAttribute("data-restore-phone");
    const num = btn.getAttribute("data-restore-num") || "this number";
    const name = btn.getAttribute("data-restore-name") || "this lead";
    const moved = btn.getAttribute("data-restore-moved") === "1";
    const msg = moved
      ? "Put " + num + " back on " + name + "? " + name + " goes back to the list it was in before."
      : "Put " + num + " back on " + name + "?";
    if (!phoneId || !window.confirm(msg)) return;
    btn.disabled = true;
    try {
      const snap = await api("/api/bad-phone/restore", { method: "POST", body: JSON.stringify({ phoneId }) });
      state = snap;
      const r = snap.restoreResult || {};
      toast(r.leadRestored ? (num + " is back on " + name + ", and " + name + " is back in " + (({ claimed: "Active", no_answer: "Didn't Answer", bid_sent: "Bid Sent", unclaimed: "New Leads", sold: "Sold", lost: "Lost" })[r.stage] || "its list") + ".") : (num + " is back on " + name + "."));
      try { render(); } catch (_) {}
    } catch (err2) {
      if (err2.auth) return;
      toast(err2.message || "Could not restore that number.");
      btn.disabled = false;
    }
  }
  document.addEventListener("click", (e) => {
    const rb = e.target.closest && e.target.closest("[data-restore-phone]");
    if (!rb) return;
    e.preventDefault();
    e.stopPropagation();
    void restoreBadPhone(rb);
  }, true);
  const badConfirm = $("bad-phone-confirm-btn");
  const badCancel = $("bad-phone-cancel");
  if (badConfirm) badConfirm.addEventListener("click", () => { void submitBadPhone(); });
  if (badCancel) badCancel.addEventListener("click", closeBadPhone);
  let viewerDownOnBackdrop = false;
  if (viewerEl) {
    viewerEl.addEventListener("mousedown", (e) => { viewerDownOnBackdrop = e.target === viewerEl; });
    viewerEl.addEventListener("click", (e) => {
      const ok = e.target === viewerEl && viewerDownOnBackdrop;
      viewerDownOnBackdrop = false;
      if (ok && !formInUse()) closeLeadViewer();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !viewerOpen()) return;
    if (escInFormField(e)) return;
    const ov = $("answered-overlay");
    if (ov && ov.classList.contains("show")) return;
    e.preventDefault();
    closeLeadViewer();
  });

  // ---- rendering ----

  function firstNameFrom(full) {
    const s = String(full || "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    if (s.indexOf(",") >= 0) {
      const after = s.split(",")[1].trim();
      if (after) return after.split(" ")[0];
    }
    return s.split(" ")[0];
  }

  function scriptLead() {
    if (!state) return null;
    const inCall = outboundPopPhases(state);
    if (inCall && state.current) return state.current;
    if (state.selectedId) {
      const found = leadById(state.selectedId);
      if (found) return found;
    }
    return state.current || null;
  }

  function publishScriptLead() {
    try {
      const lead = scriptLead();
      const payload = {
        id: lead && lead.id ? String(lead.id) : "",
        first: firstNameFrom(lead && lead.name),
        name: lead && lead.name ? String(lead.name) : "",
        ts: Date.now()
      };
      const prevRaw = localStorage.getItem("apex-script-lead") || "";
      let prev = null;
      try { prev = prevRaw ? JSON.parse(prevRaw) : null; } catch (_) {}
      if (!payload.first && prev && prev.first) {
        payload = prev;
      } else if (!(prev && prev.id === payload.id && prev.first === payload.first)) {
        localStorage.setItem("apex-script-lead", JSON.stringify(payload));
      }
      const link = document.querySelector("a.script-link");
      if (link) {
        const base = link.getAttribute("data-script-base") || link.getAttribute("href").split("?")[0];
        link.setAttribute("data-script-base", base);
        link.href = payload.first ? base + "?first=" + encodeURIComponent(payload.first) : base;
      }
    } catch (_) {}
  }

  function render() {
    if (!state) return;
    publishScriptLead();
    if (state.localMode !== undefined) localMode = !!state.localMode;
    // A form or date picker is open and nothing that matters changed (a routine
    // poll / SSE tick / list refresh): leave the DOM alone so the picker stays open.
    const sig = renderSig(state);
    if (formInUse() && sig === lastRenderSig) { renderPending = true; return; }
    lastRenderSig = sig;
    renderPending = false;
    const running = !!state.running;
    const phase = state.phase || "idle";
    const current = state.current;
    const isCaller = !state.callerDeviceId || state.callerDeviceId === deviceId;

    const pill = $("run-pill");
    pill.textContent = running ? "Running" : "Stopped";
    pill.className = "pill " + (running ? "on" : "off");

    const toggle = $("toggle");
    toggle.textContent = running ? "Stop Dialer" : "Start Dialer";
    toggle.className = "btn " + (running ? "btn-stop" : "btn-start");

    const kicker = $("kicker");
    const name = $("lead-name");
    const meta = $("lead-meta");
    const scope = $("lead-scope");
    const hero = $("hero");
    hero.classList.toggle("answered-edge", phase === "answered");

    if (phase === "answered" && current) {
      kicker.className = "kicker live";
      kicker.textContent = "They answered";
      name.textContent = current.name || "Lead";
      setHtml(meta, line(current));
      scope.textContent = current.scope || current.lastNote || "";
    } else if ((phase === "ringing" || phase === "dialing") && current) {
      kicker.className = "kicker ring";
      kicker.textContent = phase === "ringing" ? "Ringing" : "Dialing";
      name.textContent = current.name || "Lead";
      setHtml(meta, line(current));
      scope.textContent = current.scope || current.lastNote || "";
    } else if (phase === "countdown" && current) {
      kicker.className = "kicker ring";
      kicker.textContent = running ? "Up next" : "Ready";
      name.textContent = current.name || "Lead";
      setHtml(meta, line(current));
      scope.textContent = current.scope || current.lastNote || "";
    } else if (phase === "awaiting_tap" && current) {
      kicker.className = "kicker ring";
      kicker.textContent = isCaller ? (isIOS ? "Tap to place the call" : "Calling") : "Calling from your other device";
      name.textContent = current.name || "Lead";
      setHtml(meta, line(current));
      scope.textContent = current.scope || current.lastNote || "";
    } else if (current && running) {
      kicker.className = "kicker";
      kicker.textContent = "Current";
      name.textContent = current.name || "Lead";
      setHtml(meta, line(current));
      scope.textContent = current.scope || "";
    } else if (!running && current && phase === "answered") {
      kicker.className = "kicker live";
      kicker.textContent = "Still on the call — auto-dial is stopped";
      name.textContent = current.name || "Lead";
      setHtml(meta, line(current));
    } else {
      kicker.className = "kicker";
      kicker.textContent = running ? "Loading" : "Ready";
      name.textContent = running && state.queueLength === 0 ? "Queue is empty" : (LIST_TITLES[state.dialList] || "Your leads");
      meta.textContent = running
        ? "No one left to auto-dial in this list."
        : "Pick a list, then press Start Dialer — or click any lead and press Call to reach just that person. Calls open in the Quo desktop app. Their info pops up before you call, and stays open until you close it or the next call starts.";
      scope.textContent = "";
    }

    if (phase === "awaiting_status" && current) {
      kicker.className = "kicker ring";
      kicker.textContent = running ? "Call finished — countdown paused" : "Call finished";
      name.textContent = current.name || "Lead";
      setHtml(meta, line(current));
      scope.textContent = current.scope || current.lastNote || "";
    }

    // Countdown
    const cd = $("countdown-wrap");
    if (phase === "countdown" && running && !state.awaitingStatus) {
      cd.classList.remove("hidden");
      $("countdown-num").textContent = state.countdownLeft ?? "…";
      const lbl = $("countdown-label");
      if (lbl) lbl.textContent = "Calling next — tap Hold to wait";
    } else if (state.awaitingStatus) {
      cd.classList.add("hidden");
    } else {
      cd.classList.add("hidden");
    }

    // After-call status pick — countdown stays paused until a choice or Skip.
    const pick = $("status-pick");
    const fuOpen = $("fu-form") && !$("fu-form").classList.contains("hidden");
    const inboundFormOpen = statusInbound && (hardConfirmOpen() || fuOpen);
    if (state.awaitingStatus && current) {
      pick.classList.remove("hidden");
      hero.classList.add("awaiting");
      syncFollowUpNoAnswerButtons(current);
      const sub = $("status-pick-sub");
      if (sub) {
        sub.textContent = running
          ? "The auto-dial countdown is paused until you choose, or skip."
          : "Pick a status for this lead, or skip to leave it where it is.";
      }
    } else if (hardConfirmOpen() || inboundFormOpen) {
      pick.classList.remove("hidden");
      if (statusInbound) pick.classList.add("front");
      hero.classList.add("awaiting");
    } else {
      pick.classList.add("hidden");
      pick.classList.remove("front");
      hero.classList.remove("awaiting");
      closeFollowUpForm();
    }

    // Tap-to-call CTA: show on the caller device whenever a call should go out.
    const cta = $("call-cta");
    const shouldShowCta =
      isCaller &&
      (running || state.singleCall) &&
      current &&
      (phase === "awaiting_tap" || phase === "countdown" || phase === "dialing") &&
      (isIOS || phase === "awaiting_tap" || openedDialFor !== current.id);
    if (shouldShowCta && phase !== "countdown") {
      cta.classList.add("show");
      cta.textContent = `Tap to call ${current.name || ""}`.trim();
    } else if (shouldShowCta && phase === "countdown" && isIOS) {
      cta.classList.add("show");
      cta.textContent = `Get ready — tap to call ${current.name || ""}`.trim();
    } else {
      cta.classList.remove("show");
    }

    // Lead action buttons
    const actions = $("lead-actions");
    actions.innerHTML = "";
    if (current && running && phase === "countdown") {
      addBtn(actions, "Hold / cancel countdown", "btn-dark", action(() => post("/api/cancel-countdown")));
      addBtn(actions, "Skip this lead", "btn-dark", action(() => post("/api/skip")));
    }
    const canHard = current && current.listName !== "unclaimed" && current.stage !== "unclaimed" && current.id;
    if (canHard && !state.awaitingStatus && !hardConfirmOpen()) {
      addBtn(actions, "Bid Sent", "btn-status-bid", () => openHardConfirm("bid_sent"));
      addBtn(actions, "Sold", "btn-green", () => openHardConfirm("sold"));
      addBtn(actions, "Lost Job", "btn-red", () => openHardConfirm("lost"));
    }

    // Selected list (all leads, including ones Start Dialer will skip) + log
    const dialList = state.dialList || "no_answer";
    const lists = state.lists || {};
    const counts = state.counts || {};
    document.querySelectorAll("#list-tabs [data-list]").forEach((tab) => {
      const on = tab.getAttribute("data-list") === dialList;
      tab.classList.toggle("on", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    });
    ["calls_today", "no_answer", "bad_phone", "follow_ups", "active", "bid_sent", "sold", "lost"].forEach((k) => {
      const el = $("count-" + k);
      if (el) el.textContent = counts[k] != null ? counts[k] : (lists[k] || []).length;
    });
    const listTitle = LIST_TITLES[dialList] || "Leads";
    const lt = $("list-title");
    if (lt) lt.textContent = listTitle;
    const allInList = lists[dialList] || [];
    const autoCount = (state.queue || []).length;
    $("queue-count").textContent = allInList.length
      ? `(${allInList.length}${autoCount !== allInList.length ? `, ${autoCount} in auto-dial` : ""})`
      : "";
    const sel = selectedId();
    renderList($("queue-list"), allInList, (l) => leadItem(l, sel), dialList === "bad_phone" ? "No bad phone numbers yet." : dialList === "calls_today" ? "No follow-ups scheduled for today yet. Every morning at 8:30, today's Follow Ups move here." : "No leads in this list.");

    const hint = $("tab-hint");
    const skipped = state.skippedLeads || [];
    const calledToday = (allInList || []).filter((l) => l && (l.alreadyDialedToday || l.skipReason === "already_called_today"));
    if (hint && dialList === "bad_phone") {
      hint.textContent = "Numbers marked bad, with the person they came from. A lead stays where it is when other numbers remain. It moves here, out of the calling lists, only when the last number is marked bad. Start Dialer does not call this list.";
    } else if (hint) {
      const base = (dialList === "calls_today" ? "Today's Follow Ups (moved here at 8:30 AM; any not called yet from earlier days stay until you call them). " : "") + "Start Dialer will work through this list once. People already called today stay in the list (greyed) and will not be auto-dialed again. Click a lead, then Call, to reach just them.";
      const parts = [];
      if (skipped.length) {
        const bits = skipped.map((s) => (s.name || "A lead") + " — " + (s.reasonLabel || s.reason || "skipped"));
        parts.push("Start Dialer will skip " + skipped.length + ": " + bits.join("; ") + ".");
      }
      if (calledToday.length) {
        parts.push(calledToday.length + " already called today will not be auto-dialed again (you can still Call them one at a time).");
      }
      hint.textContent = parts.length ? parts.join(" ") : base;
    }
    const ls = state.lastAutoSkip;
    if (ls && ls.ts && ls.ts !== lastToastedSkip) {
      lastToastedSkip = ls.ts;
      toast("Skipped " + (ls.name || "a lead") + " — " + (ls.reasonLabel || ls.reason) + ".", 6000);
    }

    // One New Leads section: every source together, each lead labeled with where it came from
    const unclaimed = lists.new_leads || [].concat(lists.unclaimed || [], lists.uploaded || [], lists.website || []);
    const nc = $("new-leads-count");
    if (nc) nc.textContent = unclaimed.length ? `(${unclaimed.length})` : "";
    renderList($("new-leads-list"), unclaimed, (l) => newLeadItem(l, sel), "No new leads right now.");
    maybeAlertNewLeads(state.newUnclaimed || []);

    // Dock Call button — this lead only, no auto-advance
    const callBtn = $("call-one");
    const selLead = allInList.concat(unclaimed, state.current ? [state.current] : []).find((l) => l && l.id === sel) || state.current;
    const canCall = !!(
      selLead &&
      selLead.manualCallOk !== false &&
      !selLead.doNotContact &&
      selLead.phone &&
      !state.awaitingStatus &&
      phase !== "dialing" &&
      phase !== "ringing" &&
      phase !== "answered"
    );
    callBtn.disabled = !canCall;
    if (selLead && canCall) {
      callBtn.textContent = "Call " + (selLead.name || "this lead");
    } else if (state.awaitingStatus) {
      callBtn.textContent = "Pick a status first";
    } else if (selLead && selLead.doNotContact) {
      callBtn.textContent = "Do not call";
    } else if (selLead && !selLead.phone) {
      callBtn.textContent = "No phone number";
    } else {
      callBtn.textContent = "Call";
    }
    renderList($("log-list"), state.todayLog || [], (r) => {
      const tag = tagClass(r.outcome);
      const dur = r.duration ? ` · ${fmtDur(r.duration)}` : "";
      const why = r.outcome === "skipped" && (r.reasonLabel || r.reason)
        ? ` · ${esc(r.reasonLabel || r.reason)}${r.auto ? " (automatic)" : ""}`
        : "";
      const isIn = (r.direction === "incoming" || r.direction === "inbound" || r.outcome === "incoming" || r.outcome === "inbound");
      const label = isIn ? "incoming" : (r.outcome === "dialed" || r.outcome === "calling" ? "dialed" : (r.outcome === "fu_no_answer" ? "no answer" : (r.outcome || "—")));
      const tagIn = isIn ? "today-in" : tag;
      return `<div class="item"><span class="tag ${tagIn}">${esc(label)}</span><div class="nm">${esc(r.name || "—")}</div><div class="ad">${esc(fmtTime(r.ts))}${dur}${why}</div></div>`;
    }, "Nothing yet today.");

    // Preload preview (not full-screen yet)
    renderPreload();

    // Full-screen card pops before each outbound call (auto-dial and Call),
    // stays open through the call and after-call status buttons, and closes
    // automatically when the next dial starts. If Jared closes it, later
    // SSE/poll renders must not open it again for this same call session.
    const inbound = state.inboundPopup;
    const inboundId = inboundCallId(state);
    const showInboundCard = inbound && inboundId && !inbound.dismissed && !dismissedInbound.has(String(inboundId));
    if (current && outboundPopPhases(state)) {
      ensureOutboundSession(current, state);
    }
    if (showInboundCard) {
      showInbound(inbound);
      if (lastAnsweredId !== "in:" + inboundId) {
        lastAnsweredId = "in:" + inboundId;
        notifyInbound(inbound);
      }
    } else if (shouldPopOutbound(state)) {
      const mode = (phase === "answered")
        ? "answered"
        : (state.awaitingStatus || phase === "awaiting_status" || phase === "wrapping")
          ? "finished"
          : "calling";
      showAnswered(current, mode);
      const nk = cardKey(current, state) || cardSessionKey(current) || current.id;
      if (phase === "answered" && lastAnsweredId !== nk) {
        lastAnsweredId = nk;
        notifyAnswered(current);
      }
    } else {
      const ov = $("answered-overlay");
      if (ov) { ov.classList.remove("show"); ov.classList.remove("incoming"); }
    }
    const ovShown = $("answered-overlay") && $("answered-overlay").classList.contains("show");
    const inboundFormOnCard = showInboundCard && (hardConfirmOpen() || ($("fu-form") && !$("fu-form").classList.contains("hidden")));
    const needPickOnCard = !!(ovShown && (state.awaitingStatus || inboundFormOnCard));
    placeStatusPick(needPickOnCard);
    if (pick) pick.classList.toggle("front", needPickOnCard);

    renderMoveTo();

    // Auto-open dial URL on the caller device when ready.
    maybeAutoDial(isCaller);
    try { updateViewerPhoneDials(); } catch (_) {}

    lastPhase = phase;
    lastLeadId = current && current.id;
  }

  function addBtn(parent, label, cls, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn " + cls;
    b.textContent = label;
    b.addEventListener("click", fn);
    parent.appendChild(b);
  }

  function line(l) {
    const bits = [];
    if (l.phone) bits.push(`<strong>${esc(l.phone)}</strong>`);
    if (l.address) bits.push(esc(l.address));
    if (l.email) bits.push(esc(l.email));
    if (l.lastNote) bits.push(esc(clip(l.lastNote, 160)));
    return bits.join(" · ") || "";
  }

  function renderList(el, rows, html, empty) {
    if (!rows.length) {
      setHtml(el, `<div class="empty">${empty}</div>`);
      return;
    }
    setHtml(el, rows.map(html).join(""));
  }

  function renderPreload() {
    const card = state && state.card;
    const phase = state && state.phase;
    const current = state && state.current;
    const box = $("preload");
    const body = $("preload-body");
    const title = box && box.querySelector("h3");
    const calling = ["countdown", "awaiting_tap", "dialing", "ringing"].includes(phase);
    const selected = !!(card && current && card.id === current.id);
    const willShowOverlay = (function () {
      const inbound = state && state.inboundPopup;
      const inboundId = inboundCallId(state);
      const showIn = inbound && inboundId && !inbound.dismissed && !dismissedInbound.has(String(inboundId));
      return showIn || shouldPopOutbound(state);
    })();
    if (!card || willShowOverlay || (!calling && !selected)) {
      if (box) box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");
    if (title) title.textContent = "Client info";
    setHtml(body, cardHtml(card, true));
  }

  function showInbound(popup) {
    const bannerH2 = document.querySelector("#answered-overlay .answered-banner h2");
    const who = $("answered-who");
    const answered = !!(popup && (popup.answered || (popup.call && (popup.call.answeredAt || popup.call.status === "in-progress" || popup.call.status === "completed"))));
    if (bannerH2) bannerH2.textContent = answered ? "They called you" : "Incoming call";
    const name = (popup.lead && popup.lead.name) || popup.name || (popup.unknown ? "Unknown caller" : "Caller");
    if (who) who.textContent = name;
    const body = $("answered-body");
    if (popup.unknown || !popup.lead) {
      const num = popup.phone || "";
      if (body) setHtml(body, `<div class="section"><h3>Unknown caller</h3><p class="notes">${esc(num || "No number")}</p><p class="empty">No matching Apex lead for this number.</p></div>`);
    } else {
      if (body) setHtml(body, cardHtml(popup.card || popup.lead, false));
    }
    const outA = $("outbound-actions");
    const inA = $("inbound-actions");
    const unkA = $("unknown-actions");
    if (outA) outA.classList.add("hidden");
    const isUnknown = !!(popup.unknown || !popup.lead);
    if (inA) {
      if (isUnknown) inA.classList.add("hidden");
      else inA.classList.remove("hidden");
    }
    if (unkA) {
      if (isUnknown) unkA.classList.remove("hidden");
      else unkA.classList.add("hidden");
    }
    const ov = $("answered-overlay");
    if (ov) { ov.classList.add("show"); ov.classList.add("incoming"); }
    const closeX = $("answered-close-x");
    const closeBtn = $("answered-close");
    if (closeX) closeX.classList.remove("hidden");
    if (closeBtn) closeBtn.classList.remove("hidden");
  }
  function notifyInbound(popup) {
    const name = (popup && popup.lead && popup.lead.name) || (popup && popup.name) || "Unknown caller";
    const title = (popup && popup.unknown) ? "Unknown caller" : (name + " is calling you");
    try {
      if (Notification.permission === "granted") {
        new Notification(title, { body: popup.phone || "", tag: "inbound-" + (popup.callId || "") });
      }
    } catch (_) {}
  }
  function showAnswered(current, mode) {
    const outA = $("outbound-actions");
    const inA = $("inbound-actions");
    const unkA = $("unknown-actions");
    const showVm = mode === "answered";
    if (outA) outA.classList.toggle("hidden", !showVm);
    if (inA) inA.classList.add("hidden");
    if (unkA) unkA.classList.add("hidden");
    const closeX = $("answered-close-x");
    const closeBtn = $("answered-close");
    if (closeX) closeX.classList.remove("hidden");
    if (closeBtn) closeBtn.classList.remove("hidden");
    const ov = $("answered-overlay");
    if (ov) ov.classList.remove("incoming");
    const bannerH2 = document.querySelector("#answered-overlay .answered-banner h2");
    const who = $("answered-who");
    if (mode === "calling") {
      const ph = state && state.phase;
      if (bannerH2) {
        bannerH2.textContent = ph === "ringing" ? "Ringing" : (ph === "countdown" ? "About to call" : "Calling");
      }
      if (who) who.textContent = current.name || "Lead";
    } else if (mode === "finished") {
      if (bannerH2) bannerH2.textContent = "Call finished";
      if (who) who.textContent = current.name || "Lead";
    } else {
      if (bannerH2) bannerH2.textContent = "Answered";
      if (who) who.textContent = current.name || "They answered";
    }
    const bodyCard = (state && state.card && current && state.card.id === current.id) ? state.card : current;
    setHtml($("answered-body"), cardHtml(bodyCard, false));
    $("answered-overlay").classList.add("show");
  }

  function cardHtml(card, compact, opts) {
    if (!card) return "<p class='empty'>Loading client info…</p>";
    const notion = card.notion || {};
    const phoneLead = Object.assign({}, card, { id: card.id || (opts && opts.leadId) || "" });
    const phoneCell = (opts && opts.dialable && window.ApexDialHelpers)
      ? ApexDialHelpers.phoneLinesHtml(phoneLead, state, Object.assign({}, dialFlags(), opts.flags || {}))
      : "";
    const phoneText = (card.phones && card.phones.length) ? card.phones.join(", ") : card.phone;
    const rows = [
      (phoneCell
        ? `<div class="k">Phone</div><div class="v">${phoneCell}</div>`
        : kv("Phone", phoneText)),
      kv("Email", card.email),
      kv("Address", card.address),
      kv("State", card.state),
      kv("Scope", card.scope),
      kv("Status", notion.status || card.pipelineStatus || ({ claimed: "Active", no_answer: "Didn't Answer", bid_sent: "Bid Sent", sold: "Sold", lost: "Lost", bad_phone: "Bad Phone Number", unclaimed: "New Lead" })[card.stage] || card.stage),
      kv("No-answer", (card.noAnswerLimit != null)
        ? String(card.noAnswerAttempts != null ? card.noAnswerAttempts : 0) + "/" + String(card.noAnswerLimit)
        : ""),
      kv("Follow-up no answer", (card.followUpNoAnswerCount != null && card.followUpNoAnswerCount > 0)
        ? ("No answer: " + String(card.followUpNoAnswerCount))
        : ""),
      kv("Follow-up date", card.followUpDate || (card.followUpAt ? String(card.followUpAt).slice(0, 10) : "")),
      kv("Quote", money(notion.quoteAmount || card.quoteAmount)),
      kv("Paid", money(notion.amountPaid)),
      kv("Last contact", fmtTime(notion.lastContacted || card.lastContacted || card.lastNoAnswerAt)),
      kv("Job ID", notion.jobId),
      kv("Project", notion.projectType),
    ].filter(Boolean);
    let h = `<div class="section"><h3>Client</h3><div class="kv">${rows.join("")}</div>`;
    if (card.angiUrl) h += `<p style="margin:10px 0 0"><a href="${esc(card.angiUrl)}" target="_blank" rel="noopener">Open Angi lead</a></p>`;
    if (notion.url) h += `<p style="margin:8px 0 0"><a href="${esc(notion.url)}" target="_blank" rel="noopener">Open Notion page</a></p>`;
    h += "</div>";

    const angi = card.angiNotes || {};
    const angiText = angi.text || card.description || card.angiNotice || "";
    const staffNote = angi.staffNote || "";
    const interview = angi.interview || card.interview || [];
    h += `<div class="section angi-notes"><h3>Customer comments (Angi)</h3>`;
    if (angiText) {
      h += `<div class="notes">${esc(compact ? clip(angiText, 400) : angiText)}</div>`;
    }
    if (staffNote) {
      h += `<div class="notes staff-note">${esc(compact ? clip(staffNote, 280) : staffNote)}</div>`;
    }
    if (interview.length) {
      h += `<dl class="interview">${interview
        .map((i) => `<dt>${esc(i.question || "Question")}</dt><dd>${esc(i.answer || "")}</dd>`)
        .join("")}</dl>`;
    }
    if (!angiText && !interview.length && !staffNote) {
      h += angi.knownEmpty
        ? `<p class="empty">No customer comments on this Angi lead.</p>`
        : `<p class="empty">No customer comments (Angi) on this lead.</p>`;
    }
    h += `</div>`;
    if (card.lastNote) {
      h += `<div class="section"><h3>Dialer notes</h3><div class="notes">${esc(compact ? clip(card.lastNote, 280) : card.lastNote)}</div></div>`;
    }
    if (notion.notes && notion.notes !== card.lastNote && !compact) {
      h += `<div class="section"><h3>Notion notes</h3><div class="notes">${esc(notion.notes)}</div></div>`;
    }
    const thread = (card.recentMessages && card.recentMessages.length)
      ? card.recentMessages
      : (card.recentTexts || []).map((m) => Object.assign({ kind: "text" }, m));
    h += `<div class="section recent-msgs"><h3>Recent messages</h3>`;
    if (!thread.length) {
      h += `<p class="empty">No messages yet</p>`;
    } else {
      h += thread.slice(0, 10).map((m) => {
        const dir = (m.direction || "").toLowerCase();
        const incoming = dir === "incoming" || dir === "inbound";
        const isCall = m.kind === "call";
        const who = isCall
          ? (incoming ? "Them · call" : "Us · call")
          : (incoming ? "Them" : "Us");
        const extra = isCall
          ? [m.status, m.duration ? fmtDur(m.duration) : "", m.hasVoicemail ? "voicemail" : ""].filter(Boolean).join(" · ")
          : (m.text || "");
        const sum = isCall && m.summary ? `<div class="notes" style="margin-top:4px">${esc(m.summary)}</div>` : "";
        const body = isCall ? esc(extra) : esc(compact ? clip(extra, 280) : extra);
        return `<div class="msg ${incoming ? "in" : ""}${isCall ? " call" : ""}"><span class="when">${esc(fmtTime(m.at))}</span><div class="dir">${who}</div><div class="body">${body}</div>${sum}</div>`;
      }).join("");
    }
    h += `</div>`;
    const emails = card.recentEmails || [];
    if (emails.length && !compact) {
      h += `<div class="section"><h3>Recent emails</h3>${emails
        .map((m) => `<div class="msg"><span class="when">${esc(fmtTime(m.at))}</span><div class="dir">${esc(m.subject || "Email")}</div>${esc(clip(m.snippet || m.body || "", 400))}</div>`)
        .join("")}</div>`;
    } else if (!compact) {
      h += `<div class="section"><h3>Recent emails</h3><p class="empty">Email history is not connected in this app (Gmail stays in your usual inbox).</p></div>`;
    }
    const events = card.events || [];
    if (events.length && !compact) {
      h += `<div class="section"><h3>Pipeline activity</h3>${events
        .map((e) => `<div class="msg"><span class="when">${esc(fmtTime(e.at))}</span><div class="dir">${esc(e.type || "")}${e.userName ? " · " + esc(e.userName) : ""}</div>${esc(e.note || "")}</div>`)
        .join("")}</div>`;
    }
    return h;
  }

  function kv(k, v) {
    if (v === null || v === undefined || v === "") return "";
    return `<div class="k">${esc(k)}</div><div class="v">${esc(String(v))}</div>`;
  }
  function money(n) {
    if (n === null || n === undefined || n === "") return "";
    const x = Number(n);
    return Number.isFinite(x) ? x.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }) : String(n);
  }

  function notifyAnswered(current) {
    const title = `${current.name || "Lead"} answered`;
    const body = [current.address, current.scope].filter(Boolean).join(" · ") || "Open the dialer for their info.";
    try {
      if ("Notification" in window && Notification.permission === "granted") {
        const n = new Notification(title, { body, tag: "apex-answered-" + (current.id || ""), requireInteraction: true });
        n.onclick = () => {
          window.focus();
          if (state && state.current && !cardIsDismissed(state.current, state)) {
            $("answered-overlay").classList.add("show");
          }
          n.close();
        };
      }
    } catch (_) {}
    try {
      document.title = "ANSWERED — " + (current.name || "Apex Dialer");
      setTimeout(() => { document.title = "Apex Dialer"; }, 8000);
    } catch (_) {}
  }

  // ---- dialing ----
  function maybeAutoDial(isCaller) {
    if (!dialAllowed || !isCaller || !state || !(state.running || state.singleCall) || !state.current) return;
    const phase = state.phase;
    const id = state.current.id;
    if (phase !== "awaiting_tap") return;
    if (openedDialFor === id) return;
    // iOS Safari usually blocks this unless it's a user gesture. We still try
    // (it often works in a home-screen PWA), and the big Tap to call button
    // stays visible as the reliable path.
    if (isIOS && !isStandalone) {
      // Don't auto-navigate in regular Safari; it will just confuse the tab.
      return;
    }
    openDial(false);
  }

  function openDial(fromTap) {
    if (!fromTap && !dialAllowed) return;
    if (!state || !state.current) return;
    const url = isMobile() ? state.dialUrlPhone : state.dialUrlDesktop;
    if (!url) {
      toast("No phone number on this lead.");
      return;
    }
    if (state.dryRun) {
      toast("Dry run is on — no call was placed.");
      post("/api/confirm-dial", { deviceId }).then((s) => { state = s; render(); }).catch(() => {});
      return;
    }
    openedDialFor = state.current.id;
    try {
      // Prefer a hidden iframe-less navigation. For tel: and custom schemes,
      // assigning location works; window.open is often blocked.
      window.location.href = url;
    } catch (_) {
      try {
        const a = document.createElement("a");
        a.href = url;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
      } catch (e) {
        toast("Couldn't open Quo. Tap the number in the client card.");
      }
    }
    post("/api/confirm-dial", { deviceId }).then((s) => { state = s; render(); }).catch(() => {});
  }

  // ---- live updates ----
  function connectSse() {
    closeSse();
    try {
      es = new EventSource("/api/web-dialer/events?token=" + encodeURIComponent(localStorage.getItem("apex-dialer-token") || ""));
    } catch (_) {
      startPoll();
      return;
    }
    const on = (ev) => {
      es.addEventListener(ev, (e) => {
        try {
          if (e.data && e.data !== "{}") {
            const data = JSON.parse(e.data);
            if (data && (data.phase || data.queue || data.running !== undefined)) {
              state = data;
              render();
            }
          }
        } catch (_) {}
      });
    };
    ["state", "countdown", "ready_to_dial", "dialing", "answered", "call", "card", "log", "queue", "stopped", "queue_empty", "detect_timeout", "awaiting_status", "new_leads", "claimed", "auto_skip"].forEach(on);
    es.addEventListener("detect_timeout", () => {
      toast("Couldn't detect this call in Quo. Mark the outcome yourself, or tap Call again.");
    });
    es.addEventListener("ready_to_dial", () => {
      // render() will auto-dial if appropriate.
    });
    es.onerror = () => {
      // EventSource retries on its own; also poll as a safety net.
      startPoll();
    };
    es.onopen = () => {
      // SSE is alive; keep a slow poll anyway in case a proxy buffers events.
    };
    startPoll(8000);
  }

  function closeSse() {
    if (es) {
      try { es.close(); } catch (_) {}
      es = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPoll(ms = 2500) {
    if (pollTimer) return;
    pollTimer = setInterval(refreshState, ms);
  }

  async function refreshState() {
    try {
      state = await api("/api/state");
      render();
    } catch (err) {
      if (err.auth) closeSse();
    }
  }

  // Local countdown tick so the number doesn't wait on the next poll.
  setInterval(() => {
    if (state && state.phase === "countdown" && typeof state.countdownLeft === "number" && state.countdownLeft > 0) {
      state.countdownLeft = Math.max(0, state.countdownLeft - 1);
      const n = $("countdown-num");
      if (n) n.textContent = state.countdownLeft;
    }
  }, 1000);

  function leadItem(l, sel) {
    const ad = [l.phone, l.address, l.scope].filter(Boolean).join(" · ");
    const badges = [];
    if (l.doNotContact || l.skipReason === "do_not_contact") badges.push('<span class="badge block">Do not contact</span>');
    else if (l.skipReason === "stop") badges.push('<span class="badge block">Opted out (STOP)</span>');
    else if (l.skipReason === "no_phone") badges.push('<span class="badge block">No phone number</span>');
    else if (l.alreadyDialedToday || l.skipReason === "already_called_today") badges.push(`<span class="badge done">${esc(l.skipReasonLabel || "Already called today")}</span>`);
    else if (l.currentClient || (l.pipelineStatus && /current client/i.test(l.pipelineStatus))) badges.push('<span class="badge client">Current client</span>');
    else if (l.autoDialBlocked && l.skipReasonLabel) badges.push(`<span class="badge block">${esc(l.skipReasonLabel)}</span>`);
    if (l.followUpDate && (l.listName === "calls_today" || l.listName === "follow_ups")) {
      const fd = String(l.followUpDate).slice(0, 10);
      const p = fd.split("-");
      const label = p.length === 3 ? (parseInt(p[1], 10) + "/" + parseInt(p[2], 10)) : fd;
      const late = l.callsTodayLeftover ? " late" : "";
      badges.push(`<span class="badge fu${late}" title="Follow-up date">FU ${esc(label)}</span>`);
    }
    const lim = l.noAnswerLimit || 10;
    const att = l.noAnswerAttempts != null ? l.noAnswerAttempts : 0;
    if (att > 0) badges.push(`<span class="attempts${att >= lim - 1 ? " hot" : ""}">${att}/${lim}</span>`);
    const fuList = l.listName === "calls_today" || l.listName === "follow_ups" || l.needsFollowUp;
    const fuNa = l.followUpNoAnswerCount != null ? l.followUpNoAnswerCount : 0;
    if (fuList) badges.push(`<span class="badge fu-na" title="Follow-up no-answer count">No answer: ${esc(String(fuNa))}</span>`);
    if (fuList) {
      badges.push(`<button class="btn btn-status-na btn-fu-na" type="button" data-fu-no-answer="${esc(l.id)}" title="Keep in Follow Up, count this miss, and set the callback for the next business day. No text is sent.">No answer</button>`);
    }
    if (l.badPhone) badges.push(`<span class="badge block">${l.leadMoved ? "No numbers left" : "Removed number"}</span>`);
    if (l.badPhone && l.badPhoneId) badges.push(`<button class="btn btn-dark btn-restore-phone" type="button" data-restore-phone="${esc(l.badPhoneId)}" data-restore-num="${esc(l.phone || "")}" data-restore-name="${esc(l.name || "")}" data-restore-moved="${l.leadMoved ? "1" : "0"}" title="Put this number back on the lead">Undo — restore number</button>`);
    const openId = l.leadId || l.id;
    const on = sel && (l.id === sel || l.leadId === sel) ? " selected" : "";
    const done = (l.alreadyDialedToday || l.skipReason === "already_called_today") ? " done" : "";
    return `<div class="item selectable${on}${done}" data-lead-id="${esc(openId)}"><div class="row"><div><div class="nm">${esc(l.name)}</div>${ad ? `<div class="ad">${esc(ad)}</div>` : ""}</div><div class="item-side">${l.source && !l.badPhone ? sourceBadge(l) + " " : ""}${badges.join(" ")}</div></div></div>`;
  }

  function sourceBadge(l) {
    let src = (l && l.source) || ({ upload: "Uploaded", website: "Website", thumbtack: "Thumbtack", angi: "Angi" })[(l && l.inbox) || "angi"] || "Angi";
    if (/^(meta|facebook|instagram)/i.test(String(src).trim())) src = "Meta";
    return '<span class="badge source source-' + esc(String(src).toLowerCase()) + '" title="Where this lead came from">' + esc(src) + '</span>';
  }

  function newLeadItem(l, sel) {
    const st = (l.state || "").trim();
    const stClass = st ? "st" : "st unknown";
    const stLabel = st || "—";
    const noPhone = l.noPhone ? '<span class="badge block" title="No phone number on the form. Email only; the dialer will not call this lead.">No phone</span>' : "";
    return `<div class="new-lead" data-lead-id="${esc(l.id)}"><div class="who"><div class="nm" title="${esc(l.name)}">${esc(l.name)}</div>${sourceBadge(l)}<span class="${stClass}">${esc(stLabel)}</span>${noPhone}</div><button class="btn btn-gold claim-btn" type="button" data-claim="${esc(l.id)}">Claim</button></div>`;
  }

  function maybeAlertNewLeads(arrivals) {
    const banner = $("new-leads-banner");
    if (!arrivals || !arrivals.length) {
      if (banner && Date.now() - lastNewLeadAlertAt > 20000) banner.classList.add("hidden");
      arrivals = arrivals || [];
    }
    const fresh = arrivals.filter((l) => l && l.id && !knownNewIds.has(l.id));
    fresh.forEach((l) => knownNewIds.add(l.id));
    if (!fresh.length) return;
    lastNewLeadAlertAt = Date.now();
    if (banner) {
      const n = fresh[0];
      banner.textContent = fresh.length === 1
        ? `New lead: ${n.name || "Unnamed"} — Claim them to add to Active.`
        : `${fresh.length} new leads just arrived.`;
      banner.classList.remove("hidden");
      banner.classList.remove("flash");
      void banner.offsetWidth;
      banner.classList.add("flash");
    }
    playNewLeadSound();
    notifyNewLead(fresh[0], fresh.length);
    toast(fresh.length === 1 ? `New lead: ${fresh[0].name || "Unnamed"}` : `${fresh.length} new leads arrived`);
  }

  function playNewLeadSound() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const now = ctx.currentTime;
      [0, 0.16].forEach((delay, i) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = "sine";
        o.frequency.value = i === 0 ? 880 : 1174;
        g.gain.setValueAtTime(0.0001, now + delay);
        g.gain.exponentialRampToValueAtTime(0.12, now + delay + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, now + delay + 0.18);
        o.connect(g);
        g.connect(ctx.destination);
        o.start(now + delay);
        o.stop(now + delay + 0.2);
      });
      setTimeout(() => { try { ctx.close(); } catch (_) {} }, 600);
    } catch (_) {}
  }

  function notifyNewLead(lead, count) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
      const title = count > 1 ? `${count} new leads` : "New lead";
      const body = lead && lead.name ? lead.name : "An unclaimed lead just arrived.";
      new Notification(title, { body, tag: "apex-new-lead", renotify: true });
    } catch (_) {}
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function clip(s, n) {
    s = String(s || "");
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }
  function fmtTime(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString("en-US", { timeZone: "America/Denver", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    } catch (_) {
      return String(iso);
    }
  }
  function fmtDur(sec) {
    sec = Number(sec) || 0;
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m ${s}s`;
  }
  function tagClass(outcome) {
    if (outcome === "answered" || outcome === "follow_up" || outcome === "sold" || outcome === "bid_sent") return "ok";
    if (outcome === "voicemail") return "vm";
    if (outcome === "no-answer" || outcome === "no_answer" || outcome === "missed" || outcome === "failed" || outcome === "lost" || outcome === "fu_no_answer") return "na";
    if (outcome === "dialed" || outcome === "calling") return "vm";
    return "";
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  let onboardingToken = "";
  function showEmployeeLogin() {
    if (!loginScreen || !appScreen) return;
    loginScreen.classList.remove("hidden");
    loginScreen.removeAttribute("hidden");
    appScreen.classList.add("hidden");
  }
  async function employeeBoot() {
    let gate = { required: false, loggedIn: true };
    try { gate = await api("/api/employee-auth"); } catch (_) {}
    if (gate.required && !gate.loggedIn) {
      showEmployeeLogin();
      const errEl = $("login-error");
      const signin = $("emp-signin");
      const join = $("emp-join");
      const next = $("join-next");
      const finish = $("join-finish");
      if (signin) signin.onclick = async () => {
        try {
          const signed = await api("/api/employee-login", { method: "POST", body: JSON.stringify({ identifier: $("emp-id").value, password: $("emp-pass").value }) });
          if (signed.token) localStorage.setItem("apex-dialer-token", signed.token);
          location.reload();
        } catch (err) { if (errEl) errEl.textContent = err.message || "Could not sign in"; }
      };
      if (join) join.onclick = () => { $("login-fields").classList.add("hidden"); $("join-fields").classList.remove("hidden"); };
      if (next) next.onclick = async () => {
        try {
          const started = await api("/api/employee-onboarding", { method: "POST", body: JSON.stringify({ step: "start", name: $("join-name").value, quoNumber: $("join-phone").value, inviteCode: $("join-code").value }) });
          onboardingToken = started.onboardingToken;
          $("join-fields").classList.add("hidden");
          $("pass-fields").classList.remove("hidden");
        } catch (err) { if (errEl) errEl.textContent = err.message || "Invite check failed"; }
      };
      if (finish) finish.onclick = async () => {
        try {
          const done = await api("/api/employee-onboarding", { method: "POST", body: JSON.stringify({ step: "finish", onboardingToken, password: $("join-pass").value }) });
          if (done.token) localStorage.setItem("apex-dialer-token", done.token);
          location.reload();
        } catch (err) { if (errEl) errEl.textContent = err.message || "Could not create the account"; }
      };
      return;
    }
    api("/api/me")
      .then((me) => {
        if (me && me.localMode !== undefined) localMode = !!me.localMode;
        showApp();
      })
      .catch((err) => {
        showApp();
        if (err && !err.auth) toast(err.message || "Could not reach the dialer.");
      });
  }
  employeeBoot();
})();
