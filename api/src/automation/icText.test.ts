import { db } from "../db.ts";
import { IC_LABEL, isDrafterInitialConcept, outsideRecipients, runIcTextJob, type IcDeps } from "./icText.ts";
import { addSuppression } from "./smsGuard.ts";
import { assert, FakeMail, fakeNotion, fakeQuo, icMail, len } from "./testkit.ts";

delete process.env.NOTION_TOKEN;
delete process.env.QUO_API_KEY;
const WED_10AM = new Date("2026-11-18T17:00:00Z");
const MAIL_AT = "2026-11-18T16:30:00Z"; // 9:30 AM MST
let now = WED_10AM;

const notion = fakeNotion([
  { id: "r-maggie", name: "Maggie Kelly", email: "maggie@homemail.net", phone: "+19492953089", status: "Information Gathered" },
  { id: "r-dup1", name: "Dupe One", email: "dupe@homemail.net", phone: "+15125550201" },
  { id: "r-dup2", name: "Dupe Two", email: "dupe@homemail.net", phone: "+15125550202" },
  { id: "r-vanessa", name: "Vanessa Lindskog", email: "vanessa@homemail.net", phone: "+15204656673" },
  { id: "r-stop", name: "Stan Stopper", email: "stan@homemail.net", phone: "+15125550203" },
  { id: "r-stopthread", name: "Sue Thread", email: "sue@homemail.net", phone: "+15125550204" },
  { id: "r-recent", name: "Rita Recent", email: "rita@homemail.net", phone: "+15125550205" },
  { id: "r-nophone", name: "Nick Nophone", email: "nick@homemail.net" },
  { id: "r-lost", name: "Lou Lost", email: "lou@homemail.net", phone: "+15125550206", status: "Lost" },
  { id: "r-down", name: "Quincy Quodown", email: "quincy@homemail.net", phone: "+15125550207" },
  { id: "r-night", name: "Nina Night", email: "nina@homemail.net", phone: "+15125550208" },
  { id: "r-old", name: "Olga Older", email: "olga@homemail.net", phone: "+15125550209" },
]);
const quo = fakeQuo({
  "+19492953089": [{ id: "m1", direction: "outgoing", text: "Following up", createdAt: "2026-11-10T10:00:00Z" }],
  "+15125550203": [],
  "+15125550204": [{ id: "m2", direction: "incoming", text: "STOP", createdAt: "2026-11-02T10:00:00Z" }],
  "+15125550205": [{ id: "m3", direction: "outgoing", text: "Just sent over the initial concept.", createdAt: "2026-11-18T15:30:00Z" }],
  "+15125550206": [],
  "+15125550208": [],
  "+15125550209": [],
});
addSuppression("5125550203", "stop_keyword", "webhook", "test"); // Stan is in the suppression table

const mail = new FakeMail();
const pushes: string[] = [];
const deps = (): Partial<IcDeps> => ({
  mail,
  notion: { token: "t", dataSourceId: "ds" },
  quoApiKey: "quo-key",
  fetchImpl: ((url: any, init: any) => (String(url).includes("notion.com") ? notion.impl(url, init) : quo.impl(url, init))) as typeof fetch,
  now: () => now,
  fromNumber: "+14359903556",
  suppressionReady: async () => true,
  push: async (t: string, b: string) => (pushes.push(`${t}|${b}`), true),
});

// ---- classification helpers ----
const fresh = icMail({ key: "<k0>", subject: "Maggie Kelly Initial Concept", date: MAIL_AT, to: ["jared@apexdraftingservices.com", "maggie@homemail.net"] });
assert(isDrafterInitialConcept(fresh), "drafter IC recognised");
assert(!isDrafterInitialConcept({ ...fresh, subject: "Re: Maggie Kelly Initial Concept" }), "reply ignored");
assert(!isDrafterInitialConcept({ ...fresh, subject: "Fwd: Maggie Kelly Initial Concept" }) && !isDrafterInitialConcept({ ...fresh, subject: "FW: x Initial Concept" }), "forward ignored");
assert(!isDrafterInitialConcept({ ...fresh, inReplyTo: "<abc>" }), "threaded reply ignored");
assert(!isDrafterInitialConcept({ ...fresh, from: "jared@apexdraftingservices.com" }), "Jared's own mail ignored");
assert(!isDrafterInitialConcept({ ...fresh, from: "someone@gmail.com" }), "outside sender ignored");
assert(!isDrafterInitialConcept({ ...fresh, subject: "City review" }), "needs 'Initial Concept' in subject");
assert(JSON.stringify(outsideRecipients({ ...fresh, to: ["Jared@apexdraftingservices.com", "A@x.com"], cc: ["a@x.com", "office@apexdraftingservices.com"] })) === JSON.stringify(["a@x.com"]), "outside recipients deduped");

