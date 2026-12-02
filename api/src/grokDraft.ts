import { addLeadEvent, extractCallId, getLead, toPublicLead } from "./leads.ts";
import { normalizePhone } from "./quo.ts";
import type { LeadPublic, LeadRow } from "./types.ts";

export type GrokDraftKind = "proposal" | "invoice";

export type GrokDraftUser = {
  id: string;
  email: string;
  displayName: string;
};

export type GrokDraftResult =
  | { ok: true; message: string; lead: LeadPublic }
  | { ok: false; status: number; error: string };

const WEBHOOKS: Record<GrokDraftKind, { urlEnv: string; authEnv: string }> = {
  proposal: {
    urlEnv: "GROK_PROPOSAL_WEBHOOK_URL",
    authEnv: "GROK_PROPOSAL_WEBHOOK_AUTH",
  },
  invoice: {
    urlEnv: "GROK_INVOICE_WEBHOOK_URL",
    authEnv: "GROK_INVOICE_WEBHOOK_AUTH",
  },
};

export function grokDraftMessage(kind: GrokDraftKind): string {
  return kind === "proposal" ? "Asked Grok Bot to draft a proposal" : "Asked Grok Bot to draft an invoice";
}

function joinAddress(row: LeadRow): string | null {
  const cityState = [row.city, row.state].filter(Boolean).join(", ");
  const parts = [row.address_line1, cityState, row.zip].map((part) => part?.trim()).filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

function parseInterview(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function buildGrokDraftPayload(row: LeadRow, kind: GrokDraftKind, user: GrokDraftUser) {
  const phone = row.phone?.trim() || null;
  const callId = extractCallId(row.raw_json);
  return {
    kind,
    leadId: row.id,
    externalId: row.external_id,
    jobId: row.external_id,
    customerName: row.customer_name,
    name: row.customer_name,
    phone,
    phoneE164: normalizePhone(phone),
    email: row.email?.trim() || null,
    address: joinAddress(row),
    addressLine1: row.address_line1,
    city: row.city,
    state: row.state,
    zip: row.zip,
    service: row.service,
    description: row.description,
    angiNotice: row.angi_notice,
    interview: parseInterview(row.interview_json),
    angiUrl: row.angi_url,
    source: row.source,
    stage: row.stage,
    callId,
    requestedBy: {
      id: user.id,
      name: user.displayName,
      email: user.email,
    },
  };
}

function webhookConfig(kind: GrokDraftKind): { url: string; auth: string } | { error: string } {
  const { urlEnv, authEnv } = WEBHOOKS[kind];
  const url = process.env[urlEnv]?.trim() || "";
  const auth = process.env[authEnv]?.trim() || "";
  if (!url) return { error: `${urlEnv} is not set on the server.` };
  if (!auth) return { error: `${authEnv} is not set on the server.` };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { error: `${urlEnv} is not a valid URL.` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { error: `${urlEnv} must be an http or https URL.` };
  }
  return { url, auth };
}

async function postGrokWebhook(
  kind: GrokDraftKind,
  payload: unknown,
  fetchImpl: typeof fetch
): Promise<{ ok: true } | { ok: false; status: 502 | 503; error: string }> {
  const config = webhookConfig(kind);
  if ("error" in config) return { ok: false, status: 503, error: config.error };
  const label = kind === "proposal" ? "proposal" : "invoice";
  try {
    const res = await fetchImpl(config.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: config.auth,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: 502,
        error: `Grok Bot could not draft a ${label} (webhook returned ${res.status}).`,
      };
    }
    return { ok: true };
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      status: 502,
      error: timedOut
        ? `Grok Bot did not respond in time while drafting a ${label}.`
        : `Could not reach the Grok Bot ${label} webhook.`,
    };
  }
}

/**
 * Ask Grok Bot to draft a proposal or invoice for one stored lead.
 * The webhook URL and Authorization value stay in server env; callers never supply them.
 */
export async function requestGrokDraft(
  leadId: string,
  user: GrokDraftUser,
  kind: GrokDraftKind,
  fetchImpl: typeof fetch = fetch
): Promise<GrokDraftResult> {
  const row = getLead(leadId);
  if (!row) return { ok: false, status: 404, error: "Lead not found" };
  if (row.claimed_by && row.claimed_by !== user.id) {
    return { ok: false, status: 403, error: "This lead is not in your pipeline" };
  }

  const payload = buildGrokDraftPayload(row, kind, user);
  if (!payload.phone && !payload.callId) {
    return {
      ok: false,
      status: 400,
      error: "A phone number is required so Grok Bot can match this client's call.",
    };
  }

  const posted = await postGrokWebhook(kind, payload, fetchImpl);
  if (!posted.ok) return { ok: false, status: posted.status, error: posted.error };

  const message = grokDraftMessage(kind);
  const eventType = kind === "proposal" ? "grok_proposal_requested" : "grok_invoice_requested";
  addLeadEvent(row.id, eventType, user.id, message);
  const latest = getLead(row.id);
  return {
    ok: true,
    message,
    lead: toPublicLead(latest ?? row, user.id),
  };
}
