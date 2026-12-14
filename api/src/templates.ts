import { db, nowIso } from "./db.ts";
import { ensureTemplates, APP_INVITE_BODY, FIRST_CONTACT_BODY, FOLLOW_UP_BODY, NO_ANSWER_BODY, UPLOADED_NO_ANSWER_BODY, WEBSITE_NO_ANSWER_BODY } from "./backfill.ts";

const FALLBACK: Record<string, string> = {
  first_contact: FIRST_CONTACT_BODY,
  follow_up: FOLLOW_UP_BODY,
  no_answer: NO_ANSWER_BODY,
  uploaded_no_answer: UPLOADED_NO_ANSWER_BODY,
  website_no_answer: WEBSITE_NO_ANSWER_BODY,
  app_invite: APP_INVITE_BODY,
};

export function getTemplate(key: string): string {
  try {
    ensureTemplates();
    const row = db.prepare("SELECT body FROM message_templates WHERE key = ?").get(key) as { body: string } | undefined;
    if (row?.body) return row.body;
  } catch {
    // table not ready
  }
  return FALLBACK[key] || "";
}

export function listTemplates(): Array<{ key: string; body: string; updatedAt: string | null; updatedBy: string | null }> {
  ensureTemplates();
  const rows = db
    .prepare("SELECT key, body, updated_at, updated_by FROM message_templates ORDER BY key")
    .all() as Array<{ key: string; body: string; updated_at: string; updated_by: string | null }>;
  return rows.map((row) => ({
    key: row.key,
    body: row.body,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  }));
}

export function updateTemplate(key: string, body: string, actorId: string): void {
  if (!FALLBACK[key] && key !== "first_contact" && key !== "follow_up" && key !== "no_answer" && key !== "uploaded_no_answer" && key !== "website_no_answer") {
    throw new Error("Unknown template");
  }
  if (key === "app_invite") {
    if (!body.includes("{name}") || !body.includes("{link}") || !body.includes("{code}")) {
      throw new Error("App invite template must include {name}, {link}, and {code}");
    }
  } else if (!body.includes("{first}") && key !== "no_answer") {
    throw new Error("Template must include {first}");
  }
  db.prepare(
    `INSERT INTO message_templates (key, body, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
  ).run(key, body, actorId, nowIso());
}

export function renderTemplate(
  key: string,
  vars: { first?: string; rep?: string; repPhone?: string },
  override?: string | null
): string {
  const first = (vars.first || "there").trim() || "there";
  const rep = (vars.rep || "").trim();
  const body = (override && override.trim()) || getTemplate(key);
  return body
    .replaceAll("{first}", first)
    .replaceAll("{name}", first)
    .replaceAll("{rep}", rep)
    .replaceAll("{rep_phone}", vars.repPhone || "");
}
