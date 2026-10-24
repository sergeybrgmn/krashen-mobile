import {
  RecordingOptions,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder as useExpoRecorder,
} from 'expo-audio';
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * AAC in .m4a container — compatible with OpenAI Whisper API.
 *
 * Built on expo-audio because expo-av is deprecated in SDK 54 and removed in 55,
 * and because `allowsRecording` configures the capture session on Android, where
 * expo-av only offered the iOS-only `allowsRecordingIOS`.
 *
 * Note: switching libraries did NOT by itself fix Android recording silence —
 * both produced full-length files with no audio in them.
 */
const RECORDING_OPTIONS: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  // Mono at 44.1 kHz (our previous setting) produced full-length files of pure
  // silence on Android. Android's MediaRecorder is picky about rate/channel
  // combinations, so stay on the preset expo-audio actually ships and tests.
  // Whisper accepts stereo, and bitRate is unchanged so the upload size is too.
};

/**
 * Session for normal playback: capture off, background playback on, not mixable
 * (iOS shows lock-screen controls only for a non-mixable session; see use-audio-player).
 */
const PLAYBACK_AUDIO_MODE = {
  allowsRecording: false,
  playsInSilentMode: true,
  shouldPlayInBackground: true,
  interruptionMode: 'doNotMix',
} as const;

/** Session while capturing. Unlike expo-av's iOS-only flag, this reaches Android. */
const RECORDING_AUDIO_MODE = {
  allowsRecording: true,
  playsInSilentMode: true,
} as const;

const TICK_INTERVAL_MS = 250;
// Consecutive ticks the native recorder may read as stopped while we are recording
// before we call it interrupted (half a second): tolerant of a momentary blip.
const INTERRUPTED_TICKS = 2;

interface Options {
  maxDurationMs?: number;
  onLimitReached?: (uri: string | null) => void;
  /** The system stopped the recorder mid-question; the clip was discarded, not sent. */
  onInterrupted?: () => void;
}

export function useAudioRecorder(options: Options = {}) {
  const { maxDurationMs, onLimitReached, onInterrupted } = options;

  const recorder = useExpoRecorder(RECORDING_OPTIONS);
  /** True from a successful `record()` until `stop`/`cancel`, paused or not. */
  const activeRef = useRef(false);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const maxMsRef = useRef<number | undefined>(maxDurationMs);
  const onLimitRef = useRef<Options['onLimitReached']>(onLimitReached);
  const onInterruptedRef = useRef<Options['onInterrupted']>(onInterrupted);

  const [isRecording, setIsRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    maxMsRef.current = maxDurationMs;
    onLimitRef.current = onLimitReached;
    onInterruptedRef.current = onInterrupted;
  }, [maxDurationMs, onLimitReached, onInterrupted]);

  const clearTick = () => {
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
  };

  const stop = useCallback(async (): Promise<string | null> => {
    clearTick();
    // Our own flag, not `recorder.isRecording`: iOS pauses the recorder during an
    // audio interruption (a call, Siri), which reads as not-recording. Gating on it
    // skipped the stop, left the UI stuck in its recording state, and left the
    // session in record mode — where iOS routes playback to the earpiece.
    if (!activeRef.current) return null;
    activeRef.current = false;
    setIsRecording(false);
    let uri: string | null = null;
    try {
      await recorder.stop();
      // `uri` is only populated once the recorder has finished writing.
      uri = recorder.uri;
    } catch {
      // Fall through: the session must go back to playback mode regardless.
    }
    await setAudioModeAsync(PLAYBACK_AUDIO_MODE);
    return uri;
  }, [recorder]);

  const cancel = useCallback(async () => {
    clearTick();
    setIsRecording(false);
    const wasActive = activeRef.current;
    activeRef.current = false;
    try {
      if (wasActive) await recorder.stop();
    } catch {
      // The clip is being discarded either way.
    }
    await setAudioModeAsync(PLAYBACK_AUDIO_MODE);
  }, [recorder]);

  const start = useCallback(async () => {
    const { granted } = await requestRecordingPermissionsAsync();
    if (!granted) {
      throw new Error('Microphone permission denied');
    }

    await setAudioModeAsync(RECORDING_AUDIO_MODE);
    try {
      await recorder.prepareToRecordAsync();
      recorder.record();
    } catch (e) {
      await setAudioModeAsync(PLAYBACK_AUDIO_MODE);
      throw e;
    }
    activeRef.current = true;

    setIsRecording(true);
    setElapsedMs(0);

    const startedAt = Date.now();
    let stoppedTicks = 0;
    tickRef.current = setInterval(() => {
      // iOS can stop the recorder under us — the session deactivated, a call, Siri —
      // while this timer keeps counting. Sending that clip would only get "couldn't hear
      // your question" back, so discard it and say what happened instead.
      stoppedTicks = recorder.isRecording ? 0 : stoppedTicks + 1;
      if (stoppedTicks >= INTERRUPTED_TICKS) {
        clearTick();
        void (async () => {
          await cancel();
          onInterruptedRef.current?.();
        })();
        return;
      }
      const elapsed = Date.now() - startedAt;
      setElapsedMs(elapsed);
      const limit = maxMsRef.current;
      if (limit && elapsed >= limit) {
        clearTick();
        void (async () => {
          const uri = await stop();
          onLimitRef.current?.(uri);
        })();
      }
    }, TICK_INTERVAL_MS);
  }, [recorder, stop, cancel]);


  return { isRecording, elapsedMs, start, stop, cancel };
}
