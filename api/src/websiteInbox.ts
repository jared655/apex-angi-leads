/**
 * Website leads -> dialer ("New Leads by Website").
 *
 * The website contact form emails each lead from xtoxicarbonx@gmail.com with the subject
 * "New Apex Drafting lead: ...". This module turns one of those emails into a dialer lead:
 *
 *   source       "website", external id "website-<Lead ID>"
 *   inbox        New Leads by Website (claim one at a time, like New Leads by Angi)
 *   dedupe       by Lead ID, then by phone (any number on any lead) and email against every existing lead
 *   no phone     still recorded, flagged with a "no phone" event; it can never be dialed (no e164)
 *   spam         the rule-based website spam filter (leadParser.classifyLead) keeps junk out of the dialer
 *
 * Two feeds call ingestWebsiteLeadEmail:
 *   1. the in-app IMAP job (automation/websiteLeads.ts), once GMAIL_JARED_APP_PASSWORD works
 *   2. POST /webhooks/website-lead with x-api-key = WEBSITE_LEAD_INGEST_KEY (fed by a Grok routine)
 * Both are idempotent: the same email can be sent any number of times.
 */
import { createHash } from "node:crypto";
import { db, nowIso } from "./db.ts";
import { addLeadEvent, getLead, getLeadByExternalId, insertNormalizedLead, setLeadEmailIfMissing } from "./leads.ts";
import { phoneKey } from "./phones.ts";
import { normalizePhone } from "./quo.ts";
import { classifyLead, parseLeadBody, type ParsedLead } from "./automation/leadParser.ts";
import type { LeadRow } from "./types.ts";

export const WEBSITE_LEAD_SENDER = "xtoxicarbonx@gmail.com";
export const WEBSITE_LEAD_SUBJECT_PREFIX = "new apex drafting lead";
export const WEBSITE_SOURCE = "website";

