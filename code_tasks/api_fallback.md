# API fallback route: switch to alt.krashen.app when krashen.app is blocked

Branch: `feat/api-fallback` (off `main`). Mobile only — no backend change.

## Why

On match weekends Spanish ISPs block the two shared Cloudflare addresses krashen.app resolves to
(court order obtained by LaLiga against football piracy). The backend stays healthy, but from a
Spanish connection every API call fails: the ISP answers TLS with a self-signed certificate, so
`fetch` throws `TypeError: Network request failed` within a fraction of a second and every screen
comes up empty. Blocks run for hours (typically Sat ~18:00–00:15 and Sun ~14:00–00:15 Madrid).
Users outside Spain are never affected.

A relay now exists: **`https://alt.krashen.app`** — its own server and IP address (Hetzner,
Helsinki), DNS-only record, Let's Encrypt certificate. It forwards `/api/*` verbatim to
`https://krashen.app` (back through Cloudflare), with all headers (Authorization, Range), and
passes server-sent events through unbuffered. Anything outside `/api/*` answers 404.
`GET /api/health` → `200 {"status":"alive"}`. Verified 2026-12-13 from a blocked Spanish
connection: krashen.app fails TLS, alt.krashen.app answers 200, `/api/me` without a token → 401
from the real backend. The fallback route costs roughly 50–100 ms more per request, so it must be
used only while the primary is unreachable.

Some ISPs may block by silently dropping packets instead of a bad certificate. Then a request
to the primary does not fail fast — it hangs until the OS gives up (~60 s). The design must
cover both shapes.

## What exists today

- `services/api.ts:1` exports `API_BASE_URL` (`EXPO_PUBLIC_API_BASE_URL ?? 'https://pregunta.app'`).
  Release builds use `https://krashen.app` (set in the EAS environment, not in `eas.json`).
- Every backend call goes through one of:
  1. `fetchJSON()` in `services/api.ts` (most endpoints, including `postAudioSync` /
     `postDemoAudioSync`, which already take a caller `AbortSignal`),
  2. direct `fetch` calls in `services/api.ts` (`fetchMe`, `updateMe`, `deleteMe`,
     `deleteSavedWord`, maybe others — find them all),
  3. the XHR in `services/ask-stream.ts` (`POST /api/ask/stream`, SSE),
  4. the speech URL in `hooks/use-answer-speech.ts:335` (`GET /api/questions/{id}/speech`),
     played straight by the native player with an Authorization header, or downloaded first
     with `File.downloadFileAsync`.
- Clerk (sign-in), PostHog, RevenueCat, Crisp and podcast audio/covers are other hosts and are
  out of scope.

## Design

### `services/api-route.ts` (new) — which base URL to use

- `PRIMARY_API_BASE` = `process.env.EXPO_PUBLIC_API_BASE_URL ?? 'https://pregunta.app'`
  (moves here from api.ts).
- `FALLBACK_API_BASE` = `process.env.EXPO_PUBLIC_API_FALLBACK_BASE_URL`, else
  `'https://alt.krashen.app'` **when** the primary is exactly `https://krashen.app`, else `null`.
  (So release builds get the fallback without any new EAS variable, and local dev against
  `127.0.0.1` has none.) `null` disables everything below: `apiBase()` always returns the
  primary and no probes run.
- `apiBase(): string` — synchronous; the base every new request uses. Starts as the primary.
- `checkRoute(reason): Promise<void>` — decides the route by probing. Only one runs at a time;
  concurrent callers share the in-flight promise.
  1. `GET {primary}/api/health`, timeout 4 s (AbortController). 2xx → route = primary.
  2. Otherwise `GET {fallback}/api/health`, timeout 6 s. 2xx → route = fallback.
  3. Both fail → leave the route as it is (the device is probably offline).
  Records `lastCheckAt`.
- When to check:
  - once at app start, in the background (never make requests wait for it);
  - when the app returns to the foreground (`AppState` → `active`) and the last check is more
    than 5 minutes old;
  - after any network-level failure of a request (see below);
  - while on the fallback: whenever `apiBase()` is called and the last check is more than
    10 minutes old, start a background check, so the app returns to the primary once the
    block ends.
- Route changes notify subscribers (`onRouteChange(listener)` or equivalent) — used for
  abort-on-switch below.
- On every change of route: `posthog?.capture('api_route_changed', { to: 'fallback' | 'primary', reason })`
  using the `posthog` export from `services/analytics.ts` (consent is already handled there).
  This is how we will learn how many users actually hit the block. In `__DEV__`, also
  `console.log('[api-route] …')`.

A network-level failure means `fetch` threw something other than an abort the caller asked
for, or the XHR fired `onerror`/`ontimeout` with `status === 0`. HTTP error statuses (4xx/5xx)
never trigger a check or a switch: they came from a server.

### `apiFetch` — every fetch in services/api.ts goes through it

`apiFetch(path, init, { retry })` replaces the raw `fetch(\`${API_BASE_URL}…\`)` in `fetchJSON` and
in every direct call.

- Takes `base = apiBase()` at the start.
- On a network-level failure: `await checkRoute('request_failed')`; if `apiBase()` is now
  different from `base` and retry is allowed → repeat the request once on the new base.
  Otherwise rethrow the original error unchanged, so existing error handling and messages stay
  exactly as they are.
