import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Colors, Spacing } from '@/constants/theme';

const COLLAPSED_LINES = 3;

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
        {description}
      </ThemedText>
      {truncates && (
        <Pressable
          onPress={() => setExpanded((v) => !v)}
          hitSlop={8}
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
  measure: {
    position: 'absolute',
    left: 0,
    right: 0,
    opacity: 0,
  },
  toggle: {
    fontSize: 14,
    marginTop: Spacing.xs,
  },
});
