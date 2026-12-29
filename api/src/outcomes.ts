import { nextBusinessDay } from "./businessDay.ts";
import { db } from "./db.ts";
import {
  getAttempts,
  incrementAttempt,
  incrementFollowupNoAnswer,
  removeCallsTodayMember,
} from "./dialerState.ts";
import {
  addLeadEvent,
  followUpLead,
  getLead,
  isFirstOutreach,
  isIsoDate,
  leadHasBidSent,
  markActive,
  markBidSent,
  markLost,
  markNoAnswer,
  markSold,
  toPublicLead,
} from "./leads.ts";
import type { SmsResult } from "./quo.ts";
import type { LeadPublic, LeadRow } from "./types.ts";

const MISS = new Set(["didnt_answer", "no_answer", "no-answer", "voicemail"]);

export const NO_ANSWER_LOST_AFTER_DEFAULT = 10;

export function lostAfter(): number {
  const n = Number(process.env.NO_ANSWER_LOST_AFTER || NO_ANSWER_LOST_AFTER_DEFAULT);
  return Number.isFinite(n) && n > 0 ? n : NO_ANSWER_LOST_AFTER_DEFAULT;
}

function skipAutoLost(lead: LeadRow): boolean {
  return lead.stage === "bid_sent" || leadHasBidSent(lead.id);
}

function inCallsToday(userId: string, leadId: string): boolean {
  const row = db
    .prepare("SELECT 1 AS n FROM dialer_calls_today_members WHERE user_id = ? AND lead_id = ?")
    .get(userId, leadId) as { n: number } | undefined;
  return Boolean(row);
}

export function isFollowUpContext(lead: LeadRow, userId: string): boolean {
  if (lead.stage === "no_answer") return false;
  return Boolean(lead.needs_follow_up) || inCallsToday(userId, lead.id);
}

export type OutcomeBody = {
  action?: string;
  note?: string;
  date?: string | null;
  manual?: boolean;
};

export type OutcomeResult =
  | {
      lead: LeadPublic;
      sms: SmsResult;
      action: string;
      attempts?: number;
      attemptLimit?: number;
      followUpNoAnswerCount?: number;
      followUpDate?: string | null;
      autoLost?: boolean;
      firstContact?: boolean;
    }
  | { error: string; status: number };

function skipped(detail: string): SmsResult {
  return { status: "skipped", detail };
}

