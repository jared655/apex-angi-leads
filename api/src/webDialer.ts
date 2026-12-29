import { findUserById } from "./auth.ts";
import { getAttempts, getCallsToday } from "./dialerState.ts";
import { lostAfter } from "./outcomes.ts";
import { isActiveAdmin, leadAccess } from "./access.ts";
import {
  claimLead,
  claimUploadedLeads,
  getLead,
  isUploadedLead,
  isThumbtackLead,
  isWebsiteLead,
  listArchive,
  listBidSent,
  listMine,
  listNoAnswer,
  listUnclaimed,
  listThumbtack,
  listUploaded,
  listWebsite,
  markLeadPhoneBad,
  restoreBadPhone,
  toPublicLead,
} from "./leads.ts";
import { getStoredPhone, listBadPhoneRecords } from "./phones.ts";
import { adminSeesAll } from "./flags.ts";
import { applyCallOutcome } from "./outcomes.ts";
import { normalizePhone } from "./quo.ts";
import { quoProxyList } from "./quoLookup.ts";
import type { LeadPublic } from "./types.ts";

export type DialerLead = {
  id: string;
  name: string;
  state: string | null;
  phone?: string | null;
  phones?: string[] | null;
  e164?: string | null;
  leadId?: string;
  badPhone?: boolean;
  badPhoneId?: string;
  leadMoved?: boolean;
  email?: string | null;
  address?: string | null;
  scope?: string | null;
  description?: string | null;
  stage?: string;
  listName: string;
  needsFollowUp?: boolean;
  followUpDate?: string | null;
  lastNote?: string | null;
  manualCallOk?: boolean;
  doNotContact?: boolean;
  /** No usable phone (email-only website lead). Shown flagged; never dialed. */
  noPhone?: boolean;
  skipReason?: string;
  inbox?: string;
  /** Where the lead came from, shown as a label on every lead: Angi, Website or Uploaded. */
  source?: string;
  noAnswerAttempts?: number;
  noAnswerLimit?: number;
  recentMessages?: Array<{ direction?: string; text?: string; at?: string; kind?: string }>;
};

type Session = {
  phase: string;
  running: boolean;
  dialList: string;
  selectedId: string | null;
  current: DialerLead | null;
  card: DialerLead | null;
  awaitingStatus: boolean;
  singleCall: boolean;
  /* Leads already dialed or skipped during this Start Dialer run, so a lead that
     stays in the same list after an outcome (Didn't Answer) is not redialed. */
  dialed: Set<string>;
  skipped: Set<string>;
  lastStatusResult: Record<string, unknown> | null;
  autoLost: Record<string, unknown> | null;
  todayLog: Array<Record<string, unknown>>;
};

const sessions = new Map<string, Session>();

function sessionFor(userId: string): Session {
  let row = sessions.get(userId);
  if (!row) {
    row = {
      phase: "idle",
      running: false,
      dialList: "no_answer",
      selectedId: null,
      current: null,
      card: null,
      awaitingStatus: false,
      singleCall: false,
      dialed: new Set(),
      skipped: new Set(),
      lastStatusResult: null,
      autoLost: null,
      todayLog: [],
    };
    sessions.set(userId, row);
  }
  return row;
}

export function resetWebDialerSessions(): void {
  sessions.clear();
}

const BUCKET_LABEL: Record<string, string> = {
  calls_today: "Calls for Today",
  no_answer: "Didn't Answer",
  follow_ups: "Follow Up",
  active: "Active",
  unclaimed: "New Leads by Angi",
  uploaded: "Uploaded Leads",
  uploaded_no_answer: "Uploaded Didn't Answer",
  website: "New Leads by Website",
  thumbtack: "New Leads by Thumbtack",
  website_no_answer: "Website Didn't Answer",
  sold: "Sold",
  lost: "Lost",
  bid_sent: "Bid Sent",
  bad_phone: "Bad Phone Number",
};

const SOURCE_LABEL: Record<string, string> = { angi: "Angi", website: "Website", upload: "Uploaded", thumbtack: "Thumbtack" };

function sourceLabel(inbox: string | undefined, source?: string | null): string {
  // Meta Instant Form leads share the Angi inbox internally; label them by their source.
  const raw = String(source || "").trim().toLowerCase();
  if (raw === "meta" || raw.startsWith("meta-") || raw === "facebook" || raw === "instagram") return "Meta";
  return SOURCE_LABEL[inbox || "angi"] || "Angi";
}

