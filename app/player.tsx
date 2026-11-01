import { useAuth } from '@clerk/clerk-expo';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AnswerModal } from '@/components/answer-modal';
import { AskControls } from '@/components/ask-controls';
import {
  CoachMark,
  COACHMARK_STORAGE_KEY,
  HOLD_TIP_STORAGE_KEY,
  type CoachStep,
} from '@/components/coach-mark';
import { ErrorModal } from '@/components/error-modal';
import { QuestionHistoryModal } from '@/components/question-history-modal';
import { LanguageChoiceModal } from '@/components/language-choice-modal';
import { PlaybackCard } from '@/components/playback-card';
import { ProfileDrawer } from '@/components/profile-drawer';
import { ThemedText } from '@/components/themed-text';
import {
  TranscriptPanel,
  segmentRewindTarget,
  type WordHoldHandler,
} from '@/components/transcript-panel';
import { TransportControls } from '@/components/transport-controls';
import { UserAvatar } from '@/components/user-avatar';
import { WordExplanationModal } from '@/components/word-explanation-modal';
import { WordPeek } from '@/components/word-peek';
import { getDeviceLanguageCode } from '@/constants/device-locale';
import { getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useAudioPlayer } from '@/hooks/use-audio-player';
import { useAudioRecorder } from '@/hooks/use-audio-recorder';
import { useAskQuestion } from '@/hooks/use-ask-question';
import { useEpisodeData } from '@/hooks/use-episode-data';
import { useExplanationLanguage } from '@/hooks/use-explanation-language';
import { useMe } from '@/hooks/use-me';
import { usePaywall } from '@/hooks/use-paywall';
import { usePlaybackProgress } from '@/hooks/use-playback-progress';
import { useSavedWords } from '@/hooks/use-saved-words';
import { useWakeLock } from '@/hooks/use-wake-lock';
import {
  ApiError,
  AskResponse,
  Episode,
  Podcast,
  WordExplanation,
  fetchDemoEpisodes,
  fetchDemoPodcasts,
  fetchPodcasts,
  fetchEpisodes,
} from '@/services/api';
import { posthog } from '@/services/analytics';
import { SavedProgress, loadProgress, resumePosition } from '@/services/playback-progress';

const MAX_RECORDING_MS = 20_000;

