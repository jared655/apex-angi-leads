import "dotenv/config";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import httpProxy from "http-proxy";
import { parse } from "csv-parse/sync";
import {
  assertProductionJwtSecret,
  findUserById,
  listUsers,
  loginIsLimited,
  loginRateClear,
  loginRateFail,
  seedUsers,
  signToken,
  toPublicUser,
  updateDisplayName,
  verifyLogin,
  verifyToken,
} from "./auth.ts";
import { adminOnly, isActiveAdmin, leadAccess } from "./access.ts";
import { adminSeesAll, flagSnapshot } from "./flags.ts";
import { getStoredPhone, listBadPhoneRecords } from "./phones.ts";
import { registerRevamp } from "./revampRoutes.ts";
import { startCallsTodayScheduler } from "./callsTodayJob.ts";
import { seedDemoAccount } from "./seedDemo.ts";
import { androidDownloadHtml } from "./appInvites.ts";
import { db, getSyncRevision } from "./db.ts";
import { subscribe } from "./bus.ts";
import {
  addNote,
  claimLead,
  claimUploadedLeads,
  followUpLead,
  markActive,
  readFollowUpDate,
  getLead,
  inboxCount,
  inboxCounts,
  insertNormalizedLead,
  listArchive,
  listBidSent,
  listMine,
  listNoAnswer,
  listUnclaimed,
  listUploaded,
  listWebsite,
  markLeadPhoneBad,
  restoreBadPhone,
  markBidSent,
  markLost,
  markNoAnswer,
  addLeadEvent,
  markSold,
  toPublicLead,
  backfillEmailsFromStoredPayloads,
} from "./leads.ts";
import {
  acquireLock,
  getDialerState,
  incrementAttempt,
  incrementFollowupNoAnswer,
  migrateFromOffice,
  mountainDay,
  releaseLock,
  removeCallsTodayMember,
  setAttemptCount,
  setCallsTodayLastMoveDay,
  setFollowupNoAnswerCount,
  upsertCallsTodayMembers,
  upsertOutcome,
} from "./dialerState.ts";
import { sendIntakeEmail } from "./gmail.ts";
import { isIntakeTemplateId, type IntakeTemplateId } from "./intakeTemplates.ts";
import { notifyClaimed, notifyUploadedClaim } from "./push.ts";
import { registerPushToken, unregisterPushToken } from "./pushTokens.ts";
import { angiStatus, buildDemoLead, ingestLeads, restartAngiPoller, startAngiPoller, syncFromAngi } from "./sync/angi.ts";
import { clearAngiSettings, getAngiConfig, saveAngiSettings } from "./sync/credentials.ts";
import { normalizeMany, rowsFromCsv } from "./sync/normalize.ts";
import { randomBytes } from "node:crypto";
import { requestGrokDraft } from "./grokDraft.ts";
import { runScheduledFollowUps, startFollowUpScheduler } from "./followUpSms.ts";
import { startSalesRepSync } from "./notionSalesRep.ts";
import { automationStatus, startAutomationJobs } from "./automation/index.ts";
import { runWebsiteLeadsJob } from "./automation/websiteLeads.ts";
import { ingestWebsiteLeadEmail, websiteDialerEnabled, websiteIngestStatus } from "./websiteInbox.ts";
import { timingSafeEqual } from "node:crypto";
import { ingestThumbtackEvent, thumbtackAuthOk, thumbtackIngestStatus, startThumbtackReplySweep } from "./thumbtackInbox.ts";
import { runIcTextJob } from "./automation/icText.ts";
import { notionRowsStatus, processNotionRowsQueue } from "./automation/angiRows.ts";
import { handleQuoWebhook } from "./automation/smsGuard.ts";
import { metaLeadsStatus, registerMetaLeadRoutes } from "./metaLeads.ts";
import { registerLeadExport, rejectExportKeyElsewhere } from "./leadsExport.ts";

seedUsers();
seedDemoAccount();

const emailsBackfilled = backfillEmailsFromStoredPayloads();
if (emailsBackfilled) {
  console.log(`Backfilled customer email on ${emailsBackfilled} lead(s) from stored Angi payloads`);
}

