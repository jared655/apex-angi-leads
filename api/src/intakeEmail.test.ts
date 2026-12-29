import { seedUsers } from "./auth.ts";
import { intakeEmailHtml, mailboxForUser, sendIntakeEmail } from "./gmail.ts";
import {
  composeProjectAddress,
  customerFirstName,
  fillIntakeMessage,
  fillPlaceholders,
  INTAKE_TEMPLATES,
  intakeVarsForLead,
} from "./intakeTemplates.ts";
import { addLeadEvent, claimLead, getLead, insertNormalizedLead, markSold, toPublicLead } from "./leads.ts";
import type { LeadPublic } from "./types.ts";

function assert(condition: unknown, message: string): void {
  if (!condition) {
    console.error(`FAIL: ${message}`);
    process.exit(1);
  }
}

const template = INTAKE_TEMPLATES.new_build;
const vars = intakeVarsForLead(
  {
    customerName: "Dana Holloway",
    addressLine1: "1109 E 11th St",
    city: "Austin",
    state: "TX",
    zip: "78702",
  },
  {
    displayName: "Jared",
    phone: "435-990-3556",
    from: "jared@apexdraftingservices.com",
  }
);

assert(customerFirstName("Dana Holloway") === "Dana", "first token of customerName");
assert(vars.customerFirstName === "Dana", "intake vars first name");
assert(vars.projectAddress === "1109 E 11th St Austin, TX 78702", "composed project address");
assert(
  composeProjectAddress({ fullAddress: "  9 Main St, Moab, UT  " }) === "9 Main St, Moab, UT",
  "fullAddress wins when present"
);

const filled = fillIntakeMessage(template, vars);
assert(
  filled.subject === "Next steps for your new build drawings — 1109 E 11th St Austin, TX 78702",
  `subject uses first option + address, got: ${filled.subject}`
);
assert(filled.body.startsWith("Hi Dana,"), "body opens with first name");
assert(filled.body.includes("Best regards,\nJared\nApex Drafting\n435-990-3556\njared@apexdraftingservices.com"), "sign-off placeholders filled");
assert(!filled.body.includes("[Customer First Name]"), "no leftover first-name placeholder");
assert(!filled.body.includes("[Sales Rep Name]"), "no leftover sales-rep placeholder");
assert(!filled.body.includes("[Project Address]"), "no leftover address placeholder");
assert(filled.body.includes("Site & survey (critical for new builds)"), "new build keeps all 5 sections");
assert(INTAKE_TEMPLATES.remodel.body.includes("What we’re remodeling (scope)"), "remodel body is complete");
assert(INTAKE_TEMPLATES.retroactive.body.includes("Existing evidence (please send everything you have)"), "retroactive evidence section present");
assert(INTAKE_TEMPLATES.addition.body.includes("Will the addition share a roof"), "addition covers shared roof");

const uploadPageSentence =
  "You can also use our upload page to send your photos, video, measurements, a simple layout drawing and any city or HOA letters. It works from your phone and you don't need an account: https://fortunate-tea-9f9.notion.site/444de42502e881eb9b5df990399455aa";
for (const id of ["new_build", "remodel", "retroactive", "addition"] as const) {
  assert(INTAKE_TEMPLATES[id].body.includes(uploadPageSentence), `${id} includes the client upload page sentence`);
}
assert(INTAKE_TEMPLATES.new_build.body.includes("Site visit needed, or do you have accurate survey/dimensions already?"), "new build keeps the site visit offer");
assert(INTAKE_TEMPLATES.remodel.body.includes("Tell us if a field measure is needed."), "remodel keeps the field measure offer");
assert(INTAKE_TEMPLATES.remodel.body.includes("Can we schedule a site measure if needed? Best days/times:"), "remodel keeps the site measure scheduling line");
assert(INTAKE_TEMPLATES.retroactive.body.includes("Who will meet us on site if a measure is needed?"), "retroactive keeps the on-site measure line");
assert(INTAKE_TEMPLATES.retroactive.body.includes("Confirm we can measure on site (date windows that work):"), "retroactive keeps the site measure confirmation");
assert(INTAKE_TEMPLATES.addition.body.includes("Is a site visit / field measure needed, or do you already have accurate dimensions?"), "addition keeps the site visit / field measure offer");