const send = (k: string, subj: string, client: string | null, extra: Record<string, unknown> = {}) =>
  icMail({ key: `<${k}>`, subject: subj, date: MAIL_AT, to: client ? ["jared@apexdraftingservices.com", client] : ["jared@apexdraftingservices.com"], ...(extra as object) });

mail.messages = [
  send("ok", "Maggie Kelly Sire Plan Initial concept", "maggie@homemail.net"),
  send("noclient", "Mani B MEP Initial Concept", null),
  send("nomatch", "Zed Nobody Initial Concept", "zed@homemail.net"),
  send("dupe", "Dupe Initial Concept", "dupe@homemail.net"),
  send("blocked", "Vanessa Lindskog Initial Concept", "vanessa@homemail.net"),
  send("suppressed", "Stan Stopper Initial Concept", "stan@homemail.net"),
  send("stopthread", "Sue Thread Initial Concept", "sue@homemail.net"),
  send("recent", "Rita Recent Initial Concept", "rita@homemail.net"),
  send("nophone", "Nick Nophone Initial Concept", "nick@homemail.net"),
  send("lost", "Lou Lost Initial Concept", "lou@homemail.net"),
  send("reply", "Re: Maggie Kelly Initial Concept", "maggie@homemail.net"),
  send("labeled", "Maggie Kelly Initial Concept 2", "maggie@homemail.net", { labels: [IC_LABEL] }),
  send("old", "Olga Older Initial Concept", "olga@homemail.net", { date: "2026-11-15T10:00:00Z" }),
];

// ================= LOG MODE =================
const log = await runIcTextJob({ mode: "log", deps: deps() });
const st = (k: string) => log.outcomes.find((o) => o.key === `<${k}>`);
assert(len(quo.sends) === 0 && len(mail.labelAdds) === 0, "log mode texts and labels nothing");
assert(st("ok")?.status === "logged_would_send", "clear-cut case: would send", st("ok"));
const expectFlag = (res: typeof log, k: string, reason: string) => assert(res.outcomes.find((o) => o.key === `<${k}>`)?.status === "flagged" && res.outcomes.find((o) => o.key === `<${k}>`)?.reason === reason, `flag ${k} -> ${reason}`, res.outcomes.find((o) => o.key === `<${k}>`));
expectFlag(log, "noclient", "no_client_on_email");
expectFlag(log, "nomatch", "no_notion_match");
expectFlag(log, "dupe", "multiple_notion_rows");
expectFlag(log, "blocked", "hard_blocklist_name");
expectFlag(log, "suppressed", "suppressed_stop_keyword");
expectFlag(log, "stopthread", "client_sent_stop");
expectFlag(log, "recent", "recent_text_within_3h");
expectFlag(log, "nophone", "no_valid_phone");
expectFlag(log, "lost", "row_status_lost");
expectFlag(log, "old", "stale_email");
assert(!st("reply") && !st("labeled"), "replies/forwards and already-labeled threads are ignored");
const wouldText = JSON.parse((db.prepare(`SELECT detail FROM automation_log WHERE event = 'would_send_ic_text'`).get() as { detail: string }).detail);
assert(wouldText.content === "Hi Maggie, this is Jared with Apex Drafting. We just emailed you the Initial Concept for your project. Please take a look and reply to the email with any changes or questions. Thank you!", "would-send has the exact SMS", wouldText);
assert(wouldText.from === "+14359903556" && wouldText.phoneLast4 === "3089", "from number and client");
assert(!!db.prepare(`SELECT 1 FROM sms_suppression WHERE phone = '5125550204' AND source = 'scan'`).get(), "STOP found in the live thread is added to the suppression table");
const log2 = await runIcTextJob({ mode: "log", deps: deps() });
assert(log2.outcomes.length === 0, "log mode does not re-log");
assert(pushes.length === 0, "log mode never pushes");

// ================= LIVE MODE =================
const live = await runIcTextJob({ mode: "live", deps: deps() });
const lv = (k: string) => live.outcomes.find((o) => o.key === `<${k}>`);
assert(lv("ok")?.status === "sent", "live: clear-cut case is texted", lv("ok"));
assert(len(quo.sends) === 1, "exactly one SMS sent", quo.sends.length);
const sms = quo.sends[0]!;
assert(sms.auth === "quo-key", "raw API key auth header");
assert(sms.body.to[0] === "+19492953089" && sms.body.from === "+14359903556", "to/from", sms.body);
assert(sms.body.content === wouldText.content, "live SMS equals the logged one");
assert(len(mail.labelAdds) === 1 && mail.labelAdds[0]!.label === "IC Text Sent" && mail.labelAdds[0]!.key === "<ok>", "thread labeled IC Text Sent");
for (const k of ["noclient", "nomatch", "dupe", "blocked", "suppressed", "stopthread", "recent", "nophone", "lost"]) {
  assert(lv(k)?.status === "flagged", `live still flags ${k}`, lv(k));
}
assert(lv("old")?.status === "skipped_stale", "email logged in log mode and now stale is quietly skipped, not texted", lv("old"));
assert(len(pushes) === 1 && pushes[0]!.startsWith("IC text: needs review"), "live pushes flags once", pushes);
const again = await runIcTextJob({ mode: "live", deps: deps() });
assert(again.outcomes.length === 0 && len(quo.sends) === 1, "never texts the same email twice");