export async function applyCallOutcome(leadId: string, userId: string, body: OutcomeBody): Promise<OutcomeResult> {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by !== userId) return { error: "This lead is not in your pipeline", status: 403 };

  const action = String(body.action || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  const note = body.note?.trim();

  if (action === "follow_up" || action === "followup" || action === "follow-up") {
    const date = body.date ?? null;
    if (typeof date !== "string" || !isIsoDate(date)) return { error: "date must be YYYY-MM-DD", status: 400 };
    const result = followUpLead(leadId, userId, note || "Follow up", date);
    if ("error" in result) return result;
    removeCallsTodayMember(userId, leadId);
    return { lead: result, sms: skipped("Follow-up does not text now. The 9 AM job texts on the date."), action: "follow_up", followUpDate: date };
  }

  if (action === "sold") {
    const result = markSold(leadId, userId, note || "Sold");
    if ("error" in result) return result;
    removeCallsTodayMember(userId, leadId);
    return { lead: result, sms: skipped("Sold does not send a text"), action: "sold" };
  }

  if (action === "lost" || action === "lost_job") {
    const result = markLost(leadId, userId, note || "Lost");
    if ("error" in result) return result;
    removeCallsTodayMember(userId, leadId);
    return { lead: result, sms: skipped("Lost does not send a text"), action: "lost" };
  }

  if (action === "bid_sent" || action === "bidsent" || action === "bid-sent") {
    const result = markBidSent(leadId, userId, note || "Bid sent");
    if ("error" in result) return result;
    removeCallsTodayMember(userId, leadId);
    return { lead: result, sms: skipped("Bid Sent does not send a text"), action: "bid_sent" };
  }

  if (action === "active" || action === "claimed" || action === "back_to_active") {
    if (lead.stage === "no_answer" || lead.stage === "sold" || lead.stage === "lost") {
      const bridged = followUpLead(leadId, userId, note || "Move to active", "2099-01-01");
      if ("error" in bridged) return bridged;
    }
    const fresh = getLead(leadId)!;
    if (fresh.stage === "claimed" && !fresh.needs_follow_up) {
      return { lead: toPublicLead(fresh, userId), sms: skipped("Already active"), action: "active" };
    }
    const result = markActive(leadId, userId, note || "Moved to active");
    if ("error" in result) return result;
    removeCallsTodayMember(userId, leadId);
    return { lead: result, sms: skipped("Active does not send a text"), action: "active" };
  }

  const explicitFollowUpMiss = action === "follow_up_no_answer" || action === "followup_no_answer";
  const miss = MISS.has(action) || explicitFollowUpMiss;
  if (!miss) return { error: "Unknown action", status: 400 };

  // A miss on a Bid Sent lead stays in Bid Sent unless the rep explicitly moves it.
  // Bid Sent leads are never auto-moved to Lost by the no-answer attempt rule.
  if (lead.stage === "bid_sent" && MISS.has(action) && !body.manual) {
    const after = incrementAttempt(userId, leadId);
    addLeadEvent(leadId, "no_answer", userId, note || (action === "voicemail" ? "Voicemail" : "Didn't answer"));
    return {
      lead: toPublicLead(getLead(leadId)!, userId),
      sms: skipped("Bid Sent stays in Bid Sent. No text is sent."),
      action: "didnt_answer",
      attempts: after.count,
      attemptLimit: lostAfter(),
    };
  }

  if (explicitFollowUpMiss || (MISS.has(action) && isFollowUpContext(lead, userId))) {
    if (!isFollowUpContext(lead, userId)) {
      return { error: "No answer on follow-ups only applies to Follow Up and Calls for Today", status: 409 };
    }
    const date = nextBusinessDay();
    const label = action === "voicemail" ? "Voicemail" : "No answer";
    const scheduled = followUpLead(leadId, userId, note || `${label} — rescheduled to ${date}`, date);
    if ("error" in scheduled) return scheduled;
    const count = incrementFollowupNoAnswer(userId, leadId);
    removeCallsTodayMember(userId, leadId);
    return {
      lead: scheduled,
      sms: skipped("Follow-up miss stays in Follow Up. No text is sent."),
      action: "follow_up_no_answer",
      followUpNoAnswerCount: count.count,
      followUpDate: date,
    };
  }

  const limit = lostAfter();
  const before = getAttempts(userId)[leadId]?.count ?? 0;

  if (lead.stage === "no_answer") {
    const after = incrementAttempt(userId, leadId);
    if (before < limit && after.count >= limit && !skipAutoLost(lead)) {
      const lost = markLost(leadId, userId, `Automatically moved to Lost after ${after.count} no-answer attempts`);
      if ("error" in lost) return lost;
      return {
        lead: lost,
        sms: skipped(`${limit}th Didn't Answer miss moves to Lost. No text is sent.`),
        action: "lost",
        attempts: after.count,
        attemptLimit: limit,
        autoLost: true,
      };
    }
    return {
      lead: toPublicLead(getLead(leadId)!, userId),
      sms: skipped("Already on Didn't Answer. No text is sent."),
      action: "didnt_answer",
      attempts: after.count,
      attemptLimit: limit,
    };
  }

  const firstContact = isFirstOutreach(leadId);
  const sent = await markNoAnswer(leadId, userId, note || (action === "voicemail" ? "Voicemail" : "Didn't answer"));
  if ("error" in sent) return sent;
  const after = incrementAttempt(userId, leadId);
  if (before < limit && after.count >= limit && !skipAutoLost(getLead(leadId)!)) {
    const lost = markLost(leadId, userId, `Automatically moved to Lost after ${after.count} no-answer attempts`);
    if (!("error" in lost)) {
      return {
        lead: lost,
        sms: sent.sms,
        action: "lost",
        attempts: after.count,
        attemptLimit: limit,
        autoLost: true,
        firstContact,
      };
    }
  }
  return {
    lead: sent.lead,
    sms: sent.sms,
    action: "didnt_answer",
    attempts: after.count,
    attemptLimit: limit,
    firstContact,
  };
}
