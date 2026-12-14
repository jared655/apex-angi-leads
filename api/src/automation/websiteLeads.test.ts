import { db } from "../db.ts";
import { runWebsiteLeadsJob, AUTO_REPLIED_LABEL, type WebsiteDeps } from "./websiteLeads.ts";
import { unnotifiedFlags } from "./store.ts";
import { renderAutoReply } from "./templates.ts";
import { assert, FakeMail, FakeSender, fakeNotion, leadMail, len } from "./testkit.ts";

delete process.env.NOTION_TOKEN;
const WED_10AM = new Date("2026-11-18T17:00:00Z"); // 10:00 MST
const WED_9PM = new Date("2026-11-19T04:00:00Z"); // 9:00 PM MST (outside 7-7)
const IN_WINDOW_LEAD = "2026-11-18T16:00:00Z"; // 9 AM MST today

const mail = new FakeMail();
const sender = new FakeSender();
const notion = fakeNotion([
  { id: "ex1", name: "Dana Existing", email: "dana@homemail.net", phone: "+15125550100", status: "Sold" },
  { id: "ex2", name: "Ben Namesake", email: "ben.old@homemail.net", phone: "+15125550101" },
]);
let now = WED_10AM;
const pushes: string[] = [];
const deps = (): Partial<WebsiteDeps> => ({
  mail,
  sender,
  notion: { token: "t", dataSourceId: "ds" },
  fetchImpl: notion.impl,
  now: () => now,
  fromAddress: "jared@apexdraftingservices.com",
  push: async (title: string, body: string) => (pushes.push(`${title}|${body}`), true),
});

mail.messages = [
  leadMail({ leadId: "L-new", name: "Edward A White", email: "lewhite1@msn.com", phone: "17604863903", projectType: "Custom House Plans", location: "Fresno, CA", details: "Two story", date: IN_WINDOW_LEAD }),
  leadMail({ leadId: "L-dupemail", name: "Dana E", email: "DANA@homemail.net", phone: "5125550999", projectType: "Addition", date: IN_WINDOW_LEAD }),
  leadMail({ leadId: "L-namesake", name: "Ben Namesake", email: "ben.new@homemail.net", phone: "5125550777", projectType: "Remodel", date: IN_WINDOW_LEAD }),
  leadMail({ leadId: "L-canned", name: "Ava Martin", email: "info@bungalowprinting.com", details: "I would like more information. Please contact me by email — contact apex drafting.", date: IN_WINDOW_LEAD }),
  leadMail({ leadId: "L-spam", name: "NAERTREGE1225278NEYRTHYT", email: "chase613109@lettersboxmail.com", phone: "88296223817", date: IN_WINDOW_LEAD }),
  leadMail({ leadId: "L-old-replied", name: "Karl Waak", email: "kwaak1@yahoo.com", phone: "5125550333", projectType: "Addition", date: IN_WINDOW_LEAD, labels: [AUTO_REPLIED_LABEL] }),
  leadMail({ leadId: "L-stale", name: "Old Lead", email: "old@homemail.net", phone: "5125550444", projectType: "Addition", date: "2026-11-14T16:00:00Z" }),
  // not a lead notification: wrong sender / subject
  { ...leadMail({ leadId: "L-x", name: "Imposter Person", email: "imp@homemail.net", phone: "5125550555", projectType: "Addition", date: IN_WINDOW_LEAD }), from: "someone@gmail.com" },
  { ...leadMail({ leadId: "L-y", name: "Wrong Subject", email: "ws@homemail.net", phone: "5125550556", projectType: "Addition", date: IN_WINDOW_LEAD }), subject: "Invoice question" },
];

const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

