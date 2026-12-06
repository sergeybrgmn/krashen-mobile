import {
  type AudioMetadata,
  type AudioStatus,
  setAudioModeAsync,
  useAudioPlayer as useExpoPlayer,
  useAudioPlayerStatus,
} from 'expo-audio';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';

import { MEDIA_USER_AGENT } from '@/constants/user-agent';

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];

/** Matches the cadence expo-av was polled at, so the progress bar moves as before. */
const STATUS_INTERVAL_MS = 250;

/** iOS: how often a stream that should be playing but isn't is checked for a silent failure. */
const FAILURE_POLL_MS = 3_000;
/** …and how many failed readings in a row count as broken. */
const FAILURE_POLL_READINGS = 2;

/**
 * Whether expo-audio's status says the stream broke. Its status has no error field, and the
 * platforms show a failure differently (read from expo-audio 1.1's native code):
 * - Android (Media3): a load error that outlasts ExoPlayer's retries, such as a 403 from an
 *   expired URL, sends the player to STATE_IDLE, which `onPlaybackStateChanged` reports as
 *   `playbackState: 'idle'`. A player built with a source is prepared at once, so nothing
 *   else brings it back to idle; this holds before the first load too.
 * - iOS (AVPlayer): a failed item makes `isLoaded` (item status `readyToPlay`) false for
 *   good. `playbackState` is the AVPlayer's own status, which says `failed` only for
 *   player-level errors. Before the first load `isLoaded` is false as well, so it only
 *   counts after that. Events come from the periodic time observer, which also fires when
 *   playback stops; an item that fails before it ever loads sends none at all.
 */
function reportsFailure(status: AudioStatus, loadedOnce: boolean): boolean {
  if (Platform.OS === 'android') return status.playbackState === 'idle';
  return loadedOnce && (status.playbackState === 'failed' || !status.isLoaded);
}

/** Paused by the listener (in the app, on the lock screen or headphones), as opposed to
 * buffering or failing, which expo-audio also reports as not playing. */
function reportsPause(status: AudioStatus): boolean {
  if (status.playing) return false;
  if (Platform.OS === 'android') return status.playbackState === 'ready';
  return status.timeControlStatus === 'paused' && status.isLoaded;
}

/**
 * Episode playback, on expo-audio.
 *
 * Migrated off expo-av (deprecated in SDK 54, removed in SDK 55), which is also
 * what broke Android recording. Keeping both halves of the audio stack on one
 * module means a single native audio session rather than two modules contending
 * for it. `shouldPlayInBackground` replaces expo-av's `staysActiveInBackground`
 * and, unlike it, applies on Android as well as iOS.
 *
 * Times are seconds throughout — expo-audio's native unit — where expo-av worked
 * in milliseconds.
 */
