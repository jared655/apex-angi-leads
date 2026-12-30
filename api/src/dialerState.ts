/** Shared Apex Dialer state stored in the lead-desk API (per user). */

import { randomUUID } from "node:crypto";
import { db, nowIso, getSetting, setSetting, touchLeadUpdatedAt } from "./db.ts";

const MT = "America/Denver";

export function mountainDay(at: Date = new Date()): string {
  // en-CA yields YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: MT,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

export function ensureDialerTables(): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS dialer_attempts (
  user_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, lead_id)
);

CREATE TABLE IF NOT EXISTS dialer_followup_no_answers (
  user_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, lead_id)
);

CREATE TABLE IF NOT EXISTS dialer_calls_today_members (
  user_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  source TEXT,
  PRIMARY KEY (user_id, lead_id)
);

CREATE TABLE IF NOT EXISTS dialer_outcomes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  day TEXT NOT NULL,
  lead_id TEXT,
  name TEXT,
  phone TEXT,
  outcome TEXT NOT NULL,
  duration INTEGER,
  call_id TEXT,
  details_json TEXT,
  session_id TEXT
);

CREATE TABLE IF NOT EXISTS dialer_locks (
  user_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  until_ts TEXT NOT NULL,
  source TEXT,
  session_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, lead_id)
);

