# Discussions and listen-to-answer: mobile

Backend counterpart: `krashen-backend/code_tasks/discussions_and_listen.md`. The wire contract below
is pinned and identical in both files. Background, measurements and costs:
`DISCUSSIONS_AND_VOICE_HANDOFF.md` in the project root.

Three pieces of work, in this order:

1. **Step 0, the playback test**, on `spike/tts-stream-playback`. Throwaway code. Only its results
   file is kept.
2. `feat/discussions` (off `main`): Part 1. Needs the backend's Part 1 deployed.
3. `feat/listen-to-answer` (off `main` once Part 1 is merged): Part 2. Needs the backend's Part 2
   deployed, and the result of Step 0.

Both parts ship in one app release.

## Decided (Sergey, 2026-12-03; do not re-litigate)

- **The mic continues the discussion that is on screen.** Ask while a discussion is open is a
  follow-up to it. Ask from the transcript starts a new one. A discussion opened from History is
  continued the same way.
- **The discussion takes the transcript's place. It is not a modal.** The row with Back, Play and
  Ask stays where it is, and that Ask is the follow-up. There is one Ask button and one recording
  UI. The answer modal goes away.
- **Play on the episode brings the transcript back.** A discussion is on screen only while the
  episode is paused.
- **Listen sits in a strip at the top of the discussion,** right under the Ask row. It reads the
  newest answer. Older answers each have a small speaker icon.
- **Speech plays on demand only.** Nothing ever starts it but a tap.
- **Speech is for Pro subscribers.** A free user sees Listen, and a tap opens the paywall.
- **Speech belongs to the moment of the answer.** Listen is offered only on answers that arrived in
  the open panel. Turns loaded from History have no Listen control. The server refuses anything
  older than 24 hours anyway.
- **The backend can switch speech off.** When `/api/me` doesn't say `speech_enabled: true`, no Listen
  control is drawn anywhere, as if the feature didn't exist.
- **Every follow-up counts as a question,** for the weekly cap and for the 3 free questions.

## Wire contract (pinned)

All endpoints take a Clerk Bearer JWT. Everything here is additive: apps up to 1.3.0 send none of
the new fields and ignore the new ones.

### 1. `POST /api/ask/stream` gains an optional form field

`conversation_id` (UUID, optional), next to `episode_id`, `timestamp`, `response_language`,
`question_audio`.

- **Absent:** the question starts a new conversation.
- **Present:** the question is a follow-up in that conversation. The answer is written with the
  conversation's last 10 turns as context.
- **Present but not a conversation of this user for this `episode_id`:** `404` with
  `{"detail": {"code": "conversation_not_found", "message": "Discussion not found."}}`. This is an
  ordinary HTTP error before the stream starts, like the 401, 403, 400 and 413 that exist today. It
  is checked before the upload is read, so no speech-to-text is paid for.

The events are unchanged except `done`, which gains two fields:

| Event | `data` |
|---|---|
| `question` | `{"text": "<transcribed question>"}` |
| `delta` | `{"text": "<next piece of the answer>"}` |
| `done` | `{"answer": "<the full answer>", "question_id": "<uuid>" or null, "conversation_id": "<uuid>" or null}` |
| `error` | `{"code": "<code>", "message": "<English text>"}` |

- `question_id` and `conversation_id` are both strings when the turn was saved and counted.
- Both are `null` when nothing was saved: the canned answers (nothing heard, no context at that
  moment, the model returned nothing). The client keeps the conversation it already has.
- A conversation exists only once it has a saved turn. A failed first question leaves nothing.
- Everything else in `code_tasks/streaming_answers.md` still holds.

### 2. `POST /api/ask` (apps up to 1.2, and the web client)

Same request. Each call starts a new one-turn conversation. The JSON response gains the same two
nullable fields, `question_id` and `conversation_id`, next to `question` and `answer`.

### 3. `GET /api/episode/{episode_id}/questions`

Unchanged in shape and order: every saved turn of the caller in that episode, newest first.
Follow-up turns appear in it like any other question.

### 4. `GET /api/episode/{episode_id}/conversations` (new)

The caller's conversations in that episode. `200` with a JSON array, the most recently continued
conversation first:

