import assert from "node:assert/strict";
import { seedUsers } from "./auth.ts";
import { buildGrokDraftPayload, requestGrokDraft } from "./grokDraft.ts";
import { claimLead, getLead, insertNormalizedLead } from "./leads.ts";

seedUsers();

const user = { id: "user_jared", email: "jared@apexdrafting.local", displayName: "Jared" };
const reuben = { id: "user_reuben", email: "reuben@apexdrafting.local", displayName: "Reuben" };

function restoreEnv(snapshot: NodeJS.ProcessEnv) {
  for (const key of [
    "GROK_PROPOSAL_WEBHOOK_URL",
    "GROK_PROPOSAL_WEBHOOK_AUTH",
    "GROK_INVOICE_WEBHOOK_URL",
    "GROK_INVOICE_WEBHOOK_AUTH",
  ]) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

const envSnapshot = { ...process.env };
process.env.GROK_PROPOSAL_WEBHOOK_URL = "https://grok-bot.example/proposal";
process.env.GROK_PROPOSAL_WEBHOOK_AUTH = "Bearer proposal-secret";
process.env.GROK_INVOICE_WEBHOOK_URL = "https://grok-bot.example/invoice";
process.env.GROK_INVOICE_WEBHOOK_AUTH = "Bearer invoice-secret";

const { lead } = insertNormalizedLead({
  externalId: `grok-draft-${Date.now()}`,
  customerName: "Dana Holloway",
  phone: "512-555-0160",
  email: "dana.holloway@example.com",
  addressLine1: "1109 E 11th St",
  city: "Austin",
  state: "TX",
  zip: "78702",
  service: "New construction plans",
  description: "Need a permit set",
  angiUrl: "https://office.angi.com/leads/grok-draft",
  rawJson: JSON.stringify({
    consumerDetails: { quoCallId: "call_abc123" },
  }),
  source: "test",
  createdAt: new Date().toISOString(),
});

const row = getLead(lead.id);
assert.ok(row, "stored lead");
const payload = buildGrokDraftPayload(row!, "proposal", user);
assert.equal(payload.kind, "proposal");
assert.equal(payload.phone, "512-555-0160");
assert.equal(payload.phoneE164, "+15125550160");
assert.equal(payload.name, "Dana Holloway");
assert.equal(payload.customerName, "Dana Holloway");
assert.equal(payload.email, "dana.holloway@example.com");
assert.equal(payload.address, "1109 E 11th St Austin, TX 78702");
assert.equal(payload.leadId, lead.id);
assert.equal(payload.externalId, row!.external_id);
assert.equal(payload.jobId, row!.external_id);
assert.equal(payload.callId, "call_abc123");
assert.equal(payload.requestedBy.name, "Jared");
assert.equal(JSON.stringify(payload).includes("proposal-secret"), false);
assert.equal(JSON.stringify(payload).includes("grok-bot.example"), false);

type Captured = { url: string; init: RequestInit | undefined };
const calls: Captured[] = [];

function mockFetch(status = 200): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response("ok", { status });
  }) as typeof fetch;
}

const proposal = await requestGrokDraft(lead.id, user, "proposal", mockFetch());
assert.equal(proposal.ok, true);
if (proposal.ok) {
  assert.equal(proposal.message, "Asked Grok Bot to draft a proposal");
  assert.equal(
    proposal.lead.events.some((event) => event.type === "grok_proposal_requested"),
    true
  );
}
assert.equal(calls.length, 1);
assert.equal(calls[0].url, "https://grok-bot.example/proposal");
assert.equal(calls[0].init?.method, "POST");
const headers = new Headers(calls[0].init?.headers);
assert.equal(headers.get("authorization"), "Bearer proposal-secret");
assert.equal(headers.get("content-type"), "application/json");
const sent = JSON.parse(String(calls[0].init?.body));
assert.equal(sent.kind, "proposal");
assert.equal(sent.phone, "512-555-0160");
assert.equal(sent.callId, "call_abc123");
assert.equal(sent.email, "dana.holloway@example.com");

