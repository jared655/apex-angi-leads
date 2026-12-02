/** Customer Pipeline (Notion) helpers for the in-app jobs: duplicate detection, row creation, lookup by email. */
import { phoneKey } from "./smsGuard.ts";
import type { ParsedLead } from "./leadParser.ts";

type Fetch = typeof fetch;
const NOTION_VERSION = "2025-09-03";

export type NotionCfg = { token: string; dataSourceId: string };

export function notionCfgFromEnv(env: NodeJS.ProcessEnv = process.env): NotionCfg | null {
  const token = env.NOTION_TOKEN?.trim();
  if (!token) return null;
  return { token, dataSourceId: env.NOTION_PIPELINE_DATA_SOURCE_ID || "d7ce6308-5da3-44f1-b26d-daf0e6e8e7d7" };
}

export type PipelineRow = {
  id: string;
  url: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  status: string | null;
};

async function call(f: Fetch, cfg: NotionCfg, path: string, method: string, body?: unknown): Promise<any> {
  const res = await f(`https://api.notion.com/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Notion ${method} ${path.split("?")[0]} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

function toRow(page: any): PipelineRow {
  const p = page?.properties ?? {};
  const name = (p["Customer Name"]?.title ?? []).map((t: any) => t?.plain_text ?? "").join("").trim();
  return {
    id: String(page.id),
    url: page.url ?? null,
    name,
    email: p.Email?.email ? String(p.Email.email).toLowerCase() : null,
    phone: p.Phone?.phone_number ?? null,
    status: p.Status?.select?.name ?? null,
  };
}

async function queryAll(f: Fetch, cfg: NotionCfg, filter: unknown, maxPages = 5): Promise<PipelineRow[]> {
  const rows: PipelineRow[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const data = await call(f, cfg, `/data_sources/${cfg.dataSourceId}/query`, "POST", {
      filter,
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    for (const page of data.results ?? []) rows.push(toRow(page));
    cursor = data.has_more ? data.next_cursor : undefined;
    if (!cursor) break;
  }
  return rows;
}

export async function findRowsByEmail(f: Fetch, cfg: NotionCfg, email: string): Promise<PipelineRow[]> {
  const e = email.trim().toLowerCase();
  const rows = await queryAll(f, cfg, { property: "Email", email: { equals: e } });
  return rows.filter((r) => r.email === e);
}

export async function findRowsByPhone(f: Fetch, cfg: NotionCfg, phone: string): Promise<PipelineRow[]> {
  const key = phoneKey(phone);
  if (key.length < 10) return [];
  const rows = await queryAll(f, cfg, { property: "Phone", phone_number: { contains: key.slice(-4) } });
  return rows.filter((r) => phoneKey(r.phone) === key);
}

export async function findRowsByName(f: Fetch, cfg: NotionCfg, name: string): Promise<PipelineRow[]> {
  const n = name.trim().toLowerCase().replace(/\s+/g, " ");
  if (!n) return [];
  const rows = await queryAll(f, cfg, { property: "Customer Name", title: { contains: name.trim() } });
  return rows.filter((r) => r.name.toLowerCase().replace(/\s+/g, " ") === n);
}

export type DuplicateDecision =
  | { kind: "new" }
  | { kind: "duplicate"; row: PipelineRow; via: "email" | "phone" | "email+phone" }
  | { kind: "ambiguous"; reason: string; rows: PipelineRow[] };

/** Dedupe by email, phone or name. Anything unclear is "ambiguous" so it gets flagged, never silently skipped. */
export async function decideDuplicate(f: Fetch, cfg: NotionCfg, lead: Pick<ParsedLead, "name" | "email" | "phone">): Promise<DuplicateDecision> {
  const byEmail = lead.email ? await findRowsByEmail(f, cfg, lead.email) : [];
  const byPhone = lead.phone ? await findRowsByPhone(f, cfg, lead.phone) : [];
  const ids = (rows: PipelineRow[]) => new Set(rows.map((r) => r.id));
  if (byEmail.length || byPhone.length) {
    const eIds = ids(byEmail);
    const pIds = ids(byPhone);
    if (eIds.size > 1 || pIds.size > 1) return { kind: "ambiguous", reason: "multiple_rows_match_email_or_phone", rows: [...byEmail, ...byPhone] };
    if (eIds.size === 1 && pIds.size === 1 && [...eIds][0] !== [...pIds][0]) {
      return { kind: "ambiguous", reason: "email_and_phone_match_different_rows", rows: [...byEmail, ...byPhone] };
    }
    if (eIds.size === 1 && pIds.size === 1) return { kind: "duplicate", row: byEmail[0]!, via: "email+phone" };
    return eIds.size === 1 ? { kind: "duplicate", row: byEmail[0]!, via: "email" } : { kind: "duplicate", row: byPhone[0]!, via: "phone" };
  }
  const byName = lead.name ? await findRowsByName(f, cfg, lead.name) : [];
  if (byName.length) return { kind: "ambiguous", reason: "same_name_different_email_and_phone", rows: byName };
  return { kind: "new" };
}

function denverDateOf(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  return parts; // YYYY-MM-DD
}

function phoneForNotion(phone: string | null): string | null {
  if (!phone) return null;
  const key = phoneKey(phone);
  return key.length === 10 ? `+1${key}` : phone.trim();
}

function rt(text: string) {
  return [{ type: "text", text: { content: text.slice(0, 1900) } }];
}

export function buildWebsiteRowProperties(lead: ParsedLead, receivedAt: Date): Record<string, unknown> {
  const notes = [
    `Website form lead${lead.leadId ? ` (Lead ID ${lead.leadId})` : ""}.`,
    lead.projectType ? `Project type: ${lead.projectType}` : null,
    lead.projectLocation ? `Project location: ${lead.projectLocation}` : null,
    lead.timeline ? `Timeline: ${lead.timeline}` : null,
    lead.squareFootage ? `Square footage: ${lead.squareFootage}` : null,
    lead.formLocation ? `Form location: ${lead.formLocation}` : null,
    lead.sourcePage ? `Source page: ${lead.sourcePage}` : null,
    lead.details ? `Project details: ${lead.details}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const props: Record<string, unknown> = {
    "Customer Name": { title: rt(lead.name || "Website lead") },
    "Lead Source": { select: { name: "Website" } },
    Status: { select: { name: "New Lead" } },
    "Lead Date": { date: { start: denverDateOf(receivedAt) } },
    Notes: { rich_text: rt(notes) },
  };
  if (lead.email) props.Email = { email: lead.email };
  const phone = phoneForNotion(lead.phone);
  if (phone) props.Phone = { phone_number: phone };
  if (lead.projectLocation) props["Project Address"] = { rich_text: rt(lead.projectLocation) };
  return props;
}

export async function createWebsiteRow(f: Fetch, cfg: NotionCfg, lead: ParsedLead, receivedAt: Date): Promise<PipelineRow> {
  const page = await call(f, cfg, "/pages", "POST", {
    parent: { type: "data_source_id", data_source_id: cfg.dataSourceId },
    properties: buildWebsiteRowProperties(lead, receivedAt),
  });
  return toRow(page);
}