const existing = db.prepare("SELECT COUNT(*) AS n FROM leads").get() as { n: number };
if (!existing.n) {
  insertNormalizedLead({
    externalId: "angi-seed-100001",
    angiUrl: "https://office.angi.com/leads/angi-seed-100001",
    customerName: "Dana Holloway",
    phone: "512-555-0160",
    email: "dana.holloway@example.com",
    addressLine1: "1109 E 11th St",
    city: "Austin",
    state: "TX",
    zip: "78702",
    service: "New construction plans",
    description:
      "Seeded sample lead so both phones have something to claim. Replace this workflow with live Angi sync, webhook, or CSV import.",
    source: "seed",
    createdAt: new Date().toISOString(),
  });
}

const app = new Hono().basePath("/api");

app.use(
  "*",
  cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization", "X-API-KEY", "X-Hub-Signature-256"],
    allowMethods: ["GET", "POST", "PATCH", "PUT", "OPTIONS"],
  })
);

app.use("*", rejectExportKeyElsewhere);

type AuthUser = { id: string; email: string; displayName: string };

function readBearer(header: string | undefined): string | null {
  if (!header) return null;
  const [type, token] = header.split(" ");
  if (type?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

function currentUser(c: { req: { header: (name: string) => string | undefined } }): AuthUser | null {
  const token = readBearer(c.req.header("authorization"));
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload) return null;
  const user = findUserById(payload.sub);
  if (!user) return null;
  if (user.status === "disabled" || user.status === "pending") return null;
  return { id: user.id, email: user.email, displayName: user.display_name };
}

function denyAdmin(userId: string | null): { error: string; status: 401 | 403 } | null {
  return adminOnly(userId);
}

function requireUser(c: Parameters<typeof currentUser>[0]): AuthUser {
  const user = currentUser(c);
  if (!user) {
    throw Object.assign(new Error("Unauthorized"), { status: 401 });
  }
  return user;
}

app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "apex-drafting-api",
    revision: getSyncRevision(),
    unclaimed: inboxCount(),
    unclaimedAngi: inboxCounts().angi,
    unclaimedUploaded: inboxCounts().uploaded,
    unclaimedWebsite: inboxCounts().website,
    unclaimedThumbtack: inboxCounts().thumbtack,
    websiteLeads: websiteIngestStatus(),
    thumbtackLeads: thumbtackIngestStatus(),
    unclaimedMeta: (db.prepare("SELECT COUNT(*) AS n FROM leads WHERE stage = 'unclaimed' AND source = 'meta'").get() as { n: number }).n,
    angi: angiStatus(),
    metaLeads: metaLeadsStatus(),
    dialerState: true,
    flags: flagSnapshot(),
  })
);

app.post("/auth/login", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const identifier = String(body.identifier || body.email || body.phone || "").trim();
  const password = String(body.password || "");
  const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!identifier || !password) return c.json({ error: "Login and password are required" }, 400);
  if (loginIsLimited(identifier, ip)) {
    return c.json({ error: "Too many login attempts. Try again in a few minutes." }, 429);
  }
  const result = verifyLogin(identifier, password);
  if (!result.ok) {
    if (result.status === 401) loginRateFail(identifier, ip);
    const status = result.status;
    if (status === 400) return c.json({ error: result.error }, 400);
    if (status === 403) return c.json({ error: result.error }, 403);
    if (status === 409) return c.json({ error: result.error }, 409);
    return c.json({ error: result.error }, 401);
  }
  loginRateClear(identifier, ip);
  return c.json({ token: signToken(result.user), user: toPublicUser(result.user, { includeLine: true }) });
});

app.get("/auth/me", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const row = findUserById(user.id)!;
  return c.json({
    user: toPublicUser(row, { includeLine: true }),
    teammates: listUsers().map((teammate) => toPublicUser(teammate)),
  });
});

