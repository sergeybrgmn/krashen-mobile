import { AppState } from 'react-native';

import { posthog } from '@/services/analytics';

/**
 * Which server the app's own API calls go to: krashen.app, or the relay at alt.krashen.app while
 * krashen.app is unreachable.
 *
 * On match days Spanish ISPs block the Cloudflare addresses krashen.app resolves to (a court
 * order LaLiga obtained against football piracy). The backend stays up, but from a blocked
 * connection every call fails and every screen comes up empty. The relay has its own address and
 * forwards `/api/*` to krashen.app unchanged, but costs 50-100 ms more per request, so it is used
 * only while a probe finds the primary unreachable. Requests never wait for a probe unless they
 * have already failed. Spec: code_tasks/api_fallback.md.
 */

export const PRIMARY_API_BASE = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'https://pregunta.app';

/** Release builds point at krashen.app and get the relay without an EAS variable of their own. A
 * local backend has none, and then the primary is the only route and nothing here runs. */
export const FALLBACK_API_BASE: string | null =
  process.env.EXPO_PUBLIC_API_FALLBACK_BASE_URL ||
  (PRIMARY_API_BASE === 'https://krashen.app' ? 'https://alt.krashen.app' : null);

/** A blocked primary fails its TLS handshake in a fraction of a second; one that drops packets
 * never answers, so the probe stops waiting after this. */
const PRIMARY_PROBE_TIMEOUT_MS = 4_000;
const FALLBACK_PROBE_TIMEOUT_MS = 6_000;
/** Back in the foreground after this long, a block may have started or ended meanwhile. */
const FOREGROUND_RECHECK_MS = 5 * 60_000;
/** On the relay, the first request this long after the last check starts another, so the app
 * returns to the primary once the block ends. Blocks last hours. */
const FALLBACK_RECHECK_MS = 10 * 60_000;

/** What started a check, for analytics. */
export type RouteCheckReason =
  | 'app_start'
  | 'foreground'
  | 'fallback_recheck'
  | 'request_failed'
  | 'ask_failed'
  | 'speech_failed';

let route = PRIMARY_API_BASE;
let lastCheckAt = 0;
let inFlight: Promise<void> | null = null;
let started = false;
const listeners = new Set<(base: string) => void>();

/** The base every new request uses. Never waits. */
export function apiBase(): string {
  if (route !== PRIMARY_API_BASE && Date.now() - lastCheckAt > FALLBACK_RECHECK_MS) {
    void checkRoute('fallback_recheck');
  }
  return route;
}

