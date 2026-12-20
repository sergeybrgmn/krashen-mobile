import { useAuth } from '@clerk/clerk-expo';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { EpisodeCard } from '@/components/episode-card';
import { ImportRow } from '@/components/import-row';
import { useImportSheets } from '@/components/import-sheets';
import { LanguageChoiceModal } from '@/components/language-choice-modal';
import { LanguagePicker } from '@/components/language-picker';
import { PodcastAbout } from '@/components/podcast-about';
import { PodcastCard } from '@/components/podcast-card';
import { ProfileDrawer } from '@/components/profile-drawer';
import { SearchField } from '@/components/search-field';
import { ThemedText } from '@/components/themed-text';
import { UserAvatar } from '@/components/user-avatar';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useExplanationLanguage } from '@/hooks/use-explanation-language';
import { useEpisodeProgress } from '@/hooks/use-episode-progress';
import { useEpisodes } from '@/hooks/use-episodes';
import { useImports } from '@/hooks/use-imports';
import { useMe } from '@/hooks/use-me';
import { usePaywall } from '@/hooks/use-paywall';
import { usePodcasts } from '@/hooks/use-podcasts';
import { Episode, Podcast } from '@/services/api';
import { ImportItem } from '@/services/imports';
import { posthog } from '@/services/analytics';
import { isCrispConfigured, openPodcastRequestChat } from '@/services/crisp';
import { matchesSearch } from '@/services/text-search';

