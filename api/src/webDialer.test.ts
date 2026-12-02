import { seedUsers, signToken } from "./auth.ts";
import { claimLead, insertNormalizedLead } from "./leads.ts";
import { resetWebDialerSessions, webDialerCall, webDialerClaim, webDialerSnapshot, webDialerStatus } from "./webDialer.ts";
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

const blocked = claimLead(other.id, "user_jared");
assert(blocked.ok, "jared can claim a different lead");
console.log("OK: web dialer is scoped, tel: dials, and outcomes stay on the API");
