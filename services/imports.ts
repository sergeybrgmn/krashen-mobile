import { getLocales } from 'expo-localization';

import { apiErrorFrom, authHeaders, fetchJSON, fetchNoContent } from '@/services/api';
import { apiFetch } from '@/services/api-route';

/**
 * Users add their own podcast episodes: the endpoints of code_tasks/user_imports.md (wire
 * contract, sections 2 to 7), all through `apiFetch`, and the two calls to Apple's podcast
 * directory, which go through plain `fetch`: the relay only forwards Krashen's own `/api/*`.
 */

// --- Krashen ---------------------------------------------------------------------------------

export interface ImportPodcast {
  id: string;
  title: string;
  cover_url: string | null;
  /** Plain text or null. Only on a show page. */
  description?: string | null;
  /** ISO 639-1; null when the feed doesn't say. */
  language: string | null;
  is_private: boolean;
}

export type ShowEpisodeState = 'available' | 'in_progress' | 'ready' | 'unavailable';

export interface ShowEpisode {
  id: string;
  title: string;
  published_at: string | null;
  /** The feed's length in seconds; null when the feed gives none. */
  duration: number | null;
  state: ShowEpisodeState;
  /** What adding it costs now (0 when nothing needs preparing); null for `length_unknown`. */
  minutes: number | null;
  /** It already has a transcript: only explanations would be prepared. */
  has_transcript: boolean;
  unavailable_reason: 'length_unknown' | 'too_long' | null;
  /** The caller's import of it, while `in_progress`. */
  import_id: string | null;
}

/** One page of a show's episodes, newest first, for the caller and a target language. */
export interface ShowPage {
  podcast: ImportPodcast;
  importable: boolean;
  not_importable_reason: 'language_not_supported' | null;
  minutes_limit: number;
  minutes_left: number;
  resets_at: string | null;
  episodes: ShowEpisode[];
  /** Null on the last page. */
  next_cursor: string | null;
}

export type QuoteReason =
  | 'not_enough_minutes'
  | 'too_long'
  | 'length_unknown'
  | 'language_not_supported'
  | 'too_many_in_progress';

/** What adding one episode costs and how long it takes. */
export interface ImportQuote {
  episode_id: string;
  target_language: string;
  /** Null only with `length_unknown`. */
  minutes: number | null;
  minutes_left: number;
  minutes_limit: number;
  resets_at: string | null;
  can_add: boolean;
  reason: QuoteReason | null;
  needs_transcript: boolean;
  /** The whole wait, queue included. */
  eta_seconds: number;
  /** The wait until the episode can be opened; 0 when it already has a transcript. */
  listen_eta_seconds: number;
}

export type ImportStatus = 'queued' | 'transcribing' | 'explaining' | 'ready' | 'failed';

export interface ImportItem {
  id: string;
  status: ImportStatus;
  /** The share of the current stage that is done, 0 to 1, measured. */
  progress: number;
  /** Seconds until `ready`; null when ready or failed. Can reach 0 while still under way. */
  eta_seconds: number | null;
  /** Seconds until `can_listen`; 0 once it is; null when it failed before that. */
  listen_eta_seconds: number | null;
  /** The episode has a transcript: the player can open it and questions work. */
  can_listen: boolean;
  /** 1 means next. Only while queued. */
  queue_position: number | null;
  charged_minutes: number;
  target_language: string;
  /** Only when failed. */
  error_code: string | null;
  created_at: string;
  episode: {
    id: string;
    title: string;
    duration: number | null;
    published_at: string | null;
  };
  podcast: ImportPodcast;
}

export interface ImportsList {
  imports: ImportItem[];
  minutes_limit: number;
  minutes_left: number;
  resets_at: string | null;
}

/** Statuses of an import that is still under way. */
export const ACTIVE_IMPORT_STATUSES: readonly ImportStatus[] = ['queued', 'transcribing', 'explaining'];

export function isImportActive(item: ImportItem): boolean {
  return ACTIVE_IMPORT_STATUSES.includes(item.status);
}

function jsonHeaders(token: string): HeadersInit {
  return { ...authHeaders(token), 'Content-Type': 'application/json' };
}

/** Opens a show found in Apple's directory: creates it as a private podcast if Krashen doesn't
 * have it, and returns its first page of episodes. Returns the existing show otherwise, so it is
 * safe to send again. */
export function openImportPodcast(
  token: string,
  appleId: number,
  targetLanguage: string,
): Promise<ShowPage> {
  return fetchJSON(
    '/api/imports/podcasts',
    {
      method: 'POST',
      headers: jsonHeaders(token),
      body: JSON.stringify({ apple_id: appleId, target_language: targetLanguage }),
    },
    { retry: true },
  );
}

