process.env.APEX_SKIP_LISTEN = "1";
process.env.NODE_ENV = "development";
// This test must not depend on a live Notion token. Claims still queue; sync stays off.
delete process.env.NOTION_TOKEN;
process.env.META_WEBHOOK_VERIFY_TOKEN = "apex-meta-verify";
process.env.META_APP_SECRET = "apex-meta-secret";
process.env.META_PAGE_ACCESS_TOKEN = "page-token-test";
process.env.ADMIN_GUARDS = "1";
process.env.ADMIN_SEE_ALL = "1";
process.env.LOGIN_RATE_LIMIT = "0";
process.env.LEADS_EXPORT_RATE_MAX = "1000";
process.env.LEADS_EXPORT_RATE_WINDOW_MS = "60000";

import { randomBytes } from "node:crypto";
import { db } from "./db.ts";
import { claimLead, followUpLead, getLead, insertNormalizedLead } from "./leads.ts";
import { resetExportRateLimits } from "./leadsExport.ts";
import { SEED_USERS, seedUsers, signToken, findUserById } from "./auth.ts";
import { setAttemptCount, upsertOutcome } from "./dialerState.ts";
import { reassignLead } from "./adminApi.ts";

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

const EXPORT_KEY = randomBytes(32).toString("hex");
const WRONG_KEY = randomBytes(32).toString("hex");
process.env.LEADS_EXPORT_KEY = EXPORT_KEY;

const { app } = await import("./index.ts");

// Keep Notion/network out of this test even if a token is present in the environment.
globalThis.fetch = (async () => new Response("{}", { status: 599 })) as typeof fetch;

type ExportBody = {
  leads: Array<Record<string, unknown>>;
  next_cursor: string | null;
  total: number;
};

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app.request(path, init);
}