CREATE INDEX IF NOT EXISTS idx_dialer_outcomes_user_day ON dialer_outcomes(user_id, day);
CREATE INDEX IF NOT EXISTS idx_dialer_locks_until ON dialer_locks(until_ts);
CREATE INDEX IF NOT EXISTS idx_dialer_attempts_lead ON dialer_attempts(lead_id);
`);
}

function lastMoveKey(userId: string): string {
  return `dialer_calls_today_last_move:${userId}`;
}

function asCount(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return 0;
  return Math.floor(v);
}

function str(v: unknown): string {
  return String(v ?? "").trim();
}


function runTransaction(fn: () => void): void {
  db.exec("BEGIN");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}


export type AttemptRow = { leadId: string; count: number; updatedAt: string };
export type MemberRow = { leadId: string; addedAt: string; source: string | null };
export type OutcomeRow = {
  id: string;
  ts: string;
  day: string;
  leadId: string | null;
  name: string | null;
  phone: string | null;
  outcome: string;
  duration: number | null;
  callId: string | null;
  details: Record<string, unknown> | null;
  sessionId: string | null;
};
export type LockRow = {
  leadId: string;
  until: string;
  source: string | null;
  sessionId: string | null;
  updatedAt: string;
};

function parseDetails(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

export function getAttempts(userId: string): Record<string, AttemptRow> {
  const rows = db
    .prepare("SELECT lead_id, count, updated_at FROM dialer_attempts WHERE user_id = ?")
    .all(userId) as { lead_id: string; count: number; updated_at: string }[];
  const out: Record<string, AttemptRow> = {};
  for (const r of rows) {
    out[r.lead_id] = { leadId: r.lead_id, count: r.count, updatedAt: r.updated_at };
  }
  return out;
}

export function setAttemptCount(userId: string, leadId: string, count: number): AttemptRow {
  const now = nowIso();
  const c = asCount(count);
  db.prepare(
    `INSERT INTO dialer_attempts (user_id, lead_id, count, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, lead_id) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at`
  ).run(userId, leadId, c, now);
  touchLeadUpdatedAt(leadId);
  return { leadId, count: c, updatedAt: now };
}

export function incrementAttempt(userId: string, leadId: string): AttemptRow {
  const existing = db
    .prepare("SELECT count FROM dialer_attempts WHERE user_id = ? AND lead_id = ?")
    .get(userId, leadId) as { count: number } | undefined;
  return setAttemptCount(userId, leadId, (existing?.count ?? 0) + 1);
}

export function getFollowupNoAnswers(userId: string): Record<string, AttemptRow> {
  const rows = db
    .prepare("SELECT lead_id, count, updated_at FROM dialer_followup_no_answers WHERE user_id = ?")
    .all(userId) as { lead_id: string; count: number; updated_at: string }[];
  const out: Record<string, AttemptRow> = {};
  for (const r of rows) {
    out[r.lead_id] = { leadId: r.lead_id, count: r.count, updatedAt: r.updated_at };
  }
  return out;
}

export function setFollowupNoAnswerCount(userId: string, leadId: string, count: number): AttemptRow {
  const now = nowIso();
  const c = asCount(count);
  db.prepare(
    `INSERT INTO dialer_followup_no_answers (user_id, lead_id, count, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, lead_id) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at`
  ).run(userId, leadId, c, now);
  return { leadId, count: c, updatedAt: now };
}

export function incrementFollowupNoAnswer(userId: string, leadId: string): AttemptRow {
  const existing = db
    .prepare("SELECT count FROM dialer_followup_no_answers WHERE user_id = ? AND lead_id = ?")
    .get(userId, leadId) as { count: number } | undefined;
  return setFollowupNoAnswerCount(userId, leadId, (existing?.count ?? 0) + 1);
}

export function getCallsToday(userId: string): { lastMoveDay: string | null; members: Record<string, MemberRow> } {
  const rows = db
    .prepare("SELECT lead_id, added_at, source FROM dialer_calls_today_members WHERE user_id = ?")
    .all(userId) as { lead_id: string; added_at: string; source: string | null }[];
  const members: Record<string, MemberRow> = {};
  for (const r of rows) {
    members[r.lead_id] = { leadId: r.lead_id, addedAt: r.added_at, source: r.source };
  }
  return { lastMoveDay: getSetting(lastMoveKey(userId)), members };
}

export function setCallsTodayLastMoveDay(userId: string, day: string): void {
  setSetting(lastMoveKey(userId), day);
}

export function upsertCallsTodayMembers(
  userId: string,
  members: { leadId: string; addedAt?: string; source?: string | null }[],
  mode: "union" | "replace" = "union"
): { lastMoveDay: string | null; members: Record<string, MemberRow> } {
  const now = nowIso();
  if (mode === "replace") {
    db.prepare("DELETE FROM dialer_calls_today_members WHERE user_id = ?").run(userId);
  }
  const stmt = db.prepare(
    `INSERT INTO dialer_calls_today_members (user_id, lead_id, added_at, source) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, lead_id) DO UPDATE SET
       added_at = excluded.added_at,
       source = COALESCE(excluded.source, dialer_calls_today_members.source)`
  );
  for (const m of members) {
    const id = str(m.leadId);
    if (!id) continue;
    stmt.run(userId, id, str(m.addedAt) || now, m.source ?? null);
  }
  return getCallsToday(userId);
}

export function removeCallsTodayMember(userId: string, leadId: string): void {
  db.prepare("DELETE FROM dialer_calls_today_members WHERE user_id = ? AND lead_id = ?").run(userId, leadId);
}

export function listOutcomes(userId: string, day: string): OutcomeRow[] {
  const rows = db
    .prepare(
      `SELECT id, ts, day, lead_id, name, phone, outcome, duration, call_id, details_json, session_id
       FROM dialer_outcomes WHERE user_id = ? AND day = ?
       ORDER BY ts DESC, id DESC`
    )
    .all(userId, day) as {
      id: string;
      ts: string;
      day: string;
      lead_id: string | null;
      name: string | null;
      phone: string | null;
      outcome: string;
      duration: number | null;
      call_id: string | null;
      details_json: string | null;
      session_id: string | null;
    }[];
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    day: r.day,
    leadId: r.lead_id,
    name: r.name,
    phone: r.phone,
    outcome: r.outcome,
    duration: r.duration,
    callId: r.call_id,
    details: parseDetails(r.details_json),
    sessionId: r.session_id,
  }));
}

export function upsertOutcome(
  userId: string,
  input: {
    ts?: string;
    day?: string;
    leadId?: string | null;
    name?: string | null;
    phone?: string | null;
    outcome: string;
    duration?: number | null;
    callId?: string | null;
    details?: Record<string, unknown> | null;
    sessionId?: string | null;
    id?: string;
  }
): OutcomeRow {
  const ts = str(input.ts) || nowIso();
  const day = str(input.day) || mountainDay(new Date(ts));
  const leadId = str(input.leadId) || null;
  const callId = str(input.callId) || null;
  const outcome = str(input.outcome) || "dialed";
  const detailsJson = input.details ? JSON.stringify(input.details) : null;

  let existing: { id: string } | undefined;
  if (input.id) {
    existing = db
      .prepare("SELECT id FROM dialer_outcomes WHERE id = ? AND user_id = ?")
      .get(input.id, userId) as { id: string } | undefined;
  }
  if (!existing && callId) {
    existing = db
      .prepare("SELECT id FROM dialer_outcomes WHERE user_id = ? AND day = ? AND call_id = ? ORDER BY ts DESC LIMIT 1")
      .get(userId, day, callId) as { id: string } | undefined;
  }
  if (!existing && leadId && !callId) {
    existing = db
      .prepare(
        "SELECT id FROM dialer_outcomes WHERE user_id = ? AND day = ? AND lead_id = ? AND (call_id IS NULL OR call_id = '') ORDER BY ts DESC LIMIT 1"
      )
      .get(userId, day, leadId) as { id: string } | undefined;
  }

  const id = existing?.id || input.id || randomUUID();
  if (existing) {
    db.prepare(
      `UPDATE dialer_outcomes SET ts = ?, name = COALESCE(?, name), phone = COALESCE(?, phone),
        outcome = ?, duration = COALESCE(?, duration), call_id = COALESCE(?, call_id),
        details_json = COALESCE(?, details_json), session_id = COALESCE(?, session_id), lead_id = COALESCE(?, lead_id)
       WHERE id = ? AND user_id = ?`
    ).run(
      ts,
      input.name ?? null,
      input.phone ?? null,
      outcome,
      input.duration ?? null,
      callId,
      detailsJson,
      input.sessionId ?? null,
      leadId,
      id,
      userId
    );
  } else {
    db.prepare(
      `INSERT INTO dialer_outcomes
        (id, user_id, ts, day, lead_id, name, phone, outcome, duration, call_id, details_json, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      userId,
      ts,
      day,
      leadId,
      input.name ?? null,
      input.phone ?? null,
      outcome,
      input.duration ?? null,
      callId,
      detailsJson,
      input.sessionId ?? null
    );
  }
  const row = db
    .prepare(
      `SELECT id, ts, day, lead_id, name, phone, outcome, duration, call_id, details_json, session_id
       FROM dialer_outcomes WHERE id = ?`
    )
    .get(id) as {
      id: string;
      ts: string;
      day: string;
      lead_id: string | null;
      name: string | null;
      phone: string | null;
      outcome: string;
      duration: number | null;
      call_id: string | null;
      details_json: string | null;
      session_id: string | null;
    };
  if (row.lead_id) touchLeadUpdatedAt(row.lead_id);
  return {
    id: row.id,
    ts: row.ts,
    day: row.day,
    leadId: row.lead_id,
    name: row.name,
    phone: row.phone,
    outcome: row.outcome,
    duration: row.duration,
    callId: row.call_id,
    details: parseDetails(row.details_json),
    sessionId: row.session_id,
  };
}

