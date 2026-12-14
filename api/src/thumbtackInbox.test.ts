import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import { claimLead, insertNormalizedLead, inboxCounts, listUnclaimed } from "./leads.ts";
import { ingestThumbtackEvent, thumbtackAuthOk } from "./thumbtackInbox.ts";
import { webDialerSnapshot } from "./webDialer.ts";

seedUsers();
function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string, extra?: unknown): asserts cond {
  if (!cond) fail(message, extra);
}

// ---- auth: Basic (any user, password = secret) or X-Apex-Webhook-Key; nothing else
const SECRET = "s3cret-for-tests-only";
const basic = (u: string, p: string) => "Basic " + Buffer.from(u + ":" + p).toString("base64");
assert(thumbtackAuthOk({ authorization: basic("anything", SECRET) }, SECRET), "basic auth with the secret passes");
assert(thumbtackAuthOk({ authorization: basic("", SECRET) }, SECRET), "basic auth with an empty username passes");
assert(thumbtackAuthOk({ key: SECRET }, SECRET), "custom header passes");
assert(!thumbtackAuthOk({ authorization: basic("x", "wrong") }, SECRET), "wrong basic password fails");
assert(!thumbtackAuthOk({ key: "nope" }, SECRET), "wrong header fails");
assert(!thumbtackAuthOk({}, SECRET), "no credentials fails");
assert(!thumbtackAuthOk({ key: "" }, ""), "no configured secret never authenticates");

const event = (id: string, extra: Record<string, unknown> = {}, customer: Record<string, unknown> = {}) => ({
  eventType: "NegotiationCreatedV4",
  description: "A customer contacted your business",
  webhookID: "wh-1",
  triggeredAt: "2026-12-14T18:00:00Z",
  data: {
    negotiationID: id,
    createdAt: "2026-12-14T18:00:00Z",
    status: "Open",
    leadPrice: "42.00",
    chargeState: "Created",
    customer: { customerID: "c1", firstName: "Tina", lastName: "Tack", phone: "(801) 555-0199", ...customer },
    business: { businessID: "b1", name: "APEX Drafting LLC" },
    request: {
      requestID: "r1",
      description: "Need plans for a garage conversion",
      category: { categoryID: "cat", name: "Architectural Services" },
      location: { address1: "1 Main St", city: "Provo", state: "UT", zipCode: "84601" },
      details: [{ question: "Project type", answer: "Remodel" }, { question: "Square feet", answer: "400" }],
      travelPreferences: ["ProviderTravelToCustomer"],
    },
    ...extra,
  },
});

// ---- a real lead lands in New Leads labeled Thumbtack, details + ZIP in the notes
const r1 = ingestThumbtackEvent(event("neg-1"));
assert(r1.status === "created" && r1.leadId, "lead created", r1);
const snap = await webDialerSnapshot("user_jared");
const row = snap.lists.new_leads.find((l) => l.id === r1.leadId);
assert(row && row.source === "Thumbtack" && row.listName === "thumbtack" && !row.phone && row.state === "UT", "shows in New Leads as Thumbtack, name and state only", row);
assert(snap.lists.thumbtack.length === 1 && snap.counts.thumbtack === 1, "thumbtack list and count");
assert(snap.counts.new_leads === snap.counts.unclaimed + snap.counts.uploaded + snap.counts.website + snap.counts.thumbtack, "New Leads is the sum of all sources", snap.counts);
assert(!snap.lists.unclaimed.some((l) => l.id === r1.leadId), "not in the Angi list");
assert(!listUnclaimed("user_jared").some((l) => l.id === r1.leadId), "not in the Angi list (api)");
assert(listUnclaimed("user_jared", { includeWebsite: true }).some((l) => l.id === r1.leadId), "older clients still see it");
const counts = inboxCounts();
assert(counts.thumbtack === 1 && counts.angi === 0 && counts.total === 1, "inbox counts", counts);
const lead = db.prepare("SELECT * FROM leads WHERE id = ?").get(r1.leadId) as Record<string, string>;
assert(lead.source === "thumbtack" && lead.external_id === "thumbtack-neg-1" && lead.zip === "84601" && lead.email === null, "stored fields", lead);
assert(/ZIP: 84601/.test(lead.description) && /Project type: Remodel/.test(lead.description) && /garage conversion/.test(lead.description), "details and ZIP in the notes", lead.description);
const note = db.prepare("SELECT note FROM lead_events WHERE lead_id = ? AND type = 'note'").get(r1.leadId) as { note: string } | undefined;
assert(note && /ZIP: 84601/.test(note.note), "note event has the ZIP");

