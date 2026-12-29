import { randomUUID } from "node:crypto";
import { bumpSyncRevision, db, getSetting, nowIso, setSetting } from "./db.ts";
import { emit } from "./bus.ts";
import type { EventRow, LeadInbox, LeadPublic, LeadRow, NormalizedLead } from "./types.ts";

/** Admin lead-list CSV rows. Angi exports use source `angi-csv` and stay in the Angi inbox. */
export function isUploadedLead(row: { source?: string | null; external_id?: string | null; externalId?: string | null }): boolean {
  const source = (row.source || "").trim().toLowerCase();
  const external = (row.external_id || row.externalId || "").trim().toLowerCase();
  return source === "csv" || external.startsWith("csv-");
}

/**
 * Website contact-form leads (the "New Apex Drafting lead:" emails). Matched on source only:
 * "web-" external ids are already used elsewhere (web dialer tests), so they are not a signal.
 */
export function isWebsiteLead(row: { source?: string | null; external_id?: string | null; externalId?: string | null }): boolean {
  if (isUploadedLead(row)) return false;
  return (row.source || "").trim().toLowerCase() === "website";
}

/** Thumbtack webhook leads (source "thumbtack"). Uploaded wins if a row somehow matches both. */
export function isThumbtackLead(row: { source?: string | null; external_id?: string | null; externalId?: string | null }): boolean {
  if (isUploadedLead(row)) return false;
  return (row.source || "").trim().toLowerCase() === "thumbtack";
}

export function leadInbox(row: { source?: string | null; external_id?: string | null; externalId?: string | null }): LeadInbox {
  if (isUploadedLead(row)) return "upload";
  if (isWebsiteLead(row)) return "website";
  if (isThumbtackLead(row)) return "thumbtack";
  return "angi";
}

/** Bucket names for each inbox, used in events and the admin site. */
export const INBOX_LABEL: Record<LeadInbox, string> = {
  angi: "New Leads by Angi",
  upload: "Uploaded Leads",
  website: "New Leads by Website",
  thumbtack: "New Leads by Thumbtack",
};

/** How many uploaded leads one Take 20 action claims. */
export const UPLOADED_CLAIM_BATCH = 20;

const UPLOADED_WHERE = `(lower(COALESCE(source, '')) = 'csv' OR lower(COALESCE(external_id, '')) LIKE 'csv-%')`;
/** Website leads; uploaded wins when a row somehow matches both (same order as leadInbox). */
const WEBSITE_WHERE = `(NOT ${UPLOADED_WHERE} AND lower(TRIM(COALESCE(source, ''))) = 'website')`;
const THUMBTACK_WHERE = `(NOT ${UPLOADED_WHERE} AND lower(TRIM(COALESCE(source, ''))) = 'thumbtack')`;
import { findUserById } from "./auth.ts";
import { redactUnclaimedForReps } from "./flags.ts";
import { activePhones, getStoredPhone, markStoredPhoneBad, reactivateStoredPhone, saveLeadPhones } from "./phones.ts";
import { trySendNoAnswerSms, type SmsResult } from "./quo.ts";
import { captureAngiNotice, captureCustomerEmail } from "./sync/email.ts";
import { queueSalesRepSync } from "./notionSalesRep.ts";
import { noteLeadCreated } from "./push.ts";

function fullAddress(row: Pick<LeadRow, "address_line1" | "city" | "state" | "zip">): string | null {
  const parts = [row.address_line1, [row.city, row.state].filter(Boolean).join(", "), row.zip]
    .map((part) => part?.trim())
    .filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

const CALL_ID_KEYS = new Set(["callid", "quocallid", "openphonecallid"]);

function normKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function callIdScalar(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!text || text.length > 128) return null;
  return text;
}

