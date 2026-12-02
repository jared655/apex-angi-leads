/**
 * Claim -> Notion Customer Pipeline "Sales Rep" sync.
 *
 * After a claim commits, the lead is queued here. A background worker finds the
 * pipeline row by normalized phone and, only when "Sales Rep" is empty, sets
 * "Sales Rep" (person) and "Sales Rep Assigned" (date, America/Denver) in one update.
 * It also sets "Last Contacted" (= claim date) and "Follow Up Date" (= claim date + 1 day), America/Denver
 * dates, each only when empty. If no row has the lead's phone (Notion phones sometimes differ from Angi's),
 * it falls back to the customer name (plus email when both sides have one) and only accepts a single,
 * unambiguous row; anything else is skipped and reported as "ambiguous".
 * Existing values are never overwritten. Failures and "no row yet" are
 * retried from the SQLite queue, so the claim itself never waits on or fails because of Notion.
 *
 * Config (env):
 *   NOTION_TOKEN                     secret; sync is disabled when unset
 *   NOTION_PIPELINE_DATA_SOURCE_ID   default Customer Pipeline data source
 *   NOTION_SALES_REP_MAP             "appUserId:notionUserId,..." (e.g. user_jared:36dd...)
 *   NOTION_SALES_REP_PROPERTY        default "Sales Rep"
 *   NOTION_SALES_REP_DATE_PROPERTY   default "Sales Rep Assigned"
 *   NOTION_SYNC_TIMEZONE             default America/Denver
 *   NOTION_SYNC_INTERVAL_MS          retry sweep, default 300000 (5 min)
 */
import { db, nowIso } from "./db.ts";

const NOTION_VERSION = "2025-09-03";
const MAX_ATTEMPTS = 60; // ~2 days of backoff for rows the importer/Zapier creates late

db.exec(`
CREATE TABLE IF NOT EXISTS notion_sales_rep_queue (
  lead_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|done|skipped|failed
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notion_sales_rep_queue_due ON notion_sales_rep_queue(status, next_attempt_at);

-- lead id -> Customer Pipeline page, written by the instant-row job (automation/angiRows.ts).
-- The claim sync uses it to go straight to the page instead of searching by phone or name.
CREATE TABLE IF NOT EXISTS notion_row_map (
  lead_id TEXT PRIMARY KEY,
  notion_page_id TEXT NOT NULL,
  job_no TEXT,
  how_found TEXT NOT NULL, -- created | job_no | phone | name
  created_at TEXT NOT NULL
);
`);

export function getMappedPageId(leadId: string): string | null {
  const r = db.prepare(`SELECT notion_page_id FROM notion_row_map WHERE lead_id = ?`).get(leadId) as { notion_page_id: string } | undefined;
  return r?.notion_page_id ?? null;
}

export function setMappedPage(leadId: string, pageId: string, jobNo: string | null, howFound: string): void {
  db.prepare(
    `INSERT INTO notion_row_map (lead_id, notion_page_id, job_no, how_found, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(lead_id) DO NOTHING`
  ).run(leadId, pageId, jobNo, howFound, nowIso());
}

type Fetch = typeof fetch;

export type SalesRepConfig = {
  token?: string;
  dataSourceId: string;
  repMap: Record<string, string>;
  repProperty: string;
  dateProperty: string;
  timeZone: string;
  /** Exact pipeline property names; defaults below match the Customer Pipeline schema. */
  lastContactedProperty?: string;
  followUpProperty?: string;
  nameProperty?: string;
  emailProperty?: string;
};

const DEFAULT_LAST_CONTACTED_PROPERTY = "Last Contacted";
const DEFAULT_FOLLOW_UP_PROPERTY = "Follow Up Date";
const DEFAULT_NAME_PROPERTY = "Customer Name";
const DEFAULT_EMAIL_PROPERTY = "Email";

