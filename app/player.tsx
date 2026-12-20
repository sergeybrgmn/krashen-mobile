import { useAuth } from '@clerk/clerk-expo';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  BackHandler,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AskControls } from '@/components/ask-controls';
import {
  CoachMark,
  COACHMARK_STORAGE_KEY,
  HOLD_TIP_STORAGE_KEY,
  type CoachStep,
} from '@/components/coach-mark';
import {
  DiscussionPanel,
  type DiscussionTurn,
  type OpenDiscussion,
} from '@/components/discussion-panel';
import { ErrorModal } from '@/components/error-modal';
import { ImportBanner } from '@/components/import-banner';
import { useImportSheets } from '@/components/import-sheets';
import { QuestionHistoryModal } from '@/components/question-history-modal';
import { LanguageChoiceModal } from '@/components/language-choice-modal';
import { PlaybackCard } from '@/components/playback-card';
import { ProfileDrawer } from '@/components/profile-drawer';
import { visibleAnswer } from '@/components/qa-fields';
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
import { LANGUAGES, getLanguageName } from '@/constants/languages';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useAnswerSpeech } from '@/hooks/use-answer-speech';
import { useAudioRecorder } from '@/hooks/use-audio-recorder';
import { useEpisodeData } from '@/hooks/use-episode-data';
import { useExplanationLanguage } from '@/hooks/use-explanation-language';
import { useImports } from '@/hooks/use-imports';
import { useMe } from '@/hooks/use-me';
import { usePaywall } from '@/hooks/use-paywall';
import { usePinnedAudioPlayer } from '@/hooks/use-pinned-audio-player';
import { usePlaybackProgress } from '@/hooks/use-playback-progress';
import { useSavedWords } from '@/hooks/use-saved-words';
import { useWakeLock } from '@/hooks/use-wake-lock';
import {
  ApiError,
  Conversation,
  Episode,
  Podcast,
  WordExplanation,
  fetchDemoEpisodes,
  fetchDemoPodcasts,
  fetchPodcasts,
  fetchEpisodes,
} from '@/services/api';
import { posthog } from '@/services/analytics';
import { isImportActive } from '@/services/imports';
import {
  type AskStreamError,
  type AskStreamResult,
  streamQuestion,
} from '@/services/ask-stream';
import { SavedProgress, loadProgress, resumePosition } from '@/services/playback-progress';
import { toListenerTime, toTranscriptTime } from '@/services/transcript-time';

const MAX_RECORDING_MS = 20_000;
// A streaming answer reaches the screen in batches at most this often.
const REVEAL_INTERVAL_MS = 50;
// Phrase-back must move the listener back at least this far (or as far as the phrase is in
// the transcript, if less); otherwise it skips back 15 s instead.
const PHRASE_BACK_MIN_S = 0.5;

/** Opens a discussion with `turn`, or adds it to the one open. An earlier turn the server
 * never saved (a canned answer, or one that broke off) gives way to it. */
function addTurn(prev: OpenDiscussion | null, turn: DiscussionTurn): OpenDiscussion {
  if (!prev) return { conversationId: null, turns: [turn] };
  return {
    ...prev,
    turns: [...prev.turns.filter((t) => t.id !== null || t.streaming), turn],
  };
}

