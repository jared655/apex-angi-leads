/* Shared click-to-dial helpers for the lead popup and unit tests.
   No secrets, no network. Safe to load in the browser and in Node. */
(function (root) {
  const BUSY_PHASES = {
    countdown: true,
    awaiting_tap: true,
    dialing: true,
    ringing: true,
    answered: true,
    wrapping: true,
    awaiting_status: true,
  };

  const PHONE_ICON =
    '<svg class="phone-dial-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path fill="currentColor" d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/>' +
    "</svg>";

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function leadPhone(lead) {
    if (!lead) return "";
    return String(lead.phone || lead.e164 || "").trim();
  }

  function leadPhones(lead) {
    if (!lead) return [];
    if (Array.isArray(lead.phones) && lead.phones.length) {
      return lead.phones.map(function (phone) { return String(phone || "").trim(); }).filter(Boolean);
    }
    var one = leadPhone(lead);
    return one ? [one] : [];
  }

  function isUnclaimed(lead, flags) {
    if (flags && flags.limited) return true;
    if (!lead) return false;
    return lead.listName === "unclaimed" || lead.listName === "uploaded" || lead.listName === "website" || lead.stage === "unclaimed" || lead.bucket === "unclaimed" || lead.bucket === "uploaded" || lead.bucket === "website";
  }

  function isReadOnly(lead, flags) {
    if (flags && flags.readOnly) return true;
    if (!lead) return false;
    const bucket = lead.bucket || lead.listName || lead.stage || "";
    return bucket === "sold" || bucket === "lost";
  }

  function callBlockReason(lead, state, flags) {
    flags = flags || {};
    if (!lead || !lead.id) return "no_lead";
    if (isUnclaimed(lead, flags)) return "unclaimed";
    if (isReadOnly(lead, flags)) return "read_only";
    if (lead.doNotContact || lead.skipReason === "do_not_contact") return "do_not_contact";
    if (lead.skipReason === "stop") return "stop";
    if (!leadPhone(lead)) return "no_phone";
    if (lead.manualCallOk === false) return "blocked";
    if (flags.busy) return "busy";
    if (state && state.awaitingStatus) return "awaiting_status";
    const phase = (state && state.phase) || "idle";
    // Only a live call on this PC blocks a manual Call. A stale
    // awaiting_status / awaiting_tap / countdown / hung dialing must
    // not show "already starting" or the newly claimed lead cannot be dialed.
    if (phase === "ringing" || phase === "answered") return "call_active";
    return "";
  }

  function canStartManualCall(lead, state, flags) {
    return !callBlockReason(lead, state, flags);
  }

  function callBlockLabel(lead, state, flags) {
    const reason = callBlockReason(lead, state, flags);
    const name = (lead && lead.name) || "This lead";
    if (reason === "do_not_contact") return name + " is on the do-not-call list.";
    if (reason === "stop") return name + " sent STOP and can't be called from here.";
    if (reason === "no_phone") return "No phone number on this lead.";
    if (reason === "unclaimed") return "Claim this lead first to call them.";
    if (reason === "read_only") return name + " is closed, so it can't be dialed here.";
    if (reason === "awaiting_status") return "Pick a status for the last call first, or skip.";
    if (reason === "call_active" || reason === "busy") return "A call is already starting or in progress.";
    if (reason === "blocked") return name + " can't be called from here.";
    if (reason === "no_lead") return "No lead to call.";
    const phone = leadPhone(lead);
    return phone ? "Call " + phone + " from this computer" : "Call this lead";
  }

  function phoneDialButtonHtml(lead, state, flags) {
    const phone = leadPhone(lead);
    if (!phone) return "";
    flags = flags || {};
    // Unclaimed / sold / lost: show the number as plain text, not a dial control.
    if (isUnclaimed(lead, flags) || isReadOnly(lead, flags)) {
      return esc(phone);
    }
    const ok = canStartManualCall(lead, state, flags);
    const label = callBlockLabel(lead, state, flags);
    const cls = "phone-dial" + (ok ? "" : " disabled");
    const id = lead && lead.id ? String(lead.id) : "";
    const disabled = ok ? "" : " disabled aria-disabled=\"true\"";
    return (
      '<button type="button" class="' + cls + '"' + disabled +
      ' data-dial-lead="' + esc(id) + '"' +
      ' data-phone="' + esc(phone) + '"' +
      ' aria-label="' + esc(ok ? "Call " + phone : label) + '"' +
      ' title="' + esc(label) + '">' +
      PHONE_ICON +
      '<span class="phone-dial-num">' + esc(phone) + "</span></button>"
    );
  }

  function badPhoneButtonHtml(lead, phone, only) {
    if (!lead || !lead.id || !phone) return "";
    return (
      '<button type="button" class="btn-bad-phone"' +
      ' data-bad-phone="' + esc(phone) + '"' +
      ' data-bad-lead="' + esc(lead.id) + '"' +
      ' data-bad-name="' + esc(lead.name || "") + '"' +
      ' data-bad-only="' + (only ? "1" : "0") + '">Bad phone number</button>'
    );
  }

  function phoneLinesHtml(lead, state, flags) {
    var phones = leadPhones(lead);
    if (!phones.length) return "";
    flags = flags || {};
    var hideBad = !!(flags.hideBad || flags.readOnly || flags.limited || isUnclaimed(lead, flags) || isReadOnly(lead, flags));
    return phones.map(function (phone) {
      var one = Object.assign({}, lead, { phone: phone, e164: phone });
      var dial = phoneDialButtonHtml(one, state, flags);
      var bad = hideBad ? "" : badPhoneButtonHtml(lead, phone, phones.length === 1);
      return '<div class="phone-line">' + dial + bad + "</div>";
    }).join("");
  }

  const api = {
    BUSY_PHASES,
    esc,
    leadPhone,
    leadPhones,
    callBlockReason,
    canStartManualCall,
    callBlockLabel,
    phoneDialButtonHtml,
    badPhoneButtonHtml,
    phoneLinesHtml,
  };
  root.ApexDialHelpers = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
