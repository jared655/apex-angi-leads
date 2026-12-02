/**
 * Quo (OpenPhone) SMS helpers for Angi Lead Desk.
 * Never logs or embeds API keys. Skips send when QUO_API_KEY is unset.
 */

const DEFAULT_NO_ANSWER_MESSAGE =
  "Hello, This is apex drafting, we received your request through angi, When would be a good time for us to reach out?";

const DEFAULT_FROM: Record<string, string> = {
  user_jared: "+14359903556",
  user_reuben: "+12134147319",
};

export type SmsStatus = "sent" | "failed" | "skipped";

export type SmsResult = {
  status: SmsStatus;
  detail: string;
};

/** Normalize a US-centric phone string to E.164 (+1…), or return null. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("+")) {
    const digits = trimmed.slice(1).replace(/\D/g, "");
    if (digits.length >= 10 && digits.length <= 15) {
      return `+${digits}`;
    }
    return null;
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits}`;
  }
  if (digits.length >= 10 && digits.length <= 15) {
    // Already includes country code without +
    return `+${digits}`;
  }
  return null;
}

/** Resolve the Quo "from" number for an app user id (env overrides allowed). */
export function fromNumberForUser(userId: string): string | null {
  if (userId === "user_jared") {
    return (process.env.QUO_FROM_JARED || DEFAULT_FROM.user_jared).trim() || null;
  }
  if (userId === "user_reuben") {
    return (process.env.QUO_FROM_REUBEN || DEFAULT_FROM.user_reuben).trim() || null;
  }
  return null;
}

/**
 * First-contact text (first time we reach out and land on Didn't Answer / voicemail).
 * Uses the lead's first name; falls back to "Hi there," when the name is missing or
 * is clearly not a person's first name (blank, initials, a business, "Unknown").
 */
export function firstNameForText(customerName: string | null | undefined): string {
  const raw = (customerName || "").trim().replace(/\s+/g, " ");
  if (!raw) return "";
  // "Smith, John" -> John
  const word = raw.includes(",") ? raw.split(",")[1]!.trim().split(" ")[0]! : raw.split(" ")[0]!;
  const cleaned = word.replace(/[^A-Za-z'’\-]/g, "");
  if (cleaned.length < 2) return "";
  if (/^(unknown|n\/a|na|none|customer|homeowner|client|test|mr|mrs|ms|miss|dr)$/i.test(cleaned)) return "";
  if (/\b(llc|inc|corp|co|company|properties|homes|construction|builders|group|ltd)\b\.?/i.test(raw)) return "";
  // JOHN / john -> John, keep McDonald-style mixed case as typed
  if (cleaned === cleaned.toUpperCase() || cleaned === cleaned.toLowerCase()) {
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
  }
  return cleaned;
}

/** Wording is Jared's to approve (option B); keep it in one place. */
export const FIRST_CONTACT_TEMPLATE =
  "Hi {first}, it's Jared with APEX Drafting. I tried reaching you about your project request, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.";

export function firstContactMessageBody(customerName: string | null | undefined): string {
  const first = firstNameForText(customerName) || "there";
  const override = process.env.QUO_FIRST_CONTACT_MESSAGE?.trim();
  const template = override || FIRST_CONTACT_TEMPLATE;
  return template.replaceAll("{first}", first).replaceAll("{name}", first);
}

function buildMessageBody(customerName: string | null | undefined): string {
  const template = process.env.QUO_NO_ANSWER_MESSAGE || DEFAULT_NO_ANSWER_MESSAGE;
  if (!template.includes("{name}")) return template;
  const first = (customerName || "").trim().split(/\s+/)[0] || "";
  return template.replaceAll("{name}", first);
}

/**
 * POST https://api.quo.com/v1/messages
 * Authorization is the raw API key (no Bearer prefix), per Quo docs.
 */
export async function sendQuoSms(opts: {
  from: string;
  to: string;
  content: string;
}): Promise<{ ok: true } | { ok: false; detail: string }> {
  const apiKey = process.env.QUO_API_KEY?.trim();
  if (!apiKey) {
    return { ok: false, detail: "QUO_API_KEY not set" };
  }

  try {
    const res = await fetch("https://api.quo.com/v1/messages", {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: opts.content,
        from: opts.from,
        to: [opts.to],
      }),
    });

    if (res.ok || res.status === 202) {
      return { ok: true };
    }

    let bodyText = "";
    try {
      bodyText = await res.text();
    } catch {
      // ignore
    }
    const snippet = bodyText.slice(0, 200).replace(/\s+/g, " ").trim();
    return {
      ok: false,
      detail: `Quo HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Attempt no-answer SMS. Never throws — caller always completes the stage change.
 */
export async function trySendNoAnswerSms(opts: {
  userId: string;
  phone: string | null | undefined;
  customerName: string | null | undefined;
  /** True the first time we reach out to this lead: send the named, friendlier text. */
  firstContact?: boolean;
}): Promise<SmsResult> {
  const apiKey = process.env.QUO_API_KEY?.trim();
  if (!apiKey) {
    return { status: "skipped", detail: "QUO_API_KEY not configured" };
  }

  const to = normalizePhone(opts.phone);
  if (!to) {
    return {
      status: "skipped",
      detail: opts.phone ? `Could not normalize phone: ${opts.phone}` : "Lead has no phone number",
    };
  }

  const from = fromNumberForUser(opts.userId);
  if (!from) {
    return {
      status: "skipped",
      detail: `No Quo from-number mapped for user ${opts.userId}`,
    };
  }

  const content = opts.firstContact
    ? firstContactMessageBody(opts.customerName)
    : buildMessageBody(opts.customerName);
  const result = await sendQuoSms({ from, to, content });
  if (result.ok) {
    return { status: "sent", detail: `SMS sent from ${from} to ${to}` };
  }
  return { status: "failed", detail: result.detail };
}
