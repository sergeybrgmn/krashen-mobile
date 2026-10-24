const API_BASE_URL =
  process.env.EXPO_PUBLIC_API_BASE_URL ?? 'https://pregunta.app';

export interface Podcast {
  id: string;
  title: string;
  cover_url: string;
  language: string;
  /** Plain text (paragraphs split by blank lines); null when the show has none. */
  description?: string | null;
}

export interface Episode {
  id: string;
  title: string;
  audio_url: string | null;
  published_at: string | null;
  duration: number | null;
  explanation_languages: string[];
  is_free: boolean;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
}

export interface WordToken {
  surface: string;
  lemma: string;
  pos: string;
}

export interface WordExplanation {
  surface: string;
  start_char: number;
  end_char: number;
  translation: string | null;
  /** One entry per token; multi-word expressions have several, each with its own lemma/POS */
  tokens: WordToken[];
  meaning: string;
  pattern: string | null;
  usage_notes: string | null;
  example: string | null;
}

export interface EpisodeData {
  segments: Segment[];
  explanations: Record<string, { words: WordExplanation[] }>;
  /** Most previous segments to show above the current one. The server owns this number
   * because it also sizes the question context, which must cover everything on screen. */
  transcript_window?: number;
}

/** The word card stored with a saved word. A superset of {@link WordExplanation}:
 * the backend resolves and persists the full card, adding fields such as
 * `difficulty`. Extra token fields (`morph`/offsets) arrive as untyped JSON. */
export interface SavedWordCard extends WordExplanation {
  difficulty?: 'beginner' | 'intermediate' | 'advanced';
}

export interface SavedWord {
  id: string;
  episode_id: string | null;
  episode_title: string | null;
  target_language: string;
  segment_index: number;
  start_char: number;
  card: SavedWordCard;
  schema_version: number;
  created_at: string;
}

export interface SavedWordsPage {
  items: SavedWord[];
  total: number;
}

/** Coordinates the app sends to save a word; the backend resolves the card. */
export interface SaveWordInput {
  episode_id: string;
  target_language: string;
  segment_index: number;
  start_char: number;
}

export interface AskResponse {
  question: string;
  answer: string | null;
}

export interface EpisodeQuestion {
  id: string;
  /** Playback position (seconds) when the question was asked */
  moment: number;
  question: string;
  answer: string | null;
  created_at: string;
}

/** Where the user stopped in an episode, as the backend stores it. */
export interface PlaybackProgress {
  episode_id: string;
  /** Seconds into the episode. */
  position: number;
  /** Seconds, as the player measured it; null if it wasn't known at save time. */
  duration: number | null;
  /** Server clock (ISO 8601). */
  updated_at: string;
}

export interface Me {
  id: string;
  name: string | null;
  email: string | null;
  response_language: string | null;
  ui_language: string | null;
  fluent_mode: boolean;
  questions_left: number;
  is_subscribed: boolean;
  subscription_status: string | null;
  subscription_expires_at: string | null;
  created_at: string;
}

export type ApiError = Error & {
  status: number;
  detail?: { code?: string; message?: string; reset_at?: string };
};

async function fetchJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, init);
  if (!res.ok) {
    const err = new Error(`API ${res.status}`) as ApiError;
    err.status = res.status;
    if (res.status === 403) {
      try {
        const body = await res.json();
        err.detail = body.detail;
      } catch { /* ignore parse errors */ }
    }
    throw err;
  }
  return res.json();
}

function authHeaders(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}` };
}

export function fetchPodcasts(token: string): Promise<Podcast[]> {
  return fetchJSON('/api/podcasts', { headers: authHeaders(token) });
}

export function fetchEpisodes(token: string, podcastId: string): Promise<Episode[]> {
  return fetchJSON(`/api/podcast/${podcastId}/episodes`, { headers: authHeaders(token) });
}

export function fetchEpisodeData(
  token: string,
  episodeId: string,
  targetLanguage: string,
): Promise<EpisodeData> {
  return fetchJSON(
    `/api/episode/${episodeId}/data?target_language=${encodeURIComponent(targetLanguage)}`,
    { headers: authHeaders(token) },
  );
}

export function fetchEpisodeQuestions(
  token: string,
  episodeId: string,
): Promise<EpisodeQuestion[]> {
  return fetchJSON(`/api/episode/${episodeId}/questions`, { headers: authHeaders(token) });
}

// --- Demo (unauthenticated) fetchers ---------------------------------------
// Mirror the authed endpoints above but hit the public /api/demo/* routes with
// no Authorization header. They return the same shapes, so guests get the full
// browse → listen → tap-word experience against the curated demo catalog.

export function fetchDemoPodcasts(): Promise<Podcast[]> {
  return fetchJSON('/api/demo/podcasts');
}

export function fetchDemoEpisodes(podcastId: string): Promise<Episode[]> {
  return fetchJSON(`/api/demo/podcast/${podcastId}/episodes`);
}

export function fetchDemoEpisodeData(
  episodeId: string,
  targetLanguage: string,
): Promise<EpisodeData> {
  return fetchJSON(
    `/api/demo/episode/${episodeId}/data?target_language=${encodeURIComponent(targetLanguage)}`,
  );
}

export async function fetchMe(token: string): Promise<Me> {
  const res = await fetch(`${API_BASE_URL}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const err = new Error(`API ${res.status}`) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  return res.json();
}

