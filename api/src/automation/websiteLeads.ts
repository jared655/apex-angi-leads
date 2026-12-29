/**
 * Website lead job: replaces the "Email for leads" auto-reply routine and the "Lead Desk" website import.
 *
 *  source   "New Apex Drafting lead:" emails from xtoxicarbonx@gmail.com, read over IMAP (Inbox/archive + Trash)
 *  filter   rule-based spam / test filter (leadParser.classifyLead)
 *  dedupe   by Lead ID in SQLite (website_leads), and in Notion by email / phone / name
 *  notion   Customer Pipeline row: Lead Source Website, Status New Lead (ambiguous duplicates are flagged, not skipped)
 *  reply    exact current template, from jared@ as "Jared Bistline", Cc reuben@, 7 AM-7 PM Denver daily,
 *           labels the notification thread "Lead Auto-Replied"; canned "contact me by email" leads are HELD
 *
 *  WEBSITE_LEADS_MODE = log (default) | live | off
 *  log mode reads Gmail and Notion (read-only) and records what it WOULD do; it sends, creates and labels nothing.
 */
import cron from "node-cron";
import { db, nowIso } from "../db.ts";
import { inReplyWindow, TIME_ZONE, websiteLeadsMode, type JobMode } from "./config.ts";
import { classifyLead, parseLeadBody, type ParsedLead } from "./leadParser.ts";
import { gmailCredsFromEnv, ImapMailSource, labelPresent, SmtpMailSender, type MailMessage, type MailSender, type MailSource } from "./mail.ts";
import { createWebsiteRow, decideDuplicate, notionCfgFromEnv, type NotionCfg } from "./notionPipeline.ts";
import { notifyFlags } from "./notify.ts";
import { scheduleWebsiteLeadPush } from "../push.ts";
import { logEvent } from "./store.ts";
import { ingestWebsiteLeadEmail, websiteDialerEnabled, type WebsiteIngestStatus } from "../websiteInbox.ts";
import { AUTO_REPLY_CC, AUTO_REPLY_FROM_NAME, AUTO_REPLY_SUBJECT, firstNameOf, renderAutoReply } from "./templates.ts";

type Fetch = typeof fetch;

export const LEAD_SENDER = "xtoxicarbonx@gmail.com";
export const LEAD_SUBJECT_PREFIX = "new apex drafting lead:";
export const AUTO_REPLIED_LABEL = "Lead Auto-Replied";
const JOB = "website-leads";

export type WebsiteDeps = {
  mail: MailSource | null;
  sender: MailSender | null;
  notion: NotionCfg | null;
  fetchImpl: Fetch;
  now: () => Date;
  fromAddress: string;
  lookbackDays: number;
  maxReplyAgeHours: number;
  push?: Parameters<typeof notifyFlags>[2];
};

export function defaultWebsiteDeps(): WebsiteDeps {
  const creds = gmailCredsFromEnv();
  return {
    mail: creds ? new ImapMailSource(creds) : null,
    sender: creds ? new SmtpMailSender(creds) : null,
    notion: notionCfgFromEnv(),
    fetchImpl: fetch,
    now: () => new Date(),
    fromAddress: creds?.user ?? "jared@apexdraftingservices.com",
    lookbackDays: Number(process.env.WEBSITE_LEADS_LOOKBACK_DAYS || 3),
    maxReplyAgeHours: Number(process.env.WEBSITE_REPLY_MAX_AGE_HOURS || 48),
  };
}

type Row = {
  lead_id: string;
  mode: string;
  notion_status: string | null;
  notion_page_id: string | null;
  reply_status: string | null;
};

function getRow(leadId: string): Row | undefined {
  return db.prepare(`SELECT lead_id, mode, notion_status, notion_page_id, reply_status FROM website_leads WHERE lead_id = ?`).get(leadId) as Row | undefined;
}

function upsert(leadId: string, fields: Record<string, string | number | null>): void {
  const ts = nowIso();
  const cols = Object.keys(fields);
  const placeholders = cols.map(() => "?").join(", ");
  const updates = cols.map((c) => `${c} = excluded.${c}`).join(", ");
  db.prepare(
    `INSERT INTO website_leads (lead_id, ${cols.join(", ")}, created_at, updated_at) VALUES (?, ${placeholders}, ?, ?)
     ON CONFLICT(lead_id) DO UPDATE SET ${updates}, updated_at = excluded.updated_at`
  ).run(leadId, ...cols.map((c) => fields[c] as string | number | null), ts, ts);
}

