import * as cheerio from "cheerio";

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

const DIRECT_EMAIL_KEYS = new Set([
  "email",
  "emailaddress",
  "contactemail",
  "consumeremail",
  "consumeremailaddress",
  "customeremail",
  "homeowneremail",
  "primaryemail",
  "leademail",
  "clientemail",
]);

const RELAY_EMAIL_KEYS = new Set(["maskedemail", "relayemail", "proxyemail"]);

const EXTRA_EMAIL_KEYS = new Set(["alternateemail", "secondaryemail", "emails"]);

const IGNORED_EMAIL_KEYS = new Set([
  "spemail",
  "proemail",
  "businessemail",
  "companyemail",
  "accountemail",
  "angiemail",
  "officeemail",
  "loginemail",
  "notificationemail",
]);

const NOTICE_KEYS = new Set([
  "emailbody",
  "messagebody",
  "htmlbody",
  "notificationbody",
  "rawemailbody",
  "emailtext",
  "emailhtml",
  "notificationtext",
]);

type Candidate = { email: string; score: number };

function normKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function businessEmails(): Set<string> {
  const emails = new Set<string>(["apexdraftingllc@gmail.com"]);
  const configured = process.env.ANGI_EMAIL?.trim().toLowerCase();
  if (configured) emails.add(configured);
  return emails;
}

export function cleanEmail(value: string): string | null {
  let text = value.trim();
  if (/^mailto:/i.test(text)) {
    text = text.replace(/^mailto:/i, "").split("?")[0] || "";
    try {
      text = decodeURIComponent(text);
    } catch {
      // keep the raw token
    }
  }
  const match = text.match(EMAIL_PATTERN);
  if (!match) return null;
  const email = match[0].replace(/[>,.);]+$/, "");
  if (!EMAIL_PATTERN.test(email)) return null;
  if (email.length > 254) return null;
  return email;
}

export function isUsableCustomerEmail(email: string): boolean {
  const lower = email.toLowerCase();
  if (businessEmails().has(lower)) return false;
  const local = lower.split("@")[0] || "";
  if (/^(no-?reply|donotreply|notifications?|support|mailer-daemon|crmintegrations)$/.test(local)) return false;
  return true;
}

export function isAngiRelayEmail(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  return (
    domain === "angi.com" ||
    domain.endsWith(".angi.com") ||
    domain === "homeadvisor.com" ||
    domain.endsWith(".homeadvisor.com") ||
    domain === "angieslist.com" ||
    domain.endsWith(".angieslist.com") ||
    domain.includes("relay")
  );
}

function scoreForKey(norm: string): number {
  if (IGNORED_EMAIL_KEYS.has(norm)) return 0;
  if (norm.includes("marketing") || norm.includes("billing") || norm.includes("invoice")) return 0;
  if (DIRECT_EMAIL_KEYS.has(norm)) return 50;
  if (RELAY_EMAIL_KEYS.has(norm)) return 40;
  if (EXTRA_EMAIL_KEYS.has(norm)) return 30;
  if (norm.includes("email")) return 10;
  return 0;
}

function consider(value: unknown, score: number, out: Candidate[], depth = 0): void {
  if (score <= 0 || depth > 4) return;
  if (typeof value === "string") {
    const email = cleanEmail(value);
    if (email && isUsableCustomerEmail(email)) out.push({ email, score });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) consider(item, score, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["address", "value", "email", "emailAddress"]) {
      if (key in record) consider(record[key], score, out, depth + 1);
    }
  }
}

function walkEmails(node: unknown, depth: number, out: Candidate[]): void {
  if (depth > 8 || node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkEmails(item, depth + 1, out);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const norm = normKey(key);
    const score = scoreForKey(norm);
    if (score > 0) consider(value, score, out);
    else walkEmails(value, depth + 1, out);
  }
}

function walkInterviewEmails(node: unknown, depth: number, out: Candidate[]): void {
  if (depth > 8 || node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkInterviewEmails(item, depth + 1, out);
    return;
  }
  const record = node as Record<string, unknown>;
  for (const key of ["interview", "questions", "leadInterview"]) {
    const raw = record[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const question = String(row.question ?? row.prompt ?? row.q ?? "");
      const answer = String(row.answer ?? row.response ?? row.a ?? "");
      if (!/e-?mail/i.test(question)) continue;
      const email = cleanEmail(answer);
      if (email && isUsableCustomerEmail(email)) out.push({ email, score: 45 });
    }
  }
  for (const value of Object.values(record)) walkInterviewEmails(value, depth + 1, out);
}

export function captureCustomerEmail(input: unknown): string | null {
  const found: Candidate[] = [];
  walkEmails(input, 0, found);
  walkInterviewEmails(input, 0, found);
  found.sort((a, b) => b.score - a.score);
  return found[0]?.email ?? null;
}

