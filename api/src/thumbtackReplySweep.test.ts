// Reply-routine sweep: records forwards, re-forwards the newest eligible real lead only, once per sweep, max 3 attempts,
// 6 h window, 10 min since last success, never test/duplicate rows, same body + Bearer auth.
import { createServer } from "node:http";
import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import { ingestThumbtackEvent, sweepThumbtackReplyForwards } from "./thumbtackInbox.ts";

seedUsers();
function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string, extra?: unknown): asserts cond {
  if (!cond) fail(message, extra);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;

type Got = { auth?: string; body: Record<string, unknown> };
const got: Got[] = [];
let replyStatus = 200;
const server = createServer((req, res) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    got.push({ auth: req.headers.authorization, body: JSON.parse(data || "{}") });
    res.writeHead(replyStatus, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;
process.env.THUMBTACK_REPLY_ROUTINE_URL = `http://127.0.0.1:${port}/hook`;
process.env.THUMBTACK_REPLY_ROUTINE_SECRET = "routine-secret-for-tests";

let phoneSeq = 200;
const event = (id: string, first = "Tina", business = "APEX Drafting LLC") => ({
  event: { eventType: "NegotiationCreatedV4", webhookID: "w", triggeredAt: "2026-12-14T18:00:00Z" },
  data: {
    negotiationID: id,
    customer: { customerID: "c1", firstName: first, lastName: "Lead", phone: "8015550" + phoneSeq++ },
    business: { businessID: "b1", name: business },
    request: { requestID: "r1", description: "Need plans", category: { name: "3D Modeling" }, location: { city: "Provo", state: "UT", zipCode: "84601" }, details: [], attachments: [] },
  },
});
type Row = { forward_attempts: number; forward_last_attempt_at: string | null; forward_last_status: number | null; forward_last_error: string | null; forward_last_ok_at: string | null };
const row = (id: string) => db.prepare("SELECT forward_attempts, forward_last_attempt_at, forward_last_status, forward_last_error, forward_last_ok_at FROM thumbtack_ingest WHERE negotiation_id = ?").get(id) as Row;
const setIngest = (id: string, fields: Record<string, string | number | null>) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE thumbtack_ingest SET ${keys.map((k) => k + " = ?").join(", ")} WHERE negotiation_id = ?`).run(...keys.map((k) => fields[k]!), id);
};
const ago = (ms: number, base = Date.now()) => new Date(base - ms).toISOString();

// columns exist
const cols = (db.prepare("PRAGMA table_info(thumbtack_ingest)").all() as { name: string }[]).map((c) => c.name);
for (const c of ["forward_attempts", "forward_last_attempt_at", "forward_last_status", "forward_last_error", "forward_last_ok_at"]) assert(cols.includes(c), "column " + c);

// initial forwards are recorded
assert(ingestThumbtackEvent(event("sw-a")).status === "created", "a created");
await sleep(300);
let a = row("sw-a");
assert(a.forward_attempts === 1 && a.forward_last_status === 200 && a.forward_last_ok_at && a.forward_last_attempt_at && !a.forward_last_error, "initial forward recorded", a);

replyStatus = 500;
assert(ingestThumbtackEvent(event("sw-b")).status === "created", "b created");
await sleep(300);
const b = row("sw-b");
assert(b.forward_attempts === 1 && b.forward_last_status === 500 && b.forward_last_error === "HTTP 500" && !b.forward_last_ok_at, "failed forward recorded", b);
replyStatus = 200;

// a test lead is forwarded once but never swept
assert(ingestThumbtackEvent(event("sw-test", "Test", "Test Business for Webhooks")).status === "test", "test");
await sleep(300);
assert(row("sw-test").forward_attempts === 1, "test forward recorded too");

// just forwarded (< 10 min since success): nothing to sweep
got.length = 0;
let s = await sweepThumbtackReplyForwards();
assert(s.forwarded === "sw-b" && got.length === 1, "a lead whose only forward failed is retried; sw-a (success < 10 min ago) is not", s);
// pretend sw-b's retry succeeded just now and check nothing is eligible
setIngest("sw-b", { forward_last_ok_at: new Date().toISOString() });
got.length = 0;
s = await sweepThumbtackReplyForwards();
assert(s.forwarded === null && got.length === 0, "no sweep right after successful forwards", s);

// Make: sw-a success 20 min ago (eligible), sw-b failed (eligible, never succeeded), sw-a newer than sw-b.
const base = Date.now();
setIngest("sw-a", { created_at: ago(60 * MIN, base), forward_last_ok_at: ago(20 * MIN, base) });
setIngest("sw-b", { created_at: ago(90 * MIN, base) });
// an old lead outside the 6 h window, never forwarded successfully
assert(ingestThumbtackEvent(event("sw-old")).status === "created", "old created");
await sleep(300);
setIngest("sw-old", { created_at: ago(7 * 60 * MIN, base), forward_last_ok_at: null, forward_attempts: 0 });
// a lead that succeeded 5 min ago: not eligible yet
assert(ingestThumbtackEvent(event("sw-recent")).status === "created", "recent created");
await sleep(300);
setIngest("sw-recent", { created_at: ago(5 * MIN, base), forward_last_ok_at: ago(5 * MIN, base) });

got.length = 0;
s = await sweepThumbtackReplyForwards({ now: base });
assert(s.forwarded === "sw-a" && s.ok === true && s.status === 200, "sweep picks the newest eligible lead (sw-a)", s);
assert(got.length === 1, "one forward per sweep", got.length);
assert(got[0]!.auth === "Bearer routine-secret-for-tests", "sweep uses Bearer auth", got[0]!.auth);
assert(got[0]!.body.negotiationID === "sw-a" && got[0]!.body.firstName === "Tina" && got[0]!.body.source === "thumbtack" && got[0]!.body.test === false && got[0]!.body.zip === "84601", "sweep sends the same body", got[0]!.body);
assert(!("phone" in got[0]!.body), "no phone in sweep payload");
a = row("sw-a");
assert(a.forward_attempts === 2 && a.forward_last_status === 200, "sweep attempt recorded", a);

// immediately after, sw-a succeeded just now, so the next sweep moves to sw-b (failed initial, never succeeded)
got.length = 0;
setIngest("sw-b", { forward_last_ok_at: ago(15 * MIN) });
s = await sweepThumbtackReplyForwards();
assert(s.forwarded === "sw-b" && got.length === 1 && got[0]!.body.negotiationID === "sw-b", "next sweep forwards sw-b once its last success is > 10 min old", s);
assert(row("sw-b").forward_attempts === 3 && row("sw-b").forward_last_ok_at, "sw-b success recorded");

// nothing eligible now (successes fresh, old lead outside window, recent success < 10 min)
got.length = 0;
s = await sweepThumbtackReplyForwards();
assert(s.forwarded === null && got.length === 0, "no eligible lead", s);

// 11 min later: sw-recent's success is `16 min old, and it is the newest
got.length = 0;
s = await sweepThumbtackReplyForwards({ now: Date.now() + 11 * MIN });
assert(s.forwarded === "sw-recent", "after 10 min the newest lead whose success is older than 10 min is re-forwarded", s);
assert(got.length === 1, "still one per sweep");

// max 3 attempts per lead
got.length = 0;
setIngest("sw-a", { forward_attempts: 3, forward_last_ok_at: ago(60 * MIN) });
setIngest("sw-b", { forward_attempts: 3 });
setIngest("sw-recent", { forward_attempts: 3 });
s = await sweepThumbtackReplyForwards({ now: Date.now() + 30 * MIN });
assert(s.forwarded === null && got.length === 0, "leads at 3 attempts are not forwarded again", s);
assert(row("sw-test").forward_attempts === 1 && row("sw-old").forward_attempts === 0, "test and >6h leads untouched");

// unreachable routine: recorded as an error, counts as an attempt
setIngest("sw-a", { forward_attempts: 1 });
s = await sweepThumbtackReplyForwards({ now: Date.now() + 30 * MIN, env: { url: "http://127.0.0.1:9/nope", secret: "x" } });
a = row("sw-a");
assert(s.forwarded === "sw-a" && s.ok === false && a.forward_attempts === 2 && a.forward_last_status === null && a.forward_last_error, "network error recorded", { s, a });

// not configured: nothing forwarded, nothing recorded
s = await sweepThumbtackReplyForwards({ now: Date.now() + 30 * MIN, env: { url: "", secret: "" } });
assert(s.forwarded === null && row("sw-a").forward_attempts === 2, "not configured: no attempt", s);

server.close();
console.log("OK: Thumbtack reply sweep — forwards recorded, newest eligible lead only, one per sweep, 10 min gap, max 3 attempts, 6 h window, tests excluded");
process.exit(0);
