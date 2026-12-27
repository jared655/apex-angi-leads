/**
 * Read-only lead export for copying the dialer database.
 *
 * GET /api/export/leads
 * Auth: Authorization: Bearer <LEADS_EXPORT_KEY>
 * The key is not a user login and is accepted on this route only.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Context, Hono, Next } from "hono";
import { db } from "./db.ts";
import { ensureDialerTables } from "./dialerState.ts";
import { leadInbox } from "./leads.ts";
import { activePhones } from "./phones.ts";
import type { LeadRow } from "./types.ts";

const MIN_KEY_BYTES = 32;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

const exportHits = new Map<string, number[]>();

type ExportLeadRow = LeadRow & { deleted_at?: string | null };

export type ExportLead = {
  id: string;
  external_id: string | null;
  source: string | null;
  inbox: string | null;
  stage: string | null;
  customer_name: string | null;
  phones: string[];
  email: string | null;
  address_line1: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  service: string | null;
  description: string | null;
  claimed_by: string | null;
  claimed_by_name: string | null;
  claimed_by_email: string | null;
  claimed_at: string | null;
  needs_follow_up: boolean | null;
  follow_up_date: string | null;
  created_at: string | null;
  imported_at: string | null;
  updated_at: string | null;
  deleted_at: string | null;
  attempts: number;
  first_contacted_at: string | null;
  last_contacted_at: string | null;
  last_outcome: string | null;
};

function readBearer(header: string | undefined): string | null {
  if (!header) return null;
  const [type, token] = header.split(" ");
  if (type?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

/** Dynamic read so rotating Fly secrets takes effect on the next request. */
export function configuredExportKey(): string | null {
  const raw = process.env.LEADS_EXPORT_KEY;
  if (raw == null) return null;
  const key = raw.trim();
  if (!key) return null;
  if (Buffer.byteLength(key, "utf8") < MIN_KEY_BYTES) return null;
  return key;
}

export function exportKeyConfigured(): boolean {
  return configuredExportKey() !== null;
}

function hashesEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function bearerMatchesExportKey(header: string | undefined): boolean {
  const expected = configuredExportKey();
  if (!expected) return false;
  const provided = readBearer(header);
  if (!provided) return false;
  return hashesEqual(provided, expected);
}

function requestPath(c: Context): string {
  const path = c.req.path || "";
  return path.startsWith("/api/") ? path.slice(4) : path;
}

export function isLeadExportRequest(c: Context): boolean {
  return c.req.method === "GET" && requestPath(c) === "/export/leads";
}

/** The export key is not a login. Any other address that presents it answers 401. */
export async function rejectExportKeyElsewhere(c: Context, next: Next): Promise<Response | void> {
  if (bearerMatchesExportKey(c.req.header("authorization")) && !isLeadExportRequest(c)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
}

function utcIso(value: string | null | undefined): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return text;
  return new Date(ms).toISOString();
}

function blankToNull(value: string | null | undefined): string | null {
  if (value == null) return null;
  const text = String(value);
  return text.trim() ? text : null;
}

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, i: id }), "utf8").toString("base64url");
}

function decodeCursor(raw: string): { u: string; i: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { u?: unknown; i?: unknown };
    if (!parsed || typeof parsed.u !== "string" || typeof parsed.i !== "string") return null;
    if (!parsed.u.trim() || !parsed.i.trim()) return null;
    return { u: parsed.u, i: parsed.i };
  } catch {
    return null;
  }
}

function parseUpdatedSince(raw: string): string | null {
  const text = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(text)) return null;
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

function rateMax(): number {
  const n = Number(process.env.LEADS_EXPORT_RATE_MAX || 60);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 60;
}

function rateWindowMs(): number {
  const n = Number(process.env.LEADS_EXPORT_RATE_WINDOW_MS || 60_000);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
}

export function resetExportRateLimits(): void {
  exportHits.clear();
}

function clientIp(c: Context): string {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
}

function takeExportRateSlot(ip: string): { ok: true } | { ok: false; retryAfter: number } {
  const now = Date.now();
  const windowMs = rateWindowMs();
  const recent = (exportHits.get(ip) || []).filter((t) => now - t < windowMs);
  if (recent.length >= rateMax()) {
    exportHits.set(ip, recent);
    const oldest = recent[0] ?? now;
    const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { ok: false, retryAfter };
  }
  recent.push(now);
  exportHits.set(ip, recent);
  return { ok: true };
}

function attemptTotals(): Map<string, number> {
  ensureDialerTables();
  const rows = db
    .prepare("SELECT lead_id, SUM(count) AS n FROM dialer_attempts GROUP BY lead_id")
    .all() as Array<{ lead_id: string; n: number }>;
  const out = new Map<string, number>();
  for (const row of rows) out.set(row.lead_id, Number(row.n) || 0);
  return out;
}

function outcomeSummaries(): Map<string, { first: string | null; last: string | null; outcome: string | null }> {
  ensureDialerTables();
  const rows = db
    .prepare(
      `SELECT lead_id, ts, outcome
       FROM dialer_outcomes
       WHERE lead_id IS NOT NULL AND TRIM(lead_id) != ''
       ORDER BY ts ASC, id ASC`
    )
    .all() as Array<{ lead_id: string; ts: string; outcome: string }>;
  const out = new Map<string, { first: string | null; last: string | null; outcome: string | null }>();
  for (const row of rows) {
    const current = out.get(row.lead_id);
    if (!current) {
      out.set(row.lead_id, { first: row.ts, last: row.ts, outcome: row.outcome || null });
    } else {
      current.last = row.ts;
      current.outcome = row.outcome || current.outcome;
    }
  }
  return out;
}

