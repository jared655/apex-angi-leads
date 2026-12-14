/**
 * New Leads by Website: parser on the real email format, location split, ingest + dedupe,
 * no-phone flag, spam filter, the web dialer bucket, Didn't Answer tab and website text, and the IMAP job hook.
 * All names and numbers are made up; the body layout is copied from real "New Apex Drafting lead:" emails.
 */
process.env.QUO_API_KEY = "test-key";
process.env.QUO_FROM_JARED = "+14355550100";
delete process.env.QUO_MOCK;
delete process.env.QUO_FIRST_CONTACT_MESSAGE;
delete process.env.WEBSITE_LEADS_DIALER;
delete process.env.NOTION_TOKEN;

const sent: { to: string; content: string }[] = [];
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  if (String(url).includes("quo.com") || String(url).includes("openphone")) {
    const body = JSON.parse(String(init?.body || "{}"));
    sent.push({ to: Array.isArray(body.to) ? body.to[0] : body.to, content: body.content });
    return new Response(JSON.stringify({ data: { id: "m1" } }), { status: 202 });
  }
  return new Response(JSON.stringify({ data: [] }), { status: 200 });
}) as typeof fetch;

const { seedUsers } = await import("./auth.ts");
const { db } = await import("./db.ts");
const leads = await import("./leads.ts");
const web = await import("./websiteInbox.ts");
const wd = await import("./webDialer.ts");
const { parseLeadBody } = await import("./automation/leadParser.ts");
const { runWebsiteLeadsJob } = await import("./automation/websiteLeads.ts");
const { FakeMail, leadMail } = await import("./automation/testkit.ts");

seedUsers();
wd.resetWebDialerSessions();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string, extra?: unknown): asserts cond {
  if (!cond) fail(message, extra);
}

function body(o: { name: string; email: string; phone?: string; type?: string; loc?: string; timeline?: string; sqft?: string; form?: string; page?: string; details?: string; id: string; crlf?: boolean }): string {
  const lines = [
    "A new lead was submitted on the Apex Drafting website.",
    "",
    `Name: ${o.name}`,
    `Email: ${o.email}`,
    `Phone: ${o.phone ?? "Not provided"}`,
    `Project type: ${o.type ?? "Not provided"}`,
    `Project location: ${o.loc ?? "Not provided"}`,
    `Timeline: ${o.timeline ?? "Not provided"}`,
    `Square footage: ${o.sqft ?? "Not provided"}`,
    `Form location: ${o.form ?? "Not provided"}`,
    `Source page: ${o.page ?? "https://www.apexdraftingservices.com/"}`,
    "Landing page: /",
    "First touch: www.google.com / referral",
    "Last touch: www.google.com / referral",
    "",
    "Project details:",
    o.details ?? "Not provided",
    "",
    `Lead ID: ${o.id}`,
    "Stored in Cloudflare D1 before this email was sent.",
  ];
  return lines.join(o.crlf ? "\r\n" : "\n");
}
const SUBJECT = (n: string) => `New Apex Drafting lead: ${n}`;
const FROM = "Apex Drafting Website <xtoxicarbonx@gmail.com>";

