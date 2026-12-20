import { Ionicons } from '@expo/vector-icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { ImportProgressBar } from '@/components/import-progress-bar';
import { PulsingDot } from '@/components/pulsing-dot';
import { ShowArtwork } from '@/components/show-artwork';
import { ThemedText } from '@/components/themed-text';
import { getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useAuthToken } from '@/hooks/use-auth-token';
import { formatEta } from '@/services/eta';
import { capitalizeFirst } from '@/services/import-format';
import { ImportItem } from '@/services/imports';
import { PushPermission, getPushPermission, requestPushPermission } from '@/services/push';

const KNOWN_ERRORS = new Set([
  'audio_unavailable',
  'audio_unsupported',
  'longer_than_listed',
  'explanation_failed',
  'timed_out',
  'internal',
]);

type StepState = 'pending' | 'active' | 'done';

interface Props {
  /** The import as the provider has it now; null until it is in the list. */
  item: ImportItem | null;
  onDone: () => void;
  /** Opens the player (Start listening, Listen). */
  onListen: () => void;
  /** A failed import: the confirm sheet for the same episode and language. */
  onTryAgain: () => void;
}

function Step({
  state,
  label,
  progress,
  stage,
  secondsLeft,
}: {
  state: StepState;
  label: string;
  progress: number;
  stage: string;
  secondsLeft: number | null;
}) {
  return (
    <View style={styles.step}>
      <View style={styles.stepIcon}>
        {state === 'done' ? (
          <Ionicons name="checkmark-circle" size={18} color={Colors.cyan} />
        ) : state === 'active' ? (
          <PulsingDot color={Colors.cyan} size={10} />
        ) : (
          <View style={styles.pendingDot} />
        )}
      </View>
      <ThemedText
        style={[styles.stepLabel, state === 'pending' && styles.stepPending]}
        numberOfLines={2}
      >
        {label}
      </ThemedText>
      {state === 'active' && (
        <ImportProgressBar
          progress={progress}
          stage={stage}
          secondsLeft={secondsLeft}
          style={styles.stepBar}
        />
      )}
    </View>
  );
}

/** "Notify me when it's ready": the only place the app asks for notifications. Asked: the line
 * that one will come. Denied: nothing. */
