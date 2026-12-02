import { createHmac } from "node:crypto";
import { db } from "../db.ts";
import {
  addSuppression,
  blockReason,
  ensureSuppressionReady,
  handleQuoWebhook,
  inspectThread,
  isHardBlockedName,
  isStopMessage,
  markSuppressionSeeded,
  phoneKey,
  resolveHardBlocklistPhones,
  seedSuppressionFromQuoHistory,
  suppressionFor,
  suppressionSeeded,
  toE164,
  verifyQuoSignature,
} from "./smsGuard.ts";
import { assert, fakeNotion, fakeQuo } from "./testkit.ts";

delete process.env.NOTION_TOKEN;
delete process.env.QUO_API_KEY;
delete process.env.QUO_WEBHOOK_SECRET;

// phones
assert(phoneKey("+1 (435) 990-3556") === "4359903556" && phoneKey("14359903556") === "4359903556", "phone key");
assert(toE164("435-990-3556") === "+14359903556" && toE164("123") === null, "e164");

// STOP detection
for (const t of ["STOP", "stop.", " Stop ", "STOPALL", "Unsubscribe", "cancel", "END", "QUIT", "Please stop texting me", "stop", "Do not text me again", "opt out", "Remove me"]) {
  assert(isStopMessage(t), `stop: ${t}`);
}
for (const t of ["Thanks, got it", "Can you call me at 5?", "We will stop by the office tomorrow to pick up the plans and sign everything", "", "ok"]) {
  assert(!isStopMessage(t), `not stop: ${t}`);
}

// hard blocklist by name
for (const n of ["Christopher Espinoza", "christopher  espinoza", "Espinoza, Christopher", "Vanessa Lindskog", "Susan Bauckham", "Lori Rampton", "P Taggart", "Paul Taggart", "P. Taggart"]) {
  assert(isHardBlockedName(n), `blocked name: ${n}`);
}
for (const n of ["Christopher Martinez", "Vanessa Lee", "Susan Smith", "Rampton Lori Ann Jr", "Taggart", "", null]) {
  if (n === "Rampton Lori Ann Jr") assert(isHardBlockedName(n), "token order independent");
  else assert(!isHardBlockedName(n as string | null), `not blocked: ${n}`);
}
assert(blockReason({ name: "Vanessa Lindskog", phone: "5125550101" }) === "hard_blocklist_name", "block reason name");

// suppression table
assert(blockReason({ phone: "512-555-0142", name: "Someone" }) === null, "clear by default");
assert(addSuppression("+15125550142", "stop_keyword", "webhook") === true, "add");
assert(addSuppression("(512) 555-0142", "stop_keyword", "webhook") === false, "idempotent");
assert(blockReason({ phone: "512-555-0142" }) === "suppressed_stop_keyword", "suppressed");
assert(suppressionFor("1-512-555-0142")?.source === "webhook", "lookup normalizes");
addSuppression("5125550143", "hard_blocklist", "blocklist", "x");
assert(blockReason({ phone: "5125550143" }) === "hard_blocklist_phone", "blocklisted phone");

