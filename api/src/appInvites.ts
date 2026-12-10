import { createHash, randomBytes, randomUUID } from "node:crypto";
import { currentInviteCode } from "./backfill.ts";
import { db, getSetting, nowIso, setSetting } from "./db.ts";
import { findUserById } from "./auth.ts";
import { quoMockEnabled } from "./quoLookup.ts";
import { fromNumberForUser, normalizePhone, sendQuoSms } from "./quo.ts";
import { getTemplate } from "./templates.ts";

export type AppInviteRow = {
  id: string;
  name: string;
  phone: string;
  phone_type: "android" | "iphone";
  token_hash: string;
  status: string;
  detail: string | null;
  link: string;
  message: string | null;
  created_by: string | null;
  created_at: string;
  sent_at: string | null;
  expires_at: string;
};

const hits = new Map<string, number[]>();

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function rateMax(): number {
  const n = Number(process.env.APP_INVITE_RATE_MAX || 8);
  return Number.isFinite(n) && n > 0 ? n : 8;
}

export function resetAppInviteRateLimits(): void {
  hits.clear();
}

export function appInviteLimited(adminId: string): boolean {
  const now = Date.now();
  const recent = (hits.get(adminId) || []).filter((t) => now - t < 60 * 60 * 1000);
  hits.set(adminId, recent);
  return recent.length >= rateMax();
}

function markInviteSent(adminId: string): void {
  const recent = hits.get(adminId) || [];
  recent.push(Date.now());
  hits.set(adminId, recent);
}

export function publicAppBase(): string {
  return (process.env.PUBLIC_APP_URL || `http://127.0.0.1:${process.env.PORT || 43121}`).replace(/\/$/, "");
}

export function androidApkUrl(): string {
  return getSetting("android_apk_url") || process.env.ANDROID_APK_URL || "";
}

export function androidApkVersion(): string {
  return getSetting("android_apk_version") || process.env.ANDROID_APK_VERSION || "";
}

export function testFlightUrl(): string {
  return getSetting("testflight_url") || process.env.TESTFLIGHT_URL || "";
}

export function saveAppDistributionConfig(input: {
  androidApkUrl?: string;
  androidApkVersion?: string;
  testflightUrl?: string;
}): void {
  if (input.androidApkUrl !== undefined) setSetting("android_apk_url", input.androidApkUrl.trim());
  if (input.androidApkVersion !== undefined) setSetting("android_apk_version", input.androidApkVersion.trim());
  if (input.testflightUrl !== undefined) setSetting("testflight_url", input.testflightUrl.trim());
}

export type InviteLinkKind = "android" | "testflight" | "web_dialer";

/** iPhone link: the saved TestFlight link if there is one, otherwise the web dialer, which runs in Safari. */
export function iphoneInviteLink(): { link: string; kind: InviteLinkKind } {
  const tf = testFlightUrl();
  if (tf) return { link: tf, kind: "testflight" };
  return { link: `${publicAppBase()}/dialer`, kind: "web_dialer" };
}

const WEB_DIALER_IPHONE_BODY =
  "Hi {name}, here's the APEX dialer for your iPhone: {link} Open it in Safari and sign in with your Apex login. To keep it like an app, tap Share, then Add to Home Screen.";

function renderInvite(name: string, link: string, code: string, kind: InviteLinkKind = "android"): string {
  const dialer = `${publicAppBase()}/dialer`;
  if (kind === "web_dialer") {
    return WEB_DIALER_IPHONE_BODY.replaceAll("{name}", name.trim() || "there").replaceAll("{link}", link);
  }
  return getTemplate("app_invite")
    .replaceAll("{name}", name.trim() || "there")
    .replaceAll("{link}", link)
    .replaceAll("{code}", code)
    .replaceAll("{dialer_link}", dialer);
}

function freshToken(): { raw: string; hash: string; expiresAt: string } {
  const raw = randomBytes(24).toString("hex");
  const expires = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  return { raw, hash: hashToken(raw), expiresAt: expires };
}

async function deliver(adminId: string, phone: string, message: string): Promise<{ status: string; detail: string }> {
  if (quoMockEnabled()) {
    return { status: "logged", detail: "Quo mocked. Nothing was sent." };
  }
  const apiKey = process.env.QUO_API_KEY?.trim();
  if (!apiKey) {
    return { status: "logged", detail: "QUO_API_KEY is not set. Nothing was sent." };
  }
  const from = fromNumberForUser(adminId);
  if (!from) {
    return { status: "failed", detail: "This admin has no Quo line. Nothing was sent." };
  }
  const result = await sendQuoSms({ from, to: phone, content: message });
  if (!result.ok) return { status: "failed", detail: result.detail };
  return { status: "sent", detail: `Text sent from ${from}` };
}

