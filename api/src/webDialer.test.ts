import { seedUsers, signToken } from "./auth.ts";
import { claimLead, insertNormalizedLead } from "./leads.ts";
import {
  resetWebDialerSessions,
  webDialerCall,
  webDialerClaim,
  webDialerConfirmDial,
  webDialerRunning,
  webDialerSelect,
  webDialerSkip,
  webDialerSnapshot,
  webDialerStatus,
} from "./webDialer.ts";
import { db } from "./db.ts";

seedUsers();
resetWebDialerSessions();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) fail(message);
}

process.env.QUO_MOCK = "1";
process.env.NODE_ENV = "development";
delete process.env.QUO_API_KEY;
let quoCalls = 0;
globalThis.fetch = (async () => {
  quoCalls += 1;
  return new Response("{}", { status: 202 });
}) as typeof fetch;

const { lead } = insertNormalizedLead({
  externalId: `web-${Math.random()}`,
  customerName: "Elena Vasquez",
  phone: "8015550208",
  city: "Austin",
  state: "TX",
  service: "Plans",
  description: "Patio",
  source: "test",
  createdAt: new Date().toISOString(),
});
const other = insertNormalizedLead({
  externalId: `web-other-${Math.random()}`,
  customerName: "Other Person",
  phone: "8015550298",
  state: "UT",
  source: "test",
  createdAt: new Date().toISOString(),
}).lead;

db.prepare(
  `INSERT INTO users (id, email, password_hash, display_name, expo_push_token, created_at, role, status, first_name, sign_name, quo_number, quo_phone_number_id)
   VALUES ('user_sam', 'sam@reps.apexdrafting.local', 'x', 'Sam Demo', NULL, ?, 'rep', 'active', 'Sam', 'Sam', '+18015550177', 'PNsam')`
).run(new Date().toISOString());

const claimed = await webDialerClaim("user_sam", lead.id);
assert(!("error" in claimed), "sam claims");
const snap = await webDialerSnapshot("user_sam");
assert(snap.lists.active.some((row) => row.name === "Elena Vasquez"), "claimed lead is Active for Sam");
assert(snap.lists.unclaimed.every((row) => !row.phone), "new leads hide the phone");
assert(!snap.lists.active.some((row) => row.id === other.id), "sam does not see an unclaimed lead as active");

const jared = await webDialerSnapshot("user_jared");
assert(!jared.lists.active.some((row) => row.id === lead.id), "jared does not see sam's lead");
assert(jared.lists.unclaimed.every((row) => row.id !== lead.id), "claimed lead left the inbox");

const called = await webDialerCall("user_sam", lead.id);
assert(!("error" in called) && called.phase === "ringing" && called.awaitingStatus, "call opens the after-call card");
assert(called.dialUrlDesktop?.startsWith("tel:+18015550208"), "call uses a tel: link");
assert(quoCalls === 0, "ringing does not text");

const missed = await webDialerStatus("user_sam", { action: "voicemail", leadId: lead.id, note: "Voicemail" });
assert(!("error" in missed), "voicemail outcome");
if ("error" in missed) process.exit(1);
const after = await webDialerSnapshot("user_sam");
assert(after.lists.no_answer.some((row) => row.id === lead.id), "first voicemail moves to Didn't Answer");
assert(quoCalls === 0, "mocked quo sends no text");
assert(signToken((await import("./auth.ts")).findUserById("user_sam")!).length > 20, "same jwt");

// ---- Start Dialer works through the selected list ----
const mk = (name: string, phone: string | null) =>
  insertNormalizedLead({
    externalId: `run-${name}-${Math.random()}`,
    customerName: name,
    phone: phone as string,
    state: "UT",
    source: "test",
    createdAt: new Date().toISOString(),
  }).lead;
const a = mk("Run A", "8015550301");
const nophone = mk("Run NoPhone", null);
const b = mk("Run B", "8015550302");
const c = mk("Run C", "8015550303");
for (const l of [a, nophone, b, c]) assert(claimLead(l.id, "user_sam").ok, "sam claims run lead " + l.name);
await webDialerSelect("user_sam", "", "active");
const pre = await webDialerSnapshot("user_sam");
assert(pre.queue.every((row) => row.e164), "queue never holds a lead without a phone");
assert(!pre.queue.some((row) => row.id === nophone.id), "no-phone lead is not dialable");

const started = await webDialerRunning("user_sam", true);
assert(started.running && started.phase === "awaiting_tap" && started.current, "start picks a lead and awaits the tap");
assert(started.dialUrlDesktop?.startsWith("tel:+1801555030"), "start exposes a tel: link");
assert(started.current.id !== nophone.id, "never starts on a lead with no phone");
assert(!started.queue.some((row) => row.id === started.current!.id), "current lead leaves the queue");
const firstId = started.current.id;
assert(!(await webDialerSnapshot("user_jared")).running, "jared's dialer is untouched by sam");
const confirmed = await webDialerConfirmDial("user_sam");
assert(confirmed.phase === "ringing" && confirmed.awaitingStatus, "confirm-dial marks the call as out");

const outcome = await webDialerStatus("user_sam", { action: "no_answer", leadId: firstId, note: "no answer" });
assert(!("error" in outcome), "outcome saved");
const next1 = await webDialerSnapshot("user_sam");
assert(next1.running && next1.phase === "awaiting_tap" && next1.current && next1.current.id !== firstId, "after an outcome the dialer advances");
const secondId = next1.current!.id;
const skipped = await webDialerSkip("user_sam");
assert(skipped.current && skipped.current.id !== secondId && skipped.current.id !== firstId, "skip moves to the next lead");
assert(!skipped.queue.some((row) => row.id === secondId), "skipped lead is not offered again this run");
const thirdId = skipped.current!.id;
await webDialerStatus("user_sam", { action: "no_answer", leadId: thirdId, note: "no answer" });
const done = await webDialerSnapshot("user_sam");
assert(done.running && !done.current && done.phase === "idle" && done.queueLength === 0, "queue empties instead of redialing");
await webDialerRunning("user_sam", false);
assert(!(await webDialerSnapshot("user_sam")).running, "stop stops");
assert(quoCalls === 0, "dialing never texts");

const blocked = claimLead(other.id, "user_jared");
assert(blocked.ok, "jared can claim a different lead");
console.log("OK: web dialer is scoped, tel: dials, and outcomes stay on the API");