function authHeader(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}` };
}

function lead(name: string, extra: Record<string, unknown> = {}) {
  return insertNormalizedLead({
    externalId: `export-${name}-${Math.random().toString(16).slice(2)}`,
    customerName: name,
    phone: "8015550101",
    email: `${name.split(" ")[0]!.toLowerCase()}@example.test`,
    addressLine1: "100 Test St",
    city: "Provo",
    state: "UT",
    zip: "84601",
    service: "Plans",
    description: "Made-up export lead",
    source: "angi-poll",
    createdAt: new Date().toISOString(),
    ...extra,
  }).lead;
}

const captured: string[] = [];
const orig = {
  log: console.log,
  error: console.error,
  warn: console.warn,
  info: console.info,
};
function captureLogs(): void {
  const wrap =
    (fn: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      captured.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      fn(...args);
    };
  console.log = wrap(orig.log.bind(console));
  console.error = wrap(orig.error.bind(console));
  console.warn = wrap(orig.warn.bind(console));
  console.info = wrap(orig.info.bind(console));
}
function restoreLogs(): void {
  console.log = orig.log;
  console.error = orig.error;
  console.warn = orig.warn;
  console.info = orig.info;
}

captureLogs();

// 1. Unset / short key -> 404. Missing or wrong key -> 401.
{
  const saved = process.env.LEADS_EXPORT_KEY;
  delete process.env.LEADS_EXPORT_KEY;
  const unset = await call("/api/export/leads", { headers: authHeader(EXPORT_KEY) });
  eq(unset.status, 404, "unset key is 404");
  process.env.LEADS_EXPORT_KEY = "";
  const empty = await call("/api/export/leads", { headers: authHeader(EXPORT_KEY) });
  eq(empty.status, 404, "empty key is 404");
  process.env.LEADS_EXPORT_KEY = "too-short-to-use";
  const short = await call("/api/export/leads", { headers: authHeader("too-short-to-use") });
  eq(short.status, 404, "short key is treated as unset");
  process.env.LEADS_EXPORT_KEY = saved;
}

{
  const missing = await call("/api/export/leads");
  eq(missing.status, 401, "no key is 401");
  const wrong = await call("/api/export/leads", { headers: authHeader(WRONG_KEY) });
  eq(wrong.status, 401, "wrong key is 401");
}

resetExportRateLimits();

// Made-up leads covering sources, stages, claim, sold, lost.
const unclaimed = lead("Export Unclaimed");
const claimedOther = lead("Export Claimed Other");
const sold = lead("Export Sold");
const lost = lead("Export Lost");
const website = insertNormalizedLead({
  externalId: `website-export-${Math.random().toString(16).slice(2)}`,
  customerName: "Export Website",
  phone: "8015550102",
  email: "website.export@example.test",
  source: "website",
  createdAt: new Date().toISOString(),
}).lead;
const meta = insertNormalizedLead({
  externalId: "meta-EXPORTLEAD1",
  customerName: "Export Meta",
  phone: "8015550103",
  email: "meta.export@example.test",
  source: "meta",
  createdAt: new Date().toISOString(),
}).lead;

assert(claimLead(claimedOther.id, "user_reuben").ok, "reuben claims made-up lead");
assert(claimLead(sold.id, "user_jared").ok, "jared claims sold lead");
db.prepare("UPDATE leads SET stage = 'sold', sold_at = ?, updated_at = ? WHERE id = ?").run(
  new Date().toISOString(),
  new Date().toISOString(),
  sold.id
);
assert(claimLead(lost.id, "user_jared").ok, "jared claims lost lead");
db.prepare("UPDATE leads SET stage = 'lost', lost_at = ?, updated_at = ? WHERE id = ?").run(
  new Date().toISOString(),
  new Date().toISOString(),
  lost.id
);

const jared = findUserById("user_jared")!;
const jaredToken = signToken(jared);

// Existing addresses still work without the export key.
{
  const health = await call("/api/health");
  eq(health.status, 200, "health stays public");
  const login = await call("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: SEED_USERS[0].email, password: SEED_USERS[0].password }),
  });
  eq(login.status, 200, "login still works");
  const unclaimedRes = await call("/api/leads/unclaimed", { headers: { authorization: `Bearer ${jaredToken}` } });
  eq(unclaimedRes.status, 200, "unclaimed still works with a user token");
  const admin = await call("/api/admin/leads", { headers: { authorization: `Bearer ${jaredToken}` } });
  eq(admin.status, 200, "admin leads still works with an admin token");
  const metaVerify = await call(
    "/api/webhooks/meta-leads?hub.mode=subscribe&hub.verify_token=apex-meta-verify&hub.challenge=export-keep"
  );
  eq(metaVerify.status, 200, "meta webhook verify still works");
  eq(await metaVerify.text(), "export-keep", "meta challenge body");
}

// 2. Export key is 401 on other addresses, including writes and login.
{
  const paths: Array<{ path: string; method?: string; body?: string }> = [
    { path: "/api/admin/leads" },
    { path: "/api/leads/unclaimed" },
    { path: "/api/health" },
    { path: "/api/auth/login", method: "POST", body: JSON.stringify({ email: SEED_USERS[0].email, password: SEED_USERS[0].password }) },
    { path: `/api/leads/${unclaimed.id}/claim`, method: "POST", body: "{}" },
    { path: `/api/leads/${unclaimed.id}/sold`, method: "POST", body: "{}" },
    { path: "/api/admin/leads/details", method: "POST", body: JSON.stringify({ ids: [unclaimed.id], notes: "x" }) },
    { path: "/api/webhooks/meta-leads", method: "POST", body: "{}" },
    { path: "/api/export/leads", method: "POST", body: "{}" },
  ];
  for (const item of paths) {
    const res = await call(item.path, {
      method: item.method || "GET",
      headers: { ...authHeader(EXPORT_KEY), "content-type": "application/json" },
      body: item.body,
    });
    eq(res.status, 401, `export key rejected on ${item.method || "GET"} ${item.path}`);
  }
}

resetExportRateLimits();

// Bad parameters
{
  const badSince = await call("/api/export/leads?updated_since=yesterday", { headers: authHeader(EXPORT_KEY) });
  eq(badSince.status, 400, "bad updated_since is 400");
  const badLimit = await call("/api/export/leads?limit=0", { headers: authHeader(EXPORT_KEY) });
  eq(badLimit.status, 400, "limit 0 is 400");
  const bigLimit = await call("/api/export/leads?limit=201", { headers: authHeader(EXPORT_KEY) });
  eq(bigLimit.status, 400, "limit 201 is 400");
  const badCursor = await call("/api/export/leads?cursor=not-a-cursor", { headers: authHeader(EXPORT_KEY) });
  eq(badCursor.status, 400, "bad cursor is 400");
}

resetExportRateLimits();

// 3. Page through every lead. Undeleted ids match total, none twice.
{
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  let total = -1;
  let undeleted = 0;
  do {
    const qs = new URLSearchParams({ limit: "2" });
    if (cursor) qs.set("cursor", cursor);
    const res = await call(`/api/export/leads?${qs}`, { headers: authHeader(EXPORT_KEY) });
    eq(res.status, 200, "export page 200");
    const body = (await res.json()) as ExportBody;
    if (total < 0) total = body.total;
    eq(body.total, total, "total stays stable while paging");
    for (const row of body.leads) {
      const id = String(row.id);
      assert(!seen.has(id), "no id twice", id);
      seen.add(id);
      if (row.deleted_at == null) undeleted += 1;
      assert(Array.isArray(row.phones), "phones is a list");
    }
    cursor = body.next_cursor;
    pages += 1;
    assert(pages < 1000, "pagination terminates");
  } while (cursor);
  eq(undeleted, total, "undeleted exported leads equal total");
  const dbTotal = (db.prepare("SELECT COUNT(*) AS n FROM leads WHERE deleted_at IS NULL").get() as { n: number }).n;
  eq(total, dbTotal, "total counts undeleted leads");
  assert(seen.has(unclaimed.id) && seen.has(sold.id) && seen.has(lost.id) && seen.has(website.id) && seen.has(meta.id), "sold, lost, website, meta included");
}

resetExportRateLimits();

// 4. Lead claimed by another rep appears in updated_since with full contact details.
{
  const before = getLead(claimedOther.id)!;
  const since = before.updated_at;
  const moved = followUpLead(claimedOther.id, "user_reuben", "call tomorrow", "2026-12-28");
  assert(!("error" in moved), "follow-up on claimed lead");
  const after = getLead(claimedOther.id)!;
  assert(after.updated_at >= since, "follow-up moves updated_at");
  const res = await call(`/api/export/leads?updated_since=${encodeURIComponent(since)}`, {
    headers: authHeader(EXPORT_KEY),
  });
  eq(res.status, 200, "updated_since 200");
  const body = (await res.json()) as ExportBody;
  const row = body.leads.find((item) => item.id === claimedOther.id);
  assert(row, "claimed lead is in updated_since");
  eq(row!.customer_name, "Export Claimed Other", "name not blanked");
  eq(row!.email, "export@example.test", "email not blanked");
  eq(row!.address_line1, "100 Test St", "address not blanked");
  eq(row!.city, "Provo", "city not blanked");
  eq(row!.claimed_by, "user_reuben", "claimed_by kept");
  eq(row!.claimed_by_name, "Reuben", "claimed_by_name kept");
  assert(Array.isArray(row!.phones) && (row!.phones as string[]).includes("8015550101"), "phone list kept", row!.phones);
  eq(row!.needs_follow_up, true, "follow-up flag");
  eq(row!.follow_up_date, "2026-12-28", "follow-up date");
}

resetExportRateLimits();

// Calling export does not change updated_at.
{
  const before = db.prepare("SELECT id, updated_at FROM leads ORDER BY id").all() as Array<{ id: string; updated_at: string }>;
  const res = await call("/api/export/leads?limit=200", { headers: authHeader(EXPORT_KEY) });
  eq(res.status, 200, "full export 200");
  const after = db.prepare("SELECT id, updated_at FROM leads ORDER BY id").all() as Array<{ id: string; updated_at: string }>;
  eq(JSON.stringify(after), JSON.stringify(before), "export does not mutate updated_at");
}

resetExportRateLimits();

// Claim / release / edit move updated_at. Attempts and outcomes do too.
{
  const target = lead("Export Mutate");
  const t0 = getLead(target.id)!.updated_at;
  await new Promise((r) => setTimeout(r, 5));
  assert(claimLead(target.id, "user_jared").ok, "claim mutate lead");
  const t1 = getLead(target.id)!.updated_at;
  assert(t1 > t0, "claim moves updated_at");
  await new Promise((r) => setTimeout(r, 5));
  reassignLead(target.id, null, "user_jared");
  const t2 = getLead(target.id)!.updated_at;
  assert(t2 > t1, "release moves updated_at");
  await new Promise((r) => setTimeout(r, 5));
  setAttemptCount("user_jared", target.id, 2);
  const t3 = getLead(target.id)!.updated_at;
  assert(t3 > t2, "attempt change moves updated_at");
  await new Promise((r) => setTimeout(r, 5));
  upsertOutcome("user_jared", { leadId: target.id, outcome: "voicemail" });
  const t4 = getLead(target.id)!.updated_at;
  assert(t4 > t3, "outcome change moves updated_at");

  resetExportRateLimits();
  const res = await call("/api/export/leads?limit=200", { headers: authHeader(EXPORT_KEY) });
  const body = (await res.json()) as ExportBody;
  const row = body.leads.find((item) => item.id === target.id)!;
  eq(row.attempts, 2, "attempts exported");
  eq(row.last_outcome, "voicemail", "last outcome exported");
  assert(row.first_contacted_at, "first_contacted_at set");
  assert(row.last_contacted_at, "last_contacted_at set");
}

resetExportRateLimits();

// Rate limit
{
  process.env.LEADS_EXPORT_RATE_MAX = "3";
  resetExportRateLimits();
  const first = await call("/api/export/leads?limit=1", { headers: authHeader(EXPORT_KEY) });
  eq(first.status, 200, "rate window request 1");
  const second = await call("/api/export/leads?limit=1", { headers: authHeader(EXPORT_KEY) });
  eq(second.status, 200, "rate window request 2");
  const third = await call("/api/export/leads?limit=1", { headers: authHeader(EXPORT_KEY) });
  eq(third.status, 200, "rate window request 3");
  const fourth = await call("/api/export/leads?limit=1", { headers: authHeader(EXPORT_KEY) });
  eq(fourth.status, 429, "rate limit 429");
  assert(fourth.headers.get("Retry-After"), "Retry-After present");
}

resetExportRateLimits();

// JWT cannot use the export route.
{
  const res = await call("/api/export/leads", { headers: { authorization: `Bearer ${jaredToken}` } });
  eq(res.status, 401, "user token cannot export");
}

// Rotate key: old key dies immediately.
{
  const nextKey = randomBytes(32).toString("hex");
  process.env.LEADS_EXPORT_KEY = nextKey;
  const old = await call("/api/export/leads?limit=1", { headers: authHeader(EXPORT_KEY) });
  eq(old.status, 401, "rotated old key is 401");
  const fresh = await call("/api/export/leads?limit=1", { headers: authHeader(nextKey) });
  eq(fresh.status, 200, "new key works");
  process.env.LEADS_EXPORT_KEY = EXPORT_KEY;
}

// Let any claim-triggered background work finish before inspecting logs.
await new Promise((resolve) => setImmediate(resolve));
await new Promise((resolve) => setTimeout(resolve, 20));
restoreLogs();

// 5. Logs show no key and no customer details.
{
  const blob = captured.join("\n");
  assert(!blob.includes(EXPORT_KEY), "logs omit export key");
  assert(!blob.includes(WRONG_KEY), "logs omit wrong key");
  assert(!blob.includes("Export Claimed Other"), "logs omit customer name");
  assert(!blob.includes("8015550101"), "logs omit customer phone");
  assert(!blob.includes("export@example.test"), "logs omit customer email");
  assert(!blob.includes("100 Test St"), "logs omit customer address");
}

console.log("OK: lead export auth, paging, unredacted contacts, read-only, rate limit, log hygiene");