// ================= LOG MODE (default) =================
const log1 = await runWebsiteLeadsJob({ mode: "log", deps: deps() });
assert(log1.examined === 7, "only real lead notifications examined", log1.examined);
assert(len(sender.sent) === 0, "log mode sends nothing");
assert(len(notion.creates) === 0 && len(notion.patches) === 0, "log mode creates nothing in Notion");
assert(len(mail.labelAdds) === 0, "log mode labels nothing");
const by = (id: string) => log1.outcomes.find((o) => o.leadId === id)!;
assert(by("L-new").notion === "logged_would_create" && by("L-new").reply === "logged_would_send", "new lead: would create + would send", by("L-new"));
assert(by("L-dupemail").notion === "duplicate", "duplicate by email (case-insensitive) is not re-created", by("L-dupemail"));
assert(by("L-namesake").notion === "flagged", "same name, different email/phone is flagged, not skipped", by("L-namesake"));
assert(by("L-canned").reply === "held_canned" && by("L-canned").notion === "logged_would_create", "canned lead held but still imported", by("L-canned"));
assert(by("L-spam").verdict === "spam" && by("L-spam").reply === "skipped_spam", "spam skipped");
assert(by("L-old-replied").reply === "already_replied", "already-labeled lead is not replied to again");
assert(by("L-stale").reply === "skipped_stale", "stale lead not auto-replied");
const would = db.prepare(`SELECT event, detail FROM automation_log WHERE event = 'would_send_auto_reply'`).all() as { event: string; detail: string }[];
assert(would.length === 3, "would-send logged for new + dupemail + namesake leads", would.length);
const wd = JSON.parse(would.find((w) => w.detail.includes("lewhite1@msn.com"))!.detail);
assert(wd.cc === "reuben@apexdraftingservices.com" && wd.subject === "Thank you for contacting APEX Drafting" && wd.from.startsWith("Jared Bistline <") && wd.firstName === "Edward", "would-send record has the exact envelope", wd);
assert(!db.prepare(`SELECT 1 FROM automation_log WHERE event = 'would_send_auto_reply' AND detail LIKE '%bungalowprinting%'`).get(), "canned lead has NO would-send record");
// log mode is idempotent
const log2 = await runWebsiteLeadsJob({ mode: "log", deps: deps() });
assert(log2.processed === 0, "second log run records nothing new", log2.processed);
assert(count("website_leads") === 7, "7 rows (spam included, bad senders excluded)", count("website_leads"));
assert(unnotifiedFlags("website-leads").length >= 2 && pushes.length === 0, "log mode does not push notifications");

// ================= LIVE MODE =================
const live1 = await runWebsiteLeadsJob({ mode: "live", deps: deps() });
const lb = (id: string) => live1.outcomes.find((o) => o.leadId === id)!;
assert(lb("L-new").notion === "created" && lb("L-new").reply === "sent", "live: row created and reply sent", lb("L-new"));
assert(lb("L-dupemail").notion === "duplicate" && lb("L-dupemail").reply === "sent", "duplicate lead is still answered", lb("L-dupemail"));
assert(lb("L-namesake").notion === "flagged", "ambiguous duplicate flagged in live too");
assert(lb("L-canned").reply === "held_canned" && lb("L-canned").notion === "created", "canned: row created, NO reply", lb("L-canned"));
assert(lb("L-old-replied").reply === "already_replied" && lb("L-stale").reply === "skipped_stale", "labeled/stale not sent");
// exactly the right emails went out, exact template
const recipients = sender.sent.map((s) => s.to).sort();
assert(JSON.stringify(recipients) === JSON.stringify(["DANA@homemail.net".toLowerCase(), "ben.new@homemail.net", "lewhite1@msn.com"].sort()), "exactly 3 replies", recipients);
const first = sender.sent.find((s) => s.to === "lewhite1@msn.com")!;
assert(first.subject === "Thank you for contacting APEX Drafting" && first.fromName === "Jared Bistline" && first.fromAddress === "jared@apexdraftingservices.com", "envelope");
assert(JSON.stringify(first.cc) === JSON.stringify(["reuben@apexdraftingservices.com"]), "cc Reuben");
assert(first.text === renderAutoReply("Edward"), "body is the exact template with first name only");
assert(!sender.sent.some((s) => s.to.includes("bungalowprinting") || s.to.includes("lettersboxmail") || s.to === "kwaak1@yahoo.com" || s.to === "old@homemail.net"), "no reply to canned/spam/replied/stale");
assert(len(mail.labelAdds) === 3 && mail.labelAdds.every((l) => l.label === "Lead Auto-Replied"), "label applied to each replied thread", mail.labelAdds);
// Notion rows
assert(len(notion.creates) === 4, "Notion rows created for new, canned, already-replied and stale leads; duplicate and ambiguous not created", notion.creates.length);
assert(!notion.creates.some((c) => c.properties["Customer Name"].title[0].text.content.match(/Dana|Ben Namesake|NAERT/)), "no row for duplicate / ambiguous / spam");
const created = notion.creates.find((c) => c.properties["Customer Name"].title[0].text.content === "Edward A White")!;
assert(created.parent.data_source_id === "ds", "parent data source");
assert(created.properties["Lead Source"].select.name === "Website" && created.properties.Status.select.name === "New Lead", "Website / New Lead");
assert(created.properties["Lead Date"].date.start === "2026-11-18" && created.properties.Email.email === "lewhite1@msn.com" && created.properties.Phone.phone_number === "+17604863903", "date/email/phone", created.properties);
assert(created.properties["Project Address"].rich_text[0].text.content === "Fresno, CA" && created.properties.Notes.rich_text[0].text.content.includes("L-new"), "address + notes carry Lead ID");
assert(!("Project Type" in created.properties), "Project Type left blank (set by a human)");
assert(len(pushes) === 1 && pushes[0]!.startsWith("Website leads: needs review"), "live mode pushes the flags once", pushes);
// idempotent
const live2 = await runWebsiteLeadsJob({ mode: "live", deps: deps() });
assert(live2.processed === 0 && len(sender.sent) === 3 && len(notion.creates) === 4, "second live run does nothing new");

