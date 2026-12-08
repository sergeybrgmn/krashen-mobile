# Transcript sync on dynamic-ad podcasts: mobile

Branch: `feature/transcript-sync` (off `main`). Backend counterpart:
`krashen-backend/code_tasks/transcript_sync.md`, same branch name. The wire contract below is
pinned and identical in both files. Background and proof: `../TRANSCRIPT_SYNC_HANDOFF.md`.

## Why

Hosts such as Megaphone stitch ads into each download, and the stitched copy changes over time.
Two things go wrong today:

- The player re-requests the episode URL on a seek, a resume or a reconnect, and can land in a
  **different copy** at the same byte offset. The sound jumps by the difference in ad length
  while the position looks normal.
- Even on one copy, an ad break of a different length than in the copy we transcribed puts the
  transcript off by that difference from the break onwards. Questions then get context from the
  wrong place.

The fix in the app has two parts:

1. **Pin one copy per listening session:** resolve the URL once and play the final URL.
2. **Apply the shift the server measures** for that copy, wherever the player position is used
   as transcript time.

## Decisions (settled 2026-12-05, do not re-litigate)

- The shift is measured on the server; the app only resolves, asks and applies.
- The audio is never altered, re-hosted or re-requested to pick a copy.
- Playback is never held up or broken by any of this: every failure falls back to today's
  behaviour (original URL, no shift).
- The backend may not be deployed yet when this is tested. A `404` from the new endpoint is a
  normal "no shift".

## Wire contract (pinned)

### `POST /api/episode/{episode_id}/audio-sync` (Bearer JWT)

Request, JSON:

```json
{ "resolved_url": "https://dcs-cached.megaphone.fm/CLS4541566413.mp3?key=…", "byte_length": 111465942 }
```

- `resolved_url`: the final URL the app's player will use, after redirects. Max 2,048 chars.
- `byte_length`: the copy's total size, from the `Content-Range` of the app's resolve
  request. Integer, 1 … 2,000,000,000.

Response `200`:

```json
{ "status": "aligned", "shifts": [ { "from": 843.21, "shift": -49.737 } ] }
```

- `status`:
  - `aligned`: measured. `shifts` holds the steps; it is `[]` when the copy matches the
    transcript everywhere.
  - `unavailable`: nothing to measure with (no fingerprints for the episode, or the URL is not
    eligible). No outbound request was made.
  - `unknown`: measurement was tried and failed (fetch errors, too few anchors found, time or
    byte budget exceeded).
- `shifts`: sorted ascending by `from`; always `[]` unless `aligned`. All values are seconds,
  rounded to 3 decimals.
- **Meaning:** `listener_time = transcript_time + shift(transcript_time)`, where
  `shift(t)` is the `shift` of the last step with `from <= t`, and `0` before the first step.
  A step may carry `shift: 0`.
- Clients treat any status other than `aligned`, any HTTP error and any timeout as "no shift".
- Unknown response fields must be ignored by clients.

Errors: `401`; `404` (episode not visible or no transcript, same as `/episode/{id}/data`); `403`
`pro_required` (same rule and body as `/episode/{id}/data`); `422` (validation). Measurement
problems are never a 5xx: they are `status: "unknown"`.

### `POST /api/demo/episode/{episode_id}/audio-sync` (no auth)

Same body and response. Only for episodes the demo endpoints already serve (`is_demo`, visible
podcast); anything else is `404`. Guests use this one.

### Playback progress (additive)

- `PUT /api/episode/{id}/progress` accepts an optional `transcript_position` (float, same bounds
  as `position`, default `null`).
- Every progress response (`GET`/`PUT /episode/{id}/progress`, `GET /podcast/{id}/progress`)
  carries `transcript_position: float | null`.