function NotifyControl() {
  const { t } = useTranslation();
  const getAuthToken = useAuthToken();
  const [permission, setPermission] = useState<PushPermission | null>(null);
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getPushPermission().then((p) => {
      if (!cancelled) setPermission(p);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (permission === 'granted') {
    return (
      <View style={styles.notifyOn}>
        <Ionicons name="notifications-outline" size={16} color={Colors.cyan} />
        <ThemedText style={styles.notifyOnText}>{t('imports.progress.notifyOn')}</ThemedText>
      </View>
    );
  }
  if (permission !== 'undetermined') return null;
  return (
    <Pressable
      style={styles.notifyButton}
      disabled={asking}
      onPress={async () => {
        setAsking(true);
        setPermission(await requestPushPermission(getAuthToken));
        setAsking(false);
      }}
      accessibilityRole="button"
    >
      <Ionicons name="notifications-outline" size={16} color={Colors.cyan} />
      <ThemedText style={styles.notifyButtonText}>{t('imports.progress.notifyAsk')}</ThemedText>
    </Pressable>
  );
}

/**
 * Where one import is: two named steps with measured progress, the time left, and that the user
 * can leave. Driven only by the import, so it shows the same thing wherever it is opened.
 */
export function ImportProgressSheet({ item, onDone, onListen, onTryAgain }: Props) {
  const { t } = useTranslation();

  if (!item) {
    return <ActivityIndicator color={Colors.cyan} style={styles.loading} />;
  }

  const language = getLanguageName(item.target_language);
  const { status } = item;
  const active = status === 'queued' || status === 'transcribing' || status === 'explaining';
  const transcriptDone = item.can_listen || status === 'explaining' || status === 'ready';
  const step1: StepState = transcriptDone ? 'done' : status === 'transcribing' ? 'active' : 'pending';
  const step2: StepState =
    status === 'ready' ? 'done' : status === 'explaining' ? 'active' : 'pending';

  const eta = item.eta_seconds;
  const timeLine =
    !active || eta == null
      ? null
      : eta > 0
        ? capitalizeFirst(t('imports.progress.timeLeft', { time: formatEta(eta, t) }))
        : t('imports.progress.longer');

  let listenLine: string | null = null;
  if (status === 'explaining') {
    listenLine =
      eta != null && eta > 0
        ? t('imports.progress.listenNow', { time: formatEta(eta, t) })
        : t('imports.progress.listenNowOnly');
  } else if (active && !item.can_listen && item.listen_eta_seconds) {
    listenLine = t('imports.progress.listenIn', { time: formatEta(item.listen_eta_seconds, t) });
  }

  const header = (
    <View style={styles.header}>
      <ShowArtwork uri={item.podcast.cover_url} title={item.podcast.title} size={56} />
      <View style={styles.headerText}>
        <ThemedText style={styles.episodeTitle} numberOfLines={2}>
          {item.episode.title}
        </ThemedText>
        <ThemedText style={styles.showTitle} numberOfLines={1}>
          {item.podcast.title}
        </ThemedText>
      </View>
    </View>
  );

  if (status === 'failed') {
    const code = item.error_code && KNOWN_ERRORS.has(item.error_code) ? item.error_code : 'internal';
    const canListen = item.error_code === 'explanation_failed' && item.can_listen;
    return (
      <View>
        {header}
        <ThemedText style={styles.failedTitle}>{t('imports.progress.failedTitle')}</ThemedText>
        <ThemedText style={styles.line}>
          {t(`imports.progress.error.${code}`)}
          {item.charged_minutes > 0
            ? ` ${t('imports.progress.minutesBack', { minutes: item.charged_minutes })}`
            : ''}
        </ThemedText>
        {canListen && (
          <ThemedText style={styles.line}>{t('imports.progress.stillListen')}</ThemedText>
        )}
        <View style={styles.buttons}>
          <Pressable style={styles.secondaryButton} onPress={onDone} accessibilityRole="button">
            <ThemedText style={styles.secondaryText}>{t('imports.progress.done')}</ThemedText>
          </Pressable>
          {canListen && (
            <Pressable style={styles.secondaryButton} onPress={onListen} accessibilityRole="button">
              <ThemedText style={styles.secondaryText}>{t('imports.progress.listen')}</ThemedText>
            </Pressable>
          )}
          <Pressable style={styles.primaryButton} onPress={onTryAgain} accessibilityRole="button">
            <ThemedText style={styles.primaryText}>{t('imports.progress.tryAgain')}</ThemedText>
          </Pressable>
        </View>
      </View>
    );
  }

  const ahead = status === 'queued' && item.queue_position ? item.queue_position - 1 : 0;

  return (
    <View>
      {header}

      <View style={styles.steps}>
        <Step
          state={step1}
          label={t(step1 === 'done' ? 'imports.progress.transcribed' : 'imports.progress.transcribing')}
          progress={item.progress}
          stage="transcribing"
          secondsLeft={item.listen_eta_seconds}
        />
        <Step
          state={step2}
          label={
            step2 === 'done'
              ? t('imports.progress.explained')
              : step2 === 'active'
                ? t('imports.progress.explaining', { language })
                : t('imports.progress.explainingPending', { language })
          }
          progress={item.progress}
          stage="explaining"
          secondsLeft={eta}
        />
      </View>

      {status === 'ready' ? (
        <ThemedText style={styles.readyTitle}>{t('imports.progress.readyTitle')}</ThemedText>
      ) : (
        <View style={styles.lines}>
          {status === 'queued' && (
            <ThemedText style={styles.lineStrong}>
              {t('imports.progress.queued')}
              {ahead > 0 ? ` · ${t('imports.progress.ahead', { count: ahead })}` : ''}
            </ThemedText>
          )}
          {timeLine && <ThemedText style={styles.lineStrong}>{timeLine}</ThemedText>}
          {listenLine && <ThemedText style={styles.line}>{listenLine}</ThemedText>}
          <ThemedText style={styles.leave}>{t('imports.progress.leave')}</ThemedText>
          <NotifyControl />
        </View>
      )}

      <View style={styles.buttons}>
        {status === 'explaining' || status === 'ready' ? (
          <>
            <Pressable style={styles.secondaryButton} onPress={onDone} accessibilityRole="button">
              <ThemedText style={styles.secondaryText}>{t('imports.progress.done')}</ThemedText>
            </Pressable>
            <Pressable style={styles.primaryButton} onPress={onListen} accessibilityRole="button">
              <ThemedText style={styles.primaryText}>
                {t(
                  status === 'ready'
                    ? 'imports.progress.listen'
                    : 'imports.progress.startListening',
                )}
              </ThemedText>
            </Pressable>
          </>
        ) : (
          <Pressable style={styles.primaryButton} onPress={onDone} accessibilityRole="button">
            <ThemedText style={styles.primaryText}>{t('imports.progress.done')}</ThemedText>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  loading: {
    marginVertical: Spacing.xxl,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  episodeTitle: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600',
    color: Colors.textPrimary,
  },
  showTitle: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
  },
  steps: {
    marginTop: Spacing.xl,
    gap: Spacing.md,
  },
  step: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    minHeight: 24,
  },
  stepIcon: {
    width: 18,
    alignItems: 'center',
  },
  pendingDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: Colors.textMuted,
  },
  stepLabel: {
    flex: 1,
    fontSize: 15,
    lineHeight: 20,
    color: Colors.textPrimary,
  },
  stepPending: {
    color: Colors.textMuted,
  },
  stepBar: {
    width: '30%',
  },
  lines: {
    marginTop: Spacing.xl,
    gap: Spacing.xs,
  },
  lineStrong: {
    fontSize: 15,
    lineHeight: 22,
    color: Colors.textPrimary,
  },
  line: {
    fontSize: 14,
    lineHeight: 20,
    color: Colors.textSecondary,
    marginTop: Spacing.xs,
  },
  leave: {
    fontSize: 14,
    lineHeight: 20,
    color: Colors.textMuted,
    marginTop: Spacing.md,
  },
  notifyButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: Spacing.sm,
    marginTop: Spacing.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderRadius: Radii.pill,
    borderWidth: 1,
    borderColor: Colors.cyan,
  },
  notifyButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: Colors.cyan,
  },
  notifyOn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    marginTop: Spacing.md,
  },
  notifyOnText: {
    flexShrink: 1,
    fontSize: 14,
    lineHeight: 20,
    color: Colors.textSecondary,
  },
  readyTitle: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600',
    color: Colors.cyan,
    marginTop: Spacing.xl,
  },
  failedTitle: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600',
    color: Colors.orange,
    marginTop: Spacing.xl,
  },
  buttons: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: Spacing.md,
    marginTop: Spacing.xxl,
  },
  secondaryButton: {
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.md,
    borderRadius: Radii.pill,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  secondaryText: {
    color: Colors.textSecondary,
    fontSize: 15,
  },
  primaryButton: {
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.md,
    borderRadius: Radii.pill,
    backgroundColor: Colors.cyan,
  },
  primaryText: {
    color: Colors.black,
    fontSize: 15,
    fontWeight: '600',
  },
});
