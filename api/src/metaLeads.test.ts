import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import { claimLead, getLead, insertNormalizedLead, listUnclaimed } from "./leads.ts";
import { classifyLeadSource, leadSourceLabel, noAnswerSmsBody } from "./leadSource.ts";
import {
  handleMetaLeadsPost,
  mapMetaLeadFields,
  parseCityZip,
  registerMetaLeadRoutes,
  setMetaGraphFetch,
  verifyMetaHubChallenge,
  verifyMetaSignature,
} from "./metaLeads.ts";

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

process.env.META_WEBHOOK_VERIFY_TOKEN = "apex-meta-verify";
process.env.META_APP_SECRET = "apex-meta-secret";
process.env.META_PAGE_ACCESS_TOKEN = "page-token-test";
process.env.META_GRAPH_VERSION = "v21.0";

function sign(body: string): string {
  return "sha256=" + createHmac("sha256", process.env.META_APP_SECRET!).update(body, "utf8").digest("hex");
}

const graphLead = {
  id: "LEADGEN123",
  created_time: "2026-12-21T18:00:00+0000",
  ad_id: "ad-1",
  ad_name: "ADU static",
  adset_name: "ADU-Garage – CA-AZ-FL metros",
  campaign_name: "APEX – Leads – Instant Form Test – Dec 2026",
  form_id: "form-1",
  platform: "fb",
  field_data: [
    { name: "full_name", values: ["Maya Chen"] },
    { name: "phone_number", values: ["+1 (619) 555-0144"] },
    { name: "email", values: ["Maya.Chen@example.com"] },
    { name: "Project Type", values: ["ADU / Garage Conversion"] },
    { name: "Property City & ZIP", values: ["San Diego, 92131"] },
    { name: "Target Timeline", values: ["Within 1 month"] },
    { name: "Brief Scope / Approx Sq Ft", values: ["600 sq ft garage conversion"] },
  ],
};

let graphCalls = 0;
setMetaGraphFetch(async (url) => {
  graphCalls += 1;
  if (!url.includes("/LEADGEN123") && !url.includes("/LEADGEN999") && !url.includes("/LEADGEN777")) {
    return new Response(JSON.stringify({ error: { message: "unexpected id" } }), { status: 404 });
  }
  const id = url.includes("LEADGEN999") ? "LEADGEN999" : url.includes("LEADGEN777") ? "LEADGEN777" : "LEADGEN123";
  const payload = { ...graphLead, id };
  if (id === "LEADGEN999") {
    payload.field_data = [
      { name: "full_name", values: ["Maya Chen"] },
      { name: "phone_number", values: ["6195550144"] },
      { name: "email", values: ["maya.chen@example.com"] },
      { name: "Project Type", values: ["Remodel"] },
    ];
  }
  if (id === "LEADGEN777") {
    payload.field_data = [
      { name: "full_name", values: ["Other Person"] },
      { name: "phone_number", values: ["4155550199"] },
      { name: "email", values: ["other.person@example.com"] },
      { name: "Project Type", values: ["Home Addition"] },
      { name: "Property City & ZIP", values: ["Austin, TX 78702"] },
    ];
  }
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
});

eq(classifyLeadSource("meta"), "meta", "classify meta");
eq(leadSourceLabel("meta"), "Meta", "label Meta");
eq(leadSourceLabel("website"), "Website", "label Website");
eq(leadSourceLabel("thumbtack"), "Thumbtack", "label Thumbtack");
eq(leadSourceLabel("csv"), "Uploaded", "label Uploaded");
eq(leadSourceLabel("angi"), "Angi", "label Angi");
assert(leadSourceLabel("meta") !== "Angi", "meta must not fall back to Angi");

const metaSms = noAnswerSmsBody("meta", "Maya Chen");
assert(metaSms.includes("APEX Drafting"), "meta SMS uses APEX Drafting wording", metaSms);
assert(!/angi/i.test(metaSms), "meta SMS does not mention Angi", metaSms);
assert(!/building department/i.test(metaSms), "meta SMS does not mention building department", metaSms);
assert(/angi/i.test(noAnswerSmsBody("angi")), "angi SMS keeps Angi wording");

eq(parseCityZip("San Diego, 92131").city, "San Diego", "city");
eq(parseCityZip("San Diego, 92131").zip, "92131", "zip");
eq(parseCityZip("Austin, TX 78702").state, "TX", "state");

const mapped = mapMetaLeadFields(graphLead, { leadgen_id: "LEADGEN123" });
eq(mapped.externalId, "meta-LEADGEN123", "external id");
eq(mapped.source, "meta", "source meta");
eq(mapped.customerName, "Maya Chen", "name");
eq(mapped.email, "Maya.Chen@example.com", "email");
eq(mapped.city, "San Diego", "mapped city");
eq(mapped.zip, "92131", "mapped zip");
eq(mapped.service, "ADU / Garage Conversion", "project type");
assert(mapped.description?.includes("Target Timeline: Within 1 month"), "timeline in notes", mapped.description);
assert(mapped.description?.includes("600 sq ft garage conversion"), "scope in notes", mapped.description);
assert((mapped.interview || []).some((row) => row.question === "Project Type"), "interview stored");