// ---- dedupe: same negotiation twice, then same phone on a new negotiation
assert(ingestThumbtackEvent(event("neg-1")).status === "already_ingested", "same negotiationID is not added twice");
const dup = ingestThumbtackEvent(event("neg-2"));
assert(dup.status === "duplicate" && dup.leadId === r1.leadId && dup.matchedBy === "phone", "same phone is a duplicate", dup);
const existing = insertNormalizedLead({ externalId: "angi-x", customerName: "Existing Angi", phone: "8015550123", source: "angi-poll" }).lead;
const dup2 = ingestThumbtackEvent(event("neg-3", {}, { phone: "801-555-0123" }));
assert(dup2.status === "duplicate" && dup2.leadId === existing.id, "phone matches an existing Angi lead", dup2);
assert((db.prepare("SELECT COUNT(*) n FROM leads WHERE source = 'thumbtack'").get() as { n: number }).n === 1, "still only one Thumbtack lead");

// ---- test events: logged, never added
const t1 = ingestThumbtackEvent(event("test-123"));
const t2 = ingestThumbtackEvent({ ...event("neg-9"), isTest: true });
assert(t1.status === "test" && t2.status === "test", "test events are flagged", [t1, t2]);
assert((db.prepare("SELECT COUNT(*) n FROM leads WHERE source = 'thumbtack'").get() as { n: number }).n === 1, "test events add nothing");
assert((db.prepare("SELECT status FROM thumbtack_ingest WHERE negotiation_id = 'test-123'").get() as { status: string }).status === "test", "test event is recorded");

// ---- other events and odd shapes: acknowledged, never throw
assert(ingestThumbtackEvent({ eventType: "MessageCreatedV4", data: { messageID: "m1" } }).status === "ignored", "message event ignored");
assert(ingestThumbtackEvent({ eventType: "ReviewCreatedV4", data: {} }).status === "ignored", "review event ignored");
assert(ingestThumbtackEvent(null).status === "unknown_shape", "null body");
assert(ingestThumbtackEvent("hello").status === "unknown_shape", "string body");
assert(ingestThumbtackEvent({ eventType: "NegotiationCreatedV4", data: {} }).status === "unknown_shape", "lead event with no negotiationID");
const noPhone = ingestThumbtackEvent(event("neg-4", {}, { phone: "", firstName: "Nora", lastName: "Nophone" }));
assert(noPhone.status === "created", "lead without a phone is still recorded", noPhone);
const np = (await webDialerSnapshot("user_jared")).lists.thumbtack.find((l) => l.id === noPhone.leadId);
assert(np && np.noPhone === true, "no-phone flag shows");
// a flat (non-enveloped) shape still works
const flat = ingestThumbtackEvent({ data: { negotiationID: "neg-5", customer: { firstName: "Flat", lastName: "Shape", phone: "8015550777" }, request: { location: { zipCode: "84003", state: "UT" } } } });
assert(flat.status === "created", "defensive parse without eventType", flat);

// claim works like any other new lead
assert(claimLead(r1.leadId!, "user_jared").ok, "Thumbtack lead can be claimed");
assert((await webDialerSnapshot("user_jared")).lists.active.some((l) => l.id === r1.leadId && l.source === "Thumbtack" && l.phone), "claimed lead is Active with full details and keeps its label");

console.log("OK: Thumbtack webhook — auth, parse, dedupe, test events, ignored events, New Leads label");
