import { type AudioPlayer, type AudioStatus, createAudioPlayer } from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';

import { useAuthToken } from '@/hooks/use-auth-token';
import { useMe } from '@/hooks/use-me';
import { usePaywall } from '@/hooks/use-paywall';
import { posthog } from '@/services/analytics';
import { apiBase, checkRoute } from '@/services/api-route';
import { purchasesAvailable } from '@/services/purchases';

export type SpeechPhase = 'idle' | 'loading' | 'playing';
/** Which control started a play: the Listen button in the panel's strip, or a turn's icon. */
export type SpeechSource = 'strip' | 'turn';
type SpeechPath = 'stream' | 'download';
/** `token`: no auth token to send, so nothing was requested. */
type FailReason = 'player' | 'download' | 'timeout' | 'token';

/** Status events come this often while playing, and the status is polled at the same pace. */
const STATUS_INTERVAL_MS = 100;
/** No audio this long after the tap is a failure. */
const START_TIMEOUT_MS = 10_000;
/** How long the failure note stays under the strip. */
const FAILED_NOTE_MS = 4_000;

/**
 * How an answer's speech reaches the player on this platform. `stream` gives the player the
 * speech URL, and audio starts on the first bytes while the server is still generating.
 * `download` fetches the whole file first, then plays it from disk. The playback test chose
 * `stream` on both (`code_tasks/tts_stream_playback_spike.md`). Switching a platform is a
 * change to its line here.
 */
function speechPath(): SpeechPath {
  return Platform.select<SpeechPath>({
    ios: 'stream',
    android: 'stream',
    default: 'stream',
  });
}

interface Play {
  id: string;
  source: SpeechSource;
  path: SpeechPath;
  /** When the spinner appeared: the tap, or the end of the paywall after a purchase. */
  startedAt: number;
  player: AudioPlayer | null;
  subscription: { remove: () => void } | null;
  poll: ReturnType<typeof setInterval> | null;
  timeout: ReturnType<typeof setTimeout> | null;
  /** From `startedAt` to the first status with `playing` and `currentTime > 0`. */
  startMs: number | null;
  /** Android: ExoPlayer has been buffering or ready. `idle` after that is how it reports an error. */
  seenActive: boolean;
  ended: boolean;
}

type Outcome =
  | { kind: 'finished' | 'stopped' }
  | { kind: 'failed'; reason: FailReason; httpStatus?: number };

/**
 * Detaches the player and frees it. Only `release()` stops a player: in expo-audio 1.1.1
 * `remove()` takes it out of the module's own list (the iOS registry, Android's players
 * map) but leaves it playing until the JS object is garbage collected. Both are called, so
 * the module never holds a released player.
 *
 * On iOS `release()` pauses the AVPlayer directly, not through the module's `pause()`, so it
 * never schedules the session deactivation that `pause()` does (see `keepAudioSessionActive`
 * below). On Android it releases ExoPlayer.
 */
function releasePlayer(play: Play) {
  if (play.poll !== null) clearInterval(play.poll);
  if (play.timeout !== null) clearTimeout(play.timeout);
  play.poll = null;
  play.timeout = null;
  play.subscription?.remove();
  play.subscription = null;
  const player = play.player;
  play.player = null;
  if (!player) return;
  try {
    player.remove();
  } catch {
    // Already gone from the module's list.
  }
  try {
    player.release();
  } catch {
    // Already released.
  }
}

let partSeq = 0;

/**
 * Path B: `<cache>/speech/<id>.mp3`, downloaded with the auth header unless it is already
 * there. The download goes to a temporary name and is moved into place once whole: Android
 * writes straight to the destination, so a dropped connection would leave a partial file
 * that the next tap played as if it were the answer.
 */
async function downloadSpeech(
  questionId: string,
  url: string,
  headers: Record<string, string>,
): Promise<string> {
  const dir = new Directory(Paths.cache, 'speech');
  dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, `${questionId}.mp3`);
  if (file.exists) return file.uri;
  const part = new File(dir, `${questionId}.${Date.now()}-${++partSeq}.part`);
  try {
    await File.downloadFileAsync(url, part, { headers, idempotent: true });
    // Another download of the same answer may have finished first.
    if (file.exists) part.delete();
    else part.move(file);
  } catch (e) {
    try {
      if (part.exists) part.delete();
    } catch {
      // Cache cleanup only.
    }
    throw e;
  }
  return file.uri;
}

function speechUrl(base: string, questionId: string): string {
  return `${base}/api/questions/${questionId}/speech`;
}

/**
 * {@link downloadSpeech} from the current API route. A failure without an HTTP status means no
 * server answered, perhaps because of a block: if a check then moves the route, and the play is
 * still `wanted`, once more from there before giving up.
 */