app.patch("/auth/me", async (c) => {
  try {
    const user = requireUser(c);
    const body = await c.req.json().catch(() => ({}));
    const displayName = String(body.displayName || "").trim();
    if (displayName.length < 2) return c.json({ error: "Display name must be at least 2 characters" }, 400);
    const updated = updateDisplayName(user.id, displayName);
    return c.json({ user: toPublicUser(updated) });
  } catch (err) {
    return c.json({ error: "Unauthorized" }, 401);
  }
});

app.post("/auth/push-token", async (c) => {
  try {
    const user = requireUser(c);
    const body = await c.req.json().catch(() => ({}));
    const token = body.token ? String(body.token) : "";
    const platform = body.platform ? String(body.platform) : null;
    if (!token) {
      unregisterPushToken(user.id, null);
      return c.json({ ok: true });
    }
    const result = registerPushToken(user.id, token, platform);
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Unauthorized" }, 401);
  }
});

app.post("/auth/push-token/unregister", async (c) => {
  try {
    const user = requireUser(c);
    const body = await c.req.json().catch(() => ({}));
    const token = body.token ? String(body.token) : null;
    unregisterPushToken(user.id, token);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Unauthorized" }, 401);
  }
});

app.post("/push/register", async (c) => {
  try {
    const user = requireUser(c);
    const body = await c.req.json().catch(() => ({}));
    const token = body.token ? String(body.token) : "";
    const platform = body.platform ? String(body.platform) : null;
    const result = registerPushToken(user.id, token, platform);
    if (!result.ok) return c.json({ error: result.error }, result.error === "Unauthorized" ? 401 : 400);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Unauthorized" }, 401);
  }
});

app.post("/push/unregister", async (c) => {
  try {
    const user = requireUser(c);
    const body = await c.req.json().catch(() => ({}));
    const token = body.token ? String(body.token) : null;
    unregisterPushToken(user.id, token);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Unauthorized" }, 401);
  }
});

app.get("/leads/sync-state", (c) => {
  if (!currentUser(c)) return c.json({ error: "Unauthorized" }, 401);
  const counts = inboxCounts();
  return c.json({
    revision: getSyncRevision(),
    // Older clients list website leads with Angi (GET /leads/unclaimed), so their count includes them.
    unclaimed: counts.angi + counts.website + counts.thumbtack,
    unclaimedThumbtack: counts.thumbtack,
    unclaimedAngi: counts.angi,
    unclaimedUploaded: counts.uploaded,
    unclaimedWebsite: counts.website,
  });
});

// Website leads stay in this list for the office desktop dialer and the phone app, which do not have a
// website inbox yet; each lead carries inbox: "website". ?inbox=angi returns Angi leads only.
app.get("/leads/unclaimed", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  return c.json({ leads: listUnclaimed(user.id, { includeWebsite: c.req.query("inbox") !== "angi" }) });
});

app.get("/leads/website", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  return c.json({ leads: listWebsite(user.id) });
});

app.get("/leads/uploaded", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  return c.json({ leads: listUploaded(user.id) });
});

app.post("/leads/uploaded/claim", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const count = body.count === undefined ? undefined : Number(body.count);
  const result = claimUploadedLeads(user.id, count);
  if (result.claimed > 0) void notifyUploadedClaim(result.claimed, user.displayName, user.id);
  return c.json(result);
});

app.get("/leads/mine", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  return c.json({ leads: listMine(user.id) });
});


app.get("/leads/no-answer", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  return c.json({ leads: listNoAnswer(user.id) });
});
app.get("/leads/bid-sent", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  return c.json({ leads: listBidSent(user.id) });
});
app.get("/leads/bad-phones", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const seeAll = isActiveAdmin(user.id) && adminSeesAll();
  return c.json({ records: listBadPhoneRecords(user.id, seeAll) });
});
app.get("/leads/archive", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const stage = c.req.query("stage");
  const filtered = stage === "sold" || stage === "lost" ? stage : undefined;
  return c.json({ leads: listArchive(user.id, filtered) });
});


app.get("/dialer/state", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const day = c.req.query("day") || mountainDay();
  return c.json(getDialerState(user.id, day));
});

