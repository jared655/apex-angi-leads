import { seedUsers } from "./auth.ts";
import { commitCsv } from "./adminApi.ts";
import { db } from "./db.ts";
import {
  claimLead,
  claimUploadedLeads,
  getLead,
  insertNormalizedLead,
  listMine,
  listUnclaimed,
  listUploaded,
  UPLOADED_CLAIM_BATCH,
} from "./leads.ts";
import { webDialerSnapshot } from "./webDialer.ts";

seedUsers();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) fail(message);
}

db.prepare(
  `INSERT INTO users (id, email, password_hash, display_name, expo_push_token, created_at, role, status, first_name, sign_name)
   VALUES ('user_rep', 'rep-upload@apexdrafting.local', 'x', 'Rep Upload', NULL, ?, 'rep', 'active', 'Rep', 'Rep')`
).run(new Date().toISOString());

const angi = insertNormalizedLead({
  externalId: `angi-inbox-${Date.now()}`,
  customerName: "Angi Homeowner",
  phone: "8015557101",
  state: "CO",
  source: "angi-poll",
  createdAt: "2026-01-01T00:00:00.000Z",
}).lead;

const angiCsv = insertNormalizedLead({
  externalId: `angi-export-${Date.now()}`,
  customerName: "Angi Export",
  phone: "8015557102",
  state: "AZ",
  source: "angi-csv",
  createdAt: "2026-01-02T00:00:00.000Z",
}).lead;

const taggedUpload = insertNormalizedLead({
  externalId: `csv-legacy-${Date.now()}`,
  customerName: "Legacy Upload Id",
  phone: "8015557103",
  state: "ID",
  source: "angi",
  createdAt: "2026-01-03T00:00:00.000Z",
}).lead;

for (let i = 0; i < 25; i += 1) {
  const phone = `801555${(7200 + i).toString()}`;
  insertNormalizedLead({
    externalId: `csv-${phone}`,
    customerName: `Upload ${String(i).padStart(2, "0")}`,
    phone,
    state: "UT",
    source: "csv",
    createdAt: new Date(Date.UTC(2026, 0, 10, 0, 0, i)).toISOString(),
  });
}

assert(listUnclaimed().some((lead) => lead.id === angi.id), "angi poll stays in New Leads by Angi");
assert(listUnclaimed().some((lead) => lead.id === angiCsv.id), "angi export csv stays in New Leads by Angi");
assert(!listUnclaimed().some((lead) => lead.id === taggedUpload.id), "csv- external id is not in the Angi inbox");
assert(listUploaded().some((lead) => lead.id === taggedUpload.id), "csv- external id is an uploaded lead");
assert(listUploaded().length === 26, "25 csv rows plus the csv- id");
assert(listUploaded().every((lead) => lead.inbox === "upload"), "uploaded inbox flag");
assert(listUnclaimed().every((lead) => lead.inbox === "angi"), "angi inbox flag");

const repView = listUploaded("user_rep").find((lead) => lead.customerName === "Upload 24");
assert(repView && repView.phone === null && repView.state === "UT", "reps still see only name and state");
assert(repView.customerName === "Upload 24", "newest upload is first");

const newest = listUploaded().find((lead) => lead.customerName === "Upload 24");
assert(newest, "newest upload exists");
assert(claimLead(newest.id, "user_jared").ok, "single claim still works on an uploaded lead");
const afterSingle = getLead(newest.id);
assert(afterSingle?.stage === "claimed" && afterSingle.needs_follow_up === 0 && afterSingle.claimed_by === "user_jared", "single claim is Active");
assert(!listUploaded().some((lead) => lead.id === newest.id), "claimed upload leaves the bucket");