// ---------------- parser (real layout, CRLF and LF)
const full = body({ name: "Terry Hollis", email: "Terry.Hollis@Example-Mail.net", phone: "(512) 555-0148", type: "Tiny home permit set", loc: "4120 Oakmont Ln, Austin, TX 78744", timeline: "asap", sqft: "300 sq ft", form: "homepage-intake", details: "City of Austin permit set for a ~300 sq ft tiny home.\nNeeds site plan too.", id: "11111111-aaaa-4bbb-8ccc-000000000001", crlf: true });
const p = parseLeadBody(full);
assert(p.name === "Terry Hollis" && p.email === "terry.hollis@example-mail.net" && p.phone === "(512) 555-0148", "parser: name/email/phone", p);
assert(p.projectType === "Tiny home permit set" && p.projectLocation === "4120 Oakmont Ln, Austin, TX 78744" && p.timeline === "asap" && p.squareFootage === "300 sq ft", "parser: project fields", p);
assert(p.formLocation === "homepage-intake" && p.landingPage === "/" && p.firstTouch === "www.google.com / referral" && p.lastTouch === "www.google.com / referral", "parser: form/landing/touch", p);
assert(p.details === "City of Austin permit set for a ~300 sq ft tiny home.\nNeeds site plan too." && p.leadId === "11111111-aaaa-4bbb-8ccc-000000000001", "parser: details + lead id", p);
const bare = parseLeadBody(body({ name: "Quinn Vale", email: "qv@homemail.net", id: "L2" }));
assert(bare.phone === null && bare.projectType === null && bare.details === null, "parser: 'Not provided' is null", bare);

// ---------------- location
const l1 = web.parseLocation("4120 Oakmont Ln, Austin, TX 78744");
assert(l1.addressLine1 === "4120 Oakmont Ln" && l1.city === "Austin" && l1.state === "TX" && l1.zip === "78744", "location: full address", l1);
const l2 = web.parseLocation("Panama City, Florida");
assert(l2.city === "Panama City" && l2.state === "FL" && !l2.addressLine1, "location: city + state name", l2);
const l3 = web.parseLocation("Boise ID");
assert(l3.city === "Boise" && l3.state === "ID", "location: no comma", l3);
const l4 = web.parseLocation("somewhere rural");
assert(l4.city === "somewhere rural" && l4.state === null, "location: free text kept as city", l4);
assert(web.parseLocation(null).state === null, "location: empty");

// ---------------- ingest: new lead with phone
const r1 = web.ingestWebsiteLeadEmail({ text: full, subject: SUBJECT("Terry Hollis"), from: FROM, messageKey: "<m1@mail>", receivedAt: "2026-12-14T16:00:00.000Z", via: "test" });
assert(r1.status === "created" && r1.leadId && !r1.noPhone, "created", r1);
const row1 = leads.getLead(r1.leadId!)!;
assert(row1.source === "website" && row1.external_id === "website-11111111-aaaa-4bbb-8ccc-000000000001", "source + external id", row1);
assert(row1.state === "TX" && row1.city === "Austin" && row1.zip === "78744" && row1.address_line1 === "4120 Oakmont Ln", "address fields", row1);
assert(row1.service === "Tiny home permit set" && row1.email === "terry.hollis@example-mail.net", "service + email");
assert(row1.description!.includes("Timeline: asap") && row1.description!.includes("Needs site plan too.") && row1.description!.includes("Website Lead ID: 11111111"), "description has the project info", row1.description);
assert(leads.leadInbox(row1) === "website" && leads.isWebsiteLead(row1) && !leads.isUploadedLead(row1), "inbox website");
assert(leads.listWebsite().some((l) => l.id === r1.leadId), "in New Leads by Website");
assert(!leads.listUnclaimed().some((l) => l.id === r1.leadId), "not in New Leads by Angi");
assert(leads.listUnclaimed(undefined, { includeWebsite: true }).some((l) => l.id === r1.leadId), "legacy /leads/unclaimed still lists it");
assert(!leads.listUploaded().some((l) => l.id === r1.leadId), "not in Uploaded Leads");

// same email again (routine + IMAP, or a re-run) -> nothing new
const again = web.ingestWebsiteLeadEmail({ text: full, subject: SUBJECT("Terry Hollis"), from: FROM, via: "test" });
assert(again.status === "already_ingested" && again.leadId === r1.leadId, "idempotent", again);

