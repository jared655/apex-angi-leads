/** Test doubles for the automation jobs: fake mailbox, fake Notion, fake Quo. No network. */
import type { MailMessage, MailSender, MailSource, OutgoingMail } from "./mail.ts";

export function fail(msg: string, extra?: unknown): never {
  console.error(`FAIL: ${msg}`, extra ?? "");
  process.exit(1);
}

export function assert(cond: unknown, msg: string, extra?: unknown): asserts cond {
  if (!cond) fail(msg, extra);
}

export class FakeMail implements MailSource {
  messages: MailMessage[] = [];
  labelAdds: { key: string; label: string }[] = [];
  searches: string[] = [];
  failLabelsOf = false;
  /** labels to inject just before a send (simulates the old routine winning the race) */
  raceLabels: Record<string, string[]> = {};
  async search(opts: { gmraw: string }): Promise<MailMessage[]> {
    this.searches.push(opts.gmraw);
    return this.messages.map((m) => ({ ...m }));
  }
  async labelsOf(msg: MailMessage): Promise<string[]> {
    if (this.failLabelsOf) throw new Error("imap down");
    const stored = this.messages.find((m) => m.key === msg.key);
    return [...(stored?.labels ?? []), ...(this.raceLabels[msg.key] ?? [])];
  }
  async addLabel(msg: MailMessage, label: string): Promise<void> {
    this.labelAdds.push({ key: msg.key, label });
    const stored = this.messages.find((m) => m.key === msg.key);
    stored?.labels.push(label);
  }
}

export class FakeSender implements MailSender {
  sent: OutgoingMail[] = [];
  failNext = false;
  async send(mail: OutgoingMail): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("smtp 421");
    }
    this.sent.push(mail);
  }
}

export function leadBody(o: { name: string; email: string; phone?: string; projectType?: string; details?: string; leadId: string; location?: string }): string {
  return `A new lead was submitted on the Apex Drafting website.

Name: ${o.name}
Email: ${o.email}
Phone: ${o.phone ?? "Not provided"}
Project type: ${o.projectType ?? "Not provided"}
Project location: ${o.location ?? "Not provided"}
Timeline: Not provided
Square footage: Not provided
Form location: Not provided
Source page: https://www.apexdraftingservices.com/contact/
Landing page: Not provided
First touch: direct / none
Last touch: direct / none

Project details:
${o.details ?? "Not provided"}

Lead ID: ${o.leadId}
Stored in Cloudflare D1 before this email was sent.`;
}

export function leadMail(o: Parameters<typeof leadBody>[0] & { date: string; key?: string; labels?: string[]; subjectName?: string }): MailMessage {
  return {
    key: o.key ?? `<${o.leadId}@mail>`,
    folder: "[Gmail]/All Mail",
    uid: Math.floor(Math.random() * 1e6),
    subject: `New Apex Drafting lead: ${o.subjectName ?? o.name}`,
    from: "xtoxicarbonx@gmail.com",
    fromName: "Apex Drafting Website",
    to: ["office@apexdraftingservices.com", "jared@apexdraftingservices.com", "reuben@apexdraftingservices.com"],
    cc: [],
    date: new Date(o.date),
    text: leadBody(o),
    inReplyTo: null,
    labels: o.labels ?? [],
  };
}

export function icMail(o: { key: string; subject: string; from?: string; to?: string[]; cc?: string[]; date: string; inReplyTo?: string | null; labels?: string[] }): MailMessage {
  return {
    key: o.key,
    folder: "[Gmail]/All Mail",
    uid: Math.floor(Math.random() * 1e6),
    subject: o.subject,
    from: o.from ?? "dylan@apexdraftingservices.com",
    fromName: "Dylan",
    to: o.to ?? ["jared@apexdraftingservices.com", "client@homemail.net"],
    cc: o.cc ?? [],
    date: new Date(o.date),
    text: "Attached is the Initial Concept.",
    inReplyTo: o.inReplyTo ?? null,
    labels: o.labels ?? [],
  };
}

export type FakeRow = { id: string; name: string; email?: string; phone?: string; status?: string };

