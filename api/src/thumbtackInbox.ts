/**
 * Thumbtack leads -> dialer ("Thumbtack" label in New Leads).
 *
 * Thumbtack's self-serve webhook (Apps > Manage webhooks) POSTs a NegotiationCreatedV4 event for every new lead:
 *   { eventType, description, webhookID, triggeredAt,
 *     data: { negotiationID, createdAt, status, leadPrice, chargeState,
 *             customer: { customerID, firstName, lastName, phone },
 *             business: { ... },
 *             request: { requestID, description, category: { name }, location: { address1, city, state, zipCode },
 *                        details: [ { question, answer } ], travelPreferences: [], attachments: [] } } }
 * No email is ever sent. Requests are not signed; auth is Basic auth or the X-Apex-Webhook-Key header
 * (THUMBTACK_WEBHOOK_SECRET). Thumbtack waits 5 seconds and retries on 5xx, so the route always answers 2xx.
 *
 *   source "thumbtack", external id "thumbtack-<negotiationID>", project details + ZIP in the lead notes
 *   dedupe: negotiationID (thumbtack_ingest + external id), then phone against every existing lead
 *   test leads (Thumbtack's "Test this webhook") are logged and kept out of the dialer
 *   every other event (messages, reviews, ...) is acknowledged and ignored
 * Field names are read defensively; an unknown shape is logged (keys only, never values or secrets).
 */
import { timingSafeEqual } from "node:crypto";
import { db, nowIso } from "./db.ts";
import { addLeadEvent, getLeadByExternalId, insertNormalizedLead } from "./leads.ts";
import { normalizePhone } from "./quo.ts";
import { findLeadByContact } from "./websiteInbox.ts";
import type { InterviewItem } from "./types.ts";

export const THUMBTACK_SOURCE = "thumbtack";