// ================= LIVE: window, race, failure =================
const nightLead = leadMail({ leadId: "W-night", name: "Nora Night", email: "nora@homemail.net", phone: "5125550601", projectType: "Addition", date: "2026-11-19T03:30:00Z" }); // 8:30 PM MST
const raceLead = leadMail({ leadId: "W-race", name: "Rae Race", email: "rae@homemail.net", phone: "5125550602", projectType: "Addition", date: "2026-11-19T14:10:00Z" });
mail.messages = [nightLead];
sender.sent.length = 0;
now = WED_9PM;
const night = await runWebsiteLeadsJob({ mode: "live", deps: { ...deps(), now: () => now, maxReplyAgeHours: 48 } });
const nb = (id: string) => night.outcomes.find((o) => o.leadId === id);
assert(night.outcomes.length === 1, "one night lead");
assert(len(sender.sent) === 0, "outside 7-7 window nothing is sent", sender.sent.length);
assert(nb("W-night")?.reply === "pending" && nb("W-night")?.notion === "created", "night lead: row created, reply waits for the window", nb("W-night"));
// morning
now = new Date("2026-11-19T14:30:00Z"); // 7:30 AM MST
mail.messages = [nightLead, raceLead];
mail.raceLabels["<W-race@mail>"] = [AUTO_REPLIED_LABEL]; // old routine replied between search and send
sender.failNext = false;
const morning = await runWebsiteLeadsJob({ mode: "live", deps: deps() });
assert(morning.outcomes.find((o) => o.leadId === "W-night")?.reply === "sent", "pending reply goes out when the window opens", morning.outcomes);
assert(len(sender.sent) === 1 && sender.sent[0]!.to === "nora@homemail.net", "only the night lead replied (race lead skipped)", sender.sent.map((x) => x.to));
// race: the old routine's label appeared before we sent
const raceRow = db.prepare(`SELECT reply_status FROM website_leads WHERE lead_id = 'W-race'`).get() as { reply_status: string };
assert(raceRow.reply_status === "already_replied", "label race: no double reply", raceRow);
// SMTP failure: at-most-once, flagged, never retried
mail.messages = [leadMail({ leadId: "W-fail2", name: "Fay Fail", email: "fay2@homemail.net", phone: "5125550605", projectType: "Addition", date: "2026-11-19T14:00:00Z" })];
sender.failNext = true;
const failed = await runWebsiteLeadsJob({ mode: "live", deps: deps() });
assert(failed.outcomes[0]!.reply === "failed", "send failure recorded", failed.outcomes);
const retry = await runWebsiteLeadsJob({ mode: "live", deps: deps() });
assert(retry.processed === 0 && len(sender.sent) === 1, "failed send is not retried automatically (at-most-once)");
assert(mail.labelAdds.at(-1)?.key !== "<W-fail2@mail>", "failed send is not labeled");
// no first name falls back
assert(renderAutoReply("").startsWith("Hi there,"), "fallback greeting");

// ================= misc =================
assert((await runWebsiteLeadsJob({ mode: "off", dialer: false, deps: deps() })).skipped === "mode off", "off mode");
const noGmail = await runWebsiteLeadsJob({ mode: "log", deps: { ...deps(), mail: null } });
assert(noGmail.skipped === "gmail not configured", "missing Gmail secret skips safely");
mail.messages = [leadMail({ leadId: "N1", name: "Nan Notion", email: "nan@homemail.net", phone: "5125550701", projectType: "Addition", date: IN_WINDOW_LEAD })];
const noNotion = await runWebsiteLeadsJob({ mode: "log", deps: { ...deps(), notion: null } });
assert(noNotion.outcomes[0]!.notion === "not_configured", "missing Notion token is flagged, not crashed");
assert(mail.searches[0]!.includes("from:xtoxicarbonx@gmail.com") && mail.searches[0]!.includes('subject:"New Apex Drafting lead:"'), "IMAP query targets the website form sender", mail.searches[0]);

console.log("OK: website lead job (log mode inert; live mode dedupe, notion, reply window, label, at-most-once)");
