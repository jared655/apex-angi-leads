export type LeadStage = "unclaimed" | "claimed" | "no_answer" | "sold" | "lost" | "bad_phone";

/** Which new-leads inbox an unclaimed lead belongs to. Claimed leads keep the value for where they came from. */
export type LeadInbox = "angi" | "upload" | "website";

export type UserRole = "admin" | "rep";
export type UserStatus = "pending" | "active" | "disabled";

export type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  expo_push_token: string | null;
  created_at: string;
  role: UserRole;
  status: UserStatus;
  quo_number: string | null;
  quo_phone_number_id: string | null;
  quo_user_id: string | null;
  first_name: string | null;
  sign_name: string | null;
  notion_user_id: string | null;
};

export type LeadRow = {
  id: string;
  external_id: string;
  angi_url: string | null;
  customer_name: string;
  phone: string | null;
  email: string | null;
  address_line1: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  service: string | null;
  description: string | null;
  interview_json: string | null;
  angi_notice: string | null;
  raw_json: string | null;
  email_lookup_at: string | null;
  source: string;
  stage: LeadStage;
  claimed_by: string | null;
  claimed_at: string | null;
  needs_follow_up: number;
  follow_up_at: string | null;
  follow_up_date: string | null;
  follow_up_sent_at: string | null;
  sold_at: string | null;
  lost_at: string | null;
  created_at: string;
  imported_at: string;
  updated_at: string;
};

export type EventRow = {
  id: string;
  lead_id: string;
  user_id: string | null;
  type: string;
  note: string | null;
  created_at: string;
};

export type InterviewItem = { question: string; answer: string };

export type NormalizedLead = {
  externalId: string;
  angiUrl?: string | null;
  customerName: string;
  phone?: string | null;
  /** Every number on an uploaded row. `phone` stays the first one. */
  phones?: string[] | null;
  email?: string | null;
  addressLine1?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  service?: string | null;
  description?: string | null;
  interview?: InterviewItem[] | null;
  angiNotice?: string | null;
  rawJson?: string | null;
  raw?: unknown;
  source?: string;
  createdAt?: string | null;
};

export type PublicUser = {
  id: string;
  email: string;
  displayName: string;
  role?: UserRole;
  status?: UserStatus;
  firstName?: string | null;
  signName?: string | null;
  quoNumber?: string | null;
  quoPhoneNumberId?: string | null;
};

export type LeadEventPublic = {
  id: string;
  type: string;
  note: string | null;
  userId: string | null;
  userName: string | null;
  createdAt: string;
};

export type LeadPublic = {
  id: string;
  externalId: string;
  angiUrl: string | null;
  customerName: string;
  phone: string | null;
  /** Active numbers, first is the same as `phone`. Null when the viewer cannot see contact details. */
  phones: string[] | null;
  email: string | null;
  addressLine1: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  fullAddress: string | null;
  service: string | null;
  description: string | null;
  angiNotice: string | null;
  interview: InterviewItem[] | null;
  source: string;
  inbox: LeadInbox;
  /** True when the lead has no usable phone number (for example an email-only website lead). Never dialed. */
  noPhone?: boolean;
  callId: string | null;
  stage: LeadStage;
  claimedBy: string | null;
  claimedByName: string | null;
  claimedAt: string | null;
  needsFollowUp: boolean;
  followUpAt: string | null;
  followUpDate: string | null;
  followUpSentAt: string | null;
  soldAt: string | null;
  lostAt: string | null;
  createdAt: string;
  importedAt: string;
  updatedAt: string;
  events: LeadEventPublic[];
};

export type AppEvent =
  | { type: "lead.created"; leadId: string; inbox?: LeadInbox }
  | { type: "lead.updated"; leadId: string }
  | { type: "lead.claimed"; leadId: string; userId: string }
  | { type: "sync.completed"; inserted: number; skipped: number };