export async function createAppInvite(input: {
  adminId: string;
  name: string;
  phone: string;
  phoneType: string;
}): Promise<{ ok: true; invite: AppInviteRow; link: string; linkKind: InviteLinkKind } | { ok: false; error: string; status: number }> {
  const name = input.name.trim();
  if (name.length < 2) return { ok: false, error: "Enter the employee's name", status: 400 };
  const phoneType = input.phoneType === "iphone" ? "iphone" : input.phoneType === "android" ? "android" : "";
  if (!phoneType) return { ok: false, error: "Pick Android or iPhone", status: 400 };
  const phone = normalizePhone(input.phone);
  if (!phone) return { ok: false, error: "Enter a real cell number", status: 400 };
  if (appInviteLimited(input.adminId)) {
    return { ok: false, error: "Too many app invites from this account. Try again in an hour.", status: 429 };
  }
  const admin = findUserById(input.adminId);
  if (!admin || admin.role !== "admin") return { ok: false, error: "Admin only", status: 403 };

  const token = freshToken();
  const code = currentInviteCode();
  const iphone = iphoneInviteLink();
  const link = phoneType === "android" ? `${publicAppBase()}/download/android?t=${token.raw}` : iphone.link;
  const kind: InviteLinkKind = phoneType === "android" ? "android" : iphone.kind;
  const message = renderInvite(name, link, code, kind);
  const delivery = await deliver(input.adminId, phone, message);
  markInviteSent(input.adminId);
  const id = randomUUID();
  const ts = nowIso();
  db.prepare(
    `INSERT INTO app_invites (
      id, name, phone, phone_type, token_hash, status, detail, link, message, created_by, created_at, sent_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, name, phone, phoneType, token.hash, delivery.status, delivery.detail, link, message, input.adminId, ts, ts, token.expiresAt);
  const invite = db.prepare("SELECT * FROM app_invites WHERE id = ?").get(id) as AppInviteRow;
  return { ok: true, invite, link, linkKind: kind };
}

export async function resendAppInvite(
  id: string,
  adminId: string
): Promise<{ ok: true; invite: AppInviteRow; link: string; linkKind: InviteLinkKind } | { ok: false; error: string; status: number }> {
  const existing = db.prepare("SELECT * FROM app_invites WHERE id = ?").get(id) as AppInviteRow | undefined;
  if (!existing) return { ok: false, error: "Invite not found", status: 404 };
  if (appInviteLimited(adminId)) {
    return { ok: false, error: "Too many app invites from this account. Try again in an hour.", status: 429 };
  }
  const token = freshToken();
  const code = currentInviteCode();
  const iphone = iphoneInviteLink();
  const link =
    existing.phone_type === "android"
      ? `${publicAppBase()}/download/android?t=${token.raw}`
      : iphone.link;
  const kind: InviteLinkKind = existing.phone_type === "android" ? "android" : iphone.kind;
  const message = renderInvite(existing.name, link, code, kind);
  const delivery = await deliver(adminId, existing.phone, message);
  markInviteSent(adminId);
  const ts = nowIso();
  db.prepare(
    `UPDATE app_invites SET token_hash = ?, status = ?, detail = ?, link = ?, message = ?, sent_at = ?, expires_at = ? WHERE id = ?`
  ).run(token.hash, delivery.status, delivery.detail, link, message, ts, token.expiresAt, id);
  const invite = db.prepare("SELECT * FROM app_invites WHERE id = ?").get(id) as AppInviteRow;
  return { ok: true, invite, link, linkKind: kind };
}

export function listAppInvites(): AppInviteRow[] {
  return db.prepare("SELECT * FROM app_invites ORDER BY created_at DESC LIMIT 100").all() as AppInviteRow[];
}

export function androidDownload(token: string): { ok: true; name: string; version: string; apkUrl: string } | { ok: false; error: string } {
  const raw = token.trim();
  if (!raw) return { ok: false, error: "This download link is missing its code." };
  const row = db.prepare("SELECT * FROM app_invites WHERE token_hash = ? AND phone_type = 'android'").get(hashToken(raw)) as
    | AppInviteRow
    | undefined;
  if (!row) return { ok: false, error: "This download link is not valid." };
  if (row.expires_at < new Date().toISOString()) return { ok: false, error: "This download link has expired. Ask an admin to resend it." };
  return { ok: true, name: row.name, version: androidApkVersion(), apkUrl: androidApkUrl() };
}

export function androidDownloadHtml(token: string): string {
  const result = androidDownload(token);
  const title = result.ok ? `APEX Leads for ${result.name}` : "APEX Leads download";
  const body = result.ok
    ? `<p>Hi ${escapeHtml(result.name)}. This is the private Android build of APEX Leads${result.version ? ` (${escapeHtml(result.version)})` : ""}.</p>
       ${result.apkUrl ? `<p><a class="btn" href="${escapeHtml(result.apkUrl)}">Download the APK</a></p>` : `<p class="warn">The APK file is not uploaded yet. An admin sets ANDROID_APK_URL after the EAS build.</p>`}
       <h2>Samsung: allow install from unknown sources</h2>
       <ol>
         <li>Tap the download, then Open.</li>
         <li>If Android blocks it, open Settings → Security and privacy → Install unknown apps (on some Samsungs: Settings → Biometrics and security → Install unknown apps).</li>
         <li>Allow your browser or Files.</li>
         <li>Open the APK again and tap Install. The icon is APEX Drafting, the same app id <code>com.apexdrafting.leads</code>.</li>
       </ol>`
    : `<p class="warn">${escapeHtml(result.error)}</p>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
    <title>${title}</title>
    <style>body{font-family:"Avenir Next",sans-serif;background:#0e1c2f;color:#f4f1ea;margin:0}main{max-width:560px;margin:32px auto;background:#f4f1ea;color:#142033;padding:24px;border-radius:16px}a.btn{display:inline-block;background:#102033;color:#fff;padding:12px 16px;border-radius:10px;text-decoration:none;font-weight:700}.warn{background:#f6e1d2;padding:10px;border-radius:8px}code{font-size:13px}</style>
    </head><body><main><p>APEX DRAFTING</p><h1>${title}</h1>${body}<p>There is no Play Store listing. iPhones use TestFlight instead of this page.</p></main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] || ch);
}
