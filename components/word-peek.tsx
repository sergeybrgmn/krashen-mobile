import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';

interface Props {
  text: string;
  /** Finger x, in the host's coordinates. */
  x: number;
  /** Top edge of the held word, in the host's coordinates. */
  wordTop: number;
  hostWidth: number;
  hostHeight: number;
}

// Just the translation of a held word, floating above it (the finger covers the word and
// what is below it). Rendered in a full-screen host with no touch handling, so it never
// interrupts the hold that shows it.
export function WordPeek({ text, x, wordTop, hostWidth, hostHeight }: Props) {
  // Centering needs the bubble's own width; keep it invisible until it has been measured.
  const [width, setWidth] = useState(0);
  const left = Math.max(
    Spacing.lg,
    Math.min(x - width / 2, hostWidth - width - Spacing.lg),
  );

  return (
    <View
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={[
        styles.bubble,
        {
          left,
          bottom: hostHeight - wordTop + Spacing.sm,
          maxWidth: hostWidth - Spacing.lg * 2,
          opacity: width > 0 ? 1 : 0,
        },
      ]}
    >
      <ThemedText style={styles.text} numberOfLines={3}>
        {text}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  bubble: {
    position: 'absolute',
    backgroundColor: Colors.cardSolid,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: Colors.cyan,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.5,
    shadowRadius: 12,
    elevation: 8,
  },
  text: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: Colors.textPrimary,
  },
});