const batch = claimUploadedLeads("user_jared", 100);
assert(batch.claimed === UPLOADED_CLAIM_BATCH, "take 20 caps at 20");
assert(new Set(batch.leads.map((lead) => lead.id)).size === 20, "batch ids are unique");
assert(!batch.leads.some((lead) => lead.id === newest.id), "already claimed lead is not taken again");
for (const lead of batch.leads) {
  const row = getLead(lead.id);
  assert(row?.stage === "claimed" && row.claimed_by === "user_jared" && row.needs_follow_up === 0, "batch lead is Active for Jared");
  assert(lead.phone, "claimer sees the phone after the batch claim");
}
assert(listMine("user_jared").filter((lead) => lead.customerName.startsWith("Upload")).length === 21, "claimed uploads are on the claimer's list");

const second = claimUploadedLeads("user_reuben", 20);
assert(second.claimed === 5, "second person gets only what is left");
const overlap = second.leads.filter((lead) => batch.leads.some((taken) => taken.id === lead.id));
assert(overlap.length === 0, "two people cannot take the same leads");
assert(second.leads.every((lead) => getLead(lead.id)?.claimed_by === "user_reuben"), "remainder belongs to Reuben");
assert(listUploaded().length === 0, "uploaded bucket is empty");
assert(listUnclaimed().some((lead) => lead.id === angi.id), "angi leads were not claimed with the upload batch");
assert(claimUploadedLeads("user_jared", 20).claimed === 0, "empty bucket claims nothing");

const committed = commitCsv("Name,Phone,State\nAdmin Upload,8015557300,NV\n");
assert(committed.created === 1, "admin csv upload creates a lead");
const uploadedNow = listUploaded();
assert(uploadedNow.some((lead) => lead.customerName === "Admin Upload"), "admin upload lands in Uploaded Leads");
assert(!listUnclaimed().some((lead) => lead.customerName === "Admin Upload"), "admin upload does not land in New Leads by Angi");

const snap = await webDialerSnapshot("user_reuben");
assert(snap.lists.uploaded.some((lead) => lead.name === "Admin Upload" && !lead.phone), "web dialer hides the phone until claim");
assert(!snap.lists.unclaimed.some((lead) => lead.name === "Admin Upload"), "web dialer keeps the upload out of the Angi list");
assert(second.leads.every((lead) => snap.lists.active.some((row) => row.id === lead.id)), "Reuben's batch is Active");

// Uploaded Didn't Answer: uploaded leads marked Didn't Answer get their own dialer list.
const upNa = second.leads[0];
const angiNa = claimLead(angi.id, "user_reuben");
assert(angiNa.ok, "reuben claims an Angi lead");
db.prepare("UPDATE leads SET stage = 'no_answer' WHERE id IN (?, ?)").run(upNa.id, angi.id);
const split = await webDialerSnapshot("user_reuben");
assert(!("uploaded_no_answer" in split.lists) && !("website_no_answer" in split.lists), "only one Didn't Answer list exists");
const naUp = split.lists.no_answer.find((lead) => lead.id === upNa.id);
const naAngi = split.lists.no_answer.find((lead) => lead.id === angi.id);
assert(naUp && naUp.source === "Uploaded", "uploaded lead marked Didn't Answer is in Didn't Answer, labeled Uploaded");
assert(naAngi && naAngi.source === "Angi", "Angi lead marked Didn't Answer is in Didn't Answer, labeled Angi");
assert(split.counts.no_answer === split.lists.no_answer.length, "Didn't Answer count matches its list");
assert(split.lists.no_answer.every((lead) => lead.listName === "no_answer" && lead.source), "every Didn't Answer lead has a source label");
// One New Leads list holds every source, labeled, and adds up.
assert(split.lists.new_leads.length === split.lists.unclaimed.length + split.lists.uploaded.length + split.lists.website.length, "New Leads is the sum of all sources");
assert(split.lists.new_leads.every((lead) => lead.source), "every New Lead has a source label");
assert(split.lists.new_leads.some((lead) => lead.source === "Uploaded") && split.counts.new_leads === split.lists.new_leads.length, "New Leads count matches and includes uploaded leads");

console.log("OK: uploaded leads are a separate inbox and Take 20 claims them onto Active");
