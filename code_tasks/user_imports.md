# Users add their own podcast episodes: mobile

Backend counterpart: `krashen-backend/code_tasks/user_imports.md`. The wire contract below is
pinned and identical in both files. Background, measurements and what Sergey has to do by hand:
`USER_IMPORTS_HANDOFF.md` in the project root.

Branch: `feat/user-imports` off `main`. Version `1.6.0` in `app.json`. One commit per step (M1 to
M6): M5 adds a native module, and everything before it must stay testable in the dev build that is
installed today.

## Why

A Pro user can now bring their own podcast: search any show, pick an episode, and Krashen prepares
it within a weekly allowance of audio minutes.

Preparing takes minutes, not seconds: about 7 for a half-hour episode, about 16 for a 75-minute
one, in two stages (a transcript, then explanations for every word in the user's language). Nobody
watches a spinner that long. So the whole design of the wait is:

1. **Say the price and the wait before the user commits.**
2. **Show two named steps with real progress,** never a bare spinner.
3. **Unlock the episode after step 1.** With the transcript the user can already listen and ask
   questions; that is a third of the way in.
4. **Tell the user they can leave, and make that true:** the state follows them to Home, survives
   a restart, and a notification arrives at the end.
5. **When something fails, say what, and that the minutes are back.**

## Decided (Sergey, 2026-12-20; do not re-litigate)

- **Pro only.** A free user can search; opening a show presents the paywall.
- **The phone searches Apple's directory itself** and sends the server only Apple's show id.
- **Minutes are the price.** Every episode shows its length as what it costs; the confirm sheet
  shows it against what is left this week. What the sheet shows is what is charged.
- **An episode longer than the minutes left can't be added.** The app says so with both numbers
  and the reset date.
- **Shows in Spanish, English, French, German and Greek only** (`me.import_languages`).
  Explanations in any language.
- **The episode opens as soon as its transcript is ready.** The explanations arrive while the user
  listens, and the words become tappable without reopening anything.
- **One notification per import, when it ends.** The permission is asked in the progress sheet,
  the first time something is being prepared, and nowhere else.
- **Shows a user adds are private to them** and come first in their podcast row.
- **The server owns every number:** minutes, estimates, progress. The app formats them and never
  computes its own.

## What exists today (read these first)

- `app/index.tsx`: Home. Podcast row, local search, the "Request a podcast" link (Crisp), the
  episode list, `handleEpisodeTap` (paywall, then the explanation language, then the player).
- `app/player.tsx`: loads its podcast and episode from `fetchPodcasts` + `fetchEpisodes`, so an
  episode must be in those lists to open. `useEpisodeData(episodeId, targetLanguage)` returns
  `refetch`. The explanation chip shows only when the episode has more than one language.
- `hooks/use-me.tsx`: `MeProvider`, the pattern to copy for the imports provider.
- `hooks/use-explanation-language.ts`: the user's explanation language, kept on the device.
- `hooks/use-paywall.ts`: `presentPaywall()`, already safe on Android (no billing there yet).
- `services/api.ts`: `fetchJSON` (reads `detail` only on a 403 today), `Me`, `Podcast`, `Episode`.
  `services/api-route.ts`: `apiFetch`, which every Krashen request must go through.
- `components/language-choice-modal.tsx`, `components/search-field.tsx`,
  `components/pulsing-dot.tsx`, `components/error-modal.tsx`: reuse them.
- `constants/languages.ts` (`LANGUAGES`, `getLanguageName`), `constants/device-locale.ts`.
- `locales/en.json`, `locales/es.json`: every string in both.

## Wire contract (pinned)

This section is identical in `krashen-backend/code_tasks/user_imports.md` and
`krashen-mobile/code_tasks/user_imports.md`. Change it in both or in neither.

Every endpoint takes a Clerk Bearer JWT. Everything is additive: apps up to 1.5.1 call none of the
new endpoints and ignore the new fields.

Refusals are `{"detail": {"code": "<code>", "message": "<English text>", ...extra}}`. The app
switches on `code` and writes its own text; `message` is for logs.

### Words

- **Import**: one user's request to have one episode prepared in one explanation language.
- **Minutes**: `ceil(episode.duration / 60)` from the feed's listed length, at least 1. This is the
  only unit the allowance is counted in. The number shown on the confirm sheet is the number
  charged; the server never charges more than the app sent as `expected_minutes`.
- **Week**: the same 7-day window as the question quota, anchored on the purchase
  (`subscription_anchor_at`).
- **Private podcast**: a show a user added. It never appears in the shared catalog. A user sees it
  once they have an import of one of its transcribed episodes.

### 1. `GET /api/me` gains five fields

```json
{
  "imports_enabled": true,
  "import_minutes_limit": 75,
  "import_minutes_left": 55,
  "import_resets_at": "2026-12-27T10:30:00+00:00",
  "import_languages": ["de", "el", "en", "es", "fr"]
}
```

- `imports_enabled`: the kill switch. When false the app shows no way to add anything, and every
  endpoint below answers `503 imports_disabled`.
- `import_minutes_limit`: the weekly allowance of a Pro user. Sent to free users too, for the
  paywall pitch.
- `import_minutes_left`: what the caller can still add this week. `0` for a free user.
- `import_resets_at`: when the week rolls over. `null` for a free user.
- `import_languages`: ISO 639-1 codes of the show languages Krashen can prepare, sorted.

### 2. `POST /api/imports/podcasts`: open a show found in Apple's directory

Request: `{"apple_id": 1154105909, "target_language": "ru"}`. `apple_id` is Apple's `collectionId`
from the search the phone ran itself. The server never accepts a feed URL from a client.

`200` with a **show page** (below), the first page of episodes. The show is created as a private
podcast if Krashen doesn't have it; if it does (catalog or private), that one is returned.

| Status | `code` | When |
|---|---|---|
| 403 | `pro_required` | The caller is not a Pro subscriber. |
| 404 | `podcast_not_found` | Apple doesn't know the id, or the show has no public feed. |
| 404 | `podcast_unavailable` | The show is delisted in Krashen. |
| 502 | `directory_unavailable` | Apple's lookup failed or is rate-limited. |
| 502 | `feed_unavailable` | The show's feed couldn't be fetched or parsed. |
| 503 | `imports_disabled` | The kill switch is off. |

### 3. `GET /api/imports/podcasts/{podcast_id}/episodes`: every episode of a show

Query: `target_language` (required), `q` (optional, title search), `cursor` (optional), `limit`
(optional, default 30, max 50). Works for catalog and private shows alike. Pro only.

`200` with a **show page**:

```json
{
  "podcast": {
    "id": "<uuid>",
    "title": "Invest Like the Best",
    "cover_url": "https://…" ,
    "description": "<plain text or null>",
    "language": "en",
    "is_private": true
  },
  "importable": true,
  "not_importable_reason": null,
  "minutes_limit": 75,
  "minutes_left": 55,
  "resets_at": "2026-12-27T10:30:00+00:00",
  "episodes": [
    {
      "id": "<uuid>",
      "title": "…",
      "published_at": "2026-12-12T08:00:00+00:00",
      "duration": 2070,
      "state": "available",
      "minutes": 35,
      "has_transcript": false,
      "unavailable_reason": null,
      "import_id": null
    }
  ],
  "next_cursor": "<opaque>"
}
```

- `importable` is false when the show's language is not in `import_languages` (or unknown); then
  `not_importable_reason` is `"language_not_supported"` and no episode can be added.
- Episodes are newest first. `next_cursor` is `null` on the last page. `q` matches the title,
  ignoring case and accents.
- `duration` is the feed's value in seconds, `null` when the feed gives none.
- `state`, for the caller and `target_language`, the first rule that applies:
  1. `in_progress`: the caller has an import of this episode that is not `ready` or `failed`.
     `import_id` is that import.
  2. `ready`: the episode has a transcript and explanations in `target_language`, and the caller
     can already open it (a catalog show, or the caller has an import of it). `minutes` is `0`.
  3. `unavailable`: it can never be added. `unavailable_reason` is `"length_unknown"` (no
     `duration`) or `"too_long"` (its minutes exceed `minutes_limit`). `minutes` is `null` for
     `length_unknown`.
  4. `available`: it can be added. `minutes` is what adding it costs now: `0` when its transcript
     and its explanations in `target_language` both exist already, otherwise the episode's minutes.
- `has_transcript`: the episode already has a transcript, so only explanations would be prepared
  and it can be listened to at once.
- "Not enough minutes left this week" is not a state. It is `available` with
  `minutes > minutes_left`, and the app says so.

Errors: `403 pro_required`, `404 podcast_not_found` (unknown or delisted), `503 imports_disabled`.

### 4. `GET /api/imports/quote`: what adding one episode costs and how long it takes

Query: `episode_id`, `target_language`. Read-only; called when the confirm sheet opens and again
when the language is changed in it.

```json
{
  "episode_id": "<uuid>",
  "target_language": "ru",
  "minutes": 35,
  "minutes_left": 55,
  "minutes_limit": 75,
  "resets_at": "2026-12-27T10:30:00+00:00",
  "can_add": true,
  "reason": null,
  "needs_transcript": true,
  "eta_seconds": 420,
  "listen_eta_seconds": 140
}
```

- `reason` when `can_add` is false: `not_enough_minutes`, `too_long`, `length_unknown`,
  `language_not_supported`, `too_many_in_progress`.
- `eta_seconds`: the server's estimate of the whole wait, queue included. `listen_eta_seconds`: the
  wait until the transcript is there and the episode can be opened; `0` when it already has one.
- `minutes` is `null` only with `length_unknown`.

Errors: `403 pro_required`, `404 episode_not_found` (unknown, or its show is delisted),
`503 imports_disabled`.

### 5. `POST /api/imports`: add an episode

Request: `{"episode_id": "<uuid>", "target_language": "ru", "expected_minutes": 35}`.
`expected_minutes` is the `minutes` the app showed.

- `201` with an **import** (below): created, minutes reserved, work queued. When nothing has to be
  prepared it is created `ready` with `charged_minutes: 0`.
- `200` with the existing import when the caller already has one of that episode and language that
  has not failed. Nothing is charged again.

| Status | `code` | Extra fields | When |
|---|---|---|---|
| 403 | `pro_required` | | Not a Pro subscriber. |
| 404 | `episode_not_found` | | Unknown episode, or its show is delisted. |
| 409 | `language_not_supported` | | The show's language is not in `import_languages`. |
| 409 | `length_unknown` | | The feed gives no duration. |
| 409 | `too_long` | `minutes`, `minutes_limit` | Longer than a whole week's allowance. |
| 409 | `not_enough_minutes` | `minutes`, `minutes_left`, `resets_at` | Not enough left this week. |
| 409 | `too_many_in_progress` | `limit` | The caller already has `limit` imports under way. |
| 409 | `price_changed` | `minutes` | It now costs more than `expected_minutes`. |
| 503 | `imports_disabled` | | The kill switch is off. |

### 6. `GET /api/imports`: the caller's imports, for the progress rows

`200`:

```json
{
  "imports": [
    {
      "id": "<uuid>",
      "status": "transcribing",
      "progress": 0.33,
      "eta_seconds": 380,
      "listen_eta_seconds": 95,
      "can_listen": false,
      "queue_position": null,
      "charged_minutes": 35,
      "target_language": "ru",
      "error_code": null,
      "created_at": "2026-12-20T18:02:11+00:00",
      "episode": {
        "id": "<uuid>",
        "title": "…",
        "duration": 2070,
        "published_at": "2026-12-12T08:00:00+00:00"
      },
      "podcast": {
        "id": "<uuid>",
        "title": "…",
        "cover_url": "https://…",
        "language": "en",
        "is_private": true
      }
    }
  ],
  "minutes_limit": 75,
  "minutes_left": 20,
  "resets_at": "2026-12-27T10:30:00+00:00"
}
```

- The list holds every import of the caller that was not dismissed and is either still under way
  or finished within the last 14 days. Newest first.
- `status`: `queued` → `transcribing` → `explaining` → `ready`, or `failed` from any of them. An
  import of an episode that already has a transcript skips `transcribing`.
- `progress`: the share of the **current stage** that is done, `0` to `1`, measured (audio seconds
  transcribed, segments explained), not estimated. `0` while `queued`, `1` when `ready`.
- `can_listen`: the episode has a transcript, so the player can open it and questions work. True
  from `explaining` on, and for a `failed` import whose `error_code` is `explanation_failed`.
- `eta_seconds`: estimated seconds until `ready`. `null` when `ready` or `failed`. It can reach `0`
  while the import is still under way: the app then says it is taking longer than usual.
- `listen_eta_seconds`: estimated seconds until `can_listen`. `0` once it is true; `null` when
  the import failed before that.
- `queue_position`: `1` means next. Only while `queued`.
- `error_code`, only when `failed`:

| `error_code` | Meaning |
|---|---|
| `audio_unavailable` | The audio file could not be downloaded from the show's host. |
| `audio_unsupported` | The file is not audio Krashen can read, or no speech was found in it. |
| `longer_than_listed` | The audio is far longer than the feed's listed length. |
| `explanation_failed` | The transcript is there; the explanations could not be prepared. |
| `timed_out` | It ran out of time. |
| `internal` | Anything else. |

- A `failed` import counts nothing against the minutes, whatever the stage it failed in.
- `minutes_left` here is the same number as `/api/me`'s, fresh.

Errors: `503 imports_disabled`. A free user gets `200` with whatever they added while they were
Pro.

### 7. `POST /api/imports/{import_id}/dismiss`

`204`. Removes the import from `GET /api/imports`. It changes nothing else: the episode stays
where it is and the minutes stay counted. Idempotent. `404 import_not_found` for an id that is not
the caller's.

### 8. `PUT /api/me/push-token` and `DELETE /api/me/push-token`

`PUT` body: `{"token": "ExponentPushToken[…]", "platform": "ios"}` (`ios` or `android`). `204`.
Registers the device for this user; a token that belonged to another user moves to this one.
`DELETE` body: `{"token": "ExponentPushToken[…]"}`. `204`, also when the token is unknown. The app
calls it on sign-out.

### 9. Push notifications the server sends

One per import, when it ends, to every device registered for the user.

| When | `title` | `body` | `data` |
|---|---|---|---|
| `ready` | the episode title | "Ready to listen" | `{"type": "import_ready", "import_id": "<uuid>", "url": "/player?podcastId=<uuid>&episodeId=<uuid>&targetLanguage=<code>"}` |
| `failed` | the episode title | "We couldn't prepare this episode. Your minutes are back." | `{"type": "import_failed", "import_id": "<uuid>", "url": "/"}` |

`body` is in the user's `ui_language` when that is `es`, otherwise English. No push is sent for an
import created `ready`.

### 10. Existing endpoints: same shapes, wider rules

- `GET /api/podcasts`: the catalog as today, plus the caller's private podcasts (those where they
  have an import of an episode that has a transcript). Each item gains `"is_private": false|true`.
  The response is now `Cache-Control: private, no-cache` with `Vary: Authorization`; the ETag and
  the `304` stay.