export function fetchShowEpisodes(
  token: string,
  podcastId: string,
  params: { targetLanguage: string; q?: string; cursor?: string | null; limit?: number },
  signal?: AbortSignal,
): Promise<ShowPage> {
  const query = [`target_language=${encodeURIComponent(params.targetLanguage)}`];
  if (params.q) query.push(`q=${encodeURIComponent(params.q)}`);
  if (params.cursor) query.push(`cursor=${encodeURIComponent(params.cursor)}`);
  if (params.limit !== undefined) query.push(`limit=${params.limit}`);
  return fetchJSON(`/api/imports/podcasts/${podcastId}/episodes?${query.join('&')}`, {
    headers: authHeaders(token),
    signal,
  });
}

export function fetchImportQuote(
  token: string,
  episodeId: string,
  targetLanguage: string,
  signal?: AbortSignal,
): Promise<ImportQuote> {
  return fetchJSON(
    `/api/imports/quote?episode_id=${encodeURIComponent(episodeId)}` +
      `&target_language=${encodeURIComponent(targetLanguage)}`,
    { headers: authHeaders(token), signal },
  );
}

/** Adds an episode. `created` is false when the caller already had an import of it in that
 * language (nothing charged again). The server answers the same import to a repeat, so the
 * request is safe to send again. */
export async function createImport(
  token: string,
  body: { episode_id: string; target_language: string; expected_minutes: number },
): Promise<{ item: ImportItem; created: boolean }> {
  const res = await apiFetch(
    '/api/imports',
    { method: 'POST', headers: jsonHeaders(token), body: JSON.stringify(body) },
    { retry: true },
  );
  if (!res.ok) throw await apiErrorFrom(res);
  const item = (await res.json()) as ImportItem;
  return { item, created: res.status === 201 };
}

export function fetchImports(token: string): Promise<ImportsList> {
  return fetchJSON('/api/imports', { headers: authHeaders(token) });
}

/** Hides an import from the list; changes nothing else. Idempotent. */
export function dismissImport(token: string, importId: string): Promise<void> {
  return fetchNoContent(
    `/api/imports/${importId}/dismiss`,
    { method: 'POST', headers: authHeaders(token) },
    { retry: true },
  );
}

// --- Apple's podcast directory ---------------------------------------------------------------

export interface ApplePodcast {
  collectionId: number;
  collectionName: string;
  artistName: string;
  artworkUrl100: string | null;
  trackCount: number | null;
}

/** A failed call to Apple's directory. 403 and 429 mean it is rate-limiting us. */
export type AppleSearchError = Error & { status?: number };

const APPLE_LINK = /podcasts\.apple\.com\/\S*?\bid(\d+)/i;

/** Apple's show id from a pasted Apple Podcasts link, or null when the text isn't one. */
export function appleIdFromLink(text: string): string | null {
  return APPLE_LINK.exec(text)?.[1] ?? null;
}

function deviceCountry(): string {
  return getLocales()[0]?.regionCode?.toLowerCase() || 'us';
}

async function appleRequest(url: string, signal?: AbortSignal): Promise<ApplePodcast[]> {
  const res = await fetch(url, { signal });
  if (!res.ok) {
    const err = new Error(`Apple ${res.status}`) as AppleSearchError;
    err.status = res.status;
    throw err;
  }
  const body = (await res.json()) as { results?: Record<string, unknown>[] };
  const shows: ApplePodcast[] = [];
  for (const r of body.results ?? []) {
    // Without a feed there is nothing Krashen could prepare.
    if (r.kind !== 'podcast' || typeof r.feedUrl !== 'string' || !r.feedUrl) continue;
    if (typeof r.collectionId !== 'number' || typeof r.collectionName !== 'string') continue;
    shows.push({
      collectionId: r.collectionId,
      collectionName: r.collectionName,
      artistName: typeof r.artistName === 'string' ? r.artistName : '',
      artworkUrl100: typeof r.artworkUrl100 === 'string' ? r.artworkUrl100 : null,
      trackCount: typeof r.trackCount === 'number' ? r.trackCount : null,
    });
  }
  return shows;
}

/** Searches Apple's podcast directory in the device's country store. */
export function searchApplePodcasts(term: string, signal?: AbortSignal): Promise<ApplePodcast[]> {
  const url =
    'https://itunes.apple.com/search?media=podcast&entity=podcast&limit=25' +
    `&country=${encodeURIComponent(deviceCountry())}&term=${encodeURIComponent(term)}`;
  return appleRequest(url, signal);
}

/** Looks up one show by Apple's id (from a pasted link). */
export function lookupApplePodcast(appleId: string, signal?: AbortSignal): Promise<ApplePodcast[]> {
  return appleRequest(
    `https://itunes.apple.com/lookup?id=${encodeURIComponent(appleId)}&entity=podcast`,
    signal,
  );
}