app.post("/dialer/attempts", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const leadId = String(body.leadId || "").trim();
  if (!leadId) return c.json({ error: "leadId is required" }, 400);
  const row = body.inc ? incrementAttempt(user.id, leadId) : setAttemptCount(user.id, leadId, Number(body.count ?? 0));
  return c.json({ ok: true, attempt: row });
});

app.post("/dialer/followup-no-answers", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const leadId = String(body.leadId || "").trim();
  if (!leadId) return c.json({ error: "leadId is required" }, 400);
  const row = body.inc
    ? incrementFollowupNoAnswer(user.id, leadId)
    : setFollowupNoAnswerCount(user.id, leadId, Number(body.count ?? 0));
  return c.json({ ok: true, followupNoAnswer: row });
});

app.post("/dialer/calls-today", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const mode = body.mode === "replace" ? "replace" : "union";
  const incoming = Array.isArray(body.members) ? body.members : [];
  const members = incoming.map((m: { leadId?: string; id?: string; addedAt?: string; source?: string }) => ({
    leadId: String(m.leadId || m.id || "").trim(),
    addedAt: m.addedAt,
    source: m.source,
  }));
  const result = upsertCallsTodayMembers(user.id, members, mode);
  if (body.lastMoveDay) setCallsTodayLastMoveDay(user.id, String(body.lastMoveDay));
  if (body.removeLeadId) removeCallsTodayMember(user.id, String(body.removeLeadId).trim());
  return c.json({ ok: true, callsToday: getDialerState(user.id).callsToday });
});

app.post("/dialer/outcomes", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  if (!String(body.outcome || "").trim()) return c.json({ error: "outcome is required" }, 400);
  const row = upsertOutcome(user.id, body);
  return c.json({ ok: true, outcome: row });
});

app.post("/dialer/locks", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const leadId = String(body.leadId || "").trim();
  if (!leadId) return c.json({ error: "leadId is required" }, 400);
  const action = String(body.action || "acquire").toLowerCase();
  if (action === "release") {
    releaseLock(user.id, leadId, body.sessionId ? String(body.sessionId) : null);
    return c.json({ ok: true, released: true, locks: getDialerState(user.id).locks });
  }
  const result = acquireLock(user.id, leadId, Number(body.ttlSeconds || 120), {
    source: body.source ? String(body.source) : "dial",
    sessionId: body.sessionId ? String(body.sessionId) : null,
  });
  return c.json({ ok: result.ok, lock: result.lock, conflict: result.conflict || null }, result.ok ? 200 : 409);
});

app.post("/dialer/migrate", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const body = await c.req.json().catch(() => ({}));
  const result = migrateFromOffice(user.id, body);
  return c.json(result);
});

app.get("/leads/:id", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const lead = getLead(c.req.param("id"));
  if (!lead) return c.json({ error: "Lead not found" }, 404);
  const access = leadAccess(user.id, lead);
  if (access === "hidden") return c.json({ error: "Lead not found" }, 404);
  return c.json({ lead: toPublicLead(lead, user.id, access === "full" ? undefined : undefined) });
});

app.post("/leads/:id/claim", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const result = claimLead(c.req.param("id"), user.id);
  if (!result.ok && result.reason === "not_found") return c.json({ error: "Lead not found" }, 404);
  if (!result.ok) {
    return c.json(
      {
        error: result.lead?.claimedByName
          ? `${result.lead.claimedByName} already claimed this lead`
          : "This lead was already claimed",
        lead: result.lead,
      },
      409
    );
  }
  void notifyClaimed(result.lead, user.displayName);
  return c.json({ lead: result.lead });
});


app.post("/leads/:id/no-answer", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const existing = getLead(c.req.param("id"));
  if (existing?.stage === "bid_sent") {
    if (existing.claimed_by !== user.id) return c.json({ error: "This lead is not in your pipeline" }, 403);
    addLeadEvent(existing.id, "no_answer", user.id, body.note?.trim() || "Didn't answer");
    return c.json({
      lead: toPublicLead(getLead(existing.id)!, user.id),
      sms: { status: "skipped", detail: "Bid Sent stays in Bid Sent. No text is sent." },
    });
  }
  const result = await markNoAnswer(c.req.param("id"), user.id, body.note);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  // sms is optional for clients; { lead } remains for backward compatibility.
  return c.json({ lead: result.lead, sms: result.sms });
});
app.post("/leads/:id/follow-up", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const parsed = readFollowUpDate(body);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const result = followUpLead(c.req.param("id"), user.id, body.note, parsed.date);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  return c.json({ lead: result });
});