db.exec(`
CREATE TABLE IF NOT EXISTS thumbtack_ingest (
  negotiation_id TEXT PRIMARY KEY,
  lead_id TEXT,
  status TEXT NOT NULL,
  detail TEXT,
  name TEXT,
  phone TEXT,
  raw_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

// Reply-routine forward bookkeeping (added 2026-12-14): attempts, last attempt, last HTTP status / error, last success.
for (const [col, ddl] of [
  ["forward_attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["forward_last_attempt_at", "TEXT"],
  ["forward_last_status", "INTEGER"],
  ["forward_last_error", "TEXT"],
  ["forward_last_ok_at", "TEXT"],
] as const) {
  const cols = db.prepare("PRAGMA table_info(thumbtack_ingest)").all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec("ALTER TABLE thumbtack_ingest ADD COLUMN " + col + " " + ddl);
}

export type ThumbtackStatus = "created" | "duplicate" | "already_ingested" | "test" | "ignored" | "unknown_shape" | "error";
export type ThumbtackResult = { status: ThumbtackStatus; negotiationId?: string | null; leadId?: string | null; detail?: string; matchedBy?: string };

// ---------------------------------------------------------------- auth

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Basic auth (any username, password = secret) or the X-Apex-Webhook-Key header. */
export function thumbtackAuthOk(headers: { authorization?: string | null; key?: string | null }, secret = process.env.THUMBTACK_WEBHOOK_SECRET): boolean {
  const expected = (secret || "").trim();
  if (!expected) return false;
  const key = (headers.key || "").trim();
  if (key && same(key, expected)) return true;
  const auth = (headers.authorization || "").trim();
  const basic = /^Basic\s+(.+)$/i.exec(auth);
  if (basic) {
    let decoded = "";
    try {
      decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
    } catch {
      return false;
    }
    const idx = decoded.indexOf(":");
    const password = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    if (password && same(password, expected)) return true;
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer && same(bearer[1]!.trim(), expected)) return true;
  return false;
}

// ---------------------------------------------------------------- parsing

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => {
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
};
/** First non-empty string among several possible keys (case-insensitive), looking one level into nested objects when given a path. */
function pick(o: unknown, ...keys: string[]): string | null {
  if (!isObj(o)) return null;
  const lower = new Map(Object.keys(o).map((k) => [k.toLowerCase(), k]));
  for (const key of keys) {
    const real = lower.get(key.toLowerCase());
    if (real !== undefined) {
      const s = str(o[real]);
      if (s) return s;
    }
  }
  return null;
}
function child(o: unknown, ...keys: string[]): Obj | null {
  if (!isObj(o)) return null;
  const lower = new Map(Object.keys(o).map((k) => [k.toLowerCase(), k]));
  for (const key of keys) {
    const real = lower.get(key.toLowerCase());
    if (real !== undefined && isObj(o[real])) return o[real] as Obj;
  }
  return null;
}

export type ParsedThumbtack = {
  eventType: string | null;
  negotiationId: string | null;
  isLeadEvent: boolean;
  isTest: boolean;
  firstName: string | null;
  lastName: string | null;
  name: string;
  phone: string | null;
  rawPhone: string | null;
  category: string | null;
  description: string | null;
  details: InterviewItem[];
  city: string | null;
  state: string | null;
  zip: string | null;
  address1: string | null;
  leadPrice: string | null;
  status: string | null;
  chargeState: string | null;
  createdAt: string | null;
  travel: string[];
  attachments: number;
};

function usablePhone(raw: string | null): string | null {
  if (!raw) return null;
  return normalizePhone(raw) ? raw.trim() : null;
}

/**
 * Thumbtack's "Test this webhook" delivery (seen 2026-12-14) is an ordinary NegotiationCreatedV4 with no test flag.
 * It is sent from Thumbtack's canned business "Test Business for Webhooks", the customer first name is "Test",
 * and the sample attachment is test_request_attachment.jpg. Any one of those marks it as a test.
 */
function looksTest(env: Obj, data: Obj | null, negotiationId: string | null, first: string | null, last: string | null): boolean {
  for (const o of [env, data]) {
    if (!o) continue;
    for (const k of ["isTest", "test", "testLead", "isTestLead", "isTestData", "testData"]) {
      const v = (o as Obj)[k];
      if (v === true || (typeof v === "string" && v.toLowerCase() === "true")) return true;
    }
  }
  const header = child(env, "event");
  const eventType = pick(env, "eventType", "type") || (header ? pick(header, "eventType") : null) || "";
  if (/test/i.test(eventType)) return true;
  const business = data ? child(data, "business") : null;
  const businessName = business ? pick(business, "name") : null;
  if (businessName && /^test business\b/i.test(businessName.trim())) return true;
  if (first && /^test$/i.test(first.trim())) return true;
  const request = data ? child(data, "request") : null;
  const atts = request && Array.isArray((request as Obj).attachments) ? ((request as Obj).attachments as unknown[]) : [];
  if (atts.some((a) => isObj(a) && /^test_request_attachment/i.test(pick(a, "fileName", "filename") || ""))) return true;
  if (negotiationId && /^test/i.test(negotiationId)) return true;
  const desc = pick(env, "description") || (header ? pick(header, "description") : null) || "";
  if (/\btest (lead|data|event|webhook)\b/i.test(desc)) return true;
  if (first && last && /^test/i.test(first) && /^test/i.test(last)) return true;
  return false;
}

export function parseThumbtackEvent(body: unknown): ParsedThumbtack | null {
  if (!isObj(body)) return null;
  const env = body;
  const data = child(env, "data") || (pick(env, "negotiationID") ? env : null);
  const header = child(env, "event");
  const eventType = pick(env, "eventType", "type") || (header ? pick(header, "eventType", "type") : null);
  const negotiationId = data ? pick(data, "negotiationID", "negotiationId", "id") : null;
  const customer = data ? child(data, "customer") : null;
  const request = data ? child(data, "request") : null;
  const location = request ? child(request, "location") : null;
  const category = request ? child(request, "category") : null;
  const first = customer ? pick(customer, "firstName", "first_name") : null;
  const last = customer ? pick(customer, "lastName", "last_name") : null;
  const rawPhone = customer ? pick(customer, "phone", "phoneNumber") : null;
  const name = [first, last].filter(Boolean).join(" ") || (customer ? pick(customer, "name", "fullName") : null) || "";

  const details: InterviewItem[] = [];
  const rawDetails = request && isObj(request) ? (request as Obj).details : null;
  if (Array.isArray(rawDetails)) {
    for (const d of rawDetails) {
      if (!isObj(d)) continue;
      const q = pick(d, "question", "q", "title");
      const a = pick(d, "answer", "a", "value");
      if (q || a) details.push({ question: q || "Detail", answer: a || "" });
    }
  }
  const travelRaw = request ? (request as Obj).travelPreferences : null;
  const attachments = request && Array.isArray((request as Obj).attachments) ? ((request as Obj).attachments as unknown[]).length : 0;
  const isLeadEvent = eventType ? /^negotiationcreated/i.test(eventType) : Boolean(negotiationId && customer);
  return {
    eventType,
    negotiationId,
    isLeadEvent,
    isTest: looksTest(env, data, negotiationId, first, last),
    firstName: first,
    lastName: last,
    name,
    phone: usablePhone(rawPhone),
    rawPhone,
    category: category ? pick(category, "name", "categoryName") : request ? pick(request, "category", "categoryName") : null,
    description: request ? pick(request, "description", "details") : null,
    details,
    city: location ? pick(location, "city") : null,
    state: location ? pick(location, "state", "stateCode") : null,
    zip: location ? pick(location, "zipCode", "zip", "postalCode") : null,
    address1: location ? pick(location, "address1", "addressLine1", "street") : null,
    leadPrice: data ? pick(data, "leadPrice", "price") : null,
    status: data ? pick(data, "status") : null,
    chargeState: data ? pick(data, "chargeState") : null,
    createdAt: data ? pick(data, "createdAt") || pick(env, "triggeredAt") || (header ? pick(header, "triggeredAt") : null) : null,
    travel: Array.isArray(travelRaw) ? (travelRaw as unknown[]).map((t) => str(t)).filter((t): t is string => Boolean(t)) : [],
    attachments,
  };
}

/** The project notes shown on the lead: ZIP, category, request text, every Q&A, price. */
export function thumbtackNotes(p: ParsedThumbtack): string {
  const lines: string[] = [];
  lines.push("Thumbtack lead" + (p.category ? ": " + p.category : ""));
  const where = [p.address1, [p.city, p.state].filter(Boolean).join(", "), p.zip].filter(Boolean).join(" ");
  if (where) lines.push("Location: " + where);
  if (p.zip) lines.push("ZIP: " + p.zip);
  if (p.description) lines.push("Request: " + p.description);
  for (const d of p.details) lines.push("- " + d.question + (d.answer ? ": " + d.answer : ""));
  if (p.travel.length) lines.push("Travel: " + p.travel.join(", "));
  if (p.attachments) lines.push("Attachments on Thumbtack: " + p.attachments);
  const money = [p.leadPrice ? "lead price $" + p.leadPrice.replace(/^\$/, "") : null, p.status ? "status " + p.status : null, p.chargeState ? "charge " + p.chargeState : null].filter(Boolean).join(", ");
  if (money) lines.push("Thumbtack: " + money);
  if (p.negotiationId) lines.push("Negotiation ID: " + p.negotiationId);
  lines.push("No email from Thumbtack: reply to the customer in the Thumbtack app, or call.");
  return lines.join("\n");
}

function record(id: string, f: { lead_id?: string | null; status: string; detail?: string | null; name?: string | null; phone?: string | null; raw?: unknown }): void {
  const ts = nowIso();
  let raw: string | null = null;
  try {
    raw = f.raw === undefined ? null : JSON.stringify(f.raw).slice(0, 20000);
  } catch {
    raw = null;
  }
  db.prepare(
    `INSERT INTO thumbtack_ingest (negotiation_id, lead_id, status, detail, name, phone, raw_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(negotiation_id) DO UPDATE SET lead_id = excluded.lead_id, status = excluded.status, detail = excluded.detail, updated_at = excluded.updated_at`
  ).run(id, f.lead_id ?? null, f.status, f.detail ?? null, f.name ?? null, f.phone ?? null, raw, ts, ts);
}

function shapeOf(body: unknown): string {
  if (Array.isArray(body)) return "array(" + body.length + ")";
  if (!isObj(body)) return typeof body;
  const data = child(body, "data");
  return "keys=" + Object.keys(body).slice(0, 12).join(",") + (data ? " data.keys=" + Object.keys(data).slice(0, 14).join(",") : "");
}


// ---------------------------------------------------------------- reply-routine forward

export const THUMBTACK_REPLY_TIMEOUT_MS = 10_000;

/** Body sent to the Grok Bot reply routine. Never includes phone numbers. */
export function thumbtackReplyPayload(p: ParsedThumbtack): Record<string, unknown> {
  const desc = p.description ? p.description.trim() : "";
  const body: Record<string, unknown> = {
    source: "thumbtack",
    negotiationID: p.negotiationId,
    firstName: p.firstName || "",
    lastName: p.lastName || "",
    category: p.category || "",
    description: desc.length > 300 ? desc.slice(0, 299).trimEnd() + "\u2026" : desc,
  };
  if (p.city) body.city = p.city;
  if (p.zip) body.zip = p.zip;
  body.test = p.isTest;
  return body;
}


function recordForwardResult(id: string, status: number | null, error: string | null, ok: boolean): void {
  if (!id || id === "-") return;
  const ts = nowIso();
  try {
    db.prepare(
      `UPDATE thumbtack_ingest SET
         forward_attempts = COALESCE(forward_attempts, 0) + 1,
         forward_last_attempt_at = ?,
         forward_last_status = ?,
         forward_last_error = ?,
         forward_last_ok_at = CASE WHEN ? THEN ? ELSE forward_last_ok_at END
       WHERE negotiation_id = ?`,
    ).run(ts, status, error ? error.slice(0, 200) : null, ok ? 1 : 0, ts, id);
  } catch (err) {
    console.log("[thumbtack] could not record forward result " + id + ": " + (err instanceof Error ? err.message : String(err)).slice(0, 200));
  }
}

/**
 * POST to the reply routine (THUMBTACK_REPLY_ROUTINE_URL + Bearer THUMBTACK_REPLY_ROUTINE_SECRET).
 * Never throws; ~10s timeout; errors are logged. Skipped when either env var is missing.
 * Every attempt is recorded on the thumbtack_ingest row (attempts, last attempt, status/error, last success).
 * The webhook route does not await it; the sweep and the catch-up script do.
 */
export function forwardThumbtackToReplyRoutine(
  p: ParsedThumbtack,
  env: { url?: string; secret?: string } = { url: process.env.THUMBTACK_REPLY_ROUTINE_URL, secret: process.env.THUMBTACK_REPLY_ROUTINE_SECRET },
  fetchImpl: typeof fetch = fetch,
  reason = "new lead",
): Promise<{ attempted: boolean; ok: boolean; status: number | null; error: string | null }> | null {
  const url = (env.url || "").trim();
  const secret = (env.secret || "").trim();
  const id = p.negotiationId || "-";
  if (!url || !secret) {
    console.log("[thumbtack] reply routine not configured, not forwarding " + id);
    return null;
  }
  const started = Date.now();
  const run = (async () => {
    let status: number | null = null;
    let error: string | null = null;
    let ok = false;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json" },
        body: JSON.stringify(thumbtackReplyPayload(p)),
        signal: AbortSignal.timeout(THUMBTACK_REPLY_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      status = res.status;
      ok = res.ok;
      if (!ok) error = "HTTP " + res.status;
      console.log(
        "[thumbtack] reply routine forward " + id + (p.isTest ? " (test)" : "") + " [" + reason + "] -> HTTP " + res.status + " in " + (Date.now() - started) + "ms" + (res.ok ? "" : " (not ok)"),
      );
    } catch (err) {
      error = err instanceof Error ? err.name + ": " + err.message : String(err);
      console.log("[thumbtack] reply routine forward " + id + " [" + reason + "] failed: " + error.slice(0, 200));
    }
    recordForwardResult(id, status, error, ok);
    return { attempted: true, ok, status, error };
  })();
  return run;
}

// ---------------------------------------------------------------- reply-routine sweep

export const THUMBTACK_SWEEP_INTERVAL_MS = 10 * 60_000;
export const THUMBTACK_SWEEP_WINDOW_MS = 6 * 60 * 60_000;
export const THUMBTACK_SWEEP_RETRY_AFTER_MS = 10 * 60_000;
export const THUMBTACK_SWEEP_MAX_ATTEMPTS = 3;

export type SweepResult = { forwarded: string | null; ok?: boolean; status?: number | null; reason?: string };

/**
 * Re-forward at most ONE lead per sweep: the newest real (status "created", non-test) Thumbtack lead received in the
 * last 6 hours that has fewer than 3 recorded forward attempts and whose last successful forward (if any) is more than
 * 10 minutes ago. The routine skips a wake while another run is going and sweeps Thumbtack itself, so one repeated
 * forward every 10 minutes is enough and never floods it.
 */
export async function sweepThumbtackReplyForwards(
  opts: { now?: number; fetchImpl?: typeof fetch; env?: { url?: string; secret?: string } } = {},
): Promise<SweepResult> {
  const now = opts.now ?? Date.now();
  const since = new Date(now - THUMBTACK_SWEEP_WINDOW_MS).toISOString();
  const okBefore = new Date(now - THUMBTACK_SWEEP_RETRY_AFTER_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT t.negotiation_id, t.lead_id, l.raw_json
         FROM thumbtack_ingest t JOIN leads l ON l.id = t.lead_id
        WHERE t.status = 'created'
          AND t.created_at >= ?
          AND COALESCE(t.forward_attempts, 0) < ?
          AND (t.forward_last_ok_at IS NULL OR t.forward_last_ok_at <= ?)
        ORDER BY t.created_at DESC`,
    )
    .all(since, THUMBTACK_SWEEP_MAX_ATTEMPTS, okBefore) as { negotiation_id: string; lead_id: string; raw_json: string | null }[];
  for (const row of rows) {
    let p: ParsedThumbtack | null = null;
    try {
      const stored = JSON.parse(row.raw_json || "null") as Record<string, unknown> | null;
      p = parseThumbtackEvent(stored && typeof stored === "object" && "thumbtack" in stored ? stored.thumbtack : stored);
    } catch {
      p = null;
    }
    if (!p || p.isTest) continue;
    if (!p.negotiationId) p.negotiationId = row.negotiation_id;
    const res = forwardThumbtackToReplyRoutine(p, opts.env, opts.fetchImpl ?? fetch, "sweep");
    if (!res) return { forwarded: null, reason: "not configured" };
    const r = await res;
    return { forwarded: row.negotiation_id, ok: r.ok, status: r.status };
  }
  return { forwarded: null, reason: "nothing to forward" };
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;
let sweepRunning = false;

/** Start the 10-minute sweep (first run 10 minutes after boot). No-op when the routine env vars are missing. */
export function startThumbtackReplySweep(): void {
  if (sweepTimer) return;
  if (!process.env.THUMBTACK_REPLY_ROUTINE_URL?.trim() || !process.env.THUMBTACK_REPLY_ROUTINE_SECRET?.trim()) {
    console.log("[thumbtack] reply sweep not started: reply routine not configured");
    return;
  }
  sweepTimer = setInterval(() => {
    if (sweepRunning) return;
    sweepRunning = true;
    sweepThumbtackReplyForwards()
      .then((r) => {
        if (r.forwarded) console.log("[thumbtack] sweep re-forwarded " + r.forwarded + " -> " + (r.status ?? r.reason ?? ""));
      })
      .catch((err) => console.log("[thumbtack] sweep error: " + (err instanceof Error ? err.message : String(err)).slice(0, 200)))
      .finally(() => {
        sweepRunning = false;
      });
  }, THUMBTACK_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  console.log("[thumbtack] reply sweep started: every 10 min, newest eligible lead, max 3 attempts, 6 h window");
}

// ---------------------------------------------------------------- ingest

/** Handle one webhook body (an event object). Never throws; the route answers 2xx for every result. */
export function ingestThumbtackEvent(body: unknown, via = "webhook"): ThumbtackResult {
  try {
    const p = parseThumbtackEvent(body);
    if (!p) {
      console.log("[thumbtack] unknown shape (not an object): " + shapeOf(body));
      return { status: "unknown_shape", detail: "body is not a JSON object" };
    }
    if (!p.isLeadEvent) {
      console.log("[thumbtack] ignored event " + (p.eventType || "(no eventType)"));
      return { status: "ignored", detail: p.eventType || "no eventType" };
    }
    if (!p.negotiationId) {
      console.log("[thumbtack] lead event without a negotiation ID: " + shapeOf(body));
      return { status: "unknown_shape", detail: "no data.negotiationID" };
    }
    const id = p.negotiationId;
    const prior = db.prepare("SELECT lead_id, status FROM thumbtack_ingest WHERE negotiation_id = ?").get(id) as { lead_id: string | null; status: string } | undefined;
    if (prior && prior.status !== "error") {
      return { status: "already_ingested", negotiationId: id, leadId: prior.lead_id, detail: prior.status };
    }
    if (p.isTest) {
      console.log("[thumbtack] test event " + id + " logged, not added to the dialer");
      record(id, { status: "test", detail: "Thumbtack test lead", name: p.name, phone: p.rawPhone, raw: body });
      void forwardThumbtackToReplyRoutine(p);
      return { status: "test", negotiationId: id, detail: "test lead, not added" };
    }
    if (!p.name && !p.rawPhone) {
      console.log("[thumbtack] lead event with no customer name or phone: " + shapeOf(body));
      record(id, { status: "unknown_shape", detail: "no customer name or phone", raw: body });
      return { status: "unknown_shape", negotiationId: id, detail: "no customer name or phone" };
    }

    const externalId = "thumbtack-" + id.replace(/[^A-Za-z0-9:._-]/g, "");
    const notes = thumbtackNotes(p);
    const sameId = getLeadByExternalId(externalId);
    const match = sameId ? { row: sameId, matchedBy: "negotiation_id" } : findLeadByContact(p.phone, null);
    if (match) {
      addLeadEvent(match.row.id, "thumbtack_lead", null, "Came in again from Thumbtack (matched by " + match.matchedBy + ")\n" + notes);
      record(id, { lead_id: match.row.id, status: "duplicate", detail: "matched by " + match.matchedBy, name: p.name, phone: p.rawPhone });
      return { status: "duplicate", negotiationId: id, leadId: match.row.id, matchedBy: match.matchedBy };
    }

    const { lead } = insertNormalizedLead({
      externalId,
      customerName: p.name || "Thumbtack lead",
      phone: p.phone,
      phones: p.phone ? [p.phone] : [],
      email: null,
      addressLine1: p.address1,
      city: p.city,
      state: p.state,
      zip: p.zip,
      service: p.category,
      description: notes,
      interview: p.details.length ? p.details : null,
      rawJson: JSON.stringify({ thumbtack: body, via }).slice(0, 60000),
      source: THUMBTACK_SOURCE,
      createdAt: p.createdAt && !Number.isNaN(Date.parse(p.createdAt)) ? new Date(p.createdAt).toISOString() : null,
    });
    addLeadEvent(lead.id, "note", null, notes);
    if (!p.phone) {
      addLeadEvent(lead.id, "no_phone", null, "No usable phone number from Thumbtack" + (p.rawPhone ? ' ("' + p.rawPhone + '")' : "") + ". The dialer will not call this lead.");
    }
    record(id, { lead_id: lead.id, status: "created", detail: p.phone ? null : "no_phone", name: p.name, phone: p.rawPhone });
    console.log("[thumbtack] lead created " + id + " zip=" + (p.zip || "-"));
    void forwardThumbtackToReplyRoutine(p);
    return { status: "created", negotiationId: id, leadId: lead.id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log("[thumbtack] ingest error: " + msg.slice(0, 200));
    return { status: "error", detail: msg.slice(0, 200) };
  }
}

export function thumbtackIngestStatus() {
  const rows = db.prepare("SELECT status AS k, COUNT(*) AS n FROM thumbtack_ingest GROUP BY status").all() as { k: string; n: number }[];
  return {
    secretConfigured: Boolean(process.env.THUMBTACK_WEBHOOK_SECRET?.trim()),
    byStatus: Object.fromEntries(rows.map((r) => [r.k, Number(r.n)])),
  };
}
