import type { TFunction } from 'i18next';

import { getLanguageName } from '@/constants/languages';

/** A date of the import allowance (`resets_at`) as "Sat, 27 Dec" in the UI language. */
export function formatImportDate(iso: string, locale: string): string {
  return new Date(iso).toLocaleDateString(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

/** Language codes as "English, German and Spanish": names sorted, the last joined by "and". */
export function formatLanguageList(codes: readonly string[], t: TFunction): string {
  const names = codes.map(getLanguageName).sort((a, b) => a.localeCompare(b));
  if (names.length <= 1) return names[0] ?? '';
  return t('imports.listAnd', {
    items: names.slice(0, -1).join(', '),
    last: names[names.length - 1],
  });
}

/** The text with its first letter in upper case, for a phrase that starts a sentence. */
export function capitalizeFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