app.post("/followups/run", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const dryRun = c.req.query("dryRun") !== "false";
  const result = await runScheduledFollowUps({ dryRun });
  return c.json(result);
});

// Quo message.received webhook: inbound STOP -> SMS suppression list. Signature-verified (QUO_WEBHOOK_SECRET); no JWT.
app.post("/webhooks/quo", async (c) => {
  const raw = await c.req.text();
  const headers: Record<string, string | undefined> = {};
  for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature", "openphone-signature"]) {
    headers[name] = c.req.header(name);
  }
  const result = handleQuoWebhook(raw, headers);
  return c.json(result.body, result.status as 200);
});

app.get("/automation/status", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  return c.json(automationStatus());
});

// Run one automation job now, in its configured mode (log mode never sends or creates anything).
app.post("/automation/run", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const job = c.req.query("job");
  if (job === "website") return c.json(await runWebsiteLeadsJob());
  if (job === "ic") return c.json(await runIcTextJob());
  if (job === "notion-rows") return c.json({ handled: await processNotionRowsQueue(), ...notionRowsStatus() });
  return c.json({ error: "job must be website, ic or notion-rows" }, 400);
});

app.post("/leads/:id/active", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const result = markActive(c.req.param("id"), user.id, body.note);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  return c.json({ lead: result });
});

app.post("/leads/:id/sold", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const templateRaw = body.template;
  let template: IntakeTemplateId | undefined;
  if (templateRaw != null && String(templateRaw).trim() !== "") {
    if (!isIntakeTemplateId(templateRaw)) {
      return c.json({ error: "Unknown intake template. Use new_build, remodel, retroactive, or addition." }, 400);
    }
    template = templateRaw;
  }
  const leadId = c.req.param("id");

  if (template) {
    const existing = getLead(leadId);
    if (!existing) return c.json({ error: "Lead not found" }, 404);
    if (existing.claimed_by !== user.id) return c.json({ error: "This lead is not in your pipeline" }, 403);
    if (!existing.email?.trim()) {
      return c.json({ error: "Customer email is required to send the intake email" }, 400);
    }
  }

  const result = markSold(leadId, user.id, body.note);
  if ("error" in result) return c.json({ error: result.error }, result.status);

  if (!template) {
    return c.json({ lead: result, email: { status: "skipped", detail: "Intake email skipped" } });
  }

  const email = await sendIntakeEmail({ lead: result, user, templateId: template });
  const eventType = email.status === "sent" ? "email_sent" : email.status === "failed" ? "email_failed" : "email_skipped";
  addLeadEvent(leadId, eventType, user.id, email.detail);
  const latest = getLead(leadId);
  return c.json({ lead: latest ? toPublicLead(latest, user.id) : result, email });
});

app.post("/leads/:id/lost", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const result = markLost(c.req.param("id"), user.id, body.note);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  return c.json({ lead: result });
});

app.post("/leads/:id/bid-sent", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const result = markBidSent(c.req.param("id"), user.id, body.note);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  return c.json({ lead: result });
});

app.post("/leads/:id/proposal", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const result = await requestGrokDraft(c.req.param("id"), user, "proposal");
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json({ ok: true, message: result.message, lead: result.lead });
});

app.post("/leads/:id/invoice", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const result = await requestGrokDraft(c.req.param("id"), user, "invoice");
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json({ ok: true, message: result.message, lead: result.lead });
});

