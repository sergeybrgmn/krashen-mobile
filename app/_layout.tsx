import { ClerkProvider, useAuth, useUser } from '@clerk/clerk-expo';
import { enUS, esES } from '@clerk/localizations';
import { DarkTheme, ThemeProvider } from '@react-navigation/native';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import 'react-native-reanimated';

import { ImportSheetsProvider } from '@/components/import-sheets';
import { ImportsProvider } from '@/hooks/use-imports';
import { MeProvider } from '@/hooks/use-me';
import { tokenCache } from '@/services/auth';
import '@/services/i18n';
import { configurePurchases, identifyUser, resetUser } from '@/services/purchases';
import { configureAnalytics, identifyAnalyticsUser, resetAnalyticsUser } from '@/services/analytics';
import { startApiRoute } from '@/services/api-route';
import { configureCrisp, identifyCrispUser, resetCrispUser } from '@/services/crisp';
import { clearLocalProgress } from '@/services/playback-progress';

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

function AuthGate({ children }: { children: React.ReactNode }) {
  const { isSignedIn, isLoaded, userId } = useAuth();
  const { user } = useUser();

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
    } else if (!isSignedIn && prevUserIdRef.current) {
      prevUserIdRef.current = null;
      void resetUser();
      resetAnalyticsUser();
      resetCrispUser();
      // The account's resume points live on the server; the next one on this
      // device shouldn't inherit them.
      void clearLocalProgress();
    }
  }, [isLoaded, isSignedIn, userId, user]);

  return <>{children}</>;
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
