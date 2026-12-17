import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import React, { useEffect } from "react";
import { StyleSheet, View } from "react-native";

import { useTheme } from "@/hooks/use-theme";

const DOTS = 10;
const RADIUS = 46;
const RING = 64;

/**
 * The Perfect Day moment (issue #7): a soft ring and a small burst of dots spreading
 * from the card's sunrise, gone in under a second. Sits over the card, ignores touches.
 */
export function PerfectDayBurst({ size }: { size: number }) {
  const { colors } = useTheme();
  const t = useSharedValue(0);

  useEffect(() => {
    t.value = withTiming(1, { duration: 900, easing: Easing.out(Easing.cubic) });
  }, [t]);

  const ring = useAnimatedStyle(() => ({
    opacity: 0.5 * (1 - t.value),
    transform: [{ scale: 0.4 + t.value * 1.2 }],
  }));

  return (
    <View pointerEvents="none" style={[styles.wrap, { width: size, height: size }]}>
      <Animated.View style={[styles.ring, { borderColor: colors.habit }, ring]} />
      {Array.from({ length: DOTS }, (_, i) => (
        <Dot
          key={i}
          angle={(i / DOTS) * Math.PI * 2 - Math.PI / 2}
          color={i % 3 === 0 ? colors.streak : colors.habit}
          delay={(i % 2) * 60}
          size={i % 2 ? 5 : 7}
        />
      ))}
    </View>
  );
}

function Dot({ angle, color, delay, size }: { angle: number; color: string; delay: number; size: number }) {
  const t = useSharedValue(0);

  useEffect(() => {
    t.value = withDelay(delay, withTiming(1, { duration: 800, easing: Easing.out(Easing.quad) }));
  }, [t, delay]);

  const style = useAnimatedStyle(() => {
    const r = RADIUS * (0.35 + 0.65 * t.value);
    return {
      opacity: t.value < 0.15 ? t.value / 0.15 : 1 - (t.value - 0.15) / 0.85,
      transform: [
        { translateX: Math.cos(angle) * r },
        { translateY: Math.sin(angle) * r },
        { scale: 1 - 0.5 * t.value },
      ],
    };
  });

  return (
    <Animated.View
      style={[
        styles.dot,
        { width: size, height: size, borderRadius: size / 2, backgroundColor: color },
        style,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: "center", justifyContent: "center" },
  ring: {
    position: "absolute",
    width: RING,
    height: RING,
    borderRadius: RING / 2,
    borderWidth: 2,
  },
  dot: { position: "absolute" },
});