// ================= LIVE: Quo lookup failure, windows =================
mail.messages = [
  send("qdown", "Quincy Quodown Initial Concept", "quincy@homemail.net"),
  send("night", "Nina Night Initial Concept", "nina@homemail.net"),
];
quo.state.failMessages = true;
const down1 = await runIcTextJob({ mode: "live", deps: deps() });
assert(down1.outcomes.every((o) => o.status === "pending") && len(quo.sends) === 1, "Quo lookup failure: nothing sent, retried later", down1.outcomes);
await runIcTextJob({ mode: "live", deps: deps() });
const down3 = await runIcTextJob({ mode: "live", deps: deps() });
assert(down3.outcomes.every((o) => o.status === "flagged" && o.reason === "quo_lookup_failed") && len(quo.sends) === 1, "after 3 failed lookups it flags for review and still never sends", down3.outcomes);
quo.state.failMessages = false;

mail.messages = [send("night2", "Nina Night Initial Concept 2", "nina@homemail.net"), send("sat", "Olga Older Initial Concept 3", "olga@homemail.net")];
now = new Date("2026-11-19T02:30:00Z"); // 7:30 PM MST Wednesday: after 6 PM
const late = await runIcTextJob({ mode: "live", deps: deps() });
assert(late.outcomes.find((o) => o.key === "<night2>")?.status === "pending" && len(quo.sends) === 1, "after 6 PM: waits", late.outcomes);
now = new Date("2026-11-19T16:00:00Z"); // 9:00 AM Thursday
mail.messages = mail.messages.map((m) => ({ ...m, date: new Date("2026-11-19T02:00:00Z") }));
const nextDay = await runIcTextJob({ mode: "live", deps: deps() });
assert(nextDay.outcomes.find((o) => o.key === "<night2>")?.status === "sent" && len(quo.sends) === 3, "sends next morning inside the window", nextDay.outcomes);

// Saturday: weekdays only
mail.messages = [send("weekend", "Nina Night Initial Concept 4", "nina@homemail.net", { date: "2026-11-21T16:00:00Z" })];
now = new Date("2026-11-21T17:00:00Z");
const quoSendsBefore = quo.sends.length;
quo.state.failSend = false;
const weekend = await runIcTextJob({ mode: "live", deps: deps() });
assert(weekend.outcomes[0]?.status === "pending" && String(weekend.outcomes[0]?.reason).includes("weekday"), "Saturday: waits for a weekday", weekend.outcomes);
assert(len(quo.sends) === quoSendsBefore, "no weekend text");

// SMS API failure -> flagged, not retried
now = new Date("2026-11-19T16:00:00Z");
notion.rows.push({ id: "r-fail", name: "Finn Failure", email: "finn@homemail.net", phone: "+15125550210" });
mail.messages = [send("smsfail", "Finn Failure Initial Concept", "finn@homemail.net", { date: "2026-11-19T15:00:00Z" })];
quo.state.failSend = true;
const sf = await runIcTextJob({ mode: "live", deps: deps() });
assert(sf.outcomes[0]?.status === "flagged" && sf.outcomes[0]?.reason === "sms_send_failed", "send failure flagged", sf.outcomes);
quo.state.failSend = false;
assert((await runIcTextJob({ mode: "live", deps: deps() })).outcomes.length === 0, "failed send is not retried (at-most-once)");

// not ready / misconfigured
assert((await runIcTextJob({ mode: "live", deps: { ...deps(), suppressionReady: async () => false } })).skipped === "suppression list not ready", "suppression list not ready -> no run");
assert((await runIcTextJob({ mode: "live", deps: { ...deps(), mail: null } })).skipped === "gmail not configured", "no Gmail secret");
mail.messages = [send("noquo", "Zed Nobody Initial Concept 9", "maggie@homemail.net", { date: "2026-11-19T15:00:00Z" })];
const noQuo = await runIcTextJob({ mode: "live", deps: { ...deps(), quoApiKey: undefined } });
assert(noQuo.outcomes[0]?.reason === "quo_not_configured", "no Quo key -> flagged, not sent");
assert((await runIcTextJob({ mode: "off", deps: deps() })).skipped === "mode off", "off");
assert(mail.searches[0]!.includes('subject:"Initial Concept"') && mail.searches[0]!.includes("-label:IC-Text-Sent"), "query excludes IC Text Sent label", mail.searches[0]);

console.log("OK: IC text job (log inert; live only for clear-cut cases; every guard flags instead of sending)");
