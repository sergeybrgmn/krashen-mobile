import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View } from 'react-native';

import { ImportProgressBar } from '@/components/import-progress-bar';
import { ThemedText } from '@/components/themed-text';
import { getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { formatEta } from '@/services/eta';
import { ImportItem, isImportActive } from '@/services/imports';

interface Props {
  /** The import of this episode the player follows; null once it is gone. */
  item: ImportItem | null;
  /** "Explanations are ready. Tap any word.", for a few seconds after it finished. */
  readyNotice: boolean;
  onTryAgain: () => void;
  onDismiss: () => void;
}

/** Above the transcript while the explanations of the episode on screen are being prepared. It
 * takes its own room, so it never covers the transcript, and never blocks playback or Ask. */
export function ImportBanner({ item, readyNotice, onTryAgain, onDismiss }: Props) {
  const { t } = useTranslation();

  if (readyNotice) {
    return (
      <View style={[styles.banner, styles.row]}>
        <Ionicons name="checkmark-circle" size={16} color={Colors.cyan} />
        <ThemedText style={[styles.text, styles.cyan]}>{t('imports.banner.ready')}</ThemedText>
      </View>
    );
  }
  if (!item) return null;

  const language = getLanguageName(item.target_language);

  if (item.status === 'failed') {
    return (
      <View style={[styles.banner, styles.row, styles.failed]}>
        <ThemedText style={[styles.text, styles.orange]}>{t('imports.banner.failed')}</ThemedText>
        <Pressable onPress={onTryAgain} hitSlop={8} accessibilityRole="button">
          <ThemedText style={styles.action}>{t('imports.progress.tryAgain')}</ThemedText>
        </Pressable>
        <Pressable
          onPress={onDismiss}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={t('imports.row.dismiss')}
        >
          <Ionicons name="close" size={16} color={Colors.textMuted} />
        </Pressable>
      </View>
    );
  }
  if (!isImportActive(item)) return null;

  const eta = item.eta_seconds;
  return (
    <View style={styles.banner}>
      <ThemedText style={styles.text}>
        {eta != null && eta > 0
          ? t('imports.banner.preparing', { language, time: formatEta(eta, t) })
          : t('imports.banner.longer', { language })}
      </ThemedText>
      <ImportProgressBar
        progress={item.status === 'queued' ? 0 : item.progress}
        stage={item.status}
        secondsLeft={item.status === 'transcribing' ? item.listen_eta_seconds : eta}
        height={3}
        style={styles.bar}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: Radii.sm,
    borderWidth: 1,
    borderColor: 'rgba(6, 182, 212, 0.35)',
    backgroundColor: 'rgba(6, 182, 212, 0.08)',
  },
  failed: {
    borderColor: 'rgba(249, 115, 22, 0.4)',
    backgroundColor: 'rgba(249, 115, 22, 0.08)',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  text: {
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textSecondary,
  },
  cyan: {
    color: Colors.cyan,
  },
  orange: {
    flex: 1,
    color: Colors.orange,
  },
  action: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.cyan,
  },
  bar: {
    marginTop: Spacing.sm,
  },
});
