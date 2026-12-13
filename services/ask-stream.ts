import type { ApiError } from '@/services/api';
import {
  apiBase,
  checkRoute,
  FALLBACK_API_BASE,
  onRouteChange,
  PRIMARY_API_BASE,
} from '@/services/api-route';

/** One Server-Sent Event, its `data` line already parsed as JSON. */
export interface SseEvent {
  event: string;
  data: unknown;
}

export interface AskParams {
  token: string;
  episodeId: string;
  /** Playback position (seconds) when the question was asked. */
  timestamp: number;
  responseLanguage: string;
  /** The recorded question, a local file URI. */
  audioUri: string;
  /** The discussion this question continues. Absent: the question starts a new one. */
  conversationId?: string;
}

export interface AskStreamCallbacks {
  /** The transcribed question. May be '' when nothing was heard. */
  onQuestion: (text: string) => void;
  /** The next piece of the answer (Markdown). */
  onDelta: (text: string) => void;
}

export interface AskStreamResult {
  question: string;
  answer: string;
  /** The saved turn's id; null when nothing was saved (the canned answers). */
  questionId: string | null;
  /** The discussion the turn was saved in; null when nothing was saved. */
  conversationId: string | null;
}

/** What {@link streamQuestion} rejects with. An `http` failure has the shape the old
 * `/api/ask` call threw (`status`, plus `detail` from a 403 body), so the player's
 * status handling is unchanged; every other kind has no `status`. */
export type AskStreamError = Error & {
  status?: number;
  detail?: ApiError['detail'];
  /** `http`: an HTTP error before the stream started. `server`: the stream's `error`
   * event. `network`: the connection broke, or closed without `done`/`error`.
   * `timeout`: the request hit {@link TIMEOUT_MS}. */
  kind: 'http' | 'server' | 'network' | 'timeout';
  /** The `error` event's code (`answer_failed`, `upstream_timeout`, …), for `server`. */
  code?: string;
  /** Whether the `question` event had arrived, i.e. whether the turn is on screen. */
  questionReceived: boolean;
};

/** A full answer takes well under 10 s. On Android this bounds the whole call (OkHttp
 * `callTimeout`), where the old request could wait forever; on iOS RN passes it to
 * `NSURLRequest.timeoutInterval`, which counts time without any data arriving. Per attempt:
 * a question sent again on the other route gets its own. */
const TIMEOUT_MS = 45_000;

/** Cuts the complete events (each ends with a blank line) off the front of `buffer`.
 * `rest` is the unfinished tail, to be prefixed to the next chunk. Comments, events
 * without data, and data that isn't JSON are dropped. */
export function parseSseEvents(buffer: string): { events: SseEvent[]; rest: string } {
  const blocks = buffer.replace(/\r\n/g, '\n').split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: SseEvent[] = [];
  for (const block of blocks) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length === 0) continue;
    try {
      events.push({ event, data: JSON.parse(data.join('\n')) });
    } catch {
      // The contract only sends JSON. A broken `done` ends as a lost connection.
    }
  }
  return { events, rest };
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

function httpError(status: number, body?: string): AskStreamError {
  const err = new Error(`API ${status}`) as AskStreamError;
  err.status = status;
  err.kind = 'http';
  err.questionReceived = false;
  if (status === 403 && body) {
    try {
      err.detail = JSON.parse(body).detail;
    } catch { /* ignore parse errors */ }
  }
  return err;
}

function streamError(
  kind: 'server' | 'network' | 'timeout',
  message: string,
  questionReceived: boolean,
  code?: string,
): AskStreamError {
  const err = new Error(message) as AskStreamError;
  err.kind = kind;
  err.questionReceived = questionReceived;
  if (code) err.code = code;
  return err;
}

/** Asks a recorded question through `POST /api/ask/stream`, as a follow-up when
 * `conversationId` is set. Calls `onQuestion` once the question is transcribed and
 * `onDelta` for each piece of the answer, then resolves on `done` with the final answer
 * and the saved turn's ids. Rejects with an {@link AskStreamError}.
 *
 * XMLHttpRequest, not fetch: RN's fetch hands over the body only once it has all of it.
 * XHR with an `onprogress` handler and the default `responseType` gets it in pieces on
 * iOS and Android, with UTF-8 sequences split across chunks already put back together. */
