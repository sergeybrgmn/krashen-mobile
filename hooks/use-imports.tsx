import { useAuth } from '@clerk/clerk-expo';
import {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AppState } from 'react-native';

import { useAuthToken } from '@/hooks/use-auth-token';
import { useMe } from '@/hooks/use-me';
import {
  ImportItem,
  ImportsList,
  createImport,
  dismissImport,
  fetchImports,
  isImportActive,
} from '@/services/imports';

/** While something is under way and the app is in the foreground. */
const POLL_MS = 5_000;
/** After this many failed polls in a row, poll less often until one succeeds. */
const SLOW_AFTER_FAILURES = 5;
const SLOW_POLL_MS = 30_000;

export interface ImportAllowance {
  limit: number;
  left: number;
  resetsAt: string | null;
}

interface ImportsContextValue {
  /** Signed in and `me.imports_enabled`: the feature is on. Nothing is fetched otherwise. */
  enabled: boolean;
  /** The caller's imports, newest first: under way, or finished in the last 14 days and not
   * dismissed. */
  imports: ImportItem[];
  /** From the last `GET /api/imports`; null until the first one answers. */
  allowance: ImportAllowance | null;
  /** Bumped when an import becomes listenable, ready or failed: the catalog changed (a new
   * show, a new episode, new explanation languages). Home refetches on it. */
  catalogVersion: number;
  refresh: () => Promise<void>;
  /** `POST /api/imports`; the import is in `imports` at once, and a refresh follows. Throws the
   * {@link ApiError} of a refusal. */
  add: (
    episodeId: string,
    targetLanguage: string,
    expectedMinutes: number,
  ) => Promise<{ item: ImportItem; created: boolean }>;
  /** Hides an import at once, then tells the server. */
  dismiss: (importId: string) => Promise<void>;
}

const ImportsContext = createContext<ImportsContextValue | null>(null);

/** Whether `item` changed what the catalog lists since `before` (undefined: not seen before). */
function changedCatalog(before: ImportItem | undefined, item: ImportItem): boolean {
  const ended = item.status === 'ready' || item.status === 'failed';
  if (!before) return item.can_listen || ended;
  return (item.can_listen && !before.can_listen) || (ended && before.status !== item.status);
}

/**
 * The signed-in user's imports and weekly allowance, from `GET /api/imports`.
 *
 * Fetched on sign-in, on return to the foreground, and after an import is added or dismissed.
 * Polled every 5 s only while something is under way and the app is active; with nothing under
 * way no timer runs at all. Mount inside `MeProvider`.
 */
export function ImportsProvider({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const { me, refetch: refetchMe } = useMe();
  const getToken = useAuthToken();
  const enabled = !!isLoaded && !!isSignedIn && me?.imports_enabled === true;

  const [data, setData] = useState<ImportsList | null>(null);
  const [failures, setFailures] = useState(0);
  // Bumped when a fetch settles, so the poll effect schedules the next one.
  const [settled, setSettled] = useState(0);
  const [catalogVersion, setCatalogVersion] = useState(0);
  // Anything but the background counts at launch: the state can read `unknown` before the first
  // change event, and the poll must not wait for one.
  const [appActive, setAppActive] = useState(AppState.currentState !== 'background');

  // A new session (sign-in, sign-out, another user) drops answers meant for the previous one.
  const sessionRef = useRef(0);
  // Answers can arrive out of order; an older one never replaces a newer one.
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  // The last list, to tell what changed.
  const previousRef = useRef<Map<string, ImportItem> | null>(null);
  // Dismissed here; a fetch that started before the server heard of it would bring it back.
  const dismissedRef = useRef<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const session = sessionRef.current;
    const seq = ++requestSeqRef.current;
    try {
      const token = await getToken();
      if (!token) return;
      const fetched = await fetchImports(token);
      if (session !== sessionRef.current || seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      const dismissed = dismissedRef.current;
      const next = { ...fetched, imports: fetched.imports.filter((i) => !dismissed.has(i.id)) };
      const previous = previousRef.current;
      previousRef.current = new Map(next.imports.map((i) => [i.id, i]));
      if (previous && next.imports.some((item) => changedCatalog(previous.get(item.id), item))) {
        setCatalogVersion((v) => v + 1);
        // Minutes come back on a failure, and Profile shows them.
        void refetchMe();
      }
      setData(next);
      setFailures(0);
    } catch {
      // The last list stays on screen.
      if (session === sessionRef.current) setFailures((n) => n + 1);
    } finally {
      if (session === sessionRef.current) setSettled((n) => n + 1);
    }
  }, [enabled, getToken, refetchMe]);

  // Sign-in, sign-out, another user, the kill switch: start over.
  useEffect(() => {
    sessionRef.current += 1;
    previousRef.current = null;
    dismissedRef.current = new Set();
    setData(null);
    setFailures(0);
    if (enabled) void refresh();
  }, [enabled, userId, refresh]);

  // Back in the foreground: what happened meanwhile. Leaving it stops the poll.
  const appStateRef = useRef(AppState.currentState);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      const wasActive = appStateRef.current === 'active';
      appStateRef.current = state;
      const active = state === 'active';
      setAppActive(active);
      if (active && !wasActive) void refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  const hasActive = data?.imports.some(isImportActive) ?? false;
  const pollMs = failures >= SLOW_AFTER_FAILURES ? SLOW_POLL_MS : POLL_MS;
  useEffect(() => {
    if (!enabled || !appActive || !hasActive) return;
    const timer = setTimeout(() => void refresh(), pollMs);
    return () => clearTimeout(timer);
  }, [enabled, appActive, hasActive, pollMs, settled, refresh]);

  const add = useCallback(
    async (episodeId: string, targetLanguage: string, expectedMinutes: number) => {
      const token = await getToken();
      if (!token) throw new Error('Not signed in');
      const result = await createImport(token, {
        episode_id: episodeId,
        target_language: targetLanguage,
        expected_minutes: expectedMinutes,
      });
      // On screen at once; the refresh below doesn't hold the caller up.
      const { item } = result;
      setData((prev) => {
        if (prev?.imports.some((i) => i.id === item.id)) return prev;
        const base = prev ?? {
          imports: [],
          minutes_limit: me?.import_minutes_limit ?? 0,
          minutes_left: me?.import_minutes_left ?? 0,
          resets_at: me?.import_resets_at ?? null,
        };
        return { ...base, imports: [item, ...base.imports] };
      });
      void refresh();
      return result;
    },
    [getToken, refresh, me],
  );

  const dismiss = useCallback(
    async (importId: string) => {
      dismissedRef.current.add(importId);
      setData((prev) => prev && { ...prev, imports: prev.imports.filter((i) => i.id !== importId) });
      try {
        const token = await getToken();
        if (token) await dismissImport(token, importId);
      } catch {
        // Hidden here all the same; the server keeps listing it until a later dismiss lands.
      }
      await refresh();
    },
    [getToken, refresh],
  );

  const allowance: ImportAllowance | null = data
    ? { limit: data.minutes_limit, left: data.minutes_left, resetsAt: data.resets_at }
    : null;

  return (
    <ImportsContext.Provider
      value={{
        enabled,
        imports: data?.imports ?? [],
        allowance,
        catalogVersion,
        refresh,
        add,
        dismiss,
      }}
    >
      {children}
    </ImportsContext.Provider>
  );
}

export function useImports(): ImportsContextValue {
  const ctx = useContext(ImportsContext);
  if (!ctx) throw new Error('useImports must be used within <ImportsProvider>');
  return ctx;
}