async function downloadSpeechOnRoute(
  questionId: string,
  headers: Record<string, string>,
  wanted: () => boolean,
): Promise<string> {
  const base = apiBase();
  try {
    return await downloadSpeech(questionId, speechUrl(base, questionId), headers);
  } catch (e) {
    if (httpStatusOf(e) !== undefined || !wanted()) throw e;
    await checkRoute('speech_failed');
    const next = apiBase();
    if (next === base || !wanted()) throw e;
    return downloadSpeech(questionId, speechUrl(next, questionId), headers);
  }
}

/** expo-file-system puts the status in the message: "response has status 403" on iOS,
 * "response has status: 403" on Android. */
function httpStatusOf(e: unknown): number | undefined {
  const match = /status:? (\d{3})/.exec(e instanceof Error ? e.message : String(e));
  return match ? Number(match[1]) : undefined;
}

/**
 * Reads a saved answer aloud, one at a time, on demand only. The player screen owns one and
 * passes it to the discussion panel.
 *
 * `toggle(id)` stops `id` if it is the one playing or loading. Otherwise it stops whatever
 * plays, then plays `id`: for a free user only after the paywall ends in a purchase. Each
 * play gets a fresh token and a new player, and `GET /api/questions/{id}/speech` serves it
 * (`code_tasks/discussions_and_listen.md`, contract section 5).
 *
 * A failure (the player's, the download's, or no audio within 10 s) shows a note for 4 s
 * and refreshes `/api/me`: the player can't say why a request was refused, and a 403 from a
 * stale plan, a 410 or a 503 all look the same, so the controls are brought in line with
 * the server instead.
 *
 * The episode's speed doesn't apply: a new player plays at 1x. The audio mode stays the one
 * the episode player set, and this player never takes the lock screen, which keeps showing
 * the episode.
 */
