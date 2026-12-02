/** Thin Quo (OpenPhone) REST helpers. Authorization is the raw API key. Never logs the key. */
const BASE = "https://api.quo.com/v1";

type Fetch = typeof fetch;

export type QuoMessage = {
  id: string;
  direction: "incoming" | "outgoing";
  from: string;
  to: string[];
  text: string;
  createdAt: string;
  status?: string;
  userId?: string | null;
};

export type QuoConversation = { id: string; participants: string[]; lastActivityAt: string | null; phoneNumberId: string | null };

async function quoGet(f: Fetch, apiKey: string, path: string): Promise<any> {
  let res = await f(`${BASE}${path}`, { method: "GET", headers: { Authorization: apiKey } });
  for (let attempt = 0; attempt < 3 && res.status === 429; attempt++) {
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    res = await f(`${BASE}${path}`, { method: "GET", headers: { Authorization: apiKey } });
  }
  const body = await res.text();
  if (!res.ok) throw new Error(`Quo GET ${path.split("?")[0]} -> HTTP ${res.status}`);
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw new Error(`Quo GET ${path.split("?")[0]} -> unreadable response`);
  }
}

/** Messages between a Quo number and one participant, newest page first; sorted ascending by createdAt. */
export async function quoListMessages(
  f: Fetch,
  apiKey: string,
  phoneNumberId: string,
  participantE164: string,
  opts: { createdAfter?: string; maxPages?: number } = {}
): Promise<QuoMessage[]> {
  const out: QuoMessage[] = [];
  let pageToken: string | undefined;
  const maxPages = opts.maxPages ?? 3;
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams();
    q.set("phoneNumberId", phoneNumberId);
    q.append("participants", participantE164);
    q.set("maxResults", "100");
    if (opts.createdAfter) q.set("createdAfter", opts.createdAfter);
    if (pageToken) q.set("pageToken", pageToken);
    const data = await quoGet(f, apiKey, `/messages?${q.toString()}`);
    if (!Array.isArray(data?.data)) throw new Error("Quo messages response missing data[]");
    for (const m of data.data) {
      out.push({
        id: String(m.id),
        direction: m.direction === "outgoing" ? "outgoing" : "incoming",
        from: String(m.from ?? ""),
        to: Array.isArray(m.to) ? m.to.map(String) : [],
        text: String(m.text ?? ""),
        createdAt: String(m.createdAt ?? ""),
        status: m.status,
        userId: m.userId ?? null,
      });
    }
    pageToken = data.nextPageToken || undefined;
    if (!pageToken) break;
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function quoListConversations(
  f: Fetch,
  apiKey: string,
  phoneNumberId: string,
  updatedAfter: string
): Promise<QuoConversation[]> {
  const out: QuoConversation[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 100; page++) {
    const q = new URLSearchParams();
    q.set("phoneNumbers", phoneNumberId);
    q.set("maxResults", "100");
    q.set("updatedAfter", updatedAfter);
    if (pageToken) q.set("pageToken", pageToken);
    const data = await quoGet(f, apiKey, `/conversations?${q.toString()}`);
    if (!Array.isArray(data?.data)) throw new Error("Quo conversations response missing data[]");
    for (const c of data.data) {
      out.push({
        id: String(c.id),
        participants: Array.isArray(c.participants) ? c.participants.map(String) : [],
        lastActivityAt: c.lastActivityAt ?? null,
        phoneNumberId: c.phoneNumberId ?? null,
      });
    }
    pageToken = data.nextPageToken || undefined;
    if (!pageToken) break;
  }
  return out;
}

export async function quoSendSms(
  f: Fetch,
  apiKey: string,
  opts: { from: string; to: string; content: string }
): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    const res = await f(`${BASE}/messages`, {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ content: opts.content, from: opts.from, to: [opts.to] }),
    });
    if (res.ok || res.status === 202) return { ok: true };
    let snippet = "";
    try {
      snippet = (await res.text()).slice(0, 200).replace(/\s+/g, " ").trim();
    } catch {
      /* ignore */
    }
    return { ok: false, detail: `Quo HTTP ${res.status}${snippet ? `: ${snippet}` : ""}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
