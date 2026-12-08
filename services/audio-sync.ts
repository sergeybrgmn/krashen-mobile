import { fetch as nativeFetch } from 'expo/fetch';

import { MEDIA_USER_AGENT } from '@/constants/user-agent';
import { postAudioSync, postDemoAudioSync, type AudioSyncRequest } from '@/services/api';
import type { ShiftStep } from '@/services/transcript-time';

/**
 * Pinning one copy of a dynamic-ad episode, and asking the server how it lines up with the
 * transcript.
 *
 * Hosts such as Megaphone redirect the episode URL to one of several stitched copies, and the
 * copy changes over time. A player that re-requests the episode URL on a seek, a resume or a
 * reconnect can land in another copy at the same byte offset, and the sound jumps by the
 * difference in ad length. Resolving the URL once and playing the final URL keeps every later
 * range request on one copy; the server then measures that copy's shift. Background and
 * proof: ../TRANSCRIPT_SYNC_HANDOFF.md.
 *
 * Nothing here may hold up or break playback: every failure is "no pin" or "no shift", which
 * is how the app behaved before.
 */

/** The resolve is waited for before playback starts. It is not extra time: once it succeeds
 * the player loads the final URL directly instead of walking the redirect chain itself. A
 * timeout is the costly case: the wait is lost, the player then walks the whole chain again,
 * and the copy goes unmeasured. Tracker chains are long: American English Podcast's passes 8
 * hosts and took 1.6-2.7 s from a Mac on Wi-Fi (2026-12-08); with a 3 s limit an iPhone played
 * that episode unpinned, transcript 26 s ahead after the pre-roll. */
const RESOLVE_TIMEOUT_MS = 8_000;
const SYNC_TIMEOUT_MS = 10_000;
/** Contract limits for `/audio-sync`. A copy outside them can't be measured. */
const MAX_URL_LENGTH = 2_048;
const MAX_BYTE_LENGTH = 2_000_000_000;

export interface ResolvedAudio {
  /** The final URL after redirects: the copy every later request should hit. */
  url: string;
  /** The copy's total size in bytes. */
  byteLength: number;
  /** Whether the episode URL redirected. When it didn't, there is no copy to pin. */
  redirected: boolean;
}

/** Why a resolve gave nothing, for analytics: `timeout`, `network`, `http_<status>`,
 * `no_total` (no usable `Content-Range`), `bad_url`, `too_large`. */
export type ResolveFailure = string;

/** The total from a `Content-Range` header (`bytes 0-111465941/111465942` → 111465942), or
 * null when there is none, it is unknown (`bytes 0-0/*`) or the header is malformed. */