```json
[
  {
    "id": "<uuid>",
    "created_at": "<ISO 8601>",
    "last_question_at": "<ISO 8601>",
    "questions": [
      {
        "id": "<uuid>",
        "moment": 312.4,
        "question": "<transcribed question>",
        "answer": "<the answer, Markdown>",
        "created_at": "<ISO 8601>"
      }
    ]
  }
]
```

- `questions` are the conversation's turns, oldest first. There is always at least one.
- `answer` is always a string here.
- `moment` is the playback position in seconds when that turn was asked.
- `last_question_at` is the `created_at` of the last turn.
- No pagination. An unknown episode, or one with no conversations, gives `[]`.

### 5. `GET /api/questions/{question_id}/speech` (new)

The answer to one of the caller's saved questions, read aloud. For Pro subscribers only, and only
for 24 hours after the question was asked. `200`, `Content-Type: audio/mpeg`,
`Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`. The body is one complete MP3
file, in one of two forms:

- **While the audio is being generated** (the first request for that answer, and any request that
  arrives before generation ends): the bytes are sent as they are produced, with chunked transfer
  encoding and no `Content-Length`. A `Range` header is ignored. The first byte comes after about
  1 s and the last after about 4 s.
- **Once it is stored:** `Content-Length` and `Accept-Ranges: bytes`. A single `Range: bytes=a-b`
  gets a `206` with `Content-Range`.

Both forms carry the same bytes. The audio is generated at most once per answer; every later
request is a replay. The file is deleted 24 hours after the question was asked. Listening never
counts against the question quota.

Errors are JSON and are sent before any audio byte:

| Status | `detail.code` | When |
|---|---|---|
| 401 | (as everywhere) | No valid token. |
| 503 | `speech_unavailable` | Speech is switched off (nothing plays, stored or not), or the audio store is full (answers already stored still play). |
| 403 | `pro_required` | The caller is not a Pro subscriber. Same shape as the other `pro_required` errors. |
| 404 | `question_not_found` | No saved question with that id belongs to the caller. |
| 410 | `speech_expired` | The question was asked more than 24 hours ago. |
| 429 | (rate limiter) | More than 30 requests a minute from one user. |
| 502 | `speech_failed` | Generation failed before the first byte. Retrying is fine. |

When several apply, the first row in this table wins.

If generation fails after audio has started, the connection closes early and nothing is kept. The
next request starts over.

The client authenticates with the `Authorization` header on the audio request itself and gets a
fresh token for every play. There is no signed URL.

### 6. `GET /api/me` and `PATCH /api/me` gain one field

`speech_enabled` (bool): whether speech is switched on at all on this server. It says nothing about
the caller's plan; `is_subscribed` does.

- `false`, or absent (an older server): the client shows no Listen control anywhere.
- `true` and `is_subscribed`: Listen plays.
- `true` and not subscribed: Listen is shown, and a tap opens the paywall instead of playing.
## Step 0: can the phone play audio that is still being generated?

This comes first because its result decides how Part 2 plays an answer. The server is the same
either way; only the app differs.

- **Path A, stream:** the player is given the speech URL and starts as the first bytes arrive. Audio
  should start about 1.5 to 2.5 s after the tap.
- **Path B, download:** the app downloads the whole file (about 4 s), then plays it from disk. It
  always works, and starts about 4.5 s after the tap.

**The risk:** the first play has no `Content-Length`, and iOS's AVPlayer first asks for
`Range: bytes=0-1`. It may refuse an MP3 of unknown length, wait for all of it, or stall in the
middle. `expo-audio` (~1.1.1) gives no control over AVPlayer's buffering.

### What to build (throwaway)

**A test server,** `krashen-backend/scripts/spike_tts_stream_server.py`, run with uvicorn on port
8765. It needs no database. Every route requires `Authorization: Bearer spike` and answers 401
without it, which proves that the player sends the header on every request it makes. It logs each
request's method, `Range` header and time, and when it sent the first and last byte.