- `GET /api/podcast/{id}/episodes`: unchanged for a catalog show. For a private podcast: only the
  transcribed episodes the caller has an import of; `[]` for anyone else. Same cache headers as
  above.
- `GET /api/episode/{id}/data` and `POST /api/episode/{id}/audio-sync`: an episode of a private
  podcast answers `404` (as if it had no transcript) unless the caller has an import of it. The Pro
  rule is unchanged: imports are not `is_free`, so a lapsed subscriber gets `403 pro_required`.
- An episode added to a **catalog** show needs no rule: once it has a transcript, it is in the
  catalog for every Pro user, like one an admin transcribed.
- `/api/demo/*` never returns a private podcast.

## The flow, screen by screen

### Where it starts (Home)

All of this only for a signed-in user with `me.imports_enabled === true`. Otherwise Home is
exactly as today, "Request a podcast" included.

- The line under the podcast row becomes "Can't find your podcast? **Add any podcast**" and opens
  `/add-podcast`.
- When the local search finds nothing, the button becomes "Search all podcasts" and opens
  `/add-podcast?q=<the query>`, which searches at once. Keep the `podcast_search_no_results` event.
- Under the episode list of a selected podcast: a link "More episodes from this show", opening
  `/add-podcast?podcastId=<id>`.
- Private podcasts (`is_private`) sort first in the podcast row.