function findCallId(node: unknown, depth: number): string | null {
  if (depth > 6 || node === null || node === undefined || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findCallId(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    const norm = normKey(key);
    if (CALL_ID_KEYS.has(norm)) {
      const text = callIdScalar(value);
      if (text) return text;
    }
    if (
      (norm === "call" || norm === "quocall" || norm === "openphonecall") &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const nested = value as Record<string, unknown>;
      const text = callIdScalar(nested.id ?? nested.callId ?? nested.call_id);
      if (text) return text;
    }
  }
  for (const value of Object.values(record)) {
    const found = findCallId(value, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Quo/OpenPhone call id stored on the lead payload, if Angi or a later import included one. */
export function extractCallId(rawJson: string | null | undefined): string | null {
  if (!rawJson?.trim()) return null;
  try {
    return findCallId(JSON.parse(rawJson), 0);
  } catch {
    return null;
  }
}

function eventsForLead(leadId: string): LeadPublic["events"] {
  const rows = db
    .prepare(
      `SELECT e.*, u.display_name AS user_name
       FROM lead_events e
       LEFT JOIN users u ON u.id = e.user_id
       WHERE e.lead_id = ?
       ORDER BY e.created_at ASC`
    )
    .all(leadId) as (EventRow & { user_name: string | null })[];

  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    note: row.note,
    userId: row.user_id,
    userName: row.user_name,
    createdAt: row.created_at,
  }));
}

export function toPublicLead(row: LeadRow, viewerId?: string, opts?: { full?: boolean }): LeadPublic {
  const claimed = row.claimed_by ? findUserById(row.claimed_by) : undefined;
  let interview: LeadPublic["interview"] = null;
  if (row.interview_json) {
    try {
      interview = JSON.parse(row.interview_json);
    } catch {
      interview = null;
    }
  }

  const viewer = viewerId ? findUserById(viewerId) : undefined;
  const limitUnclaimed =
    !opts?.full &&
    redactUnclaimedForReps() &&
    viewer?.role === "rep" &&
    (row.stage === "unclaimed" || !row.claimed_by);
  if (limitUnclaimed) {
    return {
      id: row.id,
      externalId: "",
      angiUrl: null,
      customerName: row.customer_name,
      phone: null,
      phones: null,
      email: null,
      addressLine1: null,
      city: null,
      state: row.state,
      zip: null,
      fullAddress: null,
      service: null,
      description: null,
      angiNotice: null,
      interview: null,
      source: row.source,
      inbox: leadInbox(row),
      noPhone: activePhones(row.id, row.phone).length === 0,
      callId: null,
      stage: row.stage,
      claimedBy: null,
      claimedByName: null,
      claimedAt: null,
      needsFollowUp: false,
      followUpAt: null,
      followUpDate: null,
      followUpSentAt: null,
      soldAt: null,
      lostAt: null,
      createdAt: row.created_at,
      importedAt: row.imported_at,
      updatedAt: row.updated_at,
      events: [],
    };
  }

  const seeAll = Boolean(opts?.full);
  const owned = seeAll || !row.claimed_by || row.stage === "unclaimed" || row.claimed_by === viewerId;
  const events = owned ? eventsForLead(row.id) : [];

  return {
    id: row.id,
    externalId: owned ? row.external_id : row.external_id,
    angiUrl: owned ? row.angi_url : null,
    customerName: row.customer_name,
    phone: owned ? row.phone : null,
    phones: owned ? activePhones(row.id, row.phone) : null,
    email: owned ? row.email : null,
    addressLine1: owned ? row.address_line1 : null,
    city: owned ? row.city : null,
    state: owned ? row.state : null,
    zip: owned ? row.zip : null,
    fullAddress: owned ? fullAddress(row) : null,
    service: row.service,
    description: owned ? row.description : null,
    angiNotice: owned ? row.angi_notice : null,
    interview: owned ? interview : null,
    source: row.source,
    inbox: leadInbox(row),
    noPhone: activePhones(row.id, row.phone).length === 0,
    callId: owned ? extractCallId(row.raw_json) : null,
    stage: row.stage,
    claimedBy: row.claimed_by,
    claimedByName: claimed?.display_name ?? null,
    claimedAt: row.claimed_at,
    needsFollowUp: owned ? Boolean(row.needs_follow_up) : false,
    followUpAt: owned ? row.follow_up_at : null,
    followUpDate: owned ? row.follow_up_date : null,
    followUpSentAt: owned ? row.follow_up_sent_at : null,
    soldAt: owned ? row.sold_at : null,
    lostAt: owned ? row.lost_at : null,
    createdAt: row.created_at,
    importedAt: row.imported_at,
    updatedAt: row.updated_at,
    events,
  };
}

export function getLead(id: string): LeadRow | undefined {
  return db.prepare("SELECT * FROM leads WHERE id = ?").get(id) as LeadRow | undefined;
}

export function getLeadByExternalId(externalId: string): LeadRow | undefined {
  return db.prepare("SELECT * FROM leads WHERE external_id = ?").get(externalId) as LeadRow | undefined;
}

/**
 * New Leads by Angi. Website leads have their own inbox; `includeWebsite` keeps them in this list
 * for older clients (office desktop dialer, phone app) that only know the Angi and Uploaded inboxes.
 */
export function listUnclaimed(viewerId?: string, opts?: { includeWebsite?: boolean }): LeadPublic[] {
  const websiteFilter = opts?.includeWebsite ? "" : ` AND NOT ${WEBSITE_WHERE} AND NOT ${THUMBTACK_WHERE}`;
  const rows = db
    .prepare(
      `SELECT * FROM leads WHERE stage = 'unclaimed' AND NOT ${UPLOADED_WHERE}${websiteFilter} ORDER BY created_at DESC, id DESC`
    )
    .all() as LeadRow[];
  return rows.map((row) => toPublicLead(row, viewerId));
}

/** New Leads by Website: unclaimed leads from the website contact form. */
export function listWebsite(viewerId?: string): LeadPublic[] {
  const rows = db
    .prepare(`SELECT * FROM leads WHERE stage = 'unclaimed' AND ${WEBSITE_WHERE} ORDER BY created_at DESC, id DESC`)
    .all() as LeadRow[];
  return rows.map((row) => toPublicLead(row, viewerId));
}

/** Unclaimed leads from the Thumbtack webhook. */
export function listThumbtack(viewerId?: string): LeadPublic[] {
  const rows = db
    .prepare(`SELECT * FROM leads WHERE stage = 'unclaimed' AND ${THUMBTACK_WHERE} ORDER BY created_at DESC, id DESC`)
    .all() as LeadRow[];
  return rows.map((row) => toPublicLead(row, viewerId));
}

/** Unclaimed leads from the admin site's lead-list CSV upload. */
export function listUploaded(viewerId?: string): LeadPublic[] {
  const rows = db
    .prepare(
      `SELECT * FROM leads WHERE stage = 'unclaimed' AND ${UPLOADED_WHERE} ORDER BY created_at DESC, id DESC`
    )
    .all() as LeadRow[];
  return rows.map((row) => toPublicLead(row, viewerId));
}

export function listMine(userId: string): LeadPublic[] {
  const rows = db
    .prepare(
      `SELECT * FROM leads
       WHERE claimed_by = ? AND stage = 'claimed'
       ORDER BY needs_follow_up DESC, updated_at DESC`
    )
    .all(userId) as LeadRow[];
  return rows.map((row) => toPublicLead(row, userId));
}


export function listNoAnswer(userId: string): LeadPublic[] {
  const rows = db
    .prepare(
      `SELECT * FROM leads
       WHERE claimed_by = ? AND stage = 'no_answer'
       ORDER BY updated_at DESC`
    )
    .all(userId) as LeadRow[];
  return rows.map((row) => toPublicLead(row, userId));
}

export function listBidSent(userId: string): LeadPublic[] {
  const rows = db
    .prepare(
      `SELECT * FROM leads
       WHERE claimed_by = ? AND stage = 'bid_sent'
       ORDER BY updated_at DESC`
    )
    .all(userId) as LeadRow[];
  return rows.map((row) => toPublicLead(row, userId));
}

/** True after a rep has marked this lead Bid Sent at least once. */
export function leadHasBidSent(leadId: string): boolean {
  const row = db
    .prepare("SELECT 1 AS n FROM lead_events WHERE lead_id = ? AND type = 'bid_sent' LIMIT 1")
    .get(leadId) as { n: number } | undefined;
  return Boolean(row);
}

export function listArchive(userId: string, stage?: "sold" | "lost"): LeadPublic[] {
  const rows = (
    stage
      ? db
          .prepare(
            `SELECT * FROM leads
             WHERE claimed_by = ? AND stage = ?
             ORDER BY updated_at DESC`
          )
          .all(userId, stage)
      : db
          .prepare(
            `SELECT * FROM leads
             WHERE claimed_by = ? AND stage IN ('sold', 'lost')
             ORDER BY updated_at DESC`
          )
          .all(userId)
  ) as LeadRow[];
  return rows.map((row) => toPublicLead(row, userId));
}

function addEvent(leadId: string, type: string, userId: string | null, note: string | null): void {
  db.prepare(
    `INSERT INTO lead_events (id, lead_id, user_id, type, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(randomUUID(), leadId, userId, type, note, nowIso());
}

export function addLeadEvent(leadId: string, type: string, userId: string | null, note: string | null): void {
  addEvent(leadId, type, userId, note);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
}


export function insertNormalizedLead(input: NormalizedLead): { lead: LeadPublic; created: boolean; emailFilled: boolean } {
  const existing = getLeadByExternalId(input.externalId);
  if (existing) {
    return { ...fillMissingContact(existing, input), created: false };
  }

  const id = randomUUID();
  const ts = nowIso();
  db.prepare(
    `INSERT INTO leads (
      id, external_id, angi_url, customer_name, phone, email, address_line1, city, state, zip,
      service, description, interview_json, angi_notice, raw_json, source, stage, created_at, imported_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unclaimed', ?, ?, ?)`
  ).run(
    id,
    input.externalId,
    input.angiUrl ?? null,
    input.customerName,
    input.phone ?? null,
    input.email ?? null,
    input.addressLine1 ?? null,
    input.city ?? null,
    input.state ?? null,
    input.zip ?? null,
    input.service ?? null,
    input.description ?? null,
    input.interview ? JSON.stringify(input.interview) : null,
    input.angiNotice ?? null,
    input.rawJson ?? null,
    input.source || "angi",
    input.createdAt || ts,
    ts,
    ts
  );
  const numbers = input.phones?.length ? input.phones : input.phone ? [input.phone] : [];
  if (numbers.length) saveLeadPhones(id, numbers);
  addEvent(id, "imported", null, `Synced from ${input.source || "angi"}`);
  bumpSyncRevision();
  const lead = toPublicLead(getLead(id)!);
  emit({ type: "lead.created", leadId: id, inbox: lead.inbox });
  noteLeadCreated(lead);
  return { lead, created: true, emailFilled: Boolean(input.email) };
}

function fillMissingContact(
  existing: LeadRow,
  input: NormalizedLead
): { lead: LeadPublic; emailFilled: boolean } {
  const emailFilled = !existing.email && Boolean(input.email);
  const noticeFilled = !existing.angi_notice && Boolean(input.angiNotice);
  const rawFilled = !existing.raw_json && Boolean(input.rawJson);
  if (!emailFilled && !noticeFilled && !rawFilled) {
    return { lead: toPublicLead(existing), emailFilled: false };
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE leads SET
       email = COALESCE(NULLIF(email, ''), ?),
       angi_notice = COALESCE(angi_notice, ?),
       raw_json = COALESCE(raw_json, ?),
       updated_at = ?
     WHERE id = ?`
  ).run(input.email ?? null, input.angiNotice ?? null, input.rawJson ?? null, ts, existing.id);

  if (emailFilled) {
    addEvent(existing.id, "email_captured", null, "Customer email captured from Angi");
  }
  if (emailFilled || noticeFilled) {
    bumpSyncRevision();
    emit({ type: "lead.updated", leadId: existing.id });
  }
  return { lead: toPublicLead(getLead(existing.id)!), emailFilled };
}

const EMAIL_LOOKUP_TTL_MS = 12 * 60 * 60 * 1000;

export function needsEmailLookup(externalId: string): boolean {
  const row = db
    .prepare("SELECT email, email_lookup_at FROM leads WHERE external_id = ?")
    .get(externalId) as { email: string | null; email_lookup_at: string | null } | undefined;
  if (!row) return true;
  if (row.email) return false;
  if (!row.email_lookup_at) return true;
  const lookedAt = Date.parse(row.email_lookup_at);
  if (Number.isNaN(lookedAt)) return true;
  return Date.now() - lookedAt > EMAIL_LOOKUP_TTL_MS;
}

export function rememberEmailLookup(externalId: string): void {
  db.prepare(
    `UPDATE leads SET email_lookup_at = ?
     WHERE external_id = ? AND (email IS NULL OR email = '')`
  ).run(nowIso(), externalId);
}

/** One-time: clear lookup stamps left by the old (broken) detail lookup so the gateway lookup retries them. */
export function resetEmailLookupsOnce(marker = "email_lookup_reset_gateway_v1"): number {
  if (getSetting(marker)) return 0;
  const result = db
    .prepare("UPDATE leads SET email_lookup_at = NULL WHERE (email IS NULL OR email = '') AND email_lookup_at IS NOT NULL")
    .run();
  setSetting(marker, nowIso());
  return Number(result.changes || 0);
}

export function leadsNeedingEmailLookup(limit: number): { externalId: string; angiUrl: string | null; raw: unknown }[] {
  const rows = db
    .prepare(
      `SELECT external_id, angi_url, raw_json, email_lookup_at FROM leads
       WHERE (email IS NULL OR email = '') AND source != 'seed'
       ORDER BY imported_at DESC`
    )
    .all() as { external_id: string; angi_url: string | null; raw_json: string | null; email_lookup_at: string | null }[];
  const out: { externalId: string; angiUrl: string | null; raw: unknown }[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    if (!needsEmailLookup(row.external_id)) continue;
    let raw: unknown = null;
    try {
      raw = row.raw_json ? JSON.parse(row.raw_json) : null;
    } catch {
      raw = null;
    }
    out.push({ externalId: row.external_id, angiUrl: row.angi_url, raw });
  }
  return out;
}

export function setLeadEmailIfMissing(externalId: string, email: string, note = "Customer email captured from Angi lead detail"): boolean {
  const row = getLeadByExternalId(externalId);
  if (!row || row.email) return false;
  const result = db
    .prepare(`UPDATE leads SET email = ?, updated_at = ? WHERE id = ? AND (email IS NULL OR email = '')`)
    .run(email, nowIso(), row.id);
  if (!result.changes) return false;
  addEvent(row.id, "email_captured", null, note);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId: row.id });
  return true;
}

export function backfillEmailsFromStoredPayloads(): number {
  const rows = db
    .prepare(
      `SELECT id, raw_json FROM leads
       WHERE (email IS NULL OR email = '') AND raw_json IS NOT NULL AND raw_json != ''`
    )
    .all() as { id: string; raw_json: string }[];

  let updated = 0;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.raw_json);
    } catch {
      continue;
    }
    const email = captureCustomerEmail(parsed);
    const notice = captureAngiNotice(parsed);
    if (!email && !notice) continue;
    const result = db
      .prepare(
        `UPDATE leads SET
           email = COALESCE(NULLIF(email, ''), ?),
           angi_notice = COALESCE(angi_notice, ?),
           updated_at = ?
         WHERE id = ? AND (email IS NULL OR email = '')`
      )
      .run(email, notice, nowIso(), row.id);
    if (!result.changes) continue;
    if (email) addEvent(row.id, "email_captured", null, "Customer email captured from stored Angi payload");
    updated += 1;
  }
  if (updated) bumpSyncRevision();
  return updated;
}

export function claimLead(leadId: string, userId: string): { ok: true; lead: LeadPublic } | { ok: false; reason: "not_found" | "already_claimed"; lead?: LeadPublic } {
  const ts = nowIso();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getLead(leadId);
    if (!current) {
      db.exec("ROLLBACK");
      return { ok: false, reason: "not_found" };
    }
    const result = db
      .prepare(
        `UPDATE leads
         SET stage = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?,
             needs_follow_up = 0
         WHERE id = ? AND stage = 'unclaimed' AND claimed_by IS NULL`
      )
      .run(userId, ts, ts, leadId);

    if (result.changes !== 1) {
      const latest = getLead(leadId)!;
      db.exec("ROLLBACK");
      return { ok: false, reason: "already_claimed", lead: toPublicLead(latest, userId) };
    }

    addEvent(leadId, "claimed", userId, null);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  bumpSyncRevision();
  // Notion Sales Rep sync runs in the background and can never block or fail the claim.
  queueSalesRepSync(leadId, userId, ts);
  const lead = toPublicLead(getLead(leadId)!, userId);
  emit({ type: "lead.claimed", leadId, userId });
  emit({ type: "lead.updated", leadId });
  return { ok: true, lead };
}

/**
 * Claim the next uploaded leads for this user, up to 20, in one transaction.
 * Same result as claiming each one: stage claimed, needs_follow_up 0 (Active), claimed_by this user.
 * Newest first, matching the Uploaded Leads list. A second caller cannot take the same rows.
 */
export function claimUploadedLeads(
  userId: string,
  count = UPLOADED_CLAIM_BATCH
): { leads: LeadPublic[]; claimed: number } {
  const requested = Number.isFinite(count) ? Math.floor(count) : UPLOADED_CLAIM_BATCH;
  const n = Math.min(UPLOADED_CLAIM_BATCH, Math.max(0, requested));
  if (n === 0) return { leads: [], claimed: 0 };

  const ts = nowIso();
  const claimedIds: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `SELECT id FROM leads
         WHERE stage = 'unclaimed' AND claimed_by IS NULL AND ${UPLOADED_WHERE}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(n) as { id: string }[];
    const update = db.prepare(
      `UPDATE leads
       SET stage = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?, needs_follow_up = 0
       WHERE id = ? AND stage = 'unclaimed' AND claimed_by IS NULL AND ${UPLOADED_WHERE}`
    );
    for (const row of rows) {
      const result = update.run(userId, ts, ts, row.id);
      if (result.changes === 1) {
        addEvent(row.id, "claimed", userId, "Claimed from Uploaded Leads");
        claimedIds.push(row.id);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  if (!claimedIds.length) return { leads: [], claimed: 0 };
  bumpSyncRevision();
  for (const id of claimedIds) {
    queueSalesRepSync(id, userId, ts);
    emit({ type: "lead.claimed", leadId: id, userId });
    emit({ type: "lead.updated", leadId: id });
  }
  const leads = claimedIds.map((id) => toPublicLead(getLead(id)!, userId));
  return { leads, claimed: leads.length };
}

const REBUCKET_STAGES = new Set(["claimed", "no_answer", "bid_sent", "sold", "lost"]);

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** `date` omitted means leave the schedule alone. `null` clears it. A YYYY-MM-DD sets it and clears followUpSentAt. */
export function readFollowUpDate(body: unknown): { date?: string | null } | { error: string } {
  if (!body || typeof body !== "object" || !Object.prototype.hasOwnProperty.call(body, "date")) {
    return {};
  }
  const raw = (body as { date?: unknown }).date;
  if (raw === null || raw === "") return { date: null };
  if (typeof raw === "string" && isIsoDate(raw)) return { date: raw };
  return { error: "date must be YYYY-MM-DD" };
}

export function followUpLead(
  leadId: string,
  userId: string,
  note?: string,
  date?: string | null
): LeadPublic | { error: string; status: number } {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by !== userId) return { error: "This lead is not in your pipeline", status: 403 };
  if (!REBUCKET_STAGES.has(lead.stage)) {
    return { error: "Only claimed, didn't-answer, bid-sent, sold, or lost leads can move to follow-up", status: 409 };
  }
  if (typeof date === "string" && !isIsoDate(date)) {
    return { error: "date must be YYYY-MM-DD", status: 400 };
  }

  const ts = nowIso();
  // Restore to claimed + needs follow-up (Follow Up tab). Clear sold/lost stamps when leaving those buckets.
  const clearArchiveStamps = lead.stage === "sold" || lead.stage === "lost";
  const sets = [
    "stage = 'claimed'",
    "needs_follow_up = 1",
    "follow_up_at = ?",
    "updated_at = ?",
    "sold_at = ?",
    "lost_at = ?",
  ];
  const params: Array<string | null> = [ts, ts, clearArchiveStamps ? null : lead.sold_at, clearArchiveStamps ? null : lead.lost_at];
  if (date !== undefined) {
    sets.push("follow_up_date = ?", "follow_up_sent_at = NULL");
    params.push(date);
  }
  params.push(leadId);
  db.prepare(`UPDATE leads SET ${sets.join(", ")} WHERE id = ?`).run(...params);

  let eventNote = note?.trim() || "";
  if (typeof date === "string") {
    eventNote = eventNote ? `${eventNote} · Scheduled ${date}` : `Scheduled ${date}`;
  } else if (date === null) {
    eventNote = eventNote ? `${eventNote} · Date cleared` : "Follow-up date cleared";
  } else if (!eventNote) {
    eventNote = "Follow-up logged";
  }
  addEvent(leadId, "follow_up", userId, eventNote);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return toPublicLead(getLead(leadId)!, userId);
}

export function listDueFollowUpLeads(today: string): LeadRow[] {
  return db
    .prepare(
      `SELECT * FROM leads
       WHERE needs_follow_up = 1
         AND follow_up_sent_at IS NULL
         AND follow_up_date IS NOT NULL
         AND follow_up_date <= ?
         AND phone IS NOT NULL
         AND TRIM(phone) != ''
       ORDER BY follow_up_date ASC, id ASC`
    )
    .all(today) as LeadRow[];
}

/** Stamp a successful scheduled text. Returns false when the lead is no longer due. */
export function markFollowUpTextSent(leadId: string, today: string): boolean {
  const ts = nowIso();
  const result = db
    .prepare(
      `UPDATE leads
       SET follow_up_sent_at = ?, updated_at = ?
       WHERE id = ?
         AND follow_up_sent_at IS NULL
         AND needs_follow_up = 1
         AND follow_up_date IS NOT NULL
         AND follow_up_date <= ?`
    )
    .run(ts, ts, leadId, today);
  if (result.changes !== 1) return false;
  addEvent(leadId, "follow_up_sms", null, "Scheduled follow-up text sent");
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return true;
}

export function markActive(leadId: string, userId: string, note?: string): LeadPublic | { error: string; status: number } {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by !== userId) return { error: "This lead is not in your pipeline", status: 403 };
  if (lead.stage === "bid_sent") {
    const ts = nowIso();
    db.prepare(
      `UPDATE leads SET stage = 'claimed', needs_follow_up = 0, follow_up_at = NULL, follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ? WHERE id = ?`
    ).run(ts, leadId);
    addEvent(leadId, "back_to_active", userId, note?.trim() || "Moved back to active");
    bumpSyncRevision();
    emit({ type: "lead.updated", leadId });
    return toPublicLead(getLead(leadId)!, userId);
  }
  if (lead.stage !== "claimed" || !lead.needs_follow_up) {
    return { error: "Only follow-up or bid-sent leads can move back to active", status: 409 };
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE leads SET needs_follow_up = 0, follow_up_at = NULL, follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ? WHERE id = ?`
  ).run(ts, leadId);
  addEvent(leadId, "back_to_active", userId, note?.trim() || "Moved back to active");
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return toPublicLead(getLead(leadId)!, userId);
}

export function markSold(leadId: string, userId: string, note?: string): LeadPublic | { error: string; status: number } {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by !== userId) return { error: "This lead is not in your pipeline", status: 403 };
  // Idempotent when already sold so intake email can re-send from the API.
  if (lead.stage === "sold") {
    return toPublicLead(lead, userId);
  }
  if (lead.stage !== "claimed" && lead.stage !== "no_answer" && lead.stage !== "bid_sent" && lead.stage !== "lost") {
    return { error: "Only claimed, didn't-answer, bid-sent, or lost leads can be marked sold", status: 409 };
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE leads SET stage = 'sold', sold_at = ?, needs_follow_up = 0, follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ? WHERE id = ?`
  ).run(ts, ts, leadId);
  addEvent(leadId, "sold", userId, note?.trim() || null);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return toPublicLead(getLead(leadId)!, userId);
}

export function markLost(leadId: string, userId: string, note?: string): LeadPublic | { error: string; status: number } {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by !== userId) return { error: "This lead is not in your pipeline", status: 403 };
  if (lead.stage === "lost") {
    return toPublicLead(lead, userId);
  }
  if (lead.stage !== "claimed" && lead.stage !== "no_answer" && lead.stage !== "bid_sent" && lead.stage !== "sold") {
    return { error: "Only claimed, didn't-answer, bid-sent, or sold leads can be marked lost", status: 409 };
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE leads SET stage = 'lost', lost_at = ?, needs_follow_up = 0, follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ? WHERE id = ?`
  ).run(ts, ts, leadId);
  addEvent(leadId, "lost", userId, note?.trim() || null);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return toPublicLead(getLead(leadId)!, userId);
}

export function markBidSent(leadId: string, userId: string, note?: string): LeadPublic | { error: string; status: number } {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by !== userId) return { error: "This lead is not in your pipeline", status: 403 };
  if (lead.stage === "bid_sent") {
    return toPublicLead(lead, userId);
  }
  if (lead.stage !== "claimed" && lead.stage !== "no_answer" && lead.stage !== "sold" && lead.stage !== "lost") {
    return { error: "Only claimed, didn't-answer, sold, or lost leads can be marked bid sent", status: 409 };
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE leads SET stage = 'bid_sent', needs_follow_up = 0, follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ? WHERE id = ?`
  ).run(ts, leadId);
  addEvent(leadId, "bid_sent", userId, note?.trim() || "Bid sent");
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return toPublicLead(getLead(leadId)!, userId);
}

/** Event types that mean we already worked / contacted / texted this lead before. */
const PRIOR_OUTREACH_EVENTS = new Set([
  "no_answer",
  "sms_sent",
  "follow_up",
  "follow_up_sms",
  "back_to_active",
  "sold",
  "lost",
  "bid_sent",
]);

/** True when this lead has no earlier no-answer, outbound text, follow-up, or sold/lost history. */
export function isFirstOutreach(leadId: string): boolean {
  const rows = db
    .prepare("SELECT DISTINCT type FROM lead_events WHERE lead_id = ?")
    .all(leadId) as Array<{ type: string }>;
  return !rows.some((r) => PRIOR_OUTREACH_EVENTS.has(r.type));
}

export async function markNoAnswer(
  leadId: string,
  userId: string,
  note?: string
): Promise<{ lead: LeadPublic; sms: SmsResult } | { error: string; status: number }> {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by !== userId) return { error: "This lead is not in your pipeline", status: 403 };
  if (lead.stage !== "claimed" && lead.stage !== "sold" && lead.stage !== "lost" && lead.stage !== "bid_sent") {
    return { error: "Only claimed, bid-sent, sold, or lost leads can be marked didn't answer", status: 409 };
  }

  // Decide BEFORE we record this no_answer event, otherwise every lead looks "not first".
  const firstContact = isFirstOutreach(leadId);

  const ts = nowIso();
  db.prepare(
    `UPDATE leads SET stage = 'no_answer', needs_follow_up = 0, follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ? WHERE id = ?`
  ).run(ts, leadId);
  addEvent(leadId, "no_answer", userId, note?.trim() || "Didn't answer");

  // SMS after stage change — never roll back the pipeline move on SMS failure.
  const sms = await trySendNoAnswerSms({
    userId,
    phone: lead.phone,
    customerName: lead.customer_name,
    firstContact,
    uploaded: isUploadedLead(lead),
    website: isWebsiteLead(lead),
  });
  const smsEventType =
    sms.status === "sent" ? "sms_sent" : sms.status === "failed" ? "sms_failed" : "sms_skipped";
  addEvent(leadId, smsEventType, userId, firstContact ? `${sms.detail} (first-contact text)` : sms.detail);

  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return { lead: toPublicLead(getLead(leadId)!, userId), sms };
}

export function addNote(leadId: string, userId: string, note: string): LeadPublic | { error: string; status: number } {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  if (lead.claimed_by && lead.claimed_by !== userId && lead.stage !== "unclaimed") {
    return { error: "This lead is not in your pipeline", status: 403 };
  }
  addEvent(leadId, "note", userId, note.trim());
  db.prepare("UPDATE leads SET updated_at = ? WHERE id = ?").run(nowIso(), leadId);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return toPublicLead(getLead(leadId)!, userId);
}

export function markLeadPhoneBad(
  leadId: string,
  userId: string,
  rawPhone: string,
  note?: string | null
):
  | { lead: LeadPublic; removedPhone: string; remaining: string[]; leadMoved: boolean }
  | { error: string; status: number } {
  const lead = getLead(leadId);
  if (!lead) return { error: "Lead not found", status: 404 };
  const marked = markStoredPhoneBad(leadId, lead.phone, rawPhone, userId);
  if (!marked.ok) return marked;
  const ts = nowIso();
  const leadMoved = marked.remaining.length === 0;
  if (leadMoved) {
    const prev = {
      stage: lead.stage,
      needs_follow_up: lead.needs_follow_up ?? 0,
      follow_up_at: lead.follow_up_at ?? null,
      follow_up_date: lead.follow_up_date ?? null,
      follow_up_sent_at: lead.follow_up_sent_at ?? null,
    };
    db.prepare(`UPDATE lead_phones SET prev_lead_state = ? WHERE id = ?`).run(JSON.stringify(prev), marked.id);
    db.prepare(
      `UPDATE leads SET stage = 'bad_phone', phone = NULL, needs_follow_up = 0,
         follow_up_at = NULL, follow_up_date = NULL, follow_up_sent_at = NULL, updated_at = ?
       WHERE id = ?`
    ).run(ts, leadId);
  } else {
    db.prepare(`UPDATE leads SET phone = ?, updated_at = ? WHERE id = ?`).run(marked.remaining[0], ts, leadId);
  }
  const extra = note?.trim() ? ` — ${note.trim()}` : "";
  addEvent(leadId, "bad_phone", userId, `Bad phone number: ${marked.removed}${extra}`);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId });
  return {
    lead: toPublicLead(getLead(leadId)!, userId, { full: true }),
    removedPhone: marked.removed,
    remaining: marked.remaining,
    leadMoved,
  };
}