export default function HomeScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const { isLoaded, isSignedIn } = useAuth();
  const {
    podcasts,
    loading: podcastsLoading,
    languages,
    refetch: refetchPodcasts,
  } = usePodcasts();
  const { me, refetch: refetchMe } = useMe();
  const presentPaywall = usePaywall();
  const showProBadge = !me?.is_subscribed;
  const {
    explanationLanguage,
    loaded: explanationLangLoaded,
    saveExplanationLanguage,
  } = useExplanationLanguage();

  const [languageFilter, setLanguageFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPodcast, setSelectedPodcast] = useState<Podcast | null>(null);
  const {
    episodes,
    loading: episodesLoading,
    refetch: refetchEpisodes,
  } = useEpisodes(selectedPodcast?.id ?? null);
  const { progress, refetch: refetchProgress } = useEpisodeProgress(
    selectedPodcast?.id ?? null,
    episodes,
  );

  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([refetchPodcasts(), refetchEpisodes(), refetchProgress()]);
    setRefreshing(false);
  }, [refetchPodcasts, refetchEpisodes, refetchProgress]);

  // Skip the first focus — initial mount already fetched.
  const isFirstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (isFirstFocus.current) {
        isFirstFocus.current = false;
        return;
      }
      void refetchPodcasts();
      void refetchEpisodes();
      void refetchProgress();
    }, [refetchPodcasts, refetchEpisodes, refetchProgress]),
  );

  // An added episode became listenable, ready or failed: a new show, episode or explanation
  // language may be in the catalog now.
  const { catalogVersion, imports, dismiss: dismissImport } = useImports();
  const { openProgress } = useImportSheets();
  const seenCatalogVersion = useRef(catalogVersion);
  useEffect(() => {
    if (seenCatalogVersion.current === catalogVersion) return;
    seenCatalogVersion.current = catalogVersion;
    void refetchPodcasts();
    void refetchEpisodes();
  }, [catalogVersion, refetchPodcasts, refetchEpisodes]);

  const [pickerVisible, setPickerVisible] = useState(false);
  const [pendingEpisode, setPendingEpisode] = useState<Episode | null>(null);
  const [drawerVisible, setDrawerVisible] = useState(false);

  // A guest reaching Home is the top of the demo funnel — fire once per session.
  const demoEnteredRef = useRef(false);
  useEffect(() => {
    if (isLoaded && !isSignedIn && !demoEnteredRef.current) {
      demoEnteredRef.current = true;
      posthog?.capture('demo_mode_entered');
    }
  }, [isLoaded, isSignedIn]);

  // The whole catalog is already on the device (one ETag-cached call), so search
  // is a local filter combined with the language chip — no backend round-trip.
  // Shows the user added (private to them) come first.
  const filteredPodcasts = useMemo(() => {
    const matching = podcasts.filter(
      (p) =>
        (!languageFilter || p.language.toLowerCase() === languageFilter) &&
        matchesSearch(searchQuery, [p.title, p.description]),
    );
    return [...matching.filter((p) => p.is_private), ...matching.filter((p) => !p.is_private)];
  }, [podcasts, languageFilter, searchQuery]);

  // Ignores the language chip: tells "we don't have it" apart from "it's there,
  // just in another language". Only the first is worth a request.
  const trimmedQuery = searchQuery.trim();
  const catalogHasMatch = useMemo(
    () =>
      !trimmedQuery ||
      podcasts.some((p) => matchesSearch(trimmedQuery, [p.title, p.description])),
    [podcasts, trimmedQuery],
  );
  const searchFoundNothing = trimmedQuery !== '' && filteredPodcasts.length === 0;

  // Searches the catalog can't answer are a free list of the shows users want.
  // Captured once the query settles, and once per distinct query.
  const lastNoResultsQuery = useRef<string | null>(null);
  useEffect(() => {
    if (!trimmedQuery || catalogHasMatch || podcastsLoading) return;
    const handle = setTimeout(() => {
      const key = trimmedQuery.toLowerCase();
      if (lastNoResultsQuery.current === key) return;
      lastNoResultsQuery.current = key;
      posthog?.capture('podcast_search_no_results', { query: trimmedQuery });
    }, 1500);
    return () => clearTimeout(handle);
  }, [trimmedQuery, catalogHasMatch, podcastsLoading]);

  // Guests browse only the demo podcasts, and an anonymous request has no one to
  // answer, so requests are for signed-in users.
  const canRequestPodcast = isCrispConfigured() && !!isSignedIn;
  // Users add any podcast themselves (code_tasks/user_imports.md); it replaces the request.
  // Off (the server's kill switch, or an older server): Home is as it was.
  const importsOn = !!isSignedIn && me?.imports_enabled === true;
  const openAddPodcast = useCallback(
    (source: 'home_link' | 'search_empty') => {
      router.push({
        pathname: '/add-podcast',
        params: source === 'search_empty' ? { q: trimmedQuery, source } : { source },
      });
    },
    [router, trimmedQuery],
  );
  const openMoreEpisodes = useCallback(() => {
    if (!selectedPodcast) return;
    router.push({
      pathname: '/add-podcast',
      params: {
        podcastId: selectedPodcast.id,
        title: selectedPodcast.title,
        artwork: selectedPodcast.cover_url ?? '',
        source: 'more_episodes',
      },
    });
  }, [router, selectedPodcast]);
  const handleRequestPodcast = useCallback(
    (source: 'search_empty' | 'home') => {
      const query = source === 'search_empty' ? trimmedQuery : undefined;
      posthog?.capture('podcast_request_opened', { source, ...(query ? { query } : {}) });
      openPodcastRequestChat(t('home.requestPodcastPrompt'), query);
    },
    [trimmedQuery, t],
  );

  const handleLanguageFilter = useCallback(
    (lang: string | null) => {
      setLanguageFilter(lang);
      if (
        selectedPodcast &&
        lang &&
        selectedPodcast.language.toLowerCase() !== lang
      ) {
        setSelectedPodcast(null);
      }
    },
    [selectedPodcast],
  );

  const handleSelectPodcast = useCallback((podcast: Podcast) => {
    Keyboard.dismiss();
    setSelectedPodcast(podcast);
  }, []);

  const openPlayer = useCallback(
    (episode: Episode, lang: string) => {
      if (!selectedPodcast) return;
      router.push({
        pathname: '/player',
        params: {
          podcastId: selectedPodcast.id,
          episodeId: episode.id,
          targetLanguage: lang,
        },
      });
    },
    [selectedPodcast, router],
  );

  const handleEpisodeTap = useCallback(
    async (episode: Episode) => {
      if (!selectedPodcast || !explanationLangLoaded) return;

      // Gate PRO-locked episodes upfront so unprocessed-but-valuable episodes
      // (transcript only, no explanations) still surface the paywall. Guests are
      // in demo mode — never show them a paywall; the curated demo episodes open
      // directly (PRO badges are cosmetic for a guest).
      if (isSignedIn && !episode.is_free && !me?.is_subscribed) {
        const purchased = await presentPaywall();
        if (!purchased) return;
        await refetchMe();
      }

      const options = episode.explanation_languages ?? [];

      // No explanations yet — open the player anyway; user can still ask questions.
      if (options.length === 0) {
        openPlayer(episode, '');
        return;
      }

      // Saved pick works for this episode → go straight in.
      if (explanationLanguage && options.includes(explanationLanguage)) {
        openPlayer(episode, explanationLanguage);
        return;
      }
      // Only one option → pick silently, but don't persist: it wasn't a choice,
      // and saving it would clobber the user's pick for multi-language episodes.
      if (options.length === 1) {
        openPlayer(episode, options[0]);
        return;
      }
      // Multiple options and no valid saved pick → ask.
      setPendingEpisode(episode);
      setPickerVisible(true);
    },
    [selectedPodcast, explanationLanguage, explanationLangLoaded, openPlayer, me, presentPaywall, refetchMe, isSignedIn],
  );

  const handlePickerConfirm = useCallback(
    async (lang: string) => {
      await saveExplanationLanguage(lang);
      setPickerVisible(false);
      if (pendingEpisode) {
        openPlayer(pendingEpisode, lang);
      }
      setPendingEpisode(null);
    },
    [pendingEpisode, saveExplanationLanguage, openPlayer],
  );

  const pickerOptions = pendingEpisode?.explanation_languages ?? [];

  // Episodes the user added: listenable ones open the player (the server lists them once they
  // have a transcript), the rest the progress sheet.
  const openImportPlayer = useCallback(
    (item: ImportItem) => {
      router.push({
        pathname: '/player',
        params: {
          podcastId: item.podcast.id,
          episodeId: item.episode.id,
          targetLanguage: item.target_language,
        },
      });
    },
    [router],
  );
  const handleImportPress = useCallback(
    (item: ImportItem) => {
      if (item.status === 'ready' && item.can_listen) {
        posthog?.capture('import_opened_ready', { source: 'home_row' });
        void dismissImport(item.id);
        openImportPlayer(item);
      } else if (item.status === 'explaining' && item.can_listen) {
        openImportPlayer(item);
      } else {
        openProgress(item.id);
      }
    },
    [dismissImport, openImportPlayer, openProgress],
  );
  const handleImportDismiss = useCallback(
    (item: ImportItem) => {
      posthog?.capture('import_dismissed', { status: item.status });
      void dismissImport(item.id);
    },
    [dismissImport],
  );

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={Colors.cyan}
          />
        }
      >
        <View style={styles.headerRow}>
          <UserAvatar onPress={() => setDrawerVisible(true)} />
          <Pressable onPress={() => router.push('/about')}>
            <ThemedText type="link" style={styles.infoBanner}>
              {t('home.infoBanner')}
            </ThemedText>
          </Pressable>
        </View>

        <ThemedText type="title" style={styles.pageTitle}>
          {t('home.title')}
        </ThemedText>

        {imports.length > 0 && (
          <View style={styles.imports}>
            {imports.map((item) => (
              <ImportRow
                key={item.id}
                item={item}
                onPress={() => handleImportPress(item)}
                onDismiss={() => handleImportDismiss(item)}
              />
            ))}
          </View>
        )}

        <LanguagePicker
          languages={languages}
          selected={languageFilter}
          onSelect={handleLanguageFilter}
        />

        {!podcastsLoading && podcasts.length > 0 && (
          <SearchField
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder={t('home.searchPlaceholder')}
            clearLabel={t('home.clearSearch')}
            style={styles.search}
          />
        )}

        {podcastsLoading ? (
          <ActivityIndicator
            color={Colors.cyan}
            size="large"
            style={styles.loader}
          />
        ) : searchFoundNothing ? (
          <View style={styles.noResults}>
            {catalogHasMatch ? (
              <ThemedText type="small">{t('home.noResultsInLanguage')}</ThemedText>
            ) : (
              <>
                <ThemedText type="small">
                  {t('home.noResults', { query: trimmedQuery })}
                </ThemedText>
                {importsOn ? (
                  <Pressable
                    style={({ pressed }) => [
                      styles.requestButton,
                      pressed && styles.requestButtonPressed,
                    ]}
                    onPress={() => openAddPodcast('search_empty')}
                    accessibilityRole="button"
                  >
                    <ThemedText style={styles.requestButtonText}>
                      {t('imports.searchAll')}
                    </ThemedText>
                  </Pressable>
                ) : canRequestPodcast && (
                  <Pressable
                    style={({ pressed }) => [
                      styles.requestButton,
                      pressed && styles.requestButtonPressed,
                    ]}
                    onPress={() => handleRequestPodcast('search_empty')}
                    accessibilityRole="button"
                  >
                    <ThemedText style={styles.requestButtonText}>
                      {t('home.requestPodcast')}
                    </ThemedText>
                  </Pressable>
                )}
              </>
            )}
          </View>
        ) : (
          <FlatList
            data={filteredPodcasts}
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.podcastList}
            renderItem={({ item }) => (
              <PodcastCard
                podcast={item}
                selected={selectedPodcast?.id === item.id}
                onPress={() => handleSelectPodcast(item)}
              />
            )}
          />
        )}

        {/* The empty-search state has its own, bigger request button. */}
        {(importsOn || canRequestPodcast) && !podcastsLoading && !searchFoundNothing && (
          <Pressable
            onPress={() => (importsOn ? openAddPodcast('home_link') : handleRequestPodcast('home'))}
            hitSlop={8}
            accessibilityRole="button"
            style={styles.requestLink}
          >
            <ThemedText type="small">
              {t('home.cantFindPodcast')}{' '}
              <ThemedText type="link" style={styles.requestLinkText}>
                {importsOn ? t('imports.addAnyPodcast') : t('home.requestPodcast')}
              </ThemedText>
            </ThemedText>
          </Pressable>
        )}

        <View style={styles.episodeSection}>
          {selectedPodcast?.description ? (
            <PodcastAbout
              key={selectedPodcast.id}
              description={selectedPodcast.description}
            />
          ) : null}
          {!selectedPodcast ? (
            <ThemedText type="small">
              {t('home.selectPodcast')}
            </ThemedText>
          ) : episodesLoading ? (
            <ThemedText type="small">{t('home.loadingEpisodes')}</ThemedText>
          ) : episodes.length === 0 ? (
            <ThemedText type="small">{t('home.noEpisodes')}</ThemedText>
          ) : (
            <>
              <ThemedText type="subtitle" style={styles.episodeHeader}>
                {t('home.episodeCount', { count: episodes.length })}
              </ThemedText>
              <View style={styles.episodeList}>
                {episodes.map((ep) => (
                  <EpisodeCard
                    key={ep.id}
                    episode={ep}
                    progress={progress.get(ep.id)}
                    showProBadge={showProBadge}
                    onPress={() => handleEpisodeTap(ep)}
                  />
                ))}
              </View>
            </>
          )}
          {importsOn && selectedPodcast && !episodesLoading && (
            <Pressable
              onPress={openMoreEpisodes}
              hitSlop={8}
              accessibilityRole="button"
              style={styles.moreEpisodes}
            >
              <ThemedText type="link" style={styles.moreEpisodesText}>
                {t('imports.moreEpisodes')}
              </ThemedText>
            </Pressable>
          )}
        </View>
      </ScrollView>

      <LanguageChoiceModal
        visible={pickerVisible}
        title={t('languagePicker.chooseExplanations')}
        options={pickerOptions}
        initial={explanationLanguage}
        onConfirm={handlePickerConfirm}
        onCancel={() => {
          setPickerVisible(false);
          setPendingEpisode(null);
        }}
      />

      <ProfileDrawer
        visible={drawerVisible}
        onClose={() => setDrawerVisible(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: Spacing.xl,
    paddingBottom: 40,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.md,
    marginBottom: Spacing.lg,
  },
  infoBanner: {
    fontSize: 14,
  },
  pageTitle: {
    marginBottom: Spacing.lg,
  },
  imports: {
    gap: Spacing.sm,
    marginBottom: Spacing.lg,
  },
  loader: {
    marginVertical: Spacing.xxl,
  },
  podcastList: {
    paddingVertical: Spacing.lg,
  },
  search: {
    marginTop: Spacing.md,
    // Match the language picker above it.
    paddingVertical: Spacing.md,
    borderRadius: Radii.sm,
  },
  noResults: {
    paddingVertical: Spacing.xl,
    alignItems: 'flex-start',
    gap: Spacing.md,
  },
  requestButton: {
    backgroundColor: Colors.cyan,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.xl,
    borderRadius: Radii.pill,
  },
  requestButtonPressed: {
    opacity: 0.8,
  },
  requestButtonText: {
    color: Colors.black,
    fontSize: 15,
    fontWeight: '600',
  },
  requestLink: {
    alignSelf: 'flex-start',
  },
  requestLinkText: {
    fontSize: 13,
  },
  episodeSection: {
    marginTop: Spacing.xl,
  },
  episodeHeader: {
    marginBottom: Spacing.md,
  },
  episodeList: {
    flexDirection: 'column',
  },
  moreEpisodes: {
    alignSelf: 'flex-start',
    marginTop: Spacing.md,
  },
  moreEpisodesText: {
    fontSize: 14,
  },
});