/** Calls `listener` with the new base on every change of route. Returns the unsubscribe. */
export function onRouteChange(listener: (base: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Probes the primary's `/api/health`, then, only if it doesn't answer, the relay's, and routes to
 * the first that answers 2xx. When neither does, the device is most likely offline, which says
 * nothing about a block, so the route stays. One check runs at a time: a caller during one gets
 * the same promise. Never rejects: callers await it inside their own error handling.
 */
export function checkRoute(reason: RouteCheckReason): Promise<void> {
  const fallback = FALLBACK_API_BASE;
  if (fallback === null) return Promise.resolve();
  if (!inFlight) {
    inFlight = probe(fallback, reason)
      .catch(() => {})
      .finally(() => {
        lastCheckAt = Date.now();
        inFlight = null;
      });
  }
  return inFlight;
}

async function probe(fallback: string, reason: RouteCheckReason): Promise<void> {
  if (await isHealthy(PRIMARY_API_BASE, PRIMARY_PROBE_TIMEOUT_MS)) {
    setRoute(PRIMARY_API_BASE, reason);
  } else if (await isHealthy(fallback, FALLBACK_PROBE_TIMEOUT_MS)) {
    setRoute(fallback, reason);
  }
}

/** Whether `GET {base}/api/health` answers 2xx within `timeoutMs`. Never throws. */
async function isHealthy(base: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const request = fetch(`${base}/api/health`, { signal: controller.signal }).then(
    (response) => response.ok,
    () => false,
  );
  try {
    // The timer bounds the wait even if the native request never settles.
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function setRoute(next: string, reason: RouteCheckReason) {
  if (next === route) return;
  route = next;
  const to = next === PRIMARY_API_BASE ? 'primary' : 'fallback';
  // How many users actually hit a block, and for how long.
  posthog?.capture('api_route_changed', { to, reason });
  if (__DEV__) console.log(`[api-route] now on the ${to}, ${next} (${reason})`);
  for (const listener of [...listeners]) listener(next);
}

/** Checks once now, in the background, and again on return to the foreground when the last
 * check is more than 5 minutes old. Call once on app start. */
export function startApiRoute(): void {
  if (FALLBACK_API_BASE === null || started) return;
  started = true;
  void checkRoute('app_start');
  AppState.addEventListener('change', (state) => {
    if (state === 'active' && Date.now() - lastCheckAt > FOREGROUND_RECHECK_MS) {
      void checkRoute('foreground');
    }
  });
}

export interface ApiFetchOptions {
  /** Whether the request may be sent once more, on the other route, after a network-level
   * failure or after a switch cut it off. Default: yes for GET, PUT, PATCH and DELETE, no for
   * anything else. A POST that is safe to repeat says so. */
  retry?: boolean;
}

const REPEATABLE_METHODS = new Set(['GET', 'PUT', 'PATCH', 'DELETE']);

/** What a request on the primary is cut off with when the route moves to the relay. Never leaves
 * this module: callers see a retry, or {@link networkFailure}. */
const SWITCHED = new Error('API route switched');

/** The error RN's fetch throws when the connection fails, so a request this module gives up on
 * fails the way one did before it existed. */
function networkFailure(): TypeError {
  return new TypeError('Network request failed');
}

/**
 * One attempt on `base`. On the primary, a switch to the relay cuts it off: a probe has just
 * found the primary unreachable, so a request still waiting there is most likely held by a block
 * that drops packets, which the OS takes a minute to give up on. On the relay nothing cuts a
 * request off: the relay keeps working when the primary comes back.
 */
function fetchOn(base: string, path: string, init: RequestInit): Promise<Response> {
  const url = `${base}${path}`;
  if (base !== PRIMARY_API_BASE || FALLBACK_API_BASE === null) return fetch(url, init);

  const callerSignal = init.signal;
  const controller = new AbortController();
  // The caller's abort still reaches the request, and fails it the same way.
  const forward = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener('abort', forward);

  let unsubscribe = () => {};
  const switched = new Promise<never>((_, reject) => {
    unsubscribe = onRouteChange((to) => {
      if (to === base) return;
      reject(SWITCHED);
      controller.abort();
    });
  });
  return Promise.race([fetch(url, { ...init, signal: controller.signal }), switched]).finally(
    () => {
      unsubscribe();
      callerSignal?.removeEventListener('abort', forward);
    },
  );
}

/**
 * `fetch` of `{apiBase()}{path}`, every call in services/api.ts goes through it. After a
 * network-level failure (anything fetch throws but the caller's own abort) it checks the route,
 * and if that moved and the request may be repeated, sends it once more on the new base.
 * Otherwise the original error is thrown unchanged. HTTP error statuses came from a server: they
 * are returned as they are and never start a check.
 */
export async function apiFetch(
  path: string,
  init: RequestInit = {},
  options: ApiFetchOptions = {},
): Promise<Response> {
  const retry = options.retry ?? REPEATABLE_METHODS.has((init.method ?? 'GET').toUpperCase());
  const base = apiBase();
  try {
    return await fetchOn(base, path, init);
  } catch (e) {
    // The caller's abort stays the caller's: not retried, the error as fetch threw it.
    if (init.signal?.aborted && e !== SWITCHED) throw e;
    const original = e === SWITCHED ? networkFailure() : e;
    if (e !== SWITCHED) {
      const check = checkRoute('request_failed');
      // Only a retry needs to know where the check lands; anything else fails as fast as before.
      if (!retry) throw original;
      await check;
    }
    const next = apiBase();
    if (!retry || next === base) throw original;
    try {
      return await fetchOn(next, path, init);
    } catch (retryError) {
      // One retry at most: a second switch fails it the way a lost connection does.
      throw retryError === SWITCHED ? networkFailure() : retryError;
    }
  }
}
