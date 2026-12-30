process.env.APEX_SKIP_LISTEN = "1";
process.env.NODE_ENV = "development";
process.env.ADMIN_GUARDS = "1";
process.env.LOGIN_RATE_LIMIT = "0";
process.env.QUO_MOCK = "1";
delete process.env.NOTION_TOKEN;

import { db } from "./db.ts";
import { SEED_USERS, seedUsers, signToken, findUserById } from "./auth.ts";
import { incrementFollowupNoAnswer, setAttemptCount } from "./dialerState.ts";
import { claimLead, insertNormalizedLead } from "./leads.ts";
import { applyCallOutcome, lostAfter } from "./outcomes.ts";
import { listAllLeads, reassignLead } from "./adminApi.ts";

seedUsers();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string, extra?: unknown): asserts cond {
  if (!cond) fail(message, extra);
}
function eq(a: unknown, b: unknown, message: string) {
  if (a !== b) fail(`${message}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);
}

function lead(name: string) {
  return insertNormalizedLead({
    externalId: `admin-att-${name}-${Math.random().toString(16).slice(2)}`,
    customerName: name,
    phone: "8015550144",
    email: `${name.split(" ")[0]!.toLowerCase()}@example.test`,
    addressLine1: "100 Test St",
    city: "Provo",
    state: "UT",
    zip: "84601",
    service: "Plans",
    description: "Admin attempts lead",
    source: "angi-poll",
    createdAt: new Date().toISOString(),
  }).lead;
}

function listed(id: string) {
  const row = listAllLeads().find((item) => item.id === id);
  assert(row, `lead ${id} missing from admin list`);
  return row;
}

eq(lostAfter(), 10, "default attempt limit is 10");

const jared = findUserById("user_jared")!;
const reuben = findUserById("user_reuben")!;
const jaredToken = signToken(jared);

const fresh = lead("Fresh Lead");
eq(listed(fresh.id).attempts, 0, "new lead starts at 0 attempts");
eq(listed(fresh.id).last_attempt_at, null, "new lead has no last attempt");
eq(listed(fresh.id).attemptLimit, 10, "attempt limit is on each admin lead");

const owned = lead("Owned Attempts");
assert(claimLead(owned.id, jared.id).ok, "jared claims owned lead");
setAttemptCount(jared.id, owned.id, 8);
setAttemptCount(reuben.id, owned.id, 3);
incrementFollowupNoAnswer(jared.id, owned.id);
incrementFollowupNoAnswer(jared.id, owned.id);

const ownedRow = listed(owned.id);
eq(ownedRow.attempts, 8, "claimed lead uses the owner's dialer_attempts count");
assert(ownedRow.last_attempt_at, "claimed lead has last attempt time");
eq(ownedRow.attemptLimit, 10, "owned lead carries the lost-after limit");

const leftover = lead("Released Attempts");
assert(claimLead(leftover.id, jared.id).ok, "jared claims leftover lead");
setAttemptCount(jared.id, leftover.id, 4);
reassignLead(leftover.id, null, jared.id);
eq(listed(leftover.id).attempts, 4, "unclaimed lead keeps leftover attempt counts");
assert(listed(leftover.id).last_attempt_at, "unclaimed lead keeps last attempt time");

const miss = lead("Outcome Miss");
assert(claimLead(miss.id, jared.id).ok, "jared claims miss lead");
const firstMiss = await applyCallOutcome(miss.id, jared.id, { action: "didnt_answer", manual: true });
assert(!("error" in firstMiss), "first didn't-answer succeeds", firstMiss);
eq(listed(miss.id).attempts, 1, "didn't-answer increments the admin attempts count");
eq(firstMiss.attempts, 1, "outcome attempts match admin list");

const follow = lead("Follow Up Miss");
assert(claimLead(follow.id, jared.id).ok, "jared claims follow-up lead");
const scheduled = await applyCallOutcome(follow.id, jared.id, {
  action: "follow_up",
  date: "2026-12-31",
  manual: true,
});
assert(!("error" in scheduled), "follow-up succeeds", scheduled);
const fuMiss = await applyCallOutcome(follow.id, jared.id, { action: "follow_up_no_answer", manual: true });
assert(!("error" in fuMiss), "follow-up no-answer succeeds", fuMiss);
eq(listed(follow.id).attempts, 0, "follow-up no-answer does not count as a 10-strike attempt");

const queryPlan = db
  .prepare(
    `EXPLAIN QUERY PLAN
     SELECT l.id, COALESCE(owner_att.count, 0) AS attempts
     FROM leads l
     LEFT JOIN dialer_attempts owner_att
       ON owner_att.lead_id = l.id AND owner_att.user_id = l.claimed_by
     LIMIT 5`
  )
  .all() as Array<{ detail: string }>;
assert(queryPlan.length > 0, "admin attempts query plan is available", queryPlan);

const { app } = await import("./index.ts");

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app.request(path, init);
}

{
  const unauth = await call("/api/admin/leads");
  eq(unauth.status, 401, "admin leads still requires auth");
  const admin = await call("/api/admin/leads", { headers: { authorization: `Bearer ${jaredToken}` } });
  eq(admin.status, 200, "admin leads still works with an admin token");
  const body = (await admin.json()) as {
    leads: Array<{ id: string; attempts: number; last_attempt_at: string | null; attemptLimit: number; customer_name: string }>;
    badPhones: unknown[];
  };
  assert(Array.isArray(body.leads), "admin leads payload still has leads");
  assert(Array.isArray(body.badPhones), "admin leads payload still has badPhones");
  const apiOwned = body.leads.find((row) => row.id === owned.id);
  assert(apiOwned, "owned lead is in the admin endpoint");
  eq(apiOwned.attempts, 8, "admin endpoint returns the owner attempt count");
  eq(apiOwned.attemptLimit, 10, "admin endpoint returns the attempt limit");
  assert(apiOwned.last_attempt_at, "admin endpoint returns last attempt time");
  const apiFollow = body.leads.find((row) => row.id === follow.id);
  assert(apiFollow, "follow-up lead is in the admin endpoint");
  eq(apiFollow.attempts, 0, "admin endpoint excludes follow-up no-answer counts");
  const apiFresh = body.leads.find((row) => row.id === fresh.id);
  assert(apiFresh, "fresh lead is in the admin endpoint");
  eq(apiFresh.attempts, 0, "admin endpoint returns 0 for untouched leads");
  eq(apiFresh.customer_name, "Fresh Lead", "existing admin lead fields are unchanged");
}

console.log("adminAttempts.test.ts passed");