function mapLead(lead: LeadPublic, listName: string, limited: boolean, attempts?: Record<string, { count: number }>, attemptLimit?: number): DialerLead {
  if (limited) {
    return {
      id: lead.id,
      name: lead.customerName,
      state: lead.state,
      listName,
      stage: "unclaimed",
      manualCallOk: false,
      inbox: lead.inbox,
      source: sourceLabel(lead.inbox, lead.source),
      ...(lead.noPhone ? { noPhone: true } : {}),
    };
  }
  const note = lead.events?.find((event) => event.note)?.note || null;
  const phones = lead.phones?.length ? lead.phones : lead.phone ? [lead.phone] : [];
  const phone = phones[0] || lead.phone;
  return {
    id: lead.id,
    name: lead.customerName,
    state: lead.state,
    phone,
    phones,
    e164: normalizePhone(phone),
    email: lead.email,
    address: lead.fullAddress,
    scope: lead.service,
    description: lead.description,
    stage: lead.stage,
    listName,
    needsFollowUp: lead.needsFollowUp,
    followUpDate: lead.followUpDate,
    lastNote: note,
    manualCallOk: Boolean(normalizePhone(phone)),
    doNotContact: false,
    inbox: lead.inbox,
    source: sourceLabel(lead.inbox, lead.source),
    noAnswerAttempts: attempts?.[lead.id]?.count ?? 0,
    noAnswerLimit: attemptLimit ?? lostAfter(),
    ...(normalizePhone(phone) ? {} : { noPhone: true, skipReason: "no_phone" }),
  };
}

