import { db, nowIso } from "./db.ts";

export type PushTokenRow = {
  token: string;
  user_id: string;
  platform: string | null;
  updated_at: string;
};

const EXPO_TOKEN = /^(ExponentPushToken|ExpoPushToken)\[.+\]$/;

export function isExpoPushToken(token: string): boolean {
  return EXPO_TOKEN.test(token.trim());
}

export function ensurePushTokenTable(): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  platform TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id);
`);
  backfillLegacyUserTokens();
}

function backfillLegacyUserTokens(): void {
  const rows = db
    .prepare("SELECT id, expo_push_token FROM users WHERE expo_push_token IS NOT NULL AND TRIM(expo_push_token) != ''")
    .all() as { id: string; expo_push_token: string }[];
  const insert = db.prepare(
    `INSERT INTO push_tokens (token, user_id, platform, updated_at)
     VALUES (?, ?, NULL, ?)
     ON CONFLICT(token) DO NOTHING`
  );
  const ts = nowIso();
  for (const row of rows) {
    if (!isExpoPushToken(row.expo_push_token)) continue;
    insert.run(row.expo_push_token.trim(), row.id, ts);
  }
}

function writeLegacyToken(userId: string, token: string | null): void {
  db.prepare("UPDATE users SET expo_push_token = ? WHERE id = ?").run(token, userId);
}

export function registerPushToken(
  userId: string,
  token: string,
  platform?: string | null
): { ok: true } | { ok: false; error: string } {
  ensurePushTokenTable();
  const trimmed = token.trim();
  if (!trimmed) return { ok: false, error: "Push token is required" };
  if (!isExpoPushToken(trimmed)) return { ok: false, error: "Push token is not a valid Expo token" };
  const user = db.prepare("SELECT id FROM users WHERE id = ?").get(userId) as { id: string } | undefined;
  if (!user) return { ok: false, error: "Unauthorized" };

  db.prepare(
    `INSERT INTO push_tokens (token, user_id, platform, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET
       user_id = excluded.user_id,
       platform = COALESCE(excluded.platform, push_tokens.platform),
       updated_at = excluded.updated_at`
  ).run(trimmed, userId, platform?.trim() || null, nowIso());
  writeLegacyToken(userId, trimmed);
  return { ok: true };
}

export function unregisterPushToken(userId: string, token?: string | null): void {
  ensurePushTokenTable();
  const trimmed = token?.trim() || "";
  if (trimmed) {
    db.prepare("DELETE FROM push_tokens WHERE token = ? AND user_id = ?").run(trimmed, userId);
    const user = db.prepare("SELECT expo_push_token FROM users WHERE id = ?").get(userId) as
      | { expo_push_token: string | null }
      | undefined;
    if (user?.expo_push_token === trimmed) {
      const remaining = db
        .prepare("SELECT token FROM push_tokens WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(userId) as { token: string } | undefined;
      writeLegacyToken(userId, remaining?.token ?? null);
    }
    return;
  }
  db.prepare("DELETE FROM push_tokens WHERE user_id = ?").run(userId);
  writeLegacyToken(userId, null);
}

export function prunePushToken(token: string): void {
  ensurePushTokenTable();
  const trimmed = token.trim();
  if (!trimmed) return;
  db.prepare("DELETE FROM push_tokens WHERE token = ?").run(trimmed);
  db.prepare("UPDATE users SET expo_push_token = NULL WHERE expo_push_token = ?").run(trimmed);
}

export function listRegisteredPushTokens(): PushTokenRow[] {
  ensurePushTokenTable();
  const rows = db
    .prepare(
      `SELECT t.token, t.user_id, t.platform, t.updated_at
       FROM push_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE COALESCE(u.status, 'active') = 'active'`
    )
    .all() as PushTokenRow[];

  const seen = new Set(rows.map((row) => row.token));
  const legacy = db
    .prepare(
      `SELECT id AS user_id, expo_push_token AS token
       FROM users
       WHERE expo_push_token IS NOT NULL
         AND TRIM(expo_push_token) != ''
         AND COALESCE(status, 'active') = 'active'`
    )
    .all() as { user_id: string; token: string }[];
  for (const row of legacy) {
    if (seen.has(row.token) || !isExpoPushToken(row.token)) continue;
    rows.push({ token: row.token, user_id: row.user_id, platform: null, updated_at: nowIso() });
    seen.add(row.token);
  }
  return rows;
}

export function listPushTokensForUser(userId: string): string[] {
  return listRegisteredPushTokens()
    .filter((row) => row.user_id === userId)
    .map((row) => row.token);
}

export function clearPushTokensForUser(userId: string): void {
  unregisterPushToken(userId, null);
}