### Add a podcast (`app/add-podcast.tsx`)

**Search.** A search field with focus, and under it, until something is typed, two lines: what
this is (`imports.searchIntro`) and which show languages work (`imports.languagesHint`, from
`me.import_languages` through `getLanguageName`).

- The phone calls Apple directly with plain `fetch`, not `apiFetch`:
  `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=25&country=<cc>&term=<query>`.
  `<cc>` is the device region (`getLocales()[0]?.regionCode`, lowercased), `us` if there is none.
- Wait 400 ms after the last keystroke, at least 2 characters, and abort the request in flight
  when a new one starts.
- A pasted Apple Podcasts link (`podcasts.apple.com/…/id<digits>`) is looked up instead:
  `https://itunes.apple.com/lookup?id=<digits>&entity=podcast`.
- From each result with `kind === "podcast"` and a `feedUrl`: `collectionId`, `collectionName`,
  `artistName`, `artworkUrl100`, `trackCount`. Results without a `feedUrl` are dropped.
- A row: artwork, title, author, episode count.
- HTTP 403 or 429 from Apple: `imports.searchBusy`. Any other failure: `imports.searchFailed`.

**Opening a show.** A free user gets the paywall here; if they buy, `refetchMe()` and carry on.
Then `POST /api/imports/podcasts` with the `collectionId` and the explanation language (see "Which
language"). While it loads (it can take a few seconds the first time: the server fetches the
feed), show the artwork and title already known with a spinner under them, not an empty screen.

