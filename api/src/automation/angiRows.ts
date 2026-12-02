/**
 * Instant Notion row job: the app creates the Customer Pipeline row the moment an Angi lead arrives.
 *
 *  hook      ingestLeads (poll) -> queueNotionRow(leadId) after insertNormalizedLead says created:true.
 *            The queue write is the only thing that happens inline; everything else runs in a background worker,
 *            so intake, push alerts and claims never wait on Notion and a Notion failure can never break them.
 *  wait      up to 2 minutes for the customer email (the app fills it ~40 s after arrival), then proceeds without it.
 *  dedupe    1) Angi Job # (serviceRequestId) found in a row's Notes ("Angi Job #<n>"): exact match
 *            2) phone, 3) name (+ email) with the same conservative rules as the claim sync.
 *            A phone/name row that carries a DIFFERENT Angi Job #, or is older than NOTION_ROWS_REPEAT_DAYS, is a
 *            repeat customer's earlier job: a new row is created with a "possible repeat customer" note.
 *            Several plausible rows = ambiguous: skipped and flagged, never guessed.
 *  map       notion_row_map (lead id -> page id) is written for created and found rows; the claim sync uses it.
 *  recheck   ~3 min after creating, search the Job # again; two rows = flagged (never trashed).
 *  retry     same backoff as the Sales Rep queue (5 min x3, 15 min, then hourly, ~2 days), then "failed" + flag.
 *
 *  NOTION_ROWS_MODE = log (default) | live | off
 *  log   reads Notion (search only) and records what it WOULD create, whether a row already existed, and a day later
 *        whether the Claude batch made the row and how many minutes after arrival. It writes nothing to Notion.
 *  live  creates rows. off: nothing is queued or processed.
 */
import { db, nowIso } from "../db.ts";
import { logEvent } from "./store.ts";
import { notionRowsMode, type JobMode } from "./config.ts";
import {
  backoffMs,
  findPipelineRowsByName,
  findPipelineRowsByPhone,
  loadSalesRepConfig,
  nameTokens,
  normalizePhone,
  notion,
  pickRowByIdentity,
  processSalesRepQueue,
  setMappedPage,
  toZonedLocal,
  type NotionPage,
  type SalesRepConfig,
} from "../notionSalesRep.ts";

type Fetch = typeof fetch;
const JOB = "notion-rows";
const MAX_ATTEMPTS = 60;
const EMAIL_POLL_MS = 15_000;

db.exec(`
CREATE TABLE IF NOT EXISTS notion_rows_queue (
  lead_id TEXT PRIMARY KEY,
  job_no TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | created | logged | done | skipped | flagged | failed
  mode TEXT,                              -- mode in effect when last processed
  outcome TEXT,                           -- would_create | created | exists | ambiguous | duplicate_job_no | too_old | no_token | lead_missing
  via TEXT,                               -- job_no | phone | name (how an existing row was found)
  page_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  wait_until TEXT,                        -- stop waiting for the email after this
  next_attempt_at TEXT,                   -- NULL once nothing is left to do
  rechecks INTEGER NOT NULL DEFAULT 0,
  later_page_id TEXT,                     -- log mode: the row someone else created afterwards
  later_created_time TEXT,
  lag_minutes REAL,                       -- minutes from the lead reaching the app to that row existing
  last_error TEXT,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notion_rows_queue_due ON notion_rows_queue(next_attempt_at);
`);

