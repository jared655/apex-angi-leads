import bcrypt from "bcryptjs";
import { db, getSetting, nowIso, setSetting } from "./db.ts";

const DEFAULT_INVITE = "apex123";

const KNOWN: Record<
  string,
  { quoNumber: string; phoneNumberId: string; firstName: string; signName: string }
> = {
  user_jared: {
    quoNumber: "+14359903556",
    phoneNumberId: "PNzFMgKCa1",
    firstName: "Jared",
    signName: "Jared",
  },
  user_reuben: {
    quoNumber: "+12134147319",
    phoneNumberId: "PNpXKXvnDX",
    firstName: "Reuben",
    signName: "Reuben",
  },
};

export const FIRST_CONTACT_BODY =
  "Hi {first}, it's {rep} with APEX Drafting. I tried reaching you about your project request, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.";

export const FOLLOW_UP_BODY =
  "Hi {first}, this is {rep} with Apex Drafting. I wanted to follow up on your project and see how things are coming along. I'm happy to answer any questions or set up a quick call. Thank you!";

export const NO_ANSWER_BODY =
  "Hi {first}, it's {rep} with APEX Drafting. I tried reaching you about your project request, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.";

export const UPLOADED_NO_ANSWER_BODY =
  "Hi {first}, this is {rep} with APEX Drafting. We received your information from the building department regarding your recent permit. We specialize in permit-ready drafting and design, and we'd be glad to help you move your project forward. Do you currently have someone handling your plans, or would you like us to put together a quote for you?";

export const WEBSITE_NO_ANSWER_BODY =
  "Hi {first}, it's {rep} with APEX Drafting. I tried reaching you about the project request you sent through our website, sorry I missed you! Is there a good time today or tomorrow for a quick call? Feel free to just reply here.";

export const APP_INVITE_BODY =
  "Hi {name}, here's your APEX Leads app download: {link} Your invite code is {code}. On a computer, open the dialer: {dialer_link}";

function notionMap(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (process.env.NOTION_SALES_REP_MAP || "").split(",")) {
    const [appId, notionId] = pair.split(":").map((part) => part.trim());
    if (appId && notionId) out[appId] = notionId;
  }
  return out;
}

/** One-time fill so Jared's current line and name stay the same once per-user routines turn on. */
export function backfillKnownUsers(): void {
  if (getSetting("backfill_known_users_v1")) {
    ensureInvite();
    ensureTemplates();
    return;
  }
  const map = notionMap();
  for (const [id, info] of Object.entries(KNOWN)) {
    const row = db.prepare("SELECT id FROM users WHERE id = ?").get(id) as { id: string } | undefined;
    if (!row) continue;
    db.prepare(
      `UPDATE users SET
         role = 'admin',
         status = CASE WHEN status IS NULL OR status = '' THEN 'active' ELSE status END,
         quo_number = COALESCE(quo_number, ?),
         quo_phone_number_id = COALESCE(quo_phone_number_id, ?),
         first_name = COALESCE(NULLIF(first_name, ''), ?),
         sign_name = COALESCE(NULLIF(sign_name, ''), ?),
         notion_user_id = COALESCE(notion_user_id, ?)
       WHERE id = ?`
    ).run(info.quoNumber, info.phoneNumberId, info.firstName, info.signName, map[id] ?? null, id);
  }
  ensureInvite();
  ensureTemplates();
  setSetting("backfill_known_users_v1", nowIso());
}

export function ensureInvite(): void {
  if (!getSetting("invite_code_hash")) {
    setSetting("invite_code_hash", bcrypt.hashSync(DEFAULT_INVITE, 10));
    setSetting("invite_code_updated_at", nowIso());
    setSetting("invite_code_current", DEFAULT_INVITE);
  } else if (!getSetting("invite_code_current")) {
    setSetting("invite_code_current", DEFAULT_INVITE);
  }
}

export function ensureTemplates(): void {
  const insert = db.prepare(
    `INSERT INTO message_templates (key, body, updated_by, updated_at) VALUES (?, ?, 'system', ?)
     ON CONFLICT(key) DO NOTHING`
  );
  const ts = nowIso();
  insert.run("first_contact", FIRST_CONTACT_BODY, ts);
  insert.run("follow_up", FOLLOW_UP_BODY, ts);
  insert.run("no_answer", NO_ANSWER_BODY, ts);
  insert.run("uploaded_no_answer", UPLOADED_NO_ANSWER_BODY, ts);
  insert.run("website_no_answer", WEBSITE_NO_ANSWER_BODY, ts);
  insert.run("app_invite", APP_INVITE_BODY, ts);
  db.prepare(
    `UPDATE message_templates SET body = ?, updated_at = ?
     WHERE key = 'app_invite' AND updated_by = 'system' AND instr(body, '{dialer_link}') = 0`
  ).run(APP_INVITE_BODY, ts);
}

export function inviteMatches(code: string): boolean {
  ensureInvite();
  const hash = getSetting("invite_code_hash");
  if (!hash) return false;
  return bcrypt.compareSync(code, hash);
}

export function setInviteCode(code: string, actorId: string): void {
  setSetting("invite_code_hash", bcrypt.hashSync(code, 10));
  setSetting("invite_code_updated_at", nowIso());
  setSetting("invite_code_updated_by", actorId);
  setSetting("invite_code_current", code);
}

export function currentInviteCode(): string {
  ensureInvite();
  return getSetting("invite_code_current") || "";
}
