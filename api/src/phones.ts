import { randomUUID } from "node:crypto";
import { db, nowIso } from "./db.ts";
import { normalizePhone } from "./quo.ts";

export type ParsedPhone = { display: string; e164: string; key: string };

export type BadPhoneRecord = {
  id: string;
  leadId: string;
  name: string;
  phone: string;
  state: string | null;
  stage: string;
  claimedBy: string | null;
  leadMoved: boolean;
  badAt: string | null;
  badBy: string | null;
};

/** Comma, semicolon, slash, pipe, newline, or the word "or" between full numbers. */
const PHONE_SPLIT = /\s*(?:,|;|\/|\||\r?\n|\bor\b)\s*/i;

export function phoneKey(raw: string | null | undefined): string | null {
  const e164 = normalizePhone(raw);
  if (!e164) return null;
  const digits = e164.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export function splitPhoneField(raw: string | null | undefined): string[] {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  return text
    .split(PHONE_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Keep the first readable form of each distinct number, in the order given. */
export function collectPhones(raws: Array<string | null | undefined>): ParsedPhone[] {
  const out: ParsedPhone[] = [];
  const seen = new Set<string>();
  for (const raw of raws) {
    for (const part of splitPhoneField(raw)) {
      const e164 = normalizePhone(part);
      const key = phoneKey(part);
      if (!e164 || !key || seen.has(key)) continue;
      seen.add(key);
      out.push({ display: part, e164, key });
    }
  }
  return out;
}

/** Column headers that carry a phone, including Phone 2 / Alt Phone / Mobile. */
export function isPhoneHeader(header: string): boolean {
  const norm = header.trim().toLowerCase().replace(/[_]+/g, " ").replace(/\s+/g, " ");
  if (!norm || /\b(type|ext|extension)\b/.test(norm)) return false;
  return /\b(phone|mobile|cell|telephone|tel)\b/.test(norm);
}

type PhoneRow = {
  id: string;
  lead_id: string;
  phone: string;
  phone_key: string;
  position: number;
  status: string;
  bad_at: string | null;
  bad_by: string | null;
};

function phoneRows(leadId: string): PhoneRow[] {
  return db
    .prepare(
      `SELECT id, lead_id, phone, phone_key, position, status, bad_at, bad_by
       FROM lead_phones WHERE lead_id = ? ORDER BY position ASC, rowid ASC`
    )
    .all(leadId) as PhoneRow[];
}

/** Active numbers. A lead saved before this table existed still reads its single `leads.phone`. */
export function activePhones(leadId: string, fallback: string | null | undefined): string[] {
  const rows = phoneRows(leadId);
  if (!rows.length) {
    const one = (fallback || "").trim();
    return one ? [one] : [];
  }
  return rows.filter((row) => row.status === "active").map((row) => row.phone);
}

export function knownPhoneKeys(): { active: Set<string>; bad: Set<string> } {
  const active = new Set<string>();
  const bad = new Set<string>();
  const leads = db
    .prepare(`SELECT phone, stage FROM leads WHERE phone IS NOT NULL AND TRIM(phone) != ''`)
    .all() as Array<{ phone: string; stage: string }>;
  for (const row of leads) {
    const key = phoneKey(row.phone);
    if (!key) continue;
    if (row.stage === "bad_phone") bad.add(key);
    else active.add(key);
  }
  const stored = db.prepare(`SELECT phone_key, status FROM lead_phones`).all() as Array<{ phone_key: string; status: string }>;
  for (const row of stored) {
    if (!row.phone_key) continue;
    if (row.status === "bad") bad.add(row.phone_key);
    else active.add(row.phone_key);
  }
  for (const key of active) bad.delete(key);
  return { active, bad };
}

/** Store every number on a new lead. Does not remove numbers already marked bad. */
export function saveLeadPhones(leadId: string, raws: Array<string | null | undefined>): string[] {
  const parsed = collectPhones(raws);
  const ts = nowIso();
  parsed.forEach((phone, index) => {
    const existing = db
      .prepare(`SELECT id, status FROM lead_phones WHERE lead_id = ? AND phone_key = ?`)
      .get(leadId, phone.key) as { id: string; status: string } | undefined;
    if (existing) return;
    db.prepare(
      `INSERT INTO lead_phones (id, lead_id, phone, phone_key, position, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?)`
    ).run(randomUUID(), leadId, phone.display, phone.key, index, ts);
  });
  return activePhones(leadId, parsed[0]?.display ?? null);
}

function materializeFallback(leadId: string, fallback: string | null | undefined): void {
  const count = db.prepare(`SELECT COUNT(*) AS n FROM lead_phones WHERE lead_id = ?`).get(leadId) as { n: number };
  if (count.n > 0) return;
  saveLeadPhones(leadId, [fallback]);
}

export function markStoredPhoneBad(
  leadId: string,
  fallbackPhone: string | null | undefined,
  rawPhone: string,
  userId: string
): { ok: true; id: string; removed: string; remaining: string[] } | { ok: false; error: string; status: number } {
  const key = phoneKey(rawPhone);
  if (!key) return { ok: false, error: "Phone could not be read", status: 400 };
  materializeFallback(leadId, fallbackPhone);
  const row = db
    .prepare(`SELECT id, phone, status FROM lead_phones WHERE lead_id = ? AND phone_key = ?`)
    .get(leadId, key) as { id: string; phone: string; status: string } | undefined;
  if (!row) return { ok: false, error: "That number is not on this lead", status: 404 };
  if (row.status === "bad") return { ok: false, error: "That number is already in Bad Phone Number", status: 409 };
  const ts = nowIso();
  db.prepare(`UPDATE lead_phones SET status = 'bad', bad_at = ?, bad_by = ? WHERE id = ?`).run(ts, userId, row.id);
  return { ok: true, id: row.id, removed: row.phone, remaining: activePhones(leadId, null) };
}

export function listBadPhoneRecords(viewerId: string, seeAll: boolean): BadPhoneRecord[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.lead_id, p.phone, p.bad_at, p.bad_by,
              l.customer_name, l.state, l.stage, l.claimed_by
       FROM lead_phones p
       JOIN leads l ON l.id = p.lead_id
       WHERE p.status = 'bad'
       ORDER BY p.bad_at DESC, p.rowid DESC`
    )
    .all() as Array<{
    id: string;
    lead_id: string;
    phone: string;
    bad_at: string | null;
    bad_by: string | null;
    customer_name: string;
    state: string | null;
    stage: string;
    claimed_by: string | null;
  }>;
  return rows
    .filter((row) => seeAll || row.claimed_by === viewerId)
    .map((row) => ({
      id: row.id,
      leadId: row.lead_id,
      name: row.customer_name,
      phone: row.phone,
      state: row.state,
      stage: row.stage,
      claimedBy: row.claimed_by,
      leadMoved: row.stage === "bad_phone",
      badAt: row.bad_at,
      badBy: row.bad_by,
    }));
}

export type BadPhoneRow = { id: string; lead_id: string; phone: string; status: string; prev_lead_state: string | null };

export function getStoredPhone(id: string): BadPhoneRow | null {
  return (
    (db
      .prepare(`SELECT id, lead_id, phone, status, prev_lead_state FROM lead_phones WHERE id = ?`)
      .get(id) as BadPhoneRow | undefined) || null
  );
}

/** Put a bad number back on its lead as an active number. */
export function reactivateStoredPhone(id: string): void {
  db.prepare(`UPDATE lead_phones SET status = 'active', bad_at = NULL, bad_by = NULL, prev_lead_state = NULL WHERE id = ?`).run(id);
}