export function fakeNotion(initial: FakeRow[]) {
  const rows = [...initial];
  const creates: any[] = [];
  const patches: any[] = [];
  const queries: any[] = [];
  const toPage = (r: FakeRow) => ({
    id: r.id,
    url: `https://notion.so/${r.id}`,
    properties: {
      "Customer Name": { title: [{ plain_text: r.name }] },
      Email: { email: r.email ?? null },
      Phone: { phone_number: r.phone ?? null },
      Status: { select: r.status ? { name: r.status } : null },
    },
  });
  const impl = (async (url: any, init: any) => {
    const u = String(url);
    const method = init?.method || "GET";
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    if (u.includes("/data_sources/") && u.endsWith("/query") && method === "POST") {
      const filter = JSON.parse(init.body).filter;
      queries.push(filter);
      let hits: FakeRow[] = [];
      if (filter.property === "Email") hits = rows.filter((r) => r.email === filter.email.equals);
      else if (filter.property === "Phone") hits = rows.filter((r) => (r.phone || "").replace(/\D/g, "").includes(filter.phone_number.contains));
      else if (filter.property === "Customer Name") hits = rows.filter((r) => r.name.toLowerCase().includes(String(filter.title.contains).toLowerCase()));
      return json({ results: hits.map(toPage), has_more: false });
    }
    if (u.endsWith("/pages") && method === "POST") {
      const body = JSON.parse(init.body);
      creates.push(body);
      const id = `new-${creates.length}`;
      const p = body.properties;
      rows.push({
        id,
        name: p["Customer Name"].title[0].text.content,
        email: p.Email?.email,
        phone: p.Phone?.phone_number,
        status: p.Status?.select?.name,
      });
      return json({ ...toPage(rows[rows.length - 1]!) });
    }
    if (method === "PATCH") {
      patches.push({ url: u });
      return json({});
    }
    return json({ object: "error" }, 404);
  }) as unknown as typeof fetch;
  return { impl, rows, creates, patches, queries };
}

export type FakeQuoMsg = { id: string; direction: "incoming" | "outgoing"; text: string; createdAt: string; from?: string };

export function fakeQuo(threads: Record<string, FakeQuoMsg[]>, opts: { failMessages?: boolean; conversations?: { id: string; participants: string[] }[] } = {}) {
  const sends: any[] = [];
  const listCalls: string[] = [];
  const state = { failMessages: !!opts.failMessages, failSend: false };
  const impl = (async (url: any, init: any) => {
    const u = new URL(String(url));
    const method = init?.method || "GET";
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    if (u.pathname === "/v1/messages" && method === "GET") {
      listCalls.push(u.search);
      if (state.failMessages) return json({ message: "boom" }, 500);
      const participant = u.searchParams.get("participants")!;
      const msgs = (threads[participant] ?? []).map((m) => ({
        id: m.id,
        to: m.direction === "outgoing" ? [participant] : ["+14359903556"],
        from: m.direction === "outgoing" ? "+14359903556" : participant,
        text: m.text,
        phoneNumberId: "PNzFMgKCa1",
        conversationId: "CN1",
        direction: m.direction,
        userId: m.direction === "outgoing" ? "US1" : null,
        status: "delivered",
        createdAt: m.createdAt,
        updatedAt: m.createdAt,
      }));
      return json({ data: msgs, totalItems: msgs.length, nextPageToken: null });
    }
    if (u.pathname === "/v1/conversations" && method === "GET") {
      const convos = opts.conversations ?? Object.keys(threads).map((p, i) => ({ id: `CN${i}`, participants: [p] }));
      return json({ data: convos.map((c) => ({ ...c, lastActivityAt: new Date().toISOString(), phoneNumberId: "PNzFMgKCa1" })), totalItems: convos.length, nextPageToken: null });
    }
    if (u.pathname === "/v1/messages" && method === "POST") {
      sends.push({ body: JSON.parse(init.body), auth: init.headers?.Authorization });
      if (state.failSend) return json({ message: "bad" }, 400);
      return json({ data: { id: "ACnew" } }, 202);
    }
    return json({ message: "not found" }, 404);
  }) as unknown as typeof fetch;
  return { impl, sends, listCalls, state };
}
export const len = (a: readonly unknown[]): number => a.length;
