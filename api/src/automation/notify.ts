import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { listUsers } from "../auth.ts";
import { logEvent, markNotified, unnotifiedFlags } from "./store.ts";

const expo = new Expo();

/** Push a short alert to Jared's registered app token (never throws). */
export async function pushToJared(title: string, body: string, data: Record<string, unknown> = {}): Promise<boolean> {
  try {
    const user = listUsers().find((u) => u.id === "user_jared" && u.expo_push_token);
    if (!user || !Expo.isExpoPushToken(user.expo_push_token!)) return false;
    const msg: ExpoPushMessage = { to: user.expo_push_token!, sound: "default", title, body, data, channelId: "leads" };
    for (const chunk of expo.chunkPushNotifications([msg])) await expo.sendPushNotificationsAsync(chunk);
    return true;
  } catch (err) {
    logEvent({ job: "notify", mode: "n/a", level: "error", event: "push_failed", detail: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** Live mode only: summarise un-notified flags for a job in one push, then mark them notified. */
export async function notifyFlags(job: string, label: string, push: typeof pushToJared = pushToJared): Promise<number> {
  const flags = unnotifiedFlags(job);
  if (!flags.length) return 0;
  const first = flags[0]!;
  const body = flags.length === 1 ? `${first.event}${first.ref ? ` (${first.ref})` : ""}` : `${flags.length} items need review, e.g. ${first.event}`;
  const ok = await push(`${label}: needs review`, body, { type: `${job}.flag` });
  if (ok) markNotified(flags.map((f) => f.id));
  return flags.length;
}
