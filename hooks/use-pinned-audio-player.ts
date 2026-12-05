import type { AudioMetadata } from 'expo-audio';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { useAudioPlayer } from '@/hooks/use-audio-player';
import { useAuthToken } from '@/hooks/use-auth-token';
import { posthog } from '@/services/analytics';
import {
  type ResolvedAudio,
  fetchAudioSync,
  resolveAudioUrl,
  urlHost,
} from '@/services/audio-sync';
import { type ShiftStep, toListenerTime, toTranscriptTime } from '@/services/transcript-time';

/** A pinned copy's final URL carries a time token (Megaphone's `timetoken`) and stops working
 * after a while; the backend task is measuring how long. Past this age the pin is renewed
 * before the player has to open a new connection to it. */
export const PIN_MAX_AGE_MS = 60 * 60 * 1000;

/** A smaller correction isn't worth a seek: transcript segment starts are only good to about a
 * second. */
const CORRECTION_MIN_S = 2;

/** A pinned copy that hasn't loaded by then is given up for the episode URL. It catches what
 * iOS never reports: an item that fails before it first loads sends no status. Generous, so
 * that a slow network isn't taken for a broken copy. */
const PIN_LOAD_TIMEOUT_MS = 20_000;

interface Pin {
  /** New for every pin and every episode, so a late answer for an earlier one is ignored. */
  key: number;
  episodeId: string | null;
  /** The episode's own URL (`episode.audio_url`). */
  originalUrl: string;
  /** What the player plays: the pinned copy's final URL, or the episode URL without a pin. */
  url: string;
  /** The resolve that pinned it; null when resolving failed and there is no pin. */
  resolved: ResolvedAudio | null;
  /** Date.now() when pinned. */
  pinnedAt: number;
}

type PinnedCopy = Pin & { resolved: ResolvedAudio };

/** The resolve worked: the server can be asked about this copy. */
function isPinned(pin: Pin | null): pin is PinnedCopy {
  return !!pin?.resolved;
}

/** Only a pin to another URL than the episode's can expire, so only then is there anything to
 * re-pin or fall back from. A host that doesn't redirect plays exactly what it did before. */
function expirable(pin: Pin | null): pin is PinnedCopy {
  return isPinned(pin) && pin.url !== pin.originalUrl;
}

/** Where a session (or a re-pin) started, to check once the copy's steps are known. */
interface Anchor {
  key: number;
  /** The transcript time the start was meant to be. */
  transcriptTime: number;
  /** Where it actually started, in listener time, before the steps were known. */
  listenerStart: number;
  /** {@link seekSeq} then: a seek since cancels the correction. */
  seekSeq: number;
}

/** A re-pin waiting for its resolve. What the listener does meanwhile lands here. */
interface PendingRepin {
  /** Where to continue, in the current copy's listener time; null for where it is. */
  at: number | null;
  play: boolean;
  engage: boolean;
}

type RepinTrigger = 'play' | 'seek' | 'foreground' | 'failure';

interface ResolveOutcome {
  resolved: ResolvedAudio | null;
  reason: string | null;
  ms: number;
}

/** The step with the largest shift, signed; 0 without steps. */
function largestShift(steps: ShiftStep[]): number {
  let largest = 0;
  for (const step of steps) if (Math.abs(step.shift) > Math.abs(largest)) largest = step.shift;
  return largest;
}

/**
 * {@link useAudioPlayer} that pins one copy of the episode per listening session and knows
 * how that copy lines up with the transcript (`steps`, for services/transcript-time.ts).
 * Background: services/audio-sync.ts.
 *
 * - `load` resolves the episode URL first (at most 3 s) and plays the final URL, or the
 *   episode URL if resolving failed. With a pin it then asks the server for the copy's steps
 *   without waiting; until they arrive (and whenever there are none) `steps` is `[]`.
 * - A pin older than {@link PIN_MAX_AGE_MS} is renewed when the listener presses play, seeks,
 *   or comes back to the app while paused; a pin whose stream fails is renewed once. Never
 *   while it plays normally: an open connection keeps working.
 * - Anything that goes wrong ends on the episode URL with no steps: how the app behaved
 *   before.
 */
