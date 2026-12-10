import { claimLead, insertNormalizedLead, markNoAnswer, followUpLead, markActive, isFirstOutreach } from "./leads.ts";
import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import { firstContactMessageBody, firstNameForText } from "./quo.ts";

seedUsers();
function fail(m: string, extra?: unknown): never {
  console.error("FAIL:", m, extra ?? "");
  process.exit(1);
}
function eq(a: unknown, b: unknown, m: string) {
  if (a !== b) fail(`${m}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);
}

// --- first-name + fallback ---
eq(firstNameForText("Jay Govil"), "Jay", "plain");
eq(firstNameForText("  MARIO   MARTINEZ "), "Mario", "upper-case");
eq(firstNameForText("Smith, John"), "John", "last, first");
eq(firstNameForText("McDonald Ray"), "McDonald", "mixed case kept");
eq(firstNameForText(""), "", "blank");
eq(firstNameForText(null), "", "null");
eq(firstNameForText("J"), "", "initial");
eq(firstNameForText("Unknown"), "", "unknown");
eq(firstNameForText("Ace Builders LLC"), "", "business");
eq(firstNameForText("1234"), "", "digits");

const delete_env = () => { delete process.env.QUO_FIRST_CONTACT_MESSAGE; };
delete_env();
const withName = firstContactMessageBody("Jay Govil");
const noName = firstContactMessageBody("");
const EXPECTED =
  "Hi Jay, it's Jared with APEX Drafting. I tried reaching you about your project request, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.";
eq(withName, EXPECTED, "exact option B text with name");
eq(noName, EXPECTED.replace("Hi Jay,", "Hi there,"), "exact option B text with fallback");
eq(firstContactMessageBody("Ace Builders LLC").startsWith("Hi there, it's Jared"), true, "business name falls back");
if (/\{|\}/.test(withName + noName)) fail("unreplaced placeholder");
if (/Hi ,/.test(noName)) fail("empty-name artifact");

// --- first vs repeat detection through the real markNoAnswer ---
function newLead(name: string) {
  const { lead } = insertNormalizedLead({
    externalId: `fc-${name}-${Math.random()}`,
    customerName: name,
    phone: "555-0100",
    city: "Austin",
    state: "TX",
    service: "Remodel",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  if (!claimLead(lead.id, "user_jared").ok) fail("claim");
  return lead;
}
const a = newLead("Ann Example");
if (!isFirstOutreach(a.id)) fail("fresh claimed lead should be first outreach");
const r1 = await markNoAnswer(a.id, "user_jared", "Voicemail (Apex Dialer)");
if ("error" in r1) fail("first markNoAnswer", r1);
const ev = db.prepare("SELECT type, note FROM lead_events WHERE lead_id = ? AND type LIKE 'sms_%'").all(a.id) as Array<{ type: string; note: string }>;
if (!ev.some((e) => /first-contact text/.test(e.note))) fail("first send not tagged first-contact", ev);
if (isFirstOutreach(a.id)) fail("after no_answer it must not be first anymore");

// repeat path: no_answer -> follow-up -> active -> no_answer again is NOT first
followUpLead(a.id, "user_jared", "fu", "2099-01-01");
markActive(a.id, "user_jared", "back");
const r2 = await markNoAnswer(a.id, "user_jared", "Voicemail again");
if ("error" in r2) fail("repeat markNoAnswer", r2);
const ev2 = db.prepare("SELECT note FROM lead_events WHERE lead_id = ? AND type LIKE 'sms_%' ORDER BY created_at").all(a.id) as Array<{ note: string }>;
if (ev2.length !== 2 || /first-contact/.test(ev2[1]!.note)) fail("repeat attempt must use legacy text path", ev2);

// --- 10 new Active leads in one session: each gets its OWN named text, exactly once ---
process.env.QUO_API_KEY = "test-key-not-real";
const sent: Array<{ to: string[]; content: string; from: string }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  sent.push(JSON.parse(String(init?.body)));
  return new Response("{}", { status: 202 });
}) as typeof fetch;

const names = ["Jay Govil", "MARIO MARTINEZ", "Smith, Susan", "Elijah Sellers", "Priya Patel", "Luis Forero", "Ann-Marie Cole", "Tom O'Neil", "Ace Builders LLC", "Raul Castro"];
const firsts = ["Jay", "Mario", "Susan", "Elijah", "Priya", "Luis", "Ann-Marie", "Tom", "there", "Raul"];
const batch = names.map((n, i) => {
  const { lead } = insertNormalizedLead({
    externalId: `ten-${i}-${Math.random()}`,
    customerName: n,
    phone: `801-555-02${String(i).padStart(2, "0")}`,
    city: "Austin",
    state: "TX",
    service: "Remodel",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  if (!claimLead(lead.id, "user_jared").ok) fail("claim batch lead");
  return lead;
});
// Half back-to-back, half concurrent, to prove no shared state leaks between leads.
for (const lead of batch.slice(0, 5)) {
  const r = await markNoAnswer(lead.id, "user_jared", "Voicemail (Apex Dialer)");
  if ("error" in r) fail("batch markNoAnswer", r);
  eq(r.sms.status, "sent", "sms status");
}
const rest = await Promise.all(batch.slice(5).map((l) => markNoAnswer(l.id, "user_jared", "Voicemail (Apex Dialer)")));
for (const r of rest) if ("error" in r || r.sms.status !== "sent") fail("concurrent markNoAnswer", r);
globalThis.fetch = realFetch;

eq(sent.length, 10, "exactly one text per lead");
for (let i = 0; i < 10; i++) {
  const want = `Hi ${firsts[i]}, it's Jared with APEX Drafting. I tried reaching you about your project request, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.`;
  const msg = sent.find((m) => m.to[0] === `+18015550${200 + i}`);
  if (!msg) fail(`no text sent to lead ${i}`);
  eq(msg.content, want, `lead ${i} (${names[i]}) text`);
  eq(msg.from, "+14359903556", "sent from Jared's line");
}
eq(new Set(sent.map((m) => m.to[0])).size, 10, "ten distinct recipients");
// A second voicemail on one of them is NOT first contact any more.
sent.length = 0;
globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => { sent.push(JSON.parse(String(init?.body))); return new Response("{}", { status: 202 }); }) as typeof fetch;
db.prepare("UPDATE leads SET stage = 'claimed' WHERE id = ?").run(batch[0]!.id);
await markNoAnswer(batch[0]!.id, "user_jared", "again");
globalThis.fetch = realFetch;
if (sent.length !== 1 || !/it's Jared with APEX Drafting\. I tried reaching you about your project request, sorry I missed you!/.test(sent[0]!.content)) fail("repeat must use text B", sent);

console.log("OK: first-contact text — name/fallback, first-vs-repeat, and 10-lead run");