export function streamQuestion(
  params: AskParams,
  callbacks: AskStreamCallbacks,
): Promise<AskStreamResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let question: string | null = null;
    let deltas = '';
    // Whether the question has been sent a second time, on the other route. Once at most.
    let retried = false;

    const fail = (err: AskStreamError) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const handle = ({ event, data }: SseEvent) => {
      const fields = (data ?? {}) as Record<string, unknown>;
      switch (event) {
        case 'question':
          if (question !== null) return;
          question = typeof fields.text === 'string' ? fields.text : '';
          callbacks.onQuestion(question);
          return;
        case 'delta':
          if (typeof fields.text !== 'string' || fields.text === '') return;
          deltas += fields.text;
          callbacks.onDelta(fields.text);
          return;
        case 'done':
          settled = true;
          resolve({
            question: question ?? '',
            answer: typeof fields.answer === 'string' ? fields.answer : deltas,
            questionId: typeof fields.question_id === 'string' ? fields.question_id : null,
            conversationId:
              typeof fields.conversation_id === 'string' ? fields.conversation_id : null,
          });
          return;
        case 'error':
          fail(
            streamError(
              'server',
              typeof fields.message === 'string' ? fields.message : 'Answer failed',
              question !== null,
              typeof fields.code === 'string' ? fields.code : undefined,
            ),
          );
          return;
        default:
          // Unknown event names are ignored, per the contract.
          return;
      }
    };

    /**
     * Sends the question to `base`. The question uses up one of the user's, so it goes a second
     * time only when the first can't have reached the server: it failed, or was still waiting,
     * on the primary with nothing received, and a probe has found the primary unreachable. Not
     * the other way round: a switch back to the primary says nothing about the relay, and a
     * request there may well be in the middle of speech-to-text.
     */
    const send = (base: string) => {
      // How much of responseText has been parsed, and the unfinished event after it.
      let consumed = 0;
      let pending = '';
      // Whether headers or any of the body arrived. Not `responseText === ''`: when a request
      // fails, RN puts the native error message in responseText.
      let received = false;
      // Set when this request is given up for one on the other route; nothing it does after
      // that counts.
      let dropped = false;
      const mayMove = !retried && base === PRIMARY_API_BASE && FALLBACK_API_BASE !== null;

      const xhr = new XMLHttpRequest();

      const resend = (next: string) => {
        dropped = true;
        retried = true;
        send(next);
      };

      // A switch away from the primary before anything arrived: the request is most likely
      // held by a block that drops packets, which the OS takes a minute to give up on.
      const unsubscribe = mayMove
        ? onRouteChange((to) => {
            if (to === base || settled || dropped || xhr.readyState >= xhr.HEADERS_RECEIVED) {
              return;
            }
            unsubscribe();
            // Before the abort, whose events this request must ignore.
            dropped = true;
            xhr.abort();
            resend(to);
          })
        : () => {};

      // A non-2xx status known from the headers wins: the body is an error, not a stream.
      const lost = (kind: 'network' | 'timeout', message: string) => {
        if (xhr.status && !isOk(xhr.status)) fail(httpError(xhr.status));
        else fail(streamError(kind, message, question !== null));
      };

      const consume = (tail = '') => {
        const text = xhr.responseText;
        const { events, rest } = parseSseEvents(pending + text.slice(consumed) + tail);
        consumed = text.length;
        pending = rest;
        for (const event of events) {
          if (settled) return;
          handle(event);
        }
      };

      xhr.onreadystatechange = () => {
        if (dropped) return;
        if (xhr.readyState === xhr.HEADERS_RECEIVED || xhr.readyState === xhr.LOADING) {
          received = true;
        }
        // Every status but 403 fails without its body; a 403 waits for `load` to read
        // `detail.code`.
        if (
          xhr.readyState === xhr.HEADERS_RECEIVED &&
          !isOk(xhr.status) &&
          xhr.status !== 403
        ) {
          fail(httpError(xhr.status));
        }
      };
      xhr.onprogress = () => {
        if (dropped) return;
        received = true;
        if (settled || !isOk(xhr.status)) return;
        consume();
      };
      xhr.onload = () => {
        if (dropped) return;
        unsubscribe();
        if (!isOk(xhr.status)) {
          fail(httpError(xhr.status, xhr.responseText));
          return;
        }
        // Whatever the last progress event didn't carry. The trailing blank line
        // completes a final event the server closed without one.
        if (!settled) consume('\n\n');
        fail(streamError('network', 'Stream ended without done or error', question !== null));
      };
      xhr.onerror = () => {
        if (dropped) return;
        unsubscribe();
        if (xhr.status !== 0) {
          lost('network', 'Network request failed');
          return;
        }
        // Failed at network level: perhaps a block. Check the route; only a question that may
        // be sent again waits for the answer.
        const check = checkRoute('ask_failed');
        if (settled || received || !mayMove) {
          lost('network', 'Network request failed');
          return;
        }
        void check.then(() => {
          const next = apiBase();
          if (!settled && next !== base) resend(next);
          else lost('network', 'Network request failed');
        });
      };
      xhr.ontimeout = () => {
        if (dropped) return;
        unsubscribe();
        if (xhr.status === 0) void checkRoute('ask_failed');
        lost('timeout', 'Network request timed out');
      };

      // A fresh body per attempt: one that has been sent can't be sent again.
      const formData = new FormData();
      formData.append('episode_id', params.episodeId);
      formData.append('timestamp', String(params.timestamp));
      formData.append('response_language', params.responseLanguage);
      if (params.conversationId) formData.append('conversation_id', params.conversationId);
      formData.append('question_audio', {
        uri: params.audioUri,
        type: 'audio/mp4',
        name: 'q.m4a',
      } as unknown as Blob);

      xhr.open('POST', `${base}/api/ask/stream`);
      xhr.setRequestHeader('Authorization', `Bearer ${params.token}`);
      xhr.timeout = TIMEOUT_MS;
      xhr.send(formData);
    };

    send(apiBase());
  });
}
