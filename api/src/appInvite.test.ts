import { createAppInvite, androidDownload, resetAppInviteRateLimits, resendAppInvite } from "./appInvites.ts";
import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";

seedUsers();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) fail(message);
}

const saved: Record<string, string | undefined> = {
  QUO_MOCK: process.env.QUO_MOCK,
  QUO_API_KEY: process.env.QUO_API_KEY,
  NODE_ENV: process.env.NODE_ENV,
  TESTFLIGHT_URL: process.env.TESTFLIGHT_URL,
  PUBLIC_APP_URL: process.env.PUBLIC_APP_URL,
  APP_INVITE_RATE_MAX: process.env.APP_INVITE_RATE_MAX,
};

try {
  process.env.NODE_ENV = "development";
  process.env.QUO_MOCK = "1";
  delete process.env.QUO_API_KEY;
  process.env.TESTFLIGHT_URL = "https://testflight.apple.com/join/APEXDEMO";
  process.env.PUBLIC_APP_URL = "http://127.0.0.1:43121";
  let calls = 0;
  let lastBody = "";
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    calls += 1;
    lastBody = String(init?.body || "");
    return new Response("{}", { status: 202 });
  }) as typeof fetch;

  const bad = await createAppInvite({ adminId: "user_jared", name: "Sam", phone: "12", phoneType: "android" });
  assert(!bad.ok && bad.status === 400, "bad phone rejected");
  assert(calls === 0, "bad phone does not call Quo");

  const android = await createAppInvite({
    adminId: "user_jared",
    name: "Sam Demo",
    phone: "801-555-0190",
    phoneType: "android",
  });
  assert(android.ok, "android invite");
  if (!android.ok) process.exit(1);
  assert(android.invite.status === "logged", "mock does not send");
  assert(android.link.includes("/download/android?t="), "android link is the private page");
  assert(android.invite.message?.includes("Hi Sam Demo"), "name in text");
  assert(android.invite.message?.includes("apex123"), "invite code in text");
  assert(android.invite.message?.includes(android.link), "link in text");
  assert(calls === 0, "QUO_MOCK never calls Quo");
  const token = new URL(android.link).searchParams.get("t") || "";
  const page = androidDownload(token);
  assert(page.ok && page.name === "Sam Demo", "download token works");

  db.prepare("UPDATE app_invites SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", android.invite.id);
  const expired = androidDownload(token);
  assert(!expired.ok, "expired token rejected");

  const iphone = await createAppInvite({
    adminId: "user_jared",
    name: "Reuben",
    phone: "2134147319",
    phoneType: "iphone",
  });
  assert(iphone.ok && iphone.link === "https://testflight.apple.com/join/APEXDEMO", "iphone uses TestFlight");
  assert(calls === 0, "iphone mock does not call Quo");

  delete process.env.QUO_MOCK;
  process.env.QUO_API_KEY = "test-key-not-real";
  const live = await createAppInvite({
    adminId: "user_jared",
    name: "Alex",
    phone: "8015550191",
    phoneType: "android",
  });
  assert(live.ok && live.invite.status === "sent", "keyed send reports sent");
  assert(calls === 1, "one mocked Quo request");
  const payload = JSON.parse(lastBody) as { from: string; content: string };
  assert(payload.from === "+14359903556", "text is from Jared's line");
  assert(payload.content.includes("Hi Alex"), "live text uses the template");

  resetAppInviteRateLimits();
  process.env.APP_INVITE_RATE_MAX = "2";
  process.env.QUO_MOCK = "1";
  delete process.env.QUO_API_KEY;
  const a = await createAppInvite({ adminId: "user_jared", name: "One", phone: "8015550192", phoneType: "android" });
  const b = await createAppInvite({ adminId: "user_jared", name: "Two", phone: "8015550193", phoneType: "android" });
  const c = await createAppInvite({ adminId: "user_jared", name: "Three", phone: "8015550194", phoneType: "android" });
  assert(a.ok && b.ok, "under the limit");
  assert(!c.ok && c.status === 429, "rate limit");

  const again = await resendAppInvite(iphone.ok ? iphone.invite.id : "", "user_jared");
  assert(!again.ok && again.status === 429, "resend shares the limit");

  // No TestFlight link saved: iPhone invites fall back to the web dialer link instead of failing.
  resetAppInviteRateLimits();
  delete process.env.APP_INVITE_RATE_MAX;
  const savedTf = process.env.TESTFLIGHT_URL;
  delete process.env.TESTFLIGHT_URL;
  db.prepare("DELETE FROM settings WHERE key = 'testflight_url'").run();
  const iosWeb = await createAppInvite({ adminId: "user_jared", name: "Reuben", phone: "2134147319", phoneType: "iphone" });
  assert(iosWeb.ok, "iphone invite works without TestFlight");
  if (!iosWeb.ok) process.exit(1);
  assert(iosWeb.link === "http://127.0.0.1:43121/dialer", "iphone falls back to web dialer");
  assert(iosWeb.linkKind === "web_dialer", "iphone fallback kind");
  assert(iosWeb.invite.message?.includes("http://127.0.0.1:43121/dialer"), "fallback text has dialer link");
  assert(!iosWeb.invite.message?.includes("invite code"), "fallback text does not ask for an app invite code");
  const iosResend = await resendAppInvite(iosWeb.invite.id, "user_jared");
  assert(iosResend.ok && iosResend.linkKind === "web_dialer", "iphone resend falls back to web dialer");
  process.env.TESTFLIGHT_URL = savedTf;
  assert(calls === 1, "fallback tests stay mocked");

  console.log("OK: app invites stay mocked unless a test key is set");
} finally {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
