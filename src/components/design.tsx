import { useEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";
import { Animated, Image, LayoutChangeEvent, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { MaterialIcons } from "@expo/vector-icons";

export const COLORS = {
  blue: "#1A56DB",
  darkBlue: "#0B1B3A",
  gold: "#F5B301",
  background: "#070D1F",
  card: "#101A33",
  white: "#FFFFFF",
  secondary: "#94A3B8",
  green: "#22C55E",
  orange: "#F97316",
  red: "#EF4444",
  border: "rgba(148,163,184,0.16)",
};

export type MaterialIconName = ComponentProps<typeof MaterialIcons>["name"];

export function AppIcon({
  name,
  size = 20,
  color = COLORS.secondary,
}: {
  name: MaterialIconName;
  size?: number;
  color?: string;
}) {
  return <MaterialIcons name={name} size={size} color={color} />;
}

export function ActionChevron({ color = "#FFFFFF", bg = "rgba(255,255,255,0.14)" }: { color?: string; bg?: string }) {
  return (
    <View style={[styles.chevronPill, { backgroundColor: bg }]}>
      <MaterialIcons name="chevron-right" size={18} color={color} />
    </View>
  );
}

export function LoadingSkeleton({ lines = 3 }: { lines?: number }) {
  const opacity = useRef(new Animated.Value(0.35)).current;

  useEffect(() => {
    const useNativeDriver = Platform.OS !== "web";
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.8, duration: 700, useNativeDriver }),
        Animated.timing(opacity, { toValue: 0.35, duration: 700, useNativeDriver }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [opacity]);

  return (
    <View style={styles.skeleton}>
      {Array.from({ length: lines }, (_, index) => (
        <Animated.View
          key={index}
          style={[styles.skeletonLine, { opacity, width: index === lines - 1 ? "62%" : "100%" }]}
        />
      ))}
    </View>
  );
}

export function AppHeader({
  back = false,
  liveStatus = "MONITOR",
}: {
  back?: boolean;
  liveStatus?: string;
}) {
  const router = useRouter();
  const statusColor = liveStatus === "OFFLINE" || liveStatus === "Disconnected" || liveStatus === "Offline"
    ? COLORS.orange
    : liveStatus === "IDLE" || liveStatus === "PAUSED" || liveStatus === "Waiting for Uno"
      ? COLORS.gold
      : liveStatus.startsWith("Connected") || liveStatus === "LIVE"
        ? COLORS.green
        : COLORS.gold;

  return (
    <View style={styles.headerWrap}>
      <View style={styles.header}>
        {back ? (
          <Pressable
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace("/");
            }}
            style={({ pressed }) => [styles.backButton, pressed && styles.backButtonPressed]}
            accessibilityRole="button"
            accessibilityLabel="Back"
          >
            <AppIcon name="arrow-back" size={20} color={COLORS.white} />
          </Pressable>
        ) : null}
        <Image source={require("../../assets/images/logo.png")} style={styles.logo} resizeMode="contain" />
        <Text style={styles.brand}>NetGuard</Text>
        <View style={[styles.statusPill, { borderColor: `${statusColor}40`, backgroundColor: `${statusColor}14` }]}>
          <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
          <Text style={[styles.statusText, { color: statusColor }]} numberOfLines={1}>{liveStatus}</Text>
        </View>
      </View>
      <View style={styles.divider} />
    </View>
  );
}

