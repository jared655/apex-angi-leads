import { useEffect, useState } from "react";
import { useLocalSearchParams } from "expo-router";
import * as Linking from "expo-linking";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Badge, Button } from "@/components/Ui";
import { useAuth } from "@/context/AuthContext";
import { useLeads } from "@/context/LeadsContext";
import { api, ApiError } from "@/lib/api";
import { formatWhen, leadSourceLabel } from "@/lib/format";
import { colors } from "@/lib/theme";
import type { Lead } from "@/lib/types";

export default function LeadDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { user } = useAuth();
  const { getLead, loadLead, claim, callOutcome, addNote, followUpNoAnswers } = useLeads();
  const [lead, setLead] = useState<Lead | undefined>(id ? getLead(id) : undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [actionNote, setActionNote] = useState("");
  const [followDate, setFollowDate] = useState("");
  const [texts, setTexts] = useState<Array<{ id?: string; text?: string; body?: string; createdAt?: string; direction?: string }>>([]);
  const [outcomeNote, setOutcomeNote] = useState<string | null>(null);

  useEffect(() => {
    if (!id) return;
    void loadLead(id)
      .then(async (next) => {
        setLead(next);
        if (next.stage !== "unclaimed" && next.phone) {
          try {
            const history = await api<{ data?: Array<{ id?: string; text?: string; body?: string; createdAt?: string; direction?: string }> }>(`/leads/${id}/messages`);
            setTexts(history.data || []);
          } catch {
            setTexts([]);
          }
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Lead not found"));
  }, [id, loadLead]);

  async function run(fn: () => Promise<Lead>) {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      setLead(next);
      setActionNote("");
      setNote("");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Action failed");
      if (id) {
        try {
          setLead(await loadLead(id));
        } catch {
          // keep current
        }
      }
    } finally {
      setBusy(false);
    }
  }

  function askBadPhone(phone: string) {
    if (!lead) return;
    const only = leadPhones(lead).length <= 1;
    Alert.alert(
      "Bad phone number",
      only
        ? `Remove ${phone} from ${lead.customerName}? This is the only number, so they move to Bad Phone Number and out of the calling lists. No text is sent.`
        : `Remove ${phone} from ${lead.customerName}? They stay in this list with the other numbers. No text is sent.`,
      [
        { text: "Back", style: "cancel" },
        { text: "Confirm — Bad phone number", style: "destructive", onPress: () => void confirmBadPhone(phone) },
      ]
    );
  }

  async function confirmBadPhone(phone: string) {
    if (!lead) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ lead: Lead; leadMoved: boolean }>(`/leads/${lead.id}/bad-phone`, {
        method: "POST",
        body: JSON.stringify({ phone }),
      });
      setLead(result.lead);
      setOutcomeNote(result.leadMoved ? `${result.lead.customerName} moved to Bad Phone Number.` : `Removed ${phone}. The other numbers are still on this lead.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not mark that number.");
    } finally {
      setBusy(false);
    }
  }

  async function runOutcome(action: string, date?: string) {
    if (!lead) return;
    setBusy(true);
    setError(null);
    try {
      const result = await callOutcome(lead.id, { action, note: actionNote || undefined, date });
      setLead(result.lead);
      const sms = result.sms?.status === "sent" ? " Text sent." : result.sms?.status === "skipped" ? " No text sent." : "";
      setOutcomeNote(`${result.autoLost ? "Moved to Lost after 10 misses." : result.lead.stage === "bid_sent" && (result.action === "didnt_answer" || result.action === "no_answer") ? "Didn't answer. They stay in Bid Sent." : `Marked ${result.action}.`}${sms}`);
      setActionNote("");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  if (!lead) {
    return (
      <View style={styles.center}>
        {error ? <Text style={styles.error}>{error}</Text> : <ActivityIndicator color={colors.navy} />}
      </View>
    );
  }

  const mine = lead.claimedBy === user?.id;
  const uploaded = lead.inbox === "upload" || (lead.source || "").toLowerCase() === "csv" || (lead.externalId || "").toLowerCase().startsWith("csv-");
  const location = lead.fullAddress || [lead.city, lead.state, lead.zip].filter(Boolean).join(", ");

  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <Text style={styles.kicker}>{lead.stage === "unclaimed" ? (uploaded ? "Uploaded lead" : `${leadSourceLabel(lead.source)} lead`) : lead.service || (uploaded ? "Uploaded lead" : `${leadSourceLabel(lead.source)} lead`)}</Text>
        <Text style={styles.name}>{lead.customerName}</Text>
        <View style={styles.badges}>
          {lead.stage === "unclaimed" ? <Badge label={uploaded ? "Uploaded Leads" : "New Leads by Angi"} tone="brass" /> : null}
          {lead.stage === "claimed" ? <Badge label={lead.needsFollowUp ? "Follow up" : "Active"} tone={lead.needsFollowUp ? "warn" : "info"} /> : null}
          {lead.stage === "no_answer" ? <Badge label="Didn't answer" tone="warn" /> : null}
          {lead.stage === "bid_sent" ? <Badge label="Bid Sent" tone="info" /> : null}
          {lead.stage === "sold" ? <Badge label="Sold" tone="success" /> : null}
          {lead.stage === "lost" ? <Badge label="Lost" tone="danger" /> : null}
          {lead.stage === "bad_phone" ? <Badge label="Bad Phone Number" tone="danger" /> : null}
        </View>
      </View>

      <View style={styles.card}>
        {leadPhones(lead).length ? (
          <View style={styles.rowItem}>
            <Text style={styles.rowLabel}>Phone</Text>
            {leadPhones(lead).map((phone) => (
              <View key={phone} style={styles.phoneLine}>
                <Pressable onPress={() => Linking.openURL(`tel:${phone}`)}>
                  <Text style={[styles.rowValue, styles.link]}>{phone}</Text>
                </Pressable>
                {mine || user?.role === "admin" ? (
                  <Pressable onPress={() => askBadPhone(phone)} disabled={busy}>
                    <Text style={styles.badPhone}>Bad phone number</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        ) : (
          <Row label="Phone" value={lead.phone} />
        )}
        <Row label="Email" value={lead.email} onPress={lead.email ? () => Linking.openURL(`mailto:${lead.email}`) : undefined} />
        <Row label="Address" value={location} />
        <Row label={leadSourceLabel(lead.source) === "Angi" ? "Angi ID" : "Lead ID"} value={lead.externalId} />
        {lead.angiUrl ? <Row label="Angi URL" value={lead.angiUrl} onPress={() => Linking.openURL(lead.angiUrl!)} /> : null}
        <Row label="Received" value={formatWhen(lead.createdAt)} />
        <Row label="Claimed" value={lead.claimedByName ? `${lead.claimedByName} · ${formatWhen(lead.claimedAt)}` : "—"} />
        <Row label="Source" value={leadSourceLabel(lead.source)} />
      </View>

      {lead.description ? (
        <View style={styles.card}>
          <Text style={styles.section}>Job / message</Text>
          <Text style={styles.body}>{lead.description}</Text>
        </View>
      ) : null}

      {lead.interview?.length ? (
        <View style={styles.card}>
          <Text style={styles.section}>Interview</Text>
          {lead.interview.map((item, index) => (
            <View key={`${item.question}-${index}`} style={{ marginBottom: 10 }}>
              <Text style={styles.q}>{item.question}</Text>
              <Text style={styles.body}>{item.answer}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {error ? <Text style={styles.error}>{error}</Text> : null}

      {lead.stage === "unclaimed" ? (
        <View style={styles.card}>
          <Text style={styles.body}>
            {uploaded
              ? "Name and state only until you claim this lead. Claiming moves it to Active. You can also take 20 at a time from Uploaded Leads."
              : "Name and state only until you claim this lead."}
          </Text>
          <Button label={busy ? "Claiming…" : "Claim this lead"} onPress={() => run(() => claim(lead.id))} disabled={busy} style={{ marginTop: 12 }} />
        </View>
      ) : null}

      {mine ? (
        <View style={styles.card}>
          <Text style={styles.section}>After the call</Text>
          <Text style={styles.body}>
            Tap the phone number to dial in Quo. Then mark what happened. No-answer count: {followUpNoAnswers[lead.id] || 0}.
          </Text>
          <TextInput value={actionNote} onChangeText={setActionNote} placeholder="Optional note" placeholderTextColor={colors.muted} style={[styles.input, { marginTop: 10 }]} />
          <View style={styles.row}>
            <Button label="Didn't Answer" tone="warn" disabled={busy} onPress={() => runOutcome("didnt_answer")} style={{ flex: 1 }} />
            <Button label="Voicemail" tone="warn" disabled={busy} onPress={() => runOutcome("voicemail")} style={{ flex: 1 }} />
          </View>
          <Button label="No answer on follow-ups" tone="ghost" disabled={busy} onPress={() => runOutcome("follow_up_no_answer")} style={{ marginTop: 8 }} />
          <Text style={[styles.section, { marginTop: 14 }]}>Follow up date</Text>
          <TextInput value={followDate} onChangeText={setFollowDate} placeholder="YYYY-MM-DD" placeholderTextColor={colors.muted} style={styles.input} />
          <View style={styles.row}>
            {nextDates().map((day) => (
              <Pressable key={day} onPress={() => setFollowDate(day)} style={styles.dateChip}>
                <Text style={styles.dateChipText}>{day.slice(5)}</Text>
              </Pressable>
            ))}
          </View>
          <Button label="Follow Up" tone="warn" disabled={busy || !followDate} onPress={() => runOutcome("follow_up", followDate)} style={{ marginTop: 8 }} />
          <View style={[styles.row, { marginTop: 8 }]}>
            <Button label="Active" tone="ghost" disabled={busy} onPress={() => runOutcome("active")} style={{ flex: 1 }} />
            <Button label="Bid Sent" tone="primary" disabled={busy} onPress={() => runOutcome("bid_sent")} style={{ flex: 1 }} />
          </View>
          <View style={[styles.row, { marginTop: 8 }]}>
            <Button label="Sold" tone="success" disabled={busy} onPress={() => runOutcome("sold")} style={{ flex: 1 }} />
            <Button label="Lost" tone="danger" disabled={busy} onPress={() => runOutcome("lost")} style={{ flex: 1 }} />
          </View>
          {outcomeNote ? <Text style={[styles.body, { marginTop: 10 }]}>{outcomeNote}</Text> : null}
        </View>
      ) : null}

      {lead.stage !== "unclaimed" && !mine ? (
        <Text style={styles.lock}>
          Claimed by {lead.claimedByName || "the other user"}. Client details stay on their pipeline.
        </Text>
      ) : null}

      {mine ? (
        <View style={styles.card}>
          <Text style={styles.section}>Add note</Text>
          <TextInput
            value={note}
            onChangeText={setNote}
            style={[styles.input, { minHeight: 72, textAlignVertical: "top" }]}
            multiline
            placeholder="Call log, site visit, quote sent…"
            placeholderTextColor={colors.muted}
          />
          <Button
            label="Save note"
            tone="ghost"
            disabled={busy || !note.trim()}
            onPress={() => run(() => addNote(lead.id, note.trim()))}
            style={{ marginTop: 10 }}
          />
        </View>
      ) : null}

      {mine ? (
        <View style={styles.card}>
          <Text style={styles.section}>Recent texts</Text>
          {texts.length === 0 ? <Text style={styles.body}>No texts loaded for this lead.</Text> : null}
          {texts.slice(0, 8).map((message, index) => (
            <Text key={message.id || String(index)} style={styles.body}>
              {(message.direction || "text") + ": " + (message.text || message.body || "")}
            </Text>
          ))}
        </View>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.section}>Notes and activity</Text>
        {lead.events.length === 0 ? <Text style={styles.body}>No activity yet.</Text> : null}
        {lead.events.map((event) => (
          <View key={event.id} style={styles.event}>
            <Text style={styles.eventType}>{event.type.replace("_", " ")}</Text>
            <Text style={styles.eventMeta}>
              {event.userName || "System"} · {formatWhen(event.createdAt)}
            </Text>
            {event.note ? <Text style={styles.body}>{event.note}</Text> : null}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function nextDates(): string[] {
  const days: string[] = [];
  const cursor = new Date();
  for (let i = 0; i < 16 && days.length < 6; i += 1) {
    cursor.setDate(cursor.getDate() + 1);
    const day = cursor.getDay();
    if (day === 0 || day === 6) continue;
    const y = cursor.getFullYear();
    const m = String(cursor.getMonth() + 1).padStart(2, "0");
    const d = String(cursor.getDate()).padStart(2, "0");
    days.push(`${y}-${m}-${d}`);
  }
  return days;
}

function leadPhones(lead: Lead): string[] {
  if (lead.phones && lead.phones.length) return lead.phones.filter(Boolean);
  return lead.phone ? [lead.phone] : [];
}

function Row({ label, value, onPress }: { label: string; value: string | null | undefined; onPress?: () => void }) {
  if (!value) return null;
  return (
    <Pressable onPress={onPress} disabled={!onPress} style={styles.rowItem}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, onPress && styles.link]}>{value}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.paper },
  content: { padding: 16, paddingBottom: 48 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.paper },
  header: { marginBottom: 16 },
  kicker: { color: colors.brassDark, letterSpacing: 1.5, textTransform: "uppercase", fontWeight: "700", fontSize: 11 },
  name: { fontSize: 28, fontWeight: "700", color: colors.navy, marginTop: 4 },
  badges: { flexDirection: "row", gap: 8, marginTop: 10 },
  card: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: 12,
    padding: 14,
    marginBottom: 12,
  },
  section: {
    fontSize: 11,
    letterSpacing: 1.4,
    textTransform: "uppercase",
    color: colors.brassDark,
    fontWeight: "700",
    marginBottom: 8,
  },
  body: { color: colors.ink, lineHeight: 21, fontSize: 15 },
  q: { color: colors.muted, fontSize: 12, marginBottom: 2, fontWeight: "700" },
  actions: { gap: 10, marginBottom: 12 },
  row: { flexDirection: "row", gap: 8 },
  phoneLine: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 6 },
  badPhone: { color: colors.danger, fontWeight: "700", fontSize: 13 },
  input: {
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.white,
    borderRadius: 8,
    padding: 10,
    fontSize: 15,
    color: colors.ink,
  },
  error: { color: colors.danger, marginBottom: 10 },
  lock: { color: colors.muted, marginBottom: 14, lineHeight: 20 },
  rowItem: { marginBottom: 10 },
  rowLabel: { fontSize: 11, color: colors.muted, letterSpacing: 0.6, textTransform: "uppercase", fontWeight: "700" },
  rowValue: { fontSize: 16, color: colors.navy, marginTop: 2 },
  link: { textDecorationLine: "underline" },
  dateChip: { borderWidth: 1, borderColor: colors.line, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 6, backgroundColor: colors.white },
  dateChipText: { color: colors.navy, fontWeight: "700", fontSize: 12 },
  event: { paddingVertical: 8, borderTopWidth: 1, borderTopColor: colors.paperDark },
  eventType: { fontWeight: "700", color: colors.navy, textTransform: "capitalize" },
  eventMeta: { color: colors.muted, fontSize: 12, marginBottom: 4 },
});
