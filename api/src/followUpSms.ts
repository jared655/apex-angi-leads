import cron from "node-cron";
import { repSignName } from "./auth.ts";
import { routineMode } from "./flags.ts";
import { getLead, listDueFollowUpLeads, markFollowUpTextSent } from "./leads.ts";
import { firstNameForText, fromNumberForUser, normalizePhone } from "./quo.ts";
import { renderTemplate } from "./templates.ts";
import { blockReason, ensureSuppressionReady } from "./automation/smsGuard.ts";
import { logEvent } from "./automation/store.ts";
import type { LeadRow } from "./types.ts";

export const FOLLOW_UP_CRON = "0 9 * * *";
export const FOLLOW_UP_TIMEZONE = "America/Denver";
const OPENPHONE_MESSAGES_URL = "https://api.openphone.com/v1/messages";
const DEFAULT_FROM = "+14359903556";

export function denverDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: FOLLOW_UP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) throw new Error("Could not format America/Denver date");
  return `${year}-${month}-${day}`;
}

export function followUpFromNumber(): string {
  const configured = process.env.QUO_FROM_NUMBER?.trim();
  return configured || DEFAULT_FROM;
}

export function followUpSmsBody(customerName: string | null | undefined): string {
  const first = (customerName || "").trim().split(/\s+/)[0] || "";
  const hello = first ? `Hi ${first},` : "Hi there,";
  return `${hello} this is Jared with Apex Drafting. I wanted to follow up on your project and see how things are coming along. I'm happy to answer any questions or set up a quick call. Thank you!`;
}

export type FollowUpCandidate = {
  id: string;
  customerName: string;
  firstName: string | null;
  phone: string;
  followUpDate: string;
  message: string;
  from?: string;
  claimedBy?: string | null;
  rep?: string | null;
};

export type PerUserPlanItem = {
  id: string;
  claimedBy: string | null;
  rep: string | null;
  from: string | null;
  phone: string;
  message: string;
  send: boolean;
  reason?: string;
};

function toCandidate(lead: LeadRow): FollowUpCandidate | null {
  const phone = normalizePhone(lead.phone);
  if (!phone || !lead.follow_up_date) return null;
  const first = (lead.customer_name || "").trim().split(/\s+/)[0] || "";
  return {
    id: lead.id,
    customerName: lead.customer_name,
    firstName: first || null,
    phone,
    followUpDate: lead.follow_up_date,
    message: followUpSmsBody(lead.customer_name),
  };
}

export type FollowUpRunResult = {
  dryRun: boolean;
  timezone: string;
  today: string;
  from: string;
  skipped?: boolean;
  warning?: string;
  wouldText: FollowUpCandidate[];
  /** Leads held back by the hard blocklist / inbound-STOP suppression list. */
  suppressed?: Array<{ id: string; customerName: string; reason: string }>;
  results?: Array<{ id: string; status: "sent" | "failed" | "skipped"; detail: string }>;
  /** Present when PER_USER_ROUTINES is log or live. Owners with no Quo line are send:false. */
  perUserPlan?: PerUserPlanItem[];
  skippedNoLine?: PerUserPlanItem[];
};

let inFlight = false;
let schedulerStarted = false;

