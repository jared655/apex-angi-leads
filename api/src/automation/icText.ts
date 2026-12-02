/**
 * Initial Concept client text job (replaces the "IC EMAIL BOT" routine) for CLEAR-CUT cases only.
 *
 * Finds new (not Re:/Fwd:) "Initial Concept" emails from an @apexdraftingservices.com drafter that do not carry the
 * "IC Text Sent" label, and texts the client from Quo (435) 990-3556 ONLY when ALL of these hold:
 *   - an outside (non-Apex) recipient matches exactly one Customer Pipeline row by email
 *   - the person is not on the hard blocklist (by name or resolved phone)
 *   - the phone is not in the inbound-STOP suppression table (and no STOP in the live Quo thread)
 *   - no text of any kind to that client in the last 3 hours (Quo API); a failed lookup means NO send
 * Everything else is flagged for review (logged, and pushed to Jared in live mode). Weekdays 8 AM-6 PM Denver.
 *
 *  IC_TEXT_MODE = log (default) | live | off
 */
import cron from "node-cron";
import { db, nowIso } from "../db.ts";
import { APEX_DOMAIN, icTextMode, inIcTextWindow, TIME_ZONE, type JobMode } from "./config.ts";
import { gmailCredsFromEnv, ImapMailSource, labelPresent, type MailMessage, type MailSource } from "./mail.ts";
import { findRowsByEmail, notionCfgFromEnv, type NotionCfg, type PipelineRow } from "./notionPipeline.ts";
import { notifyFlags } from "./notify.ts";
import { quoSendSms } from "./quoApi.ts";
import { blockReason, ensureSuppressionReady, inspectThread, QUO_PHONE_NUMBER_ID, toE164 } from "./smsGuard.ts";
import { logEvent } from "./store.ts";
import { firstNameOf, renderIcSms } from "./templates.ts";

type Fetch = typeof fetch;

const JOB = "ic-text";
export const IC_LABEL = "IC Text Sent";

export type IcDeps = {
  mail: MailSource | null;
  notion: NotionCfg | null;
  quoApiKey: string | undefined;
  fetchImpl: Fetch;
  now: () => Date;
  fromNumber: string;
  lookbackDays: number;
  maxAgeHours: number;
  maxLookupAttempts: number;
  /** override for tests: skip the suppression seed */
  suppressionReady?: () => Promise<boolean>;
  push?: Parameters<typeof notifyFlags>[2];
};

export function defaultIcDeps(): IcDeps {
  const creds = gmailCredsFromEnv();
  return {
    mail: creds ? new ImapMailSource(creds) : null,
    notion: notionCfgFromEnv(),
    quoApiKey: process.env.QUO_API_KEY?.trim() || undefined,
    fetchImpl: fetch,
    now: () => new Date(),
    fromNumber: (process.env.IC_TEXT_FROM_NUMBER || process.env.QUO_FROM_NUMBER || "+14359903556").trim(),
    lookbackDays: Number(process.env.IC_TEXT_LOOKBACK_DAYS || 2),
    maxAgeHours: Number(process.env.IC_TEXT_MAX_AGE_HOURS || 24),
    maxLookupAttempts: 3,
  };
}

type Row = { message_key: string; mode: string; status: string; attempts: number };

function getRow(key: string): Row | undefined {
  return db.prepare(`SELECT message_key, mode, status, attempts FROM ic_text_log WHERE message_key = ?`).get(key) as Row | undefined;
}

