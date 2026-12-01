import { ScrollView, StyleSheet, View } from "react-native";
import { Sheet, SheetHeader } from "@/components/ui/Sheet";

import { Icon } from "@/components/ui/Icon";
import { Illustration } from "@/components/ui/Illustration";
import { Radius } from "@/constants/theme";
import React, { useEffect, useState } from "react";
import * as repo from "@/lib/logic/repo";
import { PressableScale } from "@/components/ui/PressableScale";
import { useHistoryStore } from "@/lib/stores/historyStore";
import { useTimeStore } from "@/lib/stores/timeStore";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { SheetProps } from "react-native-actions-sheet";
import { ThemedText } from "@/components/themed-text";
import { fromLocalDate } from "@/lib/logic/dates";
import { useTheme } from "@/hooks/use-theme";

type DayDetailsModalProps = SheetProps<"day-details-sheet">;

// due: false = a day it wasn't due (done = a bonus day)
type Item = { id: string; title: string; done: boolean; avoid?: boolean; due?: boolean };

export const DayDetailsModal: React.FC<DayDetailsModalProps> = ({
  sheetId,
  payload,
}) => {
  const { colors } = useTheme();
  const date = payload?.date;
  const setHabitDone = useHistoryStore((s) => s.setHabitDone);
  const [habits, setHabits] = useState<Item[] | null>(null);
  const [tasks, setTasks] = useState<Item[]>([]);

  useEffect(() => {
    if (!date) return;
    let cancelled = false;
    const today = useTimeStore.getState().getCurrentDate();
    repo
      .getDaySnapshot(date, today)
      .then((snap) => {
        if (cancelled) return;
        setHabits(
          snap.habits.map((h) => ({
            id: h.habit.id,
            title: h.habit.title,
            done: h.isCompleted,
            avoid: h.habit.kind === "avoid",
            due: h.isDue,
          }))
        );
        setTasks(
          snap.tasks.map((t) => ({ id: t.task.id, title: t.task.title, done: t.isCompleted }))
        );
      })
      .catch((err) => console.error("Failed to load day", err));
    return () => {
      cancelled = true;
    };
  }, [date]);

  if (!date) return null;

  // Optimistic: flip the row now, put it back if saving fails
  const toggleHabit = (id: string) => {
    const before = habits;
    const target = habits?.find((h) => h.id === id);
    if (!before || !target) return;
    setHabits(before.map((h) => (h.id === id ? { ...h, done: !h.done } : h)));
    setHabitDone(id, date, !target.done).catch((err) => {
      console.error("Habit fix failed", err);
      setHabits(before);
    });
  };

  // Due ones make up the day; the rest can be logged as bonus days
  const habitList = (habits ?? []).filter((h) => h.due !== false);
  const offList = (habits ?? []).filter((h) => h.due === false);
  const habitsDone = habitList.filter((h) => h.done).length;
  const tasksDone = tasks.filter((t) => t.done).length;
  const isPerfectDay = habitList.length > 0 && habitsDone === habitList.length;
  const day = fromLocalDate(date);
  // Today isn't over yet, so nothing is "Missed" until it is
  const missLabel = date >= useTimeStore.getState().getCurrentDate() ? "Not yet" : "Missed";

  return (
    <Sheet id={sheetId}>
      <SheetHeader sheetId={sheetId} eyebrow={day.format("dddd")} title={day.format("MMMM D")} />

      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        {isPerfectDay && (
          <View style={[styles.perfect, { backgroundColor: colors.habitSoft }]}>
            <Illustration name="sunrise" size={44} />
            <View style={styles.flex}>
              <ThemedText type="heading" style={{ color: colors.habit }}>
                A perfect day
              </ThemedText>
              <ThemedText type="caption" tone="textSecondary">
                Every habit, done.
              </ThemedText>
            </View>
          </View>
        )}

        <View>
          <SectionHeader
            title="Habits"
            detail={habitList.length ? `${habitsDone} of ${habitList.length}` : undefined}
          />
          {habits === null ? null : habitList.length + offList.length === 0 ? (
            <ThemedText type="callout" tone="textTertiary" style={styles.none}>
              No habits that day.
            </ThemedText>
          ) : (
            <>
              {habitList.length === 0 && (
                <ThemedText type="callout" tone="textTertiary" style={styles.none}>
                  No habits due that day.
                </ThemedText>
              )}
              {[...habitList, ...offList].map((h) => (
                <PressableScale
                  key={h.id}
                  haptics="light"
                  onPress={() => toggleHabit(h.id)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: h.done }}
                >
                  <Row
                    title={h.title}
                    done={h.done}
                    color={colors.habit}
                    missLabel={h.avoid ? "Slipped" : missLabel}
                    bonus={h.due === false}
                  />
                </PressableScale>
              ))}
              <ThemedText type="caption" tone="textTertiary" style={styles.hint}>
                Tap a habit to fix this day.
              </ThemedText>
            </>
          )}
        </View>

        <View>
          <SectionHeader
            title="Tasks"
            detail={tasks.length ? `${tasksDone} of ${tasks.length}` : undefined}
          />
          {tasks.length === 0 ? (
            <ThemedText type="callout" tone="textTertiary" style={styles.none}>
              Nothing planned.
            </ThemedText>
          ) : (
            tasks.map((t) => (
              <Row
                key={t.id}
                title={t.title}
                done={t.done}
                color={colors.primary}
                missLabel={missLabel}
              />
            ))
          )}
        </View>
      </ScrollView>
    </Sheet>
  );
};

// bonus: a habit on a day it wasn't due. Done shows a hollow check; not done isn't a miss.
function Row({
  title,
  done,
  color,
  missLabel = "Missed",
  bonus = false,
}: {
  title: string;
  done: boolean;
  color: string;
  /** Shown when not done: "Not yet" today, and a habit to avoid "Slipped" */
  missLabel?: string;
  bonus?: boolean;
}) {
  const { colors } = useTheme();
  const note = bonus ? (done ? "Bonus" : "Not due") : done ? null : missLabel;
  return (
    <View style={styles.row}>
      <View
        style={[
          styles.dot,
          done && bonus
            ? { backgroundColor: "transparent", borderColor: color }
            : done
              ? { backgroundColor: color, borderColor: color }
              : { backgroundColor: colors.surfaceSunken, borderColor: colors.borderStrong },
        ]}
      >
        {done && (
          <Icon name="check" size={12} color={bonus ? color : colors.onPrimary} weight="bold" />
        )}
      </View>
      <ThemedText
        type="body"
        tone={done ? "text" : "textTertiary"}
        style={styles.flex}
      >
        {title}
      </ThemedText>
      {note && (
        <ThemedText type="caption" tone="textTertiary">
          {note}
        </ThemedText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: { maxHeight: 520 },
  content: { paddingHorizontal: 20, gap: 20, paddingBottom: 8 },
  perfect: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 12,
    borderRadius: Radius.lg,
  },
  flex: { flex: 1 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 9,
    paddingHorizontal: 4,
  },
  dot: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  none: { paddingHorizontal: 4 },
  hint: { paddingHorizontal: 4, paddingTop: 4 },
});
