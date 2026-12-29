import type { DatabaseSync } from "node:sqlite";

function columnExists(db: DatabaseSync, table: string, name: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((col) => col.name === name);
}

function addColumn(db: DatabaseSync, table: string, name: string, ddl: string): void {
  if (!columnExists(db, table, name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
  }
}

/** Additive only. Existing columns and rows stay. Safe to run on every boot. */
export function applyMigrations(db: DatabaseSync): void {
  addColumn(db, "users", "role", "TEXT NOT NULL DEFAULT 'rep'");
  addColumn(db, "users", "status", "TEXT NOT NULL DEFAULT 'active'");
  addColumn(db, "users", "quo_number", "TEXT");
  addColumn(db, "users", "quo_phone_number_id", "TEXT");
  addColumn(db, "users", "quo_user_id", "TEXT");
  addColumn(db, "users", "first_name", "TEXT");
  addColumn(db, "users", "sign_name", "TEXT");
  addColumn(db, "users", "notion_user_id", "TEXT");

  db.exec(`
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

CREATE TABLE IF NOT EXISTS lead_phones (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_key TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  bad_at TEXT,
  bad_by TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_lead_phones_lead ON lead_phones(lead_id);
CREATE INDEX IF NOT EXISTS idx_lead_phones_key ON lead_phones(phone_key);

CREATE TABLE IF NOT EXISTS app_invites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_type TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  link TEXT NOT NULL,
  message TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  platform TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id);
`);

  db.exec(`
INSERT INTO push_tokens (token, user_id, platform, updated_at)
SELECT expo_push_token, id, NULL, created_at
FROM users
WHERE expo_push_token IS NOT NULL AND TRIM(expo_push_token) != ''
ON CONFLICT(token) DO NOTHING
`);
  // Undo for Bad Phone Number: what the lead looked like before its last number was removed.
  addColumn(db, "lead_phones", "prev_lead_state", "TEXT");

  // Soft-delete stamp for the read-only lead export. Existing rows stay; nothing in the dialer sets this today.
  addColumn(db, "leads", "deleted_at", "TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_leads_updated_id ON leads(updated_at, id)");
}