const uploadHtml = intakeEmailHtml(uploadPageSentence);
assert(
  uploadHtml.includes(
    '<a href="https://fortunate-tea-9f9.notion.site/444de42502e881eb9b5df990399455aa">https://fortunate-tea-9f9.notion.site/444de42502e881eb9b5df990399455aa</a>'
  ),
  "HTML intake email makes the upload page URL a clickable link"
);
assert(
  fillPlaceholders("Hi [Customer Name] at [Project Address]", vars) ===
    "Hi Dana Holloway at 1109 E 11th St Austin, TX 78702",
  "full name + address placeholders"
);

delete process.env.GMAIL_JARED_APP_PASSWORD;
delete process.env.GMAIL_REUBEN_APP_PASSWORD;

seedUsers();

const { lead } = insertNormalizedLead({
  externalId: `sold-email-test-${Date.now()}`,
  customerName: "Dana Holloway",
  phone: "555-0100",
  email: "dana.holloway@example.com",
  addressLine1: "1109 E 11th St",
  city: "Austin",
  state: "TX",
  zip: "78702",
  service: "Permit set",
  source: "test",
  createdAt: new Date().toISOString(),
});

const claimed = claimLead(lead.id, "user_jared");
assert(claimed.ok, "claim should succeed before sold");

const sold = markSold(lead.id, "user_jared", "Closed on call");
assert(!("error" in sold), "markSold should succeed without Gmail password");
assert((sold as LeadPublic).stage === "sold", "lead is sold even when email cannot send");

const email = await sendIntakeEmail({
  lead: sold as LeadPublic,
  user: { id: "user_jared", displayName: "Jared" },
  templateId: "new_build",
});
assert(email.status === "skipped", `expected skipped without app password, got ${email.status}: ${email.detail}`);
assert(email.detail.includes("GMAIL_JARED_APP_PASSWORD"), `skip detail should name missing env, got: ${email.detail}`);
addLeadEvent(lead.id, "email_skipped", "user_jared", email.detail);
const afterSkip = toPublicLead(getLead(lead.id)!, "user_jared");
assert(afterSkip.stage === "sold", "sold stage stays sold after skipped email");
assert(
  afterSkip.events.some((event) => event.type === "sold") && afterSkip.events.some((event) => event.type === "email_skipped"),
  "sold + email_skipped events are both recorded"
);

const { lead: noEmailLead } = insertNormalizedLead({
  externalId: `sold-no-email-${Date.now()}`,
  customerName: "No Email Neighbor",
  phone: "555-0199",
  email: null,
  city: "Moab",
  state: "UT",
  service: "Remodel",
  source: "test",
  createdAt: new Date().toISOString(),
});
assert(claimLead(noEmailLead.id, "user_reuben").ok, "claim lead with no email");
const soldNoEmail = markSold(noEmailLead.id, "user_reuben");
assert(!("error" in soldNoEmail) && (soldNoEmail as LeadPublic).stage === "sold", "skip-email path can still mark sold");

const missingEmailLead: LeadPublic = { ...(sold as LeadPublic), email: null };
const skippedNoTo = await sendIntakeEmail({
  lead: missingEmailLead,
  user: { id: "user_jared", displayName: "Jared" },
  templateId: "remodel",
});
assert(skippedNoTo.status === "skipped", "missing customer email skips send");

process.env.GMAIL_JARED_APP_PASSWORD = "not-a-real-password";
const captured: { subject: string; text: string; html: string; from: string; to: string }[] = [];
const sent = await sendIntakeEmail({
  lead: sold as LeadPublic,
  user: { id: "user_jared", displayName: "Jared" },
  templateId: "addition",
  send: async (opts) => {
    captured.push({ subject: opts.subject, text: opts.text, html: opts.html, from: opts.from, to: opts.to });
  },
});
assert(sent.status === "sent", `mocked send should succeed, got ${sent.status}: ${sent.detail}`);
assert(captured[0]?.to === "dana.holloway@example.com", "sends to lead email");
assert(captured[0]?.from === "jared@apexdraftingservices.com", "from is Jared's Apex mailbox");
assert(captured[0]?.subject.includes("addition drawings"), "addition subject used");
assert(captured[0]?.text.includes("Hi Dana,"), "addition body filled");
assert(captured[0]?.text.includes("share a roof"), "addition body includes attachment/roof questions");
assert(captured[0]?.text.includes(uploadPageSentence), "sent addition text includes the upload page sentence");
assert(
  captured[0]?.html.includes(
    '<a href="https://fortunate-tea-9f9.notion.site/444de42502e881eb9b5df990399455aa">https://fortunate-tea-9f9.notion.site/444de42502e881eb9b5df990399455aa</a>'
  ),
  "sent addition HTML includes a clickable upload page link"
);

