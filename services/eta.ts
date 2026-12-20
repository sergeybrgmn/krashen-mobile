import type { TFunction } from 'i18next';

/**
 * A wait as words: "less than a minute", "about 6 minutes". Every `{{time}}` in the import copy
 * comes from here. The server owns the number; this only formats it. Never seconds, never a
 * countdown.
 */
export function formatEta(seconds: number, t: TFunction): string {
  if (seconds < 50) return t('imports.time.underMinute');
  return t('imports.time.minutes', { count: Math.ceil(seconds / 60) });
}
