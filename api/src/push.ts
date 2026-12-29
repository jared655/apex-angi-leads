import { Expo, type ExpoPushMessage, type ExpoPushTicket } from "expo-server-sdk";
import { listUsers } from "./auth.ts";
import {
  isExpoPushToken,
  listPushTokensForUser,
  listRegisteredPushTokens,
  prunePushToken,
} from "./pushTokens.ts";
import type { LeadPublic } from "./types.ts";

export const LEADS_CHANNEL_ID = "leads";
export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

const SKIP_NOTIFY_SOURCES = new Set(["seed", "demo-review", "test"]);
const CHUNK_SIZE = 100;
const SEND_TIMEOUT_MS = 8000;

type PushPayload = {
  title: string;
  body: string;
  data: Record<string, unknown>;
};

type TicketLike = {
  status?: string;
  message?: string;
  details?: { error?: string };
};

let uploadBatch: LeadPublic[] | null = null;
const pending: Promise<void>[] = [];

function schedule(work: () => Promise<void>): void {
  const job = Promise.resolve()
    .then(work)
    .catch((err) => {
      console.error("Push dispatch failed", err instanceof Error ? err.message : err);
    });
  pending.push(job);
}

export async function flushPendingPushes(): Promise<void> {
  while (pending.length) {
    const batch = pending.splice(0, pending.length);
    await Promise.all(batch);
  }
}

export function sourceBadge(source: string | null | undefined): string {
  const value = (source || "").toLowerCase();
  if (value.includes("meta") || value.includes("facebook") || value.includes("instagram")) return "New Meta Lead";
  if (value.includes("thumbtack")) return "New Thumbtack Lead";
  if (value.includes("website") || value.includes("web-form")) return "New Website Lead";
  if (value.includes("csv") || value.includes("upload") || value.includes("import") || value.includes("manual")) {
    return "New Uploaded Lead";
  }
  if (value.includes("simulate") || value.includes("demo")) return "New Lead";
  if (value.includes("angi") || value === "" || value === "angi") return "New Angi Lead";
  return "New Lead";
}

export function leadNotifyBody(lead: Pick<LeadPublic, "customerName" | "city" | "state" | "service" | "description">): string {
  const place = [lead.city, lead.state].filter(Boolean).join(", ");
  const project = (lead.service || lead.description || "").trim();
  return [lead.customerName, place || null, project || null].filter(Boolean).join(" · ");
}

function shouldNotifySource(source: string | null | undefined): boolean {
  return !SKIP_NOTIFY_SOURCES.has((source || "").toLowerCase());
}

export function beginUploadNotifyBatch(): void {
  uploadBatch = [];
}

export function endUploadNotifyBatch(): void {
  const leads = uploadBatch || [];
  uploadBatch = null;
  if (leads.length === 1) scheduleNewLeadPush(leads[0]!);
  else if (leads.length > 1) scheduleBulkUploadPush(leads.length);
}

export function withUploadNotifyBatch<T>(fn: () => T): T {
  beginUploadNotifyBatch();
  try {
    return fn();
  } finally {
    endUploadNotifyBatch();
  }
}

export function noteLeadCreated(lead: LeadPublic): void {
  if (!shouldNotifySource(lead.source)) return;
  if (uploadBatch) {
    uploadBatch.push(lead);
    return;
  }
  scheduleNewLeadPush(lead);
}

export function scheduleNewLeadPush(lead: LeadPublic): void {
  schedule(() => notifyNewLead(lead));
}

export function scheduleBulkUploadPush(count: number): void {
  schedule(() => notifyBulkUpload(count));
}

export function scheduleWebsiteLeadPush(input: {
  name?: string | null;
  location?: string | null;
  project?: string | null;
  leadId?: string | null;
}): void {
  schedule(() => notifyWebsiteLead(input));
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function tokensForBroadcast(excludeUserId?: string | null): string[] {
  const tokens = listRegisteredPushTokens()
    .filter((row) => !excludeUserId || row.user_id !== excludeUserId)
    .map((row) => row.token)
    .filter((token) => {
      if (isExpoPushToken(token) || Expo.isExpoPushToken(token)) return true;
      console.warn("Skipping invalid Expo token");
      prunePushToken(token);
      return false;
    });
  return [...new Set(tokens)];
}

async function sendExpoPush(messages: ExpoPushMessage[]): Promise<void> {
  if (!messages.length) return;
  if (process.env.EXPO_PUSH_DISABLED === "1") return;

  for (const group of chunk(messages, CHUNK_SIZE)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Accept-Encoding": "gzip, deflate",
        "Content-Type": "application/json",
      };
      if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;

      const res = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers,
        body: JSON.stringify(group),
        signal: controller.signal,
      });
      const payload = (await res.json().catch(() => ({}))) as { data?: TicketLike[] | TicketLike };
      if (!res.ok) {
        console.error("Expo push HTTP failed", res.status);
        continue;
      }
      const tickets = Array.isArray(payload.data) ? payload.data : payload.data ? [payload.data] : [];
      pruneFromTickets(group, tickets);
    } catch (err) {
      console.error("Expo push failed", err instanceof Error ? err.message : err);
    } finally {
      clearTimeout(timer);
    }
  }
}

