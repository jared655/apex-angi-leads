import { db } from "../db.ts";
import { notionRowsStatus, startNotionRowsWorker } from "./angiRows.ts";
import { icTextMode, websiteLeadsMode } from "./config.ts";
import { startIcTextScheduler } from "./icText.ts";
import { ensureSuppressionReady, suppressionCount, suppressionSeeded } from "./smsGuard.ts";
import { startWebsiteLeadsScheduler } from "./websiteLeads.ts";

/** Arm the in-app jobs (all default to log mode) and seed the SMS suppression list in the background. */
export function startAutomationJobs(): void {
  startWebsiteLeadsScheduler();
  startIcTextScheduler();
  startNotionRowsWorker();
  if (process.env.QUO_API_KEY?.trim()) {
    void ensureSuppressionReady().catch((err) => console.error("[smsguard] startup seed failed", err instanceof Error ? err.message : err));
  }
}

function counts(table: string, col: string): Record<string, number> {
  const rows = db.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM ${table} GROUP BY ${col}`).all() as { k: string | null; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.k ?? "null", Number(r.n)]));
}

/** Read-only snapshot for Jared / COO to review shadow-week output. Contains no secrets. */
export function automationStatus() {
  return {
    websiteLeads: { mode: websiteLeadsMode(), replyStatus: counts("website_leads", "reply_status"), notionStatus: counts("website_leads", "notion_status") },
    icText: { mode: icTextMode(), status: counts("ic_text_log", "status") },
    notionRows: notionRowsStatus(),
    smsSuppression: { entries: suppressionCount(), seeded: suppressionSeeded() },
    recent: db.prepare(`SELECT ts, job, mode, level, event, ref, detail FROM automation_log ORDER BY id DESC LIMIT 60`).all(),
  };
}