export function loadSalesRepConfig(env: NodeJS.ProcessEnv = process.env): SalesRepConfig {
  const repMap: Record<string, string> = {};
  for (const pair of (env.NOTION_SALES_REP_MAP || "").split(",")) {
    const [appId, notionId] = pair.split(":").map((s) => s.trim());
    if (appId && notionId) repMap[appId] = notionId;
  }
  return {
    token: env.NOTION_TOKEN || undefined,
    dataSourceId: env.NOTION_PIPELINE_DATA_SOURCE_ID || "d7ce6308-5da3-44f1-b26d-daf0e6e8e7d7",
    repMap,
    repProperty: env.NOTION_SALES_REP_PROPERTY || "Sales Rep",
    dateProperty: env.NOTION_SALES_REP_DATE_PROPERTY || "Sales Rep Assigned",
    timeZone: env.NOTION_SYNC_TIMEZONE || "America/Denver",
    lastContactedProperty: env.NOTION_LAST_CONTACTED_PROPERTY || DEFAULT_LAST_CONTACTED_PROPERTY,
    followUpProperty: env.NOTION_FOLLOW_UP_PROPERTY || DEFAULT_FOLLOW_UP_PROPERTY,
    nameProperty: env.NOTION_NAME_PROPERTY || DEFAULT_NAME_PROPERTY,
    emailProperty: env.NOTION_EMAIL_PROPERTY || DEFAULT_EMAIL_PROPERTY,
  };
}

export function normalizePhone(raw: string | null | undefined): string {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  return digits;
}

