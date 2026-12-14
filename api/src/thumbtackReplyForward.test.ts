// Reply-routine forward: created leads and test leads are POSTed once; duplicates/redeliveries are not; no phone numbers.
import { createServer } from "node:http";
import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import { ingestThumbtackEvent, thumbtackReplyPayload, parseThumbtackEvent, forwardThumbtackToReplyRoutine } from "./thumbtackInbox.ts";

seedUsers();
function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string, extra?: unknown): asserts cond {
  if (!cond) fail(message, extra);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Got = { auth?: string; type?: string; body: Record<string, unknown> };
const got: Got[] = [];
let replyStatus = 200;
let delayMs = 0;
const server = createServer((req, res) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    got.push({ auth: req.headers.authorization, type: req.headers["content-type"], body: JSON.parse(data || "{}") });
    setTimeout(() => {
      res.writeHead(replyStatus, { "content-type": "application/json" });
      res.end("{}");
    }, delayMs);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;

const event = (id: string, customer: Record<string, unknown> = {}, request: Record<string, unknown> = {}, business: Record<string, unknown> = {}) => ({
  event: { eventType: "NegotiationCreatedV4", webhookID: "w", triggeredAt: "2026-12-14T18:00:00Z" },
  data: {
    negotiationID: id,
    customer: { customerID: "c1", firstName: "Tina", lastName: "Tack", phone: "(801) 555-0199", ...customer },
    business: { businessID: "b1", name: "APEX Drafting LLC", ...business },
    request: {
      requestID: "r1",
      description: "Need plans for a garage conversion",
      category: { name: "Architectural Services" },
      location: { city: "Provo", state: "UT", zipCode: "84601" },
      details: [],
      attachments: [],
      ...request,
    },
  },
});

// not configured: nothing forwarded
delete process.env.THUMBTACK_REPLY_ROUTINE_URL;
delete process.env.THUMBTACK_REPLY_ROUTINE_SECRET;
assert(ingestThumbtackEvent(event("fwd-0", { phone: "8015550100" })).status === "created", "created without config");
await sleep(150);
assert(got.length === 0, "no forward when env vars are absent", got);

process.env.THUMBTACK_REPLY_ROUTINE_URL = `http://127.0.0.1:${port}/hook`;
process.env.THUMBTACK_REPLY_ROUTINE_SECRET = "routine-secret-for-tests";

// real lead: forwarded once, non-blocking, correct headers/body, no phone
const t0 = Date.now();
delayMs = 1500;
const r1 = ingestThumbtackEvent(event("fwd-1", { phone: "8015550101" }));
const elapsed = Date.now() - t0;
assert(r1.status === "created", "lead created", r1);
assert(elapsed < 1000, "ingest does not wait for the routine (" + elapsed + "ms)");
await sleep(2000);
delayMs = 0;
assert(got.length === 1, "one forward for a new lead", got.length);
const g = got[0]!;
assert(g.auth === "Bearer routine-secret-for-tests", "bearer auth header", g.auth);
assert(g.type === "application/json", "json content type", g.type);
assert(
  g.body.source === "thumbtack" && g.body.negotiationID === "fwd-1" && g.body.firstName === "Tina" && g.body.lastName === "Tack" &&
    g.body.category === "Architectural Services" && g.body.description === "Need plans for a garage conversion" && g.body.city === "Provo" &&
    g.body.zip === "84601" && g.body.test === false,
  "payload fields",
  g.body,
);
assert(!JSON.stringify(g.body).includes("555") && !("phone" in g.body), "no phone number in the payload", g.body);

// redelivery and phone duplicate: not forwarded
assert(ingestThumbtackEvent(event("fwd-1", { phone: "8015550101" })).status === "already_ingested", "redelivery");
assert(ingestThumbtackEvent(event("fwd-2", { phone: "8015550101" })).status === "duplicate", "phone duplicate");
await sleep(300);
assert(got.length === 1, "no forward for redelivery or duplicate", got.length);

// test lead: forwarded with test:true, still not added as a real lead
const before = (db.prepare("SELECT COUNT(*) n FROM leads WHERE source = 'thumbtack'").get() as { n: number }).n;
const t1 = ingestThumbtackEvent(event("fwd-test-1", { firstName: "Test", lastName: "Customer", phone: "5555550101" }, { attachments: [{ fileName: "test_request_attachment.jpg" }] }, { name: "Test Business for Webhooks" }));
assert(t1.status === "test", "test lead still handled as test", t1);
await sleep(300);
assert(got.length === 2 && got[1]!.body.test === true && got[1]!.body.firstName === "Test", "test lead forwarded with test:true", got[1]);
assert((db.prepare("SELECT COUNT(*) n FROM leads WHERE source = 'thumbtack'").get() as { n: number }).n === before, "test lead not added");
assert(ingestThumbtackEvent(event("fwd-test-1", { firstName: "Test" }, {}, { name: "Test Business for Webhooks" })).status === "already_ingested", "test redelivery");
await sleep(300);
assert(got.length === 2, "test redelivery not forwarded again", got.length);

// ignored events: not forwarded
assert(ingestThumbtackEvent({ event: { eventType: "MessageCreatedV4" }, data: { messageID: "m" } }).status === "ignored", "ignored");
await sleep(200);
assert(got.length === 2, "ignored events not forwarded");

// routine error: logged, does not throw
replyStatus = 500;
assert(ingestThumbtackEvent(event("fwd-3", { phone: "8015550103" })).status === "created", "created even if routine will fail");
await sleep(300);
assert(got.length === 3, "forward attempted", got.length);

// long description trimmed to ~300 chars
const long = parseThumbtackEvent(event("fwd-long", {}, { description: "x".repeat(1000) }))!;
const lp = thumbtackReplyPayload(long);
assert(String(lp.description).length <= 300, "description trimmed", String(lp.description).length);

// unreachable URL: resolves (no throw)
const p = parseThumbtackEvent(event("fwd-down"))!;
await forwardThumbtackToReplyRoutine(p, { url: "http://127.0.0.1:9/nope", secret: "s" });

server.close();
console.log("OK: Thumbtack reply-routine forward — created/test forwarded once, duplicates skipped, no phone, non-blocking, errors swallowed");
process.exit(0);
