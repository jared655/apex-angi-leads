import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, Platform } from "react-native";
import { ApiError, api, getApiBase } from "@/lib/api";
import { getToken } from "@/lib/storage";
import type { Lead } from "@/lib/types";
import { useAuth } from "./AuthContext";

type LeadsState = {
  unclaimed: Lead[];
  uploaded: Lead[];
  mine: Lead[];
  noAnswer: Lead[];
  bidSent: Lead[];
  archive: Lead[];
  callsTodayIds: string[];
  followUpNoAnswers: Record<string, number>;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  banner: string | null;
  clearBanner: () => void;
  refresh: () => Promise<void>;
  claim: (id: string) => Promise<Lead>;
  claimUploaded: () => Promise<{ claimed: number; leads: Lead[] }>;
  followUp: (id: string, note?: string) => Promise<Lead>;
  callOutcome: (id: string, body: { action: string; note?: string; date?: string }) => Promise<{ lead: Lead; sms?: { status: string; detail: string }; action: string; autoLost?: boolean; followUpDate?: string | null; followUpNoAnswerCount?: number }>;
  sold: (id: string, note?: string) => Promise<Lead>;
  lost: (id: string, note?: string) => Promise<Lead>;
  addNote: (id: string, note: string) => Promise<Lead>;
  getLead: (id: string) => Lead | undefined;
  loadLead: (id: string) => Promise<Lead>;
};

const LeadsContext = createContext<LeadsState | null>(null);

