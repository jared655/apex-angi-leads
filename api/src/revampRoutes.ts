import type { Hono } from "hono";
import {
  ADMIN_LOGIN_IDENTIFIER,
  assertInvite,
  createEmployeeAccount,
  deleteOwnAccount,
  findUserById,
  loginIsLimited,
  loginRateClear,
  loginRateFail,
  readOnboardingToken,
  signOnboardingToken,
  signToken,
  toPublicUser,
  verifyAdminPassword,
  verifyLogin,
  verifyToken,
} from "./auth.ts";
import { adminOnly, leadAccess } from "./access.ts";
import {
  adminOverview,
  adminSaveTemplate,
  adminSetInvite,
  adminSetPassword,
  adminSetRole,
  adminSetStatus,
  commitCsv,
  listAllLeads,
  previewCsv,
  reassignLead,
  setLeadDetails,
} from "./adminApi.ts";
import {
  androidApkUrl,
  androidApkVersion,
  createAppInvite,
  listAppInvites,
  resendAppInvite,
  saveAppDistributionConfig,
  testFlightUrl,
} from "./appInvites.ts";
import { getSetting } from "./db.ts";
import {
  dialerLists,
  webDialerBadPhone,
  webDialerRestoreBadPhone,
  webDialerCall,
  webDialerConfirmDial,
  webDialerSkip,
  webDialerClaim,
  webDialerClaimUploaded,
  webDialerLead,
  webDialerRunning,
  webDialerSelect,
  webDialerSnapshot,
  webDialerStatus,
} from "./webDialer.ts";
import { onboardingEnabled } from "./flags.ts";
import { getLead, toPublicLead } from "./leads.ts";
import { listBadPhoneRecords } from "./phones.ts";
import { notifyUploadedClaim } from "./push.ts";
import { applyCallOutcome } from "./outcomes.ts";
import { lookupQuoLine, quoProxyList } from "./quoLookup.ts";
import type { UserStatus } from "./types.ts";

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const [type, token] = header.split(" ");
  if (type?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

function userFrom(c: { req: { header: (name: string) => string | undefined } }) {
  const token = bearer(c.req.header("authorization"));
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload) return null;
  const user = findUserById(payload.sub);
  if (!user || user.status === "disabled" || user.status === "pending") return null;
  return user;
}