- `podcast_not_found`: `imports.noFeed`. `podcast_unavailable`: `imports.showUnavailable`.
  `directory_unavailable`, `feed_unavailable`, network: `imports.openFailed` with a retry.
- With `?podcastId=` the screen skips the search and calls the GET for that show.

**The show page.** Cover, title, language. For a private show the line `imports.privateNote`. A
pill with the allowance: "55 of 75 min left this week", and "Resets Sat, 27 Dec" under it. Under
the pill, the language the page is priced in, "Explanations in Russian", and "Change", which opens
`LanguageChoiceModal` with every language; the pick is saved like a pick in the player, and the
list is cleared and fetched again in it (added 2026-12-22: without the line, a language saved
long ago priced the page with no way to see why). A search field for episodes (400 ms, sent as
`q`). The list, loading the next page with
`next_cursor` as the user nears the end.

Each episode row: title (2 lines), date and length as on Home, and on the right, by `state`:

| `state` | The row shows | Tap |
|---|---|---|
| `available`, `minutes > 0`, no transcript | "Add · 35 min" | The confirm sheet. |
| `available`, `minutes > 0`, `has_transcript` | "Add Russian explanations · 35 min" | The confirm sheet. |
| `available`, `minutes === 0` | "Add" | The confirm sheet (it says it uses no minutes). |
| `in_progress` | A pulsing dot and the stage, from the imports provider | The progress sheet. |
| `ready` | A cyan check and "Ready" | The player. |
| `unavailable` | Muted: `imports.lengthUnknown` or `imports.tooLong` | Nothing. |

An `available` episode that costs more than `minutes_left` looks the same; the confirm sheet
explains. After an import is created or changes, refetch the page the row is on.