db.exec(`
CREATE TABLE IF NOT EXISTS website_dialer_ingest (
  lead_key TEXT PRIMARY KEY,
  lead_id TEXT,
  status TEXT NOT NULL,
  detail TEXT,
  name TEXT,
  email TEXT,
  phone TEXT,
  via TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

/** WEBSITE_LEADS_DIALER = on (default) | off. Off stops both feeds from adding dialer leads. */
export function websiteDialerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.WEBSITE_LEADS_DIALER ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false" || v === "no");
}

export type WebsiteEmailInput = {
  text: string;
  subject?: string | null;
  from?: string | null;
  messageKey?: string | null;
  receivedAt?: string | null;
  via?: string;
};

export type WebsiteIngestStatus = "created" | "duplicate" | "already_ingested" | "skipped_spam" | "not_a_lead";

export type WebsiteIngestResult = {
  status: WebsiteIngestStatus;
  leadKey: string | null;
  leadId: string | null;
  name: string | null;
  noPhone: boolean;
  matchedBy?: "lead_id" | "phone" | "email";
  reasons?: string[];
  detail?: string;
};

// ---------------------------------------------------------------- location

const STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL",
  indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT",
  nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA",
  "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT",
  vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};
const CODES = new Set(Object.values(STATES));

function stateOf(token: string): string | null {
  const t = token.trim().replace(/\.$/, "");
  if (!t) return null;
  if (/^[A-Za-z]{2}$/.test(t) && CODES.has(t.toUpperCase())) return t.toUpperCase();
  return STATES[t.toLowerCase()] ?? null;
}

export type ParsedLocation = { addressLine1: string | null; city: string | null; state: string | null; zip: string | null };

/** Best-effort split of the form's free-text "Project location" (e.g. "5111 Maufrais Ln, Austin, TX 78744"). */
export function parseLocation(raw: string | null | undefined): ParsedLocation {
  const out: ParsedLocation = { addressLine1: null, city: null, state: null, zip: null };
  let text = String(raw ?? "").replace(/\s+/g, " ").trim().replace(/,?\s*(USA|United States)$/i, "");
  if (!text) return out;
  const zip = /\b(\d{5})(?:-\d{4})?\s*$/.exec(text);
  if (zip) {
    out.zip = zip[1]!;
    text = text.slice(0, zip.index).trim().replace(/,$/, "").trim();
  }
  const parts = text.split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return out;
  // State: last part, or the last word(s) of the last part ("Austin TX", "Panama City Florida").
  let last = parts[parts.length - 1]!;
  let st = stateOf(last);
  if (st) {
    parts.pop();
  } else {
    const words = last.split(" ");
    for (const n of [2, 1]) {
      if (words.length > n) {
        const cand = stateOf(words.slice(-n).join(" "));
        if (cand) {
          st = cand;
          parts[parts.length - 1] = words.slice(0, -n).join(" ");
          break;
        }
      }
    }
  }
  out.state = st;
  if (parts.length >= 2) {
    out.city = parts[parts.length - 1] || null;
    out.addressLine1 = parts.slice(0, -1).join(", ") || null;
  } else if (parts.length === 1) {
    if (/^\d+\s/.test(parts[0]!)) out.addressLine1 = parts[0]!;
    else out.city = parts[0]!;
  }
  return out;
}

// ---------------------------------------------------------------- helpers

function bareAddress(from: string | null | undefined): string {
  const s = String(from ?? "").trim().toLowerCase();
  const m = /<([^>]+)>/.exec(s);
  return (m ? m[1]! : s).trim();
}

/** The form's notification email, as opposed to a reply, forward or other mail. */
export function looksLikeWebsiteLeadEmail(input: { subject?: string | null; from?: string | null }): boolean {
  if (input.from && bareAddress(input.from) !== WEBSITE_LEAD_SENDER) return false;
  if (input.subject && !input.subject.trim().toLowerCase().startsWith(WEBSITE_LEAD_SUBJECT_PREFIX)) return false;
  return true;
}

function usablePhone(raw: string | null): string | null {
  if (!raw) return null;
  return normalizePhone(raw) && phoneKey(raw) ? raw.trim() : null;
}

function description(lead: ParsedLead, loc: string | null, noPhone: boolean, rawPhone: string | null): string {
  const lines: string[] = ["Website form lead"];
  const add = (label: string, v: string | null | undefined) => {
    if (v && v.trim()) lines.push(`${label}: ${v.trim()}`);
  };
  add("Project type", lead.projectType);
  add("Project location", loc);
  add("Timeline", lead.timeline);
  add("Square footage", lead.squareFootage);
  if (lead.details) lines.push("", "Project details:", lead.details.trim(), "");
  add("Form", lead.formLocation);
  add("Source page", lead.sourcePage);
  add("Landing page", lead.landingPage);
  add("First touch", lead.firstTouch);
  add("Last touch", lead.lastTouch);
  add("Website Lead ID", lead.leadId);
  if (noPhone) {
    lines.push(rawPhone ? `NO USABLE PHONE (form said "${rawPhone}"). Email only, not dialable.` : "NO PHONE NUMBER on the form. Email only, not dialable.");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Existing lead with the same phone (any active or bad number) or email. */
export function findLeadByContact(phone: string | null, email: string | null): { row: LeadRow; matchedBy: "phone" | "email" } | null {
  const key = phoneKey(phone);
  if (key) {
    const stored = db.prepare(`SELECT lead_id FROM lead_phones WHERE phone_key = ? ORDER BY rowid ASC LIMIT 1`).get(key) as { lead_id: string } | undefined;
    if (stored) {
      const row = getLead(stored.lead_id);
      if (row) return { row, matchedBy: "phone" };
    }
    const rows = db.prepare(`SELECT id, phone FROM leads WHERE phone IS NOT NULL AND TRIM(phone) != ''`).all() as { id: string; phone: string }[];
    const hit = rows.find((r) => phoneKey(r.phone) === key);
    if (hit) return { row: getLead(hit.id)!, matchedBy: "phone" };
  }
  const em = (email || "").trim().toLowerCase();
  if (em) {
    const row = db.prepare(`SELECT * FROM leads WHERE lower(TRIM(email)) = ? ORDER BY created_at ASC LIMIT 1`).get(em) as LeadRow | undefined;
    if (row) return { row, matchedBy: "email" };
  }
  return null;
}

function record(key: string, fields: { lead_id: string | null; status: string; detail?: string | null; name?: string | null; email?: string | null; phone?: string | null; via?: string | null }): void {
  const ts = nowIso();
  db.prepare(
    `INSERT INTO website_dialer_ingest (lead_key, lead_id, status, detail, name, email, phone, via, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(lead_key) DO UPDATE SET lead_id = excluded.lead_id, status = excluded.status, detail = excluded.detail, updated_at = excluded.updated_at`
  ).run(key, fields.lead_id, fields.status, fields.detail ?? null, fields.name ?? null, fields.email ?? null, fields.phone ?? null, fields.via ?? null, ts, ts);
}

// ---------------------------------------------------------------- ingest

/** Add one website-form email to the dialer. Safe to call repeatedly with the same email. */
export function ingestWebsiteLeadEmail(input: WebsiteEmailInput): WebsiteIngestResult {
  const via = input.via || "unknown";
  if (!looksLikeWebsiteLeadEmail(input)) {
    return { status: "not_a_lead", leadKey: null, leadId: null, name: null, noPhone: false, detail: "not a website lead notification (sender or subject)" };
  }
  const lead = parseLeadBody(input.text || "");
  if (!lead.name && !lead.email && !lead.phone) {
    return { status: "not_a_lead", leadKey: null, leadId: null, name: null, noPhone: false, detail: "no name, email or phone in the body" };
  }
  const leadKey = lead.leadId || (input.messageKey ? `msg:${input.messageKey}` : `sha1:${createHash("sha1").update(input.text).digest("hex").slice(0, 20)}`);
  const phone = usablePhone(lead.phone);
  const noPhone = !phone;

  const prior = db.prepare(`SELECT lead_id, status FROM website_dialer_ingest WHERE lead_key = ?`).get(leadKey) as { lead_id: string | null; status: string } | undefined;
  if (prior) {
    return { status: "already_ingested", leadKey, leadId: prior.lead_id, name: lead.name, noPhone, detail: prior.status };
  }

  const cls = classifyLead(lead);
  if (cls.verdict === "spam") {
    record(leadKey, { lead_id: null, status: "skipped_spam", detail: cls.reasons.join(","), name: lead.name, email: lead.email, phone: lead.phone, via });
    return { status: "skipped_spam", leadKey, leadId: null, name: lead.name, noPhone, reasons: cls.reasons };
  }

  const externalId = `website-${leadKey.replace(/^msg:/, "m-").replace(/[^A-Za-z0-9:._-]/g, "")}`;
  const sameId = getLeadByExternalId(externalId);
  const match = sameId ? { row: sameId, matchedBy: "lead_id" as const } : findLeadByContact(phone, lead.email);
  if (match) {
    const row = match.row;
    if (lead.email && !row.email) setLeadEmailIfMissing(row.external_id, lead.email, "Customer email captured from the website form");
    const bits = [lead.projectType, lead.projectLocation, lead.details ? lead.details.slice(0, 160) : null].filter(Boolean).join(" · ");
    addLeadEvent(row.id, "website_form", null, `Submitted the website form again (matched by ${match.matchedBy})${bits ? `: ${bits}` : ""}`);
    record(leadKey, { lead_id: row.id, status: "duplicate", detail: `matched by ${match.matchedBy}`, name: lead.name, email: lead.email, phone: lead.phone, via });
    return { status: "duplicate", leadKey, leadId: row.id, name: lead.name, noPhone, matchedBy: match.matchedBy };
  }

  const loc = parseLocation(lead.projectLocation);
  // No state typed: fall back to a state service-area page they submitted from (/service-areas/florida/).
  if (!loc.state) {
    for (const page of [lead.sourcePage, lead.landingPage]) {
      const m = /\/service-areas\/([a-z-]+)\/?/i.exec(page || "");
      const st = m ? stateOf(m[1]!.replace(/-/g, " ")) : null;
      if (st) {
        loc.state = st;
        break;
      }
    }
  }
  const { lead: created } = insertNormalizedLead({
    externalId,
    customerName: lead.name || (lead.email ? lead.email.split("@")[0]! : "Website lead"),
    phone,
    phones: phone ? [phone] : [],
    email: lead.email,
    addressLine1: loc.addressLine1,
    city: loc.city,
    state: loc.state,
    zip: loc.zip,
    service: lead.projectType,
    description: description(lead, lead.projectLocation, noPhone, lead.phone),
    rawJson: JSON.stringify({ websiteLead: lead, receivedAt: input.receivedAt ?? null, messageKey: input.messageKey ?? null, via, canned: cls.canned }),
    source: WEBSITE_SOURCE,
    createdAt: input.receivedAt || null,
  });
  if (noPhone) {
    addLeadEvent(
      created.id,
      "no_phone",
      null,
      lead.phone ? `No usable phone number on the website form ("${lead.phone}"). Email only; the dialer will not call this lead.` : "No phone number on the website form. Email only; the dialer will not call this lead."
    );
  }
  if (cls.canned) addLeadEvent(created.id, "note", null, "Canned website message (\"please contact me by email\"). Often a bot; check before spending time.");
  record(leadKey, { lead_id: created.id, status: "created", detail: noPhone ? "no_phone" : null, name: lead.name, email: lead.email, phone: lead.phone, via });
  return { status: "created", leadKey, leadId: created.id, name: lead.name, noPhone };
}

/** Counts for /api/health. */
export function websiteIngestStatus() {
  const rows = db.prepare(`SELECT status AS k, COUNT(*) AS n FROM website_dialer_ingest GROUP BY status`).all() as { k: string; n: number }[];
  const last = db.prepare(`SELECT updated_at FROM website_dialer_ingest ORDER BY updated_at DESC LIMIT 1`).get() as { updated_at: string } | undefined;
  return {
    enabled: websiteDialerEnabled(),
    ingestKeyConfigured: Boolean(process.env.WEBSITE_LEAD_INGEST_KEY?.trim()),
    byStatus: Object.fromEntries(rows.map((r) => [r.k, Number(r.n)])),
    lastAt: last?.updated_at ?? null,
  };
}
