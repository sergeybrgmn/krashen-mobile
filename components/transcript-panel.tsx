import { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Colors, Radii, Spacing } from '@/constants/theme';
import { Segment, WordExplanation } from '@/services/api';

interface Props {
  segments: Segment[];
  explanations: Record<string, { words: WordExplanation[] }>;
  currentTime: number;
  /** Most previous segments to render above the current one (EpisodeData.transcript_window). */
  transcriptWindow: number;
  loading: boolean;
  onWordPress: (word: WordExplanation, segmentIndex: number) => void;
  onWordHold: WordHoldHandler;
  onWordRelease: () => void;
}

/** A word held past HOLD_DELAY_MS: window coordinates (measureInWindow's) of the finger's
 * x and of the word's top edge. */
export type WordHoldHandler = (
  word: WordExplanation,
  segmentIndex: number,
  windowX: number,
  wordTopWindowY: number,
) => void;

// Short tap opens the full explanation; holding this long shows just the translation.
// Shorter than iOS's usual 500 ms so the peek feels immediate, long enough that an
// ordinary tap doesn't turn into one.
const HOLD_DELAY_MS = 300;

export function findCurrentSegmentIndex(segments: Segment[], time: number): number {
  let lo = 0;
  let hi = segments.length - 1;
  let result = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].start <= time) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

// Within this long of a segment's start, "back" goes to the previous segment instead of
// restarting this one, so quick repeated taps walk back a segment at a time, the way a
// music player's "previous" button works.
const RESTART_GRACE_S = 1.5;
// Seeks can land a hair before the requested time, which would show the previous
// segment as current while paused; aim just inside the segment instead.
const SEEK_NUDGE_S = 0.05;

/** Where "back one segment" seeks to, or null when there is no segment to go back to
 * (no transcript, or still before the first segment) and the caller should fall back. */
export function segmentRewindTarget(segments: Segment[], time: number): number | null {
  const idx = findCurrentSegmentIndex(segments, time);
  if (idx < 0) return null;
  const target = time - segments[idx].start > RESTART_GRACE_S ? idx : idx - 1;
  return target >= 0 ? segments[target].start + SEEK_NUDGE_S : 0;
}

// The word is measured with measureInWindow, the same call that places the peek's host,
// rather than taken from the touch's page coordinates: on Android (Fabric, edge-to-edge)
// every measureInWindow result is shifted up by the status bar height while touch page
// coordinates are not, which put the bubble a status bar lower, under the finger.
function HoldableWord({
  word,
  text,
  segmentIndex,
  dimmed,
  onWordPress,
  onWordHold,
  onWordRelease,
}: {
  word: WordExplanation;
  text: string;
  segmentIndex: number;
  dimmed: boolean;
  onWordPress: (word: WordExplanation, segmentIndex: number) => void;
  onWordHold: WordHoldHandler;
  onWordRelease: () => void;
}) {
  const ref = useRef<View>(null);
  // The finger can lift before the measurement comes back; then there is nothing to show.
  const held = useRef(false);

  return (
    <Pressable
      ref={ref}
      onPress={() => onWordPress(word, segmentIndex)}
      onLongPress={(e) => {
        held.current = true;
        const fingerX = e.nativeEvent.locationX;
        ref.current?.measureInWindow((x, y) => {
          if (held.current) onWordHold(word, segmentIndex, x + fingerX, y);
        });
      }}
      onPressOut={() => {
        held.current = false;
        onWordRelease();
      }}
      delayLongPress={HOLD_DELAY_MS}
    >
      <ThemedText style={[styles.clickableWord, dimmed && styles.dimmed]}>{text}</ThemedText>
    </Pressable>
  );
}

