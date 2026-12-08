import { Platform } from 'react-native';
import Purchases, { LOG_LEVEL } from 'react-native-purchases';

const RC_KEY_IOS = process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY ?? '';
const RC_KEY_ANDROID = process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY ?? '';
const RC_KEY = Platform.OS === 'ios' ? RC_KEY_IOS : RC_KEY_ANDROID;

/**
 * False when this build has no RevenueCat key for its platform (Android, until
 * Play billing is set up), so nothing can be bought and no paywall can be shown.
 * Derived from the key rather than from configuration, so it holds before
 * `configurePurchases()` runs too.
 */
export const purchasesAvailable = RC_KEY !== '';

/**
 * The RevenueCat entitlement that grants Pro. This string is the only hard link
 * between this codebase and the RevenueCat dashboard: it must match the
 * entitlement identifier there exactly, or no purchase is ever recognised.
 * Changing it requires a new build, unlike everything else about the paywall.
 */
export const PRO_ENTITLEMENT = 'pro';

let configured = false;

/**
 * Call once on app startup (before any Purchases calls).
 * Safe to call on web — silently skips if no key is available.
 */
export function configurePurchases(): void {
  if (!RC_KEY || configured) return;

  Purchases.configure({ apiKey: RC_KEY });

  if (__DEV__) {
    Purchases.setLogLevel(LOG_LEVEL.DEBUG);
  }

  configured = true;
}

/**
 * Link the RevenueCat anonymous user to a Clerk user id.
 * Call after Clerk sign-in so webhooks carry the right `app_user_id`.
 */
export async function identifyUser(clerkUserId: string): Promise<void> {
  if (!configured) return;
  await Purchases.logIn(clerkUserId);
}

/**
 * Unlink the current user on sign-out.
 */
export async function resetUser(): Promise<void> {
  if (!configured) return;
  await Purchases.logOut();
}