export function dialerLists(userId: string) {
  const calls = new Set(Object.keys(getCallsToday(userId).members || {}));
  const attempts = getAttempts(userId);
  const attemptLimit = lostAfter();
  const mine = listMine(userId);
  const noAnswerAll = listNoAnswer(userId);
  const bidSentAll = listBidSent(userId);
  const follow = mine.filter((lead) => lead.needsFollowUp && !calls.has(lead.id)).map((lead) => mapLead(lead, "follow_ups", false, attempts, attemptLimit));
  const today = mine.filter((lead) => calls.has(lead.id)).map((lead) => mapLead(lead, "calls_today", false, attempts, attemptLimit));
  const active = mine.filter((lead) => !lead.needsFollowUp).map((lead) => mapLead(lead, "active", false, attempts, attemptLimit));
  const rawUnclaimed = listUnclaimed(userId);
  const rawUploaded = listUploaded(userId);
  const rawWebsite = listWebsite(userId);
  const rawThumbtack = listThumbtack(userId);
  const unclaimed = rawUnclaimed.map((lead) => mapLead(lead, "unclaimed", true));
  const uploaded = rawUploaded.map((lead) => mapLead(lead, "uploaded", true));
  const website = rawWebsite.map((lead) => mapLead(lead, "website", true));
  const thumbtack = rawThumbtack.map((lead) => mapLead(lead, "thumbtack", true));
  /* One New Leads list: every source together, newest first, each lead labeled with its source.
     The per-source lists stay (the lead viewer and claim logic look leads up by source). */
  const newLeads = [
    ...rawUnclaimed.map((lead) => ({ at: lead.createdAt || "", row: mapLead(lead, "unclaimed", true) })),
    ...rawUploaded.map((lead) => ({ at: lead.createdAt || "", row: mapLead(lead, "uploaded", true) })),
    ...rawWebsite.map((lead) => ({ at: lead.createdAt || "", row: mapLead(lead, "website", true) })),
    ...rawThumbtack.map((lead) => ({ at: lead.createdAt || "", row: mapLead(lead, "thumbtack", true) })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((x) => x.row);
  return {
    new_leads: newLeads,
    unclaimed,
    uploaded,
    website,
    thumbtack,
    calls_today: today,
    /* One Didn't Answer list: Angi, Website and Uploaded together (most recently touched first), each labeled with its source. */
    no_answer: noAnswerAll.map((lead) => mapLead(lead, "no_answer", false, attempts, attemptLimit)),
    bid_sent: bidSentAll.map((lead) => mapLead(lead, "bid_sent", false, attempts, attemptLimit)),
    follow_ups: follow,
    active,
    sold: listArchive(userId, "sold").map((lead) => mapLead(lead, "sold", false, attempts, attemptLimit)),
    lost: listArchive(userId, "lost").map((lead) => mapLead(lead, "lost", false, attempts, attemptLimit)),
    bad_phone: badPhoneList(userId),
  };
}

function badPhoneList(userId: string): DialerLead[] {
  const seeAll = isActiveAdmin(userId) && adminSeesAll();
  return listBadPhoneRecords(userId, seeAll).map((row) => ({
    id: `bad:${row.id}`,
    leadId: row.leadId,
    name: row.name,
    state: row.state,
    phone: row.phone,
    phones: [row.phone],
    e164: normalizePhone(row.phone),
    listName: "bad_phone",
    stage: row.stage,
    manualCallOk: false,
    badPhone: true,
    badPhoneId: row.id,
    leadMoved: row.leadMoved,
    doNotContact: false,
  }));
}

function findListed(userId: string, leadId: string): DialerLead | null {
  const lists = dialerLists(userId);
  for (const rows of Object.values(lists)) {
    const hit = rows.find((lead) => lead.id === leadId && !lead.badPhone);
    if (hit) return hit;
  }
  return null;
}

async function cardFor(userId: string, lead: DialerLead): Promise<DialerLead> {
  const user = findUserById(userId);
  const history = await quoProxyList("messages", user?.quo_phone_number_id || "", lead.e164 || lead.phone || null);
  const recentMessages = (history.data as Array<Record<string, unknown>>).map((row) => ({
    kind: "text",
    direction: String(row.direction || "outgoing"),
    text: String(row.text || row.body || ""),
    at: String(row.createdAt || row.at || new Date().toISOString()),
  }));
  return { ...lead, recentMessages };
}

/* Leads Start Dialer would dial next: the selected list, this user's own leads
   only, with a phone number, not already dialed/skipped this run, and not the
   lead on the line right now. */
function dialQueue(userId: string, session: Session): DialerLead[] {
  const rows = dialerLists(userId)[session.dialList as keyof ReturnType<typeof dialerLists>] || [];
  const currentId = session.running && session.current ? session.current.id : null;
  return rows.filter(
    (lead) =>
      Boolean(lead.e164) &&
      lead.listName !== "unclaimed" &&
      !session.dialed.has(lead.id) &&
      !session.skipped.has(lead.id) &&
      lead.id !== currentId
  );
}

/* Pick the next lead (the one the browser already opened, if it is still a valid
   pick) and mark it as the lead to call. Returns false when the list is done. */
async function advanceToNext(userId: string, session: Session, preferId?: string | null): Promise<boolean> {
  const queue = dialQueue(userId, session);
  const next = (preferId && queue.find((lead) => lead.id === preferId)) || queue[0] || null;
  if (!next) {
    session.current = null;
    session.card = null;
    session.selectedId = null;
    session.phase = "idle";
    session.awaitingStatus = false;
    return false;
  }
  session.dialed.add(next.id);
  session.current = next;
  session.selectedId = next.id;
  session.singleCall = false;
  session.awaitingStatus = false;
  session.phase = "awaiting_tap";
  session.card = await cardFor(userId, next);
  return true;
}

export async function webDialerSnapshot(userId: string) {
  const session = sessionFor(userId);
  const user = findUserById(userId);
  const lists = dialerLists(userId);
  const counts = Object.fromEntries(Object.entries(lists).map(([key, rows]) => [key, rows.length]));
  let current = session.current;
  if (current) current = findListed(userId, current.id) || current;
  const queue = session.dialList === "bad_phone" ? [] : dialQueue(userId, session);
  const tel = current?.e164 ? `tel:${current.e164}` : null;
  if (session.phase === "ringing" && current?.e164 && user?.quo_phone_number_id) {
    const calls = await quoProxyList("calls", user.quo_phone_number_id, current.e164);
    const answered = (calls.data as Array<Record<string, unknown>>).some((row) => {
      const status = String(row.status || row.state || "").toLowerCase();
      return status === "answered" || status === "completed" || status === "in-progress";
    });
    if (answered) session.phase = "answered";
  }
  return {
    running: session.running,
    phase: session.phase,
    current,
    card: session.card,
    call: null,
    dialUrlPhone: tel,
    dialUrlDesktop: tel,
    countdownLeft: null,
    manualHold: false,
    queue,
    queueLength: queue.length,
    skippedCount: 0,
    skippedLeads: [],
    dialList: session.dialList,
    lists,
    counts,
    singleCall: session.singleCall,
    awaitingStatus: session.awaitingStatus,
    newUnclaimed: [],
    loginUser: user ? { id: user.id, name: user.display_name, displayName: user.display_name } : null,
    selectedId: session.selectedId,
    lastStatusResult: session.lastStatusResult,
    statusResult: session.lastStatusResult,
    autoLost: session.autoLost,
    lastError: null,
    dryRun: false,
    localMode: false,
    quoConfigured: true,
    todayLog: session.todayLog,
    inboundPopup: null,
  };
}

export async function webDialerLead(userId: string, leadId: string) {
  const row = getLead(leadId);
  if (!row) return { error: "Lead not found", status: 404 as const };
  const access = leadAccess(userId, row);
  if (access === "hidden") return { error: "Lead not found", status: 404 as const };
  const limited = access !== "full" || row.stage === "unclaimed";
  const pub = toPublicLead(row, userId);
  const listName =
    row.stage === "bad_phone"
      ? "bad_phone"
      : row.stage === "bid_sent"
        ? "bid_sent"
        : row.stage === "no_answer"
          ? "no_answer"
          : row.stage === "sold"
            ? "sold"
            : row.stage === "lost"
              ? "lost"
              : row.stage === "unclaimed"
                ? isUploadedLead(row) ? "uploaded" : isWebsiteLead(row) ? "website" : isThumbtackLead(row) ? "thumbtack" : "unclaimed"
                : row.needs_follow_up
                  ? "follow_ups"
                  : "active";
  const lead = mapLead(pub, listName, limited || row.stage === "unclaimed", getAttempts(userId), lostAfter());
  const card = limited ? lead : await cardFor(userId, lead);
  const closed = listName === "bad_phone" || listName === "sold" || listName === "lost";
  return {
    lead,
    card,
    bucket: lead.listName,
    bucketLabel: BUCKET_LABEL[lead.listName] || lead.listName,
    limited,
    readOnly: limited || closed,
  };
}

export async function webDialerBadPhone(userId: string, leadId: string, phone: string) {
  const row = getLead(leadId);
  if (!row) return { error: "Lead not found", status: 404 as const };
  if (leadAccess(userId, row) !== "full") return { error: "Lead not found", status: 404 as const };
  const marked = markLeadPhoneBad(leadId, userId, phone);
  if ("error" in marked) return { error: marked.error, status: marked.status as 400 | 404 | 409 };
  const session = sessionFor(userId);
  if (session.current?.id === leadId) {
    if (marked.leadMoved) {
      session.current = null;
      session.card = null;
      if (!session.awaitingStatus) session.phase = "idle";
    } else {
      const fresh = findListed(userId, leadId);
      if (fresh) session.current = fresh;
    }
  }
  const snap = await webDialerSnapshot(userId);
  return {
    ...snap,
    badPhoneResult: {
      leadId,
      removedPhone: marked.removedPhone,
      remaining: marked.remaining,
      leadMoved: marked.leadMoved,
    },
  };
}

export async function webDialerClaim(userId: string, leadId: string) {
  const result = claimLead(leadId, userId);
  if (!result.ok) return { error: "This lead was already claimed", status: 409 as const };
  const session = sessionFor(userId);
  const lead = mapLead(result.lead, "active", false);
  session.current = lead;
  session.selectedId = lead.id;
  session.dialList = "active";
  session.phase = "idle";
  return webDialerSnapshot(userId);
}

export async function webDialerClaimUploaded(userId: string, count = 20) {
  const result = claimUploadedLeads(userId, count);
  const session = sessionFor(userId);
  const busy = session.awaitingStatus || session.running || session.phase !== "idle";
  if (!busy && result.claimed > 0) {
    session.dialList = "active";
    session.current = null;
    session.selectedId = null;
  }
  const snap = await webDialerSnapshot(userId);
  return { ...snap, claimResult: { ok: true, claimed: result.claimed } };
}

export async function webDialerCall(userId: string, leadId: string) {
  const lead = findListed(userId, leadId);
  if (!lead?.e164) return { error: "This lead has no phone number", status: 400 as const };
  const session = sessionFor(userId);
  session.current = lead;
  session.selectedId = leadId;
  session.singleCall = true;
  session.phase = "ringing";
  session.awaitingStatus = true;
  session.card = await cardFor(userId, lead);
  session.todayLog.unshift({ name: lead.name, outcome: "dialed", ts: new Date().toISOString(), direction: "outgoing" });
  return webDialerSnapshot(userId);
}

export async function webDialerStatus(
  userId: string,
  body: { action?: string; leadId?: string; note?: string; date?: string; inbound?: boolean; nextLeadId?: string; manual?: boolean }
) {
  const leadId = String(body.leadId || sessionFor(userId).selectedId || "");
  if (!leadId) return { error: "No lead to update", status: 400 as const };
  const result = await applyCallOutcome(leadId, userId, {
    action: body.action,
    note: body.note,
    date: body.date,
    manual: Boolean(body.manual),
  });
  if ("error" in result) return result;
  const session = sessionFor(userId);
  session.lastStatusResult = result as unknown as Record<string, unknown>;
  session.autoLost = result.autoLost
    ? { name: result.lead.customerName, attempts: result.attempts, leadId }
    : null;
  /* A status on some other lead (inbound call, manual move) while the dialer is
     running must not disturb the call in progress. */
  const otherLead = session.running && session.current && session.current.id !== leadId;
  if (!otherLead) {
    session.awaitingStatus = false;
    session.phase = "idle";
    session.singleCall = false;
    session.current = null;
    session.card = null;
    if (session.running && !body.inbound) {
      await advanceToNext(userId, session, body.nextLeadId);
    }
  }
  const snap = await webDialerSnapshot(userId);
  return { ...snap, statusResult: result };
}

export function webDialerSelect(userId: string, leadId: string, list?: string) {
  const session = sessionFor(userId);
  if (list) session.dialList = list;
  if (leadId) {
    session.selectedId = leadId;
    const lead = findListed(userId, leadId);
    if (lead) session.current = lead;
  }
  return webDialerSnapshot(userId);
}

export async function webDialerRunning(userId: string, running: boolean, firstLeadId?: string | null) {
  const session = sessionFor(userId);
  if (!running) {
    session.running = false;
    session.phase = "idle";
    session.awaitingStatus = false;
    session.singleCall = false;
    return webDialerSnapshot(userId);
  }
  if (!session.running) {
    session.dialed = new Set();
    session.skipped = new Set();
    session.running = true;
    session.current = null;
    session.card = null;
    session.singleCall = false;
    session.awaitingStatus = false;
    session.phase = "idle";
    await advanceToNext(userId, session, firstLeadId);
  }
  return webDialerSnapshot(userId);
}

/* Skip the lead on the line (or up next) and move to the one after it. */
export async function webDialerSkip(userId: string, nextLeadId?: string | null) {
  const session = sessionFor(userId);
  if (session.running) {
    if (session.current) session.skipped.add(session.current.id);
    await advanceToNext(userId, session, nextLeadId);
  }
  return webDialerSnapshot(userId);
}

/* The browser opened the tel: link for the awaiting_tap lead: the call is out. */
export async function webDialerConfirmDial(userId: string) {
  const session = sessionFor(userId);
  if (session.phase === "awaiting_tap" && session.current && (session.running || session.singleCall)) {
    session.phase = "ringing";
    session.awaitingStatus = true;
    session.todayLog.unshift({ name: session.current.name, outcome: "dialed", ts: new Date().toISOString(), direction: "outgoing" });
  }
  return webDialerSnapshot(userId);
}

/** Undo a Bad Phone Number from the web dialer. */
export async function webDialerRestoreBadPhone(userId: string, phoneId: string) {
  const stored = getStoredPhone(phoneId);
  if (!stored) return { error: "That bad number was not found", status: 404 as const };
  const row = getLead(stored.lead_id);
  if (!row) return { error: "Lead not found", status: 404 as const };
  if (leadAccess(userId, row) !== "full" && !isActiveAdmin(userId)) return { error: "Lead not found", status: 404 as const };
  const restored = restoreBadPhone(phoneId, userId);
  if ("error" in restored) return { error: restored.error, status: restored.status as 404 | 409 };
  const snap = await webDialerSnapshot(userId);
  return {
    ...snap,
    restoreResult: {
      leadId: stored.lead_id,
      restoredPhone: restored.restoredPhone,
      leadRestored: restored.leadRestored,
      stage: restored.stage,
    },
  };
}
