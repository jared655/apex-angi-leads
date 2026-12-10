import { createRequire } from "node:module";
import { seedUsers } from "./auth.ts";
import { commitCsv, previewCsv } from "./adminApi.ts";
import { db } from "./db.ts";
import { claimLead, getLead, insertNormalizedLead, listMine, listUploaded } from "./leads.ts";
import { markLeadPhoneBad, restoreBadPhone } from "./leads.ts";
import { collectPhones, isPhoneHeader, splitPhoneField } from "./phones.ts";
import { resetWebDialerSessions, webDialerBadPhone, webDialerRestoreBadPhone, webDialerSnapshot } from "./webDialer.ts";

seedUsers();
resetWebDialerSessions();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) fail(message);
}

assert(splitPhoneField("801-555-0100; 801-555-0199 / 801-555-0188, 801-555-0177").length === 4, "splits comma semicolon and slash");
assert(splitPhoneField("801-555-0100 or 801-555-0101").length === 2, "splits the word or");
assert(collectPhones(["(801) 555-0100", "8015550100 / 801-555-0102"]).length === 2, "dedupes the same number across a cell and a column");
assert(isPhoneHeader("Phone 2") && isPhoneHeader("Alt Phone") && isPhoneHeader("Mobile") && !isPhoneHeader("Phone Type"), "phone column names");

const single = commitCsv("name,phone,state\nSolo Owner,801-555-2101,UT\n", { name: "name", phone: "phone", state: "state" });
assert(single.created === 1, "single-number row still imports");
const solo = listUploaded().find((lead) => lead.customerName === "Solo Owner");
assert(solo?.phone === "801-555-2101", "primary phone is unchanged for one number");
assert(solo?.phones?.length === 1 && solo.phones[0] === "801-555-2101", "one stored number");

const csv = [
  "name,phone,phone 2,alt phone,state,project",
  'Pat Permit,"801-555-3101; 801-555-3102",801-555-3103,(801) 555-3101,CO,Addition',
  "Other Person,801-555-3102, , ,AZ,Deck",
  "Blank Phone,,,,,UT",
].join("\n");
const preview = previewCsv(csv);
assert(preview.rows[0]?.phones.length === 3, "cell plus extra columns, duplicate inside the row dropped");
assert(preview.rows[1]?.duplicate === true, "a later row that shares any number stays out");
assert(preview.rows[2]?.phones.length === 0 && !preview.rows[2]?.error, "a row with no phone still imports");
const committed = commitCsv(csv);
assert(committed.created === 2 && committed.duplicates === 1, "created the multi-number lead and the no-phone lead");
const pat = listUploaded().find((lead) => lead.customerName === "Pat Permit");
assert(pat && pat.phone === "801-555-3101", "first number stays in phone");
assert(pat?.phones?.join("|") === "801-555-3101|801-555-3102|801-555-3103", "all three numbers stored in order");

const claimed = claimLead(pat!.id, "user_jared");
assert(claimed.ok && claimed.lead.phones?.length === 3, "claim keeps every number");
const removed = markLeadPhoneBad(pat!.id, "user_jared", "801-555-3102");
assert(!("error" in removed) && removed.remaining.length === 2 && removed.leadMoved === false, "removing one number leaves the lead");
assert(getLead(pat!.id)?.stage === "claimed" && getLead(pat!.id)?.phone === "801-555-3101", "lead stays Active on the first remaining number");
const again = markLeadPhoneBad(pat!.id, "user_jared", "(801) 555-3101");
assert(!("error" in again), "second number removed");
const last = markLeadPhoneBad(pat!.id, "user_jared", "801-555-3103");
assert(!("error" in last) && last.leadMoved === true, "last number moves the lead");
assert(getLead(pat!.id)?.stage === "bad_phone" && !getLead(pat!.id)?.phone, "lead left the calling lists");
assert(!listMine("user_jared").some((lead) => lead.id === pat!.id), "not on Active");
assert(!listUploaded().some((lead) => lead.id === pat!.id), "not in Uploaded Leads");

