/**
 * Shared "may we text this person?" guard used by the 9am follow-up job and the IC text job.
 *
 *  - hard blocklist (names + resolved phones): never text
 *  - inbound-STOP suppression table, fed by the Quo message.received webhook,
 *    a one-time seed from recent Quo history, and a live scan of the client's thread before IC sends
 *
 * Phones are keyed as 10-digit US numbers.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { db, getSetting, nowIso, setSetting } from "../db.ts";
import { HARD_BLOCKLIST_NAMES } from "./config.ts";
import { logEvent } from "./store.ts";
import { quoListConversations, quoListMessages, type QuoMessage } from "./quoApi.ts";

type Fetch = typeof fetch;

export const QUO_PHONE_NUMBER_ID = () => (process.env.QUO_PHONE_NUMBER_ID || "PNzFMgKCa1").trim();
const SEEDED_KEY = "sms_suppression_seeded_at";

export function phoneKey(raw: string | null | undefined): string {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d;
}

export function toE164(raw: string | null | undefined): string | null {
  const k = phoneKey(raw);
  return k.length === 10 ? `+1${k}` : null;
}

// ---------- STOP detection ----------

const STOP_EXACT = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "optout", "opt out", "remove", "remove me"]);
const STOP_PHRASE =
  /\b(stop (texting|messaging|contacting|sending)|please stop|stop it|unsubscribe|opt[- ]?out|do not (text|contact|message)|don'?t (text|contact|message)|remove me|take me off)\b/i;

export function isStopMessage(text: string | null | undefined): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  const norm = t.toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
  if (STOP_EXACT.has(norm)) return true;
  if (t.length <= 100 && STOP_PHRASE.test(t)) return true;
  if (t.length <= 40 && /\bstop\b/i.test(t)) return true;
  return false;
}

// ---------- suppression table ----------

export function addSuppression(phone: string, reason: string, source: string, detail?: string): boolean {
  const key = phoneKey(phone);
  if (key.length !== 10) return false;
  const r = db
    .prepare(`INSERT INTO sms_suppression (phone, reason, source, detail, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(phone) DO NOTHING`)
    .run(key, reason, source, detail ?? null, nowIso());
  return Number(r.changes) > 0;
}

export function suppressionFor(phone: string | null | undefined): { reason: string; source: string } | null {
  const key = phoneKey(phone);
  if (key.length !== 10) return null;
  const row = db.prepare(`SELECT reason, source FROM sms_suppression WHERE phone = ?`).get(key) as { reason: string; source: string } | undefined;
  return row ?? null;
}

export function suppressionCount(): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM sms_suppression`).get() as { n: number }).n);
}

// ---------- hard blocklist ----------

function normName(s: string | null | undefined): string {
  return String(s || "").toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
}

/** True when `candidate` is one of the never-text people (by name). */
export function isHardBlockedName(candidate: string | null | undefined, list: string[] = HARD_BLOCKLIST_NAMES): boolean {
  const c = normName(candidate);
  if (!c) return false;
  const tokens = c.split(" ");
  for (const entry of list) {
    const parts = normName(entry).split(" ");
    const last = parts[parts.length - 1]!;
    const first = parts[0]!;
    if (!tokens.includes(last)) continue;
    if (first.length === 1 ? tokens[0]!.startsWith(first) : tokens.includes(first)) return true;
  }
  return false;
}

/** Why a phone/name may not be texted by ANY automation, or null if clear (local tables only). */
export function blockReason(opts: { phone?: string | null; name?: string | null }): string | null {
  if (isHardBlockedName(opts.name)) return "hard_blocklist_name";
  const sup = suppressionFor(opts.phone);
  if (sup) return sup.reason === "hard_blocklist" ? "hard_blocklist_phone" : `suppressed_${sup.reason}`;
  return null;
}