const failed = await sendIntakeEmail({
  lead: sold as LeadPublic,
  user: { id: "user_jared", displayName: "Jared" },
  templateId: "retroactive",
  send: async () => {
    throw new Error("SMTP 535");
  },
});
assert(failed.status === "failed", "send errors become email failed, not thrown");
assert(failed.detail.includes("SMTP 535"), "failure detail includes transport error");

delete process.env.GMAIL_REUBEN_APP_PASSWORD;
const reubenBoxNoPw = mailboxForUser({ id: "user_reuben", displayName: "Reuben" });
assert(reubenBoxNoPw?.from === "reuben@apexdraftingservices.com", "Reuben from-address mapped");
assert(reubenBoxNoPw?.sendEnabled === false, "Reuben send disabled without app password");
assert(reubenBoxNoPw?.appPassword === undefined, "Reuben app password absent when env unset");

const reubenSkip = await sendIntakeEmail({
  lead: sold as LeadPublic,
  user: { id: "user_reuben", displayName: "Reuben" },
  templateId: "new_build",
  send: async () => {
    throw new Error("Reuben SMTP should not run without password");
  },
});
assert(reubenSkip.status === "skipped", `Reuben without password should skip, got ${reubenSkip.status}`);
assert(
  reubenSkip.detail.includes("GMAIL_REUBEN_APP_PASSWORD"),
  `expected Reuben missing-password detail, got: ${reubenSkip.detail}`
);

process.env.GMAIL_REUBEN_APP_PASSWORD = "reuben-test-app-password";
const reubenBox = mailboxForUser({ id: "user_reuben", displayName: "Reuben" });
assert(reubenBox?.sendEnabled === true, "Reuben send enabled when app password present");
assert(reubenBox?.appPassword === "reuben-test-app-password", "Reuben reads GMAIL_REUBEN_APP_PASSWORD");

let reubenSendCalled = false;
const { lead: reubenLead } = insertNormalizedLead({
  externalId: `sold-reuben-send-${Date.now()}`,
  customerName: "Riley Homeowner",
  email: "riley@example.com",
  city: "Austin",
  state: "TX",
  service: "Addition",
  source: "test",
  createdAt: new Date().toISOString(),
});
assert(claimLead(reubenLead.id, "user_reuben").ok, "Reuben can claim");
const reubenSold = markSold(reubenLead.id, "user_reuben");
assert(!("error" in reubenSold) && (reubenSold as LeadPublic).stage === "sold", "Reuben sold succeeds");
const reubenCaptured: { from: string; to: string }[] = [];
const reubenEmail = await sendIntakeEmail({
  lead: reubenSold as LeadPublic,
  user: { id: "user_reuben", displayName: "Reuben" },
  templateId: "new_build",
  send: async (opts) => {
    reubenSendCalled = true;
    reubenCaptured.push({ from: opts.from, to: opts.to });
  },
});
assert(reubenEmail.status === "sent", `Reuben with password should send, got ${reubenEmail.status}: ${reubenEmail.detail}`);
assert(reubenSendCalled, "Reuben path should call the mail transport when configured");
assert(reubenCaptured[0]?.from === "reuben@apexdraftingservices.com", "Reuben sends from his Apex mailbox");
assert(reubenCaptured[0]?.to === "riley@example.com", "Reuben sends to lead email");
assert((reubenSold as LeadPublic).stage === "sold", "Reuben lead stays sold after send");

console.log("OK: intake template fill + Jared/Reuben Gmail intake send paths");
