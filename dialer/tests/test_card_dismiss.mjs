// Mirrors static/app.js card dismiss and pre-call pop rules.
// A closed card must stay closed for that outbound session; the next
// dial (a new session or a different lead) may pop once.
function make() {
  const dismissedCardKeys = new Set();
  const outboundSessionByLead = Object.create(null);
  let currentOutboundSessionLead = null;
  let overlayLead = null;

  function outboundPopPhases(st) {
    if (!st) return false;
    if (st.awaitingStatus) return true;
    return ["countdown", "awaiting_tap", "dialing", "ringing", "answered", "awaiting_status", "wrapping"].includes(st.phase);
  }
  function cardKey(current, st) {
    if (!current) return null;
    const callId = (st && st.call && (st.call.id || st.call.callId)) || "";
    return current.id + ":" + callId;
  }
  function cardSessionKey(current) {
    if (!current || !current.id) return null;
    return current.id + "#sess-" + (outboundSessionByLead[current.id] || 0);
  }
  function beginOutboundCardSession(lead, opts) {
    const force = !!(opts && opts.force);
    if (!lead || !lead.id) return;
    if (!force && currentOutboundSessionLead === lead.id && outboundSessionByLead[lead.id]) return;
    if (currentOutboundSessionLead && currentOutboundSessionLead !== lead.id) {
      dismissedCardKeys.add(currentOutboundSessionLead + "#sess-" + (outboundSessionByLead[currentOutboundSessionLead] || 0));
      dismissedCardKeys.add(currentOutboundSessionLead + ":dismissed");
    }
    overlayLead = null; // auto-close previous card
    outboundSessionByLead[lead.id] = (outboundSessionByLead[lead.id] || 0) + 1;
    currentOutboundSessionLead = lead.id;
  }
  function ensureOutboundSession(lead, st) {
    if (!lead || !outboundPopPhases(st)) return;
    beginOutboundCardSession(lead, { force: false });
  }
  function dismissOpenCard(state) {
    const k = cardKey(state && state.current, state);
    if (k) dismissedCardKeys.add(k);
    const sess = cardSessionKey(state && state.current);
    if (sess) dismissedCardKeys.add(sess);
    if (state && state.current && state.current.id) {
      dismissedCardKeys.add(state.current.id + ":dismissed");
    }
    overlayLead = null;
  }
  function cardIsDismissed(current, st) {
    if (!current) return false;
    const sess = cardSessionKey(current);
    if (sess && dismissedCardKeys.has(sess)) return true;
    const k = cardKey(current, st);
    if (k && dismissedCardKeys.has(k)) return true;
    if (outboundSessionByLead[current.id]) return false;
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
  function shouldPop(state, opts) {
    const forceNew = !!(opts && opts.force);
    if (forceNew && state && state.current) beginOutboundCardSession(state.current, { force: true });
    else if (state && state.current) ensureOutboundSession(state.current, state);
    if (!outboundPopPhases(state)) {
      overlayLead = null;
      return false;
    }
    const ok = !!(state.current && !cardIsDismissed(state.current, state));
    if (ok) overlayLead = state.current.id;
    else overlayLead = overlayLead && overlayLead === (state.current && state.current.id) ? null : overlayLead;
    return ok;
  }
  return {
    dismissOpenCard,
    shouldPop,
    cardIsDismissed,
    beginOutboundCardSession,
    getOverlayLead: () => overlayLead,
  };
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const alden = { id: "alden", name: "Alden Wagner" };
const ron = { id: "ron", name: "Ron Daugherty" };

// Closing during answered must not re-pop on the next poll with the same call.
{
  const u = make();
  const st = { phase: "answered", current: alden, call: { id: "AC-alden" } };
  assert(u.shouldPop(st) === true, "first answer should pop");
  u.dismissOpenCard(st);
  assert(u.shouldPop(st) === false, "closed card must stay closed on next poll");
  assert(u.shouldPop({ ...st, phase: "answered" }) === false, "same call still closed");
}

// Finished/stale same call must not re-pop if phase flickers.
{
  const u = make();
  const st = { phase: "answered", current: ron, call: { id: "AC-ron" } };
  u.shouldPop(st);
  u.dismissOpenCard(st);
  assert(u.shouldPop({ phase: "idle", current: ron, call: { id: "AC-ron" } }) === false, "idle no pop");
  assert(u.shouldPop({ phase: "answered", current: ron, call: { id: "AC-ron" } }) === false, "stale answered no re-pop");
}

// Pre-call phases pop the card before the call is placed.
{
  const u = make();
  for (const phase of ["countdown", "awaiting_tap", "dialing", "ringing"]) {
    assert(u.shouldPop({ phase, current: alden, call: null }) === true, phase + " should pop");
  }
  assert(u.shouldPop({ phase: "awaiting_status", current: alden, awaitingStatus: true }) === true, "awaiting status keeps card");
  assert(u.shouldPop({ phase: "idle", current: alden, awaitingStatus: true }) === true, "awaitingStatus flag keeps card");
  assert(u.shouldPop({ phase: "idle", current: alden }) === false, "idle without awaiting does not pop");
}

// Closing during countdown stays closed through ringing and answered (same session).
{
  const u = make();
  const st = { phase: "countdown", current: alden, call: null };
  assert(u.shouldPop(st) === true, "countdown pops");
  u.dismissOpenCard(st);
  assert(u.shouldPop({ phase: "awaiting_tap", current: alden, call: null }) === false, "closed stays closed at tap");
  assert(u.shouldPop({ phase: "dialing", current: alden, call: null }) === false, "closed stays closed while dialing");
  assert(u.shouldPop({ phase: "ringing", current: alden, call: { id: "AC-1" } }) === false, "closed stays closed while ringing");
  assert(u.shouldPop({ phase: "answered", current: alden, call: { id: "AC-1" } }) === false, "same session answer does not re-pop");
}

// A later NEW outbound session to the same lead may pop once (manual Call again).
{
  const u = make();
  const st = { phase: "answered", current: alden, call: { id: "AC-1" } };
  u.shouldPop(st);
  u.dismissOpenCard(st);
  const st2 = { phase: "awaiting_tap", current: alden, call: null };
  assert(u.shouldPop(st2, { force: true }) === true, "new outbound session may pop");
  u.dismissOpenCard(st2);
  assert(u.shouldPop(st2) === false, "second close sticks");
}

// Two leads: dismissing Alden does not suppress Ron, and starting Ron auto-closes Alden.
{
  const u = make();
  assert(u.shouldPop({ phase: "answered", current: alden, call: { id: "AC-a" } }) === true, "alden pops");
  assert(u.getOverlayLead() === "alden", "overlay is alden");
  // Next dial begins for Ron (force new session) — previous card closes first.
  assert(u.shouldPop({ phase: "countdown", current: ron, call: null }, { force: true }) === true, "other lead still pops");
  assert(u.getOverlayLead() === "ron", "overlay switched to ron");
  // Alden's old session must not re-open if we flicker back without a new session.
  assert(u.cardIsDismissed(alden, { phase: "answered", current: alden, call: { id: "AC-a" } }) === true, "previous lead session stays dismissed after next dial");
}

// After-call card stays up until the next dial, then the next lead pops.
{
  const u = make();
  assert(u.shouldPop({ phase: "answered", current: alden, call: { id: "AC-a" } }) === true, "alden answered pops");
  assert(u.shouldPop({ phase: "awaiting_status", current: alden, awaitingStatus: true, call: { id: "AC-a" } }) === true, "stays open after call");
  assert(u.shouldPop({ phase: "countdown", current: ron, call: null }, { force: true }) === true, "next dial pops ron");
  assert(u.getOverlayLead() === "ron", "previous card closed before ron");
}

console.log("card_dismiss_ok");
