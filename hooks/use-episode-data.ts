import { useAuth } from '@clerk/clerk-expo';
import { useCallback, useEffect, useState } from 'react';

import {
  ApiError,
  EpisodeData,
  Segment,
  WordExplanation,
  fetchDemoEpisodeData,
  fetchEpisodeData,
} from '@/services/api';
import { useAuthToken } from '@/hooks/use-auth-token';

// Previous segments shown above the current one if the server doesn't say. It always
// does (EpisodeData.transcript_window); this only matches what the app showed before.
const DEFAULT_TRANSCRIPT_WINDOW = 1;

export function useEpisodeData(episodeId: string | null, targetLanguage: string | null) {
  const [segments, setSegments] = useState<Segment[]>([]);
  const [explanations, setExplanations] = useState<
    Record<string, { words: WordExplanation[] }>
  >({});
  const [transcriptWindow, setTranscriptWindow] = useState(DEFAULT_TRANSCRIPT_WINDOW);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proRequired, setProRequired] = useState(false);
  // Bumping this re-triggers the fetch effect; used to retry after a paywall purchase.
  const [retryNonce, setRetryNonce] = useState(0);
  const getToken = useAuthToken();
  const { isLoaded, isSignedIn } = useAuth();

  useEffect(() => {
    if (!episodeId) {
      setSegments([]);
      setExplanations({});
      setProRequired(false);
      return;
    }
    if (!isLoaded) return;

    let cancelled = false;
    setLoading(true);
    setError(null);
    setProRequired(false);

    (async () => {
      try {
        // No target language → backend returns segments only (null explanations);
        // the raw transcript still has value during playback.
        // Signed in → authed data; signed out → the public demo data (guests
        // only ever open demo episodes, which resolve normally — no proRequired).
        let data: EpisodeData;
        if (isSignedIn) {
          const token = await getToken();
          if (!token) throw new Error('Not signed in');
          data = await fetchEpisodeData(token, episodeId, targetLanguage ?? '');
        } else {
          data = await fetchDemoEpisodeData(episodeId, targetLanguage ?? '');
        }
        if (cancelled) return;
        setSegments(data.segments ?? []);
        setExplanations(data.explanations ?? {});
        const serverWindow = data.transcript_window;
        setTranscriptWindow(
          typeof serverWindow === 'number' && Number.isInteger(serverWindow) && serverWindow >= 0
            ? serverWindow
            : DEFAULT_TRANSCRIPT_WINDOW,
        );
      } catch (e) {
        if (cancelled) return;
        const apiErr = e as ApiError;
        if (apiErr.status === 403 && apiErr.detail?.code === 'pro_required') {
          setProRequired(true);
        } else {
          setError(apiErr.message);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [episodeId, targetLanguage, getToken, retryNonce, isLoaded, isSignedIn]);

  const refetch = useCallback(() => setRetryNonce((n) => n + 1), []);

  return { segments, explanations, transcriptWindow, loading, error, proRequired, refetch };
}