export function parseContentRange(header: string | null | undefined): number | null {
  if (!header) return null;
  const match = /^\s*bytes\s+(?:\d+\s*-\s*\d+|\*)\s*\/\s*(\d+)\s*$/i.exec(header);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

/** The host of a URL, for analytics: never the path or query, which can carry keys. */
export function urlHost(url: string): string | null {
  const match = /^https?:\/\/(?:[^/?#@]*@)?([^/?#:]+)/i.exec(url);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Follows the episode URL's redirects with a ranged GET for the whole file (`bytes=0-`; not
 * HEAD, which some CDNs mishandle), cancelled as soon as the headers arrive, and returns the
 * final URL and the copy's size, or null on any failure or after {@link RESOLVE_TIMEOUT_MS}.
 * Never throws.
 *
 * `bytes=0-`, not a one-byte probe: once the copy is pinned, this is the only request a
 * download tracker in front of the episode URL (Podtrac, Podscribe, Blubrry, OP3, …) sees for
 * the session, and trackers drop tiny probes. OP3's published rule ignores every range of two
 * bytes or fewer except `bytes=0-1`. A probe here would hide the listen from the show's
 * download counts; a request for the file from its start is what a player sends, and is
 * counted. Every host in the catalogue answers it with 206 and the same total as a probe
 * (checked 2026-12-05).
 *
 * expo/fetch, not React Native's fetch, for two reasons found in RN 0.81's networking code:
 * RN's fetch resolves only once it has the whole body, so a CDN that ignores `Range` would
 * have us download the episode here; and on iOS, RN's redirect handler replaces the request's
 * headers with cookies only (RCTHTTPRequestHandler `willPerformHTTPRedirection`), so `Range`
 * and the user agent never reach the CDN behind a tracker redirect. expo/fetch resolves on the
 * response headers, keeps the request's headers across redirects on both platforms, and lets
 * the abort below cancel the body.
 *
 * This walks the redirect chain (trackers included) once per session, as the player did
 * before; it is not to be repeated "to be sure".
 */
export async function resolveAudioUrl(
  url: string,
  onFailure?: (reason: ResolveFailure) => void,
): Promise<ResolvedAudio | null> {
  const controller = new AbortController();
  let settled = false;
  const fail = (reason: ResolveFailure): null => {
    if (!settled) onFailure?.(reason);
    settled = true;
    return null;
  };

  const attempt = async (): Promise<ResolvedAudio | null> => {
    try {
      const response = await nativeFetch(url, {
        headers: { Range: 'bytes=0-', 'User-Agent': MEDIA_USER_AGENT },
        // Nothing for the CDN to track us by; the player doesn't send our cookies either.
        credentials: 'omit',
        signal: controller.signal,
      });
      if (settled) return null;
      if (response.status < 200 || response.status >= 300) {
        return fail(`http_${response.status}`);
      }
      const finalUrl = response.url;
      if (!/^https?:\/\//i.test(finalUrl) || finalUrl.length > MAX_URL_LENGTH) {
        return fail('bad_url');
      }
      const byteLength = parseContentRange(response.headers.get('content-range'));
      if (byteLength === null) return fail('no_total');
      if (byteLength > MAX_BYTE_LENGTH) return fail('too_large');
      settled = true;
      // `response.redirected` is not usable: expo/fetch on Android reports whether the final
      // response is itself a redirect, which after following them is never the case.
      return { url: finalUrl, byteLength, redirected: finalUrl !== url };
    } catch {
      return fail(controller.signal.aborted ? 'timeout' : 'network');
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(fail('timeout')), RESOLVE_TIMEOUT_MS);
  });
  try {
    // The timer bounds the wait even if the native request never settles.
    return await Promise.race([attempt(), timeout]);
  } finally {
    clearTimeout(timer);
    // Cancels the body, which is the whole file: only what arrived before this line is paid
    // for. Also cancels any request still running.
    controller.abort();
  }
}

export interface AudioSyncResult {
  /** The server's status (`aligned`, `unavailable`, `unknown`), or why there was none:
   * `http_<status>`, `timeout`, `network`, `invalid` (a response we couldn't read). */
  status: string;
  /** The steps to apply; `[]` for anything but a readable `aligned`. */
  steps: ShiftStep[];
}

/**
 * Whether an {@link AudioSyncResult} status may well be different if asked again: `unknown`
 * (the server tried and failed this time; it doesn't cache that), `timeout`, `network`,
 * `http_429` and any `http_5xx` (a deploy, say). Not `aligned` (done), `unavailable` (a fact
 * about the episode or host), `invalid`, or any other `http_4xx` (401, 403, 404, 422: asking
 * again gets the same answer).
 */
export function isRetriableSyncStatus(status: string): boolean {
  if (status === 'unknown' || status === 'timeout' || status === 'network') return true;
  const http = /^http_(\d+)$/.exec(status);
  if (!http) return false;
  const code = Number(http[1]);
  return code === 429 || (code >= 500 && code <= 599);
}

function readSteps(shifts: unknown): ShiftStep[] | null {
  if (!Array.isArray(shifts)) return null;
  const steps: ShiftStep[] = [];
  for (const item of shifts as unknown[]) {
    const { from, shift } = (item ?? {}) as { from?: unknown; shift?: unknown };
    if (typeof from !== 'number' || typeof shift !== 'number') return null;
    if (!Number.isFinite(from) || !Number.isFinite(shift) || from < 0) return null;
    steps.push({ from, shift });
  }
  return steps.sort((a, b) => a.from - b.from);
}

/**
 * Asks the server how the pinned copy lines up with the transcript: the authed endpoint with a
 * token, the demo one without. Never throws, and gives up after {@link SYNC_TIMEOUT_MS}. Any
 * status but `aligned`, any HTTP error (a 404 included: the backend may not have the endpoint
 * yet) and any timeout mean no shift.
 */
export async function fetchAudioSync(
  token: string | null,
  episodeId: string,
  resolvedUrl: string,
  byteLength: number,
): Promise<AudioSyncResult> {
  const controller = new AbortController();
  const body: AudioSyncRequest = { resolved_url: resolvedUrl, byte_length: byteLength };

  const attempt = async (): Promise<AudioSyncResult> => {
    try {
      const response = token
        ? await postAudioSync(token, episodeId, body, controller.signal)
        : await postDemoAudioSync(episodeId, body, controller.signal);
      const status = typeof response?.status === 'string' ? response.status : 'invalid';
      if (status !== 'aligned') return { status, steps: [] };
      const steps = readSteps(response.shifts);
      return steps ? { status, steps } : { status: 'invalid', steps: [] };
    } catch (e: unknown) {
      if (controller.signal.aborted) return { status: 'timeout', steps: [] };
      const status = (e as { status?: unknown }).status;
      return { status: typeof status === 'number' ? `http_${status}` : 'network', steps: [] };
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AudioSyncResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: 'timeout', steps: [] });
    }, SYNC_TIMEOUT_MS);
  });
  try {
    return await Promise.race([attempt(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
