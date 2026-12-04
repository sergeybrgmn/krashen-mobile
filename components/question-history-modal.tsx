import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { useEpisodeConversations } from '@/hooks/use-episode-conversations';
import { Conversation } from '@/services/api';

interface Props {
  visible: boolean;
  episodeId: string | null;
  onClose: () => void;
  /** A discussion was tapped: the player opens it in place of the transcript. */
  onOpenDiscussion: (conversation: Conversation) => void;
}

/** The user's discussions in this episode, the most recently continued first. Tapping
 * one opens it on the player, where Ask continues it; ✕ (or tapping outside) returns to
 * the player. */
export function QuestionHistoryModal({ visible, episodeId, onClose, onOpenDiscussion }: Props) {
  const { t, i18n } = useTranslation();
  const { conversations, loading, error } = useEpisodeConversations(episodeId, visible);

  const formatDate = (iso: string) =>
    new Date(iso).toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' });

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      {/* Backdrop is a sibling behind the card (not a wrapping Pressable):
          a pressable ancestor steals drag gestures from the FlatList. */}
      <View style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.card}>
          <View style={styles.header}>
            <ThemedText style={styles.title}>{t('qa.historyTitle')}</ThemedText>
            <Pressable onPress={onClose} hitSlop={12}>
              <ThemedText style={styles.close}>✕</ThemedText>
            </Pressable>
          </View>

          {loading ? (
            <ActivityIndicator color={Colors.cyan} style={styles.placeholder} />
          ) : error ? (
            <ThemedText style={styles.placeholderText}>{t('qa.historyError')}</ThemedText>
          ) : conversations.length === 0 ? (
            <ThemedText style={styles.placeholderText}>{t('qa.historyEmpty')}</ThemedText>
          ) : (
            <FlatList
              style={styles.body}
              data={conversations}
              keyExtractor={(item) => item.id}
              showsVerticalScrollIndicator={false}
              renderItem={({ item }) => (
                <Pressable
                  style={styles.row}
                  onPress={() => {
                    onOpenDiscussion(item);
                    onClose();
                  }}
                >
                  <ThemedText style={styles.rowDate}>
                    {formatDate(item.last_question_at)}
                  </ThemedText>
                  <View style={styles.rowText}>
                    <ThemedText style={styles.rowQuestion} numberOfLines={2}>
                      {item.questions[0]?.question ?? ''}
                    </ThemedText>
                    {item.questions.length > 1 && (
                      <ThemedText style={styles.rowCount}>
                        {t('qa.turnCount', { count: item.questions.length })}
                      </ThemedText>
                    )}
                  </View>
                  <Ionicons name="chevron-forward" size={16} color={Colors.textMuted} />
                </Pressable>
              )}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.7)',
    justifyContent: 'center',
    paddingHorizontal: Spacing.xl,
  },
  card: {
    backgroundColor: Colors.card,
    borderRadius: Radii.sm,
    padding: Spacing.xxl,
    maxHeight: '80%',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.lg,
  },
  title: {
    fontSize: 17,
    fontWeight: 'bold',
    color: Colors.textPrimary,
  },
  close: {
    fontSize: 20,
    color: Colors.textMuted,
  },
  body: {
    // flexShrink lets the FlatList shrink to the card's maxHeight instead of being laid
    // out at full content height (which clips without ever becoming scrollable).
    flexGrow: 0,
    flexShrink: 1,
  },
  placeholder: {
    marginVertical: Spacing.xl,
  },
  placeholderText: {
    fontSize: 15,
    color: Colors.textSecondary,
    marginVertical: Spacing.md,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  rowDate: {
    fontSize: 13,
    color: Colors.cyan,
    minWidth: 48,
  },
  rowText: {
    flex: 1,
    gap: 2,
  },
  rowQuestion: {
    fontSize: 14,
    lineHeight: 20,
    color: Colors.textPrimary,
  },
  rowCount: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
  },
});
