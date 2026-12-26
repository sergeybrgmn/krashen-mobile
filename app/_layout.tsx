import { ClerkProvider, useAuth, useUser } from '@clerk/clerk-expo';
import { enUS, esES } from '@clerk/localizations';
import { DarkTheme, ThemeProvider } from '@react-navigation/native';
import { useCrispEvents } from 'crisp-sdk-react-native';
import * as Notifications from 'expo-notifications';
import { Stack, router, type Href } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform } from 'react-native';
import 'react-native-reanimated';

import { ImportSheetsProvider } from '@/components/import-sheets';
import { useAuthToken } from '@/hooks/use-auth-token';
import { ImportsProvider } from '@/hooks/use-imports';
import { MeProvider } from '@/hooks/use-me';
import { tokenCache } from '@/services/auth';
import '@/services/i18n';
import { configurePurchases, identifyUser, resetUser } from '@/services/purchases';
import {
  configureAnalytics,
  identifyAnalyticsUser,
  posthog,
  resetAnalyticsUser,
} from '@/services/analytics';
import { startApiRoute } from '@/services/api-route';
import {
  configureCrisp,
  identifyCrispUser,
  isCrispNotification,
  openChatFromNotification,
  resetCrispUser,
} from '@/services/crisp';
import { clearLocalProgress } from '@/services/playback-progress';
import {
  configurePush,
  getPushPermission,
  notificationPath,
  refreshPushToken,
  requestPushPermission,
} from '@/services/push';

SplashScreen.preventAutoHideAsync();

const CLERK_KEY = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY!;

// Configure RevenueCat once on JS load (before any component renders).
configurePurchases();

// Initialize PostHog analytics (async, non-blocking).
void configureAnalytics();

// Initialize Crisp chat SDK (no-op if website id missing).
configureCrisp();

// Check in the background whether krashen.app is reachable, or blocked and the relay is needed
// (no-op without a relay, e.g. against a local backend). Requests don't wait for it.
startApiRoute();

// Notifications that arrive while the app is open show as a banner.
configurePush();

/** A tapped notification (also the one that started the app) opens what it is about: an episode
 * that is ready, Home for one that failed, or the support chat for a reply. Waits for Clerk, so
 * the player opens signed in. */
function NotificationTaps() {
  const { isLoaded } = useAuth();
  const response = Notifications.useLastNotificationResponse();
  const handledRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isLoaded || !response) return;
    const key = `${response.notification.request.identifier}:${response.notification.date}`;
    if (handledRef.current === key) return;
    handledRef.current = key;
    if (isCrispNotification(response)) openChatFromNotification();
    const path = notificationPath(response);
    if (path) {
      if (response.notification.request.content.data?.type === 'import_ready') {
        posthog?.capture('import_opened_ready', { source: 'push' });
      }
      // Home is at the bottom of the stack: go back to it rather than stack another.
      if (path === '/') router.dismissTo('/');
      else router.push(path as Href);
    }
    // Handled once: not again on the next launch.
    void Notifications.clearLastNotificationResponseAsync();
  }, [isLoaded, response]);

  return null;
}

/** Someone who writes in the support chat is asked to allow notifications, so the reply reaches
 * them with the app closed. iOS only: chat replies have no push on Android yet. */
function ChatPushPermission() {
  const getAuthToken = useAuthToken();
  const askingRef = useRef(false);

  useCrispEvents({
    onMessageSent: async () => {
      if (Platform.OS !== 'ios' || askingRef.current) return;
      askingRef.current = true;
      if ((await getPushPermission()) === 'undetermined') await requestPushPermission(getAuthToken);
      askingRef.current = false;
    },
  });

  return null;
}

function AuthGate({ children }: { children: React.ReactNode }) {
  const { isSignedIn, isLoaded, userId } = useAuth();
  const { user } = useUser();
  const getAuthToken = useAuthToken();

  // No cold-boot wall: signed-out users land on `index` (Home) in demo mode.
  // `/sign-in` is now intent-driven (presented as a modal from the gates) and
  // handles its own return navigation, so there is no redirect effect here.

  useEffect(() => {
    if (isLoaded) {
      SplashScreen.hideAsync();
    }
  }, [isLoaded]);

  // Link RevenueCat ↔ Clerk user. Uses a ref to avoid re-firing on Clerk
  // session-refresh churn (getToken/isSignedIn references change on refresh).
  const prevUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isLoaded) return;
    if (isSignedIn && userId && userId !== prevUserIdRef.current) {
      prevUserIdRef.current = userId;
      void identifyUser(userId);
      identifyAnalyticsUser(userId);
      identifyCrispUser({
        id: userId,
        email: user?.primaryEmailAddress?.emailAddress,
        name: user?.fullName,
      });
      // Only if notifications are already allowed; this never asks.
      void refreshPushToken(getAuthToken);
    } else if (!isSignedIn && prevUserIdRef.current) {
      prevUserIdRef.current = null;
      void resetUser();
      resetAnalyticsUser();
      resetCrispUser();
      // The account's resume points live on the server; the next one on this
      // device shouldn't inherit them.
      void clearLocalProgress();
    }
  }, [isLoaded, isSignedIn, userId, user, getAuthToken]);

  return (
    <>
      {children}
      <NotificationTaps />
      <ChatPushPermission />
    </>
  );
}

const CLERK_LOCALIZATIONS = { en: enUS, es: esES } as const;

export default function RootLayout() {
  const { i18n } = useTranslation();
  const localization = useMemo(
    () => CLERK_LOCALIZATIONS[i18n.language as keyof typeof CLERK_LOCALIZATIONS] ?? enUS,
    [i18n.language],
  );

  return (
    <ClerkProvider
      publishableKey={CLERK_KEY}
      tokenCache={tokenCache}
      localization={localization}
    >
      <MeProvider>
        <ImportsProvider>
          <ImportSheetsProvider>
            <ThemeProvider value={DarkTheme}>
              <AuthGate>
                <Stack
                  screenOptions={{
                    headerShown: false,
                    contentStyle: { backgroundColor: '#000000' },
                  }}
                >
                  <Stack.Screen name="index" />
                  <Stack.Screen name="player" />
                  <Stack.Screen name="vocabulary" />
                  <Stack.Screen name="add-podcast" />
                  <Stack.Screen name="about" />
                  <Stack.Screen name="privacy" />
                  <Stack.Screen name="terms" />
                  <Stack.Screen name="sign-in" options={{ presentation: 'modal' }} />
                </Stack>
              </AuthGate>
              <StatusBar style="light" />
            </ThemeProvider>
          </ImportSheetsProvider>
        </ImportsProvider>
      </MeProvider>
    </ClerkProvider>
  );
}
