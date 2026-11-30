import { Ionicons } from '@expo/vector-icons';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View } from 'react-native';

import { Colors, Radii, Sizes, Spacing } from '@/constants/theme';

const PLAY_SIZE = Sizes.playPauseButton;
const TRI_SIDE = Math.round(PLAY_SIZE / 3);
// Equilateral triangle: height = side * √3/2
const TRI_HEIGHT = Math.round(TRI_SIDE * (Math.sqrt(3) / 2));
const PAUSE_BAR_W = Math.round(PLAY_SIZE / 10);
const PAUSE_BAR_H = Math.round(PLAY_SIZE / 3);
const PAUSE_GAP = Math.round(PLAY_SIZE / 10);

interface Props {
  isPlaying: boolean;
  disabled: boolean;
  onTogglePlay: () => void;
  /** Back to the start of the phrase being spoken, or the one before it. */
  onBack: () => void;
  /** Shown to the right of play/pause (the Ask button). */
  trailing?: ReactNode;
}

// The frequent actions, right above the transcript: pause to read or tap a word, go back
// to hear the phrase again, and ask. Play/pause is centred; back and the trailing control
// sit in equal slots either side of it, so their widths never push it off centre.
export function TransportControls({ isPlaying, disabled, onTogglePlay, onBack, trailing }: Props) {
  const { t } = useTranslation();
  return (
    <View style={styles.row}>
      <View style={styles.side}>
        <Pressable
          style={[styles.skipButton, disabled && styles.disabled]}
          onPress={onBack}
          disabled={disabled}
          accessibilityLabel={t('player.backOnePhrase')}
        >
          <Ionicons name="play-skip-back" size={20} color={Colors.textSecondary} />
        </Pressable>
      </View>

      <Pressable
        style={[styles.playButton, disabled && styles.disabled]}
        onPress={onTogglePlay}
        disabled={disabled}
      >
        {isPlaying ? (
          <View style={styles.pauseIcon}>
            <View style={styles.pauseBar} />
            <View style={styles.pauseBar} />
          </View>
        ) : (
          <View style={styles.playTriangle} />
        )}
      </Pressable>

      <View style={styles.side}>{trailing}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  side: {
    flex: 1,
    alignItems: 'center',
  },
  skipButton: {
    minWidth: Sizes.skipButton,
    height: 48,
    paddingHorizontal: Spacing.sm,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: Radii.pill,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  playButton: {
    width: PLAY_SIZE,
    height: PLAY_SIZE,
    borderRadius: PLAY_SIZE / 2,
    backgroundColor: Colors.cyan,
    justifyContent: 'center',
    alignItems: 'center',
    shadowColor: Colors.cyan,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 12,
    elevation: 8,
  },
  playTriangle: {
    width: 0,
    height: 0,
    borderLeftWidth: TRI_HEIGHT,
    borderTopWidth: TRI_SIDE / 2,
    borderBottomWidth: TRI_SIDE / 2,
    borderLeftColor: Colors.black,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    marginLeft: 3,
  },
  pauseIcon: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: PAUSE_GAP,
  },
  pauseBar: {
    width: PAUSE_BAR_W,
    height: PAUSE_BAR_H,
    backgroundColor: Colors.black,
    borderRadius: 2,
  },
  disabled: {
    opacity: 0.4,
  },
});
