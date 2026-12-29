import { normalizePhone } from "./quo.ts";

export type QuoLine = {
  phoneNumberId: string;
  quoNumber: string;
  quoUserId: string | null;
};

type FetchLike = typeof fetch;

/** Local screenshots and tests only. Never honored when NODE_ENV=production. */
export function quoMockEnabled(): boolean {
  return process.env.QUO_MOCK === "1" && process.env.NODE_ENV !== "production";
}

/** Confirm the number is a line in this Quo workspace and return its PN id. */
export async function lookupQuoLine(rawNumber: string, fetchImpl: FetchLike = fetch): Promise<QuoLine | { error: string }> {
  const quoNumber = normalizePhone(rawNumber);
  if (!quoNumber) return { error: "Enter a real phone number" };
  if (quoMockEnabled()) {
    const tail = quoNumber.replace(/\D/g, "").slice(-4);
    return { phoneNumberId: `PNmock${tail}`, quoNumber, quoUserId: `USmock${tail}` };
  }
  const apiKey = process.env.QUO_API_KEY?.trim();
  if (!apiKey) return { error: "Quo is not configured on the server" };

  const headers = {
    Authorization: apiKey,
    "Quo-Api-Version": "2026-03-30",
  };
  let res: Response;
  try {
    const url = `https://api.quo.com/v1/phone-numbers?phoneNumber=${encodeURIComponent(quoNumber)}`;
    res = await fetchImpl(url, { headers });
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Could not reach Quo" };
  }
  if (!res.ok) return { error: `Quo could not look up that number (HTTP ${res.status})` };
  const body = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string; phoneNumber?: string }> };
  const match = (body.data || []).find((row) => normalizePhone(row.phoneNumber) === quoNumber) || body.data?.[0];
  if (!match?.id) return { error: "That number is not in the APEX Quo workspace. Ask Jared to add the seat and number first." };

  let quoUserId: string | null = null;
  try {
    const usersRes = await fetchImpl(`https://api.quo.com/v1/phone-numbers/${match.id}/users`, { headers });
    if (usersRes.ok) {
      const usersBody = (await usersRes.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
      quoUserId = usersBody.data?.[0]?.id || null;
    }
  } catch {
    quoUserId = null;
  }
  return { phoneNumberId: match.id, quoNumber, quoUserId };
}

export async function quoProxyList(
  kind: "messages" | "calls",
  phoneNumberId: string,
  participant: string | null,
  fetchImpl: FetchLike = fetch
): Promise<{ data: unknown[]; skipped?: string }> {
  if (quoMockEnabled()) {
    if (kind === "calls") return { data: [], skipped: "Quo is mocked" };
    return {
      data: [
        {
          id: "mock-out",
          direction: "outgoing",
          text: "Hi there, it's Jared with APEX Drafting. I tried reaching you about your project request, sorry I missed you!",
          createdAt: "2026-12-02T15:00:00.000Z",
        },
        {
          id: "mock-in",
          direction: "incoming",
          text: "Tomorrow at 10 works. Thanks.",
          createdAt: "2026-12-02T16:10:00.000Z",
        },
      ],
    };
  }
  const apiKey = process.env.QUO_API_KEY?.trim();
  if (!apiKey) return { data: [], skipped: "QUO_API_KEY not configured" };
  if (!phoneNumberId) return { data: [], skipped: "This account has no Quo line" };
  const to = participant ? normalizePhone(participant) : null;
  // Quo v1 list messages/calls requires participants (E.164) and maxResults. See:
  // GET /v1/messages and GET /v1/calls — participants is repeated without brackets.
  if (!to) return { data: [], skipped: "A participant phone number is required" };
  const params = new URLSearchParams({ phoneNumberId, maxResults: "30" });
  params.append("participants", to);
  const headers = { Authorization: apiKey, "Quo-Api-Version": "2026-03-30" };
  try {
    const res = await fetchImpl(`https://api.quo.com/v1/${kind}?${params.toString()}`, { headers });
    if (!res.ok) return { data: [], skipped: `Quo HTTP ${res.status}` };
    const body = (await res.json().catch(() => ({}))) as { data?: unknown[] };
    return { data: Array.isArray(body.data) ? body.data : [] };
  } catch (err) {
    return { data: [], skipped: err instanceof Error ? err.message : "Quo request failed" };
  }
}
