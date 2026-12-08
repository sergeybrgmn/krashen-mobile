import { useCallback } from 'react';
import { Alert, Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import RevenueCatUI, { PAYWALL_RESULT } from 'react-native-purchases-ui';
import { posthog } from '@/services/analytics';
import { PRO_ENTITLEMENT, purchasesAvailable } from '@/services/purchases';

/** Shape of the errors RevenueCat rejects with. All fields are best-effort. */
type PaywallError = {
  code?: string | number;
  readableErrorCode?: string;
  underlyingErrorMessage?: string;
  message?: string;
};

/**
 * Returns a function that presents the RevenueCat paywall.
 * Resolves to `true` if the user purchased or restored, `false` otherwise —
 * including on failure, so callers can treat it as "did not buy" and their
 * existing `if (!purchased) return` paths stay correct.
 *
 * The paywall is designed in the RevenueCat dashboard — no React code needed.
 * It auto-closes on successful purchase and returns the result.
 *
 * Failures are contained here rather than at the seven call sites. That matters
 * most on the Pro-gated player, where an uncaught throw skipped the
 * `router.back()` branch and stranded the user on a screen they couldn't use.
 *
 * A build with no RevenueCat key for its platform (Android, until Play billing
 * is set up) can't show a paywall at all, so it gets an alert saying why and
 * `false`. That is handled here for the same reason: every call site already
 * treats `false` as "did not buy".
 */
export function usePaywall() {
  const { t } = useTranslation();

  const reportFailure = useCallback(
    (reason: string, err?: PaywallError) => {
      // RevenueCat's debug logging is __DEV__-only, so a TestFlight build
      // reports nothing on its own. Capture the underlying cause here or
      // configuration errors are undiagnosable off a cable.
      posthog?.capture('paywall_error', {
        reason,
        code: err?.code ?? null,
        readable_error_code: err?.readableErrorCode ?? null,
        underlying_error_message: err?.underlyingErrorMessage ?? null,
        message: err?.message ?? null,
      });
      Alert.alert(t('errors.paywallTitle'), t('errors.paywallUnavailable'));
    },
    [t],
  );

  const presentPaywall = useCallback(async (): Promise<boolean> => {
    // No key for this platform: RevenueCat was never configured, and the paywall
    // would show nothing at all. Say why instead; no paywall_shown, as none was.
    if (!purchasesAvailable) {
      posthog?.capture('paywall_unavailable', { platform: Platform.OS });
      if (Platform.OS === 'android') {
        Alert.alert(t('errors.proUnavailableTitle'), t('errors.proUnavailableAndroid'));
      } else {
        Alert.alert(t('errors.paywallTitle'), t('errors.paywallUnavailable'));
      }
      return false;
    }

    posthog?.capture('paywall_shown');

    let result: PAYWALL_RESULT;
    try {
      result = await RevenueCatUI.presentPaywallIfNeeded({
        requiredEntitlementIdentifier: PRO_ENTITLEMENT,
      });
    } catch (e) {
      // Thrown for configuration problems — products missing from App Store
      // Connect, entitlement name mismatch — and for store failures.
      reportFailure('threw', e as PaywallError);
      return false;
    }

    // The paywall can also fail without throwing.
    if (result === PAYWALL_RESULT.ERROR) {
      reportFailure('result_error');
      return false;
    }

    const purchased =
      result === PAYWALL_RESULT.PURCHASED ||
      result === PAYWALL_RESULT.RESTORED;

    posthog?.capture(purchased ? 'paywall_purchased' : 'paywall_dismissed');

    return purchased;
  }, [reportFailure, t]);

  return presentPaywall;
}