- `position` keeps its meaning (the listener's player position) and all its behaviour.
- A write **without** `transcript_position` stores `null`, overwriting an earlier value: an old
  app's write must not leave a stale transcript position behind. Don't `coalesce` it.
- `transcript_position` is not clamped to `duration` (that is the listener copy's length).
- Apps send `transcript_position` only while the copy that is playing was measured `aligned`; otherwise `null`. A stored value is always true transcript time.

## What to build

### 1. Time conversion (`services/transcript-time.ts`, pure)

```ts
export interface ShiftStep { from: number; shift: number }
export function toListenerTime(t: number, steps: ShiftStep[]): number
export function toTranscriptTime(p: number, steps: ShiftStep[]): number
```

Think of the steps as regions: region 0 is everything before the first step with shift 0;
region `k` starts at `steps[k-1].from` with that step's shift.

- `toListenerTime(t)` = `t + shift(t)`, clamped to `>= 0`.
- `toTranscriptTime(p)`: go through the regions **from last to first**. For each, `t = p −
  shift`. The first region where `t >= region start` wins, and the result is
  `min(t, start of the next region)` if there is a next region. That rule covers both awkward
  cases:
  - the listener's ad is **longer** (shift goes up): positions inside the extra ad time map to
    the boundary, so the transcript waits there;
  - the listener's ad is **shorter** (shift goes down): a position that two regions could claim
    goes to the later one.
- Empty `steps` → both are the identity. That is today's behaviour.

### 2. Resolve and ask (`services/audio-sync.ts`)

`resolveAudioUrl(url)`:

- `fetch(url, { headers: { Range: 'bytes=0-', 'User-Agent': MEDIA_USER_AGENT } })`. A ranged
  GET, not HEAD (some CDNs mishandle HEAD).
- The range is the whole file (`bytes=0-`), never a one-byte probe. After pinning, this is the
  only request a download tracker in front of the episode URL sees for the session, and
  trackers drop tiny probes: OP3's published rule ignores every range of two bytes or fewer
  except `bytes=0-1`. With `bytes=0-0` a listen in the app would vanish from the show's
  download counts. Three visible shows are behind such trackers (American English Podcast,
  Immersive Spanish, Español con Juan; catalogue of 2026-12-05).
- Returns `{ url: response.url, byteLength, redirected }` where `byteLength` is the total from
  `Content-Range` (`bytes 0-<last>/<total>`), or `null` on any failure: a non-2xx status, no
  usable `response.url`, no parsable total, a timeout (8 s, `AbortController`; 3 s at first,
  see section 3).
- Cancel the body as soon as the headers arrive; never download the file here.
- This costs the show nothing extra: the redirect chain, trackers included, is walked once per
  session, as the player did before. Do **not** resolve a second time "to be sure".

`fetchAudioSync(token | null, episodeId, resolvedUrl, byteLength)`:

- Calls the endpoint from the contract; the demo endpoint when there is no token. Timeout 10 s.
- Returns the steps for `aligned`, otherwise `[]`. Never throws.

Add the types and the two calls to `services/api.ts` in the style already there.

### 3. Pin the copy (`hooks/use-audio-player.ts`, `app/player.tsx`)

In the player screen's load effect (`app/player.tsx`, around line 229):

- Start `resolveAudioUrl(ep.audio_url)` as soon as the episode is known. It can only start
  after the episode list arrives, so it adds its own time before `player.load`. Wait for it
  at most 8 s. (First 3 s, on the idea of "one small request". Behind trackers it is a chain:
  American English Podcast's passes 8 hosts, 1.6-2.7 s from a Mac on Wi-Fi, and with 3 s an
  iPhone played it unpinned on 2026-12-08. A resolve that succeeds costs no start time, since
  the player then skips the chain; a timeout costs the wait and the chain again.)
- Call `player.load` with the resolved URL, or with the original `audio_url` if resolving
  failed. In that fallback there is no pin and no sync request: exactly today's behaviour.
- Keep what the rest of the screen needs unchanged: `episode.audio_url` stays the original URL
  for anything that displays or identifies the episode.
- After a successful resolve, call `fetchAudioSync` **without waiting for it**: playback starts
  at once and the steps are applied when they arrive (state, keyed to the episode and the pinned
  URL; ignore a late answer for a previous episode or pin).
- **Ask again when the copy couldn't be measured this time.** An answer of `unknown`,
  `timeout`, `network`, `http_429` or any `http_5xx` is treated like any failed answer (no
  steps, not measured), and the same pin is asked again after 5 s, 20 s and 60 s
  (`SYNC_RETRY_DELAYS_MS`): at most 4 requests per pin, far inside the endpoint's 60 a minute.
  `aligned`, `unavailable`, `invalid` and any other `http_4xx` end it. Each request gets a
  fresh token. Replacing the pin (re-pin, fallback, another episode) or leaving the player
  drops a pending one. Why: the server measures with a few dozen small range requests to the
  CDN inside an 8 s budget; now and then one stalls and the answer is `unknown`, while a rerun
  minutes later is clean (production checks, 2026-12-08: 2 stalled measurements in 17). The
  server doesn't cache that failure, and asking once left the transcript uncorrected for the
  pin's whole life. A later `aligned` applies like the first answer would have, except that it
  never moves the playhead (see Resume in §5).

**A pinned URL expires.** Megaphone's final URL carries a `timetoken` and stops working after a
while; the backend task is measuring how long. Today the player just re-requests the original
URL, so pinning must not turn a long pause into a dead player:

- Remember when the pin was made. Constant `PIN_MAX_AGE_MS`, default 60 minutes.
- When the listener presses play after a pause, seeks, or the app returns to the foreground
  with the pin older than that, **re-pin** before continuing: resolve again, swap the source,
  re-run the sync request, and carry the position across as
  `toListenerTime(toTranscriptTime(position, oldSteps), newSteps)` (use the old steps until the
  new ones arrive, then correct once if the listener has not seeked since). This only when the
  old copy was measured `aligned`; otherwise the new copy starts at the same listener position,
  with nothing to correct. Not on foreground while the listener wants it playing (it may only
  be buffering).
- A re-pin must keep the playback speed, whether it was playing, and the `engaged` flag.
  `load()` resets those today, so add a dedicated `repin(url, startPosition)` to the hook
  rather than calling `load()`.
- Never re-pin while audio is playing normally: an open connection keeps working.
- Also handle the reactive case: if playback stalls or fails on a pinned URL (expo-audio's
  status has no error field; find what it does report on a 403 mid-stream on each platform, for
  example `playbackState` / `isLoaded` dropping while it should be playing), re-pin once. If you
  can't detect it reliably, say so in your report and rely on the age rule.
- If a re-pin's resolve fails and the copy has failed (the reactive case, or a player that
  reports a failure), fall back to the original URL with no steps. If the re-pin was only for
  age (play, seek, foreground), the copy was only presumed expired: keep it, carry out the seek
  or play on it, and don't re-pin for age again for 60 s. A copy that has really expired then
  fails, and the reactive case takes over.

### 4. Apply the shift (`app/player.tsx`)

Derive once per render: `transcriptTime = toTranscriptTime(player.position, steps)`.

- `TranscriptPanel currentTime={transcriptTime}` (around line 987).
- Phrase-back (around line 846): `segmentRewindTarget(segments, transcriptTime)`, then
  `player.seek(toListenerTime(target, steps))`. At a step whose shift goes down that can land
  at or after the listener's position; if it isn't at least 0.5 s back (or as far back as the
  phrase is in the transcript, if less), skip back 15 s instead.
- Questions (around line 677): `timestamp: transcriptTime`. The backend already treats it as
  transcript time. This covers discussion follow-ups, which use the same call.
- **Find every other place** where a player position meets a transcript time and convert it,
  in the right direction: tapping a segment or a History item to seek (transcript → listener),
  the current-segment lookup for explanations or hold-to-peek, anything that reads a question's
  stored `timestamp` to jump back. List what you found in your report, including places you
  judged need no change.
- The scrubber, skip ±, the lock screen and the displayed time stay in **listener time**.
  They describe the audio the listener actually has.
- When the steps arrive mid-playback the transcript may jump once to the right line. That is
  expected. Make sure nothing else reacts badly to it (auto-scroll, an open explanation).

### 5. Progress (`hooks/use-playback-progress.ts`, `services/playback-progress.ts`, `services/api.ts`)

- Save `transcript_position` next to `position` on every server save, and `transcriptPosition`
  in the device copy (`SavedProgress`, optional field; old stored values without it stay valid).
  It is `null` (left out of the device copy) until the copy that is playing was measured
  `aligned`; measured with no steps, it equals `position`. A save also happens when only the
  transcript position changed (by 1 s or more, or between `null` and a number).
- Read it back from the server (`fromServer`) and the device.
- **Resume:** the copy this session pinned may differ from the one the position was saved on.
  If the saved progress has a transcript position, start at
  `toListenerTime(transcriptPosition, steps)`. The steps come from the sync request, which is
  not awaited, so: start at the saved `position` as today, and when the steps arrive, if the
  listener has not seeked yet and the corrected start differs by more than 2 s from where the
  session started, seek once to the corrected place (keeping play/pause state). Only the first
  answer for the pin decides this, whatever it says: an `aligned` after a retry (§3) can come a
  minute or more into listening, and then the transcript moves to the right line but the audio
  stays where it is. The same holds for the correction after a re-pin.
- `resumePosition`, `isFinished` and the episode-list progress bars keep using `position` and
  `duration`.

### 6. Analytics (PostHog, the existing client)

- `audio_pinned`: `episode_id`, `redirected` (bool), `host` (of the resolved URL), `ms`,
  `ok` (bool), `repin` (bool).
- `audio_sync`: `episode_id`, `status`, `steps` (count), `max_shift_s`, `ms`, `attempt` (1–4).
  One event per request, retries included; `ms` is that request's own duration.

These are how we check on real devices that `response.url` really is the post-redirect URL on
both platforms. No URLs or query strings in the props, only the host.

## Checks

There is no test framework in this repo; don't add one.

- Verify the pure functions in `services/transcript-time.ts` with a throwaway script
  (`npx tsx`, kept out of the commit) and paste its output in your report. Cases:
  - no steps → identity both ways;
  - one negative step (`from: 843, shift: -49.737`): before, after, and the overlap (a position
    two regions could claim goes to the later one);
  - one positive step: before, after, and positions inside the gap map to the boundary;
  - two steps, including a second step with `shift: 0`;
  - `toTranscriptTime(toListenerTime(t)) === t` for `t` in every region (within 1e-9);
  - `toListenerTime` never returns a negative number.
- `parseContentRange`-style helper: `bytes 0-111465941/111465942` and `bytes 0-0/111465942` →
  111465942; `bytes 0-0/*`, a missing header and garbage → `null`.
- Gates, all green: `npx tsc --noEmit` and `npm run lint`.
- You can't run a device. Don't claim device behaviour you didn't see. In your report, list
  what must be checked by hand on Android and iPhone, in order.

## Out of scope

- The web client.
- Marking sponsor segments.
- Any change to the answer flow beyond the `timestamp` value.
- Version bump, build and release.

## Working rules

- Work on `feature/transcript-sync`; commit in logical steps; don't push, don't touch `main`.
- Update the endpoint table in `CLAUDE.md` with the new endpoint.
- In your final report list: what was built, the gate outputs, the script output, every
  position/transcript call site you found, anything in this spec you changed and why, and
  anything left undone.
