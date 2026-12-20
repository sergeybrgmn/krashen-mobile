import { useLocalSearchParams } from 'expo-router';
import { StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ImportSearch, type ImportOpenSource } from '@/components/import-search';
import { ImportShowPage } from '@/components/import-show-page';
import { Colors } from '@/constants/theme';

const SOURCES: readonly ImportOpenSource[] = ['search', 'home_link', 'search_empty', 'more_episodes'];

/**
 * Add a podcast (code_tasks/user_imports.md). Without a show: the search of Apple's directory,
 * searched at once with `q`. With `appleId` (a show picked in that search) or `podcastId` (a
 * show Krashen has, from Home's "More episodes"): that show's page. `title` and `artwork` are
 * shown while the show opens; `source` is where the user started, for analytics.
 */
export default function AddPodcastScreen() {
  const params = useLocalSearchParams<{
    q?: string;
    podcastId?: string;
    appleId?: string;
    title?: string;
    artwork?: string;
    source?: string;
  }>();
  const source = SOURCES.find((s) => s === params.source) ?? 'search';

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      {params.podcastId || params.appleId ? (
        <ImportShowPage
          podcastId={params.podcastId || undefined}
          appleId={params.appleId || undefined}
          knownTitle={params.title || undefined}
          knownArtwork={params.artwork || undefined}
          source={source}
        />
      ) : (
        <ImportSearch initialQuery={params.q || undefined} source={source} />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
  },
});
