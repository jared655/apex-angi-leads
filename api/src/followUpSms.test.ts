import cron from "node-cron";
import { addSuppression, markSuppressionSeeded } from "./automation/smsGuard.ts";
import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import {
  claimLead,
  followUpLead,
  getLead,
  insertNormalizedLead,
  isIsoDate,
  markActive,
  readFollowUpDate,
} from "./leads.ts";
import {
  denverDate,
  FOLLOW_UP_CRON,
  FOLLOW_UP_TIMEZONE,
  followUpFromNumber,
  followUpSmsBody,
  runScheduledFollowUps,
  startFollowUpScheduler,
} from "./followUpSms.ts";

seedUsers();

function fail(message: string): never {
  console.error("FAIL:", message);
  process.exit(1);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

function addDays(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! + days)).toISOString().slice(0, 10);
}

function claimedLead(name: string, phone: string | null) {
  const { lead } = insertNormalizedLead({
    externalId: `fu-sms-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    customerName: name,
    phone,
    city: "Provo",
    state: "UT",
    service: "Plans",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  const claimed = claimLead(lead.id, "user_jared");
  if (!claimed.ok) fail(`claim ${name}`);
  return lead.id;
}

function removeLead(id: string) {
  db.prepare("DELETE FROM lead_events WHERE lead_id = ?").run(id);
  db.prepare("DELETE FROM leads WHERE id = ?").run(id);
}

const savedNotion = process.env.NOTION_TOKEN;
delete process.env.NOTION_TOKEN; // tests must never reach the real Notion
const savedKey = process.env.QUO_API_KEY;
const savedFrom = process.env.QUO_FROM_NUMBER;
const originalFetch = globalThis.fetch;

function restoreEnv() {
  if (savedNotion !== undefined) process.env.NOTION_TOKEN = savedNotion;
  if (savedKey === undefined) delete process.env.QUO_API_KEY;
  else process.env.QUO_API_KEY = savedKey;
  if (savedFrom === undefined) delete process.env.QUO_FROM_NUMBER;
  else process.env.QUO_FROM_NUMBER = savedFrom;
  globalThis.fetch = originalFetch;
}

try {
  assert(isIsoDate("2026-02-28"), "valid date");
  assert(!isIsoDate("2026-02-31"), "invalid calendar date");
  assert(!isIsoDate("2026-13-01"), "invalid month");
  assert(!isIsoDate("03/01/2026"), "wrong format");
  assert(!("date" in readFollowUpDate({})), "omitted date");
  const clearedDate = readFollowUpDate({ date: null });
  assert(!("error" in clearedDate) && clearedDate.date === null, "null clears");
  const emptyDate = readFollowUpDate({ date: "" });
  assert(!("error" in emptyDate) && emptyDate.date === null, "empty clears");
  const parsed = readFollowUpDate({ date: "2026-10-20" });
  assert(!("error" in parsed) && parsed.date === "2026-10-20", "valid date field");
  assert("error" in readFollowUpDate({ date: "yesterday" }), "bad date field");

  assert(denverDate(new Date("2026-01-15T06:59:00.000Z")) === "2026-01-14", "MST still previous evening");
  assert(denverDate(new Date("2026-01-15T07:00:00.000Z")) === "2026-01-15", "MST midnight");
  assert(denverDate(new Date("2026-07-15T05:30:00.000Z")) === "2026-07-14", "MDT still previous evening");
  assert(denverDate(new Date("2026-07-15T06:00:00.000Z")) === "2026-07-15", "MDT midnight");
  assert(denverDate(new Date("2026-03-08T08:30:00.000Z")) === "2026-03-08", "before spring forward");
  assert(denverDate(new Date("2026-03-08T09:30:00.000Z")) === "2026-03-08", "after spring forward");
  assert(denverDate(new Date("2026-11-01T07:30:00.000Z")) === "2026-11-01", "before fall back");
  assert(denverDate(new Date("2026-11-01T08:30:00.000Z")) === "2026-11-01", "after fall back");

  assert(
    followUpSmsBody("Dana Holloway") ===
      "Hi Dana, this is Jared with Apex Drafting. I wanted to follow up on your project and see how things are coming along. I'm happy to answer any questions or set up a quick call. Thank you!",
    "first name body"
  );
  assert(followUpSmsBody("  ").startsWith("Hi there,"), "blank name");
  assert(followUpSmsBody(null).startsWith("Hi there,"), "missing name");

  delete process.env.QUO_FROM_NUMBER;
  assert(followUpFromNumber() === "+14359903556", "default from number");
  process.env.QUO_FROM_NUMBER = "PNxxxxxxxx";
  assert(followUpFromNumber() === "PNxxxxxxxx", "from number id");

  const now = new Date("2026-07-15T18:00:00.000Z");
  const today = denverDate(now);
  assert(today === "2026-07-15", "fixed Denver today");

  const dueId = claimedLead("Dana Holloway", "512-555-0160");
  const futureId = claimedLead("Future Person", "512-555-0161");
  const pastId = claimedLead("Past Person", "512-555-0162");
  const sentId = claimedLead("Already Sent", "512-555-0163");
  const nophoneId = claimedLead("No Phone", null);
  const badPhoneId = claimedLead("Bad Phone", "123");
  const activeId = claimedLead("Still Active", "512-555-0164");
  const blankNameId = claimedLead(" ", "512-555-0165");
  const blockedNameId = claimedLead("Vanessa Lindskog", "512-555-0170");
  const stopPhoneId = claimedLead("Sam Stopper", "512-555-0171");
  addSuppression("512-555-0171", "stop_keyword", "webhook", "test");

  const due = followUpLead(dueId, "user_jared", "Call", today);
  assert(!("error" in due) && due.followUpDate === today && due.needsFollowUp && due.followUpSentAt === null, "set date");
  const future = followUpLead(futureId, "user_jared", undefined, addDays(today, 3));
  assert(!("error" in future) && future.followUpDate === addDays(today, 3), "future date");
  const past = followUpLead(pastId, "user_jared", undefined, addDays(today, -2));
  assert(!("error" in past) && past.followUpDate === addDays(today, -2), "past date");
  followUpLead(sentId, "user_jared", undefined, today);
  db.prepare("UPDATE leads SET follow_up_sent_at = ? WHERE id = ?").run("2026-07-15T15:00:00.000Z", sentId);
  followUpLead(nophoneId, "user_jared", undefined, today);
  followUpLead(badPhoneId, "user_jared", undefined, today);
  followUpLead(blankNameId, "user_jared", undefined, today);
  followUpLead(blockedNameId, "user_jared", undefined, today);
  followUpLead(stopPhoneId, "user_jared", undefined, today);
  followUpLead(activeId, "user_jared", undefined, today);
  const back = markActive(activeId, "user_jared");
  assert(
    !("error" in back) && !back.needsFollowUp && back.followUpDate === null && back.followUpSentAt === null && back.followUpAt === null,
    "back to active clears schedule"
  );

  const unchanged = followUpLead(dueId, "user_jared", "note only");
  assert(!("error" in unchanged) && unchanged.followUpDate === today && unchanged.followUpSentAt === null, "omitted date keeps schedule");
  db.prepare("UPDATE leads SET follow_up_sent_at = ? WHERE id = ?").run("2026-07-15T15:00:00.000Z", dueId);
  const kept = followUpLead(dueId, "user_jared", "still scheduled");
  assert(
    !("error" in kept) && kept.followUpDate === today && kept.followUpSentAt === "2026-07-15T15:00:00.000Z",
    "omitted date keeps the sent stamp"
  );
  const same = followUpLead(dueId, "user_jared", undefined, today);
  assert(!("error" in same) && same.followUpDate === today && same.followUpSentAt === null, "resetting the same date clears sent stamp");

  delete process.env.QUO_API_KEY;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    return new Response("{}", { status: 200 });
  };
  const preview = await runScheduledFollowUps({ dryRun: true, now });
  assert(preview.dryRun && fetches === 0, "dry run does not send");
  const ids = preview.wouldText.map((item) => item.id);
  assert(ids.includes(dueId), "due lead included");
  assert(ids.includes(pastId), "past date included");
  assert(ids.includes(blankNameId), "blank name with phone included");
  assert(!ids.includes(futureId), "future date excluded");
  assert(!ids.includes(sentId), "already sent excluded");
  assert(!ids.includes(nophoneId), "missing phone excluded");
  assert(!ids.includes(badPhoneId), "unusable phone excluded");
  assert(!ids.includes(activeId), "active lead excluded");
  const dana = preview.wouldText.find((item) => item.id === dueId);
  assert(dana?.firstName === "Dana" && dana.phone === "+15125550160" && dana.message.startsWith("Hi Dana,"), "candidate preview");
  const blank = preview.wouldText.find((item) => item.id === blankNameId);
  assert(blank?.firstName === null && blank.message.startsWith("Hi there,"), "Hi there preview");
  assert(preview.from === "PNxxxxxxxx", "dry run reports from number");
  assert(!ids.includes(blockedNameId) && !ids.includes(stopPhoneId), "blocklisted name and STOP phone are not texted");
  assert(
    preview.suppressed?.some((s) => s.id === blockedNameId && s.reason === "hard_blocklist_name") &&
      preview.suppressed?.some((s) => s.id === stopPhoneId && s.reason === "suppressed_stop_keyword"),
    "suppressed list explains why"
  );

  const warns: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  };
  const skipped = await runScheduledFollowUps({ dryRun: false, now });
  console.warn = originalWarn;
  assert(skipped.skipped && skipped.warning?.includes("QUO_API_KEY"), "missing key skips");
  assert(warns.some((line) => line.includes("QUO_API_KEY")), "missing key warns");
  assert(fetches === 0, "missing key does not call OpenPhone");
  assert(getLead(dueId)?.follow_up_sent_at === null, "missing key does not stamp");

  process.env.QUO_API_KEY = "test-quo-key";
  // suppression list not seeded and Quo history unreachable -> nothing is texted
  globalThis.fetch = async () => new Response("down", { status: 500 });
  const origErr = console.error;
  const origLog = console.log;
  console.error = () => {};
  console.log = () => {};
  const held = await runScheduledFollowUps({ dryRun: false, now });
  console.error = origErr;
  console.log = origLog;
  assert(held.skipped && held.warning?.includes("suppression list is not ready"), "unseeded suppression list holds the run");
  assert(getLead(dueId)?.follow_up_sent_at === null, "held run does not stamp");
  markSuppressionSeeded();
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    const body = JSON.parse(String(init?.body));
    if (body.to?.[0] === "+15125550162") {
      return new Response("nope", { status: 500 });
    }
    return new Response("{}", { status: 202 });
  };
  const sent = await runScheduledFollowUps({ dryRun: false, now });
  assert(!sent.skipped, "send run proceeds");
  assert(calls.length === preview.wouldText.length, "one request per textable lead");
  assert(calls.every((c) => !String(c.init?.body).includes("+15125550170") && !String(c.init?.body).includes("+15125550171")), "no text to blocklisted/STOP leads");
  assert(sent.results?.some((r) => r.id === stopPhoneId && r.status === "skipped"), "STOP lead reported as skipped");
  assert(calls.every((call) => call.url === "https://api.openphone.com/v1/messages"), "OpenPhone URL");
  const danaCall = calls.find((call) => String(call.init?.body).includes("+15125550160"));
  assert(danaCall, "Dana was texted");
  const headers = new Headers(danaCall.init?.headers);
  assert(headers.get("Authorization") === "test-quo-key", "raw API key header");
  const payload = JSON.parse(String(danaCall.init?.body));
  assert(payload.from === "PNxxxxxxxx" && payload.to[0] === "+15125550160" && payload.content.startsWith("Hi Dana,"), "payload");
  assert(getLead(dueId)?.follow_up_sent_at, "success stamps followUpSentAt");
  assert(!getLead(pastId)?.follow_up_sent_at, "failure does not stamp");
  const pastResult = sent.results?.find((item) => item.id === pastId);
  assert(pastResult?.status === "failed", "failure status");

  calls.length = 0;
  const again = await runScheduledFollowUps({ dryRun: false, now });
  assert(!again.wouldText.some((item) => item.id === dueId), "stamped lead is not due again");
  assert(calls.every((call) => !String(call.init?.body).includes("+15125550160")), "never sends twice");

  globalThis.fetch = async () => new Response("{}", { status: 200 });
  const retried = await runScheduledFollowUps({ dryRun: false, now });
  assert(retried.results?.find((item) => item.id === pastId)?.status === "sent", "failed lead retries");
  assert(getLead(pastId)?.follow_up_sent_at, "retry stamps");

  const overlapId = claimedLead("Overlap", "512-555-0199");
  followUpLead(overlapId, "user_jared", undefined, today);
  let release: (response: Response) => void = () => {};
  globalThis.fetch = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const first = runScheduledFollowUps({ dryRun: false, now });
  const second = await runScheduledFollowUps({ dryRun: false, now });
  assert(second.skipped && second.warning?.includes("in progress"), "overlapping run is skipped");
  release(new Response("{}", { status: 200 }));
  await first;
  assert(getLead(overlapId)?.follow_up_sent_at, "in-flight run still stamps");

  const cleared = followUpLead(blankNameId, "user_jared", undefined, null);
  assert(!("error" in cleared) && cleared.needsFollowUp && cleared.followUpDate === null && cleared.followUpSentAt === null, "clear date keeps follow-up");

  assert(FOLLOW_UP_CRON === "0 9 * * *" && FOLLOW_UP_TIMEZONE === "America/Denver", "schedule");
  assert(cron.validate(FOLLOW_UP_CRON), "cron expression");
  startFollowUpScheduler();
  startFollowUpScheduler();
  const tasks = [...cron.getTasks().values()];
  assert(tasks.length === 1, "scheduler starts once");
  for (const task of tasks) task.stop();

  for (const id of [dueId, futureId, pastId, sentId, nophoneId, badPhoneId, activeId, blankNameId, overlapId, blockedNameId, stopPhoneId]) {
    removeLead(id);
  }

  console.log("OK: scheduled follow-up texts");
} finally {
  restoreEnv();
  for (const task of cron.getTasks().values()) task.stop();
}
