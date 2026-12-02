import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { seedUsers } from "./auth.ts";
import { sendIntakeEmail } from "./gmail.ts";
import {
  claimLead,
  backfillEmailsFromStoredPayloads,
  getLead,
  getLeadByExternalId,
  insertNormalizedLead,
  needsEmailLookup,
  rememberEmailLookup,
  toPublicLead,
} from "./leads.ts";
import { normalizeLead, normalizeMany } from "./sync/normalize.ts";
import {
  angiDetailUrls,
  captureCustomerEmail,
  extractEmailFromAngiHtml,
  isAngiRelayEmail,
  lookupCustomerEmailFromDetail,
} from "./sync/email.ts";

seedUsers();

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function loadJson(name: string): unknown {
  return JSON.parse(readFileSync(resolve(root, "sample-data", name), "utf8"));
}

const webhook = loadJson("angi-crm-webhook.sample.json");
const webhookLead = normalizeLead(webhook, "angi-webhook");
assert.ok(webhookLead, "CRM webhook payload should normalize");
assert.equal(webhookLead.externalId, "9001001");
assert.equal(webhookLead.customerName, "Jamie Cole");
assert.equal(webhookLead.email, "jamie.cole@example.com");
assert.equal(webhookLead.phone, "5125550199");
assert.match(webhookLead.angiNotice || "", /Jamie Cole/);
assert.equal(normalizeMany(webhook, "angi-webhook")[0]?.email, "jamie.cole@example.com");

const office = loadJson("angi-office-poll.sample.json");
const officeLead = normalizeLead(office, "angi-poll");
assert.ok(officeLead, "office poll payload should normalize");
assert.equal(officeLead.customerName, "Casey Nguyen");
assert.equal(officeLead.phone, "(512) 555-0177");
assert.equal(officeLead.email, "casey.nguyen@example.com");
assert.equal(officeLead.service, "Draftsperson or CADD Expert (Non-Designer)");
assert.notEqual(officeLead.email, "apexdraftingllc@gmail.com");

const nested = normalizeLead(
  {
    leadId: "642900002",
    firstName: "Riley",
    lastName: "Cho",
    primaryPhone: "7375550108",
    city: "Austin",
    state: "TX",
    taskName: "ADU plans",
    contact: { emailAddress: "riley.cho@example.net" },
  },
  "angi-poll"
);
assert.equal(nested?.email, "riley.cho@example.net");

const relay = normalizeLead(
  {
    leadOid: "9001002",
    name: "Avery Blake",
    primaryPhone: "5125550101",
    email: "relay-9f3a@angi.com",
    taskName: "Remodel plans",
  },
  "angi-webhook"
);
assert.equal(relay?.email, "relay-9f3a@angi.com");
assert.equal(isAngiRelayEmail(relay!.email!), true);
assert.equal(isAngiRelayEmail("casey.nguyen@example.com"), false);

const interviewOnly = normalizeLead(
  {
    srOid: "9001003",
    name: "Parker Diaz",
    phone: "5125550114",
    interview: [{ question: "Email address", answer: "parker.diaz@example.com" }],
  },
  "angi-webhook"
);
assert.equal(interviewOnly?.email, "parker.diaz@example.com");

const noEmail = normalizeLead(
  {
    leadId: "642900099",
    name: "No Address Yet",
    phoneNumber: "(512) 555-0100",
    city: "Austin",
    state: "TX",
    taskName: "Draftsperson or CADD Expert (Non-Designer)",
  },
  "angi-poll"
);
assert.equal(noEmail?.email ?? null, null);
assert.equal(captureCustomerEmail({ businessEmail: "apexdraftingllc@gmail.com", name: "Pro" }), null);

const html = `
  <div class="customer-details-card first-card">
    <h4 id="chosen-lead-name">Sam Ortiz</h4>
    <div class="email-address">sam.ortiz@example.com</div>
    <a href="mailto:apexdraftingllc@gmail.com">office</a>
  </div>
`;
assert.equal(extractEmailFromAngiHtml(html), "sam.ortiz@example.com");

const detailUrls = angiDetailUrls({
  externalId: "642900001",
  angiUrl: "https://office.angi.com/leads/642900001",
  raw: { spEntityId: 555001 },
});
assert.deepEqual(detailUrls, [
  "https://office.angi.com/app/h/555001/leads/642900001",
  "https://office.angi.com/app/leads/642900001",
]);

const lookedUp = await lookupCustomerEmailFromDetail(
  { externalId: "642900001", angiUrl: "https://office.angi.com/leads/642900001", raw: { spEntityId: 555001 } },
  "session=test",
  (async (url) => {
    assert.match(String(url), /\/app\/h\/555001\/leads\/642900001/);
    return new Response(
      `<div class="customer-details-card"><div class="email-address">sam.ortiz@example.com</div></div>`,
      { status: 200, headers: { "content-type": "text/html" } }
    );
  }) as typeof fetch
);
assert.equal(lookedUp, "sam.ortiz@example.com");

