import { useMemo, useState } from "react";
import { useRouter } from "expo-router";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { LeadCard } from "@/components/LeadCard";
import { EmptyState, ErrorBlock, LoadingBlock } from "@/components/States";
import { useLeads } from "@/context/LeadsContext";
import { colors } from "@/lib/theme";
import type { Lead } from "@/lib/types";

const BUCKETS = [
  { id: "new", label: "New Leads by Angi" },
  { id: "uploaded", label: "Uploaded Leads" },
  { id: "active", label: "Active" },
  { id: "missed", label: "Didn't Answer" },
  { id: "bid", label: "Bid Sent" },
  { id: "follow", label: "Follow Up" },
  { id: "today", label: "Calls for Today" },
  { id: "sold", label: "Sold" },
  { id: "lost", label: "Lost" },
] as const;

type BucketId = (typeof BUCKETS)[number]["id"];

export default function DeskScreen() {
  const router = useRouter();
  const { unclaimed, uploaded, mine, noAnswer, bidSent, archive, callsTodayIds, loading, refreshing, error, refresh, banner, clearBanner, claimUploaded } = useLeads();
  const [bucket, setBucket] = useState<BucketId>("new");
  const [taking, setTaking] = useState(false);
  const [took, setTook] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const groups = useMemo(() => {
    const today = new Set(callsTodayIds);
    const active = mine.filter((lead) => !lead.needsFollowUp && !today.has(lead.id));
    const follow = mine.filter((lead) => lead.needsFollowUp && !today.has(lead.id));
    const calls = mine.filter((lead) => today.has(lead.id));
    return {
      new: unclaimed,
      uploaded,
      active,
      missed: noAnswer,
      bid: bidSent,
      follow,
      today: calls,
      sold: archive.filter((lead) => lead.stage === "sold"),
      lost: archive.filter((lead) => lead.stage === "lost"),
    } satisfies Record<BucketId, Lead[]>;
  }, [unclaimed, uploaded, mine, noAnswer, bidSent, archive, callsTodayIds]);

  const rows = groups[bucket].filter((lead) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [lead.customerName, lead.state, lead.city, lead.phone, lead.service].filter(Boolean).join(" ").toLowerCase().includes(q);
  });

  return (
    <ScrollView
      style={styles.page}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
    >
      <Text style={styles.kicker}>APEX Drafting</Text>
      <Text style={styles.title}>Your desk</Text>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search name, phone, or city"
        placeholderTextColor={colors.muted}
        style={styles.search}
        autoCapitalize="none"
      />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
        {BUCKETS.map((item) => {
          const on = item.id === bucket;
          return (
            <Pressable key={item.id} onPress={() => setBucket(item.id)} style={[styles.chip, on && styles.chipOn]}>
              <Text style={[styles.chipText, on && styles.chipTextOn]}>{item.label}</Text>
              <Text style={[styles.count, on && styles.chipTextOn]}>{groups[item.id].length}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
      {banner ? (
        <Pressable onPress={clearBanner} style={styles.banner}>
          <Text style={styles.bannerText}>{banner}</Text>
        </Pressable>
      ) : null}
      {bucket === "new" ? (
        <Text style={styles.hint}>Angi leads show name and state until you claim one.</Text>
      ) : null}
      {bucket === "uploaded" ? (
        <View style={styles.uploadBar}>
          <Text style={styles.hint}>Uploaded leads show name and state until claimed. Take 20 claims the newest 20 for you and moves them to Active.</Text>
          <Pressable
            disabled={taking || groups.uploaded.length === 0}
            onPress={async () => {
              setTaking(true);
              try {
                const result = await claimUploaded();
                const n = result.claimed;
                setTook(n ? `Claimed ${n} lead${n === 1 ? "" : "s"}. They're on Active.` : "No uploaded leads left to take.");
                if (n) {
                  setQuery("");
                  setBucket("active");
                }
                clearBanner();
              } catch (err) {
                setTook(err instanceof Error ? err.message : "Could not take those leads.");
              } finally {
                setTaking(false);
              }
            }}
            style={[styles.take, (taking || groups.uploaded.length === 0) && styles.takeOff]}
          >
            <Text style={styles.takeText}>{taking ? "Taking…" : "Take 20"}</Text>
          </Pressable>
          {took ? <Text style={styles.hint}>{took}</Text> : null}
        </View>
      ) : null}
      {bucket === "today" ? (
        <Text style={styles.hint}>Calls for Today fills at 8:30 AM Denver from follow-ups dated today.</Text>
      ) : null}
      {loading ? <LoadingBlock /> : null}
      {!loading && error ? <ErrorBlock message={error} onRetry={refresh} /> : null}
      {!loading && !error && rows.length === 0 ? (
        <EmptyState
          title="Nothing in this bucket"
          body={
            bucket === "uploaded"
              ? "Lead lists uploaded on the admin site show up here."
              : bucket === "new"
                ? "Incoming Angi leads show up here."
                : "Pull to refresh."
          }
        />
      ) : null}
      {rows.map((lead) => (
        <LeadCard
          key={lead.id}
          lead={lead}
          limited={bucket === "new" || bucket === "uploaded"}
          onPress={() => router.push(`/lead/${lead.id}`)}
          extra={bucket === "new" || bucket === "uploaded" ? "Tap to claim" : undefined}
        />
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.paper },
  content: { padding: 16, paddingBottom: 40 },
  kicker: { color: colors.brassDark, letterSpacing: 1.6, fontSize: 11, fontWeight: "700" },
  title: { fontSize: 28, fontWeight: "700", color: colors.navy, marginBottom: 12 },
  search: {
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.white,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    color: colors.ink,
    marginBottom: 12,
  },
  chips: { gap: 8, paddingBottom: 14 },
  chip: {
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.white,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
  },
  chipOn: { backgroundColor: colors.navy, borderColor: colors.navy },
  chipText: { color: colors.navy, fontWeight: "700", fontSize: 13 },
  chipTextOn: { color: colors.paper },
  count: { color: colors.muted, fontSize: 12, fontWeight: "700" },
  hint: { color: colors.muted, marginBottom: 12, lineHeight: 18 },
  uploadBar: { marginBottom: 8 },
  take: { backgroundColor: colors.navy, borderRadius: 10, paddingVertical: 12, alignItems: "center", marginBottom: 8 },
  takeOff: { opacity: 0.45 },
  takeText: { color: colors.paper, fontWeight: "700" },
  banner: { backgroundColor: colors.navy, borderRadius: 10, padding: 12, marginBottom: 12 },
  bannerText: { color: colors.paper, fontWeight: "600" },
});