function purgeExpiredLocks(userId: string): void {
  db.prepare("DELETE FROM dialer_locks WHERE user_id = ? AND until_ts <= ?").run(userId, nowIso());
}

export function getLocks(userId: string): Record<string, LockRow> {
  purgeExpiredLocks(userId);
  const rows = db
    .prepare("SELECT lead_id, until_ts, source, session_id, updated_at FROM dialer_locks WHERE user_id = ?")
    .all(userId) as {
      lead_id: string;
      until_ts: string;
      source: string | null;
      session_id: string | null;
      updated_at: string;
    }[];
  const out: Record<string, LockRow> = {};
  for (const r of rows) {
    out[r.lead_id] = {
      leadId: r.lead_id,
      until: r.until_ts,
      source: r.source,
      sessionId: r.session_id,
      updatedAt: r.updated_at,
    };
  }
  return out;
}

export function acquireLock(
  userId: string,
  leadId: string,
  ttlSeconds: number,
  opts: { source?: string | null; sessionId?: string | null } = {}
): { ok: boolean; lock: LockRow; conflict?: LockRow } {
  purgeExpiredLocks(userId);
  const ttl = Math.max(5, Math.min(30 * 60, Math.floor(ttlSeconds || 120)));
  const now = new Date();
  const until = new Date(now.getTime() + ttl * 1000).toISOString();
  const existing = db
    .prepare("SELECT lead_id, until_ts, source, session_id, updated_at FROM dialer_locks WHERE user_id = ? AND lead_id = ?")
    .get(userId, leadId) as
    | { lead_id: string; until_ts: string; source: string | null; session_id: string | null; updated_at: string }
    | undefined;
  if (existing && existing.until_ts > nowIso()) {
    const sameSession = opts.sessionId && existing.session_id && opts.sessionId === existing.session_id;
    if (!sameSession) {
      const lock: LockRow = {
        leadId: existing.lead_id,
        until: existing.until_ts,
        source: existing.source,
        sessionId: existing.session_id,
        updatedAt: existing.updated_at,
      };
      return { ok: false, lock, conflict: lock };
    }
  }
  const updatedAt = nowIso();
  db.prepare(
    `INSERT INTO dialer_locks (user_id, lead_id, until_ts, source, session_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, lead_id) DO UPDATE SET
       until_ts = excluded.until_ts,
       source = excluded.source,
       session_id = excluded.session_id,
       updated_at = excluded.updated_at`
  ).run(userId, leadId, until, opts.source ?? null, opts.sessionId ?? null, updatedAt);
  return {
    ok: true,
    lock: {
      leadId,
      until,
      source: opts.source ?? null,
      sessionId: opts.sessionId ?? null,
      updatedAt,
    },
  };
}

