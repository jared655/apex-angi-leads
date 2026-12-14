import { APEX_DOMAIN } from "./config.ts";

export type ParsedLead = {
  leadId: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  projectType: string | null;
  projectLocation: string | null;
  timeline: string | null;
  squareFootage: string | null;
  formLocation: string | null;
  sourcePage: string | null;
  landingPage: string | null;
  firstTouch: string | null;
  lastTouch: string | null;
  details: string | null;
};

const FIELDS: Record<string, keyof ParsedLead> = {
  name: "name",
  email: "email",
  phone: "phone",
  "project type": "projectType",
  "project location": "projectLocation",
  timeline: "timeline",
  "square footage": "squareFootage",
  "form location": "formLocation",
  "source page": "sourcePage",
  "landing page": "landingPage",
  "first touch": "firstTouch",
  "last touch": "lastTouch",
};

function clean(v: string | undefined): string | null {
  const t = (v ?? "").trim();
  if (!t || /^not provided$/i.test(t)) return null;
  return t;
}

/** Parse the body of a "New Apex Drafting lead:" website-form notification email. */
export function parseLeadBody(text: string): ParsedLead {
  const lead: ParsedLead = {
    leadId: null,
    name: null,
    email: null,
    phone: null,
    projectType: null,
    projectLocation: null,
    timeline: null,
    squareFootage: null,
    formLocation: null,
    sourcePage: null,
    landingPage: null,
    firstTouch: null,
    lastTouch: null,
    details: null,
  };
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  let inDetails = false;
  const details: string[] = [];
  for (const raw of lines) {
    const line = raw.trimEnd();
    const idMatch = /^Lead ID:\s*(\S+)/i.exec(line);
    if (idMatch) {
      lead.leadId = idMatch[1]!;
      inDetails = false;
      continue;
    }
    if (/^Stored in /i.test(line)) {
      inDetails = false;
      continue;
    }
    if (/^Project details:\s*$/i.test(line)) {
      inDetails = true;
      continue;
    }
    if (inDetails) {
      details.push(line);
      continue;
    }
    const m = /^([A-Za-z ]+):\s*(.*)$/.exec(line);
    if (m) {
      const key = FIELDS[m[1]!.trim().toLowerCase()];
      if (key) (lead as Record<string, string | null>)[key] = clean(m[2]);
    }
  }
  const d = details.join("\n").trim();
  lead.details = clean(d);
  if (lead.email) lead.email = lead.email.replace(/^mailto:/i, "").trim().toLowerCase();
  return lead;
}

/** Lead emails the form recognises as a canned "contact me by email" request (held, not auto-replied). */
export function isCannedEmailRequest(lead: ParsedLead): boolean {
  if (!lead.details) return false;
  return /contact me by email/i.test(lead.details) && lead.details.length < 200;
}

const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com",
  "guerrillamail.com",
  "tempmail.com",
  "10minutemail.com",
  "yopmail.com",
  "trashmail.com",
  "lettersboxmail.com",
  "sharklasers.com",
]);
const TEST_DOMAINS = new Set(["example.com", "example.org", "example.net", "test.com"]);
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const PITCH_RE =
  /\b(seo|backlinks?|guest post|link[- ]building|web ?site (design|traffic|ranking|redesign)|marketing (services|agency)|lead generation|crypto|bitcoin|casino|forex|loan offer|referral (fee|cut|commission)|\d+\s?% (referral|commission|cut)|boost your|grow your business|increase your (sales|traffic))\b/i;

export type Classification = { verdict: "ok" | "spam"; reasons: string[]; canned: boolean };

function digits(s: string | null): string {
  return (s || "").replace(/\D/g, "");
}

function looksGibberish(name: string): boolean {
  const compact = name.replace(/\s+/g, "");
  if (!compact) return false;
  const digitCount = (compact.match(/\d/g) || []).length;
  if (digitCount >= 3) return true;
  const letters = compact.replace(/[^A-Za-z]/g, "");
  if (!/\s/.test(name.trim()) && letters.length >= 12 && letters === letters.toUpperCase()) return true;
  if (/[^aeiouyAEIOUY\d\W_]{6,}/.test(compact)) return true; // 6+ consonants in a row
  return name
    .split(/\s+/)
    .some((tok) => tok.replace(/[^A-Za-z]/g, "").length >= 4 && !/[aeiouyAEIOUY]/.test(tok));
}

function fakePhone(phone: string | null): boolean {
  const d = digits(phone);
  if (!d) return false;
  if (d.length > 11) return true;
  if (d.length === 11 && !d.startsWith("1")) return true;
  if (d.length < 10) return true;
  const ten = d.slice(-10);
  if (/^(\d)\1{9}$/.test(ten)) return true;
  if (ten === "1234567890" || ten.slice(3) === "5550100") return true;
  if (/^\d{3}555010\d$/.test(ten)) return true;
  return false;
}

/** Rule-based spam / test filter for website leads. No model calls. */
export function classifyLead(lead: ParsedLead): Classification {
  const reasons: string[] = [];
  const email = lead.email || "";
  const domain = email.includes("@") ? email.split("@").pop()!.toLowerCase() : "";

  if (!email || !EMAIL_RE.test(email)) reasons.push("invalid_email");
  if (domain === APEX_DOMAIN) reasons.push("internal_email");
  if (TEST_DOMAINS.has(domain)) reasons.push("test_email_domain");
  if (DISPOSABLE_DOMAINS.has(domain)) reasons.push("disposable_email_domain");
  if (lead.name && /\btest\b/i.test(lead.name)) reasons.push("test_name");
  if (lead.details && /^\s*test\b/i.test(lead.details)) reasons.push("test_details");
  if (!lead.name) reasons.push("missing_name");
  else if (looksGibberish(lead.name)) reasons.push("gibberish_name");
  if (fakePhone(lead.phone)) reasons.push("fake_phone");
  const nothingGiven =
    !lead.phone && !lead.projectType && !lead.projectLocation && !lead.timeline && !lead.squareFootage && !lead.details;
  if (nothingGiven) reasons.push("nothing_provided");
  const haystack = `${lead.details || ""} ${lead.name || ""}`;
  if (PITCH_RE.test(haystack)) reasons.push("sales_pitch");
  if (lead.details && (lead.details.match(/https?:\/\//gi) || []).length >= 2) reasons.push("many_links");

  return { verdict: reasons.length ? "spam" : "ok", reasons, canned: isCannedEmailRequest(lead) };
}
