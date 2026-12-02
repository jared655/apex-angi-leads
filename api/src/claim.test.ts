import { seedUsers } from "./auth.ts";
import {
  claimLead,
  followUpLead,
  insertNormalizedLead,
  markActive,
  listArchive,
  listMine,
  listNoAnswer,
  listUnclaimed,
  markLost,
  markNoAnswer,
  markSold,
} from "./leads.ts";

seedUsers();

const { lead } = insertNormalizedLead({
  externalId: `claim-test-${Date.now()}`,
  customerName: "Claim Race Homeowner",
  phone: "555-0100",
  email: "race@example.com",
  city: "Austin",
  state: "TX",
  service: "Permit set",
  source: "test",
  createdAt: new Date().toISOString(),
});

const first = claimLead(lead.id, "user_jared");
const second = claimLead(lead.id, "user_reuben");

if (!first.ok) {
  console.error("FAIL: first claim should succeed");
  process.exit(1);
}
if (second.ok) {
  console.error("FAIL: second claim should be rejected");
  process.exit(1);
}
if (second.reason !== "already_claimed") {
  console.error("FAIL: expected already_claimed", second);
  process.exit(1);
}

const inbox = listUnclaimed().some((item) => item.id === lead.id);
if (inbox) {
  console.error("FAIL: claimed lead still in unclaimed inbox");
  process.exit(1);
}

console.log("OK: atomic claim — Jared won, Reuben received already_claimed");

// Didn't-answer pipeline + restore to follow-up
const { lead: naLead } = insertNormalizedLead({
  externalId: `no-answer-test-${Date.now()}`,
  customerName: "No Answer Homeowner",
  phone: "555-0199",
  city: "Austin",
  state: "TX",
  service: "Remodel",
  source: "test",
  createdAt: new Date().toISOString(),
});

const claimed = claimLead(naLead.id, "user_jared");
if (!claimed.ok) {
  console.error("FAIL: claim for no_answer test");
  process.exit(1);
}

async function testNoAnswer() {
  const marked = await markNoAnswer(naLead.id, "user_jared", "Rang twice");
  if ("error" in marked) {
    console.error("FAIL: markNoAnswer", marked);
    process.exit(1);
  }
  if (marked.lead.stage !== "no_answer" || marked.lead.needsFollowUp) {
    console.error("FAIL: expected no_answer with needsFollowUp=false", marked.lead);
    process.exit(1);
  }
  // Without QUO_API_KEY, SMS should be skipped (not fail the stage change).
  if (!marked.sms || marked.sms.status !== "skipped") {
    console.error("FAIL: expected sms.status=skipped without QUO_API_KEY", marked.sms);
    process.exit(1);
  }
  if (listMine("user_jared").some((l) => l.id === naLead.id)) {
    console.error("FAIL: no_answer lead still in listMine");
    process.exit(1);
  }
  if (!listNoAnswer("user_jared").some((l) => l.id === naLead.id)) {
    console.error("FAIL: no_answer lead missing from listNoAnswer");
    process.exit(1);
  }

  const restored = followUpLead(naLead.id, "user_jared", "Called back");
  if ("error" in restored) {
    console.error("FAIL: followUp from no_answer", restored);
    process.exit(1);
  }
  if (restored.stage !== "claimed" || !restored.needsFollowUp) {
    console.error("FAIL: restore should be claimed + needs_follow_up", restored);
    process.exit(1);
  }
  if (!listMine("user_jared").some((l) => l.id === naLead.id && l.needsFollowUp)) {
    console.error("FAIL: restored lead not in mine follow-up bracket");
    process.exit(1);
  }
  if (listNoAnswer("user_jared").some((l) => l.id === naLead.id)) {
    console.error("FAIL: restored lead still in noAnswer");
    process.exit(1);
  }

  const sold = markSold(naLead.id, "user_jared");
  if ("error" in sold || sold.stage !== "sold") {
    console.error("FAIL: sold from claimed after restore", sold);
    process.exit(1);
  }

  console.log("OK: no_answer → follow-up restore → sold (sms skipped without key)");
}

