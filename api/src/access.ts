import { findUserById } from "./auth.ts";
import { adminGuards, adminSeesAll, scopeLeadsToOwner } from "./flags.ts";
import type { LeadRow } from "./types.ts";

export function isActiveAdmin(userId: string): boolean {
  const user = findUserById(userId);
  return Boolean(user && user.role === "admin" && user.status === "active");
}

/** Null means the caller may continue. */
export function adminOnly(userId: string | null): { error: string; status: 401 | 403 } | null {
  if (!userId) return { error: "Unauthorized", status: 401 };
  if (!adminGuards()) return null;
  if (!isActiveAdmin(userId)) return { error: "Admin only", status: 403 };
  return null;
}

export function leadAccess(viewerId: string, lead: LeadRow): "full" | "redacted" | "hidden" {
  const viewer = findUserById(viewerId);
  const admin = viewer?.role === "admin" && viewer.status === "active";
  if (admin && adminSeesAll()) return "full";
  if (!scopeLeadsToOwner() || admin) {
    if (!lead.claimed_by || lead.stage === "unclaimed" || lead.claimed_by === viewerId) return "full";
    return "redacted";
  }
  if (viewer?.role === "rep") {
    if (lead.stage === "unclaimed" || !lead.claimed_by) return "redacted";
    if (lead.claimed_by === viewerId) return "full";
    return "hidden";
  }
  if (!lead.claimed_by || lead.claimed_by === viewerId) return "full";
  return "redacted";
}