| Route | What it serves |
|---|---|
| `/live.mp3` | A fresh `gpt-4o-mini-tts` stream of a fixed 80-word answer, passed through as it arrives: chunked, no `Content-Length`, `Range` ignored. The real thing. A `?n=` value makes each URL new. |
| `/paced.mp3` | A saved MP3 of that answer, sent at the measured pace: nothing for 1.0 s, then the file spread evenly over 3 s, chunked. Free and repeatable. |
| `/whole.mp3` | The saved MP3 with `Content-Length` and `Range` support. The baseline. |

**A test screen,** `app/spike-tts.tsx`, reachable by typing its route in a dev build. It:

- sets the same audio mode as the app (`PLAYBACK_AUDIO_MODE` in `hooks/use-audio-recorder.ts`);
- has a field for the server's base URL;
- has one button per route, and one for path B (download `/paced.mp3` with `expo-file-system`, then
  play the local file);
- plays through `createAudioPlayer({ uri, headers })` from `expo-audio`, one new player per tap;
- shows, per play:
  - ms from the tap to the first status with `playing` true and `currentTime > 0`;
  - every time `isBuffering` turned true after that (a stall);
  - whether `didJustFinish` fired, and `currentTime` when it did;
  - any player error;
- has a "with episode" switch that also loads an episode's audio in a second player, paused, as on
  the real player screen.

### How to run it

The simulator reaches the server at `http://localhost:8765`. A phone can't use plain HTTP, and the
real path goes through Cloudflare, so for phones run `cloudflared tunnel --url http://localhost:8765`
and enter the `https://….trycloudflare.com` address it prints.

1. iOS simulator, localhost: each route five times.
2. **iPhone, through the tunnel: `/live.mp3` and `/paced.mp3` ten times each, `/whole.mp3` and path
   B five times each.** This is the run that decides.
3. Android phone, through the tunnel: the same as step 2.
4. On each phone, once, with "with episode" on:
   - pause and resume the speech in the middle;
   - lock the screen during speech;
   - check that the lock screen still shows the episode;
   - check that the episode plays normally afterwards.

Sergey does the tapping and the listening. The coding agent builds the two pieces and reads the
logs.

### The decision

Per platform, **path A** if all of these hold for `/live.mp3` and `/paced.mp3` on the phone:

- audio starts within 2.5 s of the tap in at least 9 plays of 10;
- no play stalls for more than half a second after it has started;
- every play is heard to the end and `didJustFinish` fires;
- pause and resume work;
- the server log shows no request refused for a missing header.

Otherwise **path B** on that platform. The platforms may differ: `Platform.OS` picks the path, and
both are small.

If path A fails on iOS, note from the server log which requests AVPlayer made and what it did with
the answers. Don't try other server variants in this step.

### What to keep

`code_tasks/tts_stream_playback_spike.md`, committed on `main`: the table of timings per route and
platform, the observations from step 4, and the decision. The branch itself is not merged.

## Part 1: discussions (`feat/discussions`)

### What the listener sees

1. Ask, record, send, as today. The pill shows "Thinking".
2. When the transcribed question arrives, the discussion opens **in the transcript's place**. The
   question is at the top and the answer fills in under it, as it does in the modal today.
3. Ask again while it is open: a follow-up. The new question appears under the earlier turns and
   scrolls to the top of the panel. Its answer fills in.
4. Tap "✕ Transcript" in the panel's top strip, or Play: the transcript is back. The discussion is
   in History.
5. History lists discussions. Tapping one opens it in the same panel, and Ask continues it.

### `services/api.ts` and `services/ask-stream.ts`

- `Me` (the `/api/me` type) gains `speech_enabled?: boolean`. Part 2 uses it.
- New type `Conversation`: `id`, `created_at`, `last_question_at`, `questions: EpisodeQuestion[]`.
  `EpisodeQuestion.answer` stays `string | null` for the old endpoint's sake.
- New `fetchEpisodeConversations(token, episodeId): Promise<Conversation[]>`.
- Remove `fetchEpisodeQuestions` and `hooks/use-episode-questions.ts` once nothing uses them. The
  endpoint stays on the server for installed apps.
- `AskParams` gains `conversationId?: string`. It is appended as the form field `conversation_id`
  only when set.