/** Resolve blocklisted names to phones via the local leads table and (when configured) Notion. Idempotent. */
export async function resolveHardBlocklistPhones(opts: { notionToken?: string; dataSourceId: string; fetchImpl?: Fetch }): Promise<number> {
  let added = 0;
  const local = db.prepare(`SELECT customer_name, phone FROM leads WHERE phone IS NOT NULL AND phone <> ''`).all() as { customer_name: string; phone: string }[];
  for (const row of local) {
    if (isHardBlockedName(row.customer_name) && addSuppression(row.phone, "hard_blocklist", "blocklist", row.customer_name)) added++;
  }
  if (!opts.notionToken) return added;
  const f = opts.fetchImpl ?? fetch;
  for (const entry of HARD_BLOCKLIST_NAMES) {
    const last = entry.trim().split(/\s+/).pop()!;
    try {
      const res = await f(`https://api.notion.com/v1/data_sources/${opts.dataSourceId}/query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.notionToken}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
        body: JSON.stringify({ filter: { property: "Customer Name", title: { contains: last } }, page_size: 50 }),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { results?: any[] };
      for (const page of data.results ?? []) {
        const title = (page?.properties?.["Customer Name"]?.title ?? []).map((t: any) => t?.plain_text ?? "").join("");
        const phone = page?.properties?.Phone?.phone_number;
        if (phone && isHardBlockedName(title) && addSuppression(phone, "hard_blocklist", "blocklist", title)) added++;
      }
    } catch (err) {
      logEvent({ job: "smsguard", mode: "n/a", level: "error", event: "blocklist_resolve_failed", ref: entry, detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return added;
}

// ---------- Quo webhook ----------

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Verify a Quo webhook. Supports the current scheme (webhook-id / webhook-timestamp / webhook-signature,
 * `whsec_` key, seconds) and the legacy `openphone-signature: hmac;1;<ms>;<sig>` scheme. Fails closed.
 */
export function verifyQuoSignature(rawBody: string, headers: Record<string, string | undefined>, secret: string | undefined, nowMs = Date.now()): boolean {
  if (!secret) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const h = (n: string) => headers[n] ?? headers[n.toLowerCase()];
  const id = h("webhook-id");
  const ts = h("webhook-timestamp");
  const sigs = h("webhook-signature");
  if (id && ts && sigs) {
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum) || Math.abs(nowMs / 1000 - tsNum) > 300) return false;
    const expected = createHmac("sha256", key).update(`${id}.${ts}.${rawBody}`).digest("base64");
    return sigs.split(" ").some((entry) => {
      const [v, sig] = entry.trim().split(",");
      return v === "v1" && !!sig && safeEqual(sig, expected);
    });
  }
  const legacy = h("openphone-signature");
  if (legacy) {
    const parts = legacy.split(";");
    if (parts.length !== 4 || parts[0] !== "hmac") return false;
    const tsNum = Number(parts[2]);
    if (!Number.isFinite(tsNum) || Math.abs(nowMs - tsNum) > 300_000) return false;
    const expected = createHmac("sha256", key).update(`${parts[2]}.${rawBody}`).digest("base64");
    return safeEqual(parts[3]!, expected);
  }
  return false;
}

export type WebhookResult = { status: number; body: { ok: boolean; action?: string; error?: string } };

/** Handle a (raw) Quo webhook delivery. Adds inbound STOP-type senders to the suppression table. */
export function handleQuoWebhook(rawBody: string, headers: Record<string, string | undefined>, secret = process.env.QUO_WEBHOOK_SECRET): WebhookResult {
  if (!secret) return { status: 503, body: { ok: false, error: "QUO_WEBHOOK_SECRET is not configured" } };
  if (!verifyQuoSignature(rawBody, headers, secret)) return { status: 401, body: { ok: false, error: "bad signature" } };
  let evt: any;
  try {
    evt = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { ok: false, error: "bad json" } };
  }
  if (evt?.type !== "message.received") return { status: 200, body: { ok: true, action: "ignored_event" } };
  const obj = evt?.data?.object ?? evt?.data?.resource ?? evt?.data ?? {};
  const direction = String(obj.direction ?? "incoming").toLowerCase();
  if (direction !== "incoming" && direction !== "inbound") return { status: 200, body: { ok: true, action: "ignored_direction" } };
  const text = obj.text ?? obj.body ?? obj.content ?? "";
  // Current Quo payloads (2026-03-30) carry the sender in data.context.senderIdentifier, older ones in resource.from.
  const from = obj.from ?? evt?.data?.context?.senderIdentifier;
  if (!isStopMessage(text)) return { status: 200, body: { ok: true, action: "not_stop" } };
  const added = addSuppression(String(from || ""), "stop_keyword", "webhook", `message ${obj.id ?? ""}`.trim());
  logEvent({ job: "smsguard", mode: "n/a", level: "did", event: added ? "suppressed_from_webhook" : "suppression_already_present", ref: phoneKey(String(from || "")).slice(-4) });
  return { status: 200, body: { ok: true, action: added ? "suppressed" : "already_suppressed" } };
}

// ---------- seed + live scan ----------

export function suppressionSeeded(): boolean {
  return !!getSetting(SEEDED_KEY);
}

export function markSuppressionSeeded(): void {
  setSetting(SEEDED_KEY, nowIso());
}

/** One-time seed: scan recent Quo conversations for inbound STOP-type messages. Throws on API failure. */
export async function seedSuppressionFromQuoHistory(opts: { apiKey: string; fetchImpl?: Fetch; lookbackDays?: number; phoneNumberIds?: string[] }): Promise<{ scanned: number; added: number }> {
  const f = opts.fetchImpl ?? fetch;
  const days = opts.lookbackDays ?? 180;
  const after = new Date(Date.now() - days * 86_400_000).toISOString();
  const ids = opts.phoneNumberIds ?? (process.env.QUO_SEED_PHONE_NUMBER_IDS || QUO_PHONE_NUMBER_ID()).split(",").map((s) => s.trim()).filter(Boolean);
  let scanned = 0;
  let added = 0;
  for (const pn of ids) {
    const convos = await quoListConversations(f, opts.apiKey, pn, after);
    for (const c of convos) {
      for (const participant of c.participants) {
        const msgs = await quoListMessages(f, opts.apiKey, pn, participant, { maxPages: 2 });
        scanned++;
        const stop = msgs.find((m) => m.direction === "incoming" && isStopMessage(m.text));
        if (stop && addSuppression(participant, "stop_keyword", "seed", `message ${stop.id}`)) added++;
      }
    }
  }
  markSuppressionSeeded();
  logEvent({ job: "smsguard", mode: "n/a", level: "did", event: "seed_complete", detail: { scanned, added } });
  return { scanned, added };
}

let seeding: Promise<void> | null = null;
let lastBlocklistResolve = 0;

/** Make sure the suppression list is usable. Returns false when it could not be seeded (callers must NOT send). */
export async function ensureSuppressionReady(opts: { fetchImpl?: Fetch } = {}): Promise<boolean> {
  const notionToken = process.env.NOTION_TOKEN || undefined;
  const dataSourceId = process.env.NOTION_PIPELINE_DATA_SOURCE_ID || "d7ce6308-5da3-44f1-b26d-daf0e6e8e7d7";
  if (suppressionSeeded()) {
    // refresh blocklist phones at most every 6 hours (Notion rows can gain phones)
    if (Date.now() - lastBlocklistResolve > 6 * 3_600_000) {
      lastBlocklistResolve = Date.now();
      await resolveHardBlocklistPhones({ notionToken, dataSourceId, fetchImpl: opts.fetchImpl }).catch(() => 0);
    }
    return true;
  }
  const apiKey = process.env.QUO_API_KEY?.trim();
  if (!apiKey) return false;
  if (!seeding) {
    seeding = (async () => {
      try {
        await resolveHardBlocklistPhones({ notionToken, dataSourceId, fetchImpl: opts.fetchImpl });
        await seedSuppressionFromQuoHistory({ apiKey, fetchImpl: opts.fetchImpl });
      } catch (err) {
        logEvent({ job: "smsguard", mode: "n/a", level: "error", event: "seed_failed", detail: err instanceof Error ? err.message : String(err) });
      } finally {
        seeding = null;
      }
    })();
  }
  await seeding;
  return suppressionSeeded();
}

/**
 * Live look at one client's Quo thread (used right before an IC text).
 * Throws if the lookup fails. Also records any inbound STOP found, so the table self-heals.
 */
export async function inspectThread(opts: { apiKey: string; phone: string; now?: Date; fetchImpl?: Fetch; manualWindowHours?: number }): Promise<{
  stop: boolean;
  recentOutbound: { id: string; createdAt: string } | null;
  messageCount: number;
}> {
  const e164 = toE164(opts.phone);
  if (!e164) throw new Error("phone is not a valid US number");
  const f = opts.fetchImpl ?? fetch;
  const msgs: QuoMessage[] = await quoListMessages(f, opts.apiKey, QUO_PHONE_NUMBER_ID(), e164, { maxPages: 3 });
  const stopMsg = msgs.find((m) => m.direction === "incoming" && isStopMessage(m.text));
  if (stopMsg) addSuppression(e164, "stop_keyword", "scan", `message ${stopMsg.id}`);
  const cutoff = (opts.now ?? new Date()).getTime() - (opts.manualWindowHours ?? 3) * 3_600_000;
  const recent = [...msgs].reverse().find((m) => m.direction === "outgoing" && new Date(m.createdAt).getTime() >= cutoff);
  return { stop: !!stopMsg, recentOutbound: recent ? { id: recent.id, createdAt: recent.createdAt } : null, messageCount: msgs.length };
}
