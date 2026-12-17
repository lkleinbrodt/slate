import Animated, { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";
import { StyleSheet, View } from "react-native";

import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { HabitItem } from "@/components/HabitItem";
import { Illustration } from "@/components/ui/Illustration";
import React from "react";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { SheetManager } from "react-native-actions-sheet";
import { ThemedText } from "@/components/themed-text";
import { PressableScale } from "@/components/ui/PressableScale";
import { addDays } from "@/lib/logic/dates";
import { useTimeStore } from "@/lib/stores/timeStore";
import type { Habit } from "@/components/types";
import { Checkbox } from "@/components/ui/Checkbox";
import { Icon } from "@/components/ui/Icon";
import { Radius } from "@/constants/theme";
import { habitDaysLabel } from "@/lib/logic/habitDays";
import { useTheme } from "@/hooks/use-theme";
import { usePerfectDayMoment } from "@/hooks/use-perfect-day-moment";
import { PerfectDayBurst } from "./PerfectDayBurst";

type Hint = "dont-miss" | "make-up" | null;

interface HabitsSectionProps {
  /** Today's logical date, YYYY-MM-DD */
  date: string;
  /** Habits due today: the grid, the count and Perfect Day */
  habits: Habit[];
  /** Active habits not due today: can still be done as a bonus */
  offHabits: Habit[];
  completedIds: Set<string>;
  habitStreaks: Record<string, number>;
  habitHints: Record<string, Hint>;
  onToggle: (habitId: string) => void;
}

export const HabitsSection: React.FC<HabitsSectionProps> = ({
  date,
  habits,
  offHabits,
  completedIds,
  habitStreaks,
  habitHints,
  onToggle,
}) => {
  const { colors } = useTheme();
  const doneCount = habits.filter((h) => completedIds.has(h.id)).length;
  const isPerfect = habits.length > 0 && doneCount === habits.length;
  const hasAny = habits.length + offHabits.length > 0;
  // Checking off the day's last habit plays the moment once (lib/logic/perfectDay.ts)
  const burst = usePerfectDayMoment(date, isPerfect, doneCount);

  // Pair habits into rows of two for the grid
  const rows: Habit[][] = [];
  for (let i = 0; i < habits.length; i += 2) rows.push(habits.slice(i, i + 2));

  return (
    <View>
      <SectionHeader
        title="Habits"
        detail={habits.length ? `${doneCount} of ${habits.length}` : undefined}
        accessory={
          hasAny && (
            // Forgot to check one off yesterday? Fix it from the day's sheet
            <PressableScale
              hitSlop={8}
              onPress={() =>
                SheetManager.show("day-details-sheet", {
                  payload: { date: addDays(useTimeStore.getState().getCurrentDate(), -1) },
                })
              }
              accessibilityLabel="Fix yesterday's habits"
            >
              <ThemedText type="captionMedium" tone="primary">
                Yesterday
              </ThemedText>
            </PressableScale>
          )
        }
      />

      {!hasAny ? (
        <Card variant="sunken">
          <EmptyState
            compact
            art="stones"
            title="No habits yet"
            body="Small things, done every day. Streaks start the first time you check one off."
            actionTitle="Add a habit"
            onAction={() =>
              SheetManager.show("add-edit-modal", {
                payload: { mode: "add", type: "habit" },
              })
            }
          />
        </Card>
      ) : (
        <View style={styles.grid}>
          {isPerfect && (
            <Animated.View entering={FadeIn.duration(400)} exiting={FadeOut.duration(200)}>
              <Card style={styles.perfect} elevation={2}>
                <Illustration name="sunrise" size={56} />
                <View style={styles.perfectText}>
                  <ThemedText type="heading">A perfect day</ThemedText>
                  <ThemedText type="callout" tone="textSecondary">
                    Every habit done. Your streaks are safe.
                  </ThemedText>
                </View>
              </Card>
              {burst !== null && (
                <View pointerEvents="none" style={styles.burst}>
                  <PerfectDayBurst key={burst} size={56} />
                </View>
              )}
            </Animated.View>
          )}
          {rows.map((row) => (
            <Animated.View
              key={row.map((h) => h.id).join("|")}
              layout={LinearTransition}
              style={styles.row}
            >
              {row.map((habit) => (
                <HabitItem
                  key={habit.id}
                  habit={habit}
                  isCompleted={completedIds.has(habit.id)}
                  streak={habitStreaks[habit.id] || 0}
                  hint={habitHints[habit.id] === "dont-miss" ? "Don't miss today" : undefined}
                  onToggle={onToggle}
                />
              ))}
              {row.length === 1 && <View style={styles.spacer} />}
            </Animated.View>
          ))}
          {habits.length === 0 && (
            <ThemedText type="callout" tone="textTertiary" style={styles.none}>
              No habits due today.
            </ThemedText>
          )}
          {offHabits.length > 0 && (
            <Animated.View layout={LinearTransition} style={styles.off}>
              <ThemedText type="captionMedium" tone="textTertiary" style={styles.offLabel}>
                Not due today
              </ThemedText>
              {offHabits.map((habit) => {
                const done = completedIds.has(habit.id);
                const streak = habitStreaks[habit.id] || 0;
                const detail = done
                  ? "Bonus day"
                  : habitHints[habit.id] === "make-up"
                    ? "Make up a missed day"
                    : habitDaysLabel(habit.days);
                return (
                  <PressableScale
                    key={habit.id}
                    haptics={done ? "light" : "medium"}
                    onPress={() => onToggle(habit.id)}
                    onLongPress={() =>
                      SheetManager.show("add-edit-modal", {
                        payload: { mode: "edit", type: "habit", itemId: habit.id },
                      })
                    }
                    style={[
                      styles.offRow,
                      { borderColor: colors.border },
                      done && { backgroundColor: colors.habitSoft, borderColor: "transparent" },
                    ]}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: done }}
                    accessibilityLabel={`${habit.title}, not due today`}
                    accessibilityHint="Long press to edit"
                  >
                    <View pointerEvents="none">
                      <Checkbox checked={done} color={colors.habit} size={22} />
                    </View>
                    <ThemedText
                      type="callout"
                      tone={done ? "text" : "textSecondary"}
                      numberOfLines={1}
                      style={styles.flex}
                    >
                      {habit.title}
                    </ThemedText>
                    <ThemedText
                      type="caption"
                      style={{
                        color:
                          habitHints[habit.id] === "make-up" && !done
                            ? colors.streak
                            : colors.textTertiary,
                      }}
                      numberOfLines={1}
                    >
                      {detail}
                    </ThemedText>
                    {streak > 0 && (
                      <View style={styles.offStreak}>
                        <Icon name="fire" size={13} color={colors.streak} weight="fill" />
                        <ThemedText type="caption" style={{ color: colors.streak }}>
                          {streak}
                        </ThemedText>
                      </View>
                    )}
                  </PressableScale>
                );
              })}
            </Animated.View>
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  grid: { gap: 12 },
  row: { flexDirection: "row", gap: 12 },
  spacer: { flexGrow: 1, flexBasis: 0 },
  perfect: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  perfectText: { flex: 1, gap: 2 },
  // Over the sunrise: the card's padding, the illustration's width
  burst: {
    position: "absolute",
    left: 16,
    top: 0,
    bottom: 0,
    width: 56,
    alignItems: "center",
    justifyContent: "center",
  },
  none: { paddingHorizontal: 4 },
  off: { gap: 6, marginTop: 4 },
  offLabel: { paddingHorizontal: 4 },
  offRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: Radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  offStreak: { flexDirection: "row", alignItems: "center", gap: 2 },
  flex: { flex: 1 },
});