- `AskStreamResult` gains `questionId: string | null` and `conversationId: string | null`, read from
  `done`. Anything that isn't a string is `null`.
- A 404 before the stream (`conversation_not_found`) can't happen while discussions can't be
  deleted. It falls into the existing "Request failed (404)" message.

### State (`app/player.tsx`)

`askResult` and `AnswerModal` are replaced by:

```ts
interface DiscussionTurn {
  /** The saved question's id; null while streaming, and for a turn the server didn't save. */
  id: string | null;
  question: string;
  answer: string;
  streaming: boolean;
  /** The stream broke after the question arrived. Not saved, not counted. */
  incomplete: boolean;
}
interface OpenDiscussion {
  /** null until the first turn is saved. */
  conversationId: string | null;
  turns: DiscussionTurn[];
}
const [discussion, setDiscussion] = useState<OpenDiscussion | null>(null);
```

- `discussion === null`: the transcript shows. Otherwise `DiscussionPanel` renders in its place,
  inside the same `transcriptRef` wrapper.
- `submitRecording` reads the open discussion's `conversationId` when it sends, and passes it to
  `streamQuestion`.
  - On `question`:
    - with no discussion open, open one with this turn;
    - with one open, drop any earlier turn that has `id === null` and isn't streaming (the server
      never saved it), then append this turn.
  - On each delta: update the last turn's answer, at most every 50 ms as today.
  - On `done`: set the turn's `id` to `questionId`, and the discussion's `conversationId` to the
    returned one if it isn't null. Then `refetchMe()`.
  - On an error after `question`: the last turn becomes `incomplete`, with what arrived. It shows
    today's "stopped partway" note.
- The `liveStreamRef` rule stays. Closing the panel mid-answer only hides it: the request goes on,
  and the turn is saved and counted. Opening another discussion from History does the same to a
  stream that is still running.
- `isSubmitting` stays true from send to `done` or `error`, so there is never more than one turn in
  flight.
- **The panel closes when:**
  - "✕ Transcript" is tapped;
  - the episode starts playing, from the Play button, the lock screen or headphones (an effect on
    `player.isPlaying`);
  - Android's back button is pressed (it closes the panel instead of leaving the screen);
  - the screen is left.
- **Opening a discussion from History pauses the episode first.** With the rule above, a discussion
  is only ever on screen while the episode is paused.
- The Back-one-phrase button keeps working while the panel is open. It doesn't close it.
- The gates in `handleAskStart` (guest to sign-in, free user at 0 to the paywall) don't change. A
  follow-up is a question like any other.

### `components/discussion-panel.tsx` (new)

Props: the `OpenDiscussion` and `onClose`. Part 2 adds the speech props.

- **Top strip,** at least 44 pt high: "✕ Transcript" on the left (`discussion.backToTranscript`).
  The right side is empty until Part 2.
- **Turns,** oldest first, in a `ScrollView`, with a thin divider between them:
  - the question in today's question style (cyan, italic), without the "Question" label;
  - the answer as Markdown, without the "Answer" label;
  - while `streaming`: `visibleAnswer(answer)` and the pulsing dot;
  - when `incomplete`: the `qa.incomplete` note.
- **Scrolling:**
  - when a turn is added, and when a discussion is opened from History, scroll so the last turn's
    question is at the top of the panel;
  - give the last turn a `minHeight` equal to the panel's height, so it can reach the top;
  - don't scroll while an answer fills in. It is one paragraph and fits.
- Take the Markdown renderer and its styles out of `QAFields` into a small `AnswerText` component in
  `components/qa-fields.tsx`. `visibleAnswer` stays there. Delete `QAFields` and
  `components/answer-modal.tsx` once nothing uses them.

### History (`components/question-history-modal.tsx`)

- New hook `hooks/use-episode-conversations.ts`, with the behaviour of today's
  `use-episode-questions.ts`: it fetches each time the modal opens and keeps stale data while
  closed.
- One row per discussion:
  - the date of `last_question_at`;
  - the first question, up to two lines;
  - when there is more than one turn, the count in muted text (`qa.turnCount`).
- Tapping a row calls `onOpenDiscussion(conversation)` and closes the modal. The player pauses the
  episode and sets `discussion` from it, with every turn saved, none streaming.