// ---------------- dedupe by phone against an existing Angi lead
const angi = leads.insertNormalizedLead({ externalId: "angi-123", customerName: "Pat Angi", phone: "801-555-0190", state: "UT", source: "angi-poll" }).lead;
const rPhone = web.ingestWebsiteLeadEmail({ text: body({ name: "Patricia Angi", email: "pat@homemail.net", phone: "+18015550190", type: "Addition", id: "L-phone" }), subject: SUBJECT("Patricia Angi"), from: FROM, via: "test" });
assert(rPhone.status === "duplicate" && rPhone.leadId === angi.id && rPhone.matchedBy === "phone", "dup by phone (any format)", rPhone);
const angiRow = leads.getLead(angi.id)!;
assert(angiRow.email === "pat@homemail.net", "missing email filled on the existing lead", angiRow.email);
assert((db.prepare("SELECT COUNT(*) AS n FROM lead_events WHERE lead_id = ? AND type = 'website_form'").get(angi.id) as { n: number }).n === 1, "website_form event on the existing lead");
assert(leads.listUnclaimed().some((l) => l.id === angi.id) && !leads.listWebsite().some((l) => l.name === "Patricia Angi"), "existing lead stays in its inbox; no website copy");

// ---------------- dedupe by email (case-insensitive) against an earlier website lead
const rEmail = web.ingestWebsiteLeadEmail({ text: body({ name: "Terry H", email: "TERRY.HOLLIS@example-mail.net", phone: "5125550999", id: "L-email" }), subject: SUBJECT("Terry H"), from: FROM, via: "test" });
assert(rEmail.status === "duplicate" && rEmail.leadId === r1.leadId && rEmail.matchedBy === "email", "dup by email", rEmail);

// two different Lead IDs, same phone (real pattern: same person submitted twice under two names)
const a1 = web.ingestWebsiteLeadEmail({ text: body({ name: "Alan Thorne", email: "alan1@homemail.net", phone: "3075550448", id: "L-a1" }), from: FROM, subject: SUBJECT("Alan Thorne"), via: "test" });
const a2 = web.ingestWebsiteLeadEmail({ text: body({ name: "Rob Wills", email: "rob2@homemail.net", phone: "307-555-0448", id: "L-a2" }), from: FROM, subject: SUBJECT("Rob Wills"), via: "test" });
assert(a1.status === "created" && a2.status === "duplicate" && a2.leadId === a1.leadId, "second submission with the same phone is a duplicate", { a1, a2 });

// ---------------- no phone: recorded, flagged, never dialed
const np = web.ingestWebsiteLeadEmail({ text: body({ name: "Mara Quill", email: "mara.quill@homemail.net", details: "I would like more information. Please contact me by email — contact apex drafting.", id: "L-nophone", crlf: true }), from: FROM, subject: SUBJECT("Mara Quill"), via: "test" });
assert(np.status === "created" && np.noPhone, "no-phone lead still recorded", np);
const npPub = leads.listWebsite().find((l) => l.id === np.leadId)!;
assert(npPub.noPhone === true && npPub.phone === null, "flagged noPhone", npPub);
const npEvents = db.prepare("SELECT type FROM lead_events WHERE lead_id = ?").all(np.leadId!) as { type: string }[];
assert(npEvents.some((e) => e.type === "no_phone"), "no_phone event recorded");
const junkPhone = web.ingestWebsiteLeadEmail({ text: body({ name: "Ivo Brandt", email: "ivo@homemail.net", phone: "call me", type: "Remodel", id: "L-junkphone" }), from: FROM, subject: SUBJECT("Ivo Brandt"), via: "test" });
assert(junkPhone.status === "created" && junkPhone.noPhone && leads.getLead(junkPhone.leadId!)!.phone === null, "unusable phone text is treated as no phone", junkPhone);

// state from a service-area page when the form has no location
const sa = web.ingestWebsiteLeadEmail({ text: body({ name: "Cora Kell", email: "cora@homemail.net", phone: "8135550136", type: "ADU Plans & Design", page: "https://www.apexdraftingservices.com/service-areas/north-carolina/", id: "L-area" }), from: FROM, subject: SUBJECT("ADU Plans & Design"), via: "test" });
assert(sa.status === "created" && leads.getLead(sa.leadId!)!.state === "NC", "state from service-area page", sa);