export function registerRevamp(app: Hono): void {
  app.get("/auth/config", (c) => {
    return c.json({
      onboarding: onboardingEnabled(),
      loginWith: "Quo number, name, or email",
    });
  });

  app.post("/auth/onboarding/start", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const name = String(body.name || "").trim();
    const quoNumber = String(body.quoNumber || body.phone || "").trim();
    const invite = assertInvite(String(body.inviteCode || ""));
    if (!invite.ok) return c.json({ error: invite.error }, invite.status);
    if (name.length < 2) return c.json({ error: "Enter your name" }, 400);
    const line = await lookupQuoLine(quoNumber);
    if ("error" in line) return c.json({ error: line.error }, 400);
    const token = signOnboardingToken({
      name,
      quoNumber: line.quoNumber,
      phoneNumberId: line.phoneNumberId,
      quoUserId: line.quoUserId,
    });
    return c.json({
      onboardingToken: token,
      quoNumber: line.quoNumber,
      phoneNumberId: line.phoneNumberId,
    });
  });

  app.post("/auth/onboarding/finish", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const profile = readOnboardingToken(String(body.onboardingToken || ""));
    if (!profile) return c.json({ error: "Onboarding session expired. Start again." }, 401);
    const created = createEmployeeAccount(profile, String(body.password || ""));
    if (!created.ok) return c.json({ error: created.error }, created.status);
    if (created.pending) {
      return c.json({
        pending: true,
        user: toPublicUser(created.user),
        message: "Account created. An admin needs to approve it before you can sign in.",
      });
    }
    return c.json({ token: signToken(created.user), user: toPublicUser(created.user, { includeLine: true }) });
  });

  app.post("/auth/refresh", (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ token: signToken(user), user: toPublicUser(user, { includeLine: true }) });
  });

  app.post("/auth/account/delete", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = deleteOwnAccount(user.id, String(body.password || ""));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ ok: true, message: "Account deactivated. An admin can reassign your leads." });
  });

  app.post("/account/delete", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { verifyLogin } = await import("./auth.ts");
    const identifier = String(body.identifier || body.email || "").trim();
    const password = String(body.password || "");
    const ip = c.req.header("x-forwarded-for") || "local";
    const login = verifyLogin(identifier, password);
    if (!login.ok) return c.json({ error: login.error }, login.status);
    const result = deleteOwnAccount(login.user.id, password);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    loginRateClear(identifier, ip);
    return c.json({ ok: true, message: "Account deactivated." });
  });

  app.post("/leads/:id/call-outcome", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = await applyCallOutcome(c.req.param("id"), user.id, body);
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.get("/leads/:id/messages", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const lead = getLead(c.req.param("id"));
    if (!lead) return c.json({ error: "Lead not found" }, 404);
    const access = leadAccess(user.id, lead);
    if (access === "hidden") return c.json({ error: "Lead not found" }, 404);
    if (access !== "full") return c.json({ messages: [], skipped: "Claim this lead to see texts" });
    const line = user.quo_phone_number_id || "";
    const result = await quoProxyList("messages", line, lead.phone);
    return c.json(result);
  });

  app.get("/quo/messages", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const result = await quoProxyList("messages", user.quo_phone_number_id || "", c.req.query("participant") || null);
    return c.json(result);
  });

  app.get("/quo/calls", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const result = await quoProxyList("calls", user.quo_phone_number_id || "", c.req.query("participant") || null);
    return c.json(result);
  });

  app.post("/admin/login", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const password = String(body.password || "");
    const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    const identifier = ADMIN_LOGIN_IDENTIFIER;
    if (loginIsLimited(identifier, ip)) {
      return c.json({ error: "Too many login attempts. Try again in a few minutes." }, 429);
    }
    const result = verifyAdminPassword(password);
    if (!result.ok) {
      if (result.status === 401) loginRateFail(identifier, ip);
      if (result.status === 400) return c.json({ error: result.error }, 400);
      if (result.status === 403) return c.json({ error: result.error }, 403);
      if (result.status === 503) return c.json({ error: result.error }, 503);
      if (result.status === 500) return c.json({ error: result.error }, 500);
      return c.json({ error: result.error }, 401);
    }
    loginRateClear(identifier, ip);
    return c.json({ token: signToken(result.user), user: toPublicUser(result.user, { includeLine: true }) });
  });

  app.get("/admin/overview", (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    return c.json(adminOverview());
  });

  app.get("/admin/leads", (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    return c.json({ leads: listAllLeads(), badPhones: listBadPhoneRecords(user!.id, true) });
  });

  app.post("/admin/leads/details", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.map((id: unknown) => String(id)) : [];
    if (!ids.length) return c.json({ error: "Select at least one lead" }, 400);
    const details: { leadType?: string | null; notes?: string | null } = {};
    if (Object.prototype.hasOwnProperty.call(body, "leadType")) details.leadType = body.leadType;
    if (Object.prototype.hasOwnProperty.call(body, "notes")) details.notes = body.notes;
    if (!Object.keys(details).length) return c.json({ error: "Enter a lead type or notes" }, 400);
    return c.json(setLeadDetails(ids, details));
  });

  app.post("/admin/leads/:id/reassign", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const to = body.userId ? String(body.userId) : null;
    const result = reassignLead(c.req.param("id"), to, user!.id);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    const lead = getLead(c.req.param("id"));
    return c.json({ ok: true, lead: lead ? toPublicLead(lead, user!.id, { full: true }) : null });
  });

  app.post("/admin/users/:id/status", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const status = String(body.status || "") as UserStatus;
    if (status !== "active" && status !== "disabled" && status !== "pending") {
      return c.json({ error: "status must be active, pending, or disabled" }, 400);
    }
    const updated = adminSetStatus(c.req.param("id"), status);
    if (!updated) return c.json({ error: "User not found" }, 404);
    return c.json({ user: toPublicUser(updated, { includeLine: true }) });
  });

  app.post("/admin/users/:id/role", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const role = body.role === "admin" ? "admin" : body.role === "rep" ? "rep" : null;
    if (!role) return c.json({ error: "role must be admin or rep" }, 400);
    const updated = adminSetRole(c.req.param("id"), role);
    if (!updated) return c.json({ error: "User not found" }, 404);
    return c.json({ user: toPublicUser(updated, { includeLine: true }) });
  });

  app.post("/admin/users/:id/password", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const ok = adminSetPassword(c.req.param("id"), String(body.password || ""));
    if (!ok) return c.json({ error: "Password must be at least 8 characters and the user must exist" }, 400);
    return c.json({ ok: true });
  });

  app.post("/admin/invite-code", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    try {
      adminSetInvite(String(body.code || ""), user!.id);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Could not update invite code" }, 400);
    }
    return c.json({ ok: true, updatedAt: getSetting("invite_code_updated_at") });
  });

  app.get("/admin/templates", (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    return c.json({ templates: adminOverview().templates });
  });

  app.put("/admin/templates/:key", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    try {
      adminSaveTemplate(c.req.param("key"), String(body.body || ""), user!.id);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Could not save template" }, 400);
    }
    return c.json({ ok: true });
  });

  app.get("/admin/app-invites", (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    return c.json({
      invites: listAppInvites(),
      androidApkUrl: androidApkUrl(),
      androidApkVersion: androidApkVersion(),
      testflightUrl: testFlightUrl(),
    });
  });

  app.put("/admin/app-distribution", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    saveAppDistributionConfig({
      androidApkUrl: body.androidApkUrl != null ? String(body.androidApkUrl) : undefined,
      androidApkVersion: body.androidApkVersion != null ? String(body.androidApkVersion) : undefined,
      testflightUrl: body.testflightUrl != null ? String(body.testflightUrl) : undefined,
    });
    return c.json({ ok: true, androidApkUrl: androidApkUrl(), androidApkVersion: androidApkVersion(), testflightUrl: testFlightUrl() });
  });

  app.post("/admin/app-invites", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const result = await createAppInvite({
      adminId: user!.id,
      name: String(body.name || ""),
      phone: String(body.phone || ""),
      phoneType: String(body.phoneType || ""),
    });
    if (!result.ok) {
      const status = result.status;
      if (status === 400) return c.json({ error: result.error }, 400);
      if (status === 429) return c.json({ error: result.error }, 429);
      return c.json({ error: result.error }, 403);
    }
    return c.json({ invite: result.invite, link: result.link, linkKind: result.linkKind });
  });

  app.post("/admin/app-invites/:id/resend", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const result = await resendAppInvite(c.req.param("id"), user!.id);
    if (!result.ok) {
      const status = result.status;
      if (status === 404) return c.json({ error: result.error }, 404);
      if (status === 400) return c.json({ error: result.error }, 400);
      if (status === 429) return c.json({ error: result.error }, 429);
      return c.json({ error: result.error }, 403);
    }
    return c.json({ invite: result.invite, link: result.link, linkKind: result.linkKind });
  });

  app.get("/web-dialer/employee-auth", (c) => {
    const user = userFrom(c);
    return c.json({ required: true, loggedIn: Boolean(user), user: user ? { id: user.id, name: user.display_name } : null });
  });

  app.post("/web-dialer/employee-login", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const identifier = String(body.identifier || "").trim();
    const password = String(body.password || "");
    const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    if (loginIsLimited(identifier, ip)) return c.json({ error: "Too many login attempts. Try again in a few minutes." }, 429);
    const result = verifyLogin(identifier, password);
    if (!result.ok) {
      if (result.status === 401) loginRateFail(identifier, ip);
      return c.json({ error: result.error }, result.status === 403 ? 403 : 401);
    }
    loginRateClear(identifier, ip);
    return c.json({ token: signToken(result.user), user: { id: result.user.id, name: result.user.display_name } });
  });

  app.post("/web-dialer/employee-onboarding", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (body.step === "finish") {
      const profile = readOnboardingToken(String(body.onboardingToken || ""));
      if (!profile) return c.json({ error: "Onboarding session expired. Start again." }, 401);
      const created = createEmployeeAccount(profile, String(body.password || ""));
      if (!created.ok) return c.json({ error: created.error }, created.status === 400 ? 400 : 403);
      if (created.pending) return c.json({ pending: true, message: "Waiting for an admin to approve this account." });
      return c.json({ token: signToken(created.user), user: { id: created.user.id, name: created.user.display_name } });
    }
    const invite = assertInvite(String(body.inviteCode || ""));
    if (!invite.ok) return c.json({ error: invite.error }, invite.status === 401 ? 401 : 403);
    const line = await lookupQuoLine(String(body.quoNumber || ""));
    if ("error" in line) return c.json({ error: line.error }, 400);
    return c.json({
      onboardingToken: signOnboardingToken({
        name: String(body.name || ""),
        quoNumber: line.quoNumber,
        phoneNumberId: line.phoneNumberId,
        quoUserId: line.quoUserId,
      }),
    });
  });

  app.get("/web-dialer/state", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await webDialerSnapshot(user.id));
  });

  app.post("/web-dialer/refresh", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ state: await webDialerSnapshot(user.id) });
  });

  app.post("/web-dialer/dial-list", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    return c.json(await webDialerSelect(user.id, "", String(body.list || "no_answer")));
  });

  app.post("/web-dialer/select", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    return c.json(await webDialerSelect(user.id, String(body.leadId || "")));
  });

  app.post("/web-dialer/claim", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = await webDialerClaim(user.id, String(body.leadId || ""));
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.post("/web-dialer/claim-uploaded", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const count = body.count === undefined ? 20 : Number(body.count);
    const snap = await webDialerClaimUploaded(user.id, count);
    const claimed = snap.claimResult?.claimed || 0;
    if (claimed > 0) void notifyUploadedClaim(claimed, user.display_name, user.id);
    return c.json(snap);
  });

  app.post("/web-dialer/bad-phone", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = await webDialerBadPhone(user.id, String(body.leadId || ""), String(body.phone || ""));
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.post("/web-dialer/bad-phone/restore", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = await webDialerRestoreBadPhone(user.id, String(body.phoneId || ""));
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.post("/web-dialer/call-one", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = await webDialerCall(user.id, String(body.leadId || ""));
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.post("/web-dialer/set-status", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const result = await webDialerStatus(user.id, body);
    if ("error" in result) return c.json({ error: result.error }, result.status === 409 ? 409 : 400);
    return c.json(result);
  });

  app.post("/web-dialer/confirm-dial", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await webDialerConfirmDial(user.id));
  });

  app.post("/web-dialer/start", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    return c.json(await webDialerRunning(user.id, true, body.leadId ? String(body.leadId) : null));
  });

  app.post("/web-dialer/stop", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await webDialerRunning(user.id, false));
  });

  app.post("/web-dialer/skip", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    return c.json(await webDialerSkip(user.id, body.leadId ? String(body.leadId) : null));
  });

  app.post("/web-dialer/skip-status", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    return c.json(await webDialerSkip(user.id, body.leadId ? String(body.leadId) : null));
  });

  app.post("/web-dialer/cancel-countdown", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await webDialerSnapshot(user.id));
  });

  app.get("/web-dialer/search", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const q = (c.req.query("q") || "").toLowerCase();
    const lists = dialerLists(user.id);
    const hits = Object.values(lists)
      .flat()
      .filter((lead) => `${lead.name} ${lead.phone || ""} ${(lead.phones || []).join(" ")} ${lead.state || ""}`.toLowerCase().includes(q))
      .slice(0, 20)
      .map((lead) => {
        const limited = lead.listName === "unclaimed" || lead.listName === "uploaded" || lead.listName === "website" || lead.listName === "thumbtack";
        const labels: Record<string, string> = {
          calls_today: "Calls for Today",
          no_answer: "Didn't Answer",
          follow_ups: "Follow Up",
          active: "Active",
          unclaimed: "New Leads by Angi",
          uploaded: "Uploaded Leads",
          uploaded_no_answer: "Uploaded Didn't Answer",
          website: "New Leads by Website",
          thumbtack: "New Leads by Thumbtack",
          website_no_answer: "Website Didn't Answer",
          bid_sent: "Bid Sent",
          sold: "Sold",
          lost: "Lost",
          bad_phone: "Bad Phone Number",
        };
        return {
          id: lead.leadId || lead.id,
          name: lead.name,
          phone: limited ? null : lead.phone || null,
          address: limited ? null : lead.address || null,
          state: lead.state || null,
          bucket: lead.listName,
          bucketLabel: labels[lead.listName] || lead.listName,
          readOnly: limited || lead.listName === "sold" || lead.listName === "lost",
        };
      });
    return c.json({ leads: hits, results: hits, total: hits.length });
  });

  app.get("/web-dialer/lead/:id", async (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const result = await webDialerLead(user.id, c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.get("/web-dialer/me", (c) => {
    const user = userFrom(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    return c.json({
      user: { id: user.id, name: user.display_name },
      localMode: false,
      quoConfigured: true,
      fromNumber: user.quo_number,
    });
  });

  app.post("/admin/import/preview", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const csv = String(body.csv || "");
    if (!csv.trim()) return c.json({ error: "CSV is empty" }, 400);
    if (csv.length > 2_000_000) return c.json({ error: "CSV is too large" }, 400);
    try {
      return c.json(previewCsv(csv, body.mapping));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Could not read CSV" }, 400);
    }
  });

  app.post("/admin/import/commit", async (c) => {
    const user = userFrom(c);
    const deny = adminOnly(user?.id || null);
    if (deny) return c.json({ error: deny.error }, deny.status === 401 ? 401 : 403);
    const body = await c.req.json().catch(() => ({}));
    const csv = String(body.csv || "");
    if (!csv.trim()) return c.json({ error: "CSV is empty" }, 400);
    try {
      return c.json(commitCsv(csv, body.mapping, { leadType: body.leadType, notes: body.notes }));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Import failed" }, 400);
    }
  });
}