- The detail view inside the modal (the `selected` state and its back button) is removed.

### Strings (`locales/en.json`, `locales/es.json`)

| Key | en | es |
|---|---|---|
| `discussion.backToTranscript` | Transcript | Transcripción |
| `qa.turnCount` | {{count}} questions | {{count}} preguntas |
| `qa.historyTitle` | Discussions | Conversaciones |
| `qa.historyEmpty` | You haven't asked anything in this episode yet. | Todavía no has preguntado nada en este episodio. |

Remove the keys nothing uses any more (`qa.question`, `qa.answer`, `qa.askedAt`, `qa.noAnswer`) after
checking.

### Telemetry (PostHog; never the question, the answer or the audio)

- `question_sent` gains `is_follow_up` (bool) and `turn_index` (1 for a first question).
- `question_send_failed` gains `is_follow_up`.
- New `discussion_opened`: `episode_id`, `source: 'history'`, `turns`.
- New `discussion_closed`: `episode_id`, `by` (`button` | `play` | `back`), `turns`.

### Gates and device checks

`npx tsc --noEmit` and `npm run lint` clean. Then, on the simulator against prod (`.env.local`) and
on the Android phone:

- A first question: the panel opens with the question and the answer flows in. The transcript is
  gone, and the row with Back, Play and Ask hasn't moved.
- A follow-up that only makes sense with context ("and the other word?"): the answer uses the
  earlier turn.
- Play during a discussion: the episode resumes and the transcript is back.
- History: the discussion is one row with its count. Tapping it opens the panel with both turns.
  Ask there adds a third.
- Close the panel mid-answer: it stays closed, and the turn is in History once it has finished.
- Airplane mode mid-answer of a follow-up: the "stopped partway" note. `questions_left` is
  unchanged and History has no new turn. The next question removes the broken turn from the panel.
- A free user with one question left asks a follow-up: it is answered, and the next Ask shows the
  paywall.
- Android back with the panel open closes the panel, not the screen.
- An installed 1.3.0 build still asks and shows its History against the same backend.

## Part 2: listen to an answer (`feat/listen-to-answer`)

### What the listener sees

- **Which answers can be listened to:** a turn that was asked while this panel was open, and was
  saved. `DiscussionTurn` gains `fresh: boolean`: true for turns added by `submitRecording`, false
  for turns loaded from History. A turn is listenable when `fresh && id !== null`.
- **When speech is switched off** (`me?.speech_enabled !== true`): no Listen button and no speaker
  icons. Nothing else on the panel changes.
- A **Listen** button on the right of the panel's top strip. It reads the newest answer.
  - idle: a speaker icon and "Listen";
  - after a tap, until audio is heard: a spinner in place of the icon;
  - playing: a stop icon and "Stop". A tap stops it.
  - disabled while the newest turn is still streaming;
  - not drawn when the newest turn isn't listenable (a discussion just opened from History, before
    any follow-up).
- Every older listenable answer has a small speaker icon at its end (`hitSlop` 12). It behaves the
  same for that answer and shows a stop icon while that answer plays.
- **A free user** (`!me?.is_subscribed`) sees the same controls. A tap opens the paywall
  (`presentPaywall()`) and doesn't play. After a purchase, `refetchMe()` and then play.
- One answer plays at a time. Starting another stops the first.
- Nothing plays unless tapped. A new answer arriving doesn't start it.

### `hooks/use-answer-speech.ts` (new)

`useAnswerSpeech()` returns `{ activeId, phase, toggle(questionId), stop() }`, where `phase` is
`'idle' | 'loading' | 'playing'`.

- `toggle(id)`:
  - if `id` is the active one, stop;
  - otherwise stop whatever plays, get a **fresh token**, and start `id`.
- The source is `${API_BASE_URL}/api/questions/${id}/speech` with
  `headers: { Authorization: 'Bearer <token>' }`.
- **Path A (stream):** `createAudioPlayer({ uri, headers })`, then `play()`. The source goes in at
  construction: a player built empty and given a source later stays unloaded (see the note in
  `hooks/use-audio-player.ts`).