// ---------- small helpers ----------

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function envNum(name: string, dflt: number, env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

const emailWaitMs = () => envNum("NOTION_ROWS_EMAIL_WAIT_MS", 120_000);
const maxAgeHours = () => envNum("NOTION_ROWS_MAX_AGE_HOURS", 48);
const repeatDays = () => envNum("NOTION_ROWS_REPEAT_DAYS", 14);
const recheckAfterMs = () => envNum("NOTION_ROWS_RECHECK_MS", 180_000);
const logRecheckMs = () => envNum("NOTION_ROWS_LOG_RECHECK_MS", 24 * 3_600_000);

/** Angi's "Job #": serviceRequestId in the lead's stored payload. */
export function extractJobNo(rawJson: string | null | undefined): string | null {
  if (!rawJson) return null;
  let node: unknown;
  try {
    node = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const find = (n: unknown, depth: number): string | null => {
    if (depth > 4 || n === null || typeof n !== "object") return null;
    if (Array.isArray(n)) {
      for (const item of n) {
        const f = find(item, depth + 1);
        if (f) return f;
      }
      return null;
    }
    const rec = n as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (k.toLowerCase() === "servicerequestid" && (typeof v === "string" || typeof v === "number")) {
        const t = String(v).trim();
        if (/^\d{5,14}$/.test(t)) return t;
      }
    }
    for (const v of Object.values(rec)) {
      const f = find(v, depth + 1);
      if (f) return f;
    }
    return null;
  };
  return find(node, 0);
}

function notesOf(page: NotionPage): string {
  const arr = page?.properties?.Notes?.rich_text;
  return Array.isArray(arr) ? arr.map((t: any) => t?.plain_text ?? t?.text?.content ?? "").join("") : "";
}

/** Every "Angi Job #<digits>" mentioned in a row's Notes. */
export function jobNosIn(notes: string): string[] {
  return [...notes.matchAll(/Angi Job #(\d+)/g)].map((m) => m[1]!);
}

function leadDateOf(page: NotionPage): string | null {
  const start = page?.properties?.["Lead Date"]?.date?.start;
  return typeof start === "string" ? start.slice(0, 10) : null;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export async function findRowsByJobNo(fetchImpl: Fetch, cfg: SalesRepConfig, jobNo: string): Promise<NotionPage[]> {
  const out: NotionPage[] = [];
  let cursor: string | undefined;
  do {
    const data = await notion(fetchImpl, cfg, `/data_sources/${cfg.dataSourceId}/query`, {
      method: "POST",
      body: {
        filter: { property: "Notes", rich_text: { contains: `Angi Job #${jobNo}` } },
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      },
    });
    for (const page of data.results || []) {
      // exact number only ("#33" must not match "#3321")
      if (jobNosIn(notesOf(page)).includes(jobNo)) out.push(page);
    }
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => String(a.created_time ?? "").localeCompare(String(b.created_time ?? "")));
}

// ---------- lead -> row ----------

export type AppLead = {
  id: string;
  external_id: string;
  customer_name: string | null;
  phone: string | null;
  email: string | null;
  address_line1: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  service: string | null;
  raw_json: string | null;
  created_at: string;
  imported_at: string | null;
};

const rt = (text: string) => [{ type: "text", text: { content: text.slice(0, 1900) } }];

export function buildAngiRowProperties(lead: AppLead, jobNo: string | null, timeZone: string, repeatOf?: { url?: string; id: string } | null): Record<string, unknown> {
  const notes = [
    jobNo ? `Angi Job #${jobNo}.${lead.service ? ` ${lead.service}` : ""}` : `Angi lead ${lead.external_id}.${lead.service ? ` ${lead.service}` : ""}`,
    `Created by the Apex app (lead ${lead.external_id}).`,
    repeatOf ? `Possible repeat customer, earlier row: ${repeatOf.url ?? repeatOf.id}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const props: Record<string, unknown> = {
    "Customer Name": { title: rt((lead.customer_name || "").trim() || "Angi lead") },
    "Lead Source": { select: { name: "Angi" } },
    Status: { select: { name: "New Lead" } },
    "Lead Date": { date: { start: toZonedLocal(lead.created_at, timeZone).slice(0, 10) } },
    Notes: { rich_text: rt(notes) },
  };
  if (lead.phone?.trim()) props.Phone = { phone_number: lead.phone.trim() };
  if (lead.email?.trim()) props.Email = { email: lead.email.trim() };
  const address = [lead.address_line1, lead.city, [lead.state, lead.zip].filter(Boolean).join(" ")].map((s) => (s ?? "").trim()).filter(Boolean).join(", ");
  if (address) props["Project Address"] = { rich_text: rt(address) };
  return props;
}

export type RowDecision =
  | { kind: "exists"; via: "job_no" | "phone" | "name"; page: NotionPage; extra?: NotionPage[] }
  | { kind: "ambiguous"; reason: string; count: number }
  | { kind: "create"; repeatOf: NotionPage | null };

/** A row that clearly belongs to some other Angi job (different Job #, or much older with no Job # to compare). */
function isOtherJob(page: NotionPage, jobNo: string | null, leadDate: string): boolean {
  const jobs = jobNosIn(notesOf(page));
  if (jobNo && jobs.length && !jobs.includes(jobNo)) return true;
  if (!jobs.length) {
    const d = leadDateOf(page);
    if (d && daysBetween(d, leadDate) > repeatDays()) return true;
  }
  return false;
}

export async function decideRow(fetchImpl: Fetch, cfg: SalesRepConfig, lead: AppLead, jobNo: string | null): Promise<RowDecision> {
  // 1) exact Angi Job #
  if (jobNo) {
    const byJob = await findRowsByJobNo(fetchImpl, cfg, jobNo);
    if (byJob.length) return { kind: "exists", via: "job_no", page: byJob[0]!, extra: byJob.slice(1) };
  }
  const leadDate = toZonedLocal(lead.created_at, cfg.timeZone).slice(0, 10);
  let repeatOf: NotionPage | null = null;
  // 2) phone
  if (normalizePhone(lead.phone).length >= 10) {
    const byPhone = await findPipelineRowsByPhone(fetchImpl, cfg, lead.phone!);
    if (byPhone.length) {
      const same = byPhone.filter((p) => !isOtherJob(p, jobNo, leadDate));
      if (same.length === 1) return { kind: "exists", via: "phone", page: same[0]! };
      if (same.length > 1) return { kind: "ambiguous", reason: "multiple_rows_same_phone", count: same.length };
      return { kind: "create", repeatOf: byPhone[0]! };
    }
  }
  // 3) name (+ email)
  if (nameTokens(lead.customer_name).length) {
    const byName = await findPipelineRowsByName(fetchImpl, cfg, lead.customer_name!);
    const same = byName.filter((p) => !isOtherJob(p, jobNo, leadDate));
    const pick = pickRowByIdentity(same, lead.email, cfg);
    if (pick.kind === "match") return { kind: "exists", via: "name", page: pick.row };
    if (pick.kind === "ambiguous") return { kind: "ambiguous", reason: "name_match_not_certain", count: pick.count };
    repeatOf = byName.find((p) => isOtherJob(p, jobNo, leadDate)) ?? null;
  }
  return { kind: "create", repeatOf };
}

// ---------- queue ----------

type QueueRow = {
  lead_id: string;
  job_no: string | null;
  status: string;
  attempts: number;
  wait_until: string | null;
  rechecks: number;
  page_id: string | null;
  outcome: string | null;
};

function getLeadForRows(leadId: string): AppLead | undefined {
  return db
    .prepare(
      `SELECT id, external_id, customer_name, phone, email, address_line1, city, state, zip, service, raw_json, created_at, imported_at
         FROM leads WHERE id = ?`
    )
    .get(leadId) as AppLead | undefined;
}

function update(leadId: string, fields: Record<string, string | number | null>): void {
  const cols = Object.keys(fields);
  db.prepare(`UPDATE notion_rows_queue SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE lead_id = ?`).run(...cols.map((c) => fields[c]!), nowIso(), leadId);
}

/** Called right after a new lead is saved (poll). Never throws; only writes one local row. */
export function queueNotionRow(leadId: string, mode: JobMode = notionRowsMode(), now: Date = new Date(), kick = true): void {
  try {
    if (mode === "off") return;
    const lead = getLeadForRows(leadId);
    const ts = now.toISOString();
    if (!lead) return;
    const jobNo = extractJobNo(lead.raw_json);
    const ageHours = (now.getTime() - Date.parse(lead.created_at)) / 3_600_000;
    const tooOld = Number.isFinite(ageHours) && ageHours > maxAgeHours();
    const waitUntil = new Date(now.getTime() + emailWaitMs()).toISOString();
    db.prepare(
      `INSERT INTO notion_rows_queue (lead_id, job_no, status, mode, outcome, wait_until, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(lead_id) DO NOTHING`
    ).run(leadId, jobNo, tooOld ? "skipped" : "pending", mode, tooOld ? "too_old" : null, waitUntil, tooOld ? null : ts, ts, ts);
    if (!tooOld && kick) setImmediate(() => void processNotionRowsQueue().catch((err) => console.error("[notion-rows] run failed", errMsg(err))));
  } catch (err) {
    console.error("[notion-rows] queue insert failed", leadId, errMsg(err));
  }
}

let running = false;

export type ProcessOpts = { fetchImpl?: Fetch; cfg?: SalesRepConfig; now?: () => Date; mode?: JobMode; limit?: number };

/** One sweep over due items. Returns how many items were handled. */
export async function processNotionRowsQueue(opts: ProcessOpts = {}): Promise<number> {
  const mode = opts.mode ?? notionRowsMode();
  if (mode === "off" || running) return 0;
  const cfg = opts.cfg ?? loadSalesRepConfig();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => new Date());
  running = true;
  let handled = 0;
  try {
    const due = db
      .prepare(
        `SELECT lead_id, job_no, status, attempts, wait_until, rechecks, page_id, outcome FROM notion_rows_queue
          WHERE status IN ('pending','created','logged') AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?
          ORDER BY next_attempt_at LIMIT ?`
      )
      .all(now().toISOString(), opts.limit ?? 10) as QueueRow[];
    for (const item of due) {
      handled += 1;
      try {
        await processItem(item, mode, cfg, fetchImpl, now());
      } catch (err) {
        const attempts = item.attempts + 1;
        const failed = attempts >= MAX_ATTEMPTS;
        update(item.lead_id, {
          status: failed ? "failed" : item.status,
          attempts,
          last_error: errMsg(err).slice(0, 500),
          next_attempt_at: failed ? null : new Date(now().getTime() + backoffMs(attempts)).toISOString(),
        });
        logEvent({ job: JOB, mode, level: failed ? "flag" : "error", event: failed ? "row_failed_giving_up" : "row_attempt_failed", ref: item.lead_id, detail: { attempts, error: errMsg(err).slice(0, 200) } });
      }
    }
  } finally {
    running = false;
  }
  return handled;
}

/** Make an already-pending claim sync try again now that the row (and its mapping) exists. */
function nudgeClaimSync(leadId: string): void {
  try {
    db.prepare(`UPDATE notion_sales_rep_queue SET next_attempt_at = ? WHERE lead_id = ? AND status = 'pending'`).run(nowIso(), leadId);
    setImmediate(() => void processSalesRepQueue().catch(() => undefined));
  } catch {
    // never block on this
  }
}

async function processItem(item: QueueRow, mode: JobMode, cfg: SalesRepConfig, fetchImpl: Fetch, now: Date): Promise<void> {
  const lead = getLeadForRows(item.lead_id);
  if (!lead) {
    update(item.lead_id, { status: "skipped", outcome: "lead_missing", next_attempt_at: null, mode });
    return;
  }

  // Follow-up checks on rows handled earlier
  if (item.status === "created") return recheckCreated(item, lead, mode, cfg, fetchImpl, now);
  if (item.status === "logged") return recheckLogged(item, lead, mode, cfg, fetchImpl, now);

  // Wait (without burning attempts) for the customer email, up to the deadline.
  if (!lead.email?.trim() && item.wait_until && now.toISOString() < item.wait_until) {
    const next = Math.min(now.getTime() + EMAIL_POLL_MS, Date.parse(item.wait_until));
    update(item.lead_id, { next_attempt_at: new Date(next).toISOString() });
    return;
  }

  if (!cfg.token) {
    if (mode === "log") {
      update(item.lead_id, { status: "logged", mode, outcome: "no_token", next_attempt_at: null });
      logEvent({ job: JOB, mode, level: "info", event: "no_notion_token", ref: item.lead_id });
    }
    // live without a token: leave it pending; it is picked up once the token is set
    else update(item.lead_id, { next_attempt_at: new Date(now.getTime() + backoffMs(3)).toISOString(), last_error: "NOTION_TOKEN unset" });
    return;
  }

  const jobNo = item.job_no ?? extractJobNo(lead.raw_json);
  const decision = await decideRow(fetchImpl, cfg, lead, jobNo);

  if (decision.kind === "ambiguous") {
    update(item.lead_id, { status: "flagged", mode, outcome: "ambiguous", detail: JSON.stringify({ reason: decision.reason, count: decision.count }), next_attempt_at: null, last_error: null });
    logEvent({ job: JOB, mode, level: "flag", event: "ambiguous_existing_rows", ref: item.lead_id, detail: { jobNo, reason: decision.reason, count: decision.count } });
    return;
  }

  if (decision.kind === "exists") {
    if (mode === "live") setMappedPage(item.lead_id, decision.page.id, jobNo, decision.via);
    update(item.lead_id, { status: "done", mode, outcome: "exists", via: decision.via, page_id: decision.page.id, next_attempt_at: null, last_error: null });
    if (decision.via === "job_no" && decision.extra?.length) {
      logEvent({ job: JOB, mode, level: "flag", event: "duplicate_job_no", ref: item.lead_id, detail: { jobNo, pages: [decision.page.id, ...decision.extra.map((p) => p.id)] } });
    }
    logEvent({ job: JOB, mode, level: mode === "live" ? "did" : "info", event: "row_already_exists", ref: item.lead_id, detail: { jobNo, via: decision.via, page: decision.page.id } });
    if (mode === "live") nudgeClaimSync(item.lead_id);
    return;
  }

  // decision.kind === "create"
  if (mode === "log") {
    update(item.lead_id, {
      status: "logged",
      mode,
      outcome: "would_create",
      detail: JSON.stringify({ repeatOf: decision.repeatOf?.id ?? null, hadEmail: Boolean(lead.email?.trim()) }),
      next_attempt_at: new Date(now.getTime() + logRecheckMs()).toISOString(),
      last_error: null,
    });
    logEvent({ job: JOB, mode, level: "would", event: "would_create_row", ref: item.lead_id, detail: { jobNo, repeatOf: decision.repeatOf?.id ?? null } });
    return;
  }

  const created: NotionPage = await notion(fetchImpl, cfg, `/pages`, {
    method: "POST",
    body: {
      parent: { type: "data_source_id", data_source_id: cfg.dataSourceId },
      properties: buildAngiRowProperties(lead, jobNo, cfg.timeZone, decision.repeatOf ? { id: decision.repeatOf.id, url: decision.repeatOf.url } : null),
    },
  });
  setMappedPage(item.lead_id, created.id, jobNo, "created");
  update(item.lead_id, {
    status: "created",
    mode,
    outcome: "created",
    page_id: created.id,
    next_attempt_at: new Date(now.getTime() + recheckAfterMs()).toISOString(),
    last_error: null,
  });
  logEvent({ job: JOB, mode, level: "did", event: "row_created", ref: item.lead_id, detail: { jobNo, page: created.id, repeatOf: decision.repeatOf?.id ?? null } });
  nudgeClaimSync(item.lead_id);
}

/** After creating: the same Job # must still be on exactly one row. Two rows are flagged, never trashed. */
async function recheckCreated(item: QueueRow, lead: AppLead, mode: JobMode, cfg: SalesRepConfig, fetchImpl: Fetch, _now: Date): Promise<void> {
  const jobNo = item.job_no ?? extractJobNo(lead.raw_json);
  if (!jobNo || !cfg.token) {
    update(item.lead_id, { status: "done", next_attempt_at: null });
    return;
  }
  const rows = await findRowsByJobNo(fetchImpl, cfg, jobNo);
  if (rows.length > 1) {
    update(item.lead_id, { status: "flagged", outcome: "duplicate_job_no", detail: JSON.stringify({ pages: rows.map((r) => r.id) }), next_attempt_at: null });
    logEvent({ job: JOB, mode, level: "flag", event: "duplicate_job_no", ref: item.lead_id, detail: { jobNo, pages: rows.map((r) => r.id), keepOldest: rows[0]!.id } });
    return;
  }
  update(item.lead_id, { status: "done", next_attempt_at: null });
}

/** Log mode: a day later, did someone else (the Claude batch) create the row, and how long after arrival? */
async function recheckLogged(item: QueueRow, lead: AppLead, mode: JobMode, cfg: SalesRepConfig, fetchImpl: Fetch, now: Date): Promise<void> {
  const jobNo = item.job_no ?? extractJobNo(lead.raw_json);
  if (!jobNo || !cfg.token || item.outcome !== "would_create") {
    update(item.lead_id, { next_attempt_at: null });
    return;
  }
  const rows = await findRowsByJobNo(fetchImpl, cfg, jobNo);
  const first = rows[0];
  if (first) {
    const arrived = Date.parse(lead.imported_at || lead.created_at);
    const made = Date.parse(first.created_time ?? "");
    update(item.lead_id, {
      later_page_id: first.id,
      later_created_time: first.created_time ?? null,
      lag_minutes: Number.isFinite(made) && Number.isFinite(arrived) ? Math.round(((made - arrived) / 60_000) * 10) / 10 : null,
      next_attempt_at: null,
      rechecks: item.rechecks + 1,
    });
    return;
  }
  const rechecks = item.rechecks + 1;
  if (rechecks < 2) {
    update(item.lead_id, { rechecks, next_attempt_at: new Date(now.getTime() + logRecheckMs()).toISOString() });
  } else {
    update(item.lead_id, { rechecks, next_attempt_at: null });
    logEvent({ job: JOB, mode, level: "flag", event: "no_row_after_48h", ref: item.lead_id, detail: { jobNo } });
  }
}

// ---------- scheduler + report ----------

let timer: NodeJS.Timeout | undefined;

export function startNotionRowsWorker(): void {
  if (timer) return;
  const mode = notionRowsMode();
  if (mode === "off") {
    console.log("[notion-rows] mode off; worker not armed");
    return;
  }
  timer = setInterval(() => {
    void processNotionRowsQueue().catch((err) => console.error("[notion-rows] sweep failed", errMsg(err)));
  }, EMAIL_POLL_MS);
  timer.unref?.();
  console.log(`[notion-rows] armed (mode=${mode})${loadSalesRepConfig().token ? "" : "; NOTION_TOKEN unset, log entries will say no_token"}`);
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

/** Read-only review data for the log-only week. Contains no secrets and no customer details. */
export function notionRowsStatus() {
  const counts = (col: string) =>
    Object.fromEntries(
      (db.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM notion_rows_queue GROUP BY ${col}`).all() as { k: string | null; n: number }[]).map((r) => [r.k ?? "none", Number(r.n)])
    );
  const lags = (db.prepare(`SELECT lag_minutes AS m FROM notion_rows_queue WHERE lag_minutes IS NOT NULL ORDER BY lag_minutes`).all() as { m: number }[]).map((r) => Number(r.m));
  const wouldCreate = (db.prepare(`SELECT COUNT(*) AS n FROM notion_rows_queue WHERE outcome = 'would_create'`).get() as { n: number }).n;
  const noRowYet = (db.prepare(`SELECT COUNT(*) AS n FROM notion_rows_queue WHERE outcome = 'would_create' AND later_page_id IS NULL AND next_attempt_at IS NULL`).get() as { n: number }).n;
  return {
    mode: notionRowsMode(),
    tokenSet: Boolean(loadSalesRepConfig().token),
    status: counts("status"),
    outcome: counts("outcome"),
    viaForExisting: counts("via"),
    mappedRows: (db.prepare(`SELECT COUNT(*) AS n FROM notion_row_map`).get() as { n: number }).n,
    logWeek: {
      wouldCreate,
      claudeRowFound: lags.length,
      noRowFoundAfterRecheck: noRowYet,
      claudeLagMinutes: { median: percentile(lags, 0.5), p90: percentile(lags, 0.9), max: lags.length ? lags[lags.length - 1]! : null },
    },
    recent: db
      .prepare(
        `SELECT lead_id, job_no, status, mode, outcome, via, page_id, attempts, later_page_id, lag_minutes, last_error, created_at, updated_at
           FROM notion_rows_queue ORDER BY created_at DESC LIMIT 40`
      )
      .all(),
  };
}