app.post("/leads/:id/bad-phone", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const row = getLead(c.req.param("id"));
  if (!row) return c.json({ error: "Lead not found" }, 404);
  if (leadAccess(user.id, row) !== "full") return c.json({ error: "Lead not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const result = markLeadPhoneBad(c.req.param("id"), user.id, String(body.phone || ""), body.note ? String(body.note) : null);
  if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
  return c.json(result);
});
app.post("/leads/bad-phones/:phoneId/restore", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const stored = getStoredPhone(c.req.param("phoneId"));
  if (!stored) return c.json({ error: "That bad number was not found" }, 404);
  const row = getLead(stored.lead_id);
  if (!row) return c.json({ error: "Lead not found" }, 404);
  if (leadAccess(user.id, row) !== "full" && !isActiveAdmin(user.id)) return c.json({ error: "Lead not found" }, 404);
  const result = restoreBadPhone(stored.id, user.id);
  if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
  return c.json(result);
});
app.post("/leads/:id/notes", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const note = String(body.note || "").trim();
  if (!note) return c.json({ error: "Note is required" }, 400);
  const result = addNote(c.req.param("id"), user.id, note);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  return c.json({ lead: result });
});

app.post("/import/json", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const body = await c.req.json().catch(() => null);
  const leads = normalizeMany(body, "manual-json");
  if (!leads.length) {
    return c.json({ error: "No recognizable leads. Need at least a name and Angi lead id." }, 400);
  }
  const result = await ingestLeads(leads, "import");
  return c.json(result);
});

app.post("/import/csv", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const text = await c.req.text();
  if (!text.trim()) return c.json({ error: "CSV body is empty" }, 400);
  try {
    const records = parse(text, { columns: true, skip_empty_lines: true, trim: true }) as Record<string, string>[];
    const leads = rowsFromCsv(records);
    if (!leads.length) {
      return c.json({ error: "CSV parsed but no rows had a lead id and customer name" }, 400);
    }
    const result = await ingestLeads(leads, "import");
    return c.json(result);
  } catch (err) {
    return c.json({ error: `CSV parse failed: ${err instanceof Error ? err.message : String(err)}` }, 400);
  }
});

registerLeadExport(app);
registerMetaLeadRoutes(app);

app.post("/webhooks/angi", async (c) => {
  const expected = getAngiConfig().webhookKey;
  if (!expected) {
    return c.json(
      { error: "Set ANGI_WEBHOOK_KEY in server/.env or save a webhook key in Settings to enable the Angi CRM webhook." },
      501
    );
  }
  const provided = c.req.header("x-api-key") || c.req.header("authorization")?.replace(/^Bearer /i, "");
  if (provided !== expected) return c.json({ error: "Invalid webhook key" }, 401);
  const body = await c.req.json().catch(() => null);
  const leads = normalizeMany(body, "angi-webhook");
  if (!leads.length) return c.json({ error: "Unrecognized Angi payload" }, 400);
  const result = await ingestLeads(leads, "import", { bulkNotify: false });
  return c.json(result);
});