export async function updateMe(
  token: string,
  patch: {
    response_language?: string | null;
    ui_language?: string | null;
    fluent_mode?: boolean;
  },
): Promise<Me> {
  const res = await fetch(`${API_BASE_URL}/api/me`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = new Error(`API ${res.status}`) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/** Permanently delete the signed-in user's account — app data and the Clerk
 * auth record, server-side and all-or-nothing. Answers 204 with an empty body,
 * so this doesn't route through fetchJSON. Callers must sign out afterwards:
 * the session's token now refers to a user that no longer exists. */
export async function deleteMe(token: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/me`, {
    method: 'DELETE',
    headers: authHeaders(token),
  });
  if (!res.ok) {
    const err = new Error(`API ${res.status}`) as ApiError;
    err.status = res.status;
    throw err;
  }
}

export async function submitQuestion(
  token: string,
  episodeId: string,
  timestamp: number,
  responseLanguage: string,
  audioUri: string,
): Promise<AskResponse> {
  const formData = new FormData();
  formData.append('episode_id', episodeId);
  formData.append('timestamp', String(timestamp));
  formData.append('response_language', responseLanguage);
  formData.append('question_audio', {
    uri: audioUri,
    type: 'audio/mp4',
    name: 'q.m4a',
  } as unknown as Blob);

  const res = await fetch(`${API_BASE_URL}/api/ask`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: formData,
  });

  if (!res.ok) {
    const err = new Error(`API ${res.status}`) as Error & {
      status: number;
      detail?: { code?: string; message?: string; reset_at?: string };
    };
    err.status = res.status;
    if (res.status === 403) {
      try {
        const body = await res.json();
        err.detail = body.detail;
      } catch { /* ignore parse errors */ }
    }
    throw err;
  }
  return res.json();
}

/** Save a word to the user's personal vocabulary. Idempotent server-side —
 * repeat saves of the same coordinates return the same row. May throw an
 * {@link ApiError} with `detail.code` `pro_required` or `saved_words_limit_reached`. */
export function saveWord(token: string, input: SaveWordInput): Promise<SavedWord> {
  return fetchJSON('/api/saved-words', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });
}

export function fetchSavedWords(
  token: string,
  params?: { episodeId?: string; targetLanguage?: string; q?: string; limit?: number; offset?: number },
): Promise<SavedWordsPage> {
  const query: string[] = [];
  if (params?.episodeId) query.push(`episode_id=${encodeURIComponent(params.episodeId)}`);
  if (params?.targetLanguage) {
    query.push(`target_language=${encodeURIComponent(params.targetLanguage)}`);
  }
  if (params?.q) query.push(`q=${encodeURIComponent(params.q)}`);
  if (params?.limit !== undefined) query.push(`limit=${params.limit}`);
  if (params?.offset !== undefined) query.push(`offset=${params.offset}`);
  const qs = query.length > 0 ? `?${query.join('&')}` : '';
  return fetchJSON(`/api/saved-words${qs}`, { headers: authHeaders(token) });
}

/** Delete a saved word. The backend answers 204 with an empty body, so this
 * doesn't route through fetchJSON (which would fail parsing an empty response). */
export async function deleteSavedWord(token: string, id: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/saved-words/${id}`, {
    method: 'DELETE',
    headers: authHeaders(token),
  });
  if (!res.ok) {
    const err = new Error(`API ${res.status}`) as ApiError;
    err.status = res.status;
    throw err;
  }
}

/** Where the user stopped in an episode, or null if they never played it. */
export function fetchEpisodeProgress(
  token: string,
  episodeId: string,
): Promise<PlaybackProgress | null> {
  return fetchJSON(`/api/episode/${episodeId}/progress`, { headers: authHeaders(token) });
}

/** Record where the user is in an episode. Last write wins server-side. */
export function saveEpisodeProgress(
  token: string,
  episodeId: string,
  position: number,
  duration: number | null,
): Promise<PlaybackProgress> {
  return fetchJSON(`/api/episode/${episodeId}/progress`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ position, duration }),
  });
}

/** The user's progress for every episode of a podcast they've played. */
export async function fetchPodcastProgress(
  token: string,
  podcastId: string,
): Promise<PlaybackProgress[]> {
  const page = await fetchJSON<{ items: PlaybackProgress[] }>(
    `/api/podcast/${podcastId}/progress`,
    { headers: authHeaders(token) },
  );
  return page.items;
}
