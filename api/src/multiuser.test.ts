import bcrypt from "bcryptjs";
import { adminOnly, leadAccess } from "./access.ts";
import { adminSetInvite, commitCsv, previewCsv, reassignLead } from "./adminApi.ts";
import {
  ADMIN_LOGIN_IDENTIFIER,
  createEmployeeAccount,
  deleteOwnAccount,
  findUserById,
  loginIsLimited,
  loginRateFail,
  repSignName,
  resetLoginRateLimits,
  seedUsers,
  setUserStatus,
  signOnboardingToken,
  signToken,
  verifyAdminPassword,
  verifyLogin,
  verifyToken,
  assertProductionJwtSecret,
} from "./auth.ts";
import { inviteMatches } from "./backfill.ts";
import { nextBusinessDay } from "./businessDay.ts";
import { moveCallsToday } from "./callsTodayJob.ts";
import { db } from "./db.ts";
import { getCallsToday, setAttemptCount } from "./dialerState.ts";
import { claimLead, followUpLead, getLead, insertNormalizedLead, listUnclaimed, toPublicLead } from "./leads.ts";
import { applyCallOutcome } from "./outcomes.ts";
import { fromNumberForUser } from "./quo.ts";
import { lookupQuoLine } from "./quoLookup.ts";
import { denverDate, runScheduledFollowUps } from "./followUpSms.ts";