/** ISO instant -> wall-clock "YYYY-MM-DDTHH:mm:ss" in the given zone (Notion date + time_zone). */
export function toZonedLocal(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

/** Called right after a claim commits. Never throws. */
export function queueSalesRepSync(leadId: string, userId: string, claimedAt: string): void {
  try {
    const ts = nowIso();
    db.prepare(
      `INSERT INTO notion_sales_rep_queue (lead_id, user_id, claimed_at, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)
       ON CONFLICT(lead_id) DO NOTHING`
    ).run(leadId, userId, claimedAt, ts, ts, ts);
    setImmediate(() => {
      void processSalesRepQueue().catch((err) => console.error("[notion sales rep] run failed", errMsg(err)));
    });
  } catch (err) {
    console.error("[notion sales rep] queue insert failed", leadId, errMsg(err));
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function backoffMs(attempts: number): number {
  if (attempts <= 3) return 5 * 60_000; // first 15 min: every 5 min
  if (attempts <= 12) return 15 * 60_000;
  return 60 * 60_000;
}

export async function notion(fetchImpl: Fetch, cfg: SalesRepConfig, path: string, init: { method: string; body?: unknown }) {
  const res = await fetchImpl(`https://api.notion.com/v1${path}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Notion ${init.method} ${path.split("?")[0]} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

export type NotionPage = { id: string; url?: string; created_time?: string; archived?: boolean; in_trash?: boolean; properties: Record<string, any> };

/** "YYYY-MM-DD" plus n days (calendar math, no time zone involved). */
export function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Claim date and next day as America/Denver calendar dates. */
export function claimDates(claimedAt: string, timeZone: string): { lastContacted: string; followUp: string } {
  const lastContacted = toZonedLocal(claimedAt, timeZone).slice(0, 10);
  return { lastContacted, followUp: addDays(lastContacted, 1) };
}

/** Lower-case name tokens with punctuation and parenthesised bits kept as words: "Laurie Harris (Sikes)" -> laurie harris sikes. */
export function nameTokens(raw: string | null | undefined): string[] {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** Same person's name: identical tokens, or the shorter name (2+ tokens) is wholly contained in the longer one. */
export function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = new Set(nameTokens(a));
  const tb = new Set(nameTokens(b));
  if (!ta.size || !tb.size) return false;
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if (small.size === big.size) return [...small].every((t) => big.has(t));
  if (small.size < 2) return false;
  return [...small].every((t) => big.has(t));
}

function titleText(page: NotionPage, prop: string): string {
  const arr = page?.properties?.[prop]?.title;
  return Array.isArray(arr) ? arr.map((t: any) => t?.plain_text ?? "").join("") : "";
}

function emailOf(page: NotionPage, prop: string): string {
  return String(page?.properties?.[prop]?.email || "").trim().toLowerCase();
}

export async function findPipelineRowsByPhone(fetchImpl: Fetch, cfg: SalesRepConfig, phone: string): Promise<NotionPage[]> {
  const digits = normalizePhone(phone);
  if (digits.length < 7) return [];
  const pages: NotionPage[] = [];
  let cursor: string | undefined;
  do {
    const data = await notion(fetchImpl, cfg, `/data_sources/${cfg.dataSourceId}/query`, {
      method: "POST",
      body: {
        filter: { property: "Phone", phone_number: { contains: digits.slice(-4) } },
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      },
    });
    for (const page of data.results || []) {
      if (normalizePhone(page?.properties?.Phone?.phone_number) === digits) pages.push(page);
    }
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return pages;
}

/** Rows whose Customer Name matches the lead's name (candidates only; see pickRowByIdentity). */
export async function findPipelineRowsByName(fetchImpl: Fetch, cfg: SalesRepConfig, name: string): Promise<NotionPage[]> {
  const tokens = nameTokens(name);
  if (!tokens.length) return [];
  const longest = [...tokens].sort((a, b) => b.length - a.length)[0];
  if (longest.length < 3) return [];
  const nameProp = cfg.nameProperty ?? DEFAULT_NAME_PROPERTY;
  const pages: NotionPage[] = [];
  let cursor: string | undefined;
  do {
    const data = await notion(fetchImpl, cfg, `/data_sources/${cfg.dataSourceId}/query`, {
      method: "POST",
      body: {
        filter: { property: nameProp, title: { contains: longest } },
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      },
    });
    for (const page of data.results || []) {
      if (namesMatch(titleText(page, nameProp), name)) pages.push(page);
    }
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return pages;
}

export type RowPick = { kind: "match"; row: NotionPage } | { kind: "none" } | { kind: "ambiguous"; count: number };

/**
 * Conservative pick among name-matching rows. With an email on both sides it must be equal (a different
 * email on a same-name row is treated as possibly another person -> ambiguous). A row with no email only
 * counts when it is the single candidate. More than one plausible row is ambiguous and is never written.
 */
export function pickRowByIdentity(candidates: NotionPage[], leadEmail: string | null | undefined, cfg: SalesRepConfig): RowPick {
  if (!candidates.length) return { kind: "none" };
  const emailProp = cfg.emailProperty ?? DEFAULT_EMAIL_PROPERTY;
  const le = String(leadEmail || "").trim().toLowerCase();
  if (le) {
    const same = candidates.filter((p) => emailOf(p, emailProp) === le);
    if (same.length === 1) return { kind: "match", row: same[0] };
    if (same.length > 1) return { kind: "ambiguous", count: same.length };
    const blank = candidates.filter((p) => !emailOf(p, emailProp));
    if (candidates.length === 1 && blank.length === 1) return { kind: "match", row: blank[0] };
    return { kind: "ambiguous", count: candidates.length };
  }
  if (candidates.length === 1) return { kind: "match", row: candidates[0] };
  return { kind: "ambiguous", count: candidates.length };
}

export type SyncOutcome =
  | { kind: "updated"; pageIds: string[]; skippedPageIds: string[]; matchedBy: "phone" | "name" | "map" }
  | { kind: "already_set"; pageIds: string[] }
  | { kind: "no_match" }
  | { kind: "ambiguous"; count: number }
  | { kind: "no_mapping" }
  | { kind: "no_phone" };

export type SyncLead = {
  phone: string | null;
  customer_name?: string | null;
  email?: string | null;
  /** Page id from notion_row_map (the instant-row job). Used directly when the page is still live. */
  pageId?: string | null;
};

function dateEmpty(page: NotionPage, prop: string): boolean {
  return !page?.properties?.[prop]?.date?.start;
}

/**
 * Find the row (phone first, then name/email) and fill what is empty: Sales Rep + Sales Rep Assigned,
 * Last Contacted (claim date) and Follow Up Date (claim date + 1). Never overwrites a filled value.
 * opts.setContactDates=false skips the two contact dates (used by the historical backfill).
 */
export async function syncSalesRepForLead(
  lead: SyncLead,
  userId: string,
  claimedAt: string,
  cfg: SalesRepConfig,
  fetchImpl: Fetch = fetch,
  opts: { dryRun?: boolean; setContactDates?: boolean } = {}
): Promise<SyncOutcome> {
  const stored = db
    .prepare("SELECT notion_user_id FROM users WHERE id = ?")
    .get(userId) as { notion_user_id: string | null } | undefined;
  const notionUserId = stored?.notion_user_id || cfg.repMap[userId];
  if (!notionUserId) return { kind: "no_mapping" };
  let rows: NotionPage[] = [];
  let matchedBy: "phone" | "name" | "map" = "phone";
  if (lead.pageId) {
    try {
      const mapped: NotionPage = await notion(fetchImpl, cfg, `/pages/${lead.pageId}`, { method: "GET" });
      if (mapped && !mapped.archived && !mapped.in_trash) {
        rows = [{ ...mapped, id: mapped.id || lead.pageId }];
        matchedBy = "map";
      }
    } catch {
      // mapped page unreadable (deleted or no access): fall back to searching below
    }
  }
  if (!rows.length) {
    const hasPhone = normalizePhone(lead.phone).length >= 10;
    const hasName = nameTokens(lead.customer_name).length > 0;
    if (!hasPhone && !hasName) return { kind: "no_phone" };
    rows = hasPhone ? await findPipelineRowsByPhone(fetchImpl, cfg, lead.phone!) : [];
    matchedBy = "phone";
    if (!rows.length) {
      if (!hasName) return { kind: "no_match" };
      const candidates = await findPipelineRowsByName(fetchImpl, cfg, lead.customer_name!);
      const pick = pickRowByIdentity(candidates, lead.email, cfg);
      if (pick.kind === "none") return { kind: "no_match" };
      if (pick.kind === "ambiguous") return { kind: "ambiguous", count: pick.count };
      rows = [pick.row];
      matchedBy = "name";
    }
  }
  const lastContactedProp = cfg.lastContactedProperty ?? DEFAULT_LAST_CONTACTED_PROPERTY;
  const followUpProp = cfg.followUpProperty ?? DEFAULT_FOLLOW_UP_PROPERTY;
  const dates = claimDates(claimedAt, cfg.timeZone);
  const setDates = opts.setContactDates !== false;
  const updated: string[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    // Re-read just before writing so a value set by hand meanwhile is never overwritten.
    const fresh: NotionPage = await notion(fetchImpl, cfg, `/pages/${row.id}`, { method: "GET" });
    const props: Record<string, unknown> = {};
    const people = fresh?.properties?.[cfg.repProperty]?.people;
    if (!(Array.isArray(people) && people.length > 0)) {
      props[cfg.repProperty] = { people: [{ id: notionUserId }] };
      props[cfg.dateProperty] = { date: { start: toZonedLocal(claimedAt, cfg.timeZone), time_zone: cfg.timeZone } };
    }
    if (setDates && dateEmpty(fresh, lastContactedProp)) props[lastContactedProp] = { date: { start: dates.lastContacted } };
    if (setDates && dateEmpty(fresh, followUpProp)) props[followUpProp] = { date: { start: dates.followUp } };
    if (!Object.keys(props).length) {
      skipped.push(row.id);
      continue;
    }
    if (!opts.dryRun) {
      await notion(fetchImpl, cfg, `/pages/${row.id}`, { method: "PATCH", body: { properties: props } });
    }
    updated.push(row.id);
  }
  if (!updated.length) return { kind: "already_set", pageIds: skipped };
  return { kind: "updated", pageIds: updated, skippedPageIds: skipped, matchedBy };
}

let running = false;

export async function processSalesRepQueue(fetchImpl: Fetch = fetch, cfg: SalesRepConfig = loadSalesRepConfig()): Promise<number> {
  if (!cfg.token || running) return 0;
  running = true;
  let handled = 0;
  try {
    const due = db
      .prepare(
        `SELECT q.lead_id, q.user_id, q.claimed_at, q.attempts, l.phone, l.customer_name, l.email,
                (SELECT m.notion_page_id FROM notion_row_map m WHERE m.lead_id = q.lead_id) AS page_id
           FROM notion_sales_rep_queue q LEFT JOIN leads l ON l.id = q.lead_id
          WHERE q.status = 'pending' AND q.next_attempt_at <= ?
          ORDER BY q.next_attempt_at LIMIT 25`
      )
      .all(nowIso()) as { lead_id: string; user_id: string; claimed_at: string; attempts: number; phone: string | null; customer_name: string | null; email: string | null; page_id: string | null }[];
    for (const item of due) {
      const attempts = item.attempts + 1;
      const ts = nowIso();
      try {
        const outcome = await syncSalesRepForLead({ phone: item.phone, customer_name: item.customer_name, email: item.email, pageId: item.page_id }, item.user_id, item.claimed_at, cfg, fetchImpl);
        if (outcome.kind === "updated" || outcome.kind === "already_set") {
          db.prepare(`UPDATE notion_sales_rep_queue SET status = ?, attempts = ?, result = ?, last_error = NULL, updated_at = ? WHERE lead_id = ?`).run(
            outcome.kind === "updated" ? "done" : "skipped",
            attempts,
            JSON.stringify(outcome),
            ts,
            item.lead_id
          );
          console.log(`[notion sales rep] ${outcome.kind} lead=${item.lead_id} (${item.customer_name}) by=${item.user_id} pages=${outcome.pageIds.join(",")}`);
        } else if (outcome.kind === "ambiguous") {
          db.prepare(`UPDATE notion_sales_rep_queue SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE lead_id = ?`).run(attempts, `ambiguous:${outcome.count}`, ts, item.lead_id);
          console.warn(`[notion sales rep] ambiguous name match (${outcome.count} rows), skipped lead=${item.lead_id} (${item.customer_name}) by=${item.user_id}`);
        } else if (outcome.kind === "no_mapping" || outcome.kind === "no_phone") {
          db.prepare(`UPDATE notion_sales_rep_queue SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE lead_id = ?`).run(attempts, outcome.kind, ts, item.lead_id);
          console.warn(`[notion sales rep] ${outcome.kind} lead=${item.lead_id} (${item.customer_name}) by=${item.user_id}`);
        } else {
          reschedule(item.lead_id, attempts, "no_match", ts);
          console.warn(`[notion sales rep] no pipeline row yet lead=${item.lead_id} (${item.customer_name}) attempt=${attempts}`);
        }
      } catch (err) {
        reschedule(item.lead_id, attempts, errMsg(err), ts);
        console.error(`[notion sales rep] error lead=${item.lead_id} attempt=${attempts}`, errMsg(err));
      }
      handled += 1;
    }
  } finally {
    running = false;
  }
  return handled;
}

function reschedule(leadId: string, attempts: number, error: string, ts: string): void {
  const status = attempts >= MAX_ATTEMPTS ? "failed" : "pending";
  const next = new Date(Date.now() + backoffMs(attempts)).toISOString();
  db.prepare(`UPDATE notion_sales_rep_queue SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE lead_id = ?`).run(
    status,
    attempts,
    error.slice(0, 500),
    next,
    ts,
    leadId
  );
}

let timer: NodeJS.Timeout | undefined;

export function startSalesRepSync(): void {
  if (timer) return;
  const cfg = loadSalesRepConfig();
  if (!cfg.token) {
    console.log("[notion sales rep] NOTION_TOKEN unset; claims are queued but not synced");
    return;
  }
  const interval = Number(process.env.NOTION_SYNC_INTERVAL_MS || 300_000);
  timer = setInterval(() => {
    void processSalesRepQueue().catch((err) => console.error("[notion sales rep] sweep failed", errMsg(err)));
  }, interval);
  timer.unref?.();
  console.log(`[notion sales rep] sync armed (reps mapped: ${Object.keys(cfg.repMap).join(", ") || "none"})`);
  void processSalesRepQueue().catch((err) => console.error("[notion sales rep] sweep failed", errMsg(err)));
}

export function salesRepQueueStatus() {
  return db.prepare(`SELECT status, COUNT(*) AS n FROM notion_sales_rep_queue GROUP BY status`).all();
}