// ---------------- spam / not a lead
const spam = web.ingestWebsiteLeadEmail({ text: body({ name: "NAERTREGE1225278NEYRTHYT", email: "chase613109@lettersboxmail.com", phone: "88296223817", details: "MEYJTJ1225278MAYTRYR", id: "L-spam" }), from: FROM, subject: SUBJECT("x"), via: "test" });
assert(spam.status === "skipped_spam" && !spam.leadId, "spam kept out of the dialer", spam);
const pitch = web.ingestWebsiteLeadEmail({ text: body({ name: "Sunil Rao", email: "sunil@hiberchat.io", phone: "(518) 555-0149", details: "We'd love to boost your website traffic with our SEO and lead generation services.", id: "L-pitch" }), from: FROM, subject: SUBJECT("Sunil Rao"), via: "test" });
assert(pitch.status === "skipped_spam", "sales pitch kept out", pitch);
const wrongFrom = web.ingestWebsiteLeadEmail({ text: body({ name: "Imposter Person", email: "imp@homemail.net", phone: "5125550555", id: "L-imp" }), from: "someone@gmail.com", subject: SUBJECT("Imposter"), via: "test" });
assert(wrongFrom.status === "not_a_lead", "other senders ignored", wrongFrom);
const reply = web.ingestWebsiteLeadEmail({ text: full, from: FROM, subject: "Re: New Apex Drafting lead: Terry Hollis", via: "test" });
assert(reply.status === "not_a_lead", "replies ignored", reply);

// ---------------- counts
const counts = leads.inboxCounts();
assert(counts.website === 5 && counts.uploaded === 0 && counts.angi === 1 && counts.total === 6, "inbox counts split three ways", counts);
const st = web.websiteIngestStatus();
assert(st.enabled && st.byStatus.created === 5 && st.byStatus.duplicate === 3 && st.byStatus.skipped_spam === 2, "ingest status counts", st);

// ---------------- web dialer: bucket, claim, Didn't Answer tab, website text
const snap = await wd.webDialerSnapshot("user_jared");
const webList = snap.lists.website;
assert(webList.length === 5 && webList.every((l) => l.listName === "website" && !l.phone && !l.email), "web dialer New Leads by Website is name/state only", webList);
assert(snap.counts.website === 5 && snap.counts.no_answer === 0 && snap.counts.new_leads === snap.counts.unclaimed + snap.counts.uploaded + snap.counts.website, "web dialer counts", snap.counts);
assert(webList.find((l) => l.id === np.leadId)!.noPhone === true && !webList.find((l) => l.id === r1.leadId)!.noPhone, "no-phone flag shows in the inbox");
assert(!snap.lists.unclaimed.some((l) => l.listName === "website" || webList.some((w) => w.id === l.id)), "web dialer Angi list has no website leads");
const viewer = await wd.webDialerLead("user_jared", r1.leadId!);
assert(!("error" in viewer) && viewer.bucket === "website" && viewer.bucketLabel === "New Leads by Website" && viewer.readOnly, "lead viewer bucket", viewer);

const claimed = await wd.webDialerClaim("user_jared", r1.leadId!);
assert(!("error" in claimed) && claimed.lists.active.some((l) => l.id === r1.leadId && l.phone === "(512) 555-0148"), "claim moves it to Active with full details");
assert(!claimed.lists.website.some((l) => l.id === r1.leadId), "claimed lead left the website inbox");
const call = await wd.webDialerCall("user_jared", r1.leadId!);
assert(!("error" in call) && call.dialUrlDesktop === "tel:+15125550148", "website lead dials by tel:", call);
const na = await wd.webDialerStatus("user_jared", { action: "no_answer", leadId: r1.leadId! });
assert(!("error" in na), "Didn't Answer outcome", na);
const after = await wd.webDialerSnapshot("user_jared");
assert(after.lists.no_answer.some((l) => l.id === r1.leadId && l.source === "Website") && !("website_no_answer" in after.lists), "lands in the one Didn't Answer list, labeled Website");
const text = sent.find((s) => s.to === "+15125550148");
assert(
  text && text.content === "Hi Terry, it's Jared with APEX Drafting. I tried reaching you about the project request you sent through our website, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.",
  "website Didn't Answer text",
  sent
);

