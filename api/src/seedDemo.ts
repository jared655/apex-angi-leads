import bcrypt from "bcryptjs";
import { db, nowIso } from "./db.ts";
import { insertNormalizedLead } from "./leads.ts";

const DEMO_ID = "user_demo_review";
const DEMO_EMAIL = "demo.rep@apexdrafting.local";

/** App Review demo rep. Created only when SEED_DEMO_ACCOUNT=1 and DEMO_ACCOUNT_PASSWORD is set. */
export function seedDemoAccount(): void {
  if (process.env.SEED_DEMO_ACCOUNT !== "1") return;
  const password = process.env.DEMO_ACCOUNT_PASSWORD || "";
  if (password.length < 8) {
    console.warn("[demo] SEED_DEMO_ACCOUNT=1 but DEMO_ACCOUNT_PASSWORD is missing or shorter than 8 characters");
    return;
  }
  const hash = bcrypt.hashSync(password, 10);
  const existing = db.prepare("SELECT id FROM users WHERE id = ?").get(DEMO_ID) as { id: string } | undefined;
  if (!existing) {
    db.prepare(
      `INSERT INTO users (
        id, email, password_hash, display_name, expo_push_token, created_at,
        role, status, quo_number, quo_phone_number_id, first_name, sign_name
      ) VALUES (?, ?, ?, 'Demo Rep', NULL, ?, 'rep', 'active', '+15555550199', 'PNdemo', 'Demo', 'Demo')`
    ).run(DEMO_ID, DEMO_EMAIL, hash, nowIso());
    console.log("[demo] created demo.rep@apexdrafting.local");
  } else {
    db.prepare("UPDATE users SET password_hash = ?, status = 'active', role = 'rep' WHERE id = ?").run(hash, DEMO_ID);
  }
  const already = db.prepare("SELECT COUNT(*) AS n FROM leads WHERE source = 'demo-review'").get() as { n: number };
  if (already.n) return;
  insertNormalizedLead({
    externalId: "demo-review-unclaimed",
    customerName: "Sample Homeowner",
    phone: "555-010-0199",
    email: "sample.homeowner@example.com",
    city: "Provo",
    state: "UT",
    service: "Addition plans",
    description: "Sample lead for app review. Not a real customer.",
    source: "demo-review",
    createdAt: nowIso(),
  });
}
