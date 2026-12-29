import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { backfillKnownUsers, inviteMatches } from "./backfill.ts";
import { db, nowIso } from "./db.ts";
import { loginRateLimitEnabled, onboardingEnabled, onboardingRequiresApproval } from "./flags.ts";
import type { PublicUser, UserRow, UserStatus } from "./types.ts";

function normalizeLoginPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("+")) {
    const digits = trimmed.slice(1).replace(/\D/g, "");
    if (digits.length >= 10 && digits.length <= 15) return `+${digits}`;
    return null;
  }
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

export const DEV_JWT_SECRET = "apex-drafting-dev-secret-change-me";

export function jwtSecret(): string {
  return process.env.JWT_SECRET || DEV_JWT_SECRET;
}

export function assertProductionJwtSecret(): void {
  if (process.env.NODE_ENV !== "production") return;
  const secret = process.env.JWT_SECRET;
  if (!secret || secret === DEV_JWT_SECRET) {
    throw new Error("JWT_SECRET must be set to a unique value in production (no dev fallback).");
  }
}

function jwtExpires(): jwt.SignOptions["expiresIn"] {
  return (process.env.JWT_EXPIRES || "30d") as jwt.SignOptions["expiresIn"];
}

export const SEED_USERS = [
  {
    id: "user_jared",
    email: process.env.USER_JARED_EMAIL || "jared@apexdrafting.local",
    password: process.env.USER_JARED_PASSWORD || "ApexJared1!",
    displayName: process.env.USER_JARED_NAME || "Jared",
  },
  {
    id: "user_reuben",
    email: process.env.USER_REUBEN_EMAIL || "reuben@apexdrafting.local",
    password: process.env.USER_REUBEN_PASSWORD || "ApexReuben1!",
    displayName: process.env.USER_REUBEN_NAME || "Reuben",
  },
] as const;

