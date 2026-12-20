import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { SearchField } from '@/components/search-field';
import { ShowArtwork } from '@/components/show-artwork';
import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useMe } from '@/hooks/use-me';
import { usePaywall } from '@/hooks/use-paywall';
import { posthog } from '@/services/analytics';
import { formatLanguageList } from '@/services/import-format';
import {
  ApplePodcast,
  AppleSearchError,
  appleIdFromLink,
  lookupApplePodcast,
  searchApplePodcasts,
} from '@/services/imports';

/** Where the user started adding a podcast, for `import_podcast_opened`. */
export type ImportOpenSource = 'search' | 'home_link' | 'search_empty' | 'more_episodes';

const DEBOUNCE_MS = 400;
const MIN_QUERY_LENGTH = 2;

type SearchStatus = 'idle' | 'loading' | 'done' | 'busy' | 'failed';

interface Props {
  /** From Home's empty search: searched at once. */
  initialQuery?: string;
  source: ImportOpenSource;
}

/** Searches Apple's podcast directory from the phone; a show tapped opens its page. */
export function ImportSearch({ initialQuery, source }: Props) {
  const router = useRouter();
  const { t } = useTranslation();
  const { me, refetch: refetchMe } = useMe();
  const presentPaywall = usePaywall();

  const [query, setQuery] = useState(initialQuery ?? '');
  const [results, setResults] = useState<ApplePodcast[]>([]);
  const [status, setStatus] = useState<SearchStatus>('idle');
  // The query the results are for, for "No podcasts found for …".
  const [resultsQuery, setResultsQuery] = useState('');
  // The query Home handed over is searched without the debounce.
  const firstSearchRef = useRef(true);

  useEffect(() => {
    const trimmed = query.trim();
    const linkId = appleIdFromLink(trimmed);
    const immediate = firstSearchRef.current;
    firstSearchRef.current = false;
    if (!linkId && trimmed.length < MIN_QUERY_LENGTH) {
      setStatus('idle');
      setResults([]);
      return;
    }
    // A new search aborts the one in flight (the cleanup below).
    const controller = new AbortController();
    const timer = setTimeout(
      async () => {
        setStatus('loading');
        try {
          const shows = linkId
            ? await lookupApplePodcast(linkId, controller.signal)
            : await searchApplePodcasts(trimmed, controller.signal);
          if (controller.signal.aborted) return;
          setResults(shows);
          setResultsQuery(trimmed);
          setStatus('done');
          // Never the query text itself.
          posthog?.capture('import_search', {
            query_length: trimmed.length,
            results: shows.length,
            via: linkId ? 'link' : 'text',
          });
        } catch (e) {
          if (controller.signal.aborted) return;
          const httpStatus = (e as AppleSearchError).status;
          setStatus(httpStatus === 403 || httpStatus === 429 ? 'busy' : 'failed');
        }
      },
      immediate ? 0 : DEBOUNCE_MS,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const handleOpen = async (show: ApplePodcast) => {
    Keyboard.dismiss();
    // Free users can search; opening a show is Pro. Before /api/me is in, the server decides
    // (the show page shows the paywall on its refusal).
    if (me && !me.is_subscribed) {
      const purchased = await presentPaywall();
      posthog?.capture('import_paywall', { purchased });
      if (!purchased) return;
      await refetchMe();
    }
    router.push({
      pathname: '/add-podcast',
      params: {
        appleId: String(show.collectionId),
        title: show.collectionName,
        artwork: show.artworkUrl100 ?? '',
        source,
      },
    });
  };

  const languages = me?.import_languages ?? [];
  const showIntro = query.trim() === '';

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Pressable onPress={() => router.back()} hitSlop={8} style={styles.backButton}>
          <Ionicons name="chevron-back" size={24} color={Colors.cyan} />
        </Pressable>
        <ThemedText type="subtitle" style={styles.title}>
          {t('imports.title')}
        </ThemedText>
      </View>

      <SearchField
        value={query}
        onChangeText={setQuery}
        placeholder={t('imports.searchPlaceholder')}
        clearLabel={t('home.clearSearch')}
        style={styles.search}
        autoFocus={!initialQuery}
      />

      {showIntro ? (
        <View style={styles.intro}>
          <ThemedText style={styles.introText}>{t('imports.searchIntro')}</ThemedText>
          {languages.length > 0 && (
            <ThemedText style={styles.hintText}>
              {t('imports.languagesHint', { languages: formatLanguageList(languages, t) })}
            </ThemedText>
          )}
        </View>
      ) : status === 'busy' || status === 'failed' ? (
        <ThemedText style={styles.message}>
          {t(status === 'busy' ? 'imports.searchBusy' : 'imports.searchFailed')}
        </ThemedText>
      ) : status === 'loading' && results.length === 0 ? (
        <ActivityIndicator color={Colors.cyan} style={styles.loader} />
      ) : status === 'done' && results.length === 0 ? (
        <ThemedText style={styles.message}>
          {t('imports.noResults', { query: resultsQuery })}
        </ThemedText>
      ) : (
        <FlatList
          data={results}
          keyExtractor={(item) => String(item.collectionId)}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={styles.list}
          showsVerticalScrollIndicator={false}
          renderItem={({ item }) => (
            <Pressable
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              onPress={() => void handleOpen(item)}
              accessibilityRole="button"
            >
              <ShowArtwork uri={item.artworkUrl100} title={item.collectionName} size={56} />
              <View style={styles.rowText}>
                <ThemedText style={styles.rowTitle} numberOfLines={2}>
                  {item.collectionName}
                </ThemedText>
                {item.artistName ? (
                  <ThemedText style={styles.rowMeta} numberOfLines={1}>
                    {item.artistName}
                  </ThemedText>
                ) : null}
                {item.trackCount != null && (
                  <ThemedText style={styles.rowMeta}>
                    {t('home.episodeCount', { count: item.trackCount })}
                  </ThemedText>
                )}
              </View>
              <Ionicons name="chevron-forward" size={16} color={Colors.textMuted} />
            </Pressable>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.md,
    paddingBottom: Spacing.lg,
  },
  backButton: {
    marginLeft: -Spacing.xs,
  },
  title: {
    flex: 1,
  },
  search: {
    marginHorizontal: Spacing.xl,
    paddingVertical: Spacing.md,
    borderRadius: Radii.sm,
  },
  intro: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.xl,
    gap: Spacing.md,
  },
  introText: {
    fontSize: 15,
    lineHeight: 22,
    color: Colors.textSecondary,
  },
  hintText: {
    fontSize: 14,
    lineHeight: 20,
    color: Colors.textMuted,
  },
  message: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.xl,
    fontSize: 15,
    lineHeight: 22,
    color: Colors.textSecondary,
  },
  loader: {
    marginTop: Spacing.xxl,
  },
  list: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.md,
    paddingBottom: 40,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingVertical: Spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.border,
  },
  rowPressed: {
    opacity: 0.7,
  },
  rowText: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '600',
    color: Colors.textPrimary,
  },
  rowMeta: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
  },
});