- **Path B (download):** download to `<cache>/speech/<id>.mp3` with `expo-file-system` and the same
  header, then play the local file. A file already there is played without a download.
- Which path runs on which platform comes from `code_tasks/tts_stream_playback_spike.md`. Put the
  choice in one function.
- `phase` is `'loading'` from the tap until the first status with `playing` true and
  `currentTime > 0`, then `'playing'`. On `didJustFinish`, back to `'idle'`.
- Failure (a player error, a download error, or no audio within 10 s): release the player, go
  `'idle'`, and show `speech.failed` under the strip for 4 s. No modal.
- The player can't show why a request was refused. A 403 from a stale `/api/me`, a 410 or a 503 all
  end as this same failure note; then call `refetchMe()` so the controls match the server.
- Release the player (`remove()`) on stop, on finish and on unmount.
- Always 1x speed. The episode's speed setting doesn't apply.
- **Don't call `setActiveForLockScreen` on this player.** The lock screen keeps showing the episode.
- The audio mode is the one the episode player already set. Don't change it.

### Wiring (`app/player.tsx`, `components/discussion-panel.tsx`)

- The player screen owns one `useAnswerSpeech()` and passes it to the panel.
- Speech stops when:
  - the panel closes, which covers the episode starting to play;
  - another discussion is opened;
  - `handleAskStart` runs, before the recorder starts. The recorder switches the audio session to
    recording, and speech must be released by then.
- Speech goes on if the app goes to the background, and ends by itself.

### Strings

| Key | en | es |
|---|---|---|
| `speech.listen` | Listen | Escuchar |
| `speech.stop` | Stop | Parar |
| `speech.failed` | Couldn't play the answer. Try again. | No se pudo reproducir la respuesta. Inténtalo de nuevo. |

### Telemetry

- `answer_speech_played`:
  - `episode_id`;
  - `source` (`strip` | `turn`);
  - `path` (`stream` | `download`);
  - `start_ms` (tap to audible);
  - `completed` (heard to the end, or stopped).
- `answer_speech_failed`: `episode_id`, `path`, `reason` (`player` | `download` | `timeout`),
  `http_status` if known.
- `speech_paywall_shown`: `episode_id`, `purchased` (bool).

### Gates and device checks

`npx tsc --noEmit` and `npm run lint` clean. Then on an iPhone and the Android phone, against prod:

- Listen on a fresh answer: audio starts within the time the spike measured for that path, and plays
  to the end. The button returns to "Listen".
- Listen again on the same answer: it starts at once (the server replays its stored file).
- Stop in the middle, then Listen: it plays from the start.
- The speaker icon on an older answer plays that answer, and stops the newest if it was playing.
- Ask during speech: speech stops, and the recording is clean (play it back from
  `keep_question_audio` if in doubt).
- Play on the episode during speech: speech stops, the episode resumes and the transcript is back.
- Lock the screen during speech: it plays on, and the lock screen shows the episode.
- An answer in Spanish that quotes English words, and the reverse: Sergey judges the voice and the
  pronunciation. The voice and the instruction are server settings, so changing them needs no
  release.
- A discussion opened from History has no Listen control. After a follow-up there, Listen appears
  and reads the new answer; the old turns still have no speaker icon.
- A free user taps Listen: the paywall opens and nothing plays.
- With `SPEECH_ENABLED=false` on a local backend: no Listen control anywhere after the next `/api/me`
  fetch, and everything else works.
- Airplane mode, then Listen: the "Couldn't play" note, and no stuck spinner.

## Release

One release with both parts (1.4.0). The backend ships first each time: Part 1's backend, then the
app's Part 1 can be tested; the same for Part 2. `RELEASE_RUNBOOK.md` has the steps. Update the
endpoint table in `CLAUDE.md`.

## Out of scope

- Deleting or renaming a discussion, and a list of discussions across episodes.
- Typing a question instead of speaking it.
- Autoplay, a voice picker, a speed control or a seek bar for speech.
- Keeping audio on the device in path A. The server's copy makes replays fast enough.
- Speech for free users, and for answers opened from History.
- `QUESTION_SEND_HANDOFF.md` Parts 2 to 4.
