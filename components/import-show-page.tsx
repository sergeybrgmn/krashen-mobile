import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, View } from 'react-native';

import { ImportEpisodeRow } from '@/components/import-episode-row';
import { useImportSheets } from '@/components/import-sheets';
import type { ImportOpenSource } from '@/components/import-search';
import { LanguageChoiceModal } from '@/components/language-choice-modal';
import { SearchField } from '@/components/search-field';
import { ShowArtwork } from '@/components/show-artwork';
import { ThemedText } from '@/components/themed-text';
import { getDeviceLanguageCode } from '@/constants/device-locale';
import { LANGUAGES, getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useAuthToken } from '@/hooks/use-auth-token';
import { useExplanationLanguage } from '@/hooks/use-explanation-language';
import { useImports } from '@/hooks/use-imports';
import { useMe } from '@/hooks/use-me';
import { usePaywall } from '@/hooks/use-paywall';
import { posthog } from '@/services/analytics';
import { ApiError } from '@/services/api';
import { isCrispConfigured, openPodcastRequestChat } from '@/services/crisp';
import { formatImportDate, formatLanguageList } from '@/services/import-format';
import {
  ImportItem,
  ImportPodcast,
  ShowEpisode,
  ShowEpisodeState,
  ShowPage,
  fetchShowEpisodes,
  isImportActive,
  openImportPodcast,
} from '@/services/imports';

const SEARCH_DEBOUNCE_MS = 400;
const LANGUAGE_CODES = LANGUAGES.map((l) => l.code);

interface Props {
  /** A show Krashen has: its episodes are fetched directly. */
  podcastId?: string;
  /** A show found in Apple's directory: opened through `POST /api/imports/podcasts`. */
  appleId?: string;
  /** Shown while the show opens. */
  knownTitle?: string;
  knownArtwork?: string;
  source: ImportOpenSource;
}

interface PageInfo {
  podcast: ImportPodcast;
  importable: boolean;
  minutesLimit: number;
  minutesLeft: number;
  resetsAt: string | null;
}

/** One page as the server sent it, with the cursor it was fetched with, so it can be fetched
 * again when one of its rows changes. */
interface LoadedPage {
  cursor: string | null;
  episodes: ShowEpisode[];
}

type OpenError = 'noFeed' | 'unavailable' | 'failed';

function infoFrom(page: ShowPage): PageInfo {
  return {
    podcast: page.podcast,
    importable: page.importable,
    minutesLimit: page.minutes_limit,
    minutesLeft: page.minutes_left,
    resetsAt: page.resets_at,
  };
}

