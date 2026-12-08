import type { AudioMetadata } from 'expo-audio';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { useAudioPlayer } from '@/hooks/use-audio-player';
import { useAuthToken } from '@/hooks/use-auth-token';
import { posthog } from '@/services/analytics';
import {
  type ResolvedAudio,
  fetchAudioSync,
  isRetriableSyncStatus,
  resolveAudioUrl,
  urlHost,
} from '@/services/audio-sync';
import { type ShiftStep, toListenerTime, toTranscriptTime } from '@/services/transcript-time';

/** A pinned copy's final URL carries a time token (Megaphone's `timetoken`) and stops working
 * after a while; the backend task is measuring how long. Past this age the pin is renewed
 * before the player has to open a new connection to it. */
export const PIN_MAX_AGE_MS = 60 * 60 * 1000;

/** After a renewal for age whose resolve failed (offline, say), the copy plays on and age
 * doesn't trigger another one for this long, so that each tap doesn't wait out a resolve. */
const AGE_REPIN_RETRY_MS = 60_000;

/** Before the 2nd, 3rd and 4th sync request for one pin, when the one before ended in a
 * status worth asking again ({@link isRetriableSyncStatus}); at most 4 per pin. The server
 * measures a copy with a few dozen small range requests to the audio CDN inside an 8 s budget,
 * and now and then one of them stalls: the answer is `unknown`, and a rerun minutes later is
 * clean (production checks, 2026-12-08: 2 stalled measurements in 17). It doesn't cache that
 * failure, so asking again works; asking once left the transcript uncorrected for the pin's
 * whole life (up to {@link PIN_MAX_AGE_MS}). The same goes for a timeout, a network error or
 * a 5xx during a deploy. The endpoint allows 60 requests a minute; this is far inside it. */
const SYNC_RETRY_DELAYS_MS: readonly number[] = [5_000, 20_000, 60_000];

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
 * - `load` resolves the episode URL first (at most 8 s) and plays the final URL, or the
 *   episode URL if resolving failed. With a pin it then asks the server for the copy's steps
 *   without waiting, and again a few times if the server couldn't measure it then
 *   ({@link SYNC_RETRY_DELAYS_MS}); until they arrive (and whenever there are none) `steps`
 *   is `[]`.
 *   `measured` says whether the copy playing was measured `aligned`: only then is a
 *   transcript time worth keeping.
 * - A pin older than {@link PIN_MAX_AGE_MS} is renewed when the listener presses play, seeks,
 *   or comes back to the app while paused; if that resolve fails the copy plays on, since it
 *   may still work. A pin whose stream fails is renewed once. Never while it plays normally:
 *   an open connection keeps working.
 * - Anything that breaks playback ends on the episode URL with no steps: how the app behaved
 *   before.
 */