export function useAnswerSpeech(episodeId: string | null) {
  const { me, refetch: refetchMe } = useMe();
  const presentPaywall = usePaywall();
  const getToken = useAuthToken();

  const [activeId, setActiveId] = useState<string | null>(null);
  const [phase, setPhase] = useState<SpeechPhase>('idle');
  const [failed, setFailed] = useState(false);

  const activeRef = useRef<Play | null>(null);
  // Bumped by every stop, so a tap still waiting on the paywall doesn't play after it.
  const attemptRef = useRef(0);
  const failedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const episodeIdRef = useRef(episodeId);
  useEffect(() => {
    episodeIdRef.current = episodeId;
  }, [episodeId]);

  const hideFailed = useCallback(() => {
    if (failedTimerRef.current !== null) clearTimeout(failedTimerRef.current);
    failedTimerRef.current = null;
    setFailed(false);
  }, []);

  const showFailed = useCallback(() => {
    if (failedTimerRef.current !== null) clearTimeout(failedTimerRef.current);
    setFailed(true);
    failedTimerRef.current = setTimeout(() => {
      failedTimerRef.current = null;
      setFailed(false);
    }, FAILED_NOTE_MS);
  }, []);

  const end = useCallback(
    (play: Play, outcome: Outcome) => {
      if (play.ended) return;
      play.ended = true;
      releasePlayer(play);
      if (activeRef.current === play) {
        activeRef.current = null;
        setActiveId(null);
        setPhase('idle');
      }
      const episode = episodeIdRef.current;
      if (outcome.kind === 'failed') {
        posthog?.capture('answer_speech_failed', {
          episode_id: episode,
          path: play.path,
          reason: outcome.reason,
          ...(outcome.httpStatus ? { http_status: outcome.httpStatus } : {}),
        });
        showFailed();
        void refetchMe();
      } else if (play.startMs !== null) {
        // Only plays that were heard; one stopped while loading wasn't played.
        posthog?.capture('answer_speech_played', {
          episode_id: episode,
          source: play.source,
          path: play.path,
          start_ms: play.startMs,
          completed: outcome.kind === 'finished',
        });
      }
    },
    [refetchMe, showFailed],
  );

  // From the status event and the poll alike: iOS reports the end only in the event, and
  // Android keeps it only in the polled status. expo-audio has no error event: iOS reports a
  // failed player as playbackState "failed", and Android's ExoPlayer drops back to "idle".
  // Anything they miss (an iOS request refused before any audio) ends as the timeout.
  const onStatus = useCallback(
    (play: Play, status: AudioStatus) => {
      if (play.ended) return;
      if (status.didJustFinish) {
        end(play, { kind: 'finished' });
        return;
      }
      if (status.playbackState === 'failed') {
        end(play, { kind: 'failed', reason: 'player' });
        return;
      }
      if (Platform.OS === 'android') {
        if (status.playbackState === 'buffering' || status.playbackState === 'ready') {
          play.seenActive = true;
        } else if (status.playbackState === 'idle' && play.seenActive) {
          end(play, { kind: 'failed', reason: 'player' });
          return;
        }
      }
      // A streamed play on iOS has no duration, and its currentTime can be NaN; NaN > 0 is false.
      if (play.startMs === null && status.playing && status.currentTime > 0) {
        play.startMs = Date.now() - play.startedAt;
        if (play.timeout !== null) clearTimeout(play.timeout);
        play.timeout = null;
        if (activeRef.current === play) setPhase('playing');
      }
    },
    [end],
  );

  const stopActive = useCallback(() => {
    attemptRef.current += 1;
    const play = activeRef.current;
    if (play) end(play, { kind: 'stopped' });
  }, [end]);

  /** Shows the spinner for `questionId` and starts the 10 s clock. */
  const begin = useCallback(
    (questionId: string, source: SpeechSource): Play => {
      const play: Play = {
        id: questionId,
        source,
        path: speechPath(),
        startedAt: Date.now(),
        player: null,
        subscription: null,
        poll: null,
        timeout: null,
        startMs: null,
        seenActive: false,
        ended: false,
      };
      activeRef.current = play;
      hideFailed();
      setActiveId(questionId);
      setPhase('loading');
      play.timeout = setTimeout(
        () => end(play, { kind: 'failed', reason: 'timeout' }),
        START_TIMEOUT_MS,
      );
      return play;
    },
    [end, hideFailed],
  );

  const toggle = useCallback(
    async (questionId: string, source: SpeechSource) => {
      if (activeRef.current?.id === questionId) {
        stopActive();
        return;
      }
      stopActive();
      const attempt = attemptRef.current;

      const subscribed = me?.is_subscribed === true;
      if (!subscribed) {
        const purchased = await presentPaywall();
        // False where no paywall could be shown (Android, for now): the alert said why.
        posthog?.capture('speech_paywall_shown', {
          episode_id: episodeIdRef.current,
          purchased,
          paywall_available: purchasesAvailable,
        });
        // Stopped meanwhile (the panel closed, or the screen was left): nothing plays.
        if (!purchased || attempt !== attemptRef.current) return;
      }

      const play = begin(questionId, source);
      // Every await below can end with this play stopped or replaced; it then goes no further.
      const isCurrent = () => activeRef.current === play && !play.ended;

      if (!subscribed) {
        await refetchMe();
        if (!isCurrent()) return;
      }

      let token: string | null = null;
      try {
        token = await getToken();
      } catch {
        token = null;
      }
      if (!isCurrent()) return;
      if (!token) {
        end(play, { kind: 'failed', reason: 'token' });
        return;
      }

      // The header goes on every request the player makes: AVPlayer sends a `Range: bytes=0-1`
      // probe before the real request, and both need it.
      const url = speechUrl(apiBase(), questionId);
      const headers = { Authorization: `Bearer ${token}` };
      let audioSource: { uri: string; headers?: Record<string, string> } = { uri: url, headers };
      if (play.path === 'download') {
        try {
          audioSource = { uri: await downloadSpeechOnRoute(questionId, headers, isCurrent) };
        } catch (e) {
          if (isCurrent()) end(play, { kind: 'failed', reason: 'download', httpStatus: httpStatusOf(e) });
          return;
        }
        if (!isCurrent()) return;
      }

      try {
        // A new player per play, with its source at construction: a player built empty and
        // given a source later stays unloaded (see use-audio-player).
        //
        // keepAudioSessionActive (iOS): without it, expo-audio deactivates the session 0.1 s
        // after `pause()` and after a play reaches its end, unless another player is playing.
        // The episode is always paused while speech plays, so the end of an answer would take
        // the session down. That once killed the question recorder about 0.2 s in (see
        // use-audio-player), and it would also tell another app that this one interrupted
        // to resume. Stopping goes through `release()`, which never deactivates; the end
        // of a play is the case this covers.
        const player = createAudioPlayer(audioSource, {
          updateInterval: STATUS_INTERVAL_MS,
          keepAudioSessionActive: true,
        });
        play.player = player;
        play.subscription = player.addListener('playbackStatusUpdate', (status) =>
          onStatus(play, status),
        );
        play.poll = setInterval(() => {
          const current = play.player;
          if (play.ended || !current) return;
          let status: AudioStatus;
          try {
            status = current.currentStatus;
          } catch {
            end(play, { kind: 'failed', reason: 'player' });
            return;
          }
          onStatus(play, status);
        }, STATUS_INTERVAL_MS);
        player.play();
      } catch {
        end(play, { kind: 'failed', reason: 'player' });
      }
    },
    [me?.is_subscribed, presentPaywall, refetchMe, getToken, begin, end, onStatus, stopActive],
  );

  /** Stops and releases whatever plays or loads, and clears the failure note. */
  const stop = useCallback(() => {
    stopActive();
    hideFailed();
  }, [stopActive, hideFailed]);

  // Leaving the screen ends any play.
  useEffect(
    () => () => {
      stopActive();
      if (failedTimerRef.current !== null) clearTimeout(failedTimerRef.current);
      failedTimerRef.current = null;
    },
    [stopActive],
  );

  return useMemo(
    () => ({ activeId, phase, failed, toggle, stop }),
    [activeId, phase, failed, toggle, stop],
  );
}

export type AnswerSpeech = ReturnType<typeof useAnswerSpeech>;
