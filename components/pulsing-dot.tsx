import { useEffect, useRef } from 'react';
import { Animated, type StyleProp, type ViewStyle } from 'react-native';

interface Props {
  color: string;
  size: number;
  style?: StyleProp<ViewStyle>;
}

/** A dot that slowly fades in and out: something is still happening. Used while a
 * question is being recorded and while its answer is still arriving. */
export function PulsingDot({ color, size, style }: Props) {
  const anim = useRef(new Animated.Value(0.4)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(anim, {
          toValue: 1,
          duration: 600,
          useNativeDriver: true,
        }),
        Animated.timing(anim, {
          toValue: 0.4,
          duration: 600,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [anim]);

  return (
    <Animated.View
      style={[
        { width: size, height: size, borderRadius: size / 2, backgroundColor: color },
        style,
        { opacity: anim },
      ]}
    />
  );
}
