import { useEffect, useState } from 'react';

import { Conversation, fetchEpisodeConversations } from '@/services/api';
import { useAuthToken } from '@/hooks/use-auth-token';

/** Fetches the user's discussions in an episode. Re-fetches every time `enabled` flips
 * to true (i.e. each time the history modal opens), so a just-finished turn shows up
 * without extra wiring. Keeps stale data while closed to avoid a loading flash on
 * reopen. */
export function useEpisodeConversations(episodeId: string | null, enabled: boolean) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const getToken = useAuthToken();

  useEffect(() => {
    if (!enabled || !episodeId) return;

    let cancelled = false;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error('Not signed in');
        const data = await fetchEpisodeConversations(token, episodeId);
        if (!cancelled) setConversations(data);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, episodeId, getToken]);

  return { conversations, loading, error };
}