export function releaseLock(userId: string, leadId: string, sessionId?: string | null): void {
  if (sessionId) {
    db.prepare("DELETE FROM dialer_locks WHERE user_id = ? AND lead_id = ? AND (session_id IS NULL OR session_id = ?)").run(
      userId,
      leadId,
      sessionId
    );
    return;
  }
  db.prepare("DELETE FROM dialer_locks WHERE user_id = ? AND lead_id = ?").run(userId, leadId);
}

export function getDialerState(userId: string, day?: string) {
  const d = day || mountainDay();
  return {
    day: d,
    attempts: getAttempts(userId),
    followupNoAnswers: getFollowupNoAnswers(userId),
    callsToday: getCallsToday(userId),
    outcomesToday: listOutcomes(userId, d),
    locks: getLocks(userId),
  };
}

export type MigratePayload = {
  attempts?: { leadId: string; count: number; updatedAt?: string }[];
  followupNoAnswers?: { leadId: string; count: number; updatedAt?: string }[];
  callsToday?: {
    lastMoveDay?: string | null;
    members?: { leadId: string; addedAt?: string; source?: string | null }[];
  };
  outcomes?: {
    ts?: string;
    day?: string;
    leadId?: string | null;
    name?: string | null;
    phone?: string | null;
    outcome: string;
    duration?: number | null;
    callId?: string | null;
    details?: Record<string, unknown> | null;
    sessionId?: string | null;
  }[];
};

/**
 * Merge office sqlite into the API. Office is authoritative for keys it sends;
 * API-only rows are kept. Counters use the office value (not a home PC).
 */
export function migrateFromOffice(userId: string, payload: MigratePayload): {
  ok: true;
  imported: { attempts: number; followupNoAnswers: number; callsTodayMembers: number; outcomes: number };
  state: ReturnType<typeof getDialerState>;
} {
  let attempts = 0;
  let followupNoAnswers = 0;
  let callsTodayMembers = 0;
  let outcomes = 0;

  runTransaction(() => {
    for (const row of payload.attempts || []) {
      const id = str(row.leadId);
      if (!id) continue;
      setAttemptCount(userId, id, asCount(row.count));
      attempts += 1;
    }
    for (const row of payload.followupNoAnswers || []) {
      const id = str(row.leadId);
      if (!id) continue;
      setFollowupNoAnswerCount(userId, id, asCount(row.count));
      followupNoAnswers += 1;
    }
    const ct = payload.callsToday;
    if (ct) {
      if (Array.isArray(ct.members)) {
        // Office membership is the source of truth for the current bucket.
        upsertCallsTodayMembers(userId, ct.members, "replace");
        callsTodayMembers = ct.members.filter((m) => str(m.leadId)).length;
      }
      if (ct.lastMoveDay) setCallsTodayLastMoveDay(userId, str(ct.lastMoveDay));
    }
    for (const row of payload.outcomes || []) {
      if (!str(row.outcome)) continue;
      upsertOutcome(userId, row);
      outcomes += 1;
    }
  });

  return {
    ok: true,
    imported: { attempts, followupNoAnswers, callsTodayMembers, outcomes },
    state: getDialerState(userId),
  };
}

ensureDialerTables();
