/**
 * Gmail access for the in-app jobs: IMAP (read + label) and SMTP (send) with jared@'s app password.
 * Everything goes through the MailSource / MailSender interfaces so tests never touch the network.
 * The app password is read from GMAIL_JARED_APP_PASSWORD and is never logged.
 */
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";

export type MailMessage = {
  key: string; // Message-ID header, else folder:uid
  folder: string;
  uid: number;
  subject: string;
  from: string; // bare lowercase address
  fromName: string;
  to: string[];
  cc: string[];
  date: Date;
  text: string;
  inReplyTo: string | null;
  labels: string[];
};

export interface MailSource {
  search(opts: { gmraw: string; limit?: number }): Promise<MailMessage[]>;
  labelsOf(msg: MailMessage): Promise<string[]>;
  addLabel(msg: MailMessage, label: string): Promise<void>;
}

export type OutgoingMail = {
  fromName: string;
  fromAddress: string;
  to: string;
  cc?: string[];
  subject: string;
  text: string;
};

export interface MailSender {
  send(mail: OutgoingMail): Promise<void>;
}

function clean(v: string | undefined): string | undefined {
  const t = v?.replace(/\s+/g, "").trim();
  return t || undefined;
}

export type GmailCreds = { user: string; pass: string };

export function gmailCredsFromEnv(env: NodeJS.ProcessEnv = process.env): GmailCreds | null {
  const pass = clean(env.GMAIL_JARED_APP_PASSWORD);
  if (!pass) return null;
  return { user: env.GMAIL_JARED_USER?.trim() || "jared@apexdraftingservices.com", pass };
}

function addrList(v: any): string[] {
  const list: any[] = v ? (Array.isArray(v) ? v : [v]) : [];
  return list
    .flatMap((x) => x.value ?? [])
    .map((a: any) => String(a.address || "").toLowerCase())
    .filter(Boolean);
}

export class ImapMailSource implements MailSource {
  constructor(private creds: GmailCreds, private host = "imap.gmail.com", private port = 993) {}

  private client(): ImapFlow {
    return new ImapFlow({
      host: this.host,
      port: this.port,
      secure: true,
      auth: { user: this.creds.user, pass: this.creds.pass },
      logger: false,
    });
  }

  private async folders(client: ImapFlow): Promise<string[]> {
    const boxes = await client.list();
    const all = boxes.find((b) => b.specialUse === "\\All")?.path ?? "[Gmail]/All Mail";
    const trash = boxes.find((b) => b.specialUse === "\\Trash")?.path ?? "[Gmail]/Trash";
    return [all, trash];
  }

  async search(opts: { gmraw: string; limit?: number }): Promise<MailMessage[]> {
    const client = this.client();
    const out: MailMessage[] = [];
    await client.connect();
    try {
      for (const folder of await this.folders(client)) {
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          const found = await client.search({ gmraw: opts.gmraw }, { uid: true });
          const uids = (Array.isArray(found) ? found : []).sort((a, b) => b - a).slice(0, opts.limit ?? 60);
          if (!uids.length) continue;
          for await (const m of client.fetch(uids, { uid: true, source: true, labels: true }, { uid: true })) {
            const parsed = await simpleParser(m.source as Buffer);
            const fromAddr = parsed.from?.value?.[0];
            out.push({
              key: parsed.messageId || `${folder}:${m.uid}`,
              folder,
              uid: m.uid,
              subject: parsed.subject || "",
              from: String(fromAddr?.address || "").toLowerCase(),
              fromName: String(fromAddr?.name || ""),
              to: addrList(parsed.to),
              cc: addrList(parsed.cc),
              date: parsed.date ?? new Date(),
              text: parsed.text || "",
              inReplyTo: parsed.inReplyTo || null,
              labels: m.labels ? [...m.labels] : [],
            });
          }
        } finally {
          lock.release();
        }
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
    const seen = new Set<string>();
    return out.filter((m) => (seen.has(m.key) ? false : (seen.add(m.key), true)));
  }

  async labelsOf(msg: MailMessage): Promise<string[]> {
    const client = this.client();
    await client.connect();
    try {
      const lock = await client.getMailboxLock(msg.folder, { readOnly: true });
      try {
        const r = await client.fetchOne(String(msg.uid), { labels: true }, { uid: true });
        return r && r.labels ? [...r.labels] : [];
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async addLabel(msg: MailMessage, label: string): Promise<void> {
    const client = this.client();
    await client.connect();
    try {
      const lock = await client.getMailboxLock(msg.folder);
      try {
        await client.messageFlagsAdd(String(msg.uid), [label], { uid: true, useLabels: true });
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }
}

export class SmtpMailSender implements MailSender {
  constructor(private creds: GmailCreds) {}
  async send(mail: OutgoingMail): Promise<void> {
    const transport = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: this.creds.user, pass: this.creds.pass },
    });
    try {
      await transport.sendMail({
        from: { name: mail.fromName, address: mail.fromAddress },
        to: mail.to,
        cc: mail.cc && mail.cc.length ? mail.cc : undefined,
        subject: mail.subject,
        text: mail.text,
      });
    } finally {
      transport.close();
    }
  }
}

export function labelPresent(labels: string[], name: string): boolean {
  const n = name.toLowerCase();
  return labels.some((l) => l.toLowerCase() === n);
}