export type LeadOutcome = {
  leadId: string;
  name: string | null;
  verdict: "ok" | "spam";
  reasons: string[];
  canned: boolean;
  notion: string;
  reply: string;
};

export type WebsiteRunSummary = {
  mode: JobMode;
  skipped?: string;
  examined: number;
  processed: number;
  outcomes: LeadOutcome[];
  /** New Leads by Website: what each examined email did in the dialer (WEBSITE_LEADS_DIALER). */
  dialer?: Partial<Record<WebsiteIngestStatus | "error", number>>;
};

const FINAL_REPLY = new Set(["sent", "held_canned", "skipped_spam", "already_replied", "skipped_stale", "failed", "sending"]);

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let inFlight = false;

export async function runWebsiteLeadsJob(opts: { mode?: JobMode; deps?: Partial<WebsiteDeps>; dialer?: boolean } = {}): Promise<WebsiteRunSummary> {
  const mode = opts.mode ?? websiteLeadsMode();
  // The dialer feed is separate from the Notion/auto-reply mode, so turning the auto-reply off
  // (WEBSITE_LEADS_MODE=off) does not stop website leads from reaching the dialer.
  const dialerOn = opts.dialer ?? websiteDialerEnabled();
  const summary: WebsiteRunSummary = { mode, examined: 0, processed: 0, outcomes: [] };
  if (dialerOn) summary.dialer = {};
  if (mode === "off" && !dialerOn) return { ...summary, skipped: "mode off" };
  if (inFlight) return { ...summary, skipped: "already running" };
  const deps: WebsiteDeps = { ...defaultWebsiteDeps(), ...opts.deps };
  if (!deps.mail) {
    logEvent({ job: JOB, mode, level: "error", event: "gmail_not_configured", detail: "GMAIL_JARED_APP_PASSWORD is not set; website lead job cannot read mail" });
    return { ...summary, skipped: "gmail not configured" };
  }
  inFlight = true;
  try {
    let messages: MailMessage[];
    try {
      messages = await deps.mail.search({ gmraw: `from:${LEAD_SENDER} subject:"New Apex Drafting lead:" newer_than:${deps.lookbackDays}d` });
    } catch (err) {
      logEvent({ job: JOB, mode, level: "error", event: "imap_search_failed", detail: errText(err) });
      return { ...summary, skipped: "imap error" };
    }
    const leads = messages
      .filter((m) => m.from === LEAD_SENDER && m.subject.toLowerCase().startsWith(LEAD_SUBJECT_PREFIX))
      .sort((a, b) => a.date.getTime() - b.date.getTime());
    summary.examined = leads.length;
    for (const msg of leads) {
      if (dialerOn) {
        try {
          const d = ingestWebsiteLeadEmail({ text: msg.text, subject: msg.subject, from: msg.from, messageKey: msg.key, receivedAt: msg.date.toISOString(), via: "imap" });
          summary.dialer![d.status] = (summary.dialer![d.status] ?? 0) + 1;
          if (d.status === "created") logEvent({ job: JOB, mode, level: "did", event: "dialer_lead_created", ref: d.leadKey ?? msg.key, detail: { name: d.name, noPhone: d.noPhone } });
        } catch (err) {
          summary.dialer!.error = (summary.dialer!.error ?? 0) + 1;
          logEvent({ job: JOB, mode, level: "error", event: "dialer_ingest_failed", ref: msg.key, detail: errText(err) });
        }
      }
      if (mode === "off") continue;
      try {
        const outcome = await processLead(msg, mode, deps);
        if (outcome) {
          summary.processed++;
          summary.outcomes.push(outcome);
        }
      } catch (err) {
        logEvent({ job: JOB, mode, level: "error", event: "lead_processing_failed", ref: msg.key, detail: errText(err) });
      }
    }
    if (mode === "live") await notifyFlags(JOB, "Website leads", deps.push);
    return summary;
  } finally {
    inFlight = false;
  }
}

