/** Classify and label lead sources so Meta / Website / Thumbtack never fall back to Angi. */

export type LeadSourceKind = "angi" | "website" | "thumbtack" | "uploaded" | "meta" | "other";

const LABELS: Record<LeadSourceKind, string> = {
  angi: "Angi",
  website: "Website",
  thumbtack: "Thumbtack",
  uploaded: "Uploaded",
  meta: "Meta",
  other: "Other",
};

export function classifyLeadSource(source: string | null | undefined): LeadSourceKind {
  const raw = String(source || "")
    .trim()
    .toLowerCase();
  if (!raw || raw === "angi" || raw.startsWith("angi-") || raw === "seed") return "angi";
  if (raw === "meta" || raw.startsWith("meta-") || raw === "facebook" || raw === "instagram") return "meta";
  if (raw === "website" || raw.startsWith("website")) return "website";
  if (raw === "thumbtack" || raw.startsWith("thumbtack")) return "thumbtack";
  if (raw === "uploaded" || raw === "csv" || raw === "manual-json" || raw === "import" || raw.startsWith("csv")) {
    return "uploaded";
  }
  return "other";
}

export function leadSourceLabel(source: string | null | undefined): string {
  const kind = classifyLeadSource(source);
  if (kind === "other") {
    const raw = String(source || "").trim();
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "Other";
  }
  return LABELS[kind];
}

export function leadSourceCssKey(source: string | null | undefined): string {
  return classifyLeadSource(source);
}

/** Didn't Answer text. Angi keeps the existing Angi wording; every other source uses APEX Drafting copy. */
export function noAnswerSmsBody(source: string | null | undefined, customerName?: string | null): string {
  const kind = classifyLeadSource(source);
  if (kind === "angi") {
    return "Hello, This is apex drafting, we received your request through angi, When would be a good time for us to reach out?";
  }
  const first = (customerName || "").trim().split(/\s+/)[0] || "";
  const hello = first ? `Hello ${first},` : "Hello,";
  return `${hello} this is APEX Drafting. We received your project request. When would be a good time for us to reach out?`;
}

export function newLeadPushTitle(source: string | null | undefined): string {
  return `New ${leadSourceLabel(source)} lead`;
}
