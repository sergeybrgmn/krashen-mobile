import { useEffect, useRef } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import { Colors, Radii } from '@/constants/theme';

/** How far past the server's value the bar may creep between updates. */
const CREEP_MAX = 0.1;
/** The bar never creeps to the end: only the server says a step is done. */
const CREEP_CAP = 0.97;
const TO_SERVER_MS = 600;

interface Props {
  /** The measured share of the active step that is done, 0 to 1. Always wins. */
  progress: number;
  /** Changes when the step changes: the bar jumps to the new value instead of sliding back. */
  stage: string;
  /** The server's estimate of the step's remaining seconds: the pace the bar may creep at
   * between updates. Null or 0: it holds still. */
  secondsLeft: number | null;
  height?: number;
  style?: StyleProp<ViewStyle>;
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

/**
 * A thin bar for one step of an import. It animates toward each new server value, then creeps on
 * at the pace the estimate implies, so it visibly lives between polls, but never more than a tenth
 * of the bar past the last server value and never to the end. A lower server value pulls it back.
 */
export function ImportProgressBar({ progress, stage, secondsLeft, height = 4, style }: Props) {
  const value = useSharedValue(clamp(progress));
  const stageRef = useRef(stage);
  // The pace is read when a new value arrives; a new estimate alone doesn't restart the creep.
  const secondsLeftRef = useRef(secondsLeft);
  useEffect(() => {
    secondsLeftRef.current = secondsLeft;
  }, [secondsLeft]);

  useEffect(() => {
    const server = clamp(progress);
    const newStage = stageRef.current !== stage;
    stageRef.current = stage;
    cancelAnimation(value);

    const left = secondsLeftRef.current;
    const target = Math.min(server + CREEP_MAX, CREEP_CAP);
    const rate = left && left > 0 ? (1 - server) / left : 0; // share of the bar per second
    const creep =
      rate > 0 && target > server
        ? withTiming(target, {
            duration: ((target - server) / rate) * 1000,
            easing: Easing.linear,
          })
        : null;

    const toServer = withTiming(server, { duration: newStage ? 0 : TO_SERVER_MS });
    value.set(creep ? withSequence(toServer, creep) : toServer);
    return () => cancelAnimation(value);
  }, [progress, stage, value]);

  const fillStyle = useAnimatedStyle(() => ({ width: `${value.get() * 100}%` }));

  return (
    <View style={[styles.track, { height }, style]}>
      <Animated.View style={[styles.fill, fillStyle]} />
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    borderRadius: Radii.pill,
    backgroundColor: Colors.border,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: Radii.pill,
    backgroundColor: Colors.cyan,
  },
});