async function processLead(msg: MailMessage, mode: JobMode, deps: WebsiteDeps): Promise<LeadOutcome | null> {
  const lead = parseLeadBody(msg.text);
  const leadId = lead.leadId ?? `msg:${msg.key}`;
  const existing = getRow(leadId);
  const reprocessFromLog = !!existing && existing.mode === "log" && mode === "live";
  if (existing && !reprocessFromLog) {
    if (existing.mode === "log") return null; // already logged in log mode
    // live row: only a still-pending reply (waiting for the 7-7 window) or a failed Notion step is retried
    const needNotion = existing.notion_status === "error" || existing.notion_status === "pending";
    const needReply = existing.reply_status === "pending";
    if (!needNotion && !needReply) return null;
  }

  const cls = classifyLead(lead);
  const base: Record<string, string | number | null> = {
    message_key: msg.key,
    folder: msg.folder,
    uid: msg.uid,
    name: lead.name,
    email: lead.email,
    phone: lead.phone,
    received_at: msg.date.toISOString(),
    mode,
    verdict: cls.verdict,
    reasons: cls.reasons.join(","),
    canned: cls.canned ? 1 : 0,
  };

  if (cls.verdict === "spam") {
    upsert(leadId, { ...base, notion_status: "skipped_spam", reply_status: "skipped_spam" });
    logEvent({ job: JOB, mode, level: "info", event: "spam_skipped", ref: leadId, detail: { name: lead.name, reasons: cls.reasons } });
    return { leadId, name: lead.name, verdict: "spam", reasons: cls.reasons, canned: cls.canned, notion: "skipped_spam", reply: "skipped_spam" };
  }

  // ---- Notion ----
  let notionStatus = reprocessFromLog || !existing ? "pending" : existing.notion_status || "pending";
  let notionPage = existing?.notion_page_id ?? null;
  let notionDetail: string | null = null;
  if (notionStatus === "pending" || notionStatus === "error") {
    if (!deps.notion) {
      notionStatus = "not_configured";
      logEvent({ job: JOB, mode, level: "flag", event: "notion_not_configured", ref: leadId, detail: "NOTION_TOKEN missing; cannot dedupe or create the pipeline row" });
    } else {
      try {
        const decision = await decideDuplicate(deps.fetchImpl, deps.notion, lead);
        if (decision.kind === "duplicate") {
          notionStatus = "duplicate";
          notionPage = decision.row.id;
          notionDetail = `matched by ${decision.via}: ${decision.row.name}`;
          logEvent({ job: JOB, mode, level: "info", event: "notion_duplicate", ref: leadId, detail: { page: decision.row.url, via: decision.via } });
        } else if (decision.kind === "ambiguous") {
          notionStatus = "flagged";
          notionDetail = decision.reason;
          logEvent({
            job: JOB,
            mode,
            level: "flag",
            event: "ambiguous_duplicate",
            ref: leadId,
            detail: { name: lead.name, reason: decision.reason, candidates: decision.rows.map((r) => ({ name: r.name, url: r.url, status: r.status })) },
          });
        } else if (mode === "live") {
          const row = await createWebsiteRow(deps.fetchImpl, deps.notion, lead, msg.date);
          notionStatus = "created";
          notionPage = row.id;
          logEvent({ job: JOB, mode, level: "did", event: "notion_row_created", ref: leadId, detail: { name: lead.name, page: row.url } });
        } else {
          notionStatus = "logged_would_create";
          logEvent({ job: JOB, mode, level: "would", event: "would_create_notion_row", ref: leadId, detail: { name: lead.name, email: lead.email, phone: lead.phone, leadSource: "Website", status: "New Lead", receivedAt: msg.date.toISOString() } });
        }
      } catch (err) {
        notionStatus = "error";
        notionDetail = errText(err).slice(0, 300);
        logEvent({ job: JOB, mode, level: "error", event: "notion_step_failed", ref: leadId, detail: notionDetail });
      }
    }
  }

  // ---- Reply ----
  let replyStatus = reprocessFromLog || !existing ? "pending" : existing.reply_status || "pending";
  let replyDetail: string | null = null;
  let sentAt: string | null = null;
  if (replyStatus === "pending") {
    const now = deps.now();
    const ageHours = (now.getTime() - msg.date.getTime()) / 3_600_000;
    const to = lead.email!;
    const first = firstNameOf(lead.name);
    if (cls.canned) {
      replyStatus = "held_canned";
      replyDetail = "canned 'contact me by email' lead; held until Jared decides";
      logEvent({ job: JOB, mode, level: "info", event: "held_canned_email_request", ref: leadId, detail: { name: lead.name, email: to } });
    } else if (labelPresent(msg.labels, AUTO_REPLIED_LABEL)) {
      replyStatus = "already_replied";
      replyDetail = "thread already has the Lead Auto-Replied label";
    } else if (ageHours > deps.maxReplyAgeHours) {
      replyStatus = "skipped_stale";
      replyDetail = `lead is ${Math.round(ageHours)}h old (> ${deps.maxReplyAgeHours}h); not auto-replying`;
      logEvent({ job: JOB, mode, level: "flag", event: "stale_lead_not_replied", ref: leadId, detail: { name: lead.name, ageHours: Math.round(ageHours) } });
    } else if (mode === "log") {
      replyStatus = "logged_would_send";
      const inWindow = inReplyWindow(now);
      logEvent({
        job: JOB,
        mode,
        level: "would",
        event: "would_send_auto_reply",
        ref: leadId,
        detail: { to, cc: AUTO_REPLY_CC, from: `${AUTO_REPLY_FROM_NAME} <${deps.fromAddress}>`, subject: AUTO_REPLY_SUBJECT, firstName: first, inWindow, label: AUTO_REPLIED_LABEL },
      });
    } else if (!inReplyWindow(now)) {
      replyDetail = `outside 7 AM-7 PM ${TIME_ZONE}; will send when the window opens`;
    } else if (!deps.sender) {
      replyStatus = "failed";
      replyDetail = "SMTP sender not configured";
      logEvent({ job: JOB, mode, level: "flag", event: "reply_not_sent_no_smtp", ref: leadId });
    } else {
      // Re-read labels just before sending: the old routine may have replied in the meantime.
      let labels: string[] = msg.labels;
      try {
        labels = await deps.mail!.labelsOf(msg);
      } catch (err) {
        logEvent({ job: JOB, mode, level: "error", event: "label_recheck_failed", ref: leadId, detail: errText(err) });
        replyStatus = "pending";
        replyDetail = "label re-check failed; will retry";
      }
      if (replyDetail === "label re-check failed; will retry") {
        // leave pending
      } else if (labelPresent(labels, AUTO_REPLIED_LABEL)) {
        replyStatus = "already_replied";
        replyDetail = "label appeared before send (another responder got there first)";
      } else {
        // at-most-once: record 'sending' first so a crash can never double-send
        upsert(leadId, { ...base, notion_status: notionStatus, notion_page_id: notionPage, notion_detail: notionDetail, reply_status: "sending", reply_detail: null });
        try {
          await deps.sender.send({ fromName: AUTO_REPLY_FROM_NAME, fromAddress: deps.fromAddress, to, cc: [AUTO_REPLY_CC], subject: AUTO_REPLY_SUBJECT, text: renderAutoReply(first) });
          replyStatus = "sent";
          sentAt = nowIso();
          logEvent({ job: JOB, mode, level: "did", event: "auto_reply_sent", ref: leadId, detail: { to, name: lead.name } });
        } catch (err) {
          replyStatus = "failed";
          replyDetail = errText(err).slice(0, 300);
          logEvent({ job: JOB, mode, level: "flag", event: "auto_reply_failed", ref: leadId, detail: { to, error: replyDetail } });
        }
        if (replyStatus === "sent") {
          try {
            await deps.mail!.addLabel(msg, AUTO_REPLIED_LABEL);
          } catch (err) {
            logEvent({ job: JOB, mode, level: "flag", event: "label_apply_failed_after_send", ref: leadId, detail: errText(err) });
          }
        }
      }
    }
  }

  upsert(leadId, { ...base, notion_status: notionStatus, notion_page_id: notionPage, notion_detail: notionDetail, reply_status: replyStatus, reply_detail: replyDetail, reply_sent_at: sentAt });
  // When website leads land in the dialer, insertNormalizedLead already broadcasts the new-lead push.
  if (mode === "live" && !existing && !websiteDialerEnabled()) {
    scheduleWebsiteLeadPush({
      name: lead.name,
      location: lead.projectLocation,
      project: lead.projectType,
      leadId,
    });
  }
  return { leadId, name: lead.name, verdict: "ok", reasons: [], canned: cls.canned, notion: notionStatus, reply: replyStatus };
}

let scheduled = false;
export function startWebsiteLeadsScheduler(): void {
  if (scheduled) return;
  const mode = websiteLeadsMode();
  if (mode === "off" && !websiteDialerEnabled()) {
    console.log("[website-leads] mode off and dialer feed off; scheduler not armed");
    return;
  }
  scheduled = true;
  cron.schedule(
    "2,17,32,47 * * * *",
    () => {
      void runWebsiteLeadsJob().catch((err) => console.error("[website-leads] run failed", errText(err)));
    },
    { timezone: TIME_ZONE, name: "website-leads" }
  );
  console.log(`[website-leads] armed every 15 min (mode=${mode}, dialer=${websiteDialerEnabled() ? "on" : "off"})`);
}