function stripHtml(value: string): string {
  return value
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function captureAngiNotice(input: unknown): string | null {
  let best: string | null = null;
  const walk = (node: unknown, depth: number) => {
    if (depth > 6 || node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const norm = normKey(key);
      if (NOTICE_KEYS.has(norm) && typeof value === "string") {
        const clean = stripHtml(value);
        if (clean && clean.length > (best?.length ?? 0)) best = clean.slice(0, 4000);
      } else {
        walk(value, depth + 1);
      }
    }
  };
  walk(input, 0);
  return best;
}

export function rawJsonFor(value: unknown): string | null {
  try {
    const text = JSON.stringify(value);
    if (!text || text === "null" || text.length > 80_000) return null;
    return text;
  } catch {
    return null;
  }
}

export function extractEmailFromAngiHtml(html: string): string | null {
  const $ = cheerio.load(html);
  const chunks: string[] = [];
  $("div.email-address, .email-address, #customer-email, [data-testid='customer-email']").each((_, el) => {
    chunks.push($(el).text());
  });
  $(".customer-details-card a[href^='mailto:'], div.email-address a[href^='mailto:'], .email-address a[href^='mailto:']").each(
    (_, el) => {
      chunks.push($(el).attr("href") || "");
    }
  );
  for (const chunk of chunks) {
    const email = cleanEmail(chunk);
    if (email && isUsableCustomerEmail(email)) return email;
  }
  return null;
}

function firstRawString(raw: Record<string, unknown>, keys: string[]): string | null {
  const lookup = new Map<string, unknown>();
  for (const [key, value] of Object.entries(raw)) {
    lookup.set(normKey(key), value);
  }
  for (const key of keys) {
    const value = lookup.get(normKey(key));
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function isSyntheticAngiUrl(url: string, externalId: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "office.angi.com" && parsed.pathname === `/leads/${encodeURIComponent(externalId)}`;
  } catch {
    return false;
  }
}

export type AngiCaller = { callerId?: string | null; callerType?: string | null };

/** Angi Office JSON lead detail (what office.angi.com's lead page calls: getLeadById). Returns consumerInfo.consumerEmailAddress. */
export function angiGatewayDetailUrl(callerId: string, leadId: string): string {
  return `https://office.angi.com/gateway/lead/v2/angiLeads/${encodeURIComponent(callerId)}/leads/lead-board/leads/${encodeURIComponent(leadId)}?alwaysGetSuggestedAvailability=true`;
}

export function angiDetailUrls(
  lead: { externalId: string; angiUrl?: string | null; raw?: unknown },
  callerId?: string | null
): string[] {
  const id = encodeURIComponent(lead.externalId);
  const urls: string[] = [];
  const gateway = callerId?.trim() && /^\d+$/.test(lead.externalId) ? angiGatewayDetailUrl(callerId.trim(), lead.externalId) : null;
  if (gateway) urls.push(gateway);
  const raw =
    lead.raw && typeof lead.raw === "object" && !Array.isArray(lead.raw)
      ? (lead.raw as Record<string, unknown>)
      : {};
  const sp = firstRawString(raw, ["spEntityId", "spId", "serviceProviderId", "companyId", "spCompanyId"]);
  if (lead.angiUrl && lead.angiUrl.startsWith("http") && !isSyntheticAngiUrl(lead.angiUrl, lead.externalId)) {
    urls.push(lead.angiUrl);
  }
  if (sp) urls.push(`https://office.angi.com/app/h/${encodeURIComponent(sp)}/leads/${id}`);
  urls.push(`https://office.angi.com/app/leads/${id}`);
  return [...new Set(urls)].slice(0, gateway ? 3 : 2);
}

export async function lookupCustomerEmailFromDetail(
  lead: { externalId: string; angiUrl?: string | null; raw?: unknown },
  cookie: string,
  fetchImpl: typeof fetch = fetch,
  caller: AngiCaller = {}
): Promise<string | null> {
  if (!cookie.trim()) return null;
  const callerId = caller.callerId?.trim() || "";
  const headers: Record<string, string> = {
    cookie,
    accept: "application/json, text/html;q=0.9, */*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "user-agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    origin: "https://office.angi.com",
    referer: callerId ? `https://office.angi.com/app/h/${callerId}/leads/lead-board` : "https://office.angi.com/",
  };
  if (callerId) {
    headers["X-ANGI-CallerType"] = caller.callerType?.trim() || "ServiceProvider";
    headers["X-ANGI-CallerId"] = callerId;
  }
  for (const url of angiDetailUrls(lead, callerId)) {
    try {
      const res = await fetchImpl(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const text = await res.text();
      const trimmed = text.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          const email = captureCustomerEmail(JSON.parse(trimmed));
          if (email) return email;
        } catch {
          // fall through to HTML
        }
      }
      const fromHtml = extractEmailFromAngiHtml(text);
      if (fromHtml) return fromHtml;
    } catch {
      // try the next candidate
    }
  }
  return null;
}