- **Abort on switch (the hang case):** while a request started on the primary is in flight, if
  the route switches to the fallback, abort that request and, if retry is allowed, repeat it
  on the fallback; if retry is not allowed, fail it the way a network failure fails today.
  Must compose with a caller's own `AbortSignal` (audio-sync passes one): a caller's abort
  stays the caller's abort — never retried, error shape unchanged.
- Retry allowed: `GET`, `PUT`, `PATCH`, `DELETE`, and these POSTs, which are safe to repeat:
  `POST /api/saved-words` (idempotent server-side), `POST /api/episode/{id}/audio-sync` and
  `POST /api/demo/episode/{id}/audio-sync` (pure computation). Any other POST: no retry.
- At most one retry per call. No retry loops between the two bases.

### `services/ask-stream.ts` — `POST /api/ask/stream` (not idempotent: uses up a question)

- Open the XHR on `apiBase()`.
- Retry once on the other base **only** when all hold: `onerror` fired (not `ontimeout`),
  `xhr.status === 0`, nothing received (`responseText === ''`), and after
  `await checkRoute('ask_failed')` the route differs from the base used. Reason: a request that
  failed at network level against a base the probe now finds unreachable cannot have reached
  the server, so repeating it does not double-charge.
- Abort on switch: if the route switches away from the XHR's base while it has received
  nothing yet (`readyState < HEADERS_RECEIVED`), abort it and start it on the new base.
- Build a fresh `FormData` for the retry.
- Callbacks (`onQuestion`, `onDelta`) must never fire twice for one question; the promise
  settles exactly once. Keep `TIMEOUT_MS` per attempt.
- Everything else about the stream (event parsing, error mapping, 403 handling) unchanged.

### `hooks/use-answer-speech.ts` — answer audio

- Build the URL from `apiBase()` at play time.
- `download` path: on a network-level failure, `await checkRoute('speech_failed')`; if the
  route changed, download once more from the new base before reporting failure.
- Streaming path (native player reads the URL): just use `apiBase()`.

## Constraints

- No new dependencies. No backend or relay change; the `/api/*` contract is untouched.
- When krashen.app is reachable there must be **no added latency**: requests never wait for a
  probe; the only extra traffic is one `GET /api/health` at launch and on returning to the
  foreground (at most every 5 minutes).
- No error-UI or copy changes. No version bump.
- Don't edit any `.env*` file. Don't run EAS builds, submit anything, push, or merge.
- Update the Backend API section of `CLAUDE.md` with a short note on the fallback route and
  `EXPO_PUBLIC_API_FALLBACK_BASE_URL`.

## How to try it (for the device test; the implementer cannot run a device)

- Simulate the certificate block: run Metro with
  `EXPO_PUBLIC_API_BASE_URL=https://self-signed.badssl.com EXPO_PUBLIC_API_FALLBACK_BASE_URL=https://alt.krashen.app npx expo start`.
  Every request should end up on alt.krashen.app and the app should work normally.
- Simulate the silent-drop block: `EXPO_PUBLIC_API_BASE_URL=https://10.255.255.1` with the same
  fallback. Screens should fill within ~5 s instead of hanging for a minute.
- Real block: Sergey's home Wi-Fi during a match window, with the normal `.env.local`
  (primary `https://krashen.app`).

## Quality gates (all mandatory)

1. `npx tsc --noEmit` — clean.
2. `npm run lint` — no new warnings or errors.
3. Exercise the route logic with a throwaway script (scratch directory, not committed) that
   mocks `fetch`/timers: primary ok → no switch; primary TLS-style failure → fallback + one
   retry; primary hang → abort-on-switch + retry; both down → no switch, original error;
   non-idempotent POST → no retry; caller abort → not retried; return to primary after 10 min.
   Report what you ran and the results.
4. Re-read every changed call site: no remaining `API_BASE_URL` / hard-coded base outside
   `services/api-route.ts`.
5. Commit on `feat/api-fallback` (spec + code), message ending with
   `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Do not push.

## What the implementation changed (2026-12-13)

- **Ask, "nothing received":** not `responseText === ''`. When a request fails, RN 0.81's
  XMLHttpRequest puts the native error message into the response (`__didCompleteResponse`), and
  `responseText` returns it once `readyState` is DONE, so that test never passes and the ask would
  never be sent again. `services/ask-stream.ts` keeps its own flag, set when headers or body arrive.
- **Ask, direction:** the resend after `onerror` and the abort-on-switch apply only to a request on
  the primary when the route moves to the relay. A move back to the primary says nothing about
  the relay: a probe of the primary that answers never probes the relay. A question in flight
  there may be in speech-to-text and would be charged twice. In practice the ask itself would cause
  this: on the relay, its own `apiBase()` call can start the 10-minute recheck.
- **No wait when there is nothing to retry:** a request that may not be repeated (a POST other
  than the three listed, an ask that already received something, an `ontimeout`) starts the
  check in the background and fails at once, as it did before, instead of awaiting the check.
- **Speech download:** the retry lives in a module-level helper (`downloadSpeechOnRoute`), not
  in the hook. React Compiler 1.0 bails out of a whole hook on a `throw` inside try/catch.
- **App start:** `startApiRoute()` is called once from `app/_layout.tsx` next to the other
  start-up calls. It runs the first check and registers the `AppState` listener.
