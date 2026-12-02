import { classifyLead, parseLeadBody } from "./leadParser.ts";
import { AUTO_REPLY_CC, AUTO_REPLY_FROM_NAME, AUTO_REPLY_SUBJECT, firstNameOf, renderAutoReply, renderIcSms } from "./templates.ts";
import { denverParts, inIcTextWindow, inReplyWindow, parseMode } from "./config.ts";
import { assert, leadBody } from "./testkit.ts";

// --- parsing (format taken from a real website notification) ---
const p = parseLeadBody(
  leadBody({ name: "Edward A White", email: "LEWHITE1@msn.com", phone: "17604863903", projectType: "Custom House Plans", details: "Need plans for a 2-story.\nSecond line.", leadId: "abc-123" })
);
assert(p.leadId === "abc-123", "lead id");
assert(p.name === "Edward A White" && p.email === "lewhite1@msn.com" && p.phone === "17604863903", "basic fields");
assert(p.projectType === "Custom House Plans" && p.projectLocation === null, "Not provided -> null");
assert(p.details === "Need plans for a 2-story.\nSecond line.", "multi-line details", p.details);
assert(p.sourcePage === "https://www.apexdraftingservices.com/contact/", "url value with colon");

// --- spam / test filter ---
const ok = classifyLead(parseLeadBody(leadBody({ name: "Edward A White", email: "lewhite1@msn.com", phone: "17604863903", projectType: "Custom House Plans", leadId: "1" })));
assert(ok.verdict === "ok", "real lead passes", ok);
const canned = classifyLead(
  parseLeadBody(leadBody({ name: "Ava Martin", email: "info@bungalowprinting.com", details: "I would like more information. Please contact me by email — contact apex drafting.", leadId: "2" }))
);
assert(canned.verdict === "ok" && canned.canned, "canned lead is ok but flagged canned", canned);
const spamCases: [string, Parameters<typeof leadBody>[0], string][] = [
  ["gibberish + fake phone", { name: "NAERTREGE1225278NEYRTHYT", email: "chase613109@lettersboxmail.com", phone: "88296223817", leadId: "3" }, "gibberish_name"],
  ["TEST lead", { name: "TEST Live Attribution", email: "test@example.com", leadId: "4" }, "test_name"],
  ["example.com", { name: "Sam Jones", email: "sam@example.com", phone: "5125550134", leadId: "5" }, "test_email_domain"],
  ["nothing provided", { name: "Pat Lee", email: "pat@gmail.com", leadId: "6" }, "nothing_provided"],
  ["sales pitch", { name: "Raj K", email: "raj@seoboost.io", details: "We offer SEO and backlinks to rank your site", leadId: "7" }, "sales_pitch"],
  ["referral cut pitch", { name: "Bill Roe", email: "bill@x.io", details: "I can give APEX a 15% referral cut", leadId: "8" }, "sales_pitch"],
  ["internal email", { name: "Jared B", email: "jared@apexdraftingservices.com", phone: "4359903556", leadId: "9" }, "internal_email"],
];
for (const [label, lead, reason] of spamCases) {
  const c = classifyLead(parseLeadBody(leadBody(lead)));
  assert(c.verdict === "spam" && c.reasons.includes(reason), `spam rule: ${label}`, c);
}
const noEmail = classifyLead({ ...p, email: null });
assert(noEmail.verdict === "spam" && noEmail.reasons.includes("invalid_email"), "missing email is spam");
// mismatched name/email is NOT spam (Jared: "i still want those leads to be emailed")
const mismatch = classifyLead(parseLeadBody(leadBody({ name: "Thomas Davis", email: "jacray9@msn.com", phone: "5125550134", projectType: "Addition", leadId: "10" })));
assert(mismatch.verdict === "ok", "name/email mismatch still ok", mismatch);

// --- exact client-facing wording ---
assert(firstNameOf("Ava Martin") === "Ava" && firstNameOf("  edward a white") === "Edward" && firstNameOf("AVA") === "Ava" && firstNameOf("DeShawn Lee") === "DeShawn", "first name");
assert(firstNameOf("") === "" && firstNameOf(null) === "", "empty first name");
// verbatim from Jared's Sent mail (reply to the 2026-11-17 11:36 AM lead, Gmail message 1a1ead9effa84374)
const SENT_VERBATIM =
  "Hi Ava,\n\nThank you for choosing APEX Drafting! We got your request and would love to hear more about your project.\n\nWhen would be a good time for us to give you a call? If you'd rather stick with email, just reply and tell us a little more about your job, like the type of project, where it is, roughly how big it is, and when you're hoping to have drawings.\n\nWe look forward to working with you.\n\nBest,\nJared\nAPEX Drafting";
assert(renderAutoReply("Ava") === SENT_VERBATIM, "auto-reply body matches the sent template byte for byte");
assert(AUTO_REPLY_SUBJECT === "Thank you for contacting APEX Drafting" && AUTO_REPLY_FROM_NAME === "Jared Bistline" && AUTO_REPLY_CC === "reuben@apexdraftingservices.com", "subject / from name / cc");
assert(renderAutoReply("").startsWith("Hi there,\n\n"), "no-name fallback");
assert(
  renderIcSms("Maggie") ===
    "Hi Maggie, this is Jared with Apex Drafting. We just emailed you the Initial Concept for your project. Please take a look and reply to the email with any changes or questions. Thank you!",
  "IC SMS exact text"
);

// --- modes and windows ---
assert(parseMode(undefined) === "log" && parseMode("") === "log" && parseMode("LIVE") === "live" && parseMode("live ") === "live" && parseMode("yes") === "log" && parseMode("off") === "off", "mode parsing defaults to log");
const wed10 = new Date("2026-11-18T17:00:00Z"); // 10:00 MST Wednesday
assert(denverParts(wed10).weekday === 3 && denverParts(wed10).hour === 10, "denver parts", denverParts(wed10));
assert(inReplyWindow(wed10) && inIcTextWindow(wed10), "Wed 10am in both windows");
assert(!inReplyWindow(new Date("2026-11-18T13:59:00Z")) && inReplyWindow(new Date("2026-11-18T14:00:00Z")), "reply window opens 7:00 MST");
assert(inReplyWindow(new Date("2026-11-19T01:59:00Z")) && !inReplyWindow(new Date("2026-11-19T02:00:00Z")), "reply window closes 7:00 PM MST");
const sat = new Date("2026-11-21T17:00:00Z");
assert(inReplyWindow(sat) && !inIcTextWindow(sat), "Saturday: replies yes, IC text no");
assert(!inIcTextWindow(new Date("2026-11-18T14:59:00Z")) && inIcTextWindow(new Date("2026-11-18T15:00:00Z")), "IC opens 8:00 MST");
assert(inIcTextWindow(new Date("2026-11-19T00:59:00Z")) && !inIcTextWindow(new Date("2026-11-19T01:00:00Z")), "IC closes 6:00 PM MST");

console.log("OK: lead parser, spam filter, templates, windows");
