# Streaming answers: mobile

Branch: `experiment/streaming-answers` (off `main` at `8650d70`). Backend counterpart:
`krashen-backend/code_tasks/streaming_answers.md`, same branch name. The wire contract below is
pinned and identical in both files.

## Why

Today the answer modal opens only when the whole answer exists. Measured
(`krashen-backend/code_tasks/streaming_answers_latency.md`): streaming would show the first
line **about 2.5 s sooner**, at 1.5 s instead of 4.1 s after speech-to-text starts (medians).
The answer finishes at the same moment either way.

## What the listener sees

1. Ask → record → send. The Ask pill shows "Thinking" as today, while the clip uploads and is
   transcribed.
2. As soon as the transcribed question arrives, the answer modal opens with the question and
   an empty answer that fills in as the text streams. A small pulsing dot after the text shows
   it's still coming.
3. When it ends, the dot goes. The answer is now in History and counted, exactly as today.

**How the text appears.** The answer is Markdown (`QAFields` renders it with
`react-native-markdown-display`), so exact screen lines can't be measured cheaply. The text is
revealed **up to the last complete word**, in batches of at most every 50 ms. Unclosed `**`,
`*` or `` ` `` in the visible part are closed temporarily, so raw asterisks never flash. A line
fills in over ~0.1 s. If Sergey wants whole sentences or lines instead, it's a change to
`visibleAnswer` alone.

**Closing the modal mid-answer** hides it, and the request keeps going. The answer is saved to
History and counted when it completes, as if the listener had stayed. Nothing reopens the
modal.

**The answer breaks off midway** (the connection drops, or the server reports an `error`):
the modal keeps what arrived and shows, under it, "The answer stopped partway. It wasn't
counted, so ask again." The server saves nothing and counts nothing in that case.

## Wire contract (pinned)

`POST /api/ask/stream`, Bearer JWT, `multipart/form-data` with exactly the `/api/ask` fields:
`episode_id`, `timestamp`, `response_language`, `question_audio`.

**Before the stream starts**, every failure is an ordinary HTTP error with the same status and
body as `/api/ask`: 401; 403 with `detail.code` (`free_tier_exhausted` /
`pro_weekly_limit_reached` + `reset_at`); 400; 413; 500. The quota gate, the transcript check,
the upload and **speech-to-text all finish before the response starts**.

**Success:** `200`, `Content-Type: text/event-stream; charset=utf-8` (plus
`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`,
`X-Content-Type-Options: nosniff`). The body is Server-Sent
Events: each event is `event: <name>\ndata: <one line of JSON>\n\n`. In order:

| Event | `data` | When |
|---|---|---|
| `question` | `{"text": "<transcribed question>"}` | Exactly once, first. `text` may be `""` (nothing heard). |
| `delta` | `{"text": "<next piece of the answer>"}` | Zero or more. Concatenated, they are the answer (Markdown). |
| `done` | `{"answer": "<the full answer>"}` | Exactly once on success, last. The question is already saved and counted when this is sent. |
| `error` | `{"code": "<code>", "message": "<English text>"}` | Instead of `done`, last. Nothing was saved or counted. Codes: `answer_failed`, `upstream_timeout`. |

- Every stream ends with exactly one `done` or one `error`. If the connection closes without
  either, treat it as a lost connection: nothing was counted.
- Canned answers (nothing heard, no context, empty model output) stream like real ones:
  `question`, one `delta`, `done`.
- Ignore unknown event names.

## Implementation

### `services/ask-stream.ts` (new)

`streamQuestion(params, callbacks): Promise<{ question: string; answer: string }>`, where
`params` are today's `submitQuestion` arguments and `callbacks` are `onQuestion(text)` and
`onDelta(text)`.

- **Use `XMLHttpRequest`, not `fetch`.** RN's `fetch` buffers the whole body. RN's XHR with an
  `onprogress` handler and the default `responseType` delivers the body incrementally on iOS
  and Android (`incrementalUpdates`, which also carries UTF-8 sequences split across chunks;
  see `XMLHttpRequest.js` and `RCTNetworking.mm`). It also takes the **same `FormData`** as
  today, with the `{ uri, type: 'audio/mp4', name: 'q.m4a' }` file part. `expo/fetch` can
  stream, but whether it uploads a local file URI in `FormData` is unverified; don't switch.
- On each `progress`: take `xhr.responseText.slice(consumed)`, append it to a pending buffer,
  and cut complete events at `\n\n`. For each event, read the `event:` and `data:` lines and
  `JSON.parse` the data. Keep the parser a pure exported function
  (`parseSseEvents(buffer) → { events, rest }`) so it's easy to check by hand.
- Check status at `readyState` `HEADERS_RECEIVED` and again on `load`. A non-2xx status rejects
  with the same error shape `submitQuestion` throws today (`status`, plus `detail` parsed from a
  403 body), so `submitRecording`'s existing status handling works unchanged.
- `done` resolves with `{ question, answer: data.answer }`. Use `data.answer` as the final
  text, not the concatenated deltas.
- `error` rejects with an error carrying `code` and no `status`, plus a flag saying whether
  `question` had already arrived.
- `onerror`, `ontimeout`, or `load` without `done`/`error`: reject as a lost connection (no
  status), with the same flag.
- `xhr.timeout = 45_000`. It covers the whole request and bounds Android, which today waits
  forever. A full answer takes well under 10 s.
- Remove `submitQuestion` from `services/api.ts` and drop `use-ask-question.ts`, or fold it
  into the new call. Nothing else uses them. Keep the `AskResponse` type.

### `app/player.tsx`

- `askResult` becomes `{ question, answer, streaming, incomplete } | null`.
- `submitRecording`: on `question`, set
  `askResult = { question, answer: '', streaming: true }`, which opens the modal. Accumulate
  deltas in a ref and push the visible text into state at most every 50 ms. On `done`, set the
  final answer, `streaming: false`, then `refetchMe()` as today.
- **Errors before `question`** (HTTP status, or a failure with no status): exactly today's
  handling (401 → sign-in, 403 weekly → message, 403 → paywall, status → "Request failed",
  none → `errors.network`).
- **Errors after `question`**: keep the modal open with what arrived, with
  `streaming: false, incomplete: true`. No error modal on top of it.
- Closing the modal during a stream sets `askResult` to null and marks that stream dismissed
  (an id in a ref). Later callbacks for a dismissed stream don't touch state, except
  `refetchMe()` after its `done`. The next question gets a new id.
- `isSubmitting` (the "Thinking" pill) stays true from send until `done`/`error`. That keeps
  Ask disabled while an answer is still streaming behind a closed modal.

### `components/answer-modal.tsx` and `qa-fields.tsx`

- `AnswerModal` takes the new `askResult` shape. While `streaming`, render
  `visibleAnswer(answer)` and a small pulsing dot after it (reuse the `PulsingDot` look from
  `ask-controls.tsx`: cyan, 8 px). Don't render `t('qa.noAnswer')` while streaming: an empty
  answer that's still arriving is not "no answer".
- `incomplete` → the note under the answer, muted 13 pt: new key `qa.incomplete`,
  en "The answer stopped partway. It wasn't counted, so ask again.",
  es "La respuesta se cortó a medias. No se ha contado: vuelve a preguntar."
- `visibleAnswer(text)`: cut at the last whitespace, then close dangling Markdown: an odd count
  of `**` → append `**`. After removing `**`, an odd count of `*` that isn't a list bullet
  (`*` + space at the start of a line) → append `*`. An odd count of backticks → append a
  backtick. Pure function, next to `QAFields`.
- `QAFields` stays the shared renderer; History uses it unchanged.
- No auto-scroll. Answers are ~170 tokens, and the listener reads from the top.

### Telemetry (PostHog; never the question text, the answer or the audio)

- `question_sent`: `episode_id`, `streamed: true`, `question_ms` (send → `question`),
  `first_text_ms` (send → first visible text), `total_ms` (send → `done`). Comparing
  `first_text_ms` with `total_ms` shows the gain on real devices, and whether anything in front
  of the backend buffers the stream.
- `question_send_failed`: `episode_id`, `stage` (`before_answer` | `during_answer`),
  `error_name` (`http`, `network`, `timeout`, or the server `code`), `http_status` if any,
  `elapsed_ms`. That's the first piece of QUESTION_SEND_HANDOFF Part 1, for the new path.

## Gates

`npx tsc --noEmit` and `npm run lint` clean. There's no test runner. Check `parseSseEvents` and
`visibleAnswer` with a throwaway script in the scratchpad, using split chunks, an event cut
mid-line, a UTF-8 character at a chunk boundary, and unclosed `**`.

## Test on device

Needs the backend branch deployed to prod (it's additive), or a local backend.

- Simulator against prod (`.env.local`): ask a question. The modal opens with the question
  about a second after Send, and the text visibly flows in. Check `question_sent`:
  `first_text_ms` is well under `total_ms`.
- Close the modal mid-answer → it stays closed, and the question appears in History once
  finished.
- Airplane mode mid-answer → the partial answer and the "stopped partway" note;
  `questions_left` unchanged; nothing new in History.
- Free user at 0 questions → paywall, as today. Pro weekly cap → message with the reset date.
- Guest → Ask still routes to sign-in (unchanged).
- Android (Samsung): the same flow. RN's Android networking must deliver progress
  incrementally too: the text must flow, not appear all at once.

## Release

Not in 1.2.0, which is on TestFlight and close to submission. It goes in the next release. The
backend endpoint ships first and on its own.
