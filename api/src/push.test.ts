import { seedUsers, signToken, findUserById } from "./auth.ts";
import { commitCsv } from "./adminApi.ts";
import { insertNormalizedLead } from "./leads.ts";
import { flushPendingPushes, leadNotifyBody, sourceBadge } from "./push.ts";
import {
  listRegisteredPushTokens,
  registerPushToken,
  unregisterPushToken,
} from "./pushTokens.ts";
import { ingestLeads } from "./sync/angi.ts";
import { db } from "./db.ts";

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

const TOKEN_A = "ExponentPushToken[apex-device-a]";
const TOKEN_B = "ExponentPushToken[apex-device-b]";
const TOKEN_DEAD = "ExponentPushToken[apex-device-dead]";

type Captured = { url: string; body: unknown };

const captures: Captured[] = [];
let nextTickets: Array<{ status: string; details?: { error?: string }; message?: string }> | null = null;
let failNetwork = false;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (!url.includes("exp.host/--/api/v2/push/send")) {
    return new Response("{}", { status: 200 });
  }
  if (failNetwork) throw new Error("expo unreachable");
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  captures.push({ url, body });
  const messages = Array.isArray(body) ? body : [body];
  const tickets =
    nextTickets ??
    messages.map((msg: { to?: string }) =>
      String(msg?.to || "").includes("dead")
        ? { status: "error", details: { error: "DeviceNotRegistered" }, message: "DeviceNotRegistered" }
        : { status: "ok" }
    );
  nextTickets = null;
  return new Response(JSON.stringify({ data: tickets }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

function lastMessages(): Array<Record<string, unknown>> {
  const last = captures.at(-1)?.body;
  return Array.isArray(last) ? (last as Array<Record<string, unknown>>) : [];
}

eq(sourceBadge("angi-webhook"), "New Angi Lead", "angi badge");
eq(sourceBadge("meta-leads"), "New Meta Lead", "meta badge");
eq(sourceBadge("thumbtack"), "New Thumbtack Lead", "thumbtack badge");
eq(sourceBadge("website"), "New Website Lead", "website badge");
eq(
  leadNotifyBody({ customerName: "Jamie Cole", city: "Austin", state: "TX", service: "Permit set", description: null }),
  "Jamie Cole · Austin, TX · Permit set",
  "lead body includes name, place, project"
);

const registered = registerPushToken("user_jared", TOKEN_A, "ios");
assert(registered.ok, "jared token registers");
const registeredB = registerPushToken("user_reuben", TOKEN_B, "android");
assert(registeredB.ok, "reuben token registers");
const rejected = registerPushToken("user_jared", "not-a-token", "ios");
assert(!rejected.ok, "invalid token is rejected");
eq(findUserById("user_jared")?.expo_push_token, TOKEN_A, "legacy user column stays in sync");
assert(
  listRegisteredPushTokens().some((row) => row.token === TOKEN_A) &&
    listRegisteredPushTokens().some((row) => row.token === TOKEN_B),
  "both devices are stored"
);

const unauthShape = signToken(findUserById("user_jared")!);
assert(unauthShape.length > 20, "auth token still signs");

captures.length = 0;
const created = insertNormalizedLead({
  externalId: `push-live-${Date.now()}`,
  customerName: "Jamie Cole",
  city: "Austin",
  state: "TX",
  service: "Permit set",
  source: "angi-webhook",
  createdAt: new Date().toISOString(),
});
assert(created.created, "live lead inserted");
await flushPendingPushes();
eq(captures.length, 1, "one Expo batch for a live lead");
eq(captures[0]?.url, "https://exp.host/--/api/v2/push/send", "uses Expo Push API");
const live = lastMessages();
eq(live.length, 2, "both registered devices are notified");
assert(
  live.every((msg) => msg.sound === "default" && msg.priority === "high" && msg.channelId === "leads"),
  "live lead push uses default sound, high priority, and the leads channel",
  live
);
assert(
  live.every((msg) => msg.title === "New Angi Lead" && String(msg.body).includes("Jamie Cole")),
  "live lead push includes source badge and lead name",
  live
);

captures.length = 0;
insertNormalizedLead({
  externalId: `push-test-skip-${Date.now()}`,
  customerName: "Skip Me",
  source: "test",
  createdAt: new Date().toISOString(),
});
await flushPendingPushes();
eq(captures.length, 0, "test-source inserts do not ding phones");

captures.length = 0;
await ingestLeads(
  [
    {
      externalId: `push-import-a-${Date.now()}`,
      customerName: "Bulk One",
      city: "Provo",
      state: "UT",
      source: "manual-json",
    },
    {
      externalId: `push-import-b-${Date.now()}`,
      customerName: "Bulk Two",
      city: "Orem",
      state: "UT",
      source: "manual-json",
    },
  ],
  "import"
);
await flushPendingPushes();
eq(captures.length, 1, "bulk import sends one summary notification");
const bulk = lastMessages();
assert(
  bulk.every((msg) => msg.title === "New uploaded leads" && msg.body === "2 new uploaded leads added"),
  "bulk summary names the count",
  bulk
);

captures.length = 0;
commitCsv(
  ["name,phone,city,state,project", "CSV One,8015550101,Lehi,UT,Plans", "CSV Two,8015550102,Sandy,UT,Remodel"].join("\n")
);
await flushPendingPushes();
eq(captures.length, 1, "csv commit sends one summary notification");
assert(
  lastMessages().every((msg) => msg.body === "2 new uploaded leads added"),
  "csv summary uses uploaded-lead wording",
  lastMessages()
);

captures.length = 0;
failNetwork = true;
const survived = insertNormalizedLead({
  externalId: `push-offline-${Date.now()}`,
  customerName: "Offline Lead",
  source: "angi-poll",
  createdAt: new Date().toISOString(),
});
assert(survived.created, "lead ingest succeeds even if push will fail");
await flushPendingPushes();
failNetwork = false;
eq(captures.length, 0, "unreachable Expo does not record a successful send");

registerPushToken("user_jared", TOKEN_DEAD, "ios");
captures.length = 0;
insertNormalizedLead({
  externalId: `push-prune-${Date.now()}`,
  customerName: "Prune Lead",
  city: "Boise",
  state: "ID",
  source: "meta-leads",
  createdAt: new Date().toISOString(),
});
await flushPendingPushes();
const remaining = listRegisteredPushTokens().map((row) => row.token);
assert(!remaining.includes(TOKEN_DEAD), "DeviceNotRegistered token is pruned", remaining);
assert(remaining.includes(TOKEN_A) && remaining.includes(TOKEN_B), "healthy tokens stay registered", remaining);

unregisterPushToken("user_reuben", TOKEN_B);
assert(
  !listRegisteredPushTokens().some((row) => row.token === TOKEN_B),
  "unregister removes that device"
);
eq(findUserById("user_reuben")?.expo_push_token, null, "unregister clears the legacy column");

const leftover = db.prepare("SELECT COUNT(*) AS n FROM push_tokens WHERE user_id = ?").get("user_reuben") as { n: number };
eq(leftover.n, 0, "reuben has no remaining device tokens");

console.log("OK: push tokens register, live leads ding every device, bulk uploads summarize, dead tokens prune");