const legacy = insertNormalizedLead({
  externalId: `angi-one-${Date.now()}`,
  customerName: "Legacy One Number",
  phone: "8015554101",
  state: "UT",
  source: "angi-poll",
  createdAt: new Date().toISOString(),
}).lead;
db.prepare("DELETE FROM lead_phones WHERE lead_id = ?").run(legacy.id);
db.prepare("UPDATE leads SET stage = 'claimed', claimed_by = 'user_jared', claimed_at = ? WHERE id = ?").run(new Date().toISOString(), legacy.id);
const legacyBad = markLeadPhoneBad(legacy.id, "user_jared", "801-555-4101");
assert(!("error" in legacyBad) && legacyBad.leadMoved, "an old single-number lead can be marked bad without a phone row");

const snap = await webDialerSnapshot("user_jared");
const badRows = snap.lists.bad_phone || [];
assert(badRows.some((row) => row.leadId === pat!.id && (row.phone || "").includes("3102") && row.name === "Pat Permit"), "bucket keeps the person and the removed number");
assert(badRows.filter((row) => row.leadId === pat!.id).length === 3, "every removed number is in the bucket");
const dialRemoved = await webDialerBadPhone("user_jared", legacy.id, "8015554101");
assert("error" in dialRemoved && dialRemoved.status === 409, "marking the same number again is refused");


// Undo: restoring the last-removed number brings the lead back to Active (claimed).
const patBad = (await webDialerSnapshot("user_jared")).lists.bad_phone.filter((row) => row.leadId === pat!.id);
const row3103 = patBad.find((row) => (row.phone || "").includes("3103"));
assert(row3103?.badPhoneId, "bucket rows carry the stored phone id");
const back = await webDialerRestoreBadPhone("user_jared", row3103!.badPhoneId!);
assert(!("error" in back) && back.restoreResult.leadRestored && back.restoreResult.stage === "claimed", "undo returns the lead to its old stage");
assert(getLead(pat!.id)?.stage === "claimed" && getLead(pat!.id)?.phone === "801-555-3103", "lead is back on Active with the restored number");
assert(listMine("user_jared").some((lead) => lead.id === pat!.id), "back on Active");
const again2 = await webDialerRestoreBadPhone("user_jared", row3103!.badPhoneId!);
assert("error" in again2 && again2.status === 409, "restoring twice is refused");
// Undo a non-last number: lead stays put, number comes back, primary follows position order.
const row3101 = patBad.find((row) => (row.phone || "").includes("3101"));
const back2 = restoreBadPhone(row3101!.badPhoneId!, "user_jared");
assert(!("error" in back2) && !back2.leadRestored, "lead was not moved, so it is not re-staged");
assert(getLead(pat!.id)?.phone === "801-555-3101" && back2.lead.phones?.join("|") === "801-555-3101|801-555-3103", "first number by upload order is primary again");
assert((await webDialerSnapshot("user_jared")).lists.bad_phone.filter((row) => row.leadId === pat!.id).length === 1, "only the still-bad number stays in the bucket");
// Old single-number lead: restore after its only number was marked bad.
const legacyRow = (await webDialerSnapshot("user_jared")).lists.bad_phone.find((row) => row.leadId === legacy.id);
const legacyBack = restoreBadPhone(legacyRow!.badPhoneId!, "user_jared");
assert(!("error" in legacyBack) && getLead(legacy.id)?.stage === "claimed" && getLead(legacy.id)?.phone, "legacy lead comes back to Active");
// Reps cannot restore someone else's number.
const other = await webDialerRestoreBadPhone("user_nobody", row3103!.badPhoneId!);
assert("error" in other, "unknown users are refused");

const require = createRequire(import.meta.url);
const helpers = require("../web/dialer/dial_helpers.js") as {
  phoneLinesHtml: (lead: { id: string; name: string; phone?: string; phones?: string[] }, state: unknown, flags: unknown) => string;
  leadPhones: (lead: { phone?: string; phones?: string[] }) => string[];
};
assert(helpers.leadPhones({ phone: "801-555-0100" }).length === 1, "helper falls back to the single phone");
const html = helpers.phoneLinesHtml(
  { id: "lead-1", name: "Pat Permit", phones: ["801-555-3101", "801-555-3102"] },
  { phase: "idle" },
  {}
);
assert(html.includes("801-555-3101") && html.includes("801-555-3102"), "dialer shows both numbers");
assert((html.match(/Bad phone number/g) || []).length === 2, "bad phone button sits on each number");
assert(html.includes('data-bad-only="0"'), "more than one number is not treated as the last");

console.log("OK: multi-number upload, bad phone numbers, and undo");