calls.length = 0;
const invoice = await requestGrokDraft(lead.id, user, "invoice", mockFetch());
assert.equal(invoice.ok, true);
if (invoice.ok) assert.equal(invoice.message, "Asked Grok Bot to draft an invoice");
assert.equal(calls[0].url, "https://grok-bot.example/invoice");
assert.equal(new Headers(calls[0].init?.headers).get("authorization"), "Bearer invoice-secret");
assert.equal(JSON.parse(String(calls[0].init?.body)).kind, "invoice");

calls.length = 0;
const failed = await requestGrokDraft(lead.id, user, "proposal", mockFetch(500));
assert.equal(failed.ok, false);
if (!failed.ok) {
  assert.equal(failed.status, 502);
  assert.match(failed.error, /webhook returned 500/);
}

const { lead: quiet } = insertNormalizedLead({
  externalId: `grok-nophone-${Date.now()}`,
  customerName: "No Phone",
  email: "nophone@example.com",
  city: "Austin",
  state: "TX",
  source: "test",
  createdAt: new Date().toISOString(),
});
calls.length = 0;
const missingPhone = await requestGrokDraft(quiet.id, user, "proposal", mockFetch());
assert.equal(missingPhone.ok, false);
if (!missingPhone.ok) {
  assert.equal(missingPhone.status, 400);
  assert.match(missingPhone.error, /phone number is required/i);
}
assert.equal(calls.length, 0, "webhook must not be called without a phone or call id");

const { lead: callOnly } = insertNormalizedLead({
  externalId: `grok-callonly-${Date.now()}`,
  customerName: "Call Only",
  rawJson: JSON.stringify({ call: { id: "call_only_1" } }),
  source: "test",
  createdAt: new Date().toISOString(),
});
calls.length = 0;
const byCall = await requestGrokDraft(callOnly.id, user, "invoice", mockFetch());
assert.equal(byCall.ok, true);
assert.equal(JSON.parse(String(calls[0].init?.body)).callId, "call_only_1");
assert.equal(JSON.parse(String(calls[0].init?.body)).phone, null);

const claimed = claimLead(lead.id, "user_reuben");
assert.equal(claimed.ok, true);
calls.length = 0;
const forbidden = await requestGrokDraft(lead.id, user, "proposal", mockFetch());
assert.equal(forbidden.ok, false);
if (!forbidden.ok) assert.equal(forbidden.status, 403);
assert.equal(calls.length, 0, "another user's lead must not be posted");

const ownerDraft = await requestGrokDraft(lead.id, reuben, "proposal", mockFetch());
assert.equal(ownerDraft.ok, true);

delete process.env.GROK_PROPOSAL_WEBHOOK_URL;
calls.length = 0;
const unconfigured = await requestGrokDraft(callOnly.id, user, "proposal", mockFetch());
assert.equal(unconfigured.ok, false);
if (!unconfigured.ok) {
  assert.equal(unconfigured.status, 503);
  assert.match(unconfigured.error, /GROK_PROPOSAL_WEBHOOK_URL is not set/);
}
assert.equal(calls.length, 0);

process.env.GROK_PROPOSAL_WEBHOOK_URL = "https://grok-bot.example/proposal";
delete process.env.GROK_PROPOSAL_WEBHOOK_AUTH;
const missingAuth = await requestGrokDraft(callOnly.id, user, "proposal", mockFetch());
assert.equal(missingAuth.ok, false);
if (!missingAuth.ok) {
  assert.equal(missingAuth.status, 503);
  assert.match(missingAuth.error, /GROK_PROPOSAL_WEBHOOK_AUTH is not set/);
}
assert.equal(calls.length, 0);

restoreEnv(envSnapshot);
console.log("OK: grok draft webhooks");
