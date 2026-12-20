import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import type { TFunction } from 'i18next';

import { LanguageChoiceModal } from '@/components/language-choice-modal';
import { ThemedText } from '@/components/themed-text';
import { LANGUAGES, getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useAuthToken } from '@/hooks/use-auth-token';
import { useExplanationLanguage } from '@/hooks/use-explanation-language';
import { useImports } from '@/hooks/use-imports';
import { posthog } from '@/services/analytics';
import { ApiError } from '@/services/api';
import { formatEta } from '@/services/eta';
import { formatImportDate } from '@/services/import-format';
import { ImportItem, ImportQuote, fetchImportQuote } from '@/services/imports';

const LANGUAGE_CODES = LANGUAGES.map((l) => l.code);

/** What the opener already knows about the episode; the quote fills in the rest. */
export interface ConfirmTarget {
  episodeId: string;
  episodeTitle: string;
  /** The row's price; null when the opener doesn't know it. */
  minutes: number | null;
  targetLanguage: string;
}

interface Props {
  target: ConfirmTarget;
  /** Created, or the existing import of the episode in that language. */
  onAdded: (item: ImportItem, created: boolean) => void;
  onCancel: () => void;
  /** The server says the caller is not Pro: the host closes the sheet and shows the paywall. */
  onProRequired: () => void;
  /** The kill switch is off. */
  onDisabled: () => void;
}

interface Refusal {
  minutes?: number | null;
  left?: number;
  limit?: number;
  resetsAt?: string | null;
}

/** The sentence for a refusal `code`, with the numbers that came with it. */
function refusalText(code: string | null | undefined, r: Refusal, t: TFunction, locale: string) {
  switch (code) {
    case 'not_enough_minutes':
      return t('imports.confirm.notEnough', {
        minutes: r.minutes ?? 0,
        left: r.left ?? 0,
        date: r.resetsAt ? formatImportDate(r.resetsAt, locale) : '',
      });
    case 'too_long':
      return t('imports.confirm.tooLong', { minutes: r.minutes ?? 0, limit: r.limit ?? 0 });
    case 'too_many_in_progress':
      return r.limit != null
        ? t('imports.confirm.tooMany', { limit: r.limit })
        : t('imports.confirm.tooManyNoLimit');
    case 'length_unknown':
      return t('imports.confirm.lengthUnknown');
    case 'language_not_supported':
      return t('imports.confirm.notSupported');
    default:
      return t('imports.confirm.failed');
  }
}

/** "Add this episode?": its price against the minutes left, the language, and the wait, before
 * anything starts. What it shows is what is charged. */