export function usePinnedAudioPlayer(episodeId: string | null) {
  const inner = useAudioPlayer();
  const getToken = useAuthToken();
  const [steps, setSteps] = useState<ShiftStep[]>([]);
  // The copy playing was measured `aligned` (`measuredRef` for the current pin, as state).
  const [measured, setMeasured] = useState(false);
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
  // What the sync request said about the pin with this key: whether `stepsRef` was measured
  // (`aligned`) for it. Null until the current pin's answer is in.
  const measuredRef = useRef<{ key: number; aligned: boolean } | null>(null);
  const anchorRef = useRef<Anchor | null>(null);
  const correctionRef = useRef<{ key: number; delta: number; seekSeq: number } | null>(null);
  // Bumped by every seek of the listener's.
  const seekSeq = useRef(0);
  // Bumped by every pause of the listener's (in the app).
  const pauseSeq = useRef(0);
  const pendingRef = useRef<PendingRepin | null>(null);
  const inflightRef = useRef<{ url: string; promise: Promise<ResolveOutcome> } | null>(null);
  // The pin whose source reached its start point.
  const loadedKeyRef = useRef<number | null>(null);
  // The last re-pin was for a failure, and whether the copy it got has played since.
  const reactiveRef = useRef({ last: false, playedSince: false });
  const lastGoodPositionRef = useRef(0);
  // What the current source was started with, for while it hasn't reached that point.
  const intendedRef = useRef({ start: 0, play: false });
  // Date.now() before which age doesn't trigger a renewal (see AGE_REPIN_RETRY_MS).
  const ageRetryAtRef = useRef(0);
  const aliveRef = useRef(true);
  // The current pin's next sync request, waiting out its delay (see SYNC_RETRY_DELAYS_MS).
  const syncRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  /** Records what the sync request said about the pin with `key` (null: nothing yet, for a
   * new pin or none), and whether that makes the copy playing a measured one. */
  const setMeasurement = useCallback((value: { key: number; aligned: boolean } | null) => {
    measuredRef.current = value;
    setMeasured(value?.aligned === true);
  }, []);

  /** Whether `pin` was measured `aligned`: only then do the steps say where the listener is in
   * the transcript. Otherwise any steps are a stand-in, or there are none. */
  const pinMeasured = useCallback(
    (pin: Pin) => measuredRef.current?.key === pin.key && measuredRef.current.aligned,
    [],
  );

  /** Once the steps for `key` are known: if the session started before them and the listener
   * hasn't seeked since, how far off the start was. Only a measured copy moves the listener;
   * without a measurement playback stays where it would have been before. Before the answer
   * for `key` is in, the anchor waits for it. */
  const checkAnchor = useCallback((key: number) => {
    const anchor = anchorRef.current;
    if (!anchor || anchor.key !== key) return;
    const measurement = measuredRef.current;
    if (measurement?.key !== key) return;
    anchorRef.current = null;
    if (!measurement.aligned) return;
    if (anchor.seekSeq !== seekSeq.current) return;
    const delta = toListenerTime(anchor.transcriptTime, stepsRef.current) - anchor.listenerStart;
    if (Math.abs(delta) <= CORRECTION_MIN_S) return;
    correctionRef.current = { key, delta, seekSeq: anchor.seekSeq };
    setCorrectionSeq((n) => n + 1);
  }, []);

  /** Drops a sync request still waiting to be asked again: its pin is being replaced, or the
   * hook is going away. */
  const cancelSyncRetry = useCallback(() => {
    if (syncRetryRef.current === null) return;
    clearTimeout(syncRetryRef.current);
    syncRetryRef.current = null;
  }, []);

  // No sync request is asked after the hook is gone.
  useEffect(() => cancelSyncRetry, [cancelSyncRetry]);

  /** Asks for the pinned copy's steps, without holding anything up. An answer worth asking
   * again for ({@link isRetriableSyncStatus}) leaves the copy unmeasured, as any failed answer
   * does, and the same pin is asked again after {@link SYNC_RETRY_DELAYS_MS}; an `aligned` one
   * then applies as the first would have. Only the first answer can move the listener (see
   * checkAnchor): it consumes the anchor whatever it says, so a later `aligned` moves the
   * transcript, never the audio. */
  const startSync = useCallback(
    (pin: PinnedCopy, repin: boolean) => {
      const episode = pin.episodeId;
      if (!episode) return;
      const ask = async (attempt: number) => {
        const startedAt = Date.now();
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
          attempt,
        });
        // A late answer for an earlier pin or episode changes nothing, and isn't asked again.
        if (!aliveRef.current || pinRef.current?.key !== pin.key) return;
        setMeasurement({ key: pin.key, aligned: result.status === 'aligned' });
        applySteps(result.steps);
        checkAnchor(pin.key);
        if (attempt > SYNC_RETRY_DELAYS_MS.length || !isRetriableSyncStatus(result.status)) return;
        cancelSyncRetry();
        syncRetryRef.current = setTimeout(() => {
          syncRetryRef.current = null;
          // Replacing the pin or unmounting clears this timer; checked again all the same.
          if (!aliveRef.current || pinRef.current?.key !== pin.key) return;
          void ask(attempt + 1);
        }, SYNC_RETRY_DELAYS_MS[attempt - 1]);
      };
      void ask(1);
    },
    [getToken, setMeasurement, applySteps, checkAnchor, cancelSyncRetry],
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

  /** Where the listener is, for starting the episode URL in their place: transcript time if
   * the copy playing was measured, else the listener's position, as before this feature. */
  const fallBackStart = useCallback(
    (pin: Pin, listenerTime: number) =>
      pinMeasured(pin) ? toTranscriptTime(listenerTime, stepsRef.current) : listenerTime,
    [pinMeasured],
  );

  /** Gives up the pin: the episode URL from `start` (see {@link fallBackStart}), with no
   * steps. */
  const fallBack = useCallback(
    (start: number, play: boolean, engage: boolean) => {
      const pin = pinRef.current;
      if (!expirable(pin)) return;
      const next: Pin = { ...pin, key: ++keyRef.current, url: pin.originalUrl, resolved: null };
      pinRef.current = next;
      cancelSyncRetry();
      setMeasurement(null);
      anchorRef.current = null;
      correctionRef.current = null;
      applySteps([]);
      loadedKeyRef.current = null;
      intendedRef.current = { start, play };
      latest.current.inner.repin(pin.originalUrl, start, { play, engage });
    },
    [cancelSyncRetry, setMeasurement, applySteps],
  );

  /**
   * Renews the pin: resolves the episode URL again and swaps the player to the new copy. If
   * the old copy was measured `aligned`, the listener's place is carried as transcript time:
   * the old steps stand in until the new copy's arrive, then one correction follows if the
   * listener hasn't seeked. Otherwise the new copy starts at the same listener position, as
   * the player did before this feature, with nothing to correct.
   *
   * A failed resolve after a failure falls back to the episode URL. One for age alone (play,
   * seek, foreground) keeps the copy, which may well still play, and does what was asked on
   * it; if the copy has really expired, its stream fails and the failure path takes over.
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
      const listenerTime = pending.at ?? carryPosition();
      const oldMeasured = pinMeasured(pin);
      const oldSteps = stepsRef.current;
      if (!outcome.resolved || outcome.resolved.url === pin.url) {
        // No new copy. A player that failed on its copy can't be revived by a seek, though:
        // only a new source rebuilds it.
        if (trigger === 'failure' || player.failed || player.isFailedNow()) {
          fallBack(fallBackStart(pin, listenerTime), pending.play, pending.engage);
          return;
        }
        if (outcome.resolved) {
          // The same copy, still served: nothing to rebuild.
          pinRef.current = { ...pin, pinnedAt: Date.now() };
        } else {
          ageRetryAtRef.current = Date.now() + AGE_REPIN_RETRY_MS;
        }
        const kept = pinRef.current;
        const pauses = pauseSeq.current;
        if (pending.at !== null) await player.seek(pending.at);
        // A pause while the seek ran stands, and a copy swapped meanwhile isn't ours to play.
        if (!pending.play || pauses !== pauseSeq.current || pinRef.current !== kept) return;
        await latest.current.inner.play();
        return;
      }
      const next: PinnedCopy = {
        ...pin,
        key: ++keyRef.current,
        url: outcome.resolved.url,
        resolved: outcome.resolved,
        pinnedAt: Date.now(),
      };
      const transcriptTime = oldMeasured ? toTranscriptTime(listenerTime, oldSteps) : null;
      const start =
        transcriptTime !== null ? toListenerTime(transcriptTime, oldSteps) : listenerTime;
      pinRef.current = next;
      cancelSyncRetry();
      setMeasurement(null);
      loadedKeyRef.current = null;
      reactiveRef.current = { last: trigger === 'failure', playedSince: false };
      intendedRef.current = { start, play: pending.play };
      anchorRef.current =
        transcriptTime !== null
          ? { key: next.key, transcriptTime, listenerStart: start, seekSeq: seekSeq.current }
          : null;
      player.repin(next.url, start, { play: pending.play, engage: pending.engage });
      startSync(next, true);
    },
    [
      resolveOnce,
      capturePinned,
      carryPosition,
      pinMeasured,
      fallBack,
      fallBackStart,
      cancelSyncRetry,
      setMeasurement,
      startSync,
    ],
  );

  const pinExpired = useCallback(() => {
    const pin = pinRef.current;
    return expirable(pin) && Date.now() - pin.pinnedAt > PIN_MAX_AGE_MS;
  }, []);

  /** Age calls for a renewal now: the pin is expired, and no renewal for age failed to
   * resolve in the last {@link AGE_REPIN_RETRY_MS}. */
  const ageRepinDue = useCallback(
    () => pinExpired() && Date.now() >= ageRetryAtRef.current,
    [pinExpired],
  );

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
        fallBack(fallBackStart(pin, carryPosition()), wantsPlay, false);
      } else {
        void repinNow('failure', { at: null, play: wantsPlay, engage: false });
      }
    },
    [fallBack, fallBackStart, carryPosition, repinNow],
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
      ageRetryAtRef.current = 0;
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
        // The previous pin is done with: a late sync answer for it must not land on this one
        // while the resolve runs, nor a retry for it be asked.
        pinRef.current = null;
        cancelSyncRetry();
        setMeasurement(null);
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
      // Resuming where a transcript position was saved (only ever from a measured copy): the
      // copy it was saved on may differ from this one. Playback starts at the saved position
      // as before; once this copy's steps are known it moves once, if it is more than
      // CORRECTION_MIN_S off. On a reload of the same pin whose answer is still out, the
      // anchor waits for it (see checkAnchor).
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
    [
      pinExpired,
      cancelSyncRetry,
      setMeasurement,
      applySteps,
      resolveOnce,
      capturePinned,
      checkAnchor,
      startSync,
    ],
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

  // Back in the app after a long pause: renew the pin before the listener needs it. Not
  // while the listener wants it playing (it may only be buffering): a renewal here would
  // rebuild it paused.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      const { inner: player } = latest.current;
      if (state !== 'active' || !ageRepinDue()) return;
      if (player.isPlaying || player.wantsPlay() || !player.ready) return;
      void repinNow('foreground', { at: null, play: false, engage: false });
    });
    return () => subscription.remove();
  }, [ageRepinDue, repinNow]);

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
    if (ageRepinDue()) {
      void repinNow('play', { at: null, play: true, engage: false });
      return;
    }
    const { inner: player } = latest.current;
    if (expirable(pinRef.current) && player.isFailedNow()) {
      handleFailure('play', true);
      return;
    }
    await player.play();
  }, [ageRepinDue, repinNow, handleFailure]);

  const pause = useCallback(async () => {
    pauseSeq.current += 1;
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
      if (ageRepinDue()) {
        void repinNow('seek', { at: target, play: player.wantsPlay(), engage: true });
        return;
      }
      await player.seek(target);
    },
    [ageRepinDue, repinNow],
  );

  const skip = useCallback(
    async (delta: number) => {
      const { inner: player } = latest.current;
      const pending = pendingRef.current;
      if (pending || ageRepinDue()) {
        const base = pending?.at ?? player.position;
        const end = player.duration > 0 ? player.duration : Infinity;
        await seek(Math.min(base + delta, end));
        return;
      }
      seekSeq.current += 1;
      await player.skip(delta);
    },
    [ageRepinDue, seek],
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
     * `[]` until known, and whenever there is no shift; after a renewal the previous copy's
     * stand in until the new copy's arrive. */
    steps,
    /** The copy playing was measured `aligned`, so a transcript time from `steps` is true
     * transcript time (equal to the position when there are no steps). False until an
     * `aligned` answer for this copy is in, which may follow failed ones; false for good
     * once the answers end in anything else. */
    measured,
    load,
    play,
    pause,
    togglePlayPause,
    seek,
    skip,
  };
}