function updateTurn(
  prev: OpenDiscussion,
  key: string,
  patch: Partial<DiscussionTurn>,
): OpenDiscussion {
  return {
    ...prev,
    turns: prev.turns.map((t) => (t.key === key ? { ...t, ...patch } : t)),
  };
}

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

  const player = usePinnedAudioPlayer(episodeId ?? null);
  // Where the player is in the transcript. On shows that stitch ads into each download the
  // listener's copy can be shifted against the one we transcribed; with no steps (unknown, or
  // none) this is the player position. Everything that meets the transcript uses it; the
  // scrubber, skips, the lock screen and the time shown stay in the listener's own time.
  const transcriptTime = toTranscriptTime(player.position, player.steps);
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
  const { me, refetch: refetchMe } = useMe();
  const { saveExplanationLanguage } = useExplanationLanguage();
  const presentPaywall = usePaywall();
  // Reads the discussion's answers aloud. Only while a panel is open: everything that closes
  // or replaces the panel stops it, and so does Ask.
  const speech = useAnswerSpeech(episodeId ?? null);
  const { stop: stopSpeech } = speech;
  // The server can switch speech off; until /api/me says it is on, there is no Listen anywhere.
  const speechEnabled = me?.speech_enabled === true;
  const {
    savedByKey,
    save: saveWordToVocab,
    remove: removeWordFromVocab,
    pending: savePending,
  } = useSavedWords(episodeId, targetLanguage ?? undefined);

  // An episode the user added whose explanations are still being prepared: the player opens on
  // the transcript, shows a banner, and switches to the explanations when they are ready.
  const { imports, dismiss: dismissImport } = useImports();
  const { openConfirm } = useImportSheets();
  const underWay = episodeId
    ? imports.filter((i) => i.episode.id === episodeId && isImportActive(i))
    : [];
  const underWayImport =
    underWay.find((i) => i.target_language === targetLanguage) ?? underWay[0] ?? null;
  // Followed until it is ready or failed, and replaced by a newer one under way (Try again).
  const [trackedImportId, setTrackedImportId] = useState<string | null>(null);
  useEffect(() => {
    if (underWayImport) setTrackedImportId(underWayImport.id);
  }, [underWayImport]);
  const trackedImport = imports.find((i) => i.id === trackedImportId) ?? null;
  const [importReadyNotice, setImportReadyNotice] = useState(false);

  // The discussion on screen in the transcript's place; null shows the transcript. Ask
  // while one is open is a follow-up to it.
  const [discussion, setDiscussion] = useState<OpenDiscussion | null>(null);
  // Bumped each time a discussion is opened from History: the panel starts afresh, at
  // that discussion's last turn, even when it replaces one already open.
  const [discussionSeq, setDiscussionSeq] = useState(0);
  // From send until the answer's `done` or `error`, even behind a closed panel: the
  // "Thinking" pill keeps Ask disabled until then, so only one turn is ever in flight.
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Each question gets a new id. Only the stream whose id is in liveStreamRef may touch
  // the discussion; closing the panel, opening another discussion, playing the episode
  // or leaving the screen clears it.
  const streamSeqRef = useRef(0);
  const liveStreamRef = useRef<number | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    // Saved only when it is known to be true: until the copy is measured, `transcriptTime`
    // is the player position, which on a shifted copy is off by the shift.
    transcriptPosition: player.measured ? transcriptTime : null,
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

  const explanationOptions = useMemo(() => episode?.explanation_languages ?? [], [episode]);
  const canChangeExplanation = explanationOptions.length > 1;
  // A Pro user can have the episode explained in any other language (it is added like an
  // episode, within the week's minutes), so the chip is always there for them.
  const canAddExplanationLanguage =
    !!isSignedIn && me?.is_subscribed === true && me.imports_enabled === true;
  // The chip's picker lists the episode's languages, or, after "Another language…", every one.
  const [explanationPickerMode, setExplanationPickerMode] = useState<'episode' | 'any'>('episode');
  const allLanguageCodes = useMemo(() => LANGUAGES.map((l) => l.code), []);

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
        // Pins one copy of the audio first; `episode.audio_url` stays the episode's own URL.
        player.load(
          ep.audio_url,
          {
            title: ep.title,
            artist: pod?.title,
            artworkUrl: pod?.cover_url,
          },
          startAt,
          saved?.transcriptPosition ?? null,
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

  // The episode's metadata again, without reloading the audio: after explanations in a new
  // language are ready, so the explanation chip offers it.
  const reloadEpisodeMeta = useCallback(async () => {
    if (!podcastId || !episodeId || !isSignedIn) return;
    try {
      const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
      const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
      if (!token) return;
      const episodes = await fetchEpisodes(token, podcastId);
      const ep = episodes.find((e) => e.id === episodeId);
      if (ep) setEpisode(ep);
    } catch {
      // The chip keeps the languages it had.
    }
  }, [podcastId, episodeId, isSignedIn, getToken]);

  // Opened while its explanations are on the way: the transcript in the import's language when
  // the route gave none, or one the episode has no explanations in yet.
  const adoptedImportRef = useRef<string | null>(null);
  useEffect(() => {
    if (!episode || !trackedImport || !isImportActive(trackedImport)) return;
    if (adoptedImportRef.current === trackedImport.id) return;
    const openedWithIt = adoptedImportRef.current === null;
    adoptedImportRef.current = trackedImport.id;
    if (!targetLanguage || !episode.explanation_languages.includes(targetLanguage)) {
      setTargetLanguage(trackedImport.target_language);
    }
    // Opened before the explanations were there (not an import started from the player).
    if (openedWithIt && trackedImport.status === 'explaining') {
      posthog?.capture('import_listen_early', { episode_id: episodeId });
    }
  }, [episode, trackedImport, targetLanguage, episodeId]);

  // Its explanations are ready: they load in place (words become tappable without reopening
  // anything), the chip learns the language, and the banner says so for a few seconds.
  const finishedImportRef = useRef<string | null>(null);
  useEffect(() => {
    if (trackedImport?.status !== 'ready' || finishedImportRef.current === trackedImport.id) return;
    finishedImportRef.current = trackedImport.id;
    if (trackedImport.target_language !== targetLanguage) {
      setTargetLanguage(trackedImport.target_language);
    } else {
      refetchEpisodeData();
    }
    void reloadEpisodeMeta();
    setImportReadyNotice(true);
    void dismissImport(trackedImport.id);
  }, [trackedImport, targetLanguage, refetchEpisodeData, reloadEpisodeMeta, dismissImport]);

  useEffect(() => {
    if (!importReadyNotice) return;
    const timer = setTimeout(() => setImportReadyNotice(false), 4000);
    return () => clearTimeout(timer);
  }, [importReadyNotice]);

  const handleImportTryAgain = useCallback(() => {
    if (!trackedImport || !episodeId) return;
    void dismissImport(trackedImport.id);
    // The player stays; the banner follows the new import.
    openConfirm(
      {
        episodeId,
        episodeTitle: episode?.title ?? trackedImport.episode.title,
        minutes: null,
        targetLanguage: trackedImport.target_language,
      },
      { stay: true },
    );
  }, [trackedImport, episodeId, episode, dismissImport, openConfirm]);

  const handleImportBannerDismiss = useCallback(() => {
    if (!trackedImport) return;
    posthog?.capture('import_dismissed', { status: trackedImport.status });
    void dismissImport(trackedImport.id);
  }, [trackedImport, dismissImport]);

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

  // The copy's steps arrive after playback starts and can move the transcript to another
  // line at once. A held word may leave the screen without its release ever arriving, so
  // its bubble goes too.
  useEffect(() => setPeek(null), [player.steps]);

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

  const openExplanationPicker = useCallback(() => {
    setExplanationPickerMode(
      explanationOptions.length === 0 && canAddExplanationLanguage ? 'any' : 'episode',
    );
    setExplanationPickerVisible(true);
  }, [explanationOptions.length, canAddExplanationLanguage]);

  // A language the episode has no explanations in: the confirm sheet for it. The player stays,
  // the banner follows the import, and the player switches to the language when it is ready.
  const handleAnotherLanguage = useCallback(
    (lang: string) => {
      setExplanationPickerVisible(false);
      if (explanationOptions.includes(lang)) {
        void handleExplanationConfirm(lang);
        return;
      }
      if (!episodeId) return;
      // The sheet is a modal of its own: open it once the picker's modal is gone, or iOS
      // doesn't present it.
      setTimeout(() => {
        openConfirm(
          {
            episodeId,
            episodeTitle: episode?.title ?? '',
            minutes: null,
            targetLanguage: lang,
          },
          {
            stay: true,
            onAdded: (item) => {
              // Nothing had to be prepared: switch now.
              if (item.status === 'ready') {
                setTargetLanguage(item.target_language);
                void reloadEpisodeMeta();
                void dismissImport(item.id);
              }
            },
          },
        );
      }, 400);
    },
    [
      explanationOptions,
      handleExplanationConfirm,
      episodeId,
      episode,
      openConfirm,
      reloadEpisodeMeta,
      dismissImport,
    ],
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

    // The recorder switches the audio session to recording; speech must be released by then,
    // and must not be in the question.
    stopSpeech();
    await player.pause();
    try {
      await recorder.start();
    } catch {
      setErrorModal({
        message: t('errors.micPermission'),
        isAuth: false,
      });
    }
  }, [isSignedIn, episodeId, router, buildReturnTo, me, player, recorder, presentPaywall, refetchMe, t, stopSpeech]);

  const handleAskCancel = useCallback(() => {
    recorder.cancel();
  }, [recorder]);

  const stopReveal = useCallback(() => {
    if (revealTimerRef.current !== null) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
  }, []);

  // Leaving the screen: a stream still running finishes (and is saved) on its own, but
  // no longer touches this screen.
  useEffect(
    () => () => {
      liveStreamRef.current = null;
      stopReveal();
    },
    [stopReveal],
  );

  // Brings the transcript back. Closing mid-answer only hides the answer: the request
  // keeps going, and the turn is saved and counted when it completes. Nothing reopens
  // the panel. Playing the episode does the same to a question still being thought
  // about, whose discussion hasn't opened yet: a discussion is only ever on screen while
  // the episode is paused.
  const closeDiscussion = useCallback(
    (by: 'button' | 'play' | 'back') => {
      liveStreamRef.current = null;
      stopReveal();
      setPeek(null);
      stopSpeech();
      if (!discussion) return;
      posthog?.capture('discussion_closed', {
        episode_id: episodeId,
        by,
        turns: discussion.turns.length,
      });
      setDiscussion(null);
    },
    [discussion, episodeId, stopReveal, stopSpeech],
  );

  // The episode starting to play, from the Play button, the lock screen or headphones.
  // Only the change to playing counts: a discussion opened from History renders a moment
  // before the pause it asked for is reported, and must not close at once.
  const wasPlayingRef = useRef(player.isPlaying);
  useEffect(() => {
    const started = player.isPlaying && !wasPlayingRef.current;
    wasPlayingRef.current = player.isPlaying;
    if (started) closeDiscussion('play');
  }, [player.isPlaying, closeDiscussion]);

  // Android back closes the panel instead of leaving the screen.
  const discussionOpen = discussion !== null;
  useEffect(() => {
    if (!discussionOpen) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      closeDiscussion('back');
      return true;
    });
    return () => subscription.remove();
  }, [discussionOpen, closeDiscussion]);

  // Speech switched off by a later /api/me while an answer plays: its controls are gone, so
  // nothing may be left playing behind them.
  useEffect(() => {
    if (!speechEnabled) stopSpeech();
  }, [speechEnabled, stopSpeech]);

  // A discussion from History, in the panel, where Ask continues it. The episode pauses
  // first. A stream still running goes on, and is saved and counted, but no longer
  // touches the screen.
  const handleOpenDiscussion = useCallback(
    async (conversation: Conversation) => {
      stopSpeech();
      await player.pause();
      liveStreamRef.current = null;
      stopReveal();
      setPeek(null);
      setDiscussion({
        conversationId: conversation.id,
        turns: conversation.questions.map((q) => ({
          key: q.id,
          id: q.id,
          question: q.question,
          answer: q.answer ?? '',
          streaming: false,
          incomplete: false,
          fresh: false,
        })),
      });
      setDiscussionSeq((n) => n + 1);
      posthog?.capture('discussion_opened', {
        episode_id: episodeId,
        source: 'history',
        turns: conversation.questions.length,
      });
    },
    [player, stopReveal, episodeId, stopSpeech],
  );

  const submitRecording = useCallback(async (uri: string) => {
    if (!episodeId) return;
    const id = ++streamSeqRef.current;
    liveStreamRef.current = id;
    const isLive = () => liveStreamRef.current === id;
    stopReveal();
    // Asked while a saved discussion is on screen: a follow-up to it. Otherwise the
    // question starts a new one.
    const conversationId = discussion?.conversationId ?? null;
    const isFollowUp = conversationId !== null;
    const turnIndex = isFollowUp
      ? (discussion?.turns.filter((turn) => turn.id !== null).length ?? 0) + 1
      : 1;
    const turnKey = `ask-${id}`;

    // The answer so far, and when it last reached the screen.
    let answer = '';
    let lastReveal = 0;
    // Telemetry: when the question was sent, and how long until each milestone.
    let sentAt = 0;
    let questionMs: number | undefined;
    let firstTextMs: number | undefined;

    const reveal = () => {
      revealTimerRef.current = null;
      lastReveal = Date.now();
      const text = answer;
      if (isLive()) setDiscussion((prev) => prev && updateTurn(prev, turnKey, { answer: text }));
    };

    try {
      const jwtTemplate = process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE;
      const token = await getToken(jwtTemplate ? { template: jwtTemplate } : undefined);
      if (!token) {
        setErrorModal({ message: t('errors.unauthorized'), isAuth: true });
        return;
      }
      sentAt = Date.now();
      setIsSubmitting(true);
      let result: AskStreamResult;
      try {
        result = await streamQuestion(
          {
            token,
            episodeId,
            timestamp: transcriptTime,
            responseLanguage,
            audioUri: uri,
            ...(conversationId ? { conversationId } : {}),
          },
          {
            onQuestion: (question) => {
              questionMs = Date.now() - sentAt;
              // Opens the discussion in the transcript's place, or adds the turn to the
              // one open; the answer is still to come.
              if (isLive()) {
                setPeek(null);
                setDiscussion((prev) =>
                  addTurn(prev, {
                    key: turnKey,
                    id: null,
                    question,
                    answer: '',
                    streaming: true,
                    incomplete: false,
                    fresh: true,
                  }),
                );
              }
            },
            onDelta: (text) => {
              answer += text;
              if (firstTextMs === undefined && visibleAnswer(answer) !== '') {
                firstTextMs = Date.now() - sentAt;
              }
              if (!isLive() || revealTimerRef.current !== null) return;
              const wait = lastReveal + REVEAL_INTERVAL_MS - Date.now();
              if (wait <= 0) reveal();
              else revealTimerRef.current = setTimeout(reveal, wait);
            },
          },
        );
      } finally {
        // However the stream ended, no reveal is left pending, and the pill is idle
        // again before any error UI shows, as before.
        setIsSubmitting(false);
        stopReveal();
      }
      const totalMs = Date.now() - sentAt;
      if (isLive()) {
        // The turn gets its saved id; a canned answer (null ids) leaves the discussion as
        // it was, and its turn gives way to the next question.
        setDiscussion((prev) => {
          const done = {
            id: result.questionId,
            question: result.question,
            answer: result.answer,
            streaming: false,
            incomplete: false,
            fresh: true,
          };
          // Without a `question` event first (the contract rules that out) the turn
          // isn't there yet.
          const next = prev?.turns.some((turn) => turn.key === turnKey)
            ? updateTurn(prev, turnKey, done)
            : addTurn(prev, { key: turnKey, ...done });
          return { ...next, conversationId: result.conversationId ?? next.conversationId };
        });
      }
      // Refresh quota so the gate in handleAskStart stays current. A hidden answer was
      // counted all the same.
      void refetchMe();
      posthog?.capture('question_sent', {
        episode_id: episodeId,
        streamed: true,
        is_follow_up: isFollowUp,
        turn_index: turnIndex,
        // null only if `done` came without a `question`, which the contract rules out.
        question_ms: questionMs ?? null,
        first_text_ms: firstTextMs ?? totalMs,
        total_ms: totalMs,
      });
    } catch (e: unknown) {
      const status = (e as { status?: number }).status;
      const detail = (e as { detail?: { code?: string; message?: string; reset_at?: string } }).detail;
      const failure = e as Partial<AskStreamError>;
      if (failure.kind) {
        posthog?.capture('question_send_failed', {
          episode_id: episodeId,
          is_follow_up: isFollowUp,
          stage: failure.questionReceived ? 'during_answer' : 'before_answer',
          error_name: failure.kind === 'server' ? (failure.code ?? 'server') : failure.kind,
          ...(status ? { http_status: status } : {}),
          elapsed_ms: Date.now() - sentAt,
        });
      }
      if (failure.questionReceived) {
        // The turn is already on screen: it keeps what arrived, with a note under it, and
        // no error modal goes on top. Nothing was saved or counted, and the next question
        // takes its place.
        const text = answer;
        if (isLive()) {
          setDiscussion(
            (prev) =>
              prev &&
              updateTurn(prev, turnKey, { answer: text, streaming: false, incomplete: true }),
          );
        }
        return;
      }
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
  }, [
    episodeId,
    discussion,
    getToken,
    transcriptTime,
    responseLanguage,
    presentPaywall,
    refetchMe,
    t,
    i18n.language,
    stopReveal,
  ]);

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
  // through (none loaded, or before the first segment) it falls back to 15 seconds. It also
  // does where the listener's copy lacks part of the transcript (a shorter ad break): the
  // phrase's start can then map to a listener time at or after where they are, and "back"
  // would barely move or would jump forward. With no steps the two distances compared below
  // are equal, so the phrase is always used, as before.
  const handleBack = useCallback(() => {
    const target = segmentRewindTarget(segments, transcriptTime);
    if (target !== null) {
      const listenerTarget = toListenerTime(target, player.steps);
      const needed = Math.min(PHRASE_BACK_MIN_S, transcriptTime - target);
      if (player.position - listenerTarget >= needed) {
        void player.seek(listenerTarget);
        return;
      }
    }
    void player.skip(-15);
  }, [segments, transcriptTime, player]);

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

  const askControls = (
    <View ref={askRef} collapsable={false}>
      <AskControls
        isRecording={recorder.isRecording}
        isSubmitting={isSubmitting}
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
  );

  return (
    <SafeAreaView style={styles.container}>
      {/* Transcript-first layout, no scrolling: titles and controls at the top, and the
          transcript box takes all free height below them. The frequent actions (play, skip
          back, ask) sit right above the transcript rather than at the screen's bottom edge,
          which a month of one-handed use showed was out of thumb reach. */}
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
            {/* Explanation language chip — only when the user has a real choice, which a Pro
                user with imports always has */}
            {((targetLanguage && canChangeExplanation) || canAddExplanationLanguage) && (
              <Pressable style={styles.chip} onPress={openExplanationPicker}>
                <Ionicons name="language-outline" size={14} color={Colors.textSecondary} />
                <ThemedText style={styles.chipText}>
                  {targetLanguage
                    ? t('player.explanationsChip', { language: getLanguageName(targetLanguage) })
                    : t('imports.addExplanationsChip')}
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

        {/* Back, play/pause (centred) and Ask. While a question is being recorded or
            confirmed, its controls take the whole row. */}
        {recorder.isRecording || pendingRecordingUri ? (
          askControls
        ) : (
          <TransportControls
            isPlaying={player.isPlaying}
            disabled={!episode?.audio_url || !player.ready}
            onTogglePlay={() => {
              // Speech would otherwise run on under the episode until the next status update
              // closes the panel (up to ~250 ms). The lock screen and headphones still rely on that.
              if (!player.isPlaying) stopSpeech();
              void player.togglePlayPause();
            }}
            onBack={handleBack}
            trailing={askControls}
          />
        )}

        {/* Explanations of an episode the user added, still on the way */}
        <ImportBanner
          item={trackedImport}
          readyNotice={importReadyNotice}
          onTryAgain={handleImportTryAgain}
          onDismiss={handleImportBannerDismiss}
        />

        {/* Transcript, or the discussion in its place while the episode is paused */}
        <View ref={transcriptRef} collapsable={false} style={styles.transcript}>
          {discussion ? (
            <DiscussionPanel
              key={discussionSeq}
              discussion={discussion}
              onClose={() => closeDiscussion('button')}
              speech={speechEnabled ? speech : null}
              speechLocked={recorder.isRecording}
            />
          ) : (
            <TranscriptPanel
              segments={segments}
              explanations={explanations}
              currentTime={transcriptTime}
              transcriptWindow={transcriptWindow}
              // Explanations arriving for a transcript already on screen load in place.
              loading={dataLoading && segments.length === 0}
              onWordPress={handleWordPress}
              onWordHold={handleWordHold}
              onWordRelease={handleWordRelease}
            />
          )}
        </View>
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
        {peek && !discussion && (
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

      {/* The discussions in this episode; one tapped opens in the panel */}
      <QuestionHistoryModal
        visible={historyVisible}
        episodeId={episodeId ?? null}
        onClose={() => setHistoryVisible(false)}
        onOpenDiscussion={handleOpenDiscussion}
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
        options={explanationPickerMode === 'any' ? allLanguageCodes : explanationOptions}
        initial={explanationPickerMode === 'any' ? responseLanguage : targetLanguage}
        onConfirm={explanationPickerMode === 'any' ? handleAnotherLanguage : handleExplanationConfirm}
        onCancel={() => setExplanationPickerVisible(false)}
        extraOption={
          canAddExplanationLanguage && explanationPickerMode === 'episode'
            ? {
                label: t('imports.anotherLanguage'),
                onPress: () => setExplanationPickerMode('any'),
              }
            : undefined
        }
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
});