const RESTORABLE_STAGES = new Set(["unclaimed", "claimed", "no_answer", "bid_sent", "sold", "lost"]);

/** Undo a Bad Phone Number: the number goes back on its lead. If the lead had moved to
 *  Bad Phone Number because that was its last number, it returns to the list it was in. */
export function restoreBadPhone(
  phoneId: string,
  userId: string
):
  | { lead: LeadPublic; restoredPhone: string; leadRestored: boolean; stage: string }
  | { error: string; status: number } {
  const stored = getStoredPhone(phoneId);
  if (!stored) return { error: "That bad number was not found", status: 404 };
  if (stored.status !== "bad") return { error: "That number is already back on the lead", status: 409 };
  const lead = getLead(stored.lead_id);
  if (!lead) return { error: "Lead not found", status: 404 };
  const ts = nowIso();
  reactivateStoredPhone(stored.id);
  const phones = activePhones(lead.id, null);
  let leadRestored = false;
  let stage: string = lead.stage;
  if (lead.stage === "bad_phone") {
    let prev: Record<string, unknown> = {};
    try {
      prev = stored.prev_lead_state ? JSON.parse(stored.prev_lead_state) : {};
    } catch {
      prev = {};
    }
    const prevStage = typeof prev.stage === "string" && RESTORABLE_STAGES.has(prev.stage) ? prev.stage : null;
    stage = prevStage || (lead.claimed_by ? "claimed" : "unclaimed");
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    db.prepare(
      `UPDATE leads SET stage = ?, phone = ?, needs_follow_up = ?, follow_up_at = ?, follow_up_date = ?,
         follow_up_sent_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      stage,
      phones[0] ?? stored.phone,
      Number(prev.needs_follow_up) ? 1 : 0,
      str(prev.follow_up_at),
      str(prev.follow_up_date),
      str(prev.follow_up_sent_at),
      ts,
      lead.id
    );
    leadRestored = true;
  } else {
    db.prepare(`UPDATE leads SET phone = ?, updated_at = ? WHERE id = ?`).run(phones[0] ?? stored.phone, ts, lead.id);
  }
  addEvent(lead.id, "bad_phone_restored", userId, `Restored phone number: ${stored.phone}`);
  bumpSyncRevision();
  emit({ type: "lead.updated", leadId: lead.id });
  return { lead: toPublicLead(getLead(lead.id)!, userId, { full: true }), restoredPhone: stored.phone, leadRestored, stage };
}

export function inboxCounts(): { angi: number; uploaded: number; website: number; thumbtack: number; total: number } {
  const thumbtack = db
    .prepare(`SELECT COUNT(*) AS n FROM leads WHERE stage = 'unclaimed' AND ${THUMBTACK_WHERE}`)
    .get() as { n: number };
  const uploaded = db
    .prepare(`SELECT COUNT(*) AS n FROM leads WHERE stage = 'unclaimed' AND ${UPLOADED_WHERE}`)
    .get() as { n: number };
  const website = db
    .prepare(`SELECT COUNT(*) AS n FROM leads WHERE stage = 'unclaimed' AND ${WEBSITE_WHERE}`)
    .get() as { n: number };
  const total = db.prepare("SELECT COUNT(*) AS n FROM leads WHERE stage = 'unclaimed'").get() as { n: number };
  return { uploaded: uploaded.n, website: website.n, thumbtack: thumbtack.n, total: total.n, angi: total.n - uploaded.n - website.n - thumbtack.n };
}

export function inboxCount(): number {
  return inboxCounts().total;
}