export function seedUsers(): void {
  const insert = db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, expo_push_token, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT(email) DO UPDATE SET
       password_hash = excluded.password_hash`
  );

  for (const user of SEED_USERS) {
    const existing = db.prepare("SELECT id, display_name FROM users WHERE email = ?").get(user.email) as
      | { id: string; display_name: string }
      | undefined;
    const hash = bcrypt.hashSync(user.password, 10);
    if (existing) {
      db.prepare("UPDATE users SET password_hash = ? WHERE email = ?").run(hash, user.email);
      continue;
    }
    insert.run(user.id, user.email.toLowerCase(), hash, user.displayName, nowIso());
  }
  backfillKnownUsers();
}

export function toPublicUser(row: UserRow, opts?: { includeLine?: boolean }): PublicUser {
  const base: PublicUser = {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role || "rep",
    status: row.status || "active",
    firstName: row.first_name,
    signName: row.sign_name,
  };
  if (opts?.includeLine) {
    base.quoNumber = row.quo_number;
    base.quoPhoneNumberId = row.quo_phone_number_id;
  }
  return base;
}

export function findUserByEmail(email: string): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase()) as UserRow | undefined;
}

export function findUserById(id: string): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
}

export function listUsers(): UserRow[] {
  return db.prepare("SELECT * FROM users ORDER BY display_name").all() as UserRow[];
}

export type LoginResult =
  | { ok: true; user: UserRow }
  | { ok: false; error: string; status: number };

export function verifyLogin(identifier: string, password: string): LoginResult {
  const ident = identifier.trim();
  if (!ident || !password) return { ok: false, error: "Login and password are required", status: 400 };
  const emailUser = ident.includes("@") ? findUserByEmail(ident) : undefined;
  const phone = normalizeLoginPhone(ident);
  const phoneUser = phone
    ? (db.prepare("SELECT * FROM users WHERE quo_number = ?").get(phone) as UserRow | undefined)
    : undefined;
  let user = emailUser || phoneUser;
  if (!user && !ident.includes("@") && !phone) {
    const matches = db
      .prepare("SELECT * FROM users WHERE lower(display_name) = lower(?) OR lower(first_name) = lower(?)")
      .all(ident, ident) as UserRow[];
    if (matches.length > 1) {
      return { ok: false, error: "That name matches more than one person. Sign in with your Quo number.", status: 409 };
    }
    user = matches[0];
  }
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return { ok: false, error: "Invalid login or password", status: 401 };
  }
  if (user.status === "disabled") return { ok: false, error: "This account is deactivated", status: 403 };
  if (user.status === "pending") return { ok: false, error: "This account is waiting for an admin to approve it", status: 403 };
  return { ok: true, user };
}

export function signToken(user: UserRow): string {
  return jwt.sign({ sub: user.id, email: user.email, role: user.role || "rep" }, jwtSecret(), { expiresIn: jwtExpires() });
}

export function verifyToken(token: string): { sub: string; email: string; role?: string } | null {
  try {
    return jwt.verify(token, jwtSecret()) as { sub: string; email: string; role?: string };
  } catch {
    return null;
  }
}

const loginHits = new Map<string, number[]>();

function rateMax(): number {
  const n = Number(process.env.LOGIN_RATE_LIMIT_MAX || 8);
  return Number.isFinite(n) && n > 0 ? n : 8;
}

function rateWindowMs(): number {
  const n = Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
  return Number.isFinite(n) && n > 0 ? n : 15 * 60 * 1000;
}

export function loginRateKey(identifier: string, ip: string): string {
  return `${ip || "unknown"}|${identifier.trim().toLowerCase()}`;
}

export function loginIsLimited(identifier: string, ip: string): boolean {
  if (!loginRateLimitEnabled()) return false;
  const now = Date.now();
  const windowMs = rateWindowMs();
  const keys = [ip || "unknown", loginRateKey(identifier, ip)];
  return keys.some((key) => {
    const recent = (loginHits.get(key) || []).filter((t) => now - t < windowMs);
    loginHits.set(key, recent);
    return recent.length >= rateMax();
  });
}

export function loginRateFail(identifier: string, ip: string): void {
  if (!loginRateLimitEnabled()) return;
  const now = Date.now();
  for (const key of [ip || "unknown", loginRateKey(identifier, ip)]) {
    const recent = loginHits.get(key) || [];
    recent.push(now);
    loginHits.set(key, recent);
  }
}

export function loginRateClear(identifier: string, ip: string): void {
  loginHits.delete(ip || "unknown");
  loginHits.delete(loginRateKey(identifier, ip));
}

export function resetLoginRateLimits(): void {
  loginHits.clear();
}

/** Shared key so admin-desk attempts share the existing per-IP rate limit. */
export const ADMIN_LOGIN_IDENTIFIER = "admin";

export function constantTimeEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function findJaredAdmin(): UserRow | undefined {
  const byId = findUserById("user_jared");
  if (byId && (byId.role || "rep") === "admin") return byId;
  const matches = db
    .prepare("SELECT * FROM users WHERE lower(display_name) = lower(?) AND role = 'admin' ORDER BY id")
    .all("Jared") as UserRow[];
  return matches[0];
}

export function verifyAdminPassword(password: string): LoginResult {
  if (!password) return { ok: false, error: "Password is required", status: 400 };
  const expected = process.env.ADMIN_PASSWORD ?? "";
  if (!expected) return { ok: false, error: "Admin sign-in is not configured", status: 503 };
  if (!constantTimeEqual(password, expected)) {
    return { ok: false, error: "Invalid password", status: 401 };
  }
  const user = findJaredAdmin();
  if (!user) return { ok: false, error: "Admin user is not set up", status: 500 };
  if (user.status === "disabled") return { ok: false, error: "This account is deactivated", status: 403 };
  if (user.status === "pending") return { ok: false, error: "This account is waiting for an admin to approve it", status: 403 };
  return { ok: true, user };
}

export function repSignName(userId: string): string {
  const user = findUserById(userId);
  const signed = (user?.sign_name || user?.first_name || "").trim();
  if (signed) return signed.split(/\s+/)[0] || signed;
  if (userId === "user_jared") return "Jared";
  if (userId === "user_reuben") return "Reuben";
  return "";
}

export type OnboardingProfile = {
  name: string;
  quoNumber: string;
  phoneNumberId: string;
  quoUserId: string | null;
};

export function signOnboardingToken(profile: OnboardingProfile): string {
  return jwt.sign({ purpose: "onboarding", ...profile }, jwtSecret(), { expiresIn: "20m" });
}

export function readOnboardingToken(token: string): OnboardingProfile | null {
  try {
    const payload = jwt.verify(token, jwtSecret()) as OnboardingProfile & { purpose?: string };
    if (payload.purpose !== "onboarding") return null;
    if (!payload.name || !payload.quoNumber || !payload.phoneNumberId) return null;
    return {
      name: payload.name,
      quoNumber: payload.quoNumber,
      phoneNumberId: payload.phoneNumberId,
      quoUserId: payload.quoUserId || null,
    };
  } catch {
    return null;
  }
}

export function assertInvite(code: string): { ok: true } | { ok: false; error: string; status: number } {
  if (!onboardingEnabled()) return { ok: false, error: "Employee signup is not enabled yet", status: 403 };
  const invite = String(code || "").trim();
  if (!invite || !inviteMatches(invite)) return { ok: false, error: "Invite code is not valid", status: 401 };
  return { ok: true };
}

export function createEmployeeAccount(
  profile: OnboardingProfile,
  password: string
): { ok: true; user: UserRow; pending?: boolean } | { ok: false; error: string; status: number } {
  if (!onboardingEnabled()) return { ok: false, error: "Employee signup is not enabled yet", status: 403 };
  if (password.length < 8) return { ok: false, error: "Password must be at least 8 characters", status: 400 };
  const existing = db.prepare("SELECT id FROM users WHERE quo_number = ?").get(profile.quoNumber) as { id: string } | undefined;
  if (existing) return { ok: false, error: "That Quo number already has an account", status: 409 };
  const first = profile.name.trim().split(/\s+/)[0] || profile.name.trim();
  const status: UserStatus = onboardingRequiresApproval() ? "pending" : "active";
  const id = `user_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const email = `quo.${profile.quoNumber.replace(/\D/g, "")}@reps.apexdrafting.local`;
  db.prepare(
    `INSERT INTO users (
      id, email, password_hash, display_name, expo_push_token, created_at,
      role, status, quo_number, quo_phone_number_id, quo_user_id, first_name, sign_name
    ) VALUES (?, ?, ?, ?, NULL, ?, 'rep', ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    email,
    bcrypt.hashSync(password, 10),
    profile.name.trim(),
    nowIso(),
    status,
    profile.quoNumber,
    profile.phoneNumberId,
    profile.quoUserId,
    first,
    first
  );
  const user = findUserById(id);
  if (!user) return { ok: false, error: "Could not create the account", status: 500 };
  return { ok: true, user, pending: status === "pending" };
}

export function setUserStatus(userId: string, status: UserStatus): UserRow | null {
  if (status !== "active" && status !== "disabled" && status !== "pending") return null;
  db.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, userId);
  return findUserById(userId) ?? null;
}

export function setUserRole(userId: string, role: "admin" | "rep"): UserRow | null {
  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, userId);
  return findUserById(userId) ?? null;
}

export function setUserPassword(userId: string, password: string): boolean {
  if (password.length < 8) return false;
  const result = db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(bcrypt.hashSync(password, 10), userId);
  return result.changes === 1;
}

export function deleteOwnAccount(userId: string, password: string): { ok: true } | { ok: false; error: string; status: number } {
  const user = findUserById(userId);
  if (!user) return { ok: false, error: "Unauthorized", status: 401 };
  if (!bcrypt.compareSync(password, user.password_hash)) return { ok: false, error: "Password did not match", status: 403 };
  const retired = `deleted.${user.id}@deleted.apexdrafting.local`;
  db.prepare(
    `UPDATE users SET status = 'disabled', expo_push_token = NULL, email = ?, password_hash = ?, quo_number = NULL WHERE id = ?`
  ).run(retired, bcrypt.hashSync(randomUUID(), 10), userId);
  db.prepare("DELETE FROM push_tokens WHERE user_id = ?").run(userId);
  return { ok: true };
}

export function updateDisplayName(userId: string, displayName: string): UserRow {
  db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName.trim(), userId);
  const user = findUserById(userId);
  if (!user) throw new Error("User not found");
  return user;
}

export function savePushToken(userId: string, token: string | null): void {
  db.prepare("UPDATE users SET expo_push_token = ? WHERE id = ?").run(token, userId);
}
