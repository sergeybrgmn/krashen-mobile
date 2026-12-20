import { useRouter } from 'expo-router';
import { ReactNode, createContext, useCallback, useContext, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ImportConfirmSheet, type ConfirmTarget } from '@/components/import-confirm-sheet';
import { ImportProgressSheet } from '@/components/import-progress-sheet';
import { Colors, Spacing } from '@/constants/theme';
import { useImports } from '@/hooks/use-imports';
import { useMe } from '@/hooks/use-me';
import { usePaywall } from '@/hooks/use-paywall';
import { posthog } from '@/services/analytics';
import { ImportItem } from '@/services/imports';

export type { ConfirmTarget } from '@/components/import-confirm-sheet';

export interface ConfirmOptions {
  /** After "Add episode" the sheet just closes (the player, where the banner takes over).
   * Otherwise a ready import opens the player and any other the progress sheet. */
  stay?: boolean;
  /** Called with the import once it is added (or was already there). */
  onAdded?: (item: ImportItem, created: boolean) => void;
}

type SheetView =
  | { kind: 'confirm'; target: ConfirmTarget; options: ConfirmOptions; key: number }
  | { kind: 'progress'; importId: string }
  | null;

interface ImportSheetsValue {
  openConfirm: (target: ConfirmTarget, options?: ConfirmOptions) => void;
  openProgress: (importId: string) => void;
}

const ImportSheetsContext = createContext<ImportSheetsValue | null>(null);

/**
 * The confirm sheet and the progress sheet, in one bottom sheet above every screen: whoever opens
 * them, they behave the same, and one can turn into the other (Add episode → progress, Try again
 * → confirm) without a second modal. Mount inside `ImportsProvider`.
 */
export function ImportSheetsProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { imports, dismiss } = useImports();
  const { refetch: refetchMe } = useMe();
  const presentPaywall = usePaywall();
  const [view, setView] = useState<SheetView>(null);
  const keyRef = useRef(0);

  const openConfirm = useCallback((target: ConfirmTarget, options: ConfirmOptions = {}) => {
    setView({ kind: 'confirm', target, options, key: ++keyRef.current });
  }, []);
  const openProgress = useCallback((importId: string) => {
    setView({ kind: 'progress', importId });
  }, []);
  const close = useCallback(() => setView(null), []);

  const openPlayer = (item: ImportItem) => {
    router.push({
      pathname: '/player',
      params: {
        podcastId: item.podcast.id,
        episodeId: item.episode.id,
        targetLanguage: item.target_language,
      },
    });
  };

  // Until the provider lists it (an import the show page knew of first), the sheet waits.
  const progressItem =
    view?.kind === 'progress' ? (imports.find((i) => i.id === view.importId) ?? null) : null;

  // Closing a failed import's sheet dismisses it: it has been seen.
  const closeProgress = () => {
    if (progressItem?.status === 'failed') {
      posthog?.capture('import_dismissed', { status: progressItem.status });
      void dismiss(progressItem.id);
    }
    close();
  };

  const listenFromProgress = () => {
    if (!progressItem) return;
    close();
    if (progressItem.status === 'ready') {
      posthog?.capture('import_opened_ready', { source: 'sheet' });
      void dismiss(progressItem.id);
    } else if (progressItem.status === 'failed') {
      void dismiss(progressItem.id);
    }
    openPlayer(progressItem);
  };

  const tryAgain = () => {
    if (!progressItem) return;
    void dismiss(progressItem.id);
    openConfirm({
      episodeId: progressItem.episode.id,
      episodeTitle: progressItem.episode.title,
      minutes: null,
      targetLanguage: progressItem.target_language,
    });
  };

  const handleAdded = (item: ImportItem, created: boolean, options: ConfirmOptions) => {
    options.onAdded?.(item, created);
    if (options.stay) {
      close();
    } else if (item.status === 'ready' && item.can_listen) {
      // Nothing had to be prepared.
      close();
      posthog?.capture('import_opened_ready', { source: 'sheet' });
      void dismiss(item.id);
      openPlayer(item);
    } else {
      openProgress(item.id);
    }
  };

  // Not Pro after all (it lapsed, or the purchase hasn't reached the server): the paywall, which
  // can't be presented over this sheet, then the same confirm sheet again on a purchase.
  const handleProRequired = async (target: ConfirmTarget, options: ConfirmOptions) => {
    close();
    const purchased = await presentPaywall();
    if (!purchased) return;
    await refetchMe();
    openConfirm(target, options);
  };

  const handleDisabled = () => {
    close();
    void refetchMe();
  };

  return (
    <ImportSheetsContext.Provider value={{ openConfirm, openProgress }}>
      {children}
      <Modal
        visible={view !== null}
        transparent
        animationType="fade"
        onRequestClose={view?.kind === 'progress' ? closeProgress : close}
      >
        <View style={styles.overlay}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={view?.kind === 'progress' ? closeProgress : close}
          />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + Spacing.lg }]}>
            <ScrollView bounces={false} showsVerticalScrollIndicator={false}>
              {view?.kind === 'confirm' && (
                <ImportConfirmSheet
                  key={view.key}
                  target={view.target}
                  onAdded={(item, created) => handleAdded(item, created, view.options)}
                  onCancel={close}
                  onProRequired={() => void handleProRequired(view.target, view.options)}
                  onDisabled={handleDisabled}
                />
              )}
              {view?.kind === 'progress' && (
                <ImportProgressSheet
                  item={progressItem}
                  onDone={closeProgress}
                  onListen={listenFromProgress}
                  onTryAgain={tryAgain}
                />
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </ImportSheetsContext.Provider>
  );
}

export function useImportSheets(): ImportSheetsValue {
  const ctx = useContext(ImportSheetsContext);
  if (!ctx) throw new Error('useImportSheets must be used within <ImportSheetsProvider>');
  return ctx;
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.6)',
  },
  sheet: {
    maxHeight: '85%',
    backgroundColor: Colors.cardSolid,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
    paddingHorizontal: Spacing.xxl,
    paddingTop: Spacing.xxl,
  },
});