await testNoAnswer();


// Rebucket after first action: lost/sold ↔ follow-up / sold / lost / no_answer
async function testRebucket() {
  const { lead: rbLead } = insertNormalizedLead({
    externalId: `rebucket-test-${Date.now()}`,
    customerName: "Rebucket Homeowner",
    phone: "555-0188",
    email: "rebucket@example.com",
    city: "Austin",
    state: "TX",
    service: "Addition",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  const claimed = claimLead(rbLead.id, "user_jared");
  if (!claimed.ok) {
    console.error("FAIL: claim for rebucket test");
    process.exit(1);
  }

  const lost1 = markLost(rbLead.id, "user_jared", "Too expensive");
  if ("error" in lost1 || lost1.stage !== "lost") {
    console.error("FAIL: markLost from claimed", lost1);
    process.exit(1);
  }
  if (!listArchive("user_jared").some((l) => l.id === rbLead.id && l.stage === "lost")) {
    console.error("FAIL: lost lead not in archive");
    process.exit(1);
  }

  // Idempotent lost
  const lostAgain = markLost(rbLead.id, "user_jared");
  if ("error" in lostAgain || lostAgain.stage !== "lost") {
    console.error("FAIL: markLost idempotent", lostAgain);
    process.exit(1);
  }

  // Lost → sold
  const soldFromLost = markSold(rbLead.id, "user_jared", "Changed mind");
  if ("error" in soldFromLost || soldFromLost.stage !== "sold") {
    console.error("FAIL: markSold from lost", soldFromLost);
    process.exit(1);
  }

  // Idempotent sold (intake re-send path)
  const soldAgain = markSold(rbLead.id, "user_jared");
  if ("error" in soldAgain || soldAgain.stage !== "sold") {
    console.error("FAIL: markSold idempotent", soldAgain);
    process.exit(1);
  }

  // Sold → follow-up (back to mine)
  const followFromSold = followUpLead(rbLead.id, "user_jared", "Need docs");
  if ("error" in followFromSold || followFromSold.stage !== "claimed" || !followFromSold.needsFollowUp) {
    console.error("FAIL: followUp from sold", followFromSold);
    process.exit(1);
  }
  if (listArchive("user_jared").some((l) => l.id === rbLead.id)) {
    console.error("FAIL: follow-up lead still in archive");
    process.exit(1);
  }
  if (!listMine("user_jared").some((l) => l.id === rbLead.id && l.needsFollowUp)) {
    console.error("FAIL: follow-up from sold not in mine");
    process.exit(1);
  }

  // Sold again then sold → no_answer
  const sold2 = markSold(rbLead.id, "user_jared");
  if ("error" in sold2) {
    console.error("FAIL: remake sold", sold2);
    process.exit(1);
  }
  const naFromSold = await markNoAnswer(rbLead.id, "user_jared", "Retry call");
  if ("error" in naFromSold || naFromSold.lead.stage !== "no_answer") {
    console.error("FAIL: markNoAnswer from sold", naFromSold);
    process.exit(1);
  }
  if (!listNoAnswer("user_jared").some((l) => l.id === rbLead.id)) {
    console.error("FAIL: no_answer from sold missing from listNoAnswer");
    process.exit(1);
  }

  // Lost → follow-up
  const { lead: lostLead } = insertNormalizedLead({
    externalId: `rebucket-lost-fu-${Date.now()}`,
    customerName: "Lost Then Follow",
    phone: "555-0177",
    city: "Austin",
    state: "TX",
    service: "Remodel",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  if (!claimLead(lostLead.id, "user_jared").ok) {
    console.error("FAIL: claim lost-fu lead");
    process.exit(1);
  }
  markLost(lostLead.id, "user_jared");
  const fuFromLost = followUpLead(lostLead.id, "user_jared");
  if ("error" in fuFromLost || fuFromLost.stage !== "claimed" || !fuFromLost.needsFollowUp) {
    console.error("FAIL: followUp from lost", fuFromLost);
    process.exit(1);
  }

  // Sold → lost
  const { lead: soldLostLead } = insertNormalizedLead({
    externalId: `rebucket-sold-lost-${Date.now()}`,
    customerName: "Sold Then Lost",
    phone: "555-0166",
    city: "Austin",
    state: "TX",
    service: "Permit",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  if (!claimLead(soldLostLead.id, "user_jared").ok) {
    console.error("FAIL: claim sold-lost lead");
    process.exit(1);
  }
  markSold(soldLostLead.id, "user_jared");
  const lostFromSold = markLost(soldLostLead.id, "user_jared", "Fell through");
  if ("error" in lostFromSold || lostFromSold.stage !== "lost") {
    console.error("FAIL: markLost from sold", lostFromSold);
    process.exit(1);
  }

  console.log("OK: rebucket lost↔sold↔follow-up↔no_answer");
}

await testRebucket();

async function testReturnToActive() {
  const { lead: activeLead } = insertNormalizedLead({
    externalId: `active-return-${Date.now()}`,
    customerName: "Return Active",
    phone: "555-0155",
    city: "Austin",
    state: "TX",
    service: "Plans",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  if (!claimLead(activeLead.id, "user_jared").ok) {
    console.error("FAIL: claim for return-to-active");
    process.exit(1);
  }
  const flagged = followUpLead(activeLead.id, "user_jared", "Call Thursday");
  if ("error" in flagged || !flagged.needsFollowUp || flagged.stage !== "claimed") {
    console.error("FAIL: followUp before return", flagged);
    process.exit(1);
  }
  const otherUser = markActive(activeLead.id, "user_reuben");
  if (!("error" in otherUser) || otherUser.status !== 403) {
    console.error("FAIL: other user should not return lead to active", otherUser);
    process.exit(1);
  }
  const returned = markActive(activeLead.id, "user_jared", "They answered");
  if ("error" in returned || returned.stage !== "claimed" || returned.needsFollowUp || returned.followUpAt) {
    console.error("FAIL: markActive", returned);
    process.exit(1);
  }
  if (!listMine("user_jared").some((item) => item.id === activeLead.id && !item.needsFollowUp)) {
    console.error("FAIL: returned lead not active in mine");
    process.exit(1);
  }
  const again = markActive(activeLead.id, "user_jared");
  if (!("error" in again) || again.status !== 409) {
    console.error("FAIL: markActive on an active lead should 409", again);
    process.exit(1);
  }
  console.log("OK: follow-up → back to active");
}

await testReturnToActive();

// Lightweight phone normalize checks (no network)
const { normalizePhone, fromNumberForUser } = await import("./quo.ts");
const cases: [string, string | null][] = [
  ["512-555-0160", "+15125550160"],
  ["(512) 555-0160", "+15125550160"],
  ["15125550160", "+15125550160"],
  ["+15125550160", "+15125550160"],
  ["+44 7911 123456", "+447911123456"],
  ["", null],
  ["123", null],
];
for (const [input, expected] of cases) {
  const got = normalizePhone(input);
  if (got !== expected) {
    console.error("FAIL: normalizePhone", input, "→", got, "expected", expected);
    process.exit(1);
  }
}
if (fromNumberForUser("user_jared") !== "+14359903556") {
  console.error("FAIL: fromNumberForUser jared default");
  process.exit(1);
}
if (fromNumberForUser("user_reuben") !== "+12134147319") {
  console.error("FAIL: fromNumberForUser reuben default");
  process.exit(1);
}
console.log("OK: quo normalizePhone + fromNumberForUser");
