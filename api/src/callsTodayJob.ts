import cron from "node-cron";
import { denverDate } from "./businessDay.ts";
import { db, nowIso } from "./db.ts";
import { getCallsToday, setCallsTodayLastMoveDay, upsertCallsTodayMembers } from "./dialerState.ts";
import { serverCallsToday } from "./flags.ts";

export const CALLS_TODAY_CRON = "30 8 * * *";
export const CALLS_TODAY_TIMEZONE = "America/Denver";

export type CallsTodayMove = {
  day: string;
  users: number;
  added: number;
  skippedUsers: number;
  names: string[];
};

/** Idempotent 8:30 Denver move. A user already moved today is left alone. */
export function moveCallsToday(now = new Date()): CallsTodayMove {
  const day = denverDate(now);
  const rows = db
    .prepare(
      `SELECT id, claimed_by, customer_name FROM leads
       WHERE needs_follow_up = 1
         AND stage = 'claimed'
         AND follow_up_date = ?
         AND claimed_by IS NOT NULL
       ORDER BY customer_name`
    )
    .all(day) as Array<{ id: string; claimed_by: string; customer_name: string }>;

  const byUser = new Map<string, Array<{ id: string; name: string }>>();
  for (const row of rows) {
    const list = byUser.get(row.claimed_by) || [];
    list.push({ id: row.id, name: row.customer_name });
    byUser.set(row.claimed_by, list);
  }

  let added = 0;
  let skippedUsers = 0;
  const names: string[] = [];
  for (const [userId, leads] of byUser) {
    if (getCallsToday(userId).lastMoveDay === day) {
      skippedUsers += 1;
      continue;
    }
    upsertCallsTodayMembers(
      userId,
      leads.map((lead) => ({ leadId: lead.id, addedAt: nowIso(), source: "server-0830" })),
      "union"
    );
    setCallsTodayLastMoveDay(userId, day);
    added += leads.length;
    for (const lead of leads) names.push(lead.name);
  }
  return { day, users: byUser.size, added, skippedUsers, names };
}

let started = false;

export function startCallsTodayScheduler(): void {
  if (started || !serverCallsToday()) return;
  started = true;
  cron.schedule(
    CALLS_TODAY_CRON,
    () => {
      try {
        const result = moveCallsToday();
        console.log(`[calls-today] day=${result.day} added=${result.added} skippedUsers=${result.skippedUsers}`);
      } catch (err) {
        console.error("[calls-today] move failed", err instanceof Error ? err.message : err);
      }
    },
    { timezone: CALLS_TODAY_TIMEZONE, name: "calls-today" }
  );
  console.log(`[calls-today] scheduler armed for 08:30 ${CALLS_TODAY_TIMEZONE}`);
}
