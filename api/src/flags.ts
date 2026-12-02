/** Feature flags. Defaults keep today's Jared/Reuben behavior unless noted. */

function raw(name: string): string | undefined {
  const v = process.env[name];
  if (v == null) return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
}

export function envOn(name: string, defaultOn: boolean): boolean {
  const v = raw(name);
  if (v == null) return defaultOn;
  return ["1", "true", "yes", "on", "live"].includes(v.toLowerCase());
}

export type RoutineMode = "off" | "log" | "live";

/** off = today's 9 AM send. log = send as today and attach a per-owner plan. live = send per owner. */
export function routineMode(): RoutineMode {
  const v = (raw("PER_USER_ROUTINES") || "off").toLowerCase();
  if (v === "live" || v === "log" || v === "off") return v;
  return "off";
}

/** Admin-only on follow-up run / import / sync / automation. On by default: Jared and Reuben are admins, so their calls still work. */
export function adminGuards(): boolean {
  return envOn("ADMIN_GUARDS", true);
}

/** Reps get name + state only on unclaimed leads. Admins are unchanged. */
export function redactUnclaimedForReps(): boolean {
  return envOn("REDACT_UNCLAIMED", true);
}

/** Reps cannot open another rep's lead. Admins keep today's visibility unless ADMIN_SEE_ALL=1. */
export function scopeLeadsToOwner(): boolean {
  return envOn("SCOPE_LEADS_TO_OWNER", true);
}

/** Admins see every lead's contact details. Off keeps today's redaction for leads they do not own. */
export function adminSeesAll(): boolean {
  return envOn("ADMIN_SEE_ALL", false);
}

/** Shared invite onboarding. Off until Jared turns it on. */
export function onboardingEnabled(): boolean {
  return envOn("MULTIUSER_ONBOARDING", false);
}

/** When on, new accounts stay pending until an admin approves them. */
export function onboardingRequiresApproval(): boolean {
  return envOn("ONBOARDING_REQUIRES_APPROVAL", false);
}

/** 8:30 America/Denver Calls for Today move. Off: the Windows task remains the mover. */
export function serverCallsToday(): boolean {
  return envOn("SERVER_CALLS_TODAY", false);
}

export function loginRateLimitEnabled(): boolean {
  return envOn("LOGIN_RATE_LIMIT", true);
}

/** Send Quo `from` as a PN id. Off: keep sending E.164, which is what production does today. */
export function quoUsePhoneNumberId(): boolean {
  return envOn("QUO_FROM_USE_PHONE_NUMBER_ID", false);
}

export function flagSnapshot(): Record<string, string | boolean> {
  return {
    adminGuards: adminGuards(),
    redactUnclaimed: redactUnclaimedForReps(),
    scopeLeadsToOwner: scopeLeadsToOwner(),
    adminSeesAll: adminSeesAll(),
    onboarding: onboardingEnabled(),
    onboardingRequiresApproval: onboardingRequiresApproval(),
    perUserRoutines: routineMode(),
    serverCallsToday: serverCallsToday(),
    loginRateLimit: loginRateLimitEnabled(),
    quoFromUsePhoneNumberId: quoUsePhoneNumberId(),
  };
}