function keyMatches(provided: string | undefined, expected: string): boolean {
  const a = Buffer.from(provided || "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Website form leads -> New Leads by Website. Fed by a routine that reads the
 * "New Apex Drafting lead:" emails. Auth: x-api-key (or Bearer) = WEBSITE_LEAD_INGEST_KEY, or an admin login.
 * Body: one email { text, subject?, from?, messageId?, receivedAt? } or { emails: [ ... ] }. Idempotent.
 */
app.post("/webhooks/website-lead", async (c) => {
  const expected = process.env.WEBSITE_LEAD_INGEST_KEY?.trim();
  const provided = c.req.header("x-api-key") || c.req.header("authorization")?.replace(/^Bearer /i, "");
  let ok = Boolean(expected && keyMatches(provided?.trim(), expected));
  if (!ok) {
    const user = currentUser(c);
    ok = Boolean(user && !denyAdmin(user.id));
  }
  if (!ok) return c.json({ error: expected ? "Invalid key" : "Set WEBSITE_LEAD_INGEST_KEY to enable this webhook" }, 401);
  if (!websiteDialerEnabled()) return c.json({ error: "WEBSITE_LEADS_DIALER is off" }, 503);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return c.json({ error: "JSON body required" }, 400);
  const list = (Array.isArray(body.emails) ? body.emails : [body]) as Array<Record<string, unknown>>;
  if (list.length > 100) return c.json({ error: "At most 100 emails per call" }, 400);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  const results = list.map((e) => {
    const text = str(e.text) || str(e.body);
    if (!text) return { status: "not_a_lead" as const, detail: "text is required" };
    try {
      return ingestWebsiteLeadEmail({
        text,
        subject: str(e.subject),
        from: str(e.from),
        messageKey: str(e.messageId) || str(e.id),
        receivedAt: str(e.receivedAt) || str(e.date),
        via: "webhook",
      });
    } catch (err) {
      return { status: "error" as const, detail: err instanceof Error ? err.message : String(err) };
    }
  });
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return c.json({ ok: true, counts, results });
});

/**
 * Thumbtack self-serve webhook (NegotiationCreatedV4 and friends). Thumbtack does not sign requests, so auth is
 * HTTP Basic (any username, password = THUMBTACK_WEBHOOK_SECRET) or the X-Apex-Webhook-Key header.
 * Always answers 2xx quickly (Thumbtack waits 5s and retries 5xx), including for ignored, test and unknown events;
 * 401 only for bad auth.
 */
app.post("/webhooks/thumbtack-lead", async (c) => {
  if (!thumbtackAuthOk({ authorization: c.req.header("authorization"), key: c.req.header("x-apex-webhook-key") })) {
    return c.json({ error: "Unauthorized" }, 401, { "WWW-Authenticate": 'Basic realm="apex-thumbtack"' });
  }
  const body = await c.req.json().catch(() => null);
  const events = Array.isArray(body) ? body.slice(0, 50) : [body];
  const results = events.map((e) => ingestThumbtackEvent(e));
  const first = results[0] ?? { status: "unknown_shape" };
  return c.json({ ok: true, status: first.status, results: results.length > 1 ? results : undefined });
});

app.post("/sync/angi", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const result = await syncFromAngi();
  return c.json(result, result.ok ? 200 : 422);
});

app.post("/sync/angi/connect", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const body = await c.req.json().catch(() => ({}));
  let webhookKey = body.webhookKey === undefined ? undefined : body.webhookKey;
  if (webhookKey === "generate") webhookKey = randomBytes(24).toString("hex");
  saveAngiSettings({
    sessionCookie: body.sessionCookie,
    email: body.email,
    password: body.password,
    leadsApiUrl: body.leadsApiUrl,
    webhookKey,
  });
  restartAngiPoller();
  const pollNow = body.pollNow !== false;
  const sync = pollNow ? await syncFromAngi() : null;
  return c.json({
    ok: true,
    message: pollNow
      ? sync?.message
      : "Angi credentials saved. Poller is running; tap Poll Angi now to verify.",
    webhookKey: webhookKey === undefined ? undefined : getAngiConfig().webhookKey || null,
    status: angiStatus(),
    sync,
  });
});

app.post("/sync/angi/disconnect", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  clearAngiSettings();
  restartAngiPoller();
  return c.json({
    ok: true,
    message: "Cleared Angi settings stored in the app. Values set in server/.env are unchanged.",
    status: angiStatus(),
  });
});

app.post("/sync/simulate", async (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  const result = await ingestLeads([buildDemoLead()], "simulate");
  return c.json(result);
});

app.get("/sync/status", (c) => {
  const user = currentUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const blocked = denyAdmin(user.id);
  if (blocked) return c.json({ error: blocked.error }, blocked.status === 401 ? 401 : 403);
  return c.json(angiStatus());
});

registerRevamp(app);