export function NetworkLineGraph({
  values,
  secondaryValues,
  labels,
  color = COLORS.blue,
  secondaryColor = COLORS.gold,
}: {
  values: ReadonlyArray<number>;
  secondaryValues?: ReadonlyArray<number>;
  labels: ReadonlyArray<string>;
  color?: string;
  secondaryColor?: string;
}) {
  const [width, setWidth] = useState(0);
  const height = 136;
  const onLayout = (event: LayoutChangeEvent): void => setWidth(event.nativeEvent.layout.width);
  const maximum = Math.max(1, ...values, ...(secondaryValues ?? []));
  const pointsFor = (series: ReadonlyArray<number>) => series.map((value, index) => ({
    x: series.length < 2 ? width / 2 : (index / (series.length - 1)) * width,
    y: height - (Math.max(0, value) / maximum) * (height - 16) - 8,
  }));
  const series = [
    { points: pointsFor(values), color, key: "primary" },
    ...(secondaryValues ? [{ points: pointsFor(secondaryValues), color: secondaryColor, key: "secondary" }] : []),
  ];
  const formatScale = (value: number): string =>
    value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M`
      : value >= 1_000 ? `${(value / 1_000).toFixed(1)}K`
        : `${Math.round(value)}`;

  return (
    <View style={styles.graphContainer}>
      <View style={styles.axisLabels}>
        <Text style={styles.axisText}>{formatScale(maximum)}</Text>
        <Text style={styles.axisText}>{formatScale(maximum / 2)}</Text>
        <Text style={styles.axisText}>0</Text>
      </View>
      <View style={styles.graphMain} onLayout={onLayout}>
        {[0, 0.5, 1].map((fraction) => (
          <View key={fraction} style={[styles.gridLine, { top: `${fraction * 100}%` }]} />
        ))}
        {series.map((item) => (
          <View key={item.key} pointerEvents="none">
            {item.points.slice(0, -1).map((point, index) => {
              const next = item.points[index + 1];
              if (!next) return null;
              const dx = next.x - point.x;
              const dy = next.y - point.y;
              const length = Math.sqrt(dx * dx + dy * dy);
              const angle = Math.atan2(dy, dx);
              return (
                <View
                  key={`line-${index}`}
                  style={[
                    styles.graphSegment,
                    {
                      left: (point.x + next.x) / 2 - length / 2,
                      top: (point.y + next.y) / 2 - 1,
                      width: length,
                      backgroundColor: item.color,
                      transform: [{ rotate: `${angle}rad` }],
                    },
                  ]}
                />
              );
            })}
            {item.points.map((point, index) => (
              <View
                key={`point-${index}`}
                style={[styles.graphPoint, { left: point.x - 4, top: point.y - 4, backgroundColor: item.color }]}
              />
            ))}
          </View>
        ))}
      </View>
      <View style={styles.graphLabels}>
        {labels.map((label, index) => (
          <Text key={`${label}-${index}`} style={styles.graphLabel} numberOfLines={1}>{label}</Text>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  headerWrap: { paddingTop: 6, marginBottom: 16 },
  header: { minHeight: 42, flexDirection: "row", alignItems: "center", gap: 10 },
  backButton: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 11,
    backgroundColor: COLORS.card,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  backButtonPressed: { opacity: 0.78 },
  logo: { width: 30, height: 30 },
  brand: { flex: 1, color: COLORS.white, fontSize: 20, fontWeight: "800", letterSpacing: -0.3 },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 99,
    borderWidth: 1,
    maxWidth: "56%",
  },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  statusText: { fontSize: 11, fontWeight: "700" },
  divider: { height: 1, marginTop: 12, backgroundColor: "rgba(245,179,1,0.45)" },
  chevronPill: {
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  graphContainer: { flexDirection: "row", alignItems: "stretch", minHeight: 170 },
  axisLabels: { width: 40, height: 132, justifyContent: "space-between", paddingVertical: 2 },
  axisText: { color: COLORS.secondary, fontSize: 12, textAlign: "right", paddingRight: 7 },
  graphMain: { flex: 1, height: 132, position: "relative", overflow: "hidden" },
  gridLine: { position: "absolute", left: 0, right: 0, height: 1, backgroundColor: "rgba(148,163,184,0.15)" },
  graphSegment: { position: "absolute", height: 2 },
  graphPoint: { position: "absolute", width: 8, height: 8, borderRadius: 4 },
  graphLabels: { position: "absolute", left: 40, right: 0, bottom: 0, flexDirection: "row", justifyContent: "space-between", gap: 4 },
  graphLabel: { flex: 1, color: COLORS.secondary, fontSize: 11, textAlign: "center" },
  skeleton: { width: "100%", gap: 10, paddingVertical: 6 },
  skeletonLine: { height: 14, borderRadius: 7, backgroundColor: "rgba(148,163,184,0.22)" },
});
