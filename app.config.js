/**
 * app.json, plus Crisp's push notifications on iOS: a reply in the support chat reaches the
 * user with the app closed.
 *
 * Crisp's own config plugin (`notifications.enabled`) is not used, because it also:
 * - rewires Android for Firebase, which the app doesn't have yet;
 * - forces `aps-environment` to production, which breaks development signing. expo-notifications
 *   already adds the entitlement, with the right value.
 * What its native code reads at launch is these three Info.plist keys. "coexistence" makes it
 * hand every notification that isn't Crisp's to expo-notifications.
 */
module.exports = ({ config }) => {
  const websiteId = process.env.EXPO_PUBLIC_CRISP_WEBSITE_ID;
  if (!websiteId) return config;
  return {
    ...config,
    ios: {
      ...config.ios,
      infoPlist: {
        ...config.ios?.infoPlist,
        CrispWebsiteId: websiteId,
        CrispNotificationsEnabled: true,
        CrispNotificationsMode: 'coexistence',
      },
    },
  };
};
