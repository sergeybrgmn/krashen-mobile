import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import i18n from 'i18next';
import { Platform } from 'react-native';

import { posthog } from '@/services/analytics';
import { authHeaders, fetchNoContent } from '@/services/api';

/**
 * Push notifications: one per import, when it ends (code_tasks/user_imports.md, M5).
 *
 * The permission is asked only from the progress sheet, and when someone writes in the support
 * chat (iOS), whose replies Crisp sends itself. Nothing here may surface an error to the
 * user or break an import: every failure is caught and reported as `push_register_failed`. On
 * Android there is no Firebase setup yet, so getting a token fails there; that is expected.
 */

export type PushPermission = 'granted' | 'denied' | 'undetermined';

/** Android 13+ shows the permission prompt only once a channel exists. */
const CHANNEL_ID = 'imports';

/** The token this device registered in this run, for the DELETE on sign-out. */
let registeredToken: string | null = null;

type GetAuthToken = () => Promise<string | null>;

function reportFailure(e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  posthog?.capture('push_register_failed', { platform: Platform.OS, message: message.slice(0, 300) });
}

/** In the foreground a notification shows as a banner, with sound and no badge. Call once at
 * startup. */
export function configurePush(): void {
  try {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
    });
  } catch (e) {
    reportFailure(e);
  }
}

async function ensureChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
    name: i18n.t('imports.push.channel'),
    importance: Notifications.AndroidImportance.DEFAULT,
  });
}

/** Whether the system was asked yet, and what it answered. A failure reads as denied, so
 * nothing offers to ask. */
export async function getPushPermission(): Promise<PushPermission> {
  try {
    const { status } = await Notifications.getPermissionsAsync();
    return status as PushPermission;
  } catch (e) {
    reportFailure(e);
    return 'denied';
  }
}

function putPushToken(auth: string, token: string): Promise<void> {
  return fetchNoContent('/api/me/push-token', {
    method: 'PUT',
    headers: { ...authHeaders(auth), 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, platform: Platform.OS === 'ios' ? 'ios' : 'android' }),
  });
}

function deletePushToken(auth: string, token: string): Promise<void> {
  return fetchNoContent('/api/me/push-token', {
    method: 'DELETE',
    headers: { ...authHeaders(auth), 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
}

/** Gets this device's Expo push token and registers it for the signed-in user. Never throws. */
export async function registerPushToken(getAuthToken: GetAuthToken): Promise<void> {
  try {
    await ensureChannel();
    const projectId: string | undefined = Constants.expoConfig?.extra?.eas?.projectId;
    const { data: token } = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined,
    );
    const auth = await getAuthToken();
    if (!auth) return;
    await putPushToken(auth, token);
    registeredToken = token;
  } catch (e) {
    reportFailure(e);
  }
}

/** At launch: if the user already allowed notifications, registers the token again (it can
 * change, and the server may have moved it to another account). Never asks. */
export async function refreshPushToken(getAuthToken: GetAuthToken): Promise<void> {
  if ((await getPushPermission()) !== 'granted') return;
  await registerPushToken(getAuthToken);
}

/** Asks the system, from the progress sheet or the support chat. On yes, registers the token. Never throws. */
export async function requestPushPermission(getAuthToken: GetAuthToken): Promise<PushPermission> {
  try {
    await ensureChannel();
    const { status } = await Notifications.requestPermissionsAsync();
    posthog?.capture('push_permission', { result: status === 'granted' ? 'granted' : 'denied' });
    if (status === 'granted') void registerPushToken(getAuthToken);
    return status as PushPermission;
  } catch (e) {
    reportFailure(e);
    return 'denied';
  }
}

/** Sign-out waits at most this long for the DELETE. */
const UNREGISTER_TIMEOUT_MS = 3_000;

/** On sign-out, before the session goes (there is no token to call with after it): this device
 * no longer gets the user's notifications. Best-effort and bounded in time; never throws. */
export async function unregisterPushToken(getAuthToken: GetAuthToken): Promise<void> {
  const token = registeredToken;
  if (!token) return;
  const attempt = (async () => {
    try {
      const auth = await getAuthToken();
      if (!auth) return;
      await deletePushToken(auth, token);
      registeredToken = null;
    } catch {
      // The next account to register this token takes it over on the server.
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, UNREGISTER_TIMEOUT_MS);
  });
  await Promise.race([attempt, timeout]);
  clearTimeout(timer);
}

/** The path a tapped notification asks for, if it is one the app opens: Home, or a player. */
export function notificationPath(response: Notifications.NotificationResponse): string | null {
  if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return null;
  const url = response.notification.request.content.data?.url;
  return typeof url === 'string' && (url === '/' || url.startsWith('/player?')) ? url : null;
}