function pruneFromTickets(messages: ExpoPushMessage[], tickets: TicketLike[]): void {
  tickets.forEach((ticket, index) => {
    if (ticket?.status !== "error") return;
    const error = ticket.details?.error || ticket.message || "";
    if (!/DeviceNotRegistered/i.test(error)) return;
    const to = messages[index]?.to;
    const tokens = Array.isArray(to) ? to : to ? [to] : [];
    for (const token of tokens) prunePushToken(String(token));
  });
}

function leadMessages(tokens: string[], payload: PushPayload): ExpoPushMessage[] {
  return tokens.map((token) => ({
    to: token,
    sound: "default",
    title: payload.title,
    body: payload.body,
    data: payload.data,
    channelId: LEADS_CHANNEL_ID,
    priority: "high",
  }));
}

async function broadcast(payload: PushPayload, excludeUserId?: string | null): Promise<void> {
  const tokens = tokensForBroadcast(excludeUserId);
  if (!tokens.length) {
    console.log("Push skipped: no registered Expo tokens yet (open the iOS/Android app to register).");
    return;
  }
  await sendExpoPush(leadMessages(tokens, payload));
}

export async function notifyNewLead(lead: LeadPublic): Promise<void> {
  try {
    await broadcast({
      title: sourceBadge(lead.source),
      body: leadNotifyBody(lead),
      data: { leadId: lead.id, type: "lead.created", source: lead.source },
    });
  } catch (err) {
    console.error("New-lead push failed", err instanceof Error ? err.message : err);
  }
}

export async function notifyBulkUpload(count: number): Promise<void> {
  try {
    const noun = count === 1 ? "lead" : "leads";
    await broadcast({
      title: "New uploaded leads",
      body: `${count} new uploaded ${noun} added`,
      data: { type: "lead.bulk", count },
    });
  } catch (err) {
    console.error("Bulk-upload push failed", err instanceof Error ? err.message : err);
  }
}

export async function notifyWebsiteLead(input: {
  name?: string | null;
  location?: string | null;
  project?: string | null;
  leadId?: string | null;
}): Promise<void> {
  try {
    const body = [input.name, input.location, input.project].filter(Boolean).join(" · ") || "A website lead just came in";
    await broadcast({
      title: "New Website Lead",
      body,
      data: { type: "lead.created", source: "website", websiteLeadId: input.leadId || null },
    });
  } catch (err) {
    console.error("Website-lead push failed", err instanceof Error ? err.message : err);
  }
}

export async function notifyUploadedClaim(count: number, winnerName: string, winnerId?: string): Promise<void> {
  if (count < 1) return;
  try {
    await broadcast(
      {
        title: "Uploaded leads claimed",
        body: `${winnerName} took ${count} uploaded lead${count === 1 ? "" : "s"}`,
        data: { type: "lead.claimed", count },
      },
      winnerId
    );
  } catch (err) {
    console.error("Uploaded-claim push failed", err instanceof Error ? err.message : err);
  }
}

export async function notifyClaimed(lead: LeadPublic, winnerName: string): Promise<void> {
  try {
    const tokens = listRegisteredPushTokens()
      .filter((row) => row.user_id !== lead.claimedBy)
      .map((row) => row.token)
      .filter((token) => isExpoPushToken(token) || Expo.isExpoPushToken(token));
    if (!tokens.length) {
      const users = listUsers().filter((user) => user.expo_push_token && user.id !== lead.claimedBy);
      for (const user of users) {
        if (user.expo_push_token) tokens.push(user.expo_push_token);
      }
    }
    await sendExpoPush(
      leadMessages([...new Set(tokens)], {
        title: "Lead claimed",
        body: `${winnerName} claimed ${lead.customerName}`,
        data: { leadId: lead.id, type: "lead.claimed" },
      })
    );
  } catch (err) {
    console.error("Claim push failed", err instanceof Error ? err.message : err);
  }
}

export async function notifyUserDevices(
  userId: string,
  title: string,
  body: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const tokens = listPushTokensForUser(userId).filter((token) => isExpoPushToken(token) || Expo.isExpoPushToken(token));
    if (!tokens.length) return false;
    await sendExpoPush(leadMessages(tokens, { title, body, data }));
    return true;
  } catch (err) {
    console.error("User push failed", err instanceof Error ? err.message : err);
    return false;
  }
}

export type { ExpoPushTicket };
