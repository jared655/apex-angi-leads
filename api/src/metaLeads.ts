/**
 * Meta Instant Lead Form intake.
 *
 * GET  /api/webhooks/meta-leads  — Meta webhook verification (hub.challenge)
 * POST /api/webhooks/meta-leads  — leadgen notifications; fetch field_data from Graph API
 *
 * New Meta leads are always unclaimed (insertNormalizedLead) so any sales rep can claim them.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { db } from "./db.ts";
import { addLeadEvent, getLead, getLeadByExternalId, insertNormalizedLead } from "./leads.ts";
import { notifyNewLead } from "./push.ts";
import { normalizePhone } from "./quo.ts";
import type { InterviewItem, LeadRow, NormalizedLead } from "./types.ts";

const GRAPH_HOST = "https://graph.facebook.com";
const DEFAULT_GRAPH_VERSION = "v21.0";

export type MetaLeadgenValue = {
  leadgen_id?: string | number;
  page_id?: string | number;
  form_id?: string | number;
  ad_id?: string | number;
  adgroup_id?: string | number;
  created_time?: string | number;
};

export type MetaGraphLead = {
  id?: string;
  created_time?: string;
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string;
  is_organic?: boolean;
  platform?: string;
  field_data?: Array<{ name?: string; values?: unknown }>;
};

type GraphFetch = (url: string) => Promise<Response>;

let graphFetch: GraphFetch = (url) => fetch(url);

export function setMetaGraphFetch(next: GraphFetch | null): void {
  graphFetch = next ?? ((url) => fetch(url));
}

export function metaWebhookVerifyToken(): string {
  return (process.env.META_WEBHOOK_VERIFY_TOKEN || process.env.META_VERIFY_TOKEN || "").trim();
}

export function metaAppSecret(): string {
  return (process.env.META_APP_SECRET || "").trim();
}

export function metaPageAccessToken(): string {
  return (process.env.META_PAGE_ACCESS_TOKEN || "").trim();
}

export function metaGraphVersion(): string {
  const raw = (process.env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).trim();
  return raw.startsWith("v") ? raw : `v${raw}`;
}

export function metaLeadsStatus() {
  return {
    webhookPath: "/api/webhooks/meta-leads",
    verifyTokenConfigured: Boolean(metaWebhookVerifyToken()),
    appSecretConfigured: Boolean(metaAppSecret()),
    pageAccessTokenConfigured: Boolean(metaPageAccessToken()),
  };
}

export function verifyMetaHubChallenge(query: {
  mode?: string | null;
  token?: string | null;
  challenge?: string | null;
}): { ok: true; challenge: string } | { ok: false; status: 403 | 501; error: string } {
  const expected = metaWebhookVerifyToken();
  if (!expected) {
    return {
      ok: false,
      status: 501,
      error: "Set META_WEBHOOK_VERIFY_TOKEN to enable the Meta lead webhook.",
    };
  }
  if (query.mode !== "subscribe" || !query.challenge) {
    return { ok: false, status: 403, error: "Invalid Meta verification request" };
  }
  if ((query.token || "") !== expected) {
    return { ok: false, status: 403, error: "Invalid Meta verify token" };
  }
  return { ok: true, challenge: query.challenge };
}

export function verifyMetaSignature(rawBody: string, header: string | undefined, secret: string): boolean {
  if (!header || !secret) return false;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("sha256=")) return false;
  const provided = trimmed.slice("sha256=".length).trim();
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  try {
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(provided, "hex");
    if (a.length === 0 || a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function fieldKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function firstValue(values: unknown): string {
  if (Array.isArray(values)) {
    const first = values.find((item) => item != null && String(item).trim());
    return first == null ? "" : String(first).trim();
  }
  if (values == null) return "";
  return String(values).trim();
}

function pickField(
  fields: Array<{ name: string; value: string }>,
  predicates: Array<(key: string) => boolean>
): string {
  for (const pred of predicates) {
    const hit = fields.find((field) => pred(fieldKey(field.name)));
    if (hit?.value) return hit.value;
  }
  return "";
}

export function parseCityZip(raw: string): { city: string | null; state: string | null; zip: string | null } {
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return { city: null, state: null, zip: null };

  const zipMatch = text.match(/\b(\d{5})(?:-\d{4})?\b/);
  const zip = zipMatch ? zipMatch[1]! : null;
  let rest = zip ? text.replace(zipMatch![0], " ").replace(/[,\s]+$/g, "").replace(/^[,\s]+/g, "").trim() : text;
  rest = rest.replace(/[,\s]+$/g, "").trim();

  const stateMatch = rest.match(/,?\s+\b([A-Za-z]{2})\b$/);
  let state: string | null = null;
  if (stateMatch && rest.length > 2) {
    state = stateMatch[1]!.toUpperCase();
    rest = rest.slice(0, stateMatch.index).replace(/[,\s]+$/g, "").trim();
  }

  const city = rest.replace(/,+$/g, "").trim() || null;
  if (!city && zip && /^\d{5}$/.test(text)) return { city: null, state: null, zip };
  return { city, state, zip };
}

export function mapMetaLeadFields(
  graphLead: MetaGraphLead,
  webhookValue: MetaLeadgenValue = {}
): NormalizedLead {
  const leadgenId = String(graphLead.id || webhookValue.leadgen_id || "").trim();
  const rawFields = (graphLead.field_data || []).map((field) => ({
    name: String(field.name || "").trim() || "Question",
    value: firstValue(field.values),
  }));

  const fullName =
    pickField(rawFields, [
      (k) => k === "full name" || k === "full_name" || k === "name",
      (k) => k.includes("full name"),
    ]) ||
    [pickField(rawFields, [(k) => k === "first name" || k === "first_name"]), pickField(rawFields, [(k) => k === "last name" || k === "last_name"])]
      .filter(Boolean)
      .join(" ")
      .trim();

  const phone = pickField(rawFields, [
    (k) => k === "phone number" || k === "phone_number" || k === "phone",
    (k) => k.includes("phone"),
  ]);
  const email = pickField(rawFields, [(k) => k === "email" || k === "email address", (k) => k.includes("email")]);
  const cityZip = pickField(rawFields, [
    (k) => k.includes("city") && k.includes("zip"),
    (k) => k.includes("property city"),
    (k) => k === "city" || k.includes("zip"),
  ]);
  const projectType = pickField(rawFields, [
    (k) => k.includes("project type"),
    (k) => k === "project",
  ]);
  const timeline = pickField(rawFields, [(k) => k.includes("timeline")]);
  const scope = pickField(rawFields, [
    (k) => k.includes("scope") || k.includes("sq ft") || k.includes("square"),
  ]);
  const cityField = pickField(rawFields, [(k) => k === "city"]);
  const stateField = pickField(rawFields, [(k) => k === "state" || k === "province"]);
  const zipField = pickField(rawFields, [(k) => k === "zip" || k === "zip code" || k === "postal code" || k === "post code"]);

  const parsed = parseCityZip(cityZip);
  const interview: InterviewItem[] = rawFields
    .filter((field) => field.value)
    .map((field) => ({ question: field.name, answer: field.value }));

  const campaignBits = [
    graphLead.campaign_name ? `Campaign: ${graphLead.campaign_name}` : null,
    graphLead.adset_name ? `Ad set: ${graphLead.adset_name}` : null,
    graphLead.ad_name ? `Ad: ${graphLead.ad_name}` : null,
    graphLead.form_id || webhookValue.form_id ? `Form: ${graphLead.form_id || webhookValue.form_id}` : null,
    graphLead.platform ? `Platform: ${graphLead.platform}` : null,
  ].filter(Boolean);

  const noteLines = [
    "Meta Instant Lead Form",
    projectType ? `Project Type: ${projectType}` : null,
    cityZip ? `Property City & ZIP: ${cityZip}` : null,
    timeline ? `Target Timeline: ${timeline}` : null,
    scope ? `Brief Scope / Approx Sq Ft: ${scope}` : null,
    ...campaignBits,
  ].filter(Boolean);

  return {
    externalId: `meta-${leadgenId}`,
    customerName: fullName || "Meta lead",
    phone: phone || null,
    email: email || null,
    city: parsed.city || cityField || null,
    state: parsed.state || stateField || null,
    zip: parsed.zip || zipField || null,
    service: projectType || null,
    description: noteLines.join("\n"),
    interview,
    rawJson: JSON.stringify({ webhook: webhookValue, graph: graphLead }),
    source: "meta",
    createdAt: graphLead.created_time || (webhookValue.created_time ? String(webhookValue.created_time) : null),
  };
}

function last10(phone: string | null | undefined): string | null {
  const e164 = normalizePhone(phone);
  if (e164) return e164.replace(/\D/g, "").slice(-10);
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export function findLeadByPhoneOrEmail(phone: string | null | undefined, email: string | null | undefined): LeadRow | undefined {
  const wantPhone = last10(phone);
  const wantEmail = (email || "").trim().toLowerCase();
  if (!wantPhone && !wantEmail) return undefined;
  const rows = db.prepare("SELECT * FROM leads ORDER BY created_at DESC").all() as LeadRow[];
  return rows.find((row) => {
    if (wantEmail && (row.email || "").trim().toLowerCase() === wantEmail) return true;
    if (wantPhone && last10(row.phone) === wantPhone) return true;
    return false;
  });
}

export async function fetchMetaGraphLead(leadgenId: string): Promise<MetaGraphLead> {
  const token = metaPageAccessToken();
  if (!token) {
    throw Object.assign(new Error("Set META_PAGE_ACCESS_TOKEN to fetch Meta lead details."), { status: 501 });
  }
  const fields = [
    "created_time",
    "id",
    "ad_id",
    "ad_name",
    "adset_id",
    "adset_name",
    "campaign_id",
    "campaign_name",
    "form_id",
    "field_data",
    "is_organic",
    "platform",
  ].join(",");
  const url = `${GRAPH_HOST}/${metaGraphVersion()}/${encodeURIComponent(leadgenId)}?fields=${fields}&access_token=${encodeURIComponent(token)}`;
  const res = await graphFetch(url);
  const body = (await res.json().catch(() => null)) as (MetaGraphLead & { error?: { message?: string } }) | null;
  if (!res.ok || !body || body.error) {
    const detail = body?.error?.message || `Graph API HTTP ${res.status}`;
    throw Object.assign(new Error(`Could not fetch Meta lead ${leadgenId}: ${detail}`), { status: 502 });
  }
  return body;
}

export type MetaIngestResult = {
  leadgenId: string;
  created: boolean;
  duplicate: boolean;
  leadId: string | null;
  reason?: string;
};

export async function ingestMetaLeadgen(value: MetaLeadgenValue): Promise<MetaIngestResult> {
  const leadgenId = String(value.leadgen_id || "").trim();
  if (!leadgenId) {
    return { leadgenId: "", created: false, duplicate: false, leadId: null, reason: "missing_leadgen_id" };
  }

  const externalId = `meta-${leadgenId}`;
  const existingById = getLeadByExternalId(externalId);
  if (existingById) {
    return { leadgenId, created: false, duplicate: true, leadId: existingById.id, reason: "external_id" };
  }

  const graphLead = await fetchMetaGraphLead(leadgenId);
  const mapped = mapMetaLeadFields({ ...graphLead, id: graphLead.id || leadgenId }, value);

  const existingContact = findLeadByPhoneOrEmail(mapped.phone, mapped.email);
  if (existingContact) {
    addLeadEvent(
      existingContact.id,
      "repeat_contact",
      null,
      `Repeat Meta lead ${externalId} matched this contact; no new lead created.`
    );
    return { leadgenId, created: false, duplicate: true, leadId: existingContact.id, reason: "phone_or_email" };
  }

  const inserted = insertNormalizedLead(mapped);
  const row = getLead(inserted.lead.id);
  if (!row || row.stage !== "unclaimed" || row.claimed_by) {
    throw new Error("Meta lead was not saved as unclaimed");
  }
  if (inserted.created) void notifyNewLead(inserted.lead);
  return {
    leadgenId,
    created: inserted.created,
    duplicate: !inserted.created,
    leadId: inserted.lead.id,
    reason: inserted.created ? undefined : "external_id",
  };
}

function leadgenValuesFromPayload(body: unknown): MetaLeadgenValue[] {
  if (!body || typeof body !== "object") return [];
  const record = body as { object?: string; entry?: unknown };
  const entries = Array.isArray(record.entry) ? record.entry : [];
  const values: MetaLeadgenValue[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const changes = Array.isArray((entry as { changes?: unknown }).changes)
      ? ((entry as { changes: unknown[] }).changes)
      : [];
    for (const change of changes) {
      if (!change || typeof change !== "object") continue;
      const field = String((change as { field?: string }).field || "");
      if (field && field !== "leadgen") continue;
      const value = (change as { value?: MetaLeadgenValue }).value;
      if (value && typeof value === "object") values.push(value);
    }
  }
  return values;
}

export async function handleMetaLeadsPost(opts: {
  rawBody: string;
  signatureHeader?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const secret = metaAppSecret();
  if (secret && !verifyMetaSignature(opts.rawBody, opts.signatureHeader, secret)) {
    return { status: 401, body: { error: "Invalid Meta signature" } };
  }
  if (!metaPageAccessToken()) {
    return { status: 501, body: { error: "Set META_PAGE_ACCESS_TOKEN to fetch Meta lead details." } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(opts.rawBody || "null");
  } catch {
    return { status: 400, body: { error: "Invalid JSON" } };
  }

  const values = leadgenValuesFromPayload(parsed);
  if (!values.length) {
    return { status: 200, body: { ok: true, ignored: true, processed: 0 } };
  }

  const results: MetaIngestResult[] = [];
  try {
    for (const value of values) {
      results.push(await ingestMetaLeadgen(value));
    }
  } catch (err) {
    const status = typeof err === "object" && err && "status" in err ? Number((err as { status: number }).status) : 502;
    return {
      status: status === 501 ? 501 : 502,
      body: { error: err instanceof Error ? err.message : String(err) },
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      processed: results.length,
      created: results.filter((row) => row.created).length,
      duplicates: results.filter((row) => row.duplicate).length,
      results,
    },
  };
}

export function registerMetaLeadRoutes(app: Hono): void {
  app.get("/webhooks/meta-leads", (c) => {
    const result = verifyMetaHubChallenge({
      mode: c.req.query("hub.mode"),
      token: c.req.query("hub.verify_token"),
      challenge: c.req.query("hub.challenge"),
    });
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.text(result.challenge, 200);
  });

  app.post("/webhooks/meta-leads", async (c) => {
    const rawBody = await c.req.text();
    const result = await handleMetaLeadsPost({
      rawBody,
      signatureHeader: c.req.header("x-hub-signature-256"),
    });
    return c.json(result.body, result.status as 200);
  });
}
