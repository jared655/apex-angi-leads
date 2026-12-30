import { parse } from "csv-parse/sync";
import { randomUUID } from "node:crypto";
import { db, nowIso } from "./db.ts";
import { ensureDialerTables } from "./dialerState.ts";
import { INBOX_LABEL, inboxCounts, insertNormalizedLead, leadInbox } from "./leads.ts";
import { lostAfter } from "./outcomes.ts";
import { activePhones, collectPhones, isPhoneHeader, knownPhoneKeys, phoneKey } from "./phones.ts";
import { withUploadNotifyBatch } from "./push.ts";
import { listTemplates, updateTemplate } from "./templates.ts";
import { setInviteCode } from "./backfill.ts";
import { listUsers, setUserPassword, setUserRole, setUserStatus, toPublicUser } from "./auth.ts";
import type { UserStatus } from "./types.ts";

const HEADER_ALIASES: Record<string, string[]> = {
  name: ["name", "full name", "customer", "customer name", "client", "lead name"],
  phone: ["phone", "mobile", "cell", "phone number", "telephone"],
  email: ["email", "e-mail", "email address"],
  city: ["city", "town"],
  state: ["state", "st"],
  project: ["project", "service", "task", "task name", "job", "project type"],
  notes: ["notes", "note", "comments", "comment", "description", "details"],
};

export type ColumnMap = Partial<Record<"name" | "phone" | "email" | "city" | "state" | "project" | "notes", string>>;

export function suggestMapping(headers: string[]): ColumnMap {
  const mapping: ColumnMap = {};
  for (const header of headers) {
    const norm = header.trim().toLowerCase();
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(norm) && !mapping[field as keyof ColumnMap]) {
        mapping[field as keyof ColumnMap] = header;
      }
    }
  }
  return mapping;
}

export function existingPhones(): Set<string> {
  return knownPhoneKeys().active;
}

/** Mapped phone column first, then any other phone-like column (Phone 2, Alt Phone, Mobile). */
export function phoneColumns(headers: string[], mappedPhone?: string): string[] {
  const extras = headers.filter((header) => header !== mappedPhone && isPhoneHeader(header));
  if (mappedPhone && headers.includes(mappedPhone)) return [mappedPhone, ...extras];
  return extras;
}

export type PreviewRow = {
  line: number;
  name: string;
  phone: string | null;
  phones: string[];
  email: string | null;
  city: string | null;
  state: string | null;
  project: string | null;
  notes: string | null;
  duplicate: boolean;
  error: string | null;
};

export function previewCsv(text: string, mapping?: ColumnMap): { headers: string[]; mapping: ColumnMap; rows: PreviewRow[] } {
  const records = parse(text, { columns: true, skip_empty_lines: true, trim: true, relax_column_count: true }) as Record<string, string>[];
  const headers = records[0] ? Object.keys(records[0]) : [];
  const map = { ...suggestMapping(headers), ...(mapping || {}) };
  if (!map.name) throw new Error("Map a name column before importing");
  const known = knownPhoneKeys();
  const columns = phoneColumns(headers, map.phone);
  const seen = new Set<string>();
  const rows: PreviewRow[] = records.map((record, index) => {
    const name = (record[map.name || ""] || "").trim();
    const raws = columns.map((header) => (record[header] || "").trim()).filter(Boolean);
    const parsed = collectPhones(raws);
    const keys = parsed.map((phone) => phone.key);
    let duplicate = false;
    let error: string | null = null;
    if (!name) error = "Missing name";
    else if (raws.length > 0 && parsed.length === 0) error = "Phone could not be read";
    else if (keys.some((key) => known.active.has(key) || seen.has(key))) duplicate = true;
    else if (keys.some((key) => known.bad.has(key))) error = "Known bad number";
    for (const key of keys) seen.add(key);
    return {
      line: index + 2,
      name,
      phone: parsed[0]?.display || null,
      phones: parsed.map((phone) => phone.display),
      email: map.email ? (record[map.email] || "").trim() || null : null,
      city: map.city ? (record[map.city] || "").trim() || null : null,
      state: map.state ? (record[map.state] || "").trim() || null : null,
      project: map.project ? (record[map.project] || "").trim() || null : null,
      notes: map.notes ? (record[map.notes] || "").trim() || null : null,
      duplicate,
      error,
    };
  });
  return { headers, mapping: map, rows };
}