/** A show's page: its allowance, and every episode with what adding it costs. */
export function ImportShowPage({ podcastId, appleId, knownTitle, knownArtwork, source }: Props) {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const getToken = useAuthToken();
  const { me, refetch: refetchMe } = useMe();
  const presentPaywall = usePaywall();
  const { imports, refresh: refreshImports, dismiss } = useImports();
  const { openConfirm, openProgress } = useImportSheets();
  const {
    explanationLanguage,
    loaded: explanationLanguageLoaded,
    saveExplanationLanguage,
  } = useExplanationLanguage();

  // The explanation language the page is priced for: the saved one, the answers' language,
  // the device's, English. Shown above the list, where "Change" picks another one.
  const [language, setLanguage] = useState<string | null>(null);
  const [languagePickerVisible, setLanguagePickerVisible] = useState(false);
  useEffect(() => {
    if (language !== null || !explanationLanguageLoaded) return;
    setLanguage(explanationLanguage ?? me?.response_language ?? getDeviceLanguageCode('en'));
  }, [language, explanationLanguageLoaded, explanationLanguage, me]);

  const [info, setInfo] = useState<PageInfo | null>(null);
  const [pages, setPages] = useState<LoadedPage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [openError, setOpenError] = useState<OpenError | null>(null);
  // A refetch of an open page failed: the list stays, with a retry above it.
  const [listError, setListError] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  // Krashen's id of the show, once known (from the open, for a show found on Apple).
  const podcastIdRef = useRef<string | null>(podcastId ?? null);
  // Bumped by every first-page load; answers for an older one are dropped.
  const generationRef = useRef(0);
  const pagesRef = useRef<LoadedPage[]>([]);
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);
  const openedRef = useRef(false);
  // Read by the first-page load without restarting it when their identity changes.
  const latestRef = useRef({ presentPaywall, refetchMe, source, appleId });
  useEffect(() => {
    latestRef.current = { presentPaywall, refetchMe, source, appleId };
  });

  useEffect(() => {
    const handle = setTimeout(() => setDebouncedQuery(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [query]);

  // The first page: on open, on a retry, and again whenever the language or the search changes.
  useEffect(() => {
    if (!language) return;
    const generation = ++generationRef.current;
    const { presentPaywall, refetchMe, source, appleId } = latestRef.current;
    let cancelled = false;
    (async () => {
      setListLoading(true);
      try {
        const token = await getToken();
        if (!token) return;
        const id = podcastIdRef.current;
        const page = id
          ? await fetchShowEpisodes(token, id, {
              targetLanguage: language,
              q: debouncedQuery || undefined,
            })
          : await openImportPodcast(token, Number(appleId), language);
        if (cancelled || generation !== generationRef.current) return;
        podcastIdRef.current = page.podcast.id;
        setInfo(infoFrom(page));
        setPages([{ cursor: null, episodes: page.episodes }]);
        setNextCursor(page.next_cursor);
        setOpenError(null);
        setListError(false);
        if (!openedRef.current) {
          openedRef.current = true;
          posthog?.capture('import_podcast_opened', {
            source,
            is_private: page.podcast.is_private,
            importable: page.importable,
          });
          if (!page.importable) {
            posthog?.capture('import_blocked', {
              reason: page.not_importable_reason ?? 'language_not_supported',
            });
          }
        }
      } catch (e) {
        if (cancelled || generation !== generationRef.current) return;
        const err = e as ApiError;
        const code = err.detail?.code;
        if (openedRef.current) {
          setListError(true);
          return;
        }
        if (err.status === 403 && code === 'pro_required') {
          // /api/me said Pro, the server says not (it lapsed, or the purchase is still on its
          // way): the paywall, then once more.
          const purchased = await presentPaywall();
          posthog?.capture('import_paywall', { purchased });
          if (purchased) {
            await refetchMe();
            setAttempt((n) => n + 1);
          } else {
            router.back();
          }
          return;
        }
        if (code === 'imports_disabled') void refetchMe();
        setOpenError(
          code === 'podcast_unavailable' || (code === 'podcast_not_found' && podcastIdRef.current)
            ? 'unavailable'
            : code === 'podcast_not_found'
              ? 'noFeed'
              : 'failed',
        );
      } finally {
        if (!cancelled && generation === generationRef.current) setListLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [language, debouncedQuery, attempt, getToken, router]);

  const loadMore = useCallback(async () => {
    const id = podcastIdRef.current;
    if (!id || !language || !nextCursor || loadingMore || listLoading) return;
    const generation = generationRef.current;
    const cursor = nextCursor;
    setLoadingMore(true);
    try {
      const token = await getToken();
      if (!token) return;
      const page = await fetchShowEpisodes(token, id, {
        targetLanguage: language,
        q: debouncedQuery || undefined,
        cursor,
      });
      if (generation !== generationRef.current) return;
      setPages((prev) => [...prev, { cursor, episodes: page.episodes }]);
      setNextCursor(page.next_cursor);
      setInfo(infoFrom(page));
    } catch {
      // The next scroll to the end tries again.
    } finally {
      setLoadingMore(false);
    }
  }, [language, nextCursor, loadingMore, listLoading, debouncedQuery, getToken]);

  // Fetches again the pages holding these episodes, after an import of one of them changed.
  const refetchPagesWith = useCallback(
    async (episodeIds: Set<string>) => {
      const id = podcastIdRef.current;
      if (!id || !language) return;
      const generation = generationRef.current;
      const targets = pagesRef.current
        .map((page, index) => ({ page, index }))
        .filter(({ page }) => page.episodes.some((e) => episodeIds.has(e.id)));
      if (targets.length === 0) return;
      try {
        const token = await getToken();
        if (!token) return;
        for (const { page, index } of targets) {
          const fresh = await fetchShowEpisodes(token, id, {
            targetLanguage: language,
            q: debouncedQuery || undefined,
            cursor: page.cursor,
          });
          if (generation !== generationRef.current) return;
          setPages((prev) =>
            prev.map((p, i) => (i === index ? { ...p, episodes: fresh.episodes } : p)),
          );
          setInfo(infoFrom(fresh));
        }
      } catch {
        // The provider's state is still shown on the rows.
      }
    },
    [language, debouncedQuery, getToken],
  );

  // An import of an episode on the page was created or moved on: that page again.
  const importSeenRef = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    const seen = new Map(imports.map((i) => [i.id, `${i.status}:${i.can_listen}`]));
    const before = importSeenRef.current;
    importSeenRef.current = seen;
    if (!before) return;
    const changed = new Set(
      imports.filter((i) => before.get(i.id) !== seen.get(i.id)).map((i) => i.episode.id),
    );
    if (changed.size > 0) void refetchPagesWith(changed);
  }, [imports, refetchPagesWith]);

  const episodes = pages.flatMap((p) => p.episodes);

  // Picked on this page: saved like a pick in the player, and the list priced again for it.
  const handleLanguagePicked = (code: string) => {
    setLanguagePickerVisible(false);
    void saveExplanationLanguage(code);
    if (code === language) return;
    // The rows' prices are for the old language: off the screen until the new ones are in.
    setPages([]);
    setNextCursor(null);
    setListLoading(true);
    setLanguage(code);
  };

  // The page knows of an import under way that the provider hasn't seen (added on another
  // device, or while nothing here was polling): fetch the list, which also starts the poll.
  const askedForRef = useRef<Set<string>>(new Set());
  const unknownImportIds = episodes
    .map((e) => e.import_id)
    .filter((id): id is string => !!id && !imports.some((i) => i.id === id))
    .join(',');
  useEffect(() => {
    if (!unknownImportIds) return;
    const fresh = unknownImportIds.split(',').filter((id) => !askedForRef.current.has(id));
    if (fresh.length === 0) return;
    fresh.forEach((id) => askedForRef.current.add(id));
    void refreshImports();
  }, [unknownImportIds, refreshImports]);

  const importById = new Map(imports.map((i) => [i.id, i]));
  const rowImport = (episode: ShowEpisode): ImportItem | null => {
    const own = episode.import_id ? importById.get(episode.import_id) : undefined;
    return (
      own ??
      imports.find(
        (i) => i.episode.id === episode.id && i.target_language === language && isImportActive(i),
      ) ??
      null
    );
  };
  const rowState = (episode: ShowEpisode, item: ImportItem | null): ShowEpisodeState => {
    if (item && isImportActive(item)) return 'in_progress';
    if (item?.status === 'ready' && item.target_language === language) return 'ready';
    return episode.state;
  };

  const openPlayer = (episode: ShowEpisode) => {
    if (!info || !language) return;
    router.push({
      pathname: '/player',
      params: { podcastId: info.podcast.id, episodeId: episode.id, targetLanguage: language },
    });
  };

  const handleRowPress = (
    episode: ShowEpisode,
    state: ShowEpisodeState,
    item: ImportItem | null,
  ) => {
    if (state === 'available' && language) {
      openConfirm(
        {
          episodeId: episode.id,
          episodeTitle: episode.title,
          minutes: episode.minutes,
          targetLanguage: language,
        },
        {
          // Added in another language: the page is priced for that one from now on.
          onAdded: (added) => {
            if (added.target_language !== language) setLanguage(added.target_language);
          },
        },
      );
    } else if (state === 'in_progress') {
      const importId = item?.id ?? episode.import_id;
      if (importId) openProgress(importId);
    } else if (state === 'ready') {
      // The user's own import, now seen: off Home's list.
      if (item?.status === 'ready') {
        posthog?.capture('import_opened_ready', { source: 'show_page' });
        void dismiss(item.id);
      }
      openPlayer(episode);
    } else {
      posthog?.capture('import_blocked', { reason: episode.unavailable_reason ?? 'unavailable' });
    }
  };

  const handleAskUs = () => {
    const title = info?.podcast.title ?? knownTitle ?? '';
    posthog?.capture('podcast_request_opened', { source: 'import_not_supported', query: title });
    openPodcastRequestChat(t('home.requestPodcastPrompt'), title);
  };

  const backRow = (
    <View style={styles.backRow}>
      <Pressable onPress={() => router.back()} hitSlop={8} style={styles.backButton}>
        <Ionicons name="chevron-back" size={24} color={Colors.cyan} />
      </Pressable>
    </View>
  );

  // Opening, or it failed: what is already known about the show, and the state under it.
  if (!info) {
    const title = knownTitle ?? '';
    return (
      <View style={[styles.container, styles.padded]}>
        {backRow}
        <View style={styles.opening}>
          <ShowArtwork uri={knownArtwork || null} title={title} size={120} />
          {title ? (
            <ThemedText style={styles.openingTitle} numberOfLines={3}>
              {title}
            </ThemedText>
          ) : null}
          {openError ? (
            <>
              <ThemedText style={[styles.message, styles.centered]}>
                {t(
                  openError === 'noFeed'
                    ? 'imports.noFeed'
                    : openError === 'unavailable'
                      ? 'imports.showUnavailable'
                      : 'imports.openFailed',
                )}
              </ThemedText>
              {openError === 'failed' && (
                <Pressable
                  style={styles.primaryButton}
                  onPress={() => {
                    setOpenError(null);
                    setAttempt((n) => n + 1);
                  }}
                  accessibilityRole="button"
                >
                  <ThemedText style={styles.primaryButtonText}>{t('imports.retry')}</ThemedText>
                </Pressable>
              )}
            </>
          ) : (
            <ActivityIndicator color={Colors.cyan} style={styles.openingSpinner} />
          )}
        </View>
      </View>
    );
  }

  const { podcast } = info;
  const languages = me?.import_languages ?? [];
  const header = (
    <View>
      {backRow}
      <View style={styles.showRow}>
        <ShowArtwork uri={podcast.cover_url} title={podcast.title} size={96} />
        <View style={styles.showText}>
          <ThemedText style={styles.showTitle} numberOfLines={3}>
            {podcast.title}
          </ThemedText>
          {podcast.language ? (
            <ThemedText style={styles.showLanguage}>{getLanguageName(podcast.language)}</ThemedText>
          ) : null}
        </View>
      </View>
      {podcast.is_private && (
        <ThemedText style={styles.privateNote}>{t('imports.privateNote')}</ThemedText>
      )}
      {info.importable && (
        <>
          <View style={styles.allowance}>
            <ThemedText style={styles.allowanceText}>
              {t('imports.minutesLeft', { left: info.minutesLeft, limit: info.minutesLimit })}
            </ThemedText>
            {info.resetsAt ? (
              <ThemedText style={styles.allowanceReset}>
                {t('imports.resetsOn', { date: formatImportDate(info.resetsAt, i18n.language) })}
              </ThemedText>
            ) : null}
          </View>
          <View style={styles.languageRow}>
            <ThemedText style={styles.languageText}>
              {t('imports.confirm.explanationsIn', {
                language: getLanguageName(language ?? 'en'),
              })}
            </ThemedText>
            <Pressable
              onPress={() => setLanguagePickerVisible(true)}
              hitSlop={8}
              accessibilityRole="button"
            >
              <ThemedText style={styles.changeLink}>{t('imports.confirm.change')}</ThemedText>
            </Pressable>
          </View>
          <SearchField
            value={query}
            onChangeText={setQuery}
            placeholder={t('imports.searchEpisodes')}
            clearLabel={t('home.clearSearch')}
            style={styles.search}
          />
          {listError && (
            <Pressable
              style={styles.listError}
              onPress={() => {
                setListError(false);
                setAttempt((n) => n + 1);
              }}
              accessibilityRole="button"
            >
              <ThemedText style={styles.listErrorText}>
                {t('imports.openFailed')}{' '}
                <ThemedText style={styles.link}>{t('imports.retry')}</ThemedText>
              </ThemedText>
            </Pressable>
          )}
          {listLoading && <ActivityIndicator color={Colors.cyan} style={styles.listSpinner} />}
        </>
      )}
    </View>
  );

  if (!info.importable) {
    return (
      <View style={styles.container}>
        <View style={styles.listContent}>
          {header}
          <View style={styles.notSupported}>
            <ThemedText style={styles.notSupportedTitle}>
              {podcast.language
                ? t('imports.notSupportedTitle', { language: getLanguageName(podcast.language) })
                : t('imports.notSupportedTitleUnknown')}
            </ThemedText>
            <ThemedText style={styles.message}>
              {t('imports.notSupportedBody', { languages: formatLanguageList(languages, t) })}
            </ThemedText>
            {isCrispConfigured() && (
              <Pressable style={styles.primaryButton} onPress={handleAskUs} accessibilityRole="button">
                <ThemedText style={styles.primaryButtonText}>{t('imports.askUs')}</ThemedText>
              </Pressable>
            )}
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <FlatList
        data={episodes}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={header}
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.5}
        ListEmptyComponent={
          listLoading ? null : (
            <ThemedText style={styles.message}>{t('imports.noEpisodesMatch')}</ThemedText>
          )
        }
        ListFooterComponent={
          loadingMore ? <ActivityIndicator color={Colors.cyan} style={styles.footer} /> : null
        }
        renderItem={({ item }) => {
          const rowItem = rowImport(item);
          const state = rowState(item, rowItem);
          return (
            <ImportEpisodeRow
              episode={item}
              state={state}
              activeImport={rowItem && isImportActive(rowItem) ? rowItem : null}
              language={language ?? 'en'}
              minutesLimit={info.minutesLimit}
              onPress={() => handleRowPress(item, state, rowItem)}
            />
          );
        }}
      />
      <LanguageChoiceModal
        visible={languagePickerVisible}
        title={t('languagePicker.chooseExplanations')}
        options={LANGUAGE_CODES}
        initial={language}
        onConfirm={handleLanguagePicked}
        onCancel={() => setLanguagePickerVisible(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  padded: {
    paddingHorizontal: Spacing.xl,
  },
  backRow: {
    paddingTop: Spacing.md,
    paddingBottom: Spacing.md,
  },
  backButton: {
    alignSelf: 'flex-start',
    marginLeft: -Spacing.xs,
  },
  opening: {
    alignItems: 'center',
    paddingTop: Spacing.xxl,
    gap: Spacing.lg,
  },
  openingTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: Colors.textPrimary,
    textAlign: 'center',
  },
  openingSpinner: {
    marginTop: Spacing.md,
  },
  listContent: {
    paddingHorizontal: Spacing.xl,
    paddingBottom: 40,
  },
  showRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.lg,
  },
  showText: {
    flex: 1,
    gap: Spacing.xs,
  },
  showTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: Colors.textPrimary,
  },
  showLanguage: {
    fontSize: 14,
    color: Colors.textMuted,
  },
  privateNote: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
    marginTop: Spacing.md,
  },
  allowance: {
    alignSelf: 'flex-start',
    marginTop: Spacing.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderRadius: Radii.lg,
    backgroundColor: 'rgba(6, 182, 212, 0.1)',
    borderWidth: 1,
    borderColor: 'rgba(6, 182, 212, 0.35)',
  },
  allowanceText: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '600',
    color: Colors.cyan,
  },
  allowanceReset: {
    fontSize: 12,
    lineHeight: 16,
    color: Colors.textSecondary,
  },
  languageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.md,
    marginTop: Spacing.lg,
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
  changeLink: {
    fontSize: 15,
    color: Colors.cyan,
    fontWeight: '600',
  },
  search: {
    marginTop: Spacing.lg,
    marginBottom: Spacing.md,
    paddingVertical: Spacing.md,
    borderRadius: Radii.sm,
  },
  listError: {
    marginBottom: Spacing.md,
  },
  listErrorText: {
    fontSize: 14,
    color: Colors.textSecondary,
  },
  link: {
    fontSize: 14,
    color: Colors.cyan,
  },
  listSpinner: {
    marginBottom: Spacing.md,
  },
  message: {
    fontSize: 15,
    lineHeight: 22,
    color: Colors.textSecondary,
    textAlign: 'left',
  },
  centered: {
    textAlign: 'center',
  },
  notSupported: {
    marginTop: Spacing.xxl,
    gap: Spacing.md,
    alignItems: 'flex-start',
  },
  notSupportedTitle: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600',
    color: Colors.textPrimary,
  },
  primaryButton: {
    backgroundColor: Colors.cyan,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.xl,
    borderRadius: Radii.pill,
  },
  primaryButtonText: {
    color: Colors.black,
    fontSize: 15,
    fontWeight: '600',
  },
  footer: {
    paddingVertical: Spacing.lg,
  },
});