const challenge = verifyMetaHubChallenge({
  mode: "subscribe",
  token: "apex-meta-verify",
  challenge: "1158201444",
});
assert(challenge.ok && challenge.challenge === "1158201444", "GET handshake returns challenge");
const badToken = verifyMetaHubChallenge({ mode: "subscribe", token: "wrong", challenge: "1" });
assert(!badToken.ok && badToken.status === 403, "wrong verify token is 403");

const body = JSON.stringify({
  object: "page",
  entry: [{ id: "page-1", time: 1, changes: [{ field: "leadgen", value: { leadgen_id: "LEADGEN123", form_id: "form-1" } }] }],
});
assert(verifyMetaSignature(body, sign(body), "apex-meta-secret"), "valid signature");
assert(!verifyMetaSignature(body, "sha256=deadbeef", "apex-meta-secret"), "invalid signature");

const unsigned = await handleMetaLeadsPost({ rawBody: body, signatureHeader: "sha256=00" });
eq(unsigned.status, 401, "POST rejects bad signature");

const created = await handleMetaLeadsPost({ rawBody: body, signatureHeader: sign(body) });
eq(created.status, 200, "POST success");
eq(created.body.created, 1, "created one lead");
assert(graphCalls >= 1, "Graph API was called for field_data");

const stored = db.prepare("SELECT * FROM leads WHERE external_id = ?").get("meta-LEADGEN123") as {
  id: string;
  source: string;
  stage: string;
  claimed_by: string | null;
  customer_name: string;
  city: string;
  zip: string;
  service: string;
};
assert(stored, "lead stored");
eq(stored.source, "meta", "stored source");
eq(stored.stage, "unclaimed", "unclaimed");
eq(stored.claimed_by, null, "no owner");
eq(stored.customer_name, "Maya Chen", "stored name");
eq(stored.city, "San Diego", "stored city");
eq(stored.service, "ADU / Garage Conversion", "stored service");

const inbox = listUnclaimed();
assert(inbox.some((lead) => lead.id === stored.id && lead.source === "meta"), "meta lead is in shared unclaimed pool");

const retry = await handleMetaLeadsPost({ rawBody: body, signatureHeader: sign(body) });
eq(retry.status, 200, "retry still 200");
eq(retry.body.created, 0, "retry does not create");
eq(retry.body.duplicates, 1, "retry counted as duplicate");
const count = db.prepare("SELECT COUNT(*) AS n FROM leads WHERE external_id = ?").get("meta-LEADGEN123") as { n: number };
eq(count.n, 1, "dedupe by leadgen_id");

const phoneDupBody = JSON.stringify({
  object: "page",
  entry: [{ changes: [{ field: "leadgen", value: { leadgen_id: "LEADGEN999" } }] }],
});
const phoneDup = await handleMetaLeadsPost({ rawBody: phoneDupBody, signatureHeader: sign(phoneDupBody) });
eq(phoneDup.status, 200, "phone duplicate 200");
eq(phoneDup.body.created, 0, "phone/email duplicate does not create");
const events = db
  .prepare("SELECT note FROM lead_events WHERE lead_id = ? AND type = 'repeat_contact'")
  .all(stored.id) as Array<{ note: string }>;
assert(events.some((row) => /LEADGEN999/.test(row.note)), "repeat contact event recorded", events);

const otherBody = JSON.stringify({
  object: "page",
  entry: [{ changes: [{ field: "leadgen", value: { leadgen_id: "LEADGEN777" } }] }],
});
const other = await handleMetaLeadsPost({ rawBody: otherBody, signatureHeader: sign(otherBody) });
eq(other.body.created, 1, "second unique Meta lead created");
const otherRow = db.prepare("SELECT id, stage, claimed_by, source, state FROM leads WHERE external_id = ?").get("meta-LEADGEN777") as {
  id: string;
  stage: string;
  claimed_by: string | null;
  source: string;
  state: string;
};
eq(otherRow.stage, "unclaimed", "second lead unclaimed");
eq(otherRow.claimed_by, null, "second lead unassigned");
eq(otherRow.source, "meta", "second lead source");
eq(otherRow.state, "TX", "parsed state");

const samClaim = claimLead(otherRow.id, "user_reuben");
assert(samClaim.ok, "any sales rep can claim a Meta lead", samClaim);
const afterClaim = getLead(otherRow.id)!;
eq(afterClaim.claimed_by, "user_reuben", "claimed by the rep who pressed Claim");
eq(afterClaim.source, "meta", "source stays meta after claim");

const app = new Hono().basePath("/api");
registerMetaLeadRoutes(app);
const verifyRes = await app.request(
  "/api/webhooks/meta-leads?hub.mode=subscribe&hub.verify_token=apex-meta-verify&hub.challenge=challenge-ok"
);
eq(verifyRes.status, 200, "GET route 200");
eq(await verifyRes.text(), "challenge-ok", "GET route returns hub.challenge as plain text");

const postRes = await app.request("/api/webhooks/meta-leads", {
  method: "POST",
  headers: { "content-type": "application/json", "x-hub-signature-256": sign(body) },
  body,
});
eq(postRes.status, 200, "POST route 200 on retry");

insertNormalizedLead({
  externalId: "angi-keep",
  customerName: "Angi Person",
  source: "angi",
  createdAt: new Date().toISOString(),
});
eq(leadSourceLabel("angi-webhook"), "Angi", "angi webhook source still Angi");

setMetaGraphFetch(null);
console.log("OK: Meta webhook verification, signature, Graph fetch, mapping, dedupe, unclaimed Meta source");