function upsert(key: string, fields: Record<string, string | number | null>): void {
  const ts = nowIso();
  const cols = Object.keys(fields);
  const updates = cols.map((c) => `${c} = excluded.${c}`).join(", ");
  db.prepare(
    `INSERT INTO ic_text_log (message_key, ${cols.join(", ")}, created_at, updated_at) VALUES (?, ${cols.map(() => "?").join(", ")}, ?, ?)
     ON CONFLICT(message_key) DO UPDATE SET ${updates}, updated_at = excluded.updated_at`
  ).run(key, ...cols.map((c) => fields[c] as string | number | null), ts, ts);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type IcOutcome = { key: string; subject: string; status: string; reason: string | null };
export type IcRunSummary = { mode: JobMode; skipped?: string; examined: number; outcomes: IcOutcome[] };

const NOT_NEW_SUBJECT = /^\s*(re|fw|fwd)\s*:/i;

/** A drafter's brand-new Initial Concept email (not a reply or forward, not from Jared himself). */
export function isDrafterInitialConcept(m: MailMessage): boolean {
  if (!/initial concept/i.test(m.subject)) return false;
  if (NOT_NEW_SUBJECT.test(m.subject) || m.inReplyTo) return false;
  const [local, domain] = m.from.split("@");
  if (domain !== APEX_DOMAIN) return false;
  if (local === "jared") return false;
  return true;
}

export function outsideRecipients(m: MailMessage): string[] {
  const set = new Set<string>();
  for (const a of [...m.to, ...m.cc]) {
    const addr = a.toLowerCase();
    if (addr && !addr.endsWith(`@${APEX_DOMAIN}`)) set.add(addr);
  }
  return [...set];
}

let inFlight = false;

export async function runIcTextJob(opts: { mode?: JobMode; deps?: Partial<IcDeps> } = {}): Promise<IcRunSummary> {
  const mode = opts.mode ?? icTextMode();
  const summary: IcRunSummary = { mode, examined: 0, outcomes: [] };
  if (mode === "off") return { ...summary, skipped: "mode off" };
  if (inFlight) return { ...summary, skipped: "already running" };
  const deps: IcDeps = { ...defaultIcDeps(), ...opts.deps };
  if (!deps.mail) {
    logEvent({ job: JOB, mode, level: "error", event: "gmail_not_configured", detail: "GMAIL_JARED_APP_PASSWORD is not set; IC text job cannot read mail" });
    return { ...summary, skipped: "gmail not configured" };
  }
  inFlight = true;
  try {
    const ready = await (deps.suppressionReady ? deps.suppressionReady() : ensureSuppressionReady({ fetchImpl: deps.fetchImpl }));
    if (!ready) {
      logEvent({ job: JOB, mode, level: "error", event: "suppression_list_not_ready", detail: "STOP suppression list could not be seeded; no IC texts this run" });
      return { ...summary, skipped: "suppression list not ready" };
    }
    let messages: MailMessage[];
    try {
      messages = await deps.mail.search({ gmraw: `subject:"Initial Concept" from:${APEX_DOMAIN} -label:IC-Text-Sent newer_than:${deps.lookbackDays}d` });
    } catch (err) {
      logEvent({ job: JOB, mode, level: "error", event: "imap_search_failed", detail: errText(err) });
      return { ...summary, skipped: "imap error" };
    }
    const candidates = messages.filter(isDrafterInitialConcept).sort((a, b) => a.date.getTime() - b.date.getTime());
    summary.examined = candidates.length;
    for (const msg of candidates) {
      try {
        const out = await processMessage(msg, mode, deps);
        if (out) summary.outcomes.push(out);
      } catch (err) {
        logEvent({ job: JOB, mode, level: "error", event: "ic_processing_failed", ref: msg.key, detail: errText(err) });
      }
    }
    if (mode === "live") await notifyFlags(JOB, "IC text", deps.push);
    return summary;
  } finally {
    inFlight = false;
  }
}

async function processMessage(msg: MailMessage, mode: JobMode, deps: IcDeps): Promise<IcOutcome | null> {
  const existing = getRow(msg.key);
  const fromLog = !!existing && existing.mode === "log" && mode === "live";
  if (existing && !fromLog) {
    if (existing.mode === "log") return null;
    if (existing.status !== "pending") return null; // sent / flagged / sending / failed are final
  }
  if (labelPresent(msg.labels, IC_LABEL)) return null;

  const recipients = outsideRecipients(msg);
  const base: Record<string, string | number | null> = {
    folder: msg.folder,
    uid: msg.uid,
    subject: msg.subject.slice(0, 200),
    from_addr: msg.from,
    recipients: recipients.join(","),
    received_at: msg.date.toISOString(),
    mode,
  };
  const attempts = existing && !fromLog ? existing.attempts : 0;

  const finish = (status: string, reason: string | null, extra: Record<string, string | number | null> = {}): IcOutcome => {
    upsert(msg.key, { ...base, status, reason, attempts: (extra.attempts as number | undefined) ?? attempts, ...extra });
    return { key: msg.key, subject: msg.subject, status, reason };
  };
  const flag = (reason: string, detail?: unknown, extra: Record<string, string | number | null> = {}): IcOutcome => {
    logEvent({ job: JOB, mode, level: "flag", event: `review_${reason}`, ref: msg.subject.slice(0, 80), detail });
    return finish("flagged", reason, extra);
  };

  const now = deps.now();
  const ageHours = (now.getTime() - msg.date.getTime()) / 3_600_000;
  if (ageHours > deps.maxAgeHours) {
    if (fromLog) {
      logEvent({ job: JOB, mode, level: "info", event: "stale_logged_email_not_texted", ref: msg.subject.slice(0, 80) });
      return finish("skipped_stale", `email is ${Math.round(ageHours)}h old`);
    }
    return flag("stale_email", { ageHours: Math.round(ageHours) });
  }

  if (!recipients.length) return flag("no_client_on_email", "drafter sent only to Apex addresses");
  if (!deps.notion) return flag("notion_not_configured");

  // exactly one Notion row by outside-recipient email
  const rows = new Map<string, PipelineRow>();
  try {
    for (const addr of recipients) for (const r of await findRowsByEmail(deps.fetchImpl, deps.notion, addr)) rows.set(r.id, r);
  } catch (err) {
    return retryOrFlag("notion_lookup_failed", errText(err));
  }
  if (rows.size === 0) return flag("no_notion_match", { recipients });
  if (rows.size > 1) return flag("multiple_notion_rows", { rows: [...rows.values()].map((r) => ({ name: r.name, url: r.url })) });
  const row = [...rows.values()][0]!;
  if (row.status === "Lost") return flag("row_status_lost", { page: row.url });
  const phone = toE164(row.phone);
  if (!phone) return flag("no_valid_phone", { page: row.url });
  const first = firstNameOf(row.name);
  if (!first) return flag("no_first_name", { page: row.url });
  const extraBase = { notion_page_id: row.id, phone: phone.slice(-4) };

  const blocked = blockReason({ phone, name: row.name });
  if (blocked) return flag(blocked, { page: row.url }, extraBase);

  // Quo: live thread check (STOP + any text in the last 3 hours). Failure = no send.
  if (!deps.quoApiKey) return flag("quo_not_configured", undefined, extraBase);
  let thread;
  try {
    thread = await inspectThread({ apiKey: deps.quoApiKey, phone, now, fetchImpl: deps.fetchImpl });
  } catch (err) {
    return retryOrFlag("quo_lookup_failed", errText(err), extraBase);
  }
  if (thread.stop) return flag("client_sent_stop", { page: row.url }, extraBase);
  if (thread.recentOutbound) return flag("recent_text_within_3h", { at: thread.recentOutbound.createdAt, page: row.url }, extraBase);

  const content = renderIcSms(first);
  const inWindow = inIcTextWindow(now);

  if (mode === "log") {
    logEvent({ job: JOB, mode, level: "would", event: "would_send_ic_text", ref: msg.subject.slice(0, 80), detail: { client: row.name, page: row.url, phoneLast4: phone.slice(-4), from: deps.fromNumber, inWindow, content } });
    return finish("logged_would_send", null, extraBase);
  }
  if (!inWindow) return finish("pending", `outside weekday 8 AM-6 PM ${TIME_ZONE}`, extraBase);

  // live: re-check the label, record 'sending' (at-most-once), send, label
  try {
    if (labelPresent(await deps.mail!.labelsOf(msg), IC_LABEL)) return finish("skipped_label_present", "IC Text Sent label appeared before send", extraBase);
  } catch (err) {
    return retryOrFlag("label_recheck_failed", errText(err), extraBase);
  }
  finish("sending", null, extraBase);
  const sent = await quoSendSms(deps.fetchImpl, deps.quoApiKey, { from: deps.fromNumber, to: phone, content });
  if (!sent.ok) return flag("sms_send_failed", sent.detail, extraBase);
  logEvent({ job: JOB, mode, level: "did", event: "ic_text_sent", ref: msg.subject.slice(0, 80), detail: { client: row.name, phoneLast4: phone.slice(-4) } });
  const out = finish("sent", null, { ...extraBase, sms_sent_at: nowIso() });
  try {
    await deps.mail!.addLabel(msg, IC_LABEL);
  } catch (err) {
    logEvent({ job: JOB, mode, level: "flag", event: "label_apply_failed_after_text", ref: msg.subject.slice(0, 80), detail: errText(err) });
  }
  return out;

  function retryOrFlag(reason: string, detail: string, extra: Record<string, string | number | null> = {}): IcOutcome {
    const n = attempts + 1;
    if (n >= deps.maxLookupAttempts) return flag(reason, detail, { ...extra, attempts: n });
    logEvent({ job: JOB, mode, level: "error", event: reason, ref: msg.subject.slice(0, 80), detail: `attempt ${n}: ${detail}` });
    return finish("pending", `${reason} (attempt ${n})`, { ...extra, attempts: n });
  }
}

let scheduled = false;
export function startIcTextScheduler(): void {
  if (scheduled) return;
  const mode = icTextMode();
  if (mode === "off") {
    console.log("[ic-text] mode off; scheduler not armed");
    return;
  }
  scheduled = true;
  cron.schedule(
    "7,22,37,52 * * * *",
    () => {
      void runIcTextJob().catch((err) => console.error("[ic-text] run failed", errText(err)));
    },
    { timezone: TIME_ZONE, name: "ic-text" }
  );
  console.log(`[ic-text] armed every 15 min (mode=${mode})`);
}

export { QUO_PHONE_NUMBER_ID };