export function useAudioPlayer() {
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [lockScreen, setLockScreen] = useState<AudioMetadata | null>(null);
  const [speed, setSpeed] = useState(1);
  // Resume point for the current source, applied once it has loaded.
  const [startAt, setStartAt] = useState(0);
  const [ready, setReady] = useState(false);
  // The listener played or seeked since the source was loaded.
  const [engaged, setEngaged] = useState(false);
  // While a re-pin's new player loads, what to show instead of its pre-seek 0 and unknown
  // duration: where the listener was, and the previous copy's length.
  const [hold, setHold] = useState<{ position: number; duration: number } | null>(null);
  // The speed the listener chose; a re-pin's new player starts at 1x and gets it back.
  const speedRef = useRef(1);
  // Play once the start point is applied: a re-pin carries on playing in the new source. A
  // ref, read after the start seek, so that a pause meanwhile (Ask pauses before it
  // records) still wins.
  const playOnStartRef = useRef(false);

  // The source is a hook argument, not something we swap in later: expo-audio
  // rebuilds the underlying player whenever it changes (see `useReleasingSharedObject`
  // in ExpoAudio.js). Constructing with no source and calling `replace()` afterwards
  // leaves the player permanently unloaded.
  const source = useMemo(
    () =>
      audioUrl ? { uri: audioUrl, headers: { 'User-Agent': MEDIA_USER_AGENT } } : null,
    [audioUrl],
  );
  // keepAudioSessionActive (iOS): by default a pause schedules a session deactivation
  // 0.1 s later. Ask pauses and starts recording within that window, and deactivating
  // a session stops its running audio, so the recorder died ~0.2 s in while the UI kept
  // counting: the clip reached the server near-empty ("couldn't hear your question").
  // Ask's recorder switches the session to record mode itself, so nothing needs the pause to
  // release it.
  const player = useExpoPlayer(source, {
    updateInterval: STATUS_INTERVAL_MS,
    keepAudioSessionActive: true,
  });
  const status = useAudioPlayerStatus(player);
  // After a source swap the status hook keeps the previous player's last status until the
  // new player sends one; only a status from this player says anything about it.
  const ownStatus = status.id === player.id;

  // `doNotMix` is what makes iOS show the lock-screen controls: a session that mixes
  // with other apps (expo-audio's default) can play in the background but never
  // becomes the Now Playing app. Must match PLAYBACK_AUDIO_MODE in use-audio-recorder.
  useEffect(() => {
    void setAudioModeAsync({
      shouldPlayInBackground: true,
      playsInSilentMode: true,
      allowsRecording: false,
      interruptionMode: 'doNotMix',
    });
  }, []);

  // Lock-screen and notification controls. On Android this is also what starts
  // expo-audio's media-playback foreground service: `shouldPlayInBackground` alone
  // keeps the player going in the background but with no service behind it, so the
  // OS may throttle or stop playback once the screen locks. Re-applied each time the
  // player is rebuilt for a new source; releasing a player clears its controls natively.
  useEffect(() => {
    if (!source || !lockScreen) return;
    try {
      player.setActiveForLockScreen(true, lockScreen, {
        showSeekForward: true,
        showSeekBackward: true,
      });
    } catch {
      // Android 12+ refuses to start the foreground service from the background, which a
      // re-pin there can need (releasing the old player stopped it). Playback goes on.
    }
  }, [player, source, lockScreen]);

  // Jump to the resume point once the source has loaded — exactly once per load:
  // Android reports buffering (including the buffering this seek causes) as
  // `isLoaded: false`, so an effect cleanup can't be what guards the seek. The native
  // player must be loaded, and the status must agree once it is this player's own. After a
  // source swap the status hook keeps the previous player's last status, and iOS sends a new
  // player's first status only when it is ready, again with `isLoaded: true`: `isLoaded`
  // doesn't change, but the status `id` does, so the effect depends on it.
  const startAppliedFor = useRef<typeof source>(null);
  useEffect(() => {
    if (ready || !source || startAppliedFor.current === source) return;
    if (!player.isLoaded || (ownStatus && !status.isLoaded)) return;
    startAppliedFor.current = source;
    (async () => {
      if (startAt > 0) await player.seekTo(startAt);
      if (startAppliedFor.current !== source) return;
      // A re-pin's new player starts at 1x and paused; the listener's speed and playing
      // carry over. After `load` neither applies.
      if (speedRef.current !== 1) player.setPlaybackRate(speedRef.current);
      if (playOnStartRef.current) {
        playOnStartRef.current = false;
        try {
          player.play();
        } catch {
          // iOS throws if the audio session can't be activated; the listener can press play.
        }
      }
      setReady(true);
    })();
  }, [ready, source, status.isLoaded, status.id, ownStatus, player, startAt]);

  // Covers lock-screen and headphone play as well as the in-app button.
  useEffect(() => {
    if (status.playing) setEngaged(true);
  }, [status.playing]);

  // Whether the listener means it to be playing: set by playing, cleared by a pause, left
  // as it was while buffering or failing. A re-pin after a failure resumes only if so.
  const wantsPlayRef = useRef(false);
  useEffect(() => {
    if (!ownStatus) return;
    if (status.playing) wantsPlayRef.current = true;
    else if (reportsPause(status)) wantsPlayRef.current = false;
  }, [status, ownStatus]);

  // iOS: the source the failure poll below found broken.
  const [pollFailedFor, setPollFailedFor] = useState<typeof source>(null);
  const failed =
    !!source && ((ownStatus && reportsFailure(status, ready)) || pollFailedFor === source);

  // The duration last reported, for `hold` while a re-pin's new player loads.
  const lastDurationRef = useRef(0);
  useEffect(() => {
    if (ownStatus && status.duration > 0) lastDurationRef.current = status.duration;
  }, [ownStatus, status.duration]);

  const load = useCallback(
    async (url: string, metadata?: AudioMetadata, startPosition = 0) => {
      // Swapping the url rebuilds the player, which resets the rate to 1x.
      setSpeed(1);
      speedRef.current = 1;
      setAudioUrl(url);
      setLockScreen(metadata ?? null);
      setStartAt(startPosition);
      playOnStartRef.current = false;
      setHold(null);
      lastDurationRef.current = 0;
      wantsPlayRef.current = false;
      startAppliedFor.current = null;
      setPollFailedFor(null);
      setReady(false);
      setEngaged(false);
    },
    [],
  );

  /**
   * Plays `url` from `startPosition` in place of the current source: a re-pin, when the copy
   * the session pinned has expired or failed. Unlike `load`, keeps the speed, the lock-screen
   * metadata and `engaged`; plays once loaded if `play`. `engage` counts it as the listener's
   * seek. Returns false, changing nothing, when `url` is already the source: the player can
   * only be rebuilt by a new source.
   */
  const repin = useCallback(
    (url: string, startPosition: number, options: { play: boolean; engage?: boolean }) => {
      if (url === audioUrl) return false;
      setHold({ position: startPosition, duration: lastDurationRef.current });
      setAudioUrl(url);
      setStartAt(startPosition);
      playOnStartRef.current = options.play;
      wantsPlayRef.current = options.play;
      startAppliedFor.current = null;
      setReady(false);
      if (options.engage) setEngaged(true);
      return true;
    },
    [audioUrl],
  );

  const play = useCallback(async () => {
    player.play();
  }, [player]);

  const pause = useCallback(async () => {
    playOnStartRef.current = false;
    player.pause();
  }, [player]);

  const togglePlayPause = useCallback(async () => {
    if (status.playing) {
      playOnStartRef.current = false;
      player.pause();
    } else {
      player.play();
    }
  }, [player, status.playing]);

  const seek = useCallback(
    async (seconds: number) => {
      setEngaged(true);
      await player.seekTo(Math.max(0, seconds));
    },
    [player],
  );

  const skip = useCallback(
    async (delta: number) => {
      setEngaged(true);
      const target = Math.max(0, Math.min(status.currentTime + delta, status.duration));
      await player.seekTo(target);
    },
    [player, status.currentTime, status.duration],
  );

  /** Moves the playhead by `delta` seconds without counting as the listener's seek: the
   * correction once a copy's shift is known. Reads the native position, since the status
   * can lag a seek that just finished. */
  const correctBy = useCallback(
    async (delta: number) => {
      const now = player.currentTime;
      if (!Number.isFinite(now)) return;
      const end = player.duration > 0 ? player.duration : Infinity;
      await player.seekTo(Math.max(0, Math.min(now + delta, end)));
    },
    [player],
  );

  /** {@link reportsFailure} on the native player's status right now, for when no status
   * event came (an iOS item can fail while paused without one). */
  const isFailedNow = useCallback(() => {
    if (!source) return false;
    try {
      return reportsFailure(player.currentStatus, ready);
    } catch {
      return false;
    }
  }, [player, source, ready]);

  // iOS reports nothing when an item fails after it loaded: if it was stalled at the time
  // (buffering, then the request for more is refused), the status keeps saying it waits and the
  // audio just stops. So while the listener wants it playing and it isn't, ask the native
  // player. A healthy item stays `readyToPlay` through stalls and seeks (expo-audio's
  // `isLoaded` is the item status, which only ever leaves `readyToPlay` for `failed`), so a
  // failed reading means a failed item; two in a row are required all the same.
  const pollForFailure =
    Platform.OS === 'ios' &&
    !!source &&
    ready &&
    ownStatus &&
    !status.playing &&
    !reportsPause(status) &&
    !failed;
  useEffect(() => {
    if (!pollForFailure) return;
    let failedReadings = 0;
    const timer = setInterval(() => {
      if (!wantsPlayRef.current || !isFailedNow()) {
        failedReadings = 0;
        return;
      }
      failedReadings += 1;
      if (failedReadings >= FAILURE_POLL_READINGS) setPollFailedFor(source);
    }, FAILURE_POLL_MS);
    return () => clearInterval(timer);
  }, [pollForFailure, isFailedNow, source]);

  const wantsPlay = useCallback(() => wantsPlayRef.current, []);

  const changeSpeed = useCallback(
    async (newSpeed: number) => {
      setSpeed(newSpeed);
      speedRef.current = newSpeed;
      player.setPlaybackRate(newSpeed);
    },
    [player],
  );

  const holding = !ready && hold !== null;

  return {
    isPlaying: status.playing,
    isLoaded: status.isLoaded,
    position: holding ? hold.position : status.currentTime,
    duration: holding ? hold.duration : status.duration,
    // expo-audio reports only `isBuffering` (a boolean), with no playable-duration
    // equivalent to expo-av's `playableDurationMillis`, so the progress bar's grey
    // buffered track has no data to draw. Kept in the API so callers are unchanged.
    buffered: 0,
    /** True once the loaded episode sits at its start (resume) position. Before
     * that, `position` is the pre-seek 0 and must not be saved as progress. */
    ready,
    /** The listener played or seeked since load — opening an episode and leaving isn't progress. */
    engaged,
    /** The stream broke (see {@link reportsFailure}; on iOS also the failure poll). */
    failed,
    speed,
    audioUrl,
    speedOptions: SPEED_OPTIONS,
    load,
    repin,
    play,
    pause,
    togglePlayPause,
    seek,
    skip,
    correctBy,
    isFailedNow,
    wantsPlay,
    changeSpeed,
  };
}

export type AudioPlayer = ReturnType<typeof useAudioPlayer>;
