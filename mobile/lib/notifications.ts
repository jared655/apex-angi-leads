import { Platform } from "react-native";
import Constants from "expo-constants";
import { isRunningInExpoGo } from "expo";
import { api } from "./api";
import { getItem, removeItem, setItem } from "./storage";

const PUSH_TOKEN_KEY = "apex.pushToken";
export const LEADS_CHANNEL_ID = "leads";

type NotificationData = {
  leadId?: string;
  type?: string;
};

/**
 * Expo Go (store client) — not a development or production binary.
 * Remote Android push was removed from Expo Go in SDK 53; calling those APIs throws.
 */
export function isExpoGoClient(): boolean {
  try {
    if (isRunningInExpoGo()) return true;
  } catch {
    // Fall through to Constants — never throw from detection.
  }
  try {
    const ownership = Constants.appOwnership;
    const environment = Constants.executionEnvironment;
    return ownership === "expo" || environment === "storeClient";
  } catch {
    return false;
  }
}

/** Remote Expo Push is only registered in a dev client or store build. */
export function canRegisterRemotePush(): boolean {
  if (Platform.OS === "web") return false;
  if (isExpoGoClient()) return false;
  return true;
}

async function loadNotifications() {
  return import("expo-notifications");
}

async function ensureAndroidChannel(Notifications: typeof import("expo-notifications")): Promise<void> {
  if (Platform.OS !== "android") return;
  await Notifications.setNotificationChannelAsync(LEADS_CHANNEL_ID, {
    name: "New leads",
    importance: Notifications.AndroidImportance.MAX,
    sound: "default",
    enableVibrate: true,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: "#C6A15B",
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    bypassDnd: false,
  });
}

/** Foreground alerts + Android channel. Safe to call on launch. Never throws. */
export async function configureNotifications(): Promise<void> {
  try {
    if (!canRegisterRemotePush()) return;
    const Notifications = await loadNotifications();
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowAlert: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
        shouldShowBanner: true,
        shouldShowList: true,
      }),
    });
    await ensureAndroidChannel(Notifications);
  } catch (err) {
    console.warn("[apex] Notification setup skipped", err);
  }
}

function projectId(): string | undefined {
  return (
    Constants.easConfig?.projectId ??
    (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId
  );
}

/**
 * Register this device for Expo Push. Safe to call from Expo Go:
 * logs and returns `"unavailable"` — never throws.
 *
 * Must not import `expo-notifications` in Expo Go on Android. That module's
 * DevicePushTokenAutoRegistration side effect calls `addPushTokenListener`,
 * which runs `warnOfExpoGoPushUsage` and throws an uncaught Error on SDK 53+.
 */
export async function registerPushToken(): Promise<"native" | "web" | "unavailable"> {
  try {
    if (Platform.OS === "web") return "web";
    if (!canRegisterRemotePush()) {
      console.log(
        "[apex] Remote push skipped in Expo Go (SDK 53+). Inbox still updates in-app. Use a development or production build for Expo Push."
      );
      return "unavailable";
    }
    return await registerRemotePushInStandaloneBuild();
  } catch (err) {
    console.warn("[apex] Push registration skipped", err);
    return "unavailable";
  }
}

async function registerRemotePushInStandaloneBuild(): Promise<"native" | "unavailable"> {
  const Device = await import("expo-device");
  if (!Device.isDevice) return "unavailable";

  const Notifications = await loadNotifications();
  await configureNotifications();

  const existing = await Notifications.getPermissionsAsync();
  let status = existing.status;
  if (status !== "granted") {
    const asked = await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowBadge: true, allowSound: true },
    });
    status = asked.status;
  }
  if (status !== "granted") return "unavailable";

  await ensureAndroidChannel(Notifications);

  const id = projectId();
  const token = (await Notifications.getExpoPushTokenAsync(id ? { projectId: id } : undefined)).data;
  await api("/auth/push-token", {
    method: "POST",
    body: JSON.stringify({ token, platform: Platform.OS }),
  });
  await setItem(PUSH_TOKEN_KEY, token);
  return "native";
}

/** Drop this device from the broadcast list. Call before clearing the session. */
export async function unregisterPushToken(): Promise<void> {
  try {
    if (!canRegisterRemotePush()) return;
    const stored = await getItem(PUSH_TOKEN_KEY);
    await api("/auth/push-token/unregister", {
      method: "POST",
      body: JSON.stringify(stored ? { token: stored } : {}),
    });
  } catch (err) {
    console.warn("[apex] Push unregister skipped", err);
  } finally {
    await removeItem(PUSH_TOKEN_KEY).catch(() => undefined);
  }
}

export function leadIdFromNotificationData(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const leadId = (data as NotificationData).leadId;
  return typeof leadId === "string" && leadId.trim() ? leadId.trim() : null;
}

export async function subscribeToNotificationTaps(
  onOpen: (leadId: string | null) => void
): Promise<() => void> {
  if (!canRegisterRemotePush()) return () => undefined;
  try {
    const Notifications = await loadNotifications();
    const last = await Notifications.getLastNotificationResponseAsync();
    if (last) {
      onOpen(leadIdFromNotificationData(last.notification.request.content.data));
    }
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      onOpen(leadIdFromNotificationData(response.notification.request.content.data));
    });
    return () => sub.remove();
  } catch (err) {
    console.warn("[apex] Notification tap listener skipped", err);
    return () => undefined;
  }
}
