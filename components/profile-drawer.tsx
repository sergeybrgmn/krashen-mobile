import { useAuth, useUser } from '@clerk/clerk-expo';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  Dimensions,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
} from 'react-native';
import Purchases from 'react-native-purchases';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LanguageChoiceModal } from '@/components/language-choice-modal';
import { ThemedText } from '@/components/themed-text';
import { getDeviceLanguageCode } from '@/constants/device-locale';
import { LANGUAGES, getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useConsent } from '@/hooks/use-consent';
import { useMe } from '@/hooks/use-me';
import { posthog } from '@/services/analytics';
import { deleteMe, updateMe } from '@/services/api';
import { PRO_ENTITLEMENT } from '@/services/purchases';
import { setUiLanguage, SUPPORTED_UI_LANGUAGES, UiLanguage } from '@/services/i18n';
import { unregisterPushToken } from '@/services/push';

/** The store's copy differs per platform; Android variants carry this suffix in the locale files. */
const STORE_SUFFIX = Platform.OS === 'android' ? 'Android' : '';

/** Play Store's subscription management, scoped to this app. */
const PLAY_SUBSCRIPTIONS_URL =
  'https://play.google.com/store/account/subscriptions?package=app.krashen';

const UI_LANGUAGE_NAMES: Record<UiLanguage, string> = {
  en: 'English',
  es: 'Español',
};

const DRAWER_WIDTH = Math.round(Dimensions.get('window').width * 7 / 8);
const TIMING_CONFIG = { duration: 280 };

interface ProfileDrawerProps {
  visible: boolean;
  onClose: () => void;
}

