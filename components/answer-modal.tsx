import { useTranslation } from 'react-i18next';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { PulsingDot } from '@/components/pulsing-dot';
import { QAFields, visibleAnswer } from '@/components/qa-fields';
import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';

/** A just-asked question and its answer, which may still be arriving. */
export interface AskResult {
  question: string;
  /** The answer so far (Markdown); the whole answer once `streaming` is false. */
  answer: string;
  /** More of the answer is coming. */
  streaming: boolean;
  /** The stream broke after the question arrived: `answer` is what came, and the
   * question wasn't saved or counted. */
  incomplete: boolean;
}

interface Props {
  result: AskResult | null;
  onClose: () => void;
}

/** Shows the answer to a just-asked question, filling in as it arrives. Dismiss by
 * tapping outside or ✕; past answers stay reachable through the Q&A history modal. */
export function AnswerModal({ result, onClose }: Props) {
  const { t } = useTranslation();
  // A partial answer shows only whole words, with open markup closed. It is always a
  // string, so QAFields never says "no answer" about one that is still arriving.
  const answer = !result
    ? ''
    : result.streaming || result.incomplete
      ? visibleAnswer(result.answer)
      : result.answer;

  return (
    <Modal
      visible={!!result}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      {/* Backdrop is a sibling behind the card (not a wrapping Pressable):
          a pressable ancestor steals drag gestures from the ScrollView. */}
      <View style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.card}>
          {result && (
            <>
              <View style={styles.header}>
                <Pressable onPress={onClose} hitSlop={12}>
                  <ThemedText style={styles.close}>✕</ThemedText>
                </Pressable>
              </View>
              <ScrollView style={styles.body} showsVerticalScrollIndicator={false}>
                <QAFields question={result.question} answer={answer} />
                {result.streaming && <PulsingDot color={Colors.cyan} size={8} />}
                {result.incomplete && (
                  <ThemedText style={styles.incomplete}>{t('qa.incomplete')}</ThemedText>
                )}
              </ScrollView>
            </>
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
    justifyContent: 'flex-end',
    marginBottom: Spacing.md,
  },
  close: {
    fontSize: 20,
    color: Colors.textMuted,
  },
  body: {
    // flexShrink lets the ScrollView shrink to the card's maxHeight instead of
    // being laid out at full content height (which clips without ever becoming
    // scrollable).
    flexGrow: 0,
    flexShrink: 1,
  },
  incomplete: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
  },
});
