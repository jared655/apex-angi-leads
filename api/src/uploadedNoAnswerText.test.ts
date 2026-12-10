import { claimLead, insertNormalizedLead, markNoAnswer } from "./leads.ts";
import { seedUsers } from "./auth.ts";

seedUsers();
process.env.QUO_API_KEY = "test-key-not-real";
function fail(m: string, extra?: unknown): never {
  console.error("FAIL:", m, extra ?? "");
  process.exit(1);
}
function eq(a: unknown, b: unknown, m: string) {
  if (a !== b) fail(`${m}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);
}
const sent: Array<{ content: string }> = [];
globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
  sent.push(JSON.parse(String(init?.body)));
  return new Response("{}", { status: 202 });
}) as typeof fetch;

function lead(name: string, externalId: string, source: string) {
  const { lead } = insertNormalizedLead({
    externalId, customerName: name, phone: "8015550100", city: "Provo", state: "UT",
    service: "Permit", source, createdAt: new Date().toISOString(),
  });
  if (!claimLead(lead.id, "user_jared").ok) fail("claim " + name);
  return lead;
}

const UPLOADED =
  "Hi Rachel, this is Jared with APEX Drafting. We received your information from the building department regarding your recent permit. We specialize in permit-ready drafting and design, and we'd be glad to help you move your project forward. Do you currently have someone handling your plans, or would you like us to put together a quote for you?";
const ANGI =
  "Hi Ann, it's Jared with APEX Drafting. I tried reaching you about your project request, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.";

const up = lead("Rachel O Goeckeritz", `csv-${Math.random()}`, "csv");
let r = await markNoAnswer(up.id, "user_jared", "Didn't answer");
if ("error" in r) fail("uploaded markNoAnswer", r);
eq(sent.length, 1, "uploaded sends one text");
eq(sent[0]!.content, UPLOADED, "uploaded lead gets the permit-lead text");

const angi = lead("Ann Example", `angi-${Math.random()}`, "angi-poll");
r = await markNoAnswer(angi.id, "user_jared", "Didn't answer");
if ("error" in r) fail("angi markNoAnswer", r);
eq(sent.length, 2, "angi sends one text");
eq(sent[1]!.content, ANGI, "angi lead keeps text B");

const angiCsv = lead("Carl Csv", `export-${Math.random()}`, "angi-csv");
r = await markNoAnswer(angiCsv.id, "user_jared", "Didn't answer");
if ("error" in r) fail("angi-csv markNoAnswer", r);
eq(sent[2]!.content, ANGI.replace("Hi Ann,", "Hi Carl,"), "angi export lead keeps text B");

console.log("OK: uploaded leads get the permit-lead text; Angi leads keep text B");
