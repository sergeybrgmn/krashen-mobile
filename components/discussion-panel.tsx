import { Ionicons } from '@expo/vector-icons';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { PulsingDot } from '@/components/pulsing-dot';
import { AnswerText, visibleAnswer } from '@/components/qa-fields';
import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';

export interface DiscussionTurn {
  /** Stays the same for as long as the turn is on screen: the saved id for a turn loaded
   * from History, a per-question id for one asked here. The panel's React key, and how it
   * tells a new turn from one that is still filling in. */
  key: string;
  /** The saved question's id; null while streaming, and for a turn the server didn't save. */
  id: string | null;
  question: string;
  /** The answer so far (Markdown); the whole answer once `streaming` is false. */
  answer: string;
  streaming: boolean;
  /** The stream broke after the question arrived. Not saved, not counted. */
  incomplete: boolean;
}

export interface OpenDiscussion {
  /** null until the first turn is saved. */
  conversationId: string | null;
  turns: DiscussionTurn[];
}

interface Props {
  discussion: OpenDiscussion;
  onClose: () => void;
}

/** A discussion, in the transcript's place under the row with Back, Play and Ask: its
 * turns, oldest first, the newest answer filling in as it arrives. */
export function DiscussionPanel({ discussion, onClose }: Props) {
  const { t } = useTranslation();
  const { turns } = discussion;
  const scrollRef = useRef<ScrollView>(null);
  // The height of the scrolling area. The last turn is at least this tall, so a scroll can
  // bring its question to the top however short its answer is.
  const [viewportHeight, setViewportHeight] = useState(0);
  // What was last laid out, for deciding when and where to scroll; never rendered.
  const layout = useRef({ viewport: 0, content: 0, turnTop: new Map<string, number>() });
  // The turn whose question still has to be scrolled to the top, if any. Only a new
  // question glides there; the rest jump.
  const scrollTarget = useRef<{ key: string; animated: boolean } | null>(null);
  // The turn last brought to the top, until the listener scrolls. If the panel's height
  // changes meanwhile (the controls above it change size), iOS clamps the offset before
  // the last turn's minHeight catches up, and the question would end short of the top.
  const pinned = useRef<string | null>(null);
  const hasScrolled = useRef(false);

  const lastKey = turns.length > 0 ? turns[turns.length - 1].key : null;

  // Only once the target's place is known and the content is tall enough for it to reach
  // the top: earlier, the scroll would stop short of it. Each layout callback tries again.
  // The point of slack absorbs layout rounding to the pixel grid.
  const tryScroll = useCallback(() => {
    const target = scrollTarget.current;
    if (target === null) return;
    const { viewport, content, turnTop } = layout.current;
    const y = turnTop.get(target.key);
    if (viewport <= 0 || y === undefined || content + 1 < y + viewport) return;
    scrollTarget.current = null;
    pinned.current = target.key;
    hasScrolled.current = true;
    scrollRef.current?.scrollTo({ y, animated: target.animated });
  }, []);

  // A new last turn (a question just asked), or the panel just opened: bring the last
  // question to the top. An answer filling in changes neither, so it never scrolls. The
  // first scroll lands a discussion just opened on its last turn: a jump, not a glide
  // through everything above it.
  useEffect(() => {
    scrollTarget.current =
      lastKey === null ? null : { key: lastKey, animated: hasScrolled.current };
    tryScroll();
  }, [lastKey, tryScroll]);

  return (
    <View style={styles.container}>
      {/* The right side stays free for Listen. */}
      <View style={styles.strip}>
        <Pressable
          style={styles.backButton}
          onPress={onClose}
          hitSlop={8}
          accessibilityRole="button"
        >
          <Ionicons name="close" size={18} color={Colors.cyan} />
          <ThemedText style={styles.backText}>{t('discussion.backToTranscript')}</ThemedText>
        </Pressable>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={() => {
          pinned.current = null;
        }}
        onLayout={(e) => {
          const { height } = e.nativeEvent.layout;
          if (height !== layout.current.viewport && pinned.current && !scrollTarget.current) {
            scrollTarget.current = { key: pinned.current, animated: false };
          }
          layout.current.viewport = height;
          setViewportHeight(height);
          tryScroll();
        }}
        onContentSizeChange={(_, height) => {
          layout.current.content = height;
          tryScroll();
        }}
      >
        {turns.map((turn, i) => {
          const isLast = i === turns.length - 1;
          // A partial answer shows only whole words, with open markup closed.
          const answer =
            turn.streaming || turn.incomplete ? visibleAnswer(turn.answer) : turn.answer;
          return (
            <Fragment key={turn.key}>
              {i > 0 && <View style={styles.divider} />}
              <View
                style={[styles.turn, isLast && { minHeight: viewportHeight }]}
                onLayout={(e) => {
                  layout.current.turnTop.set(turn.key, e.nativeEvent.layout.y);
                  tryScroll();
                }}
              >
                {turn.question !== '' && (
                  <ThemedText style={styles.question}>{turn.question}</ThemedText>
                )}
                {answer !== '' && <AnswerText text={answer} />}
                {turn.streaming && <PulsingDot color={Colors.cyan} size={8} />}
                {turn.incomplete && (
                  <ThemedText style={styles.incomplete}>{t('qa.incomplete')}</ThemedText>
                )}
              </View>
            </Fragment>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  // The transcript's box, so the swap doesn't move anything around it.
  container: {
    flex: 1,
    backgroundColor: Colors.card,
    borderRadius: Radii.lg,
    overflow: 'hidden',
  },
  strip: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'stretch',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.border,
  },
  backButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
    paddingRight: Spacing.md,
  },
  backText: {
    fontSize: 15,
    color: Colors.cyan,
  },
  scroll: {
    flex: 1,
  },
  turn: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.sm,
    gap: Spacing.sm,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: Spacing.lg,
    backgroundColor: Colors.border,
  },
  question: {
    fontSize: 15,
    lineHeight: 22,
    color: Colors.cyan,
    fontStyle: 'italic',
  },
  incomplete: {
    fontSize: 13,
    lineHeight: 18,
    color: Colors.textMuted,
  },
});