seedUsers();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function eq(a: unknown, b: unknown, message: string) {
  if (a !== b) fail(`${message}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) fail(message);
}

function addUser(opts: {
  id: string;
  name: string;
  role?: "admin" | "rep";
  status?: "active" | "pending" | "disabled";
  quo?: string | null;
  pn?: string | null;
  password?: string;
}) {
  db.prepare(
    `INSERT INTO users (
      id, email, password_hash, display_name, expo_push_token, created_at,
      role, status, quo_number, quo_phone_number_id, first_name, sign_name
    ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    opts.id,
    `${opts.id}@reps.apexdrafting.local`,
    bcrypt.hashSync(opts.password || "password12", 10),
    opts.name,
    new Date().toISOString(),
    opts.role || "rep",
    opts.status || "active",
    opts.quo ?? null,
    opts.pn ?? null,
    opts.name.split(" ")[0],
    opts.name.split(" ")[0]
  );
}

function lead(name: string, phone: string, state = "UT") {
  return insertNormalizedLead({
    externalId: `mu-${name}-${Math.random()}`,
    customerName: name,
    phone,
    email: `${name.split(" ")[0]!.toLowerCase()}@example.com`,
    city: "Provo",
    state,
    service: "Plans",
    description: "Need drawings",
    source: "test",
    createdAt: new Date().toISOString(),
  }).lead;
}

let realFetch: typeof fetch | undefined;
const saved: Record<string, string | undefined> = {};
function saveEnv(name: string) {
  saved[name] = process.env[name];
}
function restoreEnv() {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

try {
  const jared = findUserById("user_jared");
  const reuben = findUserById("user_reuben");
  assert(jared && reuben, "seeded users");
  eq(jared.role, "admin", "Jared is admin");
  eq(reuben.role, "admin", "Reuben is admin");
  eq(jared.quo_number, "+14359903556", "Jared Quo number");
  eq(jared.quo_phone_number_id, "PNzFMgKCa1", "Jared PN id");
  eq(jared.sign_name, "Jared", "Jared sign name");
  eq(reuben.quo_number, "+12134147319", "Reuben Quo number");
  eq(reuben.quo_phone_number_id, "PNpXKXvnDX", "Reuben PN id");
  eq(reuben.sign_name, "Reuben", "Reuben sign name");
  eq(repSignName("user_jared"), "Jared", "rep sign");
  assert(inviteMatches("apex123"), "default invite apex123");
  assert(!inviteMatches("nope"), "bad invite rejected");

  const emailLogin = verifyLogin("jared@apexdrafting.local", "ApexJared1!");
  assert(emailLogin.ok, "email login still works");
  const phoneLogin = verifyLogin("4359903556", "ApexJared1!");
  assert(phoneLogin.ok && phoneLogin.user.id === "user_jared", "login by Quo number");
  const nameLogin = verifyLogin("Jared", "ApexJared1!");
  assert(nameLogin.ok && nameLogin.user.id === "user_jared", "login by name");

  saveEnv("ADMIN_PASSWORD");
  delete process.env.ADMIN_PASSWORD;
  const unconfigured = verifyAdminPassword("any-password-value");
  assert(!unconfigured.ok && unconfigured.status === 503, "admin login requires ADMIN_PASSWORD");
  process.env.ADMIN_PASSWORD = "test-admin-desk-secret";
  const missingAdminPass = verifyAdminPassword("");
  assert(!missingAdminPass.ok && missingAdminPass.status === 400, "admin password required");
  const wrongAdmin = verifyAdminPassword("not-the-admin-secret");
  assert(!wrongAdmin.ok && wrongAdmin.status === 401, "wrong admin password rejected");
  const adminLogin = verifyAdminPassword("test-admin-desk-secret");
  assert(adminLogin.ok && adminLogin.user.id === "user_jared", "admin password signs in as Jared");
  eq(adminLogin.ok ? adminLogin.user.display_name : "", "Jared", "admin session is Jared");
  eq(adminLogin.ok ? adminLogin.user.role : "", "admin", "admin session role");
  if (adminLogin.ok) {
    const payload = verifyToken(signToken(adminLogin.user));
    eq(payload?.sub, "user_jared", "admin JWT subject is Jared");
    eq(payload?.role, "admin", "admin JWT role");
  }

  addUser({ id: "user_pat", name: "Pat Example", quo: "+18015550100", pn: "PNpat" });
  setUserStatus("user_pat", "disabled");
  const disabled = verifyLogin("Pat Example", "password12");
  assert(!disabled.ok && disabled.status === 403, "deactivated cannot log in");
  setUserStatus("user_pat", "active");

  saveEnv("MULTIUSER_ONBOARDING");
  process.env.MULTIUSER_ONBOARDING = "1";
  const blockedSignup = createEmployeeAccount(
    { name: "Nope", quoNumber: "+18015550999", phoneNumberId: "PNx", quoUserId: null },
    "password12"
  );
  // invite is checked by the route; createEmployeeAccount itself checks the flag.
  assert(blockedSignup.ok, "create works when onboarding is on");
  const dup = createEmployeeAccount(
    { name: "Nope", quoNumber: "+18015550999", phoneNumberId: "PNx", quoUserId: null },
    "password12"
  );
  assert(!dup.ok && dup.status === 409, "duplicate Quo number rejected");

  saveEnv("QUO_API_KEY");
  process.env.QUO_API_KEY = "test-key-not-real";
  const looked = await lookupQuoLine("+18015550888", (async (url: unknown) => {
    const u = String(url);
    if (u.includes("/users")) return new Response(JSON.stringify({ data: [{ id: "USnew" }] }), { status: 200 });
    return new Response(JSON.stringify({ data: [{ id: "PNnew", phoneNumber: "+18015550888" }] }), { status: 200 });
  }) as typeof fetch);
  assert(!("error" in looked), "quo lookup");
  if (!("error" in looked)) {
    eq(looked.phoneNumberId, "PNnew", "mapped PN id");
    eq(looked.quoUserId, "USnew", "mapped quo user");
  }
  const missing = await lookupQuoLine("+18015550777", (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch);
  assert("error" in missing, "unknown quo number rejected");
  saveEnv("QUO_MOCK");
  saveEnv("NODE_ENV");
  process.env.QUO_MOCK = "1";
  process.env.NODE_ENV = "development";
  let quoCalled = false;
  const mockedLine = await lookupQuoLine("+18015550444", (async () => {
    quoCalled = true;
    throw new Error("Quo must not be called");
  }) as typeof fetch);
  assert(!quoCalled && !("error" in mockedLine) && mockedLine.phoneNumberId === "PNmock0444", "QUO_MOCK stays local");
  process.env.NODE_ENV = "production";
  const ignored = await lookupQuoLine("+18015550444", (async () => new Response("no", { status: 500 })) as typeof fetch);
  assert("error" in ignored, "production ignores QUO_MOCK");
  delete process.env.QUO_MOCK;
  delete process.env.NODE_ENV;

  const token = signOnboardingToken({ name: "Casey Lee", quoNumber: "+18015550666", phoneNumberId: "PNcasey", quoUserId: "UScasey" });
  assert(token.split(".").length === 3, "onboarding token");

  adminSetInvite("newcode1", "user_jared");
  assert(inviteMatches("newcode1"), "admin changed invite");
  assert(!inviteMatches("apex123"), "old invite no longer works");

  process.env.MULTIUSER_ONBOARDING = "0";
  const off = createEmployeeAccount(
    { name: "Late", quoNumber: "+18015550555", phoneNumberId: "PNlate", quoUserId: null },
    "password12"
  );
  assert(!off.ok && off.status === 403, "onboarding flag off");

  const fresh = lead("Sam Unclaimed", "8015550140", "CO");
  const asRep = listUnclaimed("user_pat").find((row) => row.id === fresh.id);
  assert(asRep, "rep sees the inbox row");
  eq(asRep?.customerName, "Sam Unclaimed", "name stays");
  eq(asRep?.state, "CO", "state stays");
  eq(asRep?.phone, null, "phone hidden");
  eq(asRep?.email, null, "email hidden");
  eq(asRep?.city, null, "city hidden");
  eq(asRep?.description, null, "notes hidden");
  const asAdmin = listUnclaimed("user_jared").find((row) => row.id === fresh.id);
  eq(asAdmin?.phone, "8015550140", "admin still sees the phone");
  eq(leadAccess("user_pat", getLead(fresh.id)!), "redacted", "rep unclaimed access");

  const claimed = claimLead(fresh.id, "user_jared");
  assert(claimed.ok, "claim");
  eq(leadAccess("user_pat", getLead(fresh.id)!), "hidden", "rep cannot open Jared's lead");
  eq(leadAccess("user_jared", getLead(fresh.id)!), "full", "owner can open it");
  eq(adminOnly("user_pat")?.status, 403, "rep blocked from admin routes");
  eq(adminOnly("user_jared"), null, "Jared passes admin guard");

  const patLead = lead("Pat Client", "8015550141");
  assert(claimLead(patLead.id, "user_pat").ok, "pat claims");
  saveEnv("QUO_FROM_NUMBER");
  delete process.env.QUO_FROM_NUMBER;
  const sent: Array<{ from: string; content: string; to: string[] }> = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: 202 });
  }) as typeof fetch;
  const first = await applyCallOutcome(patLead.id, "user_pat", { action: "voicemail", note: "Voicemail" });
  if ("error" in first) fail("first voicemail", first);
  eq(first.action, "didnt_answer", "active voicemail goes to didn't answer");
  eq(first.lead.stage, "no_answer", "stage");
  eq(first.sms.status, "sent", "text sent");
  eq(first.firstContact, true, "first contact");
  eq(sent.length, 1, "one text");
  eq(sent[0]!.from, "+18015550100", "sent from Pat's line, not Jared");
  assert(sent[0]!.content.startsWith("Hi Pat, it's Pat with APEX Drafting."), "named first-contact text");
  assert(!sent[0]!.content.includes("it's Jared"), "does not sign Jared");

  setAttemptCount("user_pat", patLead.id, 4);
  db.prepare("UPDATE leads SET stage = 'no_answer' WHERE id = ?").run(patLead.id);
  sent.length = 0;
  const fifth = await applyCallOutcome(patLead.id, "user_pat", { action: "didnt_answer" });
  if ("error" in fifth) fail("fifth", fifth);
  eq(fifth.autoLost, undefined, "5th miss is no longer Lost");
  eq(fifth.lead.stage, "no_answer", "still didn't answer after 5");
  eq(fifth.attemptLimit, 10, "attempt limit is 10");

  setAttemptCount("user_pat", patLead.id, 9);
  sent.length = 0;
  const tenth = await applyCallOutcome(patLead.id, "user_pat", { action: "didnt_answer" });
  if ("error" in tenth) fail("tenth", tenth);
  eq(tenth.autoLost, true, "10th miss is Lost");
  eq(tenth.lead.stage, "lost", "lost stage");
  eq(sent.length, 0, "10th miss sends no text");

  const fuLead = lead("Follow Person", "8015550142");
  assert(claimLead(fuLead.id, "user_pat").ok, "claim fu");
  const today = denverDate(new Date());
  const scheduled = followUpLead(fuLead.id, "user_pat", "call", today);
  assert(!("error" in scheduled), "schedule");
  sent.length = 0;
  const miss = await applyCallOutcome(fuLead.id, "user_pat", { action: "voicemail" });
  if ("error" in miss) fail("fu miss", miss);
  eq(miss.action, "follow_up_no_answer", "follow-up miss stays a follow-up miss");
  eq(miss.lead.stage, "claimed", "still claimed");
  eq(miss.lead.needsFollowUp, true, "still follow up");
  eq(miss.followUpDate, nextBusinessDay(), "next business day");
  eq(miss.followUpNoAnswerCount, 1, "counter bumped");
  eq(sent.length, 0, "follow-up miss sends no text");
  eq(getCallsToday("user_pat").members[fuLead.id], undefined, "removed from calls today if present");

  const moved = reassignLead(fuLead.id, null, "user_jared");
  assert(moved.ok, "reassign");
  eq(getLead(fuLead.id)?.stage, "unclaimed", "back to new leads");
  eq(getLead(fuLead.id)?.claimed_by, null, "unclaimed owner");

  const csv = "Name,Mobile,Email,City,State,Project,Notes\nAda Lovelace,8015550142,ada@example.com,Provo,UT,Addition,Garage\nNew Person,8015550143,new@example.com,Ogden,UT,Remodel,Kitchen\n";
  const preview = previewCsv(csv);
  eq(preview.mapping.name, "Name", "mapped name");
  eq(preview.mapping.phone, "Mobile", "mapped phone");
  assert(preview.rows[0]?.duplicate, "deduped against the follow-up phone");
  assert(!preview.rows[1]?.duplicate, "new phone is new");
  const committed = commitCsv("Name,Phone\nBrand New,8015550199\nBrand New,8015550199\n");
  eq(committed.created, 1, "one created");
  eq(committed.duplicates, 1, "in-file duplicate skipped");

  const jaredLead = lead("Dana Holloway", "8015550160");
  const reubenLead = lead("Rio Client", "8015550161");
  assert(claimLead(jaredLead.id, "user_jared").ok, "jared claim");
  assert(claimLead(reubenLead.id, "user_reuben").ok, "reuben claim");
  followUpLead(jaredLead.id, "user_jared", "fu", today);
  followUpLead(reubenLead.id, "user_reuben", "fu", today);
  const noLine = lead("Orphan Client", "8015550162");
  addUser({ id: "user_noline", name: "No Line", quo: null, pn: null });
  assert(claimLead(noLine.id, "user_noline").ok, "noline claim");
  followUpLead(noLine.id, "user_noline", "fu", today);
  eq(fromNumberForUser("user_noline"), null, "no fallback to Jared");

  saveEnv("PER_USER_ROUTINES");
  process.env.PER_USER_ROUTINES = "live";
  process.env.QUO_FROM_NUMBER = "+19999999999";
  const live = await runScheduledFollowUps({ dryRun: true, now: new Date() });
  const jaredPlan = live.perUserPlan?.find((row) => row.id === jaredLead.id);
  const reubenPlan = live.perUserPlan?.find((row) => row.id === reubenLead.id);
  const noLinePlan = live.skippedNoLine?.find((row) => row.id === noLine.id);
  assert(jaredPlan?.send && jaredPlan.from === "+14359903556", "Jared's follow-up stays on Jared's line");
  assert(jaredPlan.message.includes("this is Jared"), "Jared's name unchanged");
  assert(reubenPlan?.send && reubenPlan.from === "+12134147319", "Reuben's follow-up uses Reuben's line");
  assert(reubenPlan.message.includes("this is Reuben"), "Reuben's name");
  assert(!reubenPlan.message.includes("Jared"), "Reuben's text does not say Jared");
  assert(noLinePlan && noLinePlan.send === false, "no line is not texted");
  assert(!live.wouldText.some((row) => row.id === noLine.id), "skipped lead is not in the send list");
  eq(live.from, "+19999999999", "top-level from is still reported");
  assert(live.wouldText.find((row) => row.id === reubenLead.id)?.from === "+12134147319", "candidate from is the owner");

  process.env.PER_USER_ROUTINES = "off";
  const classic = await runScheduledFollowUps({ dryRun: true, now: new Date() });
  const classicReuben = classic.wouldText.find((row) => row.id === reubenLead.id);
  assert(classicReuben && classicReuben.message.includes("this is Jared"), "flag off keeps today's wording");
  assert(!classic.perUserPlan, "flag off does not change the payload shape with a plan");

  const callsLead = lead("Today Call", "8015550170");
  assert(claimLead(callsLead.id, "user_pat").ok, "claim today");
  followUpLead(callsLead.id, "user_pat", "today", today);
  const move = moveCallsToday(new Date());
  assert(move.added >= 1, "server move adds today's follow-ups");
  assert(getCallsToday("user_pat").members[callsLead.id], "pat's lead is in calls for today");
  eq(getCallsToday("user_pat").lastMoveDay, today, "move day stamped");
  const again = moveCallsToday(new Date());
  assert(again.skippedUsers >= 1, "second move the same day is a no-op");

  const deleted = deleteOwnAccount("user_pat", "password12");
  assert(deleted.ok, "self delete");
  const afterDelete = verifyLogin("Pat Example", "password12");
  assert(!afterDelete.ok, "deleted account cannot log in");

  saveEnv("LOGIN_RATE_LIMIT_MAX");
  process.env.LOGIN_RATE_LIMIT_MAX = "2";
  resetLoginRateLimits();
  loginRateFail("nobody", "203.0.113.5");
  loginRateFail("nobody", "203.0.113.5");
  assert(loginIsLimited("nobody", "203.0.113.5"), "login rate limit");
  assert(!loginIsLimited("nobody", "203.0.113.6"), "other ip is separate");

  resetLoginRateLimits();
  loginRateFail(ADMIN_LOGIN_IDENTIFIER, "203.0.113.7");
  loginRateFail(ADMIN_LOGIN_IDENTIFIER, "203.0.113.7");
  assert(loginIsLimited(ADMIN_LOGIN_IDENTIFIER, "203.0.113.7"), "admin login rate limit");
  assert(!loginIsLimited(ADMIN_LOGIN_IDENTIFIER, "203.0.113.8"), "admin rate limit is per ip");

  const friday = nextBusinessDay(new Date("2026-03-06T18:00:00.000Z"));
  eq(friday, "2026-03-09", "Friday's next business day is Monday");
  eq(toPublicLead(getLead(jaredLead.id)!, "user_jared").phone, "8015550160", "owner still sees phone");

  saveEnv("NODE_ENV");
  saveEnv("JWT_SECRET");
  process.env.NODE_ENV = "production";
  delete process.env.JWT_SECRET;
  let threw = false;
  try {
    assertProductionJwtSecret();
  } catch {
    threw = true;
  }
  assert(threw, "production refuses the dev JWT fallback");
  process.env.JWT_SECRET = "a-real-secret-value";
  assertProductionJwtSecret();

  if (realFetch) globalThis.fetch = realFetch;
  console.log("OK: multi-user onboarding, redaction, outcomes, per-owner texts, calls-for-today");
} finally {
  if (realFetch) globalThis.fetch = realFetch;
  restoreEnv();
}
