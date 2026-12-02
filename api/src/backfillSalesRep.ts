/**
 * One-time backfill: for every lead claimed in the app, fill the matching Customer Pipeline
 * row's empty "Sales Rep" with the claimer and "Sales Rep Assigned" with the app's claimed_at.
 * Never overwrites a Sales Rep that is already set.
 *
 *   npx tsx src/backfillSalesRep.ts            # dry run (default): lists what would change
 *   npx tsx src/backfillSalesRep.ts --apply    # writes to Notion
 */
import { db } from "./db.ts";
import { loadSalesRepConfig, normalizePhone, syncSalesRepForLead } from "./notionSalesRep.ts";

const apply = process.argv.includes("--apply");
const cfg = loadSalesRepConfig();
if (!cfg.token) {
  console.error("NOTION_TOKEN is not set");
  process.exit(1);
}

const leads = db
  .prepare(
    `SELECT id, customer_name, phone, email, claimed_by, claimed_at FROM leads
      WHERE claimed_by IS NOT NULL AND claimed_at IS NOT NULL AND source != 'seed'
      ORDER BY claimed_at`
  )
  .all() as { id: string; customer_name: string; phone: string | null; email: string | null; claimed_by: string; claimed_at: string }[];

// A phone claimed by different users is ambiguous: report it, don't guess.
const claimersByPhone = new Map<string, Set<string>>();
for (const l of leads) {
  const p = normalizePhone(l.phone);
  if (!claimersByPhone.has(p)) claimersByPhone.set(p, new Set());
  claimersByPhone.get(p)!.add(l.claimed_by);
}

const seen = new Set<string>();
const report: Record<string, { name: string; phone: string | null; by: string; claimedAt: string; pages?: string[] }[]> = {
  updated: [],
  already_set: [],
  no_match: [],
  ambiguous: [],
  other: [],
  error: [],
};
for (const l of leads) {
  const p = normalizePhone(l.phone);
  if (seen.has(p)) continue; // earliest claim per phone wins
  seen.add(p);
  const entry = { name: l.customer_name, phone: l.phone, by: l.claimed_by, claimedAt: l.claimed_at };
  if ((claimersByPhone.get(p)?.size ?? 0) > 1) {
    report.ambiguous.push({ ...entry, by: [...claimersByPhone.get(p)!].join("+") });
    continue;
  }
  try {
    // Historical claims: fill Sales Rep only; do not stamp stale Last Contacted / Follow Up dates.
    const out = await syncSalesRepForLead({ phone: l.phone, customer_name: l.customer_name, email: l.email }, l.claimed_by, l.claimed_at, cfg, fetch, { dryRun: !apply, setContactDates: false });
    if (out.kind === "updated") report.updated.push({ ...entry, pages: out.pageIds });
    else if (out.kind === "already_set") report.already_set.push(entry);
    else if (out.kind === "no_match") report.no_match.push(entry);
    else report.other.push({ ...entry, by: `${l.claimed_by} (${out.kind})` });
  } catch (err) {
    report.error.push({ ...entry, by: `${l.claimed_by}: ${err instanceof Error ? err.message : err}` });
  }
  await new Promise((r) => setTimeout(r, 350)); // stay under Notion's ~3 req/s
}
console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", counts: Object.fromEntries(Object.entries(report).map(([k, v]) => [k, v.length])), report }));