function SegmentText({
  segment,
  segmentIndex,
  explanations,
  onWordPress,
  onWordHold,
  onWordRelease,
  dimmed,
}: {
  segment: Segment;
  segmentIndex: number;
  explanations: Record<string, { words: WordExplanation[] }>;
  onWordPress: (word: WordExplanation, segmentIndex: number) => void;
  onWordHold: WordHoldHandler;
  onWordRelease: () => void;
  dimmed: boolean;
}) {
  const words = explanations[String(segmentIndex)]?.words ?? [];
  const text = segment.text;

  if (words.length === 0) {
    return (
      <ThemedText style={[styles.segmentText, dimmed && styles.dimmed]}>
        {text}
      </ThemedText>
    );
  }

  // Build spans: sort words by start_char, render plain text between them.
  // Spans can overlap (a multi-word expression plus one of its own tokens, e.g.
  // "revolucion industrial" and "industrial"); keep the first and skip any span
  // that starts inside or before what we have already rendered.
  const sorted = [...words].sort((a, b) => a.start_char - b.start_char);
  const parts: React.ReactNode[] = [];
  let lastEnd = 0;

  sorted.forEach((w, i) => {
    if (w.start_char < lastEnd || w.start_char >= text.length) return;
    if (w.start_char > lastEnd) {
      parts.push(
        <ThemedText
          key={`plain-${i}`}
          style={[styles.segmentText, dimmed && styles.dimmed]}
        >
          {text.slice(lastEnd, w.start_char)}
        </ThemedText>,
      );
    }
    parts.push(
      <HoldableWord
        key={`word-${i}`}
        word={w}
        text={text.slice(w.start_char, w.end_char)}
        segmentIndex={segmentIndex}
        dimmed={dimmed}
        onWordPress={onWordPress}
        onWordHold={onWordHold}
        onWordRelease={onWordRelease}
      />,
    );
    lastEnd = w.end_char;
  });

  if (lastEnd < text.length) {
    parts.push(
      <ThemedText
        key="plain-end"
        style={[styles.segmentText, dimmed && styles.dimmed]}
      >
        {text.slice(lastEnd)}
      </ThemedText>,
    );
  }

  return <View style={styles.segmentRow}>{parts}</View>;
}

export function TranscriptPanel({
  segments,
  explanations,
  currentTime,
  transcriptWindow,
  loading,
  onWordPress,
  onWordHold,
  onWordRelease,
}: Props) {
  const currentIdx = useMemo(
    () => findCurrentSegmentIndex(segments, currentTime),
    [segments, currentTime],
  );
  const [boxHeight, setBoxHeight] = useState(0);
  const [currentHeight, setCurrentHeight] = useState(0);

  if (loading) {
    return (
      <View style={[styles.container, styles.centered]}>
        <ActivityIndicator color={Colors.cyan} />
      </View>
    );
  }

  // Text is anchored to the bottom, so a current segment taller than the box would lose
  // its first words off the top. Then it is shown alone, from its start.
  const currentOverflows = currentIdx >= 0 && boxHeight > 0 && currentHeight > boxHeight;
  const firstIdx = currentOverflows ? currentIdx : Math.max(0, currentIdx - transcriptWindow);
  const visible: number[] = [];
  for (let i = firstIdx; currentIdx >= 0 && i <= currentIdx; i++) visible.push(i);

  return (
    <View style={styles.container}>
      <View
        style={[styles.column, currentOverflows && styles.columnFromTop]}
        onLayout={(e) => setBoxHeight(e.nativeEvent.layout.height)}
      >
        {visible.map((i) => (
          <View
            key={i}
            onLayout={
              i === currentIdx
                ? (e) => setCurrentHeight(e.nativeEvent.layout.height)
                : undefined
            }
          >
            <SegmentText
              segment={segments[i]}
              segmentIndex={i}
              explanations={explanations}
              onWordPress={onWordPress}
              onWordHold={onWordHold}
              onWordRelease={onWordRelease}
              dimmed={i !== currentIdx}
            />
          </View>
        ))}
      </View>
      {!currentOverflows && <View pointerEvents="none" style={styles.topFade} />}
    </View>
  );
}

// Colors.card composited on the black screen background: the fade has to end in the
// color the box actually shows, or its top edge would read as a band.
const CARD_ON_BLACK = '14, 21, 38';

const styles = StyleSheet.create({
  // A fixed box (the player gives it the free height): older segments run off the top
  // under a fade, so its size no longer depends on how long the segments are. How many
  // are rendered comes from the server (transcript_window).
  container: {
    flex: 1,
    backgroundColor: Colors.card,
    borderRadius: Radii.lg,
    padding: Spacing.lg,
    overflow: 'hidden',
  },
  centered: {
    justifyContent: 'center',
  },
  column: {
    flex: 1,
    justifyContent: 'flex-end',
    gap: Spacing.md,
  },
  columnFromTop: {
    justifyContent: 'flex-start',
  },
  topFade: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 56,
    experimental_backgroundImage: `linear-gradient(to bottom, rgba(${CARD_ON_BLACK}, 1), rgba(${CARD_ON_BLACK}, 0))`,
  },
  segmentRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  segmentText: {
    fontSize: 20,
    lineHeight: 30,
    color: Colors.textPrimary,
  },
  dimmed: {
    opacity: 0.5,
  },
  clickableWord: {
    fontSize: 20,
    lineHeight: 30,
    color: Colors.textPrimary,
    textDecorationLine: 'underline',
    textDecorationColor: Colors.cyan,
  },
});