**A show that can't be prepared** (`importable: false`): no episode list. `imports.notSupportedTitle`,
`imports.notSupportedBody`, and a button "Ask us to add it" that opens the Crisp chat as
`handleRequestPodcast` does today, with the show's title.

### The confirm sheet (`components/import-confirm-sheet.tsx`)

A bottom sheet. It opens at once with what the row already knows, and calls
`GET /api/imports/quote` for the rest; it calls it again whenever the language is changed.

1. The episode title.
2. **The price:** "Uses 35 of your 55 min this week". With `minutes === 0`: "Already prepared.
   Uses no minutes."
3. **The language:** "Explanations in Russian" and "Change", which opens `LanguageChoiceModal`
   over the whole `LANGUAGES` list.
4. **The wait:** "Ready in about 7 minutes. You can start listening after about 2 minutes." With a
   transcript already there (`needs_transcript: false`): "You can listen right away. Explanations
   are ready in about 5 minutes." With nothing to prepare: "Ready right away."
5. The button "Add episode", disabled until the quote is in.

When `can_add` is false the button stays disabled and line 2 turns orange with the reason:
`not_enough_minutes` ("This episode is 70 min and you have 55 min left. Your minutes reset
Saturday."), `too_long`, `too_many_in_progress`, `length_unknown`, `language_not_supported`.

On "Add episode": `POST /api/imports` with the quote's `minutes` as `expected_minutes`.

- `201` or `200`: save the language with `saveExplanationLanguage`, refresh the imports provider,
  close the sheet. A `ready` import opens the player; any other opens the progress sheet.
- `price_changed`: fetch the quote again and show the new price; the user confirms again.
- `not_enough_minutes` and the other 409s: show them in the sheet as above.
- `pro_required`: the paywall.

**Which language.** The first of: the saved explanation language (`useExplanationLanguage`),
`me.response_language`, the device language (`getDeviceLanguageCode`), `en`.

### The progress sheet (`components/import-progress-sheet.tsx`)

It is driven only by the import's id and the imports provider, so it shows the same thing wherever
it is opened: after "Add episode", from an `in_progress` row, from Home.

```
[cover]  Episode title
         Show title

 ●  Transcribing                       ━━━━━━━━░░░░░░░░
 ○  Explanations in Russian

 About 6 minutes left
 You can start listening in about 1 minute.

 You don't have to wait here. It keeps going if you close the app.
 [ Notify me when it's ready ]

                                              [ Done ]
```

By `status`:

- **`queued`:** both steps pending. "Waiting to start", and with `queue_position > 1`,
  "2 episodes ahead of yours". The time line as below.
- **`transcribing`:** step 1 active with its bar; step 2 pending.
- **`explaining`:** step 1 done ("Transcript ready", a check); step 2 active with its bar. The
  second line becomes "You can listen and ask questions now. Words become tappable in about 4
  minutes." and the primary button becomes **Start listening** (the player). "Done" stays as the
  secondary.
- **`ready`:** both steps done. "Ready". The button is **Listen**. No "you can leave" line.
- **`failed`:** the title "This episode couldn't be prepared", one sentence by `error_code` (the
  table in Copy), then "Your 35 min are back." (not shown when `charged_minutes` is 0). With
  `explanation_failed` also "You can still listen and ask questions." and a **Listen** button.
  "Try again" starts the confirm sheet for the same episode and language. Closing the sheet
  dismisses the import.

Rules:

- **The time line** is `eta_seconds`: "About 6 minutes left". At `0` while not finished:
  "This is taking longer than usual. It's still going." Never a countdown in seconds, never a
  percentage.
- **The bar** shows `progress` of the active step. Animate toward each new value. Between server
  updates the bar may creep forward at the pace `eta_seconds` implies, so it visibly lives, but
  never more than a tenth of the bar past the last server value, and never to the end. The server
  value always wins, also when it is lower.
- **A pulsing dot** (`PulsingDot`) on the active step.
- **"You don't have to wait here"** is on screen from the first second, in `queued`,
  `transcribing` and `explaining`.
- **The notification button** is described in M5. Until M5 it is absent.
- "Done" only closes the sheet. Nothing is cancelled; there is no cancel.

### Home while something is being prepared

Above the language picker, a block with one row (`components/import-row.tsx`) per import from the
provider. No heading when it is empty; no block at all.

A row: the show's cover (40 pt), the episode title on one line, a status line, and under an active
one a thin bar that follows the same rules as the sheet's.

| Import | Status line | Tap |
|---|---|---|
| `queued` | "Waiting to start · about 9 minutes" | The progress sheet. |
| `transcribing` | "Transcribing · about 6 minutes left" | The progress sheet. |
| `explaining` | "Ready to listen · explanations in about 4 minutes" (cyan) | The player. |
| `ready` | "Ready to listen" (cyan, with a check) | The player, and dismiss. |
| `failed` | "Couldn't be prepared" (orange) | The progress sheet, which dismisses on close. |

`ready` and `failed` rows carry a small × that dismisses without opening
(`POST /api/imports/{id}/dismiss`). When `eta_seconds` is `0` on an active row, the time part reads
"taking longer than usual".

### The player during step 2

The player needs no new route parameter. From the provider it finds an import of its episode that
is under way.

- If the route gave no `targetLanguage`, or one the episode has no explanations in, use the
  import's `target_language`. `fetchEpisodeData` then returns the transcript with no explanations,
  which the player already handles.
- A banner (`components/import-banner.tsx`) sits above the transcript: "Russian explanations are
  on the way, about 4 minutes. You can listen and ask questions now." with the thin bar. At
  `eta_seconds === 0`: `imports.banner.longer`.
- When the import becomes `ready`: call `refetch()` of `useEpisodeData`, reload the episode's
  metadata so the explanation chip knows the new language, switch the banner to "Explanations are
  ready. Tap any word." for 4 seconds, then remove it and dismiss the import.
- When it becomes `failed`: "The explanations couldn't be prepared. Your minutes are back." with
  "Try again" (the confirm sheet). The transcript and questions keep working.

The banner never covers the transcript and never blocks playback or Ask.

### Profile

For a Pro user, under the questions line: "55 of 75 podcast minutes left this week"
(`me.import_minutes_left`, `me.import_minutes_limit`).

## Copy (English; add the same keys to `es.json`, in the register `es.json` already uses)

```json
"imports": {
  "title": "Add a podcast",
  "addAnyPodcast": "Add any podcast",
  "searchAll": "Search all podcasts",
  "moreEpisodes": "More episodes from this show",
  "searchPlaceholder": "Search any podcast",
  "searchIntro": "Find a show you already listen to. Krashen prepares it one episode at a time: first a transcript you can follow, then an explanation for every word.",
  "languagesHint": "Works with shows in {{languages}}.",
  "noResults": "No podcasts found for “{{query}}”.",
  "searchBusy": "Apple's podcast search is busy. Try again in a minute.",
  "searchFailed": "The search didn't go through. Check your connection and try again.",
  "noFeed": "This show has no public feed, so Krashen can't add it.",
  "showUnavailable": "This show isn't available in Krashen.",
  "openFailed": "This show couldn't be opened.",
  "retry": "Try again",
  "privateNote": "Only you see the shows you add.",
  "minutesLeft": "{{left}} of {{limit}} min left this week",
  "resetsOn": "Resets {{date}}",
  "searchEpisodes": "Search episodes",
  "noEpisodesMatch": "No episodes match.",
  "add": "Add",
  "addMinutes": "Add · {{minutes}} min",
  "addExplanations": "Add {{language}} explanations · {{minutes}} min",
  "ready": "Ready",
  "lengthUnknown": "Length not listed. It can't be added yet.",
  "tooLong": "{{minutes}} min, more than a week's {{limit}}",
  "notSupportedTitle": "Not yet for {{language}} shows",
  "notSupportedTitleUnknown": "Not yet for this show",
  "notSupportedBody": "Krashen explains every word of an episode, and so far it can do that for shows in {{languages}}.",
  "askUs": "Ask us to add it",
  "profileMinutes": "{{left}} of {{limit}} podcast minutes left this week",
  "time": {
    "underMinute": "less than a minute",
    "minutes_one": "about {{count}} minute",
    "minutes_other": "about {{count}} minutes"
  },
  "confirm": {
    "title": "Add this episode?",
    "uses": "Uses {{minutes}} of your {{left}} min this week",
    "free": "Already prepared. Uses no minutes.",
    "explanationsIn": "Explanations in {{language}}",
    "change": "Change",
    "eta": "Ready in {{total}}. You can start listening after {{listen}}.",
    "etaExplanationsOnly": "You can listen right away. Explanations are ready in {{total}}.",
    "etaInstant": "Ready right away.",
    "add": "Add episode",
    "notEnough": "This episode is {{minutes}} min and you have {{left}} min left. Your minutes reset {{date}}.",
    "tooLong": "This episode is {{minutes}} min, more than the {{limit}} min you can add in a week.",
    "tooMany": "{{limit}} episodes are already being prepared. Add this one when one of them is ready.",
    "lengthUnknown": "This episode's length isn't listed, so it can't be added yet.",
    "notSupported": "Krashen can't prepare shows in this language yet.",
    "failed": "The episode couldn't be added. Try again."
  },
  "progress": {
    "queued": "Waiting to start",
    "ahead_one": "{{count}} episode ahead of yours",
    "ahead_other": "{{count}} episodes ahead of yours",
    "transcribing": "Transcribing",
    "transcribed": "Transcript ready",
    "explaining": "Explaining every word in {{language}}",
    "explainingPending": "Explanations in {{language}}",
    "explained": "Explanations ready",
    "timeLeft": "{{time}} left",
    "listenIn": "You can start listening in {{time}}.",
    "listenNow": "You can listen and ask questions now. Words become tappable in {{time}}.",
    "longer": "This is taking longer than usual. It's still going.",
    "leave": "You don't have to wait here. It keeps going if you close the app.",
    "notifyAsk": "Notify me when it's ready",
    "notifyOn": "You'll get a notification when it's ready.",
    "startListening": "Start listening",
    "listen": "Listen",
    "done": "Done",
    "readyTitle": "Ready",
    "failedTitle": "This episode couldn't be prepared",
    "minutesBack": "Your {{minutes}} min are back.",
    "stillListen": "You can still listen and ask questions.",
    "tryAgain": "Try again",
    "error": {
      "audio_unavailable": "The audio file couldn't be downloaded from the podcast's host.",
      "audio_unsupported": "The audio is in a format Krashen can't read.",
      "longer_than_listed": "The episode is much longer than its listed length.",
      "explanation_failed": "The explanations couldn't be prepared.",
      "timed_out": "It took too long, and we stopped it.",
      "internal": "Something went wrong on our side."
    }
  },
  "row": {
    "queued": "Waiting to start · {{time}}",
    "transcribing": "Transcribing · {{time}} left",
    "explaining": "Ready to listen · explanations in {{time}}",
    "ready": "Ready to listen",
    "failed": "Couldn't be prepared",
    "longer": "taking longer than usual",
    "dismiss": "Dismiss"
  },
  "banner": {
    "preparing": "{{language}} explanations are on the way, {{time}}. You can listen and ask questions now.",
    "longer": "{{language}} explanations are taking longer than usual. You can listen and ask questions now.",
    "ready": "Explanations are ready. Tap any word.",
    "failed": "The explanations couldn't be prepared. Your minutes are back."
  }
}
```

`{{time}}` always comes from one function, `formatEta(seconds, t)` (`services/eta.ts`): under 50
seconds is `time.underMinute`, otherwise `Math.ceil(seconds / 60)` through `time.minutes`. An
unknown `error_code` shows `error.internal`. Dates (`resetsOn`, `notEnough`) use
`toLocaleDateString(i18n.language, { weekday: 'short', day: 'numeric', month: 'short' })`.

## Steps

### M1. API layer and the imports provider

- `services/api.ts`: `Podcast.is_private?: boolean`; the five new `Me` fields, all optional (an
  older server sends none, and then the feature is off). `fetchJSON` reads `detail` from the body
  of **every** failed response, not only a 403, and `ApiError.detail` gains the extra fields
  (`minutes`, `minutes_left`, `minutes_limit`, `resets_at`, `limit`).
- `services/imports.ts`: types and functions for sections 2 to 7 of the contract, all through
  `apiFetch`, and the two Apple calls through plain `fetch`.
- `hooks/use-imports.tsx`: `ImportsProvider`, mounted inside `MeProvider` in `app/_layout.tsx`,
  and `useImports()`. It holds the list and the allowance from `GET /api/imports`.
  - It fetches when the user signs in, when the app returns to the foreground, and after any
    import is created or dismissed. It clears on sign-out.
  - While any import is `queued`, `transcribing` or `explaining`, and the app is active, it polls
    every 5 seconds. With none, no timer runs at all.
  - After 5 failed polls in a row it slows to every 30 seconds until one succeeds. A failed poll
    keeps the last data on screen.
  - It compares each poll with the one before. When an import becomes listenable (`can_listen`
    turns true), `ready` or `failed`, it bumps a `catalogVersion` counter and calls `refetchMe()`.
    Home refetches its podcasts and episodes when `catalogVersion` changes: this is what makes the
    new show appear and the player able to find the episode.
  - It exposes `imports`, the allowance, `refresh()`, `add(...)`, `dismiss(id)`, `catalogVersion`.
  - Nothing is polled when `me.imports_enabled` is not true.

### M2. Add a podcast

`app/add-podcast.tsx` with its `Stack.Screen`, the three Home entry points, private shows first.

### M3. Confirm and progress sheets

The two sheets and `formatEta`. Rows on the show page reflect the provider.

### M4. Home rows, the player banner, Profile

`components/import-row.tsx`, `components/import-banner.tsx`, the player's use of the import, the
Profile line.

### M5. The notification (native change: needs a new build)

- `npx expo install expo-notifications` (it picks the version for SDK 54). Add
  `"expo-notifications"` to `plugins` in `app.json`. No background mode is needed.
- Check the installed version's own types and docs before writing calls: Expo's website now
  documents a newer SDK. In particular, how the last tapped notification is read
  (`useLastNotificationResponse` or `getLastNotificationResponseAsync`) and the fields
  `setNotificationHandler` returns (`shouldShowBanner` / `shouldShowList` in recent versions).
- `services/push.ts`:
  - Android: create the channel `imports` ("Episodes you added", default importance) before asking
    for a token; on Android 13+ the system prompt does not appear until a channel exists.
  - The token: `getExpoPushTokenAsync({ projectId })` with the project id from
    `Constants.expoConfig.extra.eas.projectId`. Then `PUT /api/me/push-token`.
  - Every failure here is caught and reported to PostHog (`push_register_failed`); it must never
    surface to the user or break the import. On Android there is no Firebase setup yet, so the
    token call will fail there until Sergey adds one: that is expected.
- **Asking.** In the progress sheet, while the import is under way:
  - permission not yet asked: the button "Notify me when it's ready". A tap asks the system, and
    on yes registers the token and the line becomes "You'll get a notification when it's ready.";
  - already granted: that line, no button;
  - denied: neither.
  Never ask anywhere else, and never at launch.
- **Keeping the token fresh.** At launch, if signed in and permission is already granted, get the
  token and `PUT` it again.
- **Sign-out.** `DELETE /api/me/push-token` before Clerk's `signOut()`, where the profile drawer
  signs out; after it there is no token to call with. Best-effort.
- **In the foreground** a notification shows as a banner, with sound, no badge.
- **A tap** (also one that starts the app): in `app/_layout.tsx`, read `data.url` and
  `router.push` it, only when it is a string that is `/` or begins with `/player?`.
- Simulators can receive pushes (Xcode 14 and later), but the dev build on the simulator and on
  Sergey's iPhone must be rebuilt first. Say so in your report; don't try to build it.

### M6. Explanations in another language, from the player (cut this first if short of time)

For a signed-in Pro user with `imports_enabled`, the explanation chip is always shown, and its
picker ends with a row "Another language…". Choosing it opens `LanguageChoiceModal` over
`LANGUAGES`, then the confirm sheet for this episode and that language. After "Add episode" the
player stays open and the banner takes over; when the import is ready the player switches to the
new language. Nothing else depends on this step.

## Analytics (PostHog, existing `posthog?.capture`)

- `import_search`: `query_length`, `results`, `via` (`text` or `link`). Not the query text.
- `import_podcast_opened`: `source` (`search`, `home_link`, `search_empty`, `more_episodes`),
  `is_private`, `importable`.
- `import_paywall`: shown to a free user opening a show; `purchased`.
- `import_confirm_shown`: `minutes`, `minutes_left`, `can_add`, `reason`, `target_language`.
- `import_started`: `minutes`, `target_language`, `needs_transcript`.
- `import_blocked`: `reason` (every refusal the user actually saw).
- `import_listen_early`: the player opened while the import was `explaining`.
- `import_opened_ready`: `source` (`push`, `home_row`, `sheet`, `show_page`).
- `import_dismissed`: `status`.
- `push_permission`: `result` (`granted`, `denied`), and `push_register_failed`: `platform`,
  `message`.

## Privacy text

Add to the privacy policy in both locales (`privacy.content`), and set its "Last updated" date:

- Under "What we collect": **Podcasts you add.** When you search for a podcast to add, the text you
  type goes from your device straight to Apple's podcast directory, which returns the list of
  shows. We store which shows and episodes you add.
- Under "What we collect": **Notifications.** If you allow notifications, we store a push token for
  your device. We use it, through Expo's push service and Apple's or Google's, to tell you when an
  episode you added is ready.
- Under "Who we share it with": **Apple** (podcast directory search) and **Expo** (delivery of
  notifications).

The web copy of the policy (`krashen-web/src/content/privacy.*.md`) gets the same three additions;
the handoff lists it as its own small task.

## Quality gates (all must pass before you report done)

```bash
npx tsc --noEmit
npm run lint
```

There is no test framework. In your report, list which of the screens and states you could run in
the simulator against a backend and which you could not; do not claim a state works that you did
not see.

## Traps

- **Apple's search goes through `fetch`, everything else through `apiFetch`.** `apiFetch` adds the
  fallback route to Krashen's relay; sending Apple's URL through it is wrong.
- **The React Compiler is on.** Don't hand-roll memoisation that fights it, and don't mutate props
  or state.
- **No timer may outlive its reason.** The poll stops when nothing is under way, when the app is in
  the background, and on sign-out. A poll every 5 seconds forever is a battery bug.
- **The player finds its episode in `fetchPodcasts` and `fetchEpisodes`,** which it calls itself
  when it opens. The server lists an added episode only once it has a transcript, so navigate to
  the player only for an import whose `can_listen` is true; before that the player opens empty.
- **`expo-notifications` is a native module.** Once M5's code is imported, a dev build without it
  crashes at launch. That is why M5 is its own commit.
- **Typed routes are on.** Add the screen so `router.push('/add-podcast')` type-checks.
- **Strings:** every one in `en.json` and `es.json`. No text in components.
- **Don't draw a spinner where a step and a time can be shown.**

## Out of scope

- Cancelling an import. Dismissing hides it; the work goes on and the minutes stay counted.
- A list of everything the user ever added, beyond the rows on Home.
- Adding from the web app.
- Explanations that appear segment by segment while they are generated.
- A paywall change in code: the paywall is designed in the RevenueCat dashboard (see the handoff).
