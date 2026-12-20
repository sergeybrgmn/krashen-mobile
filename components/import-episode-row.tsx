import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View } from 'react-native';

import { formatDuration, formatEpisodeDate } from '@/components/episode-card';
import { PulsingDot } from '@/components/pulsing-dot';
import { ThemedText } from '@/components/themed-text';
import { getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { ImportItem, ShowEpisode, ShowEpisodeState } from '@/services/imports';

interface Props {
  episode: ShowEpisode;
  /** The row's state with the imports provider applied: an import under way shows as
   * `in_progress` before the page itself is refetched. */
  state: ShowEpisodeState;
  /** The caller's import of it, when there is one under way. */
  activeImport: ImportItem | null;
  /** The explanation language the page is for. */
  language: string;
  minutesLimit: number;
  onPress: () => void;
}

/** One episode on a show page: title, date and length, and on the right what it takes to add
 * it, or how far it is. */
export function ImportEpisodeRow({
  episode,
  state,
  activeImport,
  language,
  minutesLimit,
  onPress,
}: Props) {
  const { t, i18n } = useTranslation();
  const languageName = getLanguageName(language);
  const muted = state === 'unavailable';

  let action: React.ReactNode;
  if (state === 'available') {
    const minutes = episode.minutes ?? 0;
    const label =
      minutes === 0
        ? t('imports.add')
        : episode.has_transcript
          ? t('imports.addExplanations', { language: languageName, minutes })
          : t('imports.addMinutes', { minutes });
    action = (
      <View style={styles.addPill}>
        <ThemedText style={styles.addText}>{label}</ThemedText>
      </View>
    );
  } else if (state === 'in_progress') {
    const status = activeImport?.status;
    const label =
      status === 'queued'
        ? t('imports.progress.queued')
        : status === 'transcribing'
          ? t('imports.progress.transcribing')
          : status === 'explaining'
            ? t('imports.progress.explaining', {
                language: getLanguageName(activeImport?.target_language ?? language),
              })
            : null;
    action = (
      <View style={styles.inline}>
        <PulsingDot color={Colors.cyan} size={8} />
        {label && <ThemedText style={styles.progressText}>{label}</ThemedText>}
      </View>
    );
  } else if (state === 'ready') {
    action = (
      <View style={styles.inline}>
        <Ionicons name="checkmark-circle" size={16} color={Colors.cyan} />
        <ThemedText style={styles.readyText}>{t('imports.ready')}</ThemedText>
      </View>
    );
  } else {
    action = (
      <ThemedText style={styles.mutedText}>
        {episode.unavailable_reason === 'too_long'
          ? t('imports.tooLong', { minutes: episode.minutes ?? 0, limit: minutesLimit })
          : t('imports.lengthUnknown')}
      </ThemedText>
    );
  }

  const meta = [
    episode.published_at ? formatEpisodeDate(episode.published_at, i18n.language) : null,
    episode.duration != null ? formatDuration(episode.duration) : null,
  ].filter(Boolean);

  return (
    <Pressable
      onPress={onPress}
      disabled={muted}
      style={({ pressed }) => [styles.card, pressed && styles.pressed]}
      accessibilityRole={muted ? undefined : 'button'}
    >
      <View style={styles.text}>
        <ThemedText style={[styles.title, muted && styles.titleMuted]} numberOfLines={2}>
          {episode.title}
        </ThemedText>
        {meta.length > 0 && <ThemedText style={styles.meta}>{meta.join(' · ')}</ThemedText>}
      </View>
      <View style={styles.action}>{action}</View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.card,
    padding: Spacing.lg,
    marginBottom: Spacing.sm,
  },
  pressed: {
    borderColor: Colors.cyan,
    backgroundColor: Colors.cardLight,
  },
  text: {
    flex: 1,
  },
  title: {
    fontSize: 15,
    color: Colors.textPrimary,
  },
  titleMuted: {
    color: Colors.textSecondary,
  },
  meta: {
    fontSize: 13,
    color: Colors.textSecondary,
    marginTop: Spacing.xs,
  },
  action: {
    maxWidth: '45%',
    alignItems: 'flex-end',
  },
  addPill: {
    borderRadius: Radii.pill,
    borderWidth: 1,
    borderColor: Colors.cyan,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
  },
  addText: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.cyan,
    fontWeight: '600',
    textAlign: 'center',
  },
  inline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  progressText: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textSecondary,
    flexShrink: 1,
  },
  readyText: {
    fontSize: 13,
    color: Colors.cyan,
    fontWeight: '600',
  },
  mutedText: {
    fontSize: 12,
    lineHeight: 16,
    color: Colors.textMuted,
    textAlign: 'right',
  },
});