export async function runScheduledFollowUps(opts: { dryRun?: boolean; now?: Date } = {}): Promise<FollowUpRunResult> {
  const today = denverDate(opts.now ?? new Date());
  const from = followUpFromNumber();
  const rows = listDueFollowUpLeads(today);
  const mode = routineMode();
  const wouldText: FollowUpCandidate[] = [];
  const suppressed: NonNullable<FollowUpRunResult["suppressed"]> = [];
  const badPhoneIds: string[] = [];
  const perUserPlan: PerUserPlanItem[] = [];
  const skippedNoLine: PerUserPlanItem[] = [];
  for (const row of rows) {
    const candidate = toCandidate(row);
    if (!candidate) {
      badPhoneIds.push(row.id);
      continue;
    }
    const blocked = blockReason({ phone: candidate.phone, name: candidate.customerName });
    if (blocked) {
      suppressed.push({ id: candidate.id, customerName: candidate.customerName, reason: blocked });
      continue;
    }
    if (mode === "off") {
      wouldText.push(candidate);
      continue;
    }
    const owner = row.claimed_by;
    const rep = owner ? repSignName(owner) : "";
    const ownerFrom = owner ? fromNumberForUser(owner) : null;
    const first = firstNameForText(row.customer_name) || "there";
    const perMessage = renderTemplate("follow_up", { first, rep: rep || "there" });
    const plan: PerUserPlanItem = {
      id: row.id,
      claimedBy: owner,
      rep: rep || null,
      from: ownerFrom,
      phone: candidate.phone,
      message: perMessage,
      send: Boolean(ownerFrom && rep),
      reason: !owner ? "Lead has no owner" : !ownerFrom ? "Owner has no Quo line" : !rep ? "Owner has no sign name" : undefined,
    };
    perUserPlan.push(plan);
    if (mode === "live") {
      if (!plan.send) {
        skippedNoLine.push(plan);
        console.warn(`[follow-up sms] lead ${row.id} not texted: ${plan.reason}`);
        logEvent({ job: "follow-up-sms", mode: "live", level: "info", event: "followup_no_line", ref: row.id, detail: plan.reason || "skipped" });
        continue;
      }
      wouldText.push({ ...candidate, message: perMessage, from: ownerFrom || undefined, claimedBy: owner, rep });
      continue;
    }
    wouldText.push(candidate);
  }

  const extra = mode === "off" ? {} : { perUserPlan, skippedNoLine: mode === "live" ? skippedNoLine : undefined };
  if (opts.dryRun) {
    return { dryRun: true, timezone: FOLLOW_UP_TIMEZONE, today, from, wouldText, suppressed, ...extra };
  }

  if (inFlight) {
    console.warn("[follow-up sms] run already in progress; skipping");
      return {
        dryRun: false,
        timezone: FOLLOW_UP_TIMEZONE,
        today,
        from,
        skipped: true,
        warning: "follow-up run already in progress",
        wouldText,
        suppressed,
        results: [],
        ...extra,
      };
  }

  inFlight = true;
  try {
    const apiKey = process.env.QUO_API_KEY?.trim();
    if (!apiKey) {
      console.warn("[follow-up sms] QUO_API_KEY is not set; skipping scheduled texts");
      return {
        dryRun: false,
        timezone: FOLLOW_UP_TIMEZONE,
        today,
        from,
        skipped: true,
        warning: "QUO_API_KEY is not set",
        wouldText,
        suppressed,
        results: [],
        ...extra,
      };
    }

    // Never text anyone before the STOP suppression list is usable (seeded from Quo history).
    if (!(await ensureSuppressionReady())) {
      console.warn("[follow-up sms] STOP suppression list is not ready; holding today's texts");
      return {
        dryRun: false,
        timezone: FOLLOW_UP_TIMEZONE,
        today,
        from,
        skipped: true,
        warning: "STOP suppression list is not ready; follow-up texts held",
        wouldText,
        suppressed,
        results: [],
        ...extra,
      };
    }

    for (const id of badPhoneIds) {
      console.warn(`[follow-up sms] lead ${id} has no usable phone; not texting`);
    }

    const results: NonNullable<FollowUpRunResult["results"]> = [];
    for (const s of suppressed) {
      logEvent({ job: "follow-up-sms", mode: "live", level: "info", event: "followup_suppressed", ref: s.id, detail: s.reason });
      results.push({ id: s.id, status: "skipped", detail: `suppressed: ${s.reason}` });
    }
    for (const candidate of wouldText) {
      results.push(await sendOne(candidate, apiKey, from, today));
    }
    const sent = results.filter((item) => item.status === "sent").length;
    const failed = results.filter((item) => item.status === "failed").length;
    console.log(`[follow-up sms] today=${today} due=${wouldText.length} sent=${sent} failed=${failed}`);
    return { dryRun: false, timezone: FOLLOW_UP_TIMEZONE, today, from, wouldText, suppressed, results, ...extra };
  } finally {
    inFlight = false;
  }
}

async function sendOne(
  candidate: FollowUpCandidate,
  apiKey: string,
  from: string,
  today: string
): Promise<{ id: string; status: "sent" | "failed" | "skipped"; detail: string }> {
  const fresh = getLead(candidate.id);
  const still = fresh && !fresh.follow_up_sent_at && fresh.needs_follow_up ? toCandidate(fresh) : null;
  if (!still || !fresh?.follow_up_date || fresh.follow_up_date > today) {
    return { id: candidate.id, status: "skipped", detail: "no longer due" };
  }
  // a STOP may have arrived (webhook) since the run started
  const blocked = blockReason({ phone: still.phone, name: still.customerName });
  if (blocked) {
    logEvent({ job: "follow-up-sms", mode: "live", level: "info", event: "followup_suppressed", ref: candidate.id, detail: blocked });
    return { id: candidate.id, status: "skipped", detail: `suppressed: ${blocked}` };
  }

  try {
    const res = await fetch(OPENPHONE_MESSAGES_URL, {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: candidate.from ? candidate.message : still.message,
        from: candidate.from || from,
        to: [still.phone],
      }),
    });
    if (!(res.ok || res.status === 202)) {
      let snippet = "";
      try {
        snippet = (await res.text()).slice(0, 200).replace(/\s+/g, " ").trim();
      } catch {
        // ignore unreadable bodies
      }
      const detail = `OpenPhone HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`;
      console.error(`[follow-up sms] lead ${candidate.id} failed: ${detail}`);
      return { id: candidate.id, status: "failed", detail };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[follow-up sms] lead ${candidate.id} failed: ${detail}`);
    return { id: candidate.id, status: "failed", detail };
  }

  const stamped = markFollowUpTextSent(candidate.id, today);
  if (!stamped) {
    console.error(`[follow-up sms] lead ${candidate.id} text sent but followUpSentAt was not saved`);
    return { id: candidate.id, status: "sent", detail: "sent but stamp missed" };
  }
  return { id: candidate.id, status: "sent", detail: "SMS sent" };
}

export function startFollowUpScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;
  cron.schedule(
    FOLLOW_UP_CRON,
    () => {
      void runScheduledFollowUps({ dryRun: false }).catch((err) => {
        console.error("[follow-up sms] run failed", err instanceof Error ? err.message : err);
      });
    },
    { timezone: FOLLOW_UP_TIMEZONE, name: "follow-up-sms" }
  );
  console.log(`[follow-up sms] scheduler armed for 09:00 ${FOLLOW_UP_TIMEZONE}`);
}