assert.deepEqual(angiDetailUrls({ externalId: "642907692", angiUrl: "https://office.angi.com/leads/642907692", raw: {} }, "134536696"), [
  "https://office.angi.com/gateway/lead/v2/angiLeads/134536696/leads/lead-board/leads/642907692?alwaysGetSuggestedAvailability=true",
  "https://office.angi.com/app/leads/642907692",
]);
const gatewayEmail = await lookupCustomerEmailFromDetail(
  { externalId: "642907692", angiUrl: "https://office.angi.com/leads/642907692", raw: {} },
  "session=test",
  (async (url: string | URL | Request, init?: RequestInit) => {
    assert.match(String(url), /\/gateway\/lead\/v2\/angiLeads\/134536696\/leads\/lead-board\/leads\/642907692/);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers["X-ANGI-CallerId"], "134536696");
    assert.equal(headers["X-ANGI-CallerType"], "ServiceProvider");
    return new Response(
      JSON.stringify({
        consumerInfo: { consumerId: 1, consumerEmailAddress: "paul.h@example.com", consumerCanReceiveServiceMagicEmail: true },
        leadSummaryMeta: { communicationTemplates: [{ message: "Reach us at apexdraftingllc@gmail.com" }] },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch,
  { callerId: "134536696", callerType: "ServiceProvider" }
);
assert.equal(gatewayEmail, "paul.h@example.com");

const created = insertNormalizedLead(officeLead!);
assert.equal(created.created, true);
assert.equal(created.lead.email, "casey.nguyen@example.com");

process.env.GMAIL_JARED_APP_PASSWORD = "test-app-password";
let intakeTo = "";
const intake = await sendIntakeEmail({
  lead: created.lead,
  user: { id: "user_jared", displayName: "Jared" },
  templateId: "new_build",
  send: async (opts) => {
    intakeTo = opts.to;
  },
});
assert.equal(intake.status, "sent", `sold intake should use the captured email, got ${intake.status}: ${intake.detail}`);
assert.equal(intakeTo, "casey.nguyen@example.com");
delete process.env.GMAIL_JARED_APP_PASSWORD;
assert.equal(created.lead.stage, "unclaimed");

const duplicate = insertNormalizedLead(officeLead!);
assert.equal(duplicate.created, false);
assert.equal(duplicate.emailFilled, false);

const bare = insertNormalizedLead(noEmail!);
assert.equal(bare.lead.email, null);
const claimed = claimLead(bare.lead.id, "user_jared");
assert.equal(claimed.ok, true);

const withEmail = normalizeLead(
  {
    leadId: "642900099",
    name: "No Address Yet",
    phoneNumber: "(512) 555-0100",
    email: "later.found@example.com",
    taskName: "Draftsperson or CADD Expert (Non-Designer)",
  },
  "angi-poll"
);
const filled = insertNormalizedLead(withEmail!);
assert.equal(filled.created, false);
assert.equal(filled.emailFilled, true);
const stored = getLead(bare.lead.id);
assert.equal(stored?.stage, "claimed");
assert.equal(stored?.claimed_by, "user_jared");
assert.equal(stored?.email, "later.found@example.com");
assert.equal(toPublicLead(stored!, "user_jared").email, "later.found@example.com");
assert.equal(toPublicLead(stored!, "user_reuben").email, null);

insertNormalizedLead({
  externalId: "raw-backfill-1",
  customerName: "Stored Payload",
  phone: "5125550166",
  email: null,
  source: "angi-poll",
  rawJson: JSON.stringify({
    leadId: "raw-backfill-1",
    name: "Stored Payload",
    consumerEmail: "stored.payload@example.com",
  }),
});
assert.equal(backfillEmailsFromStoredPayloads(), 1);
assert.equal(getLeadByExternalId("raw-backfill-1")?.email, "stored.payload@example.com");
assert.equal(getLeadByExternalId("raw-backfill-1")?.stage, "unclaimed");
assert.equal(backfillEmailsFromStoredPayloads(), 0);

assert.equal(needsEmailLookup("missing-lead"), true);
insertNormalizedLead({
  externalId: "lookup-stamp-1",
  customerName: "Lookup Stamp",
  source: "angi-poll",
});
assert.equal(needsEmailLookup("lookup-stamp-1"), true);
rememberEmailLookup("lookup-stamp-1");
assert.equal(needsEmailLookup("lookup-stamp-1"), false);

console.log("OK: Angi customer email is captured from webhook, office poll, detail HTML, and stored payloads");