export default function PlayerScreen() {
  const { podcastId, episodeId, targetLanguage: initialTargetLanguage } = useLocalSearchParams<{
    podcastId: string;
    episodeId: string;
    targetLanguage: string;
  }>();
  const router = useRouter();
  const { getToken, isSignedIn } = useAuth();
  const { t, i18n } = useTranslation();

  const [podcast, setPodcast] = useState<Podcast | null>(null);
  const [episode, setEpisode] = useState<Episode | null>(null);
  const [metaLoading, setMetaLoading] = useState(true);
  const [targetLanguage, setTargetLanguage] = useState<string | null>(
    initialTargetLanguage ?? null,
  );
  const [explanationPickerVisible, setExplanationPickerVisible] = useState(false);

  const player = useAudioPlayer();
  const {
    segments,
    explanations,
    transcriptWindow,
    loading: dataLoading,
    proRequired,
    refetch: refetchEpisodeData,
  } = useEpisodeData(
    episodeId ?? null,
    targetLanguage,
  );
  const [pendingRecordingUri, setPendingRecordingUri] = useState<string | null>(null);
  const recorder = useAudioRecorder({
    maxDurationMs: MAX_RECORDING_MS,
    onLimitReached: (uri) => {
      if (uri) setPendingRecordingUri(uri);
    },
    onInterrupted: () => {
      setErrorModal({ message: t('errors.recordingInterrupted'), isAuth: false });
      posthog?.capture('question_recording_interrupted', { episode_id: episodeId });
    },
  });
  const askQuestion = useAskQuestion();
  const { me, refetch: refetchMe } = useMe();
  const { saveExplanationLanguage } = useExplanationLanguage();
  const presentPaywall = usePaywall();
  const {
    savedByKey,
    save: saveWordToVocab,
    remove: removeWordFromVocab,
    pending: savePending,
  } = useSavedWords(episodeId, targetLanguage ?? undefined);

  const [askResult, setAskResult] = useState<AskResponse | null>(null);
  const [historyVisible, setHistoryVisible] = useState(false);
  const [selectedWord, setSelectedWord] = useState<
    { word: WordExplanation; segmentIndex: number } | null
  >(null);
  const [drawerVisible, setDrawerVisible] = useState(false);
  const [errorModal, setErrorModal] = useState<{
    message: string;
    isAuth: boolean;
  } | null>(null);
  // Guest tapped save → show the inline PRO/sign-up prompt inside the word modal.
  const [guestSavePromptVisible, setGuestSavePromptVisible] = useState(false);
  // Which first-run overlay is up: the full onboarding (guests) or the one-step hold tip.
  const [coach, setCoach] = useState<'onboarding' | 'holdTip' | null>(null);
  // The podcast name gives way to the explanation chip; holding it shows it in full, and
  // releasing returns it to one line, so it can never be left taking transcript space.
  const [podcastNameHeld, setPodcastNameHeld] = useState(false);

  // Coachmark targets, measured on the player.
  const transcriptRef = useRef<View | null>(null);
  const askRef = useRef<View | null>(null);

  useWakeLock(player.isPlaying || recorder.isRecording);

  usePlaybackProgress({
    episodeId: episodeId ?? null,
    position: player.position,
    duration: player.duration,
    isPlaying: player.isPlaying,
    ready: player.ready,
    engaged: player.engaged,
  });

  // Preserve where the guest is so they return to this exact episode after
  // signing in from a gate.
  const buildReturnTo = useCallback((): string => {
    const parts: string[] = [];
    if (podcastId) parts.push(`podcastId=${encodeURIComponent(podcastId)}`);
    if (episodeId) parts.push(`episodeId=${encodeURIComponent(episodeId)}`);
    const lang = targetLanguage ?? '';
    if (lang) parts.push(`targetLanguage=${encodeURIComponent(lang)}`);
    return `/player${parts.length > 0 ? `?${parts.join('&')}` : ''}`;
  }, [podcastId, episodeId, targetLanguage]);

  const deviceLocale = useMemo(() => getDeviceLanguageCode(), []);
  const responseLanguage = me?.response_language ?? deviceLocale;

  const explanationOptions = episode?.explanation_languages ?? [];
  const canChangeExplanation = explanationOptions.length > 1;

  // Load podcast & episode metadata
  useEffect(() => {
    if (!podcastId || !episodeId) return;
    let cancelled = false;
    setMetaLoading(true);

    (async () => {
      // Signed in → authed metadata; signed out → the public demo metadata so
      // guests can browse/listen with no account and no wall.
      // Where the listener stopped is fetched alongside, so the audio opens there.
      let podcasts: Podcast[];
      let episodes: Episode[];
      let saved: SavedProgress | null;
      if (isSignedIn) {
        const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
        const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
        if (!token) {
          if (!cancelled) setMetaLoading(false);
          return;
        }
        [podcasts, episodes, saved] = await Promise.all([
          fetchPodcasts(token),
          fetchEpisodes(token, podcastId),
          loadProgress(episodeId, token),
        ]);
      } else {
        [podcasts, episodes, saved] = await Promise.all([
          fetchDemoPodcasts(),
          fetchDemoEpisodes(podcastId),
          loadProgress(episodeId, null),
        ]);
      }
      if (cancelled) return;
      const pod = podcasts.find((p) => p.id === podcastId) ?? null;
      setPodcast(pod);
      const ep = episodes.find((e) => e.id === episodeId) ?? null;
      setEpisode(ep);
      setMetaLoading(false);
      if (!isSignedIn) {
        posthog?.capture('demo_episode_opened', { episode_id: episodeId });
      }
      if (ep?.audio_url) {
        const startAt = resumePosition(saved);
        player.load(
          ep.audio_url,
          {
            title: ep.title,
            artist: pod?.title,
            artworkUrl: pod?.cover_url,
          },
          startAt,
        );
        posthog?.capture('episode_started', {
          episode_id: episodeId,
          podcast_id: podcastId,
          target_language: targetLanguage,
          resumed_at: Math.round(startAt),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [podcastId, episodeId, isSignedIn]);

  // Pro-required episode: present paywall. On purchase, refresh /me so future
  // fetches see the new subscription state, and retry the data fetch.
  useEffect(() => {
    // Guests never hit proRequired (demo episodes resolve normally); the paywall
    // must never be presented while signed out.
    if (!proRequired || !isSignedIn) return;
    let cancelled = false;
    (async () => {
      const purchased = await presentPaywall();
      if (cancelled) return;
      if (purchased) {
        await refetchMe();
        refetchEpisodeData();
      } else {
        router.back();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [proRequired, isSignedIn, presentPaywall, refetchMe, refetchEpisodeData, router]);

  // Coachmark: first time a guest opens a demo episode, teach the gestures.
  // Everyone else who never had hold-to-peek taught (signed-in listeners, and guests
  // who saw the onboarding before it covered it) gets a one-step tip instead.
  // Gated once-only by AsyncStorage; shown after metadata resolves so targets
  // are laid out and measurable.
  useEffect(() => {
    if (metaLoading) return;
    let cancelled = false;
    AsyncStorage.multiGet([COACHMARK_STORAGE_KEY, HOLD_TIP_STORAGE_KEY]).then(
      ([[, seenOnboarding], [, seenHoldTip]]) => {
        if (cancelled) return;
        if (!isSignedIn && !seenOnboarding) setCoach('onboarding');
        else if (!seenHoldTip) setCoach('holdTip');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isSignedIn, metaLoading]);

  const coachSteps = useMemo<CoachStep[]>(
    () => [
      { targetRef: transcriptRef, caption: t('coach.tapWord') },
      { targetRef: askRef, caption: t('coach.askQuestion') },
    ],
    [t],
  );
  const holdTipSteps = useMemo<CoachStep[]>(
    () => [{ targetRef: transcriptRef, caption: t('coach.holdTip') }],
    [t],
  );

  const handleWordPress = useCallback((word: WordExplanation, segmentIndex: number) => {
    setSelectedWord({ word, segmentIndex });
    setGuestSavePromptVisible(false);
    posthog?.capture('word_tapped', {
      word: word.surface,
      episode_id: episodeId,
      target_language: targetLanguage,
    });
    // Funnel step: fires for guests too (demo explanations resolve normally).
    posthog?.capture('word_explanation_viewed', { target_language: targetLanguage });
  }, [episodeId, targetLanguage]);

  // Hold-to-peek: just the translation of a held word, in a bubble that goes on release.
  // The bubble lives in a full-screen host. The held word and the host are both measured
  // with measureInWindow, so subtracting the host's position cancels any window offset
  // (on Android, edge-to-edge shifts every such measurement by the status bar height).
  const peekHostRef = useRef<View | null>(null);
  const [peekHost, setPeekHost] = useState({ x: 0, y: 0, width: 0, height: 0 });
  const [peek, setPeek] = useState<
    { key: string; text: string; x: number; wordTop: number } | null
  >(null);

  const handleWordHold = useCallback<WordHoldHandler>(
    (word, segmentIndex, windowX, wordTopWindowY) => {
      setPeek({
        key: `${segmentIndex}:${word.start_char}`,
        // Same-language explanations carry no translation; the short definition stands in.
        text: word.translation ?? word.meaning,
        x: windowX - peekHost.x,
        wordTop: wordTopWindowY - peekHost.y,
      });
      void Haptics.selectionAsync();
      posthog?.capture('word_peeked', {
        word: word.surface,
        episode_id: episodeId,
        target_language: targetLanguage,
      });
    },
    [peekHost, episodeId, targetLanguage],
  );

  const handleWordRelease = useCallback(() => setPeek(null), []);

  const handleCloseWord = useCallback(() => {
    setSelectedWord(null);
    setGuestSavePromptVisible(false);
  }, []);

  // Guest chose to sign up from the save prompt → contextual sign-in (save).
  const handleGuestSaveCta = useCallback(() => {
    posthog?.capture('signup_started', { trigger: 'save' });
    setGuestSavePromptVisible(false);
    setSelectedWord(null);
    router.push({
      pathname: '/sign-in',
      params: { reason: 'save', returnTo: buildReturnTo() },
    });
  }, [router, buildReturnTo]);

  // Save/unsave the word currently open in the modal. Unsaving is free; saving
  // requires PRO — gate on the known /me state, and (edge) retry after the
  // paywall if the backend still answers pro_required against a stale /me.
  const handleToggleSave = useCallback(async () => {
    if (!selectedWord) return;
    const { word, segmentIndex } = selectedWord;

    // Guest: staged toward signup, never the paywall. Show the PRO-feature
    // message inline; the CTA routes to contextual sign-in (reason=save).
    if (!isSignedIn) {
      posthog?.capture('save_gate_shown_guest', {
        episode_id: episodeId,
        target_language: targetLanguage,
      });
      setGuestSavePromptVisible(true);
      return;
    }

    const key = `${segmentIndex}:${word.start_char}`;
    const existing = savedByKey.get(key);

    const captureSaved = () =>
      posthog?.capture('word_saved', {
        word: word.surface,
        episode_id: episodeId,
        target_language: targetLanguage,
      });

    if (existing) {
      try {
        await removeWordFromVocab(existing);
        posthog?.capture('word_unsaved', {
          word: word.surface,
          episode_id: episodeId,
          target_language: targetLanguage,
        });
      } catch {
        // use-saved-words already logged; nothing else to do.
      }
      return;
    }

    if (!me?.is_subscribed) {
      const purchased = await presentPaywall();
      if (!purchased) return;
      await refetchMe();
    }

    try {
      await saveWordToVocab(segmentIndex, word.start_char);
      captureSaved();
    } catch (e) {
      const apiErr = e as ApiError;
      // Stale /me: backend rejected with pro_required. Offer the paywall, then
      // retry the save once on purchase.
      if (apiErr.status === 403 && apiErr.detail?.code === 'pro_required') {
        const purchased = await presentPaywall();
        if (!purchased) return;
        await refetchMe();
        try {
          await saveWordToVocab(segmentIndex, word.start_char);
          captureSaved();
        } catch {
          // give up; already logged.
        }
      }
      // Other errors (e.g. saved_words_limit_reached) already logged by the hook.
    }
  }, [
    selectedWord,
    isSignedIn,
    savedByKey,
    removeWordFromVocab,
    me,
    presentPaywall,
    refetchMe,
    saveWordToVocab,
    episodeId,
    targetLanguage,
  ]);

  const handleExplanationConfirm = useCallback(
    async (lang: string) => {
      await saveExplanationLanguage(lang);
      setTargetLanguage(lang);
      setExplanationPickerVisible(false);
    },
    [saveExplanationLanguage],
  );

  // Ask flow — gate on subscription/quota before recording.
  const handleAskStart = useCallback(async () => {
    // Guest: don't record. Route to contextual sign-in (reason=ask); after
    // signing up they land back here with 3 free questions ready to spend.
    if (!isSignedIn) {
      posthog?.capture('ask_gate_shown_guest', { episode_id: episodeId });
      posthog?.capture('signup_started', { trigger: 'ask' });
      router.push({
        pathname: '/sign-in',
        params: { reason: 'ask', returnTo: buildReturnTo() },
      });
      return;
    }

    // Signed-in free user at 0 questions → paywall (backend owns the quota).
    if (!me?.is_subscribed && (me?.questions_left ?? 0) <= 0) {
      const purchased = await presentPaywall();
      if (!purchased) return;
      // Webhook may need a moment to reach the backend.
      // Refetch /api/me to pull fresh subscription state.
      await refetchMe();
    }

    await player.pause();
    try {
      await recorder.start();
    } catch {
      setErrorModal({
        message: t('errors.micPermission'),
        isAuth: false,
      });
    }
  }, [isSignedIn, episodeId, router, buildReturnTo, me, player, recorder, presentPaywall, refetchMe, t]);

  const handleAskCancel = useCallback(() => {
    recorder.cancel();
  }, [recorder]);

  const submitRecording = useCallback(async (uri: string) => {
    if (!episodeId) return;
    try {
      const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
      const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
      if (!token) {
        setErrorModal({ message: t('errors.unauthorized'), isAuth: true });
        return;
      }
      const result = await askQuestion.submit(
        token,
        episodeId,
        player.position,
        responseLanguage,
        uri,
      );
      setAskResult(result);
      // Refresh quota so the gate in handleAskStart stays current.
      void refetchMe();
    } catch (e: unknown) {
      const status = (e as { status?: number }).status;
      const detail = (e as { detail?: { code?: string; message?: string; reset_at?: string } }).detail;
      if (status === 401) {
        setErrorModal({ message: t('errors.unauthorized'), isAuth: true });
      } else if (status === 403 && detail?.code === 'pro_weekly_limit_reached') {
        // Pro user hit the weekly cap. Show informational message with reset date.
        const resetDate = detail.reset_at
          ? new Date(detail.reset_at).toLocaleDateString(i18n.language, {
              month: 'short', day: 'numeric',
            })
          : '';
        setErrorModal({
          message: resetDate
            ? t('errors.weeklyLimitResets', { date: resetDate })
            : t('errors.weeklyLimit'),
          isAuth: false,
        });
      } else if (status === 403) {
        // Free tier exhausted. Present paywall so user can upgrade.
        const purchased = await presentPaywall();
        if (purchased) {
          await refetchMe();
        }
      } else if (status) {
        setErrorModal({ message: t('errors.requestFailed', { status }), isAuth: false });
      } else {
        setErrorModal({
          message: t('errors.network'),
          isAuth: false,
        });
      }
    }
  }, [episodeId, getToken, askQuestion, player.position, responseLanguage, presentPaywall, refetchMe, t, i18n.language]);

  const handleAskSend = useCallback(async () => {
    const uri = await recorder.stop();
    if (!uri) return;
    await submitRecording(uri);
  }, [recorder, submitRecording]);

  const handleConfirmSend = useCallback(async () => {
    if (!pendingRecordingUri) return;
    const uri = pendingRecordingUri;
    setPendingRecordingUri(null);
    await submitRecording(uri);
  }, [pendingRecordingUri, submitRecording]);

  const handleRedo = useCallback(async () => {
    setPendingRecordingUri(null);
    await handleAskStart();
  }, [handleAskStart]);

  // Back one phrase rather than a fixed number of seconds; without a transcript to step
  // through (none loaded, or before the first segment) it falls back to 15 seconds.
  const handleBack = useCallback(() => {
    const target = segmentRewindTarget(segments, player.position);
    if (target === null) void player.skip(-15);
    else void player.seek(target);
  }, [segments, player]);

  const handleShowHistory = useCallback(() => {
    setHistoryVisible(true);
    posthog?.capture('qa_history_opened', {
      episode_id: episodeId,
      podcast_id: podcastId,
    });
  }, [episodeId, podcastId]);

  if (metaLoading) {
    return (
      <SafeAreaView style={styles.container}>
        <ActivityIndicator color={Colors.cyan} size="large" style={styles.loader} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      {/* Transcript-first layout, no scrolling: titles and the less frequent controls at
          the top, the transcript box takes all free height, and the frequent actions (play,
          skip back, ask) sit at the bottom, under the newest text, within thumb reach. */}
      <View style={styles.screen}>
        {/* Header */}
        <View style={styles.headerRow}>
          <UserAvatar onPress={() => setDrawerVisible(true)} />
          <Pressable onPress={() => router.back()}>
            <ThemedText type="link" style={styles.backLink}>
              {t('player.backToEpisodes')}
            </ThemedText>
          </Pressable>
        </View>

        <View>
          {episode && (
            <ThemedText style={styles.episodeTitle} numberOfLines={2}>
              {episode.title}
            </ThemedText>
          )}
          {/* The chip keeps its full label; the podcast name gives way when space runs out. */}
          <View style={styles.subtitleRow}>
            <Pressable
              style={styles.podcastName}
              onPressIn={() => setPodcastNameHeld(true)}
              onPressOut={() => setPodcastNameHeld(false)}
              hitSlop={8}
            >
              <ThemedText
                style={styles.podcastNameText}
                numberOfLines={podcastNameHeld ? undefined : 1}
              >
                {podcast?.title ?? ''}
              </ThemedText>
            </Pressable>
            {/* Explanation language chip — only when the user has a real choice */}
            {targetLanguage && canChangeExplanation && (
              <Pressable
                style={styles.chip}
                onPress={() => setExplanationPickerVisible(true)}
              >
                <Ionicons name="language-outline" size={14} color={Colors.textSecondary} />
                <ThemedText style={styles.chipText}>
                  {t('player.explanationsChip', { language: getLanguageName(targetLanguage) })}
                </ThemedText>
                <Ionicons name="chevron-down" size={14} color={Colors.textSecondary} />
              </Pressable>
            )}
          </View>
        </View>

        {/* Seek, skip forward, speed, history */}
        <PlaybackCard
          ready={player.ready}
          position={player.position}
          duration={player.duration}
          buffered={player.buffered}
          speed={player.speed}
          speedOptions={player.speedOptions}
          audioUrl={episode?.audio_url ?? null}
          onSkip={player.skip}
          onSeek={player.seek}
          onChangeSpeed={player.changeSpeed}
          onShowHistory={handleShowHistory}
        />

        {/* Transcript */}
        <View ref={transcriptRef} collapsable={false} style={styles.transcript}>
          <TranscriptPanel
            segments={segments}
            explanations={explanations}
            currentTime={player.position}
            transcriptWindow={transcriptWindow}
            loading={dataLoading}
            onWordPress={handleWordPress}
            onWordHold={handleWordHold}
            onWordRelease={handleWordRelease}
          />
        </View>

        {/* Play, skip back, ask */}
        <View style={styles.bottomBar}>
          {/* While a question is being recorded or confirmed, its controls take the row. */}
          {!recorder.isRecording && !pendingRecordingUri && (
            <TransportControls
              isPlaying={player.isPlaying}
              disabled={!episode?.audio_url || !player.ready}
              onTogglePlay={player.togglePlayPause}
              onBack={handleBack}
            />
          )}
          <View ref={askRef} collapsable={false} style={styles.ask}>
            <AskControls
              isRecording={recorder.isRecording}
              isSubmitting={askQuestion.isSubmitting}
              awaitingConfirmation={!!pendingRecordingUri}
              disabled={!episodeId}
              elapsedMs={recorder.elapsedMs}
              maxDurationMs={MAX_RECORDING_MS}
              onStart={handleAskStart}
              onCancel={handleAskCancel}
              onSend={handleAskSend}
              onRedo={handleRedo}
              onConfirmSend={handleConfirmSend}
            />
          </View>
        </View>
        {!isSignedIn && !recorder.isRecording && !pendingRecordingUri && (
          <ThemedText style={styles.askGuestPrompt}>
            {t('player.askGuestPrompt')}
          </ThemedText>
        )}
      </View>

      <View
        ref={peekHostRef}
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
        onLayout={() =>
          peekHostRef.current?.measureInWindow((x, y, width, height) =>
            setPeekHost({ x, y, width, height }),
          )
        }
      >
        {peek && (
          <WordPeek
            key={peek.key}
            text={peek.text}
            x={peek.x}
            wordTop={peek.wordTop}
            hostWidth={peekHost.width}
            hostHeight={peekHost.height}
          />
        )}
      </View>

      {/* Fresh answer to a just-asked question */}
      <AnswerModal result={askResult} onClose={() => setAskResult(null)} />

      {/* Q&A history for this episode */}
      <QuestionHistoryModal
        visible={historyVisible}
        episodeId={episodeId ?? null}
        onClose={() => setHistoryVisible(false)}
      />

      {/* Word Explanation Modal */}
      <WordExplanationModal
        word={selectedWord?.word ?? null}
        targetLanguage={targetLanguage ?? undefined}
        onClose={handleCloseWord}
        isSaved={
          selectedWord
            ? savedByKey.has(`${selectedWord.segmentIndex}:${selectedWord.word.start_char}`)
            : false
        }
        onToggleSave={handleToggleSave}
        savePending={savePending}
        guestSaveMessage={guestSavePromptVisible ? t('wordModal.guestSavePrompt') : null}
        onGuestSaveCta={handleGuestSaveCta}
      />

      {/* Explanation Language Picker */}
      <LanguageChoiceModal
        visible={explanationPickerVisible}
        title={t('languagePicker.chooseExplanations')}
        options={explanationOptions}
        initial={targetLanguage}
        onConfirm={handleExplanationConfirm}
        onCancel={() => setExplanationPickerVisible(false)}
      />

      {/* Error Modal */}
      <ErrorModal
        visible={!!errorModal}
        message={errorModal?.message ?? ''}
        isAuth={errorModal?.isAuth ?? false}
        onDismiss={() => setErrorModal(null)}
        onSignIn={() => {
          setErrorModal(null);
          router.push('/sign-in');
        }}
      />

      <ProfileDrawer
        visible={drawerVisible}
        onClose={() => setDrawerVisible(false)}
      />

      {/* First-run coachmark (guests only, once); its tap-a-word step teaches holding too */}
      {coach === 'onboarding' && (
        <CoachMark
          steps={coachSteps}
          storageKeys={[COACHMARK_STORAGE_KEY, HOLD_TIP_STORAGE_KEY]}
          onDismiss={() => setCoach(null)}
        />
      )}
      {coach === 'holdTip' && (
        <CoachMark
          name="hold_tip"
          steps={holdTipSteps}
          storageKeys={[HOLD_TIP_STORAGE_KEY]}
          onDismiss={() => setCoach(null)}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  screen: {
    flex: 1,
    paddingHorizontal: Spacing.xl,
    paddingBottom: Spacing.sm,
    gap: Spacing.md,
  },
  loader: {
    flex: 1,
    justifyContent: 'center',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    marginTop: Spacing.sm,
  },
  backLink: {
    fontSize: 14,
  },
  episodeTitle: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: Colors.textPrimary,
    marginBottom: 2,
  },
  subtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  podcastName: {
    flex: 1,
  },
  // Normal case rather than the spaced uppercase label style: about 40% narrower,
  // so most names fit next to the chip without a tap.
  podcastNameText: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
    borderRadius: Radii.pill,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  chipText: {
    fontSize: 13,
    color: Colors.textSecondary,
  },
  transcript: {
    flex: 1,
    minHeight: 120,
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  ask: {
    flex: 1,
  },
  askGuestPrompt: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
    textAlign: 'center',
  },
});
