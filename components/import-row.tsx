import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View } from 'react-native';

import { ImportProgressBar } from '@/components/import-progress-bar';
import { ShowArtwork } from '@/components/show-artwork';
import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { formatEta } from '@/services/eta';
import { ImportItem, isImportActive } from '@/services/imports';

interface Props {
  item: ImportItem;
  onPress: () => void;
  /** The × on a ready or failed row. */
  onDismiss: () => void;
}

/** One import on Home: the show's cover, the episode, where it is, and a thin bar while it is
 * under way. */
export function ImportRow({ item, onPress, onDismiss }: Props) {
  const { t } = useTranslation();
  const { status } = item;
  const eta = item.eta_seconds;
  const longer = eta === 0;
  const time = eta != null && eta > 0 ? formatEta(eta, t) : null;

  let line: string;
  let tone: 'normal' | 'cyan' | 'orange' = 'normal';
  switch (status) {
    case 'queued':
      line = time
        ? t('imports.row.queued', { time })
        : longer
          ? `${t('imports.progress.queued')} · ${t('imports.row.longer')}`
          : t('imports.progress.queued');
      break;
    case 'transcribing':
      line = time
        ? t('imports.row.transcribing', { time })
        : longer
          ? `${t('imports.progress.transcribing')} · ${t('imports.row.longer')}`
          : t('imports.progress.transcribing');
      break;
    case 'explaining':
      line = time
        ? t('imports.row.explaining', { time })
        : longer
          ? t('imports.row.explainingLonger')
          : t('imports.row.ready');
      tone = 'cyan';
      break;
    case 'ready':
      line = t('imports.row.ready');
      tone = 'cyan';
      break;
    default:
      line = t('imports.row.failed');
      tone = 'orange';
  }

  const active = isImportActive(item);

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      accessibilityRole="button"
    >
      <ShowArtwork uri={item.podcast.cover_url} title={item.podcast.title} size={40} />
      <View style={styles.text}>
        <ThemedText style={styles.title} numberOfLines={1}>
          {item.episode.title}
        </ThemedText>
        <View style={styles.statusRow}>
          {status === 'ready' && <Ionicons name="checkmark-circle" size={14} color={Colors.cyan} />}
          <ThemedText
            style={[styles.status, tone === 'cyan' && styles.cyan, tone === 'orange' && styles.orange]}
            numberOfLines={2}
          >
            {line}
          </ThemedText>
        </View>
        {active && (
          <ImportProgressBar
            progress={status === 'queued' ? 0 : item.progress}
            stage={status}
            secondsLeft={
              status === 'transcribing'
                ? item.listen_eta_seconds
                : status === 'explaining'
                  ? eta
                  : null
            }
            height={3}
            style={styles.bar}
          />
        )}
      </View>
      {!active && (
        <Pressable
          onPress={onDismiss}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={t('imports.row.dismiss')}
          style={styles.dismiss}
        >
          <Ionicons name="close" size={18} color={Colors.textMuted} />
        </Pressable>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.md,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.card,
  },
  pressed: {
    borderColor: Colors.cyan,
  },
  text: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 15,
    lineHeight: 20,
    color: Colors.textPrimary,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  status: {
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textSecondary,
  },
  cyan: {
    color: Colors.cyan,
  },
  orange: {
    color: Colors.orange,
  },
  bar: {
    marginTop: Spacing.xs,
  },
  dismiss: {
    padding: Spacing.xs,
  },
});