function claimedUsers(): Map<string, { name: string | null; email: string | null }> {
  const rows = db.prepare("SELECT id, display_name, email FROM users").all() as Array<{
    id: string;
    display_name: string | null;
    email: string | null;
  }>;
  const out = new Map<string, { name: string | null; email: string | null }>();
  for (const row of rows) {
    out.set(row.id, { name: blankToNull(row.display_name), email: blankToNull(row.email) });
  }
  return out;
}

function toExportLead(
  row: ExportLeadRow,
  users: Map<string, { name: string | null; email: string | null }>,
  attempts: Map<string, number>,
  outcomes: Map<string, { first: string | null; last: string | null; outcome: string | null }>
): ExportLead {
  const claimed = row.claimed_by ? users.get(row.claimed_by) : undefined;
  const contacted = outcomes.get(row.id);
  return {
    id: row.id,
    external_id: blankToNull(row.external_id),
    source: blankToNull(row.source),
    inbox: leadInbox(row),
    stage: blankToNull(row.stage),
    customer_name: blankToNull(row.customer_name),
    phones: activePhones(row.id, row.phone),
    email: blankToNull(row.email),
    address_line1: blankToNull(row.address_line1),
    city: blankToNull(row.city),
    state: blankToNull(row.state),
    zip: blankToNull(row.zip),
    service: blankToNull(row.service),
    description: blankToNull(row.description),
    claimed_by: blankToNull(row.claimed_by),
    claimed_by_name: claimed?.name ?? null,
    claimed_by_email: claimed?.email ?? null,
    claimed_at: utcIso(row.claimed_at),
    needs_follow_up: row.needs_follow_up == null ? null : Boolean(row.needs_follow_up),
    follow_up_date: blankToNull(row.follow_up_date),
    created_at: utcIso(row.created_at),
    imported_at: utcIso(row.imported_at),
    updated_at: utcIso(row.updated_at),
    deleted_at: utcIso(row.deleted_at ?? null),
    attempts: attempts.get(row.id) ?? 0,
    first_contacted_at: utcIso(contacted?.first ?? null),
    last_contacted_at: utcIso(contacted?.last ?? null),
    last_outcome: blankToNull(contacted?.outcome ?? null),
  };
}

export function countUndeletedLeads(): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM leads WHERE deleted_at IS NULL").get() as { n: number };
  return Number(row.n) || 0;
}

export function listExportLeads(opts: {
  updatedSince?: string | null;
  limit: number;
  cursor?: { u: string; i: string } | null;
}): { leads: ExportLead[]; next_cursor: string | null } {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.updatedSince) {
    where.push("updated_at >= ?");
    params.push(opts.updatedSince);
  }
  if (opts.cursor) {
    where.push("(updated_at > ? OR (updated_at = ? AND id > ?))");
    params.push(opts.cursor.u, opts.cursor.u, opts.cursor.i);
  }
  const sql = `SELECT * FROM leads${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at ASC, id ASC LIMIT ?`;
  params.push(opts.limit + 1);
  const rows = db.prepare(sql).all(...params) as ExportLeadRow[];
  const page = rows.slice(0, opts.limit);
  const users = claimedUsers();
  const attempts = attemptTotals();
  const outcomes = outcomeSummaries();
  const leads = page.map((row) => toExportLead(row, users, attempts, outcomes));
  const last = page[page.length - 1];
  const next = rows.length > opts.limit && last ? encodeCursor(last.updated_at, last.id) : null;
  return { leads, next_cursor: next };
}

export function registerLeadExport(app: Hono): void {
  app.get("/export/leads", (c) => {
    if (!exportKeyConfigured()) return c.json({ error: "Not found" }, 404);

    if (!bearerMatchesExportKey(c.req.header("authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const limited = takeExportRateSlot(clientIp(c));
    if (!limited.ok) {
      c.header("Retry-After", String(limited.retryAfter));
      return c.json({ error: "Too many requests" }, 429);
    }

    const updatedSinceRaw = c.req.query("updated_since");
    let updatedSince: string | null = null;
    if (updatedSinceRaw !== undefined) {
      updatedSince = parseUpdatedSince(updatedSinceRaw);
      if (!updatedSince) return c.json({ error: "updated_since must be ISO 8601 UTC" }, 400);
    }

    const limitRaw = c.req.query("limit");
    let limit = DEFAULT_LIMIT;
    if (limitRaw !== undefined) {
      if (!/^[0-9]+$/.test(limitRaw)) return c.json({ error: "limit must be an integer from 1 to 200" }, 400);
      limit = Number(limitRaw);
      if (limit < 1 || limit > MAX_LIMIT) return c.json({ error: "limit must be an integer from 1 to 200" }, 400);
    }

    const cursorRaw = c.req.query("cursor");
    let cursor: { u: string; i: string } | null = null;
    if (cursorRaw !== undefined) {
      cursor = decodeCursor(cursorRaw);
      if (!cursor) return c.json({ error: "cursor is invalid" }, 400);
    }

    const page = listExportLeads({ updatedSince, limit, cursor });
    return c.json({
      leads: page.leads,
      next_cursor: page.next_cursor,
      total: countUndeletedLeads(),
    });
  });
}
