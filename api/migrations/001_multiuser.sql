-- Additive migration for multi-employee APEX. Applied automatically from api/src/migrate.ts.
-- Do not drop or rename existing columns. Snapshot /data/apex.sqlite before deploying.

ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'rep';
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN quo_number TEXT;
ALTER TABLE users ADD COLUMN quo_phone_number_id TEXT;
ALTER TABLE users ADD COLUMN quo_user_id TEXT;
ALTER TABLE users ADD COLUMN first_name TEXT;
ALTER TABLE users ADD COLUMN sign_name TEXT;
ALTER TABLE users ADD COLUMN notion_user_id TEXT;

CREATE TABLE IF NOT EXISTS message_templates (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_templates (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_quo_number ON users(quo_number) WHERE quo_number IS NOT NULL;

-- Backfill (also done in code, once): 
-- user_jared  role=admin  quo +14359903556  PN PNzFMgKCa1  sign_name Jared
-- user_reuben role=admin  quo +12134147319  PN PNpXKXvnDX  sign_name Reuben
-- settings.invite_code_hash = bcrypt(invite). Default invite is apex123 until an admin changes it.
-- message_templates keys: first_contact, follow_up, no_answer