export function ImportConfirmSheet({ target, onAdded, onCancel, onProRequired, onDisabled }: Props) {
  const { t, i18n } = useTranslation();
  const getToken = useAuthToken();
  const { add, allowance } = useImports();
  const { saveExplanationLanguage } = useExplanationLanguage();

  const [language, setLanguage] = useState(target.targetLanguage);
  const [pickerVisible, setPickerVisible] = useState(false);
  const [quote, setQuote] = useState<ImportQuote | null>(null);
  const [quoteFailed, setQuoteFailed] = useState(false);
  // Bumped to ask for the quote again (a retry, or the price changed on "Add episode").
  const [quoteNonce, setQuoteNonce] = useState(0);
  const [adding, setAdding] = useState(false);
  // A refusal of "Add episode", in place of the price.
  const [addError, setAddError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setQuote(null);
    setQuoteFailed(false);
    (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error('Not signed in');
        const q = await fetchImportQuote(token, target.episodeId, language, controller.signal);
        if (controller.signal.aborted) return;
        setQuote(q);
        posthog?.capture('import_confirm_shown', {
          minutes: q.minutes,
          minutes_left: q.minutes_left,
          can_add: q.can_add,
          reason: q.reason,
          target_language: language,
        });
        if (!q.can_add && q.reason) posthog?.capture('import_blocked', { reason: q.reason });
      } catch (e) {
        if (controller.signal.aborted) return;
        const err = e as ApiError;
        if (err.status === 403 && err.detail?.code === 'pro_required') onProRequired();
        else if (err.detail?.code === 'imports_disabled') onDisabled();
        else setQuoteFailed(true);
      }
    })();
    return () => controller.abort();
    // The callbacks come from the host and only close the sheet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.episodeId, language, quoteNonce, getToken]);

  const handleLanguage = (code: string) => {
    setPickerVisible(false);
    setAddError(null);
    setLanguage(code);
  };

  const handleAdd = async () => {
    if (!quote?.can_add || quote.minutes == null || adding) return;
    setAdding(true);
    setAddError(null);
    try {
      const { item, created } = await add(target.episodeId, language, quote.minutes);
      void saveExplanationLanguage(language);
      if (created) {
        posthog?.capture('import_started', {
          minutes: quote.minutes,
          target_language: language,
          needs_transcript: quote.needs_transcript,
        });
      }
      onAdded(item, created);
    } catch (e) {
      const err = e as ApiError;
      const code = err.detail?.code;
      const d = err.detail ?? {};
      if (code === 'price_changed') {
        // It costs more now: the new price, and the user confirms again.
        setQuoteNonce((n) => n + 1);
      } else if (err.status === 403 && code === 'pro_required') {
        onProRequired();
      } else if (code === 'imports_disabled') {
        onDisabled();
      } else if (err.status === 409) {
        posthog?.capture('import_blocked', { reason: code ?? 'unknown' });
        setAddError(
          refusalText(
            code,
            {
              minutes: d.minutes,
              left: d.minutes_left,
              limit: code === 'too_long' ? d.minutes_limit : d.limit,
              resetsAt: d.resets_at,
            },
            t,
            i18n.language,
          ),
        );
      } else {
        setAddError(t('imports.confirm.failed'));
      }
    } finally {
      setAdding(false);
    }
  };

  // The price: the quote's, or what the row knew until it is in.
  let price: { text: string; refused: boolean } | null = null;
  if (addError) {
    price = { text: addError, refused: true };
  } else if (quote && !quote.can_add) {
    price = {
      text: refusalText(
        quote.reason,
        {
          minutes: quote.minutes,
          left: quote.minutes_left,
          limit: quote.minutes_limit,
          resetsAt: quote.resets_at,
        },
        t,
        i18n.language,
      ),
      refused: true,
    };
  } else {
    const minutes = quote ? quote.minutes : target.minutes;
    const left = quote ? quote.minutes_left : allowance?.left;
    if (minutes === 0) price = { text: t('imports.confirm.free'), refused: false };
    else if (minutes != null && left != null) {
      price = { text: t('imports.confirm.uses', { minutes, left }), refused: false };
    }
  }

  let wait: string | null = null;
  if (quote?.can_add) {
    if (quote.minutes === 0) wait = t('imports.confirm.etaInstant');
    else if (!quote.needs_transcript) {
      wait = t('imports.confirm.etaExplanationsOnly', { total: formatEta(quote.eta_seconds, t) });
    } else {
      wait = t('imports.confirm.eta', {
        total: formatEta(quote.eta_seconds, t),
        listen: formatEta(quote.listen_eta_seconds, t),
      });
    }
  }

  const canAdd = !!quote?.can_add && quote.minutes != null && !adding && !addError;

  return (
    <View>
      <ThemedText style={styles.heading}>{t('imports.confirm.title')}</ThemedText>
      <ThemedText style={styles.episodeTitle} numberOfLines={3}>
        {target.episodeTitle}
      </ThemedText>

      {price && (
        <ThemedText style={[styles.price, price.refused && styles.refused]}>{price.text}</ThemedText>
      )}

      <View style={styles.languageRow}>
        <ThemedText style={styles.languageText}>
          {t('imports.confirm.explanationsIn', { language: getLanguageName(language) })}
        </ThemedText>
        <Pressable onPress={() => setPickerVisible(true)} hitSlop={8} accessibilityRole="button">
          <ThemedText style={styles.link}>{t('imports.confirm.change')}</ThemedText>
        </Pressable>
      </View>

      {quoteFailed ? (
        <Pressable
          onPress={() => setQuoteNonce((n) => n + 1)}
          accessibilityRole="button"
          style={styles.waitRow}
        >
          <ThemedText style={styles.wait}>
            {t('imports.confirm.quoteFailed')}{' '}
            <ThemedText style={styles.link}>{t('imports.retry')}</ThemedText>
          </ThemedText>
        </Pressable>
      ) : wait ? (
        <ThemedText style={[styles.wait, styles.waitRow]}>{wait}</ThemedText>
      ) : !quote ? (
        <ActivityIndicator color={Colors.cyan} style={[styles.waitRow, styles.spinner]} />
      ) : null}

      <View style={styles.buttons}>
        <Pressable style={styles.secondaryButton} onPress={onCancel} accessibilityRole="button">
          <ThemedText style={styles.secondaryText}>{t('common.cancel')}</ThemedText>
        </Pressable>
        <Pressable
          style={[styles.primaryButton, !canAdd && styles.disabled]}
          onPress={() => void handleAdd()}
          disabled={!canAdd}
          accessibilityRole="button"
          accessibilityState={{ disabled: !canAdd }}
        >
          {adding ? (
            <ActivityIndicator color={Colors.black} />
          ) : (
            <ThemedText style={styles.primaryText}>{t('imports.confirm.add')}</ThemedText>
          )}
        </Pressable>
      </View>

      <LanguageChoiceModal
        visible={pickerVisible}
        title={t('languagePicker.chooseExplanations')}
        options={LANGUAGE_CODES}
        initial={language}
        onConfirm={handleLanguage}
        onCancel={() => setPickerVisible(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  heading: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.8,
  },
  episodeTitle: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600',
    color: Colors.textPrimary,
    marginTop: Spacing.sm,
  },
  price: {
    fontSize: 15,
    lineHeight: 22,
    color: Colors.textPrimary,
    marginTop: Spacing.lg,
  },
  refused: {
    color: Colors.orange,
  },
  languageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.md,
    marginTop: Spacing.md,
    paddingVertical: Spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
  },
  languageText: {
    flex: 1,
    fontSize: 15,
    color: Colors.textSecondary,
  },
  link: {
    fontSize: 15,
    color: Colors.cyan,
    fontWeight: '600',
  },
  waitRow: {
    marginTop: Spacing.md,
  },
  wait: {
    fontSize: 14,
    lineHeight: 20,
    color: Colors.textSecondary,
  },
  spinner: {
    alignSelf: 'flex-start',
  },
  buttons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: Spacing.md,
    marginTop: Spacing.xxl,
  },
  secondaryButton: {
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.md,
    borderRadius: Radii.pill,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  secondaryText: {
    color: Colors.textSecondary,
    fontSize: 15,
  },
  primaryButton: {
    minWidth: 140,
    alignItems: 'center',
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.md,
    borderRadius: Radii.pill,
    backgroundColor: Colors.cyan,
  },
  disabled: {
    opacity: 0.4,
  },
  primaryText: {
    color: Colors.black,
    fontSize: 15,
    fontWeight: '600',
  },
});
