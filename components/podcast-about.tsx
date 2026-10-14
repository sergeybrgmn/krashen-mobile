import * as WebBrowser from 'expo-web-browser';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Colors, Spacing } from '@/constants/theme';
import { splitLinks } from '@/services/linkify';

const COLLAPSED_LINES = 3;
const TOGGLE_HIT_SLOP = { top: 0, bottom: 8, left: 8, right: 8 };

// Web links open in an in-app browser so the listener stays in Krashen; mail goes
// to the system mail app. Both fail quietly (e.g. no mail account set up).
function openLink(url: string) {
  if (url.startsWith('mailto:')) {
    Linking.openURL(url).catch(() => {});
  } else {
    WebBrowser.openBrowserAsync(url).catch(() => Linking.openURL(url).catch(() => {}));
  }
}

interface Props {
  description: string;
}

/**
 * The selected podcast's description, collapsed to a few lines with a More/Less
 * toggle. Mount with `key={podcast.id}` so switching shows starts collapsed.
 */
export function PodcastAbout({ description }: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  // Measured on an invisible, unclamped copy: with numberOfLines set, iOS and
  // Android disagree on what onTextLayout reports, so the clamped Text can't tell
  // us whether it was truncated.
  const [fullLineCount, setFullLineCount] = useState(0);
  const truncates = fullLineCount > COLLAPSED_LINES;
  const parts = useMemo(() => splitLinks(description), [description]);

  return (
    <View style={styles.container}>
      {/* pointerEvents none: the copy is absolutely positioned and, for a long
          description, extends over the episode list. It must not swallow taps there. */}
      <View
        style={styles.measure}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <ThemedText
          style={styles.text}
          onTextLayout={(e) => setFullLineCount(e.nativeEvent.lines.length)}
        >
          {description}
        </ThemedText>
      </View>
      <ThemedText
        style={styles.text}
        numberOfLines={expanded ? undefined : COLLAPSED_LINES}
      >
        {parts.map((part, i) =>
          part.kind === 'link' ? (
            // Plain nested Text, colour only: it must not change the line layout,
            // or the unstyled measuring copy above would count lines differently.
            <Text
              key={i}
              style={styles.link}
              onPress={() => openLink(part.url)}
              accessibilityRole="link"
            >
              {part.text}
            </Text>
          ) : (
            part.text
          ),
        )}
      </ThemedText>
      {truncates && (
        // No slop above, and only as wide as its label: the last line of the
        // description (often a link) sits right on top of this, and a full-width
        // 8pt slop stole taps from it.
        <Pressable
          onPress={() => setExpanded((v) => !v)}
          hitSlop={TOGGLE_HIT_SLOP}
          style={styles.toggleButton}
          accessibilityRole="button"
        >
          <ThemedText type="link" style={styles.toggle}>
            {expanded ? t('home.showLess') : t('home.showMore')}
          </ThemedText>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: Spacing.lg,
  },
  text: {
    fontSize: 14,
    lineHeight: 20,
    color: Colors.textSecondary,
  },
  link: {
    color: Colors.cyan,
  },
  measure: {
    position: 'absolute',
    left: 0,
    right: 0,
    opacity: 0,
  },
  toggleButton: {
    alignSelf: 'flex-start',
  },
  toggle: {
    fontSize: 14,
    marginTop: Spacing.xs,
  },
});