function formatDate(iso: string | null | undefined, locale: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function ProfileDrawer({ visible, onClose }: ProfileDrawerProps) {
  const { user } = useUser();
  const { getToken, signOut, isSignedIn } = useAuth();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { me, loading: meLoading, refetch: refetchMe } = useMe();
  const { t, i18n } = useTranslation();

  // Freshen quota/subscription state whenever the user opens the drawer.
  useEffect(() => {
    if (visible) void refetchMe();
  }, [visible, refetchMe]);
  const [restoring, setRestoring] = useState(false);
  const [responseLangPickerVisible, setResponseLangPickerVisible] = useState(false);
  const [uiLangPickerVisible, setUiLangPickerVisible] = useState(false);
  const [savingResponseLang, setSavingResponseLang] = useState(false);
  const [savingFluent, setSavingFluent] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { accepted: analyticsAccepted, update: setAnalyticsConsent } = useConsent();

  const deviceLocale = useMemo(() => getDeviceLanguageCode(), []);
  const responseLanguage = me?.response_language ?? deviceLocale;
  const languageOptions = useMemo(() => LANGUAGES.map((l) => l.code), []);
  const uiLanguageOptions = useMemo(() => [...SUPPORTED_UI_LANGUAGES], []);
  const currentUiLanguage = (SUPPORTED_UI_LANGUAGES as readonly string[]).includes(i18n.language)
    ? (i18n.language as UiLanguage)
    : 'en';

  const handleRestore = useCallback(async () => {
    setRestoring(true);
    try {
      const info = await Purchases.restorePurchases();
      const restored = PRO_ENTITLEMENT in info.entitlements.active;
      await refetchMe();
      // Always say something. A spinner that stops with no message reads as a
      // broken button — and "nothing to restore" is a legitimate outcome that
      // guideline 3.1.1 expects this control to report.
      Alert.alert(
        t('profile.restorePurchases'),
        restored ? t('profile.restoreDone') : t(`profile.restoreEmpty${STORE_SUFFIX}`),
      );
    } catch (e) {
      // restorePurchases throws on store and network failures. Without a catch
      // this was an unhandled rejection and the user just saw the spinner stop.
      const err = e as {
        readableErrorCode?: string;
        underlyingErrorMessage?: string;
        message?: string;
      };
      posthog?.capture('restore_error', {
        readable_error_code: err.readableErrorCode ?? null,
        underlying_error_message: err.underlyingErrorMessage ?? null,
        message: err.message ?? null,
      });
      Alert.alert(t('profile.restorePurchases'), t('profile.restoreFailed'));
    } finally {
      setRestoring(false);
    }
  }, [refetchMe, t]);

  // Cancelling, upgrading and downgrading all belong to the store — there is no API
  // to do any of it, by design. This opens the store's own subscription screen,
  // which is the only place it can happen: Apple's sheet on iOS, the Play Store's
  // subscriptions page for this app on Android. Refetch on return so a
  // cancellation shows up as an expiry date rather than a renewal one.
  const handleManageSubscription = useCallback(async () => {
    try {
      if (Platform.OS === 'android') {
        await Linking.openURL(PLAY_SUBSCRIPTIONS_URL);
      } else {
        await Purchases.showManageSubscriptions();
      }
    } catch (e) {
      console.warn('Could not open subscription management', e);
    }
    await refetchMe();
  }, [refetchMe]);

  const handleResponseLanguageConfirm = useCallback(
    async (lang: string) => {
      setResponseLangPickerVisible(false);
      setSavingResponseLang(true);
      try {
        const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
        const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
        if (!token) return;
        await updateMe(token, { response_language: lang });
        await refetchMe();
      } finally {
        setSavingResponseLang(false);
      }
    },
    [getToken, refetchMe],
  );

  const handleUiLanguageConfirm = useCallback(
    async (lang: string) => {
      setUiLangPickerVisible(false);
      if (!(SUPPORTED_UI_LANGUAGES as readonly string[]).includes(lang)) return;
      // Apply locally first for instant UI feedback; the server PATCH then
      // persists across devices. If the network call fails, we still keep the
      // local choice (next refetchMe will reconcile if needed).
      await setUiLanguage(lang as UiLanguage);
      try {
        const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
        const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
        if (!token) return;
        await updateMe(token, { ui_language: lang });
        await refetchMe();
      } catch {
        // Swallow — local choice is already applied; we'll retry on next change.
      }
    },
    [getToken, refetchMe],
  );

  const handleFluentToggle = useCallback(
    async (next: boolean) => {
      setSavingFluent(true);
      try {
        const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
        const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
        if (!token) return;
        await updateMe(token, { fluent_mode: next });
        await refetchMe();
      } finally {
        setSavingFluent(false);
      }
    },
    [getToken, refetchMe],
  );

  // This device stops getting the account's notifications. Before Clerk's signOut(): after it
  // there is no token to call with. Best-effort, and it holds signing out up for 3 s at most.
  const handleSignOut = useCallback(async () => {
    const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
    await unregisterPushToken(
      async () => (await getToken(jwtTemplate ? { template: jwtTemplate } : undefined)) ?? null,
    );
    await signOut();
  }, [getToken, signOut]);

  // Account deletion — required by App Store guideline 5.1.1(v). The backend
  // deletes the app data and the Clerk record in one all-or-nothing request, so
  // there is nothing to undo once this returns; hence the two-step confirm.
  // Signing out afterwards is not optional: the session token now names a user
  // that no longer exists, and dropping the session is also what makes the root
  // layout reset the RevenueCat / PostHog / Crisp identities.
  const performDelete = useCallback(async () => {
    setDeleting(true);
    try {
      const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
      const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
      if (!token) throw new Error('No auth token');
      await deleteMe(token);
      onClose();
      await signOut();
      router.replace('/');
    } catch {
      Alert.alert(t('deleteAccount.failedTitle'), t('deleteAccount.failed'));
    } finally {
      setDeleting(false);
    }
  }, [getToken, onClose, signOut, router, t]);

  const handleDeleteAccount = useCallback(() => {
    // Subscribers additionally get told that the store, not Krashen, owns the billing
    // lifecycle — deleting the account here does not stop the charges.
    const message = me?.is_subscribed
      ? `${t('deleteAccount.message')}\n\n${t(`deleteAccount.subscriptionNote${STORE_SUFFIX}`)}`
      : t('deleteAccount.message');

    Alert.alert(t('deleteAccount.title'), message, [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('deleteAccount.continue'),
        style: 'destructive',
        onPress: () =>
          Alert.alert(t('deleteAccount.confirmTitle'), t('deleteAccount.confirmMessage'), [
            { text: t('common.cancel'), style: 'cancel' },
            {
              text: t('deleteAccount.confirmButton'),
              style: 'destructive',
              onPress: () => void performDelete(),
            },
          ]),
      },
    ]);
  }, [me?.is_subscribed, performDelete, t]);

  // Guest CTA — route to the contextual sign-in. Dismissing the modal returns
  // to wherever the drawer was opened from (Home or the player).
  const handleGuestSignIn = useCallback(() => {
    onClose();
    posthog?.capture('signup_started', { trigger: 'drawer' });
    router.push('/sign-in');
  }, [onClose, router]);

  const handleMyWords = useCallback(() => {
    onClose();
    if (isSignedIn) {
      router.push('/vocabulary');
    } else {
      posthog?.capture('signup_started', { trigger: 'vocabulary' });
      router.push({ pathname: '/sign-in', params: { returnTo: '/vocabulary' } });
    }
  }, [onClose, isSignedIn, router]);

  const translateX = useSharedValue(-DRAWER_WIDTH);
  const backdropOpacity = useSharedValue(0);

  useEffect(() => {
    translateX.value = withTiming(visible ? 0 : -DRAWER_WIDTH, TIMING_CONFIG);
    backdropOpacity.value = withTiming(visible ? 1 : 0, TIMING_CONFIG);
  }, [visible, translateX, backdropOpacity]);

  const drawerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }));

  const fullName =
    [user?.firstName, user?.lastName].filter(Boolean).join(' ') || t('profile.user');
  const email = user?.emailAddresses?.[0]?.emailAddress ?? '';

  return (
    <View
      style={StyleSheet.absoluteFill}
      pointerEvents={visible ? 'auto' : 'none'}
    >
      {/* Backdrop */}
      <Animated.View style={[styles.backdrop, backdropStyle]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
      </Animated.View>

      {/* Drawer panel */}
      <Animated.View
        style={[styles.drawer, drawerStyle, { paddingTop: insets.top + Spacing.xl }]}
      >
        {/* User info — guests get a sign-in / create-account CTA instead. */}
        {isSignedIn ? (
          <View style={styles.userSection}>
            <ThemedText type="subtitle">{fullName}</ThemedText>
            {email ? (
              <ThemedText type="small" style={styles.email}>
                {email}
              </ThemedText>
            ) : null}
          </View>
        ) : (
          <View style={styles.userSection}>
            <Pressable style={styles.signInCta} onPress={handleGuestSignIn}>
              <Ionicons name="log-in-outline" size={20} color={Colors.black} />
              <ThemedText style={styles.signInCtaText}>{t('drawer.signInCta')}</ThemedText>
            </Pressable>
          </View>
        )}

        {/* Plan & Quota — signed-in only */}
        {isSignedIn && (
          <View style={styles.quotaSection}>
            <View style={styles.quotaRow}>
              <View>
                <ThemedText type="small" style={styles.quotaLabel}>
                  {t('profile.plan')}
                </ThemedText>
                {me?.is_subscribed ? (
                  <View style={styles.planRow}>
                    <ThemedText style={styles.planBadge}>{t('profile.planPro')}</ThemedText>
                    {me.subscription_expires_at ? (
                      <ThemedText type="small" style={styles.expiryText}>
                        {me.subscription_status === 'cancelled'
                          ? t('profile.expires', { date: formatDate(me.subscription_expires_at, i18n.language) })
                          : t('profile.renews', { date: formatDate(me.subscription_expires_at, i18n.language) })}
                      </ThemedText>
                    ) : null}
                  </View>
                ) : (
                  <ThemedText style={styles.planFree}>{t('profile.planFree')}</ThemedText>
                )}
              </View>
              <View style={styles.quotaRight}>
                <ThemedText style={styles.quotaValue}>
                  {meLoading && !me ? '…' : me ? me.questions_left : '—'}
                </ThemedText>
                <ThemedText type="small" style={styles.quotaLabel}>
                  {me?.is_subscribed ? t('profile.questionsLeftThisWeek') : t('profile.questionsLeft')}
                </ThemedText>
              </View>
            </View>
            {/* Podcasts the user adds themselves: what is left of the week's minutes. */}
            {me?.is_subscribed &&
              me.imports_enabled === true &&
              me.import_minutes_left != null &&
              me.import_minutes_limit != null && (
                <ThemedText type="small" style={styles.importMinutes}>
                  {t('imports.profileMinutes', {
                    left: me.import_minutes_left,
                    limit: me.import_minutes_limit,
                  })}
                </ThemedText>
              )}
          </View>
        )}

        {/* Menu */}
        {/* Scrollable: the menu grows when the user is signed in and again when
            they subscribe (Manage Subscription + Restore Purchases). Without a
            ScrollView this section shrinks below its content and the items
            overflow on top of the footer. */}
        <ScrollView
          style={styles.menuSection}
          contentContainerStyle={styles.menuSectionContent}
          showsVerticalScrollIndicator={false}
        >
          <Pressable style={styles.menuItem} onPress={handleMyWords}>
            <Ionicons name="book-outline" size={20} color={Colors.textSecondary} />
            <ThemedText style={styles.menuItemText}>{t('profile.myWords')}</ThemedText>
          </Pressable>

          <Pressable
            style={styles.menuItem}
            onPress={() => setUiLangPickerVisible(true)}
          >
            <Ionicons name="globe-outline" size={20} color={Colors.textSecondary} />
            <View style={styles.responseLangRow}>
              <View style={styles.responseLangLabels}>
                <ThemedText style={styles.menuItemText}>{t('profile.appLanguage')}</ThemedText>
                <ThemedText type="small" style={styles.responseLangHint}>
                  {t('profile.appLanguageHint')}
                </ThemedText>
              </View>
              <ThemedText style={styles.responseLangValue}>
                {UI_LANGUAGE_NAMES[currentUiLanguage]}
              </ThemedText>
            </View>
          </Pressable>

          {/* Account-scoped settings — signed-in only (need an auth token). */}
          {isSignedIn && (
            <>
              <Pressable
                style={styles.menuItem}
                onPress={() => setResponseLangPickerVisible(true)}
                disabled={savingResponseLang}
              >
                {savingResponseLang ? (
                  <ActivityIndicator size="small" color={Colors.cyan} />
                ) : (
                  <Ionicons name="chatbubble-ellipses-outline" size={20} color={Colors.textSecondary} />
                )}
                <View style={styles.responseLangRow}>
                  <View style={styles.responseLangLabels}>
                    <ThemedText style={styles.menuItemText}>{t('profile.responseLanguage')}</ThemedText>
                    <ThemedText type="small" style={styles.responseLangHint}>
                      {t('profile.responseLanguageHint')}
                    </ThemedText>
                  </View>
                  <ThemedText style={styles.responseLangValue}>
                    {getLanguageName(responseLanguage)}
                  </ThemedText>
                </View>
              </Pressable>

              <View style={styles.menuItem}>
                {savingFluent ? (
                  <ActivityIndicator size="small" color={Colors.cyan} />
                ) : (
                  <Ionicons name="sparkles-outline" size={20} color={Colors.textSecondary} />
                )}
                <View style={styles.fluentRow}>
                  <View style={styles.fluentLabels}>
                    <ThemedText style={styles.menuItemText}>{t('profile.fluentMode')}</ThemedText>
                    <ThemedText type="small" style={styles.fluentHint}>
                      {t('profile.fluentModeHint')}
                    </ThemedText>
                  </View>
                  <Switch
                    value={me?.fluent_mode ?? false}
                    onValueChange={handleFluentToggle}
                    disabled={savingFluent || !me}
                    trackColor={{ false: Colors.border, true: Colors.cyan }}
                    thumbColor={Colors.white}
                  />
                </View>
              </View>

              {/* Subscribers only — the store's page is meaningless without one.
                  Sits above Restore Purchases because cancelling is the more
                  likely errand for someone who already pays. */}
              {me?.is_subscribed && (
                <Pressable style={styles.menuItem} onPress={handleManageSubscription}>
                  <Ionicons name="card-outline" size={20} color={Colors.textSecondary} />
                  <View style={styles.responseLangRow}>
                    <View style={styles.responseLangLabels}>
                      <ThemedText style={styles.menuItemText}>
                        {t('profile.manageSubscription')}
                      </ThemedText>
                      <ThemedText type="small" style={styles.responseLangHint}>
                        {t(`profile.manageSubscriptionHint${STORE_SUFFIX}`)}
                      </ThemedText>
                    </View>
                  </View>
                </Pressable>
              )}

              <Pressable
                style={styles.menuItem}
                onPress={handleRestore}
                disabled={restoring}
              >
                {restoring ? (
                  <ActivityIndicator size="small" color={Colors.cyan} />
                ) : (
                  <Ionicons name="refresh-outline" size={20} color={Colors.textSecondary} />
                )}
                <ThemedText style={styles.menuItemText}>{t('profile.restorePurchases')}</ThemedText>
              </Pressable>
            </>
          )}

          <View style={styles.menuItem}>
            <Ionicons name="stats-chart-outline" size={20} color={Colors.textSecondary} />
            <View style={styles.analyticsRow}>
              <View style={styles.analyticsLabels}>
                <ThemedText style={styles.menuItemText}>{t('profile.shareAnalytics')}</ThemedText>
                <ThemedText type="small" style={styles.analyticsHint}>
                  {t('profile.shareAnalyticsHint')}
                </ThemedText>
              </View>
              <Switch
                value={analyticsAccepted}
                onValueChange={setAnalyticsConsent}
                trackColor={{ false: Colors.border, true: Colors.cyan }}
                thumbColor={Colors.white}
              />
            </View>
          </View>
        </ScrollView>

        {/* Sign out — signed-in only (guests have no session). */}
        {isSignedIn && (
          <View style={[styles.footer, { paddingBottom: insets.bottom + Spacing.xl }]}>
            <Pressable
              style={styles.signOutButton}
              onPress={() => void handleSignOut()}
            >
              <Ionicons name="log-out-outline" size={20} color={Colors.error} />
              <ThemedText style={styles.signOutText}>{t('profile.signOut')}</ThemedText>
            </Pressable>

            {/* Account deletion. Kept plainly visible rather than buried in a
                submenu — 5.1.1(v) asks for an easily-found path. */}
            <Pressable
              style={styles.deleteAccountButton}
              onPress={handleDeleteAccount}
              disabled={deleting}
              accessibilityRole="button"
              accessibilityLabel={t('profile.deleteAccount')}
            >
              {deleting ? (
                <ActivityIndicator size="small" color={Colors.textMuted} />
              ) : (
                <Ionicons name="trash-outline" size={18} color={Colors.textMuted} />
              )}
              <ThemedText style={styles.deleteAccountText}>
                {t('profile.deleteAccount')}
              </ThemedText>
            </Pressable>
          </View>
        )}
      </Animated.View>

      <LanguageChoiceModal
        visible={responseLangPickerVisible}
        title={t('languagePicker.chooseAnswers')}
        options={languageOptions}
        initial={responseLanguage}
        onConfirm={handleResponseLanguageConfirm}
        onCancel={() => setResponseLangPickerVisible(false)}
      />

      <LanguageChoiceModal
        visible={uiLangPickerVisible}
        title={t('languagePicker.chooseUi')}
        options={uiLanguageOptions}
        initial={currentUiLanguage}
        onConfirm={handleUiLanguageConfirm}
        onCancel={() => setUiLangPickerVisible(false)}
        labelFn={(code) => UI_LANGUAGE_NAMES[code as UiLanguage] ?? code}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.6)',
  },
  drawer: {
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
    width: DRAWER_WIDTH,
    backgroundColor: Colors.cardSolid,
    paddingHorizontal: Spacing.xl,
  },
  userSection: {
    paddingBottom: Spacing.xl,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.border,
  },
  email: {
    marginTop: Spacing.xs,
  },
  signInCta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.sm,
    backgroundColor: Colors.cyan,
    borderRadius: Radii.pill,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.lg,
  },
  signInCtaText: {
    color: Colors.black,
    fontSize: 15,
    fontWeight: '700',
  },
  quotaSection: {
    paddingVertical: Spacing.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.border,
  },
  quotaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  importMinutes: {
    color: Colors.textMuted,
    textAlign: 'right',
    marginTop: Spacing.sm,
  },
  quotaLabel: {
    color: Colors.textMuted,
  },
  planRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    marginTop: Spacing.xs,
  },
  planBadge: {
    color: Colors.black,
    backgroundColor: Colors.cyan,
    fontSize: 13,
    fontWeight: '700',
    paddingHorizontal: Spacing.sm,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
  },
  planFree: {
    color: Colors.textSecondary,
    fontSize: 15,
    marginTop: Spacing.xs,
  },
  expiryText: {
    color: Colors.textMuted,
  },
  quotaRight: {
    alignItems: 'flex-end',
  },
  quotaValue: {
    color: Colors.cyan,
    fontSize: 18,
    fontWeight: '600',
  },
  menuSection: {
    flex: 1,
  },
  menuSectionContent: {
    paddingTop: Spacing.md,
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingVertical: Spacing.md,
  },
  menuItemText: {
    color: Colors.textSecondary,
    fontSize: 15,
  },
  analyticsRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
  },
  analyticsLabels: {
    flex: 1,
  },
  analyticsHint: {
    color: Colors.textMuted,
    marginTop: 2,
  },
  responseLangRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
  },
  responseLangLabels: {
    flex: 1,
  },
  responseLangHint: {
    color: Colors.textMuted,
    marginTop: 2,
  },
  responseLangValue: {
    color: Colors.cyan,
    fontSize: 15,
  },
  fluentRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
  },
  fluentLabels: {
    flex: 1,
  },
  fluentHint: {
    color: Colors.textMuted,
    marginTop: 2,
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: Colors.border,
    paddingTop: Spacing.lg,
  },
  signOutButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  signOutText: {
    color: Colors.error,
    fontSize: 15,
    fontWeight: '500',
  },
  deleteAccountButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    marginTop: Spacing.lg,
  },
  deleteAccountText: {
    color: Colors.textMuted,
    fontSize: 14,
  },
});