// Angi lead still gets the Angi text
leads.claimLead(angi.id, "user_jared");
await wd.webDialerStatus("user_jared", { action: "no_answer", leadId: angi.id });
const angiText = sent.find((s) => s.to === "+18015550190");
assert(angiText && angiText.content.includes("about your project request") && !angiText.content.includes("website"), "Angi text unchanged", angiText);
assert((await wd.webDialerSnapshot("user_jared")).lists.no_answer.some((l) => l.id === angi.id), "Angi lead in Didn't Answer");

// no-phone lead: claimable, never dialed
const c2 = await wd.webDialerClaim("user_jared", np.leadId!);
assert(!("error" in c2), "no-phone lead can be claimed");
const npActive = c2.lists.active.find((l) => l.id === np.leadId)!;
assert(npActive.noPhone && npActive.skipReason === "no_phone" && !npActive.e164 && !npActive.manualCallOk, "active no-phone lead is flagged", npActive);
const npCall = await wd.webDialerCall("user_jared", np.leadId!);
assert("error" in npCall, "Call refuses a no-phone lead");
await wd.webDialerSelect("user_jared", "", "active");
const run = await wd.webDialerRunning("user_jared", true);
assert(!run.queue.some((l) => l.id === np.leadId) && run.current?.id !== np.leadId, "Start Dialer skips the no-phone lead", run.queue);
await wd.webDialerRunning("user_jared", false);

// ---------------- IMAP job hook: feeds the dialer even with the auto-reply job off
const mail = new FakeMail();
mail.messages = [
  leadMail({ leadId: "L-imap-1", name: "Wendell Pryce", email: "wpryce@homemail.net", phone: "7605550193", projectType: "Custom House Plans", location: "Fresno, CA", details: "Two story", date: "2026-12-14T15:00:00Z" }),
  leadMail({ leadId: "L-imap-1", name: "Wendell Pryce", email: "wpryce@homemail.net", phone: "7605550193", projectType: "Custom House Plans", location: "Fresno, CA", details: "Two story", date: "2026-12-14T15:00:00Z", key: "<dupe-copy@mail>" }),
];
const job = await runWebsiteLeadsJob({ mode: "off", deps: { mail, sender: null, notion: null, fetchImpl: fetch, now: () => new Date("2026-12-14T17:00:00Z"), fromAddress: "jared@apexdraftingservices.com", lookbackDays: 3, maxReplyAgeHours: 48 } });
assert(!job.skipped && job.dialer?.created === 1 && job.dialer?.already_ingested === 1 && job.outcomes.length === 0, "IMAP job adds the lead once and does nothing else in off mode", job);
const imapLead = leads.listWebsite().find((l) => l.customerName === "Wendell Pryce");
assert(imapLead && imapLead.state === "CA", "IMAP lead is in New Leads by Website", imapLead);
const jobOff = await runWebsiteLeadsJob({ mode: "off", dialer: false, deps: { mail } });
assert(jobOff.skipped === "mode off", "both off: job skipped");

process.env.WEBSITE_LEADS_DIALER = "off";
assert(!web.websiteDialerEnabled(), "WEBSITE_LEADS_DIALER=off disables the feed");
delete process.env.WEBSITE_LEADS_DIALER;

console.log("OK: website leads — parser, location, dedupe by phone/email, no-phone flag, spam, New Leads by Website, Website Didn't Answer + text, IMAP hook");
