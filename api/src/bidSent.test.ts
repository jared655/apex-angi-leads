import { seedUsers } from "./auth.ts";
import { setAttemptCount } from "./dialerState.ts";
import {
  claimLead,
  followUpLead,
  getLead,
  insertNormalizedLead,
  listBidSent,
  listMine,
  markActive,
  markBidSent,
  markLost,
  markSold,
} from "./leads.ts";
import { applyCallOutcome, lostAfter } from "./outcomes.ts";
import { dialerLists, webDialerLead } from "./webDialer.ts";

seedUsers();

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string, extra?: unknown) {
  if (!cond) fail(message, extra);
}
function eq(a: unknown, b: unknown, message: string) {
  if (a !== b) fail(`${message}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);
}

eq(lostAfter(), 10, "default no-answer lost threshold");

const lead = insertNormalizedLead({
  externalId: `bid-sent-${Date.now()}`,
  customerName: "Bid Homeowner",
  phone: "8015550199",
  state: "UT",
  source: "test",
  createdAt: new Date().toISOString(),
}).lead;
assert(claimLead(lead.id, "user_jared").ok, "claim");

const marked = markBidSent(lead.id, "user_jared", "Proposal emailed");
if ("error" in marked) fail("mark bid sent", marked);
eq(marked.stage, "bid_sent", "stage");
assert(listBidSent("user_jared").some((row) => row.id === lead.id), "shows in bid sent list");
assert(!listMine("user_jared").some((row) => row.id === lead.id), "left Active");
assert(dialerLists("user_jared").bid_sent.some((row) => row.id === lead.id), "web dialer Bid Sent list");
const viewed = await webDialerLead("user_jared", lead.id);
if ("error" in viewed) fail("view bid sent", viewed);
eq(viewed.bucket, "bid_sent", "viewer bucket");
eq(viewed.bucketLabel, "Bid Sent", "viewer label");
eq(viewed.readOnly, false, "bid sent stays editable");

const soldFromBid = markSold(lead.id, "user_jared", "Accepted");
if ("error" in soldFromBid) fail("sold from bid sent", soldFromBid);
eq(soldFromBid.stage, "sold", "sold");

const again = markBidSent(lead.id, "user_jared");
if ("error" in again) fail("bid sent from sold", again);
eq(again.stage, "bid_sent", "back to bid sent");

const lostFromBid = markLost(lead.id, "user_jared", "Went elsewhere");
if ("error" in lostFromBid) fail("lost from bid sent", lostFromBid);
eq(lostFromBid.stage, "lost", "lost");

const restored = markBidSent(lead.id, "user_jared");
if ("error" in restored) fail("bid sent from lost", restored);
const active = markActive(lead.id, "user_jared");
if ("error" in active) fail("active from bid sent", active);
eq(active.stage, "claimed", "active stage");
eq(active.needsFollowUp, false, "active not follow up");

const bidAgain = await applyCallOutcome(lead.id, "user_jared", { action: "bid_sent" });
if ("error" in bidAgain) fail("call outcome bid sent", bidAgain);
eq(bidAgain.lead.stage, "bid_sent", "outcome stage");
eq(bidAgain.action, "bid_sent", "outcome action");

setAttemptCount("user_jared", lead.id, 9);
const miss = await applyCallOutcome(lead.id, "user_jared", { action: "didnt_answer" });
if ("error" in miss) fail("bid sent miss", miss);
eq(miss.lead.stage, "bid_sent", "miss stays in Bid Sent");
eq(miss.autoLost, undefined, "Bid Sent is not auto-lost");
eq(getLead(lead.id)?.stage, "bid_sent", "db stage stays bid sent");

const moved = await applyCallOutcome(lead.id, "user_jared", { action: "no_answer", manual: true });
if ("error" in moved) fail("manual didn't answer from bid sent", moved);
eq(moved.lead.stage, "no_answer", "manual move leaves Bid Sent");

setAttemptCount("user_jared", lead.id, 9);
const afterManual = await applyCallOutcome(lead.id, "user_jared", { action: "didnt_answer" });
if ("error" in afterManual) fail("miss after bid sent", afterManual);
eq(afterManual.autoLost, undefined, "a lead that was Bid Sent is not auto-lost");
eq(afterManual.lead.stage, "no_answer", "stays didn't answer");

const follow = followUpLead(lead.id, "user_jared", "call", "2099-01-01");
if ("error" in follow) fail("follow up after bid sent history", follow);
eq(follow.stage, "claimed", "follow up");

console.log("OK: Bid Sent stage, lists, and no auto-lost");
