import { db, nowIso } from "../db.ts";

db.exec(`
CREATE TABLE IF NOT EXISTS website_leads (
  lead_id TEXT PRIMARY KEY,
  message_key TEXT,
  folder TEXT,
  uid INTEGER,
  name TEXT,
  email TEXT,
  phone TEXT,
  received_at TEXT,
  mode TEXT NOT NULL,
  verdict TEXT,
  reasons TEXT,
  canned INTEGER NOT NULL DEFAULT 0,
  notion_status TEXT,
  notion_page_id TEXT,
  notion_detail TEXT,
  reply_status TEXT,
  reply_detail TEXT,
  reply_sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ic_text_log (
  message_key TEXT PRIMARY KEY,
  folder TEXT,
  uid INTEGER,
  subject TEXT,
  from_addr TEXT,
  recipients TEXT,
  received_at TEXT,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  notion_page_id TEXT,
  phone TEXT,
  detail TEXT,
  sms_sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sms_suppression (
  phone TEXT PRIMARY KEY, -- 10-digit US number (digits only)
  reason TEXT NOT NULL,   -- stop_keyword | hard_blocklist | manual
  source TEXT NOT NULL,   -- webhook | seed | scan | blocklist | manual
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  job TEXT NOT NULL,
  mode TEXT NOT NULL,
  level TEXT NOT NULL,   -- info | would | did | flag | error
  event TEXT NOT NULL,
  ref TEXT,
  detail TEXT,
  notified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_automation_log_job ON automation_log(job, id);
`);

export type LogLevel = "info" | "would" | "did" | "flag" | "error";

export function logEvent(e: { job: string; mode: string; level: LogLevel; event: string; ref?: string | null; detail?: unknown }): void {
  const detail = e.detail === undefined ? null : typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail);
  db.prepare(`INSERT INTO automation_log (ts, job, mode, level, event, ref, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    nowIso(),
    e.job,
    e.mode,
    e.level,
    e.event,
    e.ref ?? null,
    detail
  );
  const line = `[${e.job}/${e.mode}] ${e.level} ${e.event}${e.ref ? ` ref=${e.ref}` : ""}`;
  if (e.level === "error") console.error(line, detail ?? "");
  else console.log(line);
}

export function unnotifiedFlags(job: string): { id: number; event: string; ref: string | null; detail: string | null }[] {
  return db
    .prepare(`SELECT id, event, ref, detail FROM automation_log WHERE job = ? AND level = 'flag' AND notified_at IS NULL ORDER BY id`)
    .all(job) as { id: number; event: string; ref: string | null; detail: string | null }[];
}

export function markNotified(ids: number[]): void {
  const stmt = db.prepare(`UPDATE automation_log SET notified_at = ? WHERE id = ?`);
  const ts = nowIso();
  for (const id of ids) stmt.run(ts, id);
}
