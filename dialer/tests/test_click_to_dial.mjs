// Tests production helpers in static/dial_helpers.js (click-to-dial in the lead popup).
import { createRequire } from "module";
import { fileURLToPath } from "url";
import path from "path";

const require = createRequire(import.meta.url);
const helpers = require(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "static", "dial_helpers.js"));

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const lead = { id: "L1", name: "Jay Govil", phone: "(415) 555-0101", e164: "+14155550101", manualCallOk: true };
const idle = { phase: "idle", awaitingStatus: false };

// Allowed: idle, with a number, not DNC.
assert(helpers.canStartManualCall(lead, idle) === true, "idle lead should be callable");
assert(helpers.callBlockReason(lead, idle) === "", "no block reason when callable");
{
  const html = helpers.phoneDialButtonHtml(lead, idle);
  assert(html.includes("data-dial-lead=\"L1\""), "button carries lead id");
  assert(html.includes("phone-dial") && !html.includes("phone-dial disabled"), "enabled phone-dial class");
  assert(!html.includes(" disabled"), "enabled button is not disabled");
  assert(html.includes("phone-dial-icon"), "shows a phone icon");
  assert(html.includes("phone-dial-num"), "shows the number");
  assert(html.includes("(415) 555-0101"), "visible phone number");
  assert(html.includes("aria-label=\"Call (415) 555-0101\""), "accessible call label");
  assert(html.includes("cursor") || html.includes("title="), "has a title");
  assert(html.includes("<button"), "rendered as a button, not a raw tel: link");
  assert(!html.includes("href=\"tel:"), "does not use a raw tel: href (must go through the dialer)");
}

// No phone, missing lead, unclaimed, sold/lost.
assert(helpers.callBlockReason({ id: "X", name: "N", phone: "" }, idle) === "no_phone", "no phone");
assert(helpers.phoneDialButtonHtml({ id: "X", name: "N" }, idle) === "", "no markup without a number");
assert(helpers.callBlockReason(null, idle) === "no_lead", "no lead");
assert(helpers.callBlockReason({ id: "U1", name: "New", phone: "8015550100", listName: "unclaimed" }, idle) === "unclaimed", "unclaimed list");
assert(helpers.callBlockReason({ id: "U1", name: "New", phone: "8015550100", stage: "unclaimed" }, idle) === "unclaimed", "unclaimed stage");
assert(helpers.callBlockReason(lead, idle, { limited: true }) === "unclaimed", "limited new-lead card");
assert(helpers.callBlockReason({ id: "S1", name: "Sold", phone: "8015550100", bucket: "sold" }, idle) === "read_only", "sold");
assert(helpers.callBlockReason({ id: "S2", name: "Lost", phone: "8015550100", listName: "lost" }, idle) === "read_only", "lost");
assert(helpers.callBlockReason(lead, idle, { readOnly: true }) === "read_only", "readOnly flag");
{
  const html = helpers.phoneDialButtonHtml({ id: "U1", name: "New", phone: "(801) 555-0100", listName: "unclaimed" }, idle);
  assert(html === "(801) 555-0100", "unclaimed shows plain text, not a dial button");
  assert(!html.includes("<button"), "unclaimed is not a button");
}
{
  const html = helpers.phoneDialButtonHtml({ id: "S1", name: "Sold", phone: "(801) 555-0199", bucket: "sold" }, idle);
  assert(html === "(801) 555-0199" && !html.includes("<button"), "sold shows plain text");
}

// DNC / STOP / manualCallOk.
const dnc = { id: "D1", name: "Christopher Espinoza", phone: "(619) 578-1783", doNotContact: true };
assert(helpers.callBlockReason(dnc, idle) === "do_not_contact", "doNotContact flag");
assert(helpers.callBlockReason({ id: "D2", name: "X", phone: "5550100", skipReason: "do_not_contact" }, idle) === "do_not_contact", "DNC skipReason");
assert(helpers.callBlockReason({ id: "D3", name: "X", phone: "5550100", skipReason: "stop" }, idle) === "stop", "STOP");
assert(helpers.callBlockReason({ id: "D4", name: "X", phone: "5550100", manualCallOk: false }, idle) === "blocked", "manualCallOk false");
{
  const html = helpers.phoneDialButtonHtml(dnc, idle);
  assert(html.includes("<button"), "DNC still shows a visible control");
  assert(html.includes(" disabled"), "DNC button is disabled");
  assert(html.includes("phone-dial disabled"), "DNC has disabled class");
  assert(html.includes("do-not-call"), "DNC title explains the block");
  assert(html.includes("aria-disabled=\"true\""), "DNC is aria-disabled");
}

// A live call on this PC still blocks a second dial. Stale after-call /
// ready-to-dial phases must not disable a manual Call (take-over).
assert(helpers.callBlockReason(lead, idle, { busy: true }) === "busy", "launch already in flight");
for (const phase of ["ringing", "answered"]) {
  assert(helpers.callBlockReason(lead, { phase, awaitingStatus: false }) === "call_active", phase + " blocks a new dial");
  const html = helpers.phoneDialButtonHtml(lead, { phase, awaitingStatus: false });
  assert(html.includes(" disabled"), phase + " button is disabled");
}
for (const phase of ["countdown", "awaiting_tap", "dialing", "wrapping", "awaiting_status", "idle"]) {
  assert(helpers.callBlockReason(lead, { phase, awaitingStatus: false }) === "", phase + " allows a manual Call");
  assert(helpers.canStartManualCall(lead, { phase, awaitingStatus: false }) === true, phase + " can start");
}
assert(helpers.callBlockReason(lead, { phase: "idle", awaitingStatus: true }) === "awaiting_status", "awaitingStatus flag blocks");
{
  const html = helpers.phoneDialButtonHtml(lead, { phase: "answered", awaitingStatus: false });
  assert(html.includes("already starting or in progress"), "active-call title");
}
assert(helpers.canStartManualCall(lead, { phase: "idle", awaitingStatus: false }) === true, "idle still allowed after busy checks");

// Escaping
{
  const nasty = { id: "\"><img>", name: "A", phone: "<script>x</script>" };
  const html = helpers.phoneDialButtonHtml(nasty, idle);
  assert(!html.includes("<script>"), "phone is escaped");
  assert(html.includes("&lt;script&gt;"), "escaped phone visible");
  assert(html.includes("data-dial-lead=\"&quot;&gt;&lt;img&gt;\""), "lead id is escaped");
}

console.log("click_to_dial_ok");
