import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, Modal, Pressable, StyleSheet, View } from 'react-native';

import { ProgressBar } from '@/components/progress-bar';
import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';

// The less frequent controls, at the top of the player: seek, skip forward, speed and
// Q&A history. Play/pause and skip back sit at the bottom (TransportControls), next to Ask.
interface Props {
  /** The episode has loaded (and reached its resume point). Deliberately not expo-audio's
   * `isLoaded`: on Android that goes false whenever ExoPlayer fetches more audio, which it
   * does in bursts all through playback, and the controls went dead each time. */
  ready: boolean;
  position: number;
  duration: number;
  buffered: number;
  speed: number;
  speedOptions: number[];
  audioUrl: string | null;
  onSkip: (delta: number) => void;
  onSeek: (seconds: number) => void;
  onChangeSpeed: (speed: number) => void;
  onShowHistory?: () => void;
}

export function PlaybackCard({
  ready,
  position,
  duration,
  buffered,
  speed,
  speedOptions,
  audioUrl,
  onSkip,
  onSeek,
  onChangeSpeed,
  onShowHistory,
}: Props) {
  const { t } = useTranslation();
  const [speedModalVisible, setSpeedModalVisible] = useState(false);
  const disabled = !audioUrl || !ready;

  return (
    <View style={styles.card}>
      {/* Progress Bar */}
      <ProgressBar
        position={position}
        duration={duration}
        buffered={buffered}
        disabled={disabled}
        onSeek={onSeek}
      />

      {/* Footer */}
      <View style={styles.footer}>
        <View style={styles.footerLeft}>
          {!audioUrl && (
            <ThemedText style={styles.statusText}>
              {t('player.audioUnavailable')}
            </ThemedText>
          )}
          {audioUrl && !ready && (
            <ThemedText style={styles.statusText}>
              {t('player.loadingAudio')}
            </ThemedText>
          )}
        </View>
        <View style={styles.footerRight}>
          <Pressable
            style={[styles.pillButton, disabled && styles.disabled]}
            onPress={() => onSkip(15)}
            disabled={disabled}
            hitSlop={6}
          >
            <ThemedText style={styles.pillText}>+15s</ThemedText>
          </Pressable>
          <Pressable
            style={styles.pillButton}
            onPress={() => setSpeedModalVisible(true)}
            hitSlop={6}
          >
            <ThemedText style={styles.pillText}>{speed}x</ThemedText>
          </Pressable>
          {onShowHistory && (
            <Pressable style={styles.pillButton} onPress={onShowHistory} hitSlop={6}>
              <Ionicons name="chatbubbles-outline" size={16} color={Colors.textSecondary} />
              <ThemedText style={styles.pillText}>{t('qa.historyButton')}</ThemedText>
            </Pressable>
          )}
        </View>
      </View>

      {/* Speed dropdown modal */}
      <Modal
        visible={speedModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setSpeedModalVisible(false)}
      >
        <Pressable
          style={styles.overlay}
          onPress={() => setSpeedModalVisible(false)}
        >
          <View style={styles.speedDropdown}>
            <FlatList
              data={speedOptions}
              keyExtractor={(item) => String(item)}
              renderItem={({ item }) => (
                <Pressable
                  style={styles.speedOption}
                  onPress={() => {
                    onChangeSpeed(item);
                    setSpeedModalVisible(false);
                  }}
                >
                  <ThemedText
                    style={[
                      styles.speedOptionText,
                      item === speed && styles.speedOptionSelected,
                    ]}
                  >
                    {item}x
                  </ThemedText>
                </Pressable>
              )}
            />
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: Colors.card,
    borderRadius: Radii.xl,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    gap: Spacing.sm,
  },
  disabled: {
    opacity: 0.4,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  footerLeft: {
    flex: 1,
  },
  footerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  statusText: {
    fontSize: 13,
    color: Colors.textMuted,
  },
  pillButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.xs,
    minWidth: 44,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
    borderRadius: Radii.pill,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  pillText: {
    fontSize: 13,
    color: Colors.textSecondary,
    fontWeight: '600',
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  speedDropdown: {
    backgroundColor: Colors.card,
    borderRadius: Radii.sm,
    width: 140,
    overflow: 'hidden',
  },
  speedOption: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  speedOptionText: {
    fontSize: 15,
    color: Colors.textPrimary,
    textAlign: 'center',
  },
  speedOptionSelected: {
    color: Colors.cyan,
    fontWeight: '600',
  },
});
