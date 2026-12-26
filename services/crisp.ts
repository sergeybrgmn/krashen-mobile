import {
  configure,
  CrispSessionEventColors,
  openChat,
  pushSessionEvent,
  resetSession,
  setSessionSegments,
  setSessionString,
  setShouldPromptForNotificationPermission,
  setTokenId,
  setUserEmail,
  setUserNickname,
  show,
  showMessage,
} from 'crisp-sdk-react-native';
import type { NotificationResponse } from 'expo-notifications';

const WEBSITE_ID = process.env.EXPO_PUBLIC_CRISP_WEBSITE_ID ?? '';

let configured = false;

/**
 * Call once on app startup. Safe to call if no website ID is set — silently skips,
 * so dev builds without Crisp credentials still boot cleanly.
 */
export function configureCrisp(): void {
  if (configured) return;
  if (!WEBSITE_ID) {
    if (__DEV__) {
      console.warn(
        '[crisp] EXPO_PUBLIC_CRISP_WEBSITE_ID is not set — chat is disabled. ' +
          'Add it to .env and rebuild natives.',
      );
    }
    return;
  }
  configure(WEBSITE_ID);
  // Crisp asks with a message in the chat, only after someone's first one, and easy to miss.
  // The app shows the system prompt itself instead (ChatPushPermission in app/_layout.tsx).
  setShouldPromptForNotificationPermission(false);
  configured = true;
  if (__DEV__) console.log('[crisp] configured with website id', WEBSITE_ID);
}

export type CrispUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

/**
 * Link the Crisp session to a Clerk user. Called after sign-in so messages
 * in the Crisp dashboard are attached to a known identity.
 */
export function identifyCrispUser(user: CrispUser): void {
  if (!configured) return;
  setTokenId(user.id);
  setSessionString('clerk_user_id', user.id);
  if (user.email) setUserEmail(user.email);
  if (user.name) setUserNickname(user.name);
}

/**
 * Unlink the current user on sign-out. The next sign-in will re-identify.
 */
export function resetCrispUser(): void {
  if (!configured) return;
  setTokenId(null);
  resetSession();
}

/**
 * Open the Crisp chat UI. No-op if Crisp isn't configured.
 */
export function openSupportChat(): void {
  if (!configured) {
    if (__DEV__) {
      console.warn(
        '[crisp] openSupportChat called but SDK is not configured. ' +
          'Check EXPO_PUBLIC_CRISP_WEBSITE_ID and that you rebuilt natives after installing the package.',
      );
    }
    return;
  }
  show();
}

// showMessage() adds a local operator bubble each call — prompt once per app run
// so repeat taps don't stack identical messages in the chat.
let podcastPromptShown = false;

/**
 * Open the chat as a podcast request. Users send a screenshot from Spotify or
 * Apple Podcasts anyway, and Crisp handles images, so there's no dedicated form.
 * The segment keeps requests filterable in the inbox; the timeline event marks
 * each request (with the search that came up empty, if any). No-op if Crisp
 * isn't configured.
 */
export function openPodcastRequestChat(prompt: string, searchQuery?: string): void {
  if (!configured) {
    if (__DEV__) console.warn('[crisp] openPodcastRequestChat called but SDK is not configured.');
    return;
  }
  setSessionSegments(['podcast-request'], false);
  const query = searchQuery?.trim().slice(0, 80);
  pushSessionEvent(
    query ? `Podcast request: "${query}"` : 'Podcast request',
    CrispSessionEventColors.BLUE,
  );
  if (!podcastPromptShown) {
    showMessage({ type: 'text', text: prompt });
    podcastPromptShown = true;
  }
  openChat();
}

export function isCrispConfigured(): boolean {
  return configured;
}

/**
 * Whether a tapped notification is a reply in the support chat (iOS; see app.config.js).
 * Crisp's native code normally handles those taps itself, but it takes over notifications a
 * moment after launch, so a tap that starts the app can come to expo-notifications instead.
 * `sender` is what the iOS SDK itself checks (2.13.0). The wrapper's isCrispPushNotification()
 * looks for `crisp_website_id`, which iOS payloads don't have.
 */
export function isCrispNotification(response: NotificationResponse): boolean {
  const { trigger } = response.notification.request;
  const payload = trigger && 'payload' in trigger ? trigger.payload : undefined;
  return payload?.sender === 'crisp';
}

/** Open the chat on the conversation, for a tapped reply. No-op if Crisp isn't configured. */
export function openChatFromNotification(): void {
  if (configured) openChat();
}
