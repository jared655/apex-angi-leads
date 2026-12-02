import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import {
  acquireLock,
  getDialerState,
  incrementAttempt,
  incrementFollowupNoAnswer,
  listOutcomes,
  migrateFromOffice,
  mountainDay,
  releaseLock,
  removeCallsTodayMember,
  setAttemptCount,
  setCallsTodayLastMoveDay,
  upsertCallsTodayMembers,
  upsertOutcome,
} from "./dialerState.ts";

seedUsers();

function fail(msg: string, extra?: unknown): never {
  console.error("FAIL:", msg, extra ?? "");
  process.exit(1);
}

const JARED = "user_jared";
const REUBEN = "user_reuben";
const leadA = "lead-sync-a";
const leadB = "lead-sync-b";

// Isolated counters
const a1 = setAttemptCount(JARED, leadA, 2);
if (a1.count !== 2) fail("setAttemptCount", a1);
const a2 = incrementAttempt(JARED, leadA);
if (a2.count !== 3) fail("incrementAttempt should be 3", a2);
incrementAttempt(REUBEN, leadA);
const stateJ = getDialerState(JARED);
const stateR = getDialerState(REUBEN);
if (stateJ.attempts[leadA]?.count !== 3) fail("jared attempts isolated", stateJ.attempts);
if (stateR.attempts[leadA]?.count !== 1) fail("reuben attempts isolated", stateR.attempts);

const f1 = incrementFollowupNoAnswer(JARED, leadB);
if (f1.count !== 1) fail("fu na first", f1);
const f2 = incrementFollowupNoAnswer(JARED, leadB);
if (f2.count !== 2) fail("fu na second", f2);

// Calls for Today union then remove
upsertCallsTodayMembers(
  JARED,
  [
    { leadId: leadA, source: "scheduled" },
    { leadId: leadB, source: "startup" },
  ],
  "union"
);
setCallsTodayLastMoveDay(JARED, "2026-11-29");
let ct = getDialerState(JARED).callsToday;
if (!ct.members[leadA] || !ct.members[leadB]) fail("union members missing", ct.members);
if (ct.lastMoveDay !== "2026-11-29") fail("lastMoveDay", ct);
upsertCallsTodayMembers(JARED, [{ leadId: "lead-sync-c", source: "manual" }], "union");
ct = getDialerState(JARED).callsToday;
if (Object.keys(ct.members).length !== 3) fail("union should keep previous", ct.members);
removeCallsTodayMember(JARED, leadB);
ct = getDialerState(JARED).callsToday;
if (ct.members[leadB]) fail("remove member", ct.members);

// Replace membership (office authoritative migrate uses this)
upsertCallsTodayMembers(JARED, [{ leadId: leadA, source: "office" }], "replace");
ct = getDialerState(JARED).callsToday;
if (!ct.members[leadA] || Object.keys(ct.members).length !== 1) fail("replace", ct.members);

// Outcomes upsert by call id, then by lead placeholder
const day = mountainDay();
const o1 = upsertOutcome(JARED, {
  day,
  leadId: leadA,
  name: "Test A",
  outcome: "dialed",
  callId: "call-1",
});
const o2 = upsertOutcome(JARED, {
  day,
  leadId: leadA,
  name: "Test A",
  outcome: "no_answer",
  callId: "call-1",
  duration: 12,
});
if (o1.id !== o2.id) fail("same call should upsert", { o1, o2 });
if (o2.outcome !== "no_answer" || o2.duration !== 12) fail("upsert fields", o2);
const listed = listOutcomes(JARED, day);
if (!listed.some((r) => r.id === o2.id && r.outcome === "no_answer")) fail("list outcomes", listed);
if (listOutcomes(REUBEN, day).some((r) => r.callId === "call-1")) fail("outcomes leaked to reuben");

// Locks: second session cannot steal; same session can refresh
const lock1 = acquireLock(JARED, leadA, 120, { sessionId: "pc-office", source: "dial" });
if (!lock1.ok) fail("first lock", lock1);
const lock2 = acquireLock(JARED, leadA, 120, { sessionId: "pc-home", source: "dial" });
if (lock2.ok) fail("second lock should conflict", lock2);
if (!lock2.conflict) fail("conflict missing", lock2);
const lock1b = acquireLock(JARED, leadA, 120, { sessionId: "pc-office", source: "dial" });
if (!lock1b.ok) fail("same session refresh", lock1b);
releaseLock(JARED, leadA, "pc-office");
const lock3 = acquireLock(JARED, leadA, 120, { sessionId: "pc-home", source: "dial" });
if (!lock3.ok) fail("after release", lock3);

// Expired lock is free (ttl already purged if until in the past — acquire with tiny ttl then wait)
const short = acquireLock(JARED, leadB, 5, { sessionId: "tmp" });
if (!short.ok) fail("short lock", short);
// Directly expire it
db.prepare("UPDATE dialer_locks SET until_ts = ? WHERE user_id = ? AND lead_id = ?").run(
  "2020-01-01T00:00:00.000Z",
  JARED,
  leadB
);
const afterExpiry = acquireLock(JARED, leadB, 30, { sessionId: "pc-home" });
if (!afterExpiry.ok) fail("expired lock should be acquirable", afterExpiry);

// Office migrate is authoritative for provided keys, keeps API-only rows
setAttemptCount(JARED, "api-only-lead", 4);
const migrated = migrateFromOffice(JARED, {
  attempts: [
    { leadId: leadA, count: 5 },
    { leadId: "office-only-lead", count: 2 },
  ],
  followupNoAnswers: [{ leadId: leadB, count: 7 }],
  callsToday: {
    lastMoveDay: "2026-11-29",
    members: [
      { leadId: leadA, source: "scheduled" },
      { leadId: leadB, source: "scheduled" },
    ],
  },
  outcomes: [
    { day, leadId: leadB, name: "Test B", outcome: "follow_up", callId: "call-office" },
  ],
});
if (migrated.imported.attempts !== 2) fail("imported attempts", migrated.imported);
if (migrated.state.attempts[leadA]?.count !== 5) fail("office overwrites attempt", migrated.state.attempts);
if (migrated.state.attempts["api-only-lead"]?.count !== 4) fail("api-only kept", migrated.state.attempts);
if (migrated.state.attempts["office-only-lead"]?.count !== 2) fail("office-only imported", migrated.state.attempts);
if (migrated.state.followupNoAnswers[leadB]?.count !== 7) fail("office fu na", migrated.state.followupNoAnswers);
if (!migrated.state.callsToday.members[leadA] || !migrated.state.callsToday.members[leadB]) {
  fail("office calls today", migrated.state.callsToday);
}
if (migrated.state.callsToday.lastMoveDay !== "2026-11-29") fail("office lastMoveDay");
if (!migrated.state.outcomesToday.some((o) => o.callId === "call-office" && o.outcome === "follow_up")) {
  fail("office outcome imported");
}

console.log("OK: dialer shared state — counters, calls-today, outcomes, locks, office migrate");