// --- webhook signatures: current scheme ---
const secretBytes = Buffer.from("super-secret-key-bytes-1234567890");
const secret = `whsec_${secretBytes.toString("base64")}`;
const now = 1_800_000_000_000;
const body = JSON.stringify({ type: "message.received", data: { object: { id: "AC1", direction: "incoming", from: "+15125550150", to: ["+14359903556"], text: "STOP" } } });
function newHeaders(raw: string, ts = String(Math.floor(now / 1000)), id = "msg_1") {
  const sig = createHmac("sha256", secretBytes).update(`${id}.${ts}.${raw}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
}
assert(verifyQuoSignature(body, newHeaders(body), secret, now), "new scheme verifies");
assert(!verifyQuoSignature(body + " ", newHeaders(body), secret, now), "tampered body rejected");
assert(!verifyQuoSignature(body, newHeaders(body, String(Math.floor(now / 1000) - 600)), secret, now), "stale timestamp rejected");
assert(!verifyQuoSignature(body, newHeaders(body), undefined, now), "no secret fails closed");
assert(!verifyQuoSignature(body, { ...newHeaders(body), "webhook-signature": "v1,AAAA" }, secret, now), "bad sig rejected");
assert(verifyQuoSignature(body, { ...newHeaders(body), "webhook-signature": `v1,AAAA ${newHeaders(body)["webhook-signature"]}` }, secret, now), "any v1 entry may match");
// legacy scheme
const legacySig = createHmac("sha256", secretBytes).update(`${now}.${body}`).digest("base64");
assert(verifyQuoSignature(body, { "openphone-signature": `hmac;1;${now};${legacySig}` }, secret.replace("whsec_", ""), now), "legacy scheme verifies");
assert(!verifyQuoSignature(body, { "openphone-signature": `hmac;1;${now};${legacySig.slice(1)}x` }, secret, now), "legacy bad sig rejected");
assert(!verifyQuoSignature(body, {}, secret, now), "no headers rejected");

// --- webhook handler (uses real clock, so sign with it) ---
process.env.QUO_WEBHOOK_SECRET = secret;
const nowSec = String(Math.floor(Date.now() / 1000));
const h = (raw: string) => newHeaders(raw, nowSec);
assert(handleQuoWebhook(body, {}, "").status === 503, "unconfigured secret -> 503");
assert(handleQuoWebhook(body, { ...h(body), "webhook-signature": "v1,nope" }).status === 401, "bad signature -> 401");
const r1 = handleQuoWebhook(body, h(body));
assert(r1.status === 200 && r1.body.action === "suppressed", "STOP suppresses", r1);
assert(blockReason({ phone: "512-555-0150" }) === "suppressed_stop_keyword", "webhook entry present");
assert(handleQuoWebhook(body, h(body)).body.action === "already_suppressed", "repeat delivery is idempotent");
const normal = JSON.stringify({ type: "message.received", data: { object: { direction: "incoming", from: "+15125550151", text: "Sounds good, thanks" } } });
assert(handleQuoWebhook(normal, h(normal)).body.action === "not_stop" && !suppressionFor("5125550151"), "normal message ignored");
const outgoing = JSON.stringify({ type: "message.received", data: { object: { direction: "outgoing", from: "+15125550152", text: "STOP" } } });
assert(handleQuoWebhook(outgoing, h(outgoing)).body.action === "ignored_direction" && !suppressionFor("5125550152"), "outgoing ignored");
const other = JSON.stringify({ type: "call.completed", data: { object: { from: "+15125550153", text: "STOP" } } });
assert(handleQuoWebhook(other, h(other)).body.action === "ignored_event", "other events ignored");
const resourceShape = JSON.stringify({ type: "message.received", data: { resource: { direction: "incoming", from: "+15125550154", text: "unsubscribe" } } });
assert(handleQuoWebhook(resourceShape, h(resourceShape)).body.action === "suppressed" && !!suppressionFor("5125550154"), "new payload shape (data.resource) handled");
const docShape = JSON.stringify({ type: "message.received", data: { resource: { id: "AC-doc", direction: "incoming", text: "Stop", media: [], status: "received", createdAt: "2026-04-13T12:00:00.000Z" }, context: { orgId: "OR1", phoneNumberId: "PN1", conversationId: "CN1", senderIdentifier: "+15125550155", recipientIdentifiers: ["+14359903556"] }, links: { quo: null } } });
assert(handleQuoWebhook(docShape, h(docShape)).body.action === "suppressed" && !!suppressionFor("5125550155"), "documented 2026 payload (sender in data.context.senderIdentifier) suppresses");
assert(handleQuoWebhook("not json", h("not json")).status === 400, "bad json -> 400");

// --- seed from Quo history ---
assert(!suppressionSeeded(), "not seeded yet");
const quo = fakeQuo({
  "+15125550160": [
    { id: "AC1", direction: "outgoing", text: "Following up", createdAt: "2026-10-26T10:00:00Z" },
    { id: "AC2", direction: "incoming", text: "Stop", createdAt: "2026-10-27T10:00:00Z" },
  ],
  "+15125550161": [{ id: "AC3", direction: "incoming", text: "Call me tomorrow", createdAt: "2026-10-27T10:00:00Z" }],
});
const seeded = await seedSuppressionFromQuoHistory({ apiKey: "k", fetchImpl: quo.impl, lookbackDays: 30 });
assert(seeded.scanned === 2 && seeded.added === 1, "seed result", seeded);
assert(!!suppressionFor("5125550160") && !suppressionFor("5125550161"), "seed adds only STOP senders");
assert(suppressionFor("5125550160")?.source === "seed", "seed source");
assert(suppressionSeeded(), "seed marks complete");
// seed failure leaves the flag unset and throws
db.prepare("DELETE FROM settings WHERE key = 'sms_suppression_seeded_at'").run();
const down = fakeQuo({}, { failMessages: true });
down.state.failMessages = true;
const downImpl = (async () => new Response("x", { status: 500 })) as unknown as typeof fetch;
let threw = false;
await seedSuppressionFromQuoHistory({ apiKey: "k", fetchImpl: downImpl }).catch(() => (threw = true));
assert(threw && !suppressionSeeded(), "failed seed throws and stays unseeded");
process.env.QUO_API_KEY = "k";
const origErr = console.error;
console.error = () => {};
assert((await ensureSuppressionReady({ fetchImpl: downImpl })) === false, "ensureReady false when seed fails");
console.error = origErr;
assert((await ensureSuppressionReady({ fetchImpl: quo.impl })) === true && suppressionSeeded(), "ensureReady seeds when Quo is reachable");
markSuppressionSeeded();

// --- hard blocklist phone resolution from the app's own leads + Notion ---
db.prepare(
  `INSERT INTO leads (id, external_id, customer_name, phone, source, stage, created_at, imported_at, updated_at) VALUES ('l1','e1','Lori Rampton','(801) 555-0170','test','claimed','t','t','t')`
).run();
const notion = fakeNotion([
  { id: "n1", name: "Susan Bauckham", phone: "+18015550171" },
  { id: "n2", name: "P Taggart", phone: "801-555-0172" },
  { id: "n3", name: "Susan Smith", phone: "801-555-0173" },
]);
const added = await resolveHardBlocklistPhones({ notionToken: "t", dataSourceId: "ds", fetchImpl: notion.impl });
assert(added === 3, "resolved 3 blocklist phones", added);
assert(blockReason({ phone: "8015550170" }) === "hard_blocklist_phone", "local lead resolved");
assert(blockReason({ phone: "8015550171" }) === "hard_blocklist_phone", "Notion row resolved");
assert(blockReason({ phone: "8015550172" }) === "hard_blocklist_phone", "P Taggart resolved");
assert(blockReason({ phone: "8015550173" }) === null, "Susan Smith not blocked");

// --- live thread inspection ---
const t0 = new Date("2026-11-18T17:00:00Z");
const thread = fakeQuo({
  "+15125550180": [
    { id: "A1", direction: "outgoing", text: "earlier", createdAt: "2026-11-18T13:00:00Z" }, // 4h ago
    { id: "A2", direction: "incoming", text: "thanks", createdAt: "2026-11-18T13:30:00Z" },
  ],
  "+15125550181": [{ id: "B1", direction: "outgoing", text: "hi", createdAt: "2026-11-18T15:30:00Z" }], // 1.5h ago
  "+15125550182": [{ id: "C1", direction: "incoming", text: "STOP", createdAt: "2026-11-01T15:30:00Z" }],
});
const a = await inspectThread({ apiKey: "k", phone: "512-555-0180", now: t0, fetchImpl: thread.impl });
assert(!a.stop && a.recentOutbound === null && a.messageCount === 2, "older outbound does not count", a);
const b = await inspectThread({ apiKey: "k", phone: "512-555-0181", now: t0, fetchImpl: thread.impl });
assert(b.recentOutbound?.id === "B1", "outbound within 3h detected", b);
const c = await inspectThread({ apiKey: "k", phone: "512-555-0182", now: t0, fetchImpl: thread.impl });
assert(c.stop && !!suppressionFor("5125550182") && suppressionFor("5125550182")?.source === "scan", "STOP found in thread is recorded", c);
thread.state.failMessages = true;
let lookupFailed = false;
await inspectThread({ apiKey: "k", phone: "512-555-0180", now: t0, fetchImpl: thread.impl }).catch(() => (lookupFailed = true));
assert(lookupFailed, "lookup failure throws (callers must not send)");
assert(thread.listCalls[0]!.includes("phoneNumberId=PNzFMgKCa1") && thread.listCalls[0]!.includes("participants=%2B15125550180"), "queries the Jared Quo number by participant");

console.log("OK: sms guard (STOP detection, blocklist, webhook signatures, seed, thread checks)");