export function LeadsProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [unclaimed, setUnclaimed] = useState<Lead[]>([]);
  const [uploaded, setUploaded] = useState<Lead[]>([]);
  const [mine, setMine] = useState<Lead[]>([]);
  const [noAnswer, setNoAnswer] = useState<Lead[]>([]);
  const [bidSent, setBidSent] = useState<Lead[]>([]);
  const [archive, setArchive] = useState<Lead[]>([]);
  const [callsTodayIds, setCallsTodayIds] = useState<string[]>([]);
  const [followUpNoAnswers, setFollowUpNoAnswers] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const revision = useRef(-1);
  const inboxCount = useRef(0);
  const uploadedCount = useRef(0);

  const refresh = useCallback(async () => {
    if (!user) return;
    setRefreshing(true);
    try {
      const [inbox, pipeline, missed, bids, done, dialer, state] = await Promise.all([
        api<{ leads: Lead[] }>("/leads/unclaimed"),
        api<{ leads: Lead[] }>("/leads/mine"),
        api<{ leads: Lead[] }>("/leads/no-answer"),
        api<{ leads: Lead[] }>("/leads/bid-sent"),
        api<{ leads: Lead[] }>("/leads/archive"),
        api<{ callsToday?: { members?: Record<string, { leadId: string }> }; followupNoAnswers?: Record<string, { count: number }> }>("/dialer/state"),
        api<{ revision: number }>("/leads/sync-state"),
      ]);
      let uploadedLeads: Lead[] = [];
      try {
        uploadedLeads = (await api<{ leads: Lead[] }>("/leads/uploaded")).leads;
      } catch {
        uploadedLeads = inbox.leads.filter((lead) => isUploadedLead(lead));
      }
      const angiLeads = inbox.leads.filter((lead) => !isUploadedLead(lead));
      setUnclaimed(angiLeads);
      setUploaded(uploadedLeads);
      setMine(pipeline.leads);
      setNoAnswer(missed.leads);
      setBidSent(bids.leads);
      setArchive(done.leads);
      setCallsTodayIds(Object.keys(dialer.callsToday?.members || {}));
      const counts: Record<string, number> = {};
      for (const [id, row] of Object.entries(dialer.followupNoAnswers || {})) counts[id] = row.count;
      setFollowUpNoAnswers(counts);
      revision.current = state.revision;
      inboxCount.current = angiLeads.length;
      uploadedCount.current = uploadedLeads.length;
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load leads");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) {
      setUnclaimed([]);
      setUploaded([]);
      setMine([]);
      setNoAnswer([]);
      setBidSent([]);
      setArchive([]);
      setCallsTodayIds([]);
      setFollowUpNoAnswers({});
      return;
    }
    setLoading(true);
    void refresh();
  }, [user, refresh]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const state = await api<{ revision: number; unclaimed: number; unclaimedUploaded?: number }>("/leads/sync-state");
        if (cancelled) return;
        if (state.revision !== revision.current) {
          const previousInbox = inboxCount.current;
          const previousUploaded = uploadedCount.current;
          await refresh();
          if (state.unclaimed > previousInbox) {
            setBanner("New Angi lead in New Leads by Angi.");
          } else if ((state.unclaimedUploaded || 0) > previousUploaded) {
            setBanner("New leads in Uploaded Leads.");
          }
        }
      } catch {
        // keep last good data
      }
    };

    const interval = setInterval(() => void poll(), 2500);
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") void poll();
    });

    let source: EventSource | null = null;
    if (Platform.OS === "web" && typeof EventSource !== "undefined") {
      void (async () => {
        const token = await getToken();
        if (!token || cancelled) return;
        source = new EventSource(`${getApiBase()}/api/events?token=${encodeURIComponent(token)}`);
        source.onmessage = (event) => {
          try {
            const payload = JSON.parse(event.data) as { type?: string; revision?: number; inbox?: string };
            if (payload.type === "lead.created") {
              setBanner(payload.inbox === "upload" ? "New leads in Uploaded Leads." : "New Angi lead in New Leads by Angi.");
            }
            if (typeof payload.revision === "number" && payload.revision !== revision.current) {
              void refresh();
            }
          } catch {
            // ignore
          }
        };
      })();
    }

    return () => {
      cancelled = true;
      clearInterval(interval);
      sub.remove();
      source?.close();
    };
  }, [user, refresh]);

  const replaceLead = useCallback((lead: Lead) => {
    const swap = (list: Lead[]) => list.map((item) => (item.id === lead.id ? lead : item)).filter((item) => {
      return true;
    });
    setUnclaimed((list) => (lead.stage === "unclaimed" && !isUploadedLead(lead) ? upsert(swap(list), lead) : list.filter((item) => item.id !== lead.id)));
    setUploaded((list) => (lead.stage === "unclaimed" && isUploadedLead(lead) ? upsert(swap(list), lead) : list.filter((item) => item.id !== lead.id)));
    setMine((list) => (lead.stage === "claimed" && lead.claimedBy === user?.id ? upsert(list.filter((item) => item.id !== lead.id), lead) : list.filter((item) => item.id !== lead.id)));
    setNoAnswer((list) => (lead.stage === "no_answer" && lead.claimedBy === user?.id ? upsert(list.filter((item) => item.id !== lead.id), lead) : list.filter((item) => item.id !== lead.id)));
    setBidSent((list) => (lead.stage === "bid_sent" && lead.claimedBy === user?.id ? upsert(list.filter((item) => item.id !== lead.id), lead) : list.filter((item) => item.id !== lead.id)));
    setArchive((list) =>
      lead.stage === "sold" || lead.stage === "lost"
        ? upsert(list.filter((item) => item.id !== lead.id), lead)
        : list.filter((item) => item.id !== lead.id)
    );
  }, [user?.id]);

  const claim = useCallback(async (id: string) => {
    const data = await api<{ lead: Lead }>(`/leads/${id}/claim`, { method: "POST" });
    replaceLead(data.lead);
    return data.lead;
  }, [replaceLead]);

  const claimUploaded = useCallback(async () => {
    try {
      const data = await api<{ claimed: number; leads: Lead[] }>("/leads/uploaded/claim", {
        method: "POST",
        body: JSON.stringify({ count: 20 }),
      });
      await refresh();
      return data;
    } catch (err) {
      // The live API treats this path as "claim lead id uploaded" until the new route is deployed.
      if (!(err instanceof ApiError) || err.status !== 404) throw err;
    }
    const targets = uploaded.filter((lead) => isUploadedLead(lead)).slice(0, 20);
    const leads: Lead[] = [];
    for (const lead of targets) {
      try {
        const data = await api<{ lead: Lead }>(`/leads/${lead.id}/claim`, { method: "POST" });
        leads.push(data.lead);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) continue;
        await refresh();
        throw err;
      }
    }
    await refresh();
    return { claimed: leads.length, leads };
  }, [refresh, uploaded]);

  const followUp = useCallback(async (id: string, note?: string) => {
    const data = await api<{ lead: Lead }>(`/leads/${id}/follow-up`, {
      method: "POST",
      body: JSON.stringify({ note }),
    });
    replaceLead(data.lead);
    return data.lead;
  }, [replaceLead]);

  const callOutcome = useCallback(async (id: string, body: { action: string; note?: string; date?: string }) => {
    const data = await api<{ lead: Lead; sms?: { status: string; detail: string }; action: string; autoLost?: boolean; followUpDate?: string | null; followUpNoAnswerCount?: number }>(`/leads/${id}/call-outcome`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    replaceLead(data.lead);
    await refresh();
    return data;
  }, [replaceLead, refresh]);

  const sold = useCallback(async (id: string, note?: string) => {
    const data = await api<{ lead: Lead }>(`/leads/${id}/sold`, {
      method: "POST",
      body: JSON.stringify({ note }),
    });
    replaceLead(data.lead);
    return data.lead;
  }, [replaceLead]);

  const lost = useCallback(async (id: string, note?: string) => {
    const data = await api<{ lead: Lead }>(`/leads/${id}/lost`, {
      method: "POST",
      body: JSON.stringify({ note }),
    });
    replaceLead(data.lead);
    return data.lead;
  }, [replaceLead]);

  const addNote = useCallback(async (id: string, note: string) => {
    const data = await api<{ lead: Lead }>(`/leads/${id}/notes`, {
      method: "POST",
      body: JSON.stringify({ note }),
    });
    replaceLead(data.lead);
    return data.lead;
  }, [replaceLead]);

  const getLead = useCallback(
    (id: string) => [...unclaimed, ...uploaded, ...mine, ...noAnswer, ...bidSent, ...archive].find((lead) => lead.id === id),
    [unclaimed, uploaded, mine, noAnswer, bidSent, archive]
  );

  const loadLead = useCallback(async (id: string) => {
    const data = await api<{ lead: Lead }>(`/leads/${id}`);
    replaceLead(data.lead);
    return data.lead;
  }, [replaceLead]);

  const value = useMemo(
    () => ({
      unclaimed,
      uploaded,
      mine,
      noAnswer,
      bidSent,
      archive,
      callsTodayIds,
      followUpNoAnswers,
      loading,
      refreshing,
      error,
      banner,
      clearBanner: () => setBanner(null),
      refresh,
      claim,
      claimUploaded,
      followUp,
      callOutcome,
      sold,
      lost,
      addNote,
      getLead,
      loadLead,
    }),
    [unclaimed, uploaded, mine, noAnswer, bidSent, archive, callsTodayIds, followUpNoAnswers, loading, refreshing, error, banner, refresh, claim, claimUploaded, followUp, callOutcome, sold, lost, addNote, getLead, loadLead]
  );

  return <LeadsContext.Provider value={value}>{children}</LeadsContext.Provider>;
}

function isUploadedLead(lead: { inbox?: string; source?: string; externalId?: string }): boolean {
  if (lead.inbox === "upload") return true;
  if (lead.inbox === "angi") return false;
  const source = (lead.source || "").trim().toLowerCase();
  const external = (lead.externalId || "").trim().toLowerCase();
  return source === "csv" || external.startsWith("csv-");
}

function upsert(list: Lead[], lead: Lead): Lead[] {
  const without = list.filter((item) => item.id !== lead.id);
  return [lead, ...without];
}

export function useLeads(): LeadsState {
  const ctx = useContext(LeadsContext);
  if (!ctx) throw new Error("useLeads must be used within LeadsProvider");
  return ctx;
}