app.get("/events", (c) => {
  const token = c.req.query("token") || readBearer(c.req.header("authorization"));
  const payload = token ? verifyToken(token) : null;
  if (!payload) return c.json({ error: "Unauthorized" }, 401);

  return streamSSE(c, async (stream) => {
    let alive = true;
    const send = async (data: unknown) => {
      if (!alive) return;
      await stream.writeSSE({ data: JSON.stringify(data) });
    };
    await send({ type: "hello", revision: getSyncRevision() });
    const unsubscribe = subscribe(async (event) => {
      await send({ ...event, revision: getSyncRevision() });
    });
    const ping = setInterval(() => {
      void send({ type: "ping", revision: getSyncRevision() });
    }, 15000);
    stream.onAbort(() => {
      alive = false;
      unsubscribe();
      clearInterval(ping);
    });
    while (alive) {
      await stream.sleep(30000);
    }
  });
});

const apiPort = Number(process.env.PORT || 43121);
const expoWebPort = Number(process.env.EXPO_WEB_PORT || 43122);
const listenHost = process.env.HOST || "0.0.0.0";
const proxyEnabled =
  process.env.PROXY_EXPO_WEB !== undefined
    ? process.env.PROXY_EXPO_WEB !== "0"
    : process.env.NODE_ENV !== "production";

const listener = getRequestListener(app.fetch);
const proxy = httpProxy.createProxyServer({
  target: `http://localhost:${expoWebPort}`,
  ws: true,
  xfwd: true,
});

proxy.on("error", (err, _req, res) => {
  if (res && "writeHead" in res) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: "Expo web is not running yet. Start it with npm run dev:app, or open /api/health.",
        detail: err.message,
      })
    );
  }
});

const pagesDir = process.env.WEB_PAGES || fileURLToPath(new URL("../web/", import.meta.url));
const publicPages: Record<string, string> = {
  "/privacy": "privacy.html",
  "/privacy/": "privacy.html",
  "/account/delete": "account-delete.html",
  "/account/delete/": "account-delete.html",
  "/admin": "admin.html",
  "/admin/": "admin.html",
};

const server = createServer((req, res) => {
  const url = req.url || "/";
  const pathOnly = url.split("?")[0] || "/";
  if (pathOnly === "/dialer" || pathOnly === "/dialer/") {
    try {
      const html = readFileSync(join(pagesDir, "dialer", "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Dialer page is missing");
    }
    return;
  }
  if (pathOnly.startsWith("/dialer/")) {
    const name = pathOnly.slice("/dialer/".length);
    const types: Record<string, string> = {
      "app.js": "text/javascript; charset=utf-8",
      "styles.css": "text/css; charset=utf-8",
      "dial_helpers.js": "text/javascript; charset=utf-8",
      "icon.svg": "image/svg+xml",
      "call-script.html": "text/html; charset=utf-8",
    };
    if (!types[name] || name.includes("..")) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }
    try {
      const body = readFileSync(join(pagesDir, "dialer", name));
      res.writeHead(200, { "content-type": types[name], "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
    }
    return;
  }
  if (pathOnly === "/download/android" || pathOnly === "/download/android/") {
    const token = new URL(url, "http://localhost").searchParams.get("t") || "";
    const html = androidDownloadHtml(token);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
    return;
  }
  const page = publicPages[pathOnly];
  if (page) {
    try {
      const html = readFileSync(join(pagesDir, page));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Missing page");
    }
    return;
  }
  if (url.startsWith("/api") || url.startsWith("/health")) {
    if (url === "/health") req.url = "/api/health";
    void listener(req, res);
    return;
  }
  if (!proxyEnabled) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
    return;
  }
  proxy.web(req, res);
});

server.on("upgrade", (req, socket, head) => {
  if ((req.url || "").startsWith("/api")) {
    socket.destroy();
    return;
  }
  proxy.ws(req, socket, head);
});

export { app };

if (process.env.APEX_SKIP_LISTEN !== "1") {
  server.listen(apiPort, listenHost, () => {
    console.log(`APEX Drafting API on http://${listenHost}:${apiPort}`);
    if (proxyEnabled) {
      console.log(`Web preview (proxied Expo) http://127.0.0.1:${apiPort}`);
    }
    try {
      assertProductionJwtSecret();
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
    startAngiPoller();
    startFollowUpScheduler();
    startCallsTodayScheduler();
    startSalesRepSync();
    startAutomationJobs();
    startThumbtackReplySweep();
  });
}