export type ImportDefaults = { leadType?: string | null; notes?: string | null };

function cleanText(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

export function commitCsv(
  text: string,
  mapping?: ColumnMap,
  defaults?: ImportDefaults
): { created: number; skipped: number; duplicates: number; errors: string[] } {
  return withUploadNotifyBatch(() => {
    const preview = previewCsv(text, mapping);
    const defaultType = cleanText(defaults?.leadType);
    const defaultNotes = cleanText(defaults?.notes);
    let created = 0;
    let duplicates = 0;
    let skipped = 0;
    const errors: string[] = [];
    for (const row of preview.rows) {
      if (row.error) {
        skipped += 1;
        errors.push(`Line ${row.line}: ${row.error}`);
        continue;
      }
      if (row.duplicate) {
        duplicates += 1;
        continue;
      }
      const externalId = `csv-${phoneKey(row.phone) || randomUUID()}`;
      const leadType = row.project || defaultType;
      const notes = row.notes || defaultNotes;
      const result = insertNormalizedLead({
        externalId,
        customerName: row.name,
        phone: row.phone,
        phones: row.phones,
        email: row.email,
        city: row.city,
        state: row.state,
        service: leadType,
        description: notes,
        source: "csv",
        createdAt: nowIso(),
      });
      if (result.created) created += 1;
      else duplicates += 1;
    }
    return { created, skipped, duplicates, errors };
  });
}

export function adminOverview() {
  const users = listUsers().map((user) => {
    const counts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN stage != 'unclaimed' THEN 1 ELSE 0 END) AS claimed,
           SUM(CASE WHEN stage = 'sold' THEN 1 ELSE 0 END) AS sold,
           SUM(CASE WHEN stage = 'lost' THEN 1 ELSE 0 END) AS lost,
           SUM(CASE WHEN stage = 'bid_sent' THEN 1 ELSE 0 END) AS bid_sent
         FROM leads WHERE claimed_by = ?`
      )
      .get(user.id) as { claimed: number | null; sold: number | null; lost: number | null; bid_sent: number | null };
    const calls = db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM dialer_attempts WHERE user_id = ?").get(user.id) as { n: number };
    const noAnswers = db
      .prepare("SELECT COUNT(*) AS n FROM lead_events WHERE user_id = ? AND type = 'no_answer'")
      .get(user.id) as { n: number };
    return {
      ...toPublicUser(user, { includeLine: true }),
      stats: {
        claimed: counts.claimed || 0,
        calls: calls.n || 0,
        noAnswers: noAnswers.n || 0,
        sold: counts.sold || 0,
        lost: counts.lost || 0,
        bidSent: counts.bid_sent || 0,
      },
    };
  });
  const counts = inboxCounts();
  return {
    users,
    unclaimed: counts.total,
    unclaimedAngi: counts.angi,
    unclaimedUploaded: counts.uploaded,
    unclaimedWebsite: counts.website,
    templates: listTemplates(),
  };
}

export function reassignLead(leadId: string, toUserId: string | null, actorId: string): { ok: true } | { ok: false; error: string; status: number } {
  const lead = db.prepare("SELECT id, stage, source, external_id FROM leads WHERE id = ?").get(leadId) as
    | { id: string; stage: string; source: string; external_id: string }
    | undefined;
  if (!lead) return { ok: false, error: "Lead not found", status: 404 };
  const ts = nowIso();
  if (!toUserId) {
    db.prepare(
      `UPDATE leads SET stage = 'unclaimed', claimed_by = NULL, claimed_at = NULL, needs_follow_up = 0,
         follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ? WHERE id = ?`
    ).run(ts, leadId);
  } else {
    const user = db.prepare("SELECT id FROM users WHERE id = ?").get(toUserId);
    if (!user) return { ok: false, error: "That rep does not exist", status: 404 };
    const stage = lead.stage === "unclaimed" ? "claimed" : lead.stage;
    db.prepare(
      `UPDATE leads SET stage = ?, claimed_by = ?, claimed_at = COALESCE(claimed_at, ?), updated_at = ? WHERE id = ?`
    ).run(stage, toUserId, ts, ts, leadId);
  }
  db.prepare(
    `INSERT INTO lead_events (id, lead_id, user_id, type, note, created_at) VALUES (?, ?, ?, 'reassigned', ?, ?)`
  ).run(
    randomUUID(),
    leadId,
    actorId,
    toUserId
      ? `Reassigned to ${toUserId}`
      : `Returned to ${INBOX_LABEL[leadInbox(lead)]}`,
    ts
  );
  return { ok: true };
}

export function adminSetStatus(userId: string, status: UserStatus) {
  return setUserStatus(userId, status);
}

export function adminSetRole(userId: string, role: "admin" | "rep") {
  return setUserRole(userId, role);
}

export function adminSetPassword(userId: string, password: string) {
  return setUserPassword(userId, password);
}

export function adminSetInvite(code: string, actorId: string) {
  if (code.trim().length < 6) throw new Error("Invite code must be at least 6 characters");
  setInviteCode(code.trim(), actorId);
}

export function adminSaveTemplate(key: string, body: string, actorId: string) {
  updateTemplate(key, body, actorId);
}

export function listAllLeads(limit = 500) {
  ensureDialerTables();
  const attemptLimit = lostAfter();
  // Same counter the dialer uses for the 10-attempt auto-Lost rule: the current
  // owner's dialer_attempts.count. Follow-up "No answer" lives in a separate table
  // and is not included. Unclaimed leads keep any leftover counts from earlier owners.
  const rows = db
    .prepare(
      `SELECT
         l.id, l.customer_name, l.phone, l.state, l.stage, l.claimed_by, l.needs_follow_up,
         l.follow_up_date, l.source, l.external_id, l.service, l.description, l.updated_at,
         COALESCE(
           CASE
             WHEN l.claimed_by IS NOT NULL THEN owner_att.count
             ELSE totals.attempts
           END,
           0
         ) AS attempts,
         CASE
           WHEN l.claimed_by IS NOT NULL THEN owner_att.updated_at
           ELSE totals.last_attempt_at
         END AS last_attempt_at
       FROM leads l
       LEFT JOIN dialer_attempts owner_att
         ON owner_att.lead_id = l.id AND owner_att.user_id = l.claimed_by
       LEFT JOIN (
         SELECT lead_id, SUM(count) AS attempts, MAX(updated_at) AS last_attempt_at
         FROM dialer_attempts
         GROUP BY lead_id
       ) totals ON totals.lead_id = l.id
       ORDER BY l.updated_at DESC
       LIMIT ?`
    )
    .all(Math.min(limit, 2000)) as Array<
    Record<string, unknown> & { id: string; phone: string | null; attempts: number; last_attempt_at: string | null }
  >;
  return rows.map((row) => ({
    ...row,
    attempts: Number(row.attempts) || 0,
    last_attempt_at: row.last_attempt_at || null,
    attemptLimit,
    phones: activePhones(row.id, row.phone),
    inbox: leadInbox({
      source: row.source == null ? null : String(row.source),
      external_id: row.external_id == null ? null : String(row.external_id),
    }),
  }));
}

export function setLeadDetails(
  leadIds: string[],
  details: { leadType?: string | null; notes?: string | null }
): { updated: number } {
  const ids = [...new Set(leadIds.map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) return { updated: 0 };
  const hasType = Object.prototype.hasOwnProperty.call(details, "leadType");
  const hasNotes = Object.prototype.hasOwnProperty.call(details, "notes");
  if (!hasType && !hasNotes) return { updated: 0 };
  const leadType = cleanText(details.leadType);
  const notes = cleanText(details.notes);
  const ts = nowIso();
  let updated = 0;
  const read = db.prepare("SELECT id, service, description FROM leads WHERE id = ?");
  const write = db.prepare("UPDATE leads SET service = ?, description = ?, updated_at = ? WHERE id = ?");
  for (const id of ids) {
    const row = read.get(id) as { id: string; service: string | null; description: string | null } | undefined;
    if (!row) continue;
    const nextType = hasType ? leadType : row.service;
    let nextDescription = row.description;
    if (hasNotes) {
      nextDescription = notes;
    }
    write.run(nextType, nextDescription, ts, id);
    updated += 1;
  }
  return { updated };
}