export function usePinnedAudioPlayer(episodeId: string | null) {
  const inner = useAudioPlayer();
  const getToken = useAuthToken();
  const [steps, setSteps] = useState<ShiftStep[]>([]);
  // Bumped when a correction is due, so the effect that applies it runs.
  const [correctionSeq, setCorrectionSeq] = useState(0);

  // Async work reads the latest values, not the ones it closed over: after a source swap an
  // older `inner` would drive the released player.
  const latest = useRef({ inner, episodeId });
  latest.current = { inner, episodeId };

  const pinRef = useRef<Pin | null>(null);
  const keyRef = useRef(0);
  // Bumped by every `load`: work started for an earlier one is dropped.
  const sessionRef = useRef(0);
  const stepsRef = useRef<ShiftStep[]>([]);
  // Whether `stepsRef` was measured (`aligned`) for the pin with this key.
  const measuredRef = useRef<{ key: number; aligned: boolean } | null>(null);
  const anchorRef = useRef<Anchor | null>(null);
  const correctionRef = useRef<{ key: number; delta: number; seekSeq: number } | null>(null);
  // Bumped by every seek of the listener's.
  const seekSeq = useRef(0);
  const pendingRef = useRef<PendingRepin | null>(null);
  const inflightRef = useRef<{ url: string; promise: Promise<ResolveOutcome> } | null>(null);
  // The pin whose source reached its start point.
  const loadedKeyRef = useRef<number | null>(null);
  // The last re-pin was for a failure, and whether the copy it got has played since.
  const reactiveRef = useRef({ last: false, playedSince: false });
  const lastGoodPositionRef = useRef(0);
  // What the current source was started with, for while it hasn't reached that point.
  const intendedRef = useRef({ start: 0, play: false });
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const applySteps = useCallback((next: ShiftStep[]) => {
    const prev = stepsRef.current;
    stepsRef.current = next;
    if (prev.length > 0 || next.length > 0) setSteps(next);
  }, []);

  /** Once the steps for `key` are known: if the session started before them and the listener
   * hasn't seeked since, how far off the start was. Only a measured copy moves the listener;
   * without a measurement playback stays where it would have been before. */
  const checkAnchor = useCallback((key: number) => {
    const anchor = anchorRef.current;
    if (!anchor || anchor.key !== key) return;
    anchorRef.current = null;
    if (measuredRef.current?.key !== key || !measuredRef.current.aligned) return;
    if (anchor.seekSeq !== seekSeq.current) return;
    const delta = toListenerTime(anchor.transcriptTime, stepsRef.current) - anchor.listenerStart;
    if (Math.abs(delta) <= CORRECTION_MIN_S) return;
    correctionRef.current = { key, delta, seekSeq: anchor.seekSeq };
    setCorrectionSeq((n) => n + 1);
  }, []);

  /** Asks for the pinned copy's steps, without holding anything up. */
  const startSync = useCallback(
    (pin: PinnedCopy, repin: boolean) => {
      const episode = pin.episodeId;
      if (!episode) return;
      const startedAt = Date.now();
      void (async () => {
        let token: string | null = null;
        try {
          token = await getToken();
        } catch {
          // The demo endpoint answers 404 for anything it doesn't serve: no shift.
        }
        const result = await fetchAudioSync(
          token,
          episode,
          pin.resolved.url,
          pin.resolved.byteLength,
        );
        posthog?.capture('audio_sync', {
          episode_id: episode,
          status: result.status,
          steps: result.steps.length,
          max_shift_s: largestShift(result.steps),
          ms: Date.now() - startedAt,
          repin,
        });
        // A late answer for an earlier pin or episode changes nothing.
        if (!aliveRef.current || pinRef.current?.key !== pin.key) return;
        measuredRef.current = { key: pin.key, aligned: result.status === 'aligned' };
        applySteps(result.steps);
        checkAnchor(pin.key);
      })();
    },
    [getToken, applySteps, checkAnchor],
  );

  /** One resolve per URL at a time: a second caller shares the one in flight rather than
   * walking the redirect chain again. Never rejects. */
  const resolveOnce = useCallback((url: string): Promise<ResolveOutcome> => {
    const inflight = inflightRef.current;
    if (inflight?.url === url) return inflight.promise;
    const startedAt = Date.now();
    let reason: string | null = null;
    const promise = resolveAudioUrl(url, (r) => {
      reason = r;
    }).then((resolved) => ({ resolved, reason, ms: Date.now() - startedAt }));
    inflightRef.current = { url, promise };
    void promise.then(() => {
      if (inflightRef.current?.promise === promise) inflightRef.current = null;
    });
    return promise;
  }, []);

  const capturePinned = useCallback(
    (pin: Pin, outcome: ResolveOutcome, trigger: RepinTrigger | null) => {
      posthog?.capture('audio_pinned', {
        episode_id: pin.episodeId,
        redirected: outcome.resolved?.redirected ?? false,
        host: outcome.resolved ? urlHost(outcome.resolved.url) : null,
        ms: outcome.ms,
        ok: outcome.resolved !== null,
        repin: trigger !== null,
        ...(trigger ? { trigger } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      });
    },
    [],
  );

  /** Where the listener is in the current copy, for carrying it to another one. */
  const carryPosition = useCallback((): number => {
    const { inner: player } = latest.current;
    if (!player.ready) return intendedRef.current.start;
    if (player.failed || !Number.isFinite(player.position)) return lastGoodPositionRef.current;
    return player.position;
  }, []);

  /** Gives up the pin: the episode URL from `transcriptTime`, with no steps. */
  const fallBack = useCallback(
    (transcriptTime: number, play: boolean, engage: boolean) => {
      const pin = pinRef.current;
      if (!expirable(pin)) return;
      const next: Pin = { ...pin, key: ++keyRef.current, url: pin.originalUrl, resolved: null };
      pinRef.current = next;
      measuredRef.current = null;
      anchorRef.current = null;
      correctionRef.current = null;
      applySteps([]);
      loadedKeyRef.current = null;
      intendedRef.current = { start: transcriptTime, play };
      latest.current.inner.repin(pin.originalUrl, transcriptTime, { play, engage });
    },
    [applySteps],
  );

  /**
   * Renews the pin: resolves the episode URL again and swaps the player to the new copy,
   * carrying the listener's place as transcript time. The old steps stand in until the new
   * copy's arrive; then one correction follows if the listener hasn't seeked. A failed
   * resolve falls back to the episode URL.
   */
  const repinNow = useCallback(
    async (trigger: RepinTrigger, request: PendingRepin) => {
      const pin = pinRef.current;
      if (!expirable(pin) || pendingRef.current) return;
      const session = sessionRef.current;
      const pending: PendingRepin = { ...request };
      pendingRef.current = pending;
      const outcome = await resolveOnce(pin.originalUrl);
      if (pendingRef.current === pending) pendingRef.current = null;
      // A newer load, or a fallback meanwhile, has replaced what this re-pin was for.
      if (!aliveRef.current || session !== sessionRef.current || pinRef.current !== pin) return;
      capturePinned(pin, outcome, trigger);

      const player = latest.current.inner;
      const oldSteps = stepsRef.current;
      const transcriptTime = toTranscriptTime(pending.at ?? carryPosition(), oldSteps);
      if (!outcome.resolved) {
        fallBack(transcriptTime, pending.play, pending.engage);
        return;
      }
      if (outcome.resolved.url === pin.url) {
        // The same copy, still served: nothing to rebuild. A player that failed on it can't
        // be revived by a seek, though: only a new source rebuilds it.
        if (trigger === 'failure' || player.failed) {
          fallBack(transcriptTime, pending.play, pending.engage);
          return;
        }
        pinRef.current = { ...pin, pinnedAt: Date.now() };
        if (pending.at !== null) await player.seek(pending.at);
        if (pending.play) await player.play();
        return;
      }
      const next: PinnedCopy = {
        ...pin,
        key: ++keyRef.current,
        url: outcome.resolved.url,
        resolved: outcome.resolved,
        pinnedAt: Date.now(),
      };
      const start = toListenerTime(transcriptTime, oldSteps);
      pinRef.current = next;
      loadedKeyRef.current = null;
      reactiveRef.current = { last: trigger === 'failure', playedSince: false };
      intendedRef.current = { start, play: pending.play };
      anchorRef.current = {
        key: next.key,
        transcriptTime,
        listenerStart: start,
        seekSeq: seekSeq.current,
      };
      player.repin(next.url, start, { play: pending.play, engage: pending.engage });
      startSync(next, true);
    },
    [resolveOnce, capturePinned, carryPosition, fallBack, startSync],
  );

  const pinExpired = useCallback(() => {
    const pin = pinRef.current;
    return expirable(pin) && Date.now() - pin.pinnedAt > PIN_MAX_AGE_MS;
  }, []);

  /** The pinned copy stopped working: renew it once, or give it up for the episode URL if it
   * never loaded or the renewed copy failed before it played. */
  const handleFailure = useCallback(
    (cause: 'status' | 'play' | 'load_timeout', play?: boolean) => {
      const pin = pinRef.current;
      if (!expirable(pin) || pendingRef.current) return;
      const player = latest.current.inner;
      const wantsPlay = play ?? (player.ready ? player.wantsPlay() : intendedRef.current.play);
      const loaded = loadedKeyRef.current === pin.key;
      const giveUp = !loaded || (reactiveRef.current.last && !reactiveRef.current.playedSince);
      posthog?.capture('audio_pin_failed', {
        episode_id: pin.episodeId,
        cause,
        stage: loaded ? 'playback' : 'load',
        host: urlHost(pin.url),
        age_s: Math.round((Date.now() - pin.pinnedAt) / 1000),
        action: giveUp ? 'fallback' : 'repin',
      });
      if (giveUp) {
        fallBack(toTranscriptTime(carryPosition(), stepsRef.current), wantsPlay, false);
      } else {
        void repinNow('failure', { at: null, play: wantsPlay, engage: false });
      }
    },
    [fallBack, carryPosition, repinNow],
  );

  const load = useCallback(
    async (
      originalUrl: string,
      metadata?: AudioMetadata,
      startPosition = 0,
      transcriptStart: number | null = null,
    ) => {
      const session = ++sessionRef.current;
      pendingRef.current = null;
      anchorRef.current = null;
      correctionRef.current = null;
      const episode = latest.current.episodeId;
      const current = pinRef.current;
      // Loading the same episode again (signing in from the player does) keeps a fresh pin:
      // resolving again would walk the redirect chain a second time.
      const reuse =
        isPinned(current) &&
        current.originalUrl === originalUrl &&
        current.episodeId === episode &&
        !pinExpired();
      let pin: Pin;
      if (reuse) {
        pin = current;
      } else {
        measuredRef.current = null;
        applySteps([]);
        const outcome = await resolveOnce(originalUrl);
        if (!aliveRef.current || session !== sessionRef.current) return;
        pin = {
          key: ++keyRef.current,
          episodeId: episode,
          originalUrl,
          url: outcome.resolved?.url ?? originalUrl,
          resolved: outcome.resolved,
          pinnedAt: Date.now(),
        };
        pinRef.current = pin;
        capturePinned(pin, outcome, null);
      }
      loadedKeyRef.current = null;
      reactiveRef.current = { last: false, playedSince: false };
      intendedRef.current = { start: startPosition, play: false };
      // Resuming where a transcript position was saved: the copy it was saved on may differ
      // from this one. Playback starts at the saved position as before; once this copy's
      // steps are known it moves once, if it is more than CORRECTION_MIN_S off.
      if (transcriptStart !== null && startPosition > 0 && pin.resolved) {
        anchorRef.current = {
          key: pin.key,
          transcriptTime: transcriptStart,
          listenerStart: startPosition,
          seekSeq: seekSeq.current,
        };
      }
      latest.current.inner.load(pin.url, metadata, startPosition);
      if (reuse) checkAnchor(pin.key);
      else if (isPinned(pin)) startSync(pin, false);
    },
    [pinExpired, applySteps, resolveOnce, capturePinned, checkAnchor, startSync],
  );

  // The source reached its start point: that pin's copy works.
  useEffect(() => {
    if (inner.ready) loadedKeyRef.current = pinRef.current?.key ?? null;
  }, [inner.ready]);

  useEffect(() => {
    if (inner.ready && inner.isPlaying) reactiveRef.current.playedSince = true;
  }, [inner.ready, inner.isPlaying]);

  useEffect(() => {
    if (inner.ready && !inner.failed && Number.isFinite(inner.position)) {
      lastGoodPositionRef.current = inner.position;
    }
  }, [inner.ready, inner.failed, inner.position]);

  // The stream on a pinned copy broke (an expired URL answers 403).
  useEffect(() => {
    if (inner.failed) handleFailure('status');
  }, [inner.failed, handleFailure]);

  // A pinned copy that never loads.
  useEffect(() => {
    if (inner.ready) return;
    const pin = pinRef.current;
    if (!expirable(pin) || inner.audioUrl !== pin.url) return;
    const timer = setTimeout(() => {
      if (pinRef.current?.key === pin.key && !latest.current.inner.ready) {
        handleFailure('load_timeout');
      }
    }, PIN_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [inner.ready, inner.audioUrl, handleFailure]);

  // Back in the app after a long pause: renew the pin before the listener needs it.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      const { inner: player } = latest.current;
      if (state !== 'active' || !pinExpired() || player.isPlaying || !player.ready) return;
      void repinNow('foreground', { at: null, play: false, engage: false });
    });
    return () => subscription.remove();
  }, [pinExpired, repinNow]);

  // The start correction, once the player sits at its start point.
  const { ready, correctBy } = inner;
  useEffect(() => {
    const correction = correctionRef.current;
    if (!correction || !ready) return;
    correctionRef.current = null;
    if (correction.key !== pinRef.current?.key || correction.seekSeq !== seekSeq.current) return;
    correctBy(correction.delta).catch(() => {
      // The listener stays where they are, as before this feature.
    });
  }, [ready, correctBy, correctionSeq]);

  const play = useCallback(async () => {
    const pending = pendingRef.current;
    if (pending) {
      pending.play = true;
      return;
    }
    if (pinExpired()) {
      void repinNow('play', { at: null, play: true, engage: false });
      return;
    }
    const { inner: player } = latest.current;
    if (expirable(pinRef.current) && player.isFailedNow()) {
      handleFailure('play', true);
      return;
    }
    await player.play();
  }, [pinExpired, repinNow, handleFailure]);

  const pause = useCallback(async () => {
    if (pendingRef.current) pendingRef.current.play = false;
    await latest.current.inner.pause();
  }, []);

  const togglePlayPause = useCallback(async () => {
    if (latest.current.inner.isPlaying) await pause();
    else await play();
  }, [play, pause]);

  const seek = useCallback(
    async (seconds: number) => {
      seekSeq.current += 1;
      const target = Math.max(0, seconds);
      const pending = pendingRef.current;
      if (pending) {
        pending.at = target;
        pending.engage = true;
        return;
      }
      const { inner: player } = latest.current;
      if (pinExpired()) {
        void repinNow('seek', { at: target, play: player.wantsPlay(), engage: true });
        return;
      }
      await player.seek(target);
    },
    [pinExpired, repinNow],
  );

  const skip = useCallback(
    async (delta: number) => {
      const { inner: player } = latest.current;
      const pending = pendingRef.current;
      if (pending || pinExpired()) {
        const base = pending?.at ?? player.position;
        const end = player.duration > 0 ? player.duration : Infinity;
        await seek(Math.min(base + delta, end));
        return;
      }
      seekSeq.current += 1;
      await player.skip(delta);
    },
    [pinExpired, seek],
  );

  return {
    isPlaying: inner.isPlaying,
    isLoaded: inner.isLoaded,
    position: inner.position,
    duration: inner.duration,
    buffered: inner.buffered,
    ready: inner.ready,
    engaged: inner.engaged,
    speed: inner.speed,
    audioUrl: inner.audioUrl,
    speedOptions: inner.speedOptions,
    changeSpeed: inner.changeSpeed,
    /** How the playing copy lines up with the transcript, for services/transcript-time.ts.
     * `[]` until known, and whenever there is no shift. */
    steps,
    load,
    play,
    pause,
    togglePlayPause,
    seek,
    skip,
  };
}
