import { ActionSheetIOS, Alert, StyleSheet, TextInput, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { Radius, Type } from "@/constants/theme";
import React, { useEffect, useRef, useState } from "react";
import { ScrollView, SheetManager, SheetProps } from "react-native-actions-sheet";
import { Sheet, SheetHeader } from "@/components/ui/Sheet";

import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { Icon } from "@/components/ui/Icon";
import { PressableScale, haptic } from "@/components/ui/PressableScale";
import { ThemedText } from "@/components/themed-text";
import { formatTime } from "@/components/TimePickerButton";
import { formatRelativeDay } from "@/lib/utils/dateFormat";
import {
  type RepeatRule,
  WEEKDAY_INITIALS,
  ordinal,
  parseRule,
  ruleLabel,
  serializeRule,
} from "@/lib/logic/repeat";
import { fromLocalDate } from "@/lib/logic/dates";
import {
  ALL_DAYS,
  habitDaysLabel,
  parseHabitDays,
  serializeHabitDays,
} from "@/lib/logic/habitDays";
import { DEFAULT_DURATION } from "@/lib/logic/schedule";
import {
  ScheduleOptions,
  type SlotChoice,
  resolveSlot,
  useSuggestions,
} from "@/components/schedule/ScheduleOptions";
import { useAppStore } from "@/lib/stores/appStore";
import type { HabitKind } from "@/lib/logic/habits";
import { useTheme } from "@/hooks/use-theme";

type AddEditModalProps = SheetProps<"add-edit-modal">;

export default function AddEditModal({ sheetId, payload }: AddEditModalProps) {
  const { mode, type: initialType, itemId } = payload || {};
  const { colors, isDark } = useTheme();
  // Heights of the scroll body and its content: when the content overflows
  // (keyboard up, long forms) a hairline above the footer marks the cut-off
  const [bodyHeight, setBodyHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const overflowing = contentHeight > bodyHeight + 1;

  const [itemType, setItemType] = useState<"task" | "habit">(
    initialType || "task"
  );
  const [title, setTitle] = useState("");
  // build: tap when done. avoid: kept unless tapped as a slip (lib/logic/habits.ts)
  const [habitKind, setHabitKind] = useState<HabitKind>("build");
  const [notes, setNotes] = useState("");
  const [scheduledDate, setScheduledDate] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [dependsOnTaskId, setDependsOnTaskId] = useState<string | null>(null);
  const [repeat, setRepeat] = useState<RepeatRule | null>(null);
  // Days a habit is due (lib/logic/habitDays.ts); all seven = every day
  const [habitDays, setHabitDays] = useState<number[]>(ALL_DAYS);
  // Time slot, offered for tasks done today (lib/logic/schedule.ts)
  const [duration, setDuration] = useState(DEFAULT_DURATION);
  const [slotChoice, setSlotChoice] = useState<SlotChoice>("next");
  const suggestions = useSuggestions(duration, mode === "edit" ? itemId : undefined);
  // Done tasks only get title/notes/delete: moving their dates would rewrite history
  const [isDoneTask, setIsDoneTask] = useState(false);
  // Confirmation for the last item added. Shown inline because the sheet is a
  // native modal that would cover anything rendered by the app behind it.
  const [lastAdded, setLastAdded] = useState<string | null>(null);
  // A ref, not state: a second Return/tap can land before a re-render
  const isSavingRef = useRef(false);

  const {
    createTask,
    createHabit,
    updateTask,
    updateHabit,
    getTaskById,
    getHabitById,
    deleteTask,
    deleteHabit,
    getTodayDate,
  } = useAppStore();

  // Load existing item data when editing. Keyed on the payload only: if it
  // also depended on itemType, toggling Task/Habit in add mode would re-run the
  // reset below and flip the toggle straight back.
  useEffect(() => {
    if (mode === "edit" && itemId) {
      if (initialType !== "habit") {
        const task = getTaskById(itemId);
        if (task) {
          setTitle(task.title);
          setNotes(task.notes ?? "");
          setScheduledDate(task.scheduledFor || null);
          setDueDate(task.dueDate || null);
          setDependsOnTaskId(task.dependsOnTaskId || null);
          setRepeat(parseRule(task.repeatRule));
          setIsDoneTask(task.status === "done");
          setDuration(task.durationMin ?? DEFAULT_DURATION);
          setSlotChoice(task.startTime ? { at: task.startTime } : "none");
        }
      } else {
        const habit = getHabitById(itemId);
        if (habit) {
          setTitle(habit.title);
          setNotes(habit.notes ?? "");
          setHabitKind(habit.kind);
          setHabitDays(parseHabitDays(habit.days));
        }
      }
    } else if (mode === "add") {
      // Clear state for new item
      setTitle("");
      setNotes("");
      setScheduledDate(null);
      setDueDate(null);
      setDependsOnTaskId(null);
      setRepeat(null);
      setHabitDays(ALL_DAYS);
      setDuration(DEFAULT_DURATION);
      setSlotChoice("next");
      setItemType(initialType || "task");
      setHabitKind("build");
    }
  }, [mode, itemId, initialType, getTaskById, getHabitById]);

  const describeNewTask = (task: {
    title: string;
    scheduledFor: string | null;
    startTime: string | null;
  }) => {
    const today = getTodayDate();
    if (!task.scheduledFor) return `Added "${task.title}" to the Slate`;
    if (task.scheduledFor <= today && task.startTime) {
      return `Added "${task.title}" at ${formatTime(task.startTime)}`;
    }
    if (task.scheduledFor <= today) return `Added "${task.title}" to Today`;
    return `Added "${task.title}" for ${fromLocalDate(task.scheduledFor).format("ddd, MMM D")}`;
  };

  const handleSave = async () => {
    if (!title.trim()) {
      haptic("light");
      return;
    }
    // Ignore repeat submits while a save is in flight (avoids duplicate tasks)
    if (isSavingRef.current) return;
    isSavingRef.current = true;

    // The slot only applies to a task done today; elsewhere it's left alone (and moving
    // the task to another day drops it)
    const forToday = scheduledDate === getTodayDate();
    const startTime = forToday ? resolveSlot(slotChoice, suggestions) : undefined;

    try {
      if (mode === "add") {
        if (itemType === "task") {
          const task = await createTask({
            durationMin: forToday ? duration : undefined,
            startTime: startTime ?? undefined,
            title: title.trim(),
            notes: notes.trim() || undefined,
            scheduledFor: scheduledDate || undefined,
            dueDate: dueDate || undefined,
            dependsOn: dependsOnTaskId || undefined,
            repeatRule: repeat ? serializeRule(repeat) : undefined,
          });
          setLastAdded(describeNewTask(task));
        } else {
          await createHabit({
            title: title.trim(),
            notes: notes.trim() || undefined,
            kind: habitKind,
            days: serializeHabitDays(habitDays),
          });
          setLastAdded(`Added habit "${title.trim()}"`);
        }
        // Don't close the modal, just wipe the data (so it's easy to add another
        // of the same kind)
        setTitle("");
        setNotes("");
        setScheduledDate(null);
        setDueDate(null);
        setDependsOnTaskId(null);
        setRepeat(null);
        setHabitDays(ALL_DAYS);
        setDuration(DEFAULT_DURATION);
        setSlotChoice("next");
      } else if (mode === "edit" && itemId) {
        if (itemType === "task") {
          // Pass null (not undefined) so cleared fields are actually cleared
          await updateTask(itemId, {
            title: title.trim(),
            notes: notes.trim() || null,
            scheduledFor: scheduledDate,
            dueDate,
            dependsOnTaskId,
            repeatRule: repeat ? serializeRule(repeat) : null,
            ...(forToday && { startTime, durationMin: duration }),
          });
        } else {
          await updateHabit(itemId, {
            title: title.trim(),
            notes: notes.trim() || null,
            kind: habitKind,
            days: serializeHabitDays(habitDays),
          });
        }

        SheetManager.hide(sheetId);
      }
    } catch (error) {
      Alert.alert("Error", "Failed to save item");
      console.error("Save error:", error);
    } finally {
      isSavingRef.current = false;
    }
  };

  const handleDateSelect = (dateString: string | null) => {
    setScheduledDate(dateString);
  };

  const openDatePicker = () => {
    SheetManager.show("date-picker-sheet", {
      payload: {
        onDateSelect: handleDateSelect,
        selectedDate: scheduledDate,
        title: "When will you do it?",
        // Past do-dates would never roll into Today
        minDate: getTodayDate(),
      },
    });
  };

  const openDueDatePicker = () => {
    SheetManager.show("date-picker-sheet", {
      payload: {
        onDateSelect: setDueDate,
        selectedDate: dueDate,
        title: "When is it due?",
      },
    });
  };

  const openRepeatPicker = () => {
    // Fixed-day rules start on the day you're planning it for
    const anchor = fromLocalDate(scheduledDate || getTodayDate());
    const choices: { label: string; rule: RepeatRule }[] = [
      { label: "Every other day", rule: { type: "every", days: 2 } },
      { label: "Every 3 days", rule: { type: "every", days: 3 } },
      { label: "Every week", rule: { type: "every", days: 7 } },
      { label: "Every 2 weeks", rule: { type: "weeks", weeks: 2 } },
      { label: "Certain weekdays…", rule: { type: "weekdays", days: [anchor.day()] } },
      { label: "Day of the month…", rule: { type: "monthday", day: anchor.date() } },
    ];
    const options = [
      ...choices.map((c) => c.label),
      ...(repeat ? ["Don't repeat"] : []),
      "Cancel",
    ];
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options,
        cancelButtonIndex: options.length - 1,
        title: "Repeat",
        userInterfaceStyle: isDark ? "dark" : "light",
        tintColor: colors.primary,
      },
      (index) => {
        if (index < choices.length) setRepeat(choices[index].rule);
        else if (options[index] === "Don't repeat") setRepeat(null);
      }
    );
  };

  const toggleWeekday = (day: number) => {
    if (repeat?.type !== "weekdays") return;
    const has = repeat.days.includes(day);
    // At least one day must stay selected
    if (has && repeat.days.length === 1) return;
    haptic("selection");
    setRepeat({
      type: "weekdays",
      days: has ? repeat.days.filter((d) => d !== day) : [...repeat.days, day].sort(),
    });
  };

  const toggleHabitDay = (day: number) => {
    const has = habitDays.includes(day);
    // At least one day must stay selected
    if (has && habitDays.length === 1) return;
    haptic("selection");
    setHabitDays(has ? habitDays.filter((d) => d !== day) : [...habitDays, day].sort());
  };

  const stepMonthDay = (delta: number) => {
    if (repeat?.type !== "monthday") return;
    haptic("selection");
    setRepeat({ type: "monthday", day: ((repeat.day - 1 + delta + 31) % 31) + 1 });
  };

  const handleDependencySelect = (taskId: string | null) => {
    setDependsOnTaskId(taskId);
  };

  const openDependencyPicker = () => {
    SheetManager.show("dependency-picker-sheet", {
      payload: {
        onDependencySelect: handleDependencySelect,
        currentTaskId: itemId,
        selectedDependencyId: dependsOnTaskId,
      },
    });
  };

  const getDependencyTaskName = () => {
    if (!dependsOnTaskId) return null;
    const dependencyTask = getTaskById(dependsOnTaskId);
    return dependencyTask?.title || "Unknown Task";
  };

  const handleDelete = async () => {
    if (!(mode === "edit" && itemId)) return;
    const itemLabel = itemType === "task" ? "task" : "habit";
    Alert.alert(
      "Delete",
      `Are you sure you want to delete this ${itemLabel}?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            try {
              if (itemType === "task") {
                await deleteTask(itemId);
              } else {
                await deleteHabit(itemId);
              }
              SheetManager.hide(sheetId);
            } catch (error) {
              Alert.alert("Error", "Failed to delete item");
              console.error("Delete error:", error);
            }
          },
        },
      ]
    );
  };

  const isTask = itemType === "task";
  const today = getTodayDate();
  const noun = isTask ? "task" : "habit";

  return (
    <Sheet id={sheetId}>
      <SheetHeader
        sheetId={sheetId}
        eyebrow={mode === "add" ? "New" : isTask ? "Edit task" : "Edit habit"}
        title={mode === "add" ? (isTask ? "Something to do" : "A habit") : title || "Untitled"}
      />

      {/* The body scrolls and the button stays pinned below it, so with the
          keyboard up (the sheet then can't be taller than the space above it)
          the button still sits just above the keyboard */}
      <ScrollView
        style={styles.body}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        showsVerticalScrollIndicator={false}
        onLayout={(e) => setBodyHeight(e.nativeEvent.layout.height)}
        onContentSizeChange={(_, h) => setContentHeight(h)}
      >
        {mode === "add" && (
          <View style={[styles.segment, { backgroundColor: colors.surfaceSunken }]}>
            {(["task", "habit"] as const).map((kind) => {
              const active = itemType === kind;
              return (
                <PressableScale
                  key={kind}
                  onPress={() => setItemType(kind)}
                  haptics="selection"
                  style={[
                    styles.segmentItem,
                    active && { backgroundColor: colors.surfaceElevated },
                  ]}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                >
                  <Icon
                    name={kind === "task" ? "checkCircle" : "repeat"}
                    size={16}
                    color={active ? (kind === "task" ? colors.primary : colors.habit) : colors.textTertiary}
                    weight={active ? "bold" : "regular"}
                  />
                  <ThemedText
                    type="calloutMedium"
                    tone={active ? "text" : "textTertiary"}
                  >
                    {kind === "task" ? "Task" : "Habit"}
                  </ThemedText>
                </PressableScale>
              );
            })}
          </View>
        )}

        <View style={[styles.inputs, { backgroundColor: colors.background, borderColor: colors.border }]}>
          <TextInput
            style={[styles.titleInput, { color: colors.text }]}
            value={title}
            onChangeText={setTitle}
            placeholder={
              isTask
                ? "What needs doing?"
                : habitKind === "avoid"
                  ? "What will you stay away from?"
                  : "What will you keep doing?"
            }
            placeholderTextColor={colors.textTertiary}
            autoFocus
            returnKeyType="done"
            // Return saves; in add mode the keyboard stays up for the next one
            submitBehavior={mode === "add" ? "submit" : "blurAndSubmit"}
            onSubmitEditing={handleSave}
            selectionColor={colors.primary}
          />
          <View style={[styles.inputDivider, { backgroundColor: colors.border }]} />
          <View style={styles.notesRow}>
            <Icon name="note" size={16} color="textTertiary" />
            <TextInput
              style={[styles.notesInput, { color: colors.text }]}
              value={notes}
              onChangeText={setNotes}
              placeholder="Add a note"
              placeholderTextColor={colors.textTertiary}
              multiline
              selectionColor={colors.primary}
            />
          </View>
        </View>

        {isTask && !isDoneTask && (
          <View style={styles.chips}>
            {/* One-tap "do it today"; once set, the Do chip below shows "Do today" and clears it */}
            {scheduledDate !== today && (
              <Chip
                size="md"
                icon="sun"
                tone="primary"
                label="Today"
                onPress={() => {
                  haptic("selection");
                  setScheduledDate(today);
                }}
              />
            )}
            <Chip
              size="md"
              icon="calendar"
              tone="primary"
              filled={!!scheduledDate}
              label={scheduledDate ? dayLabel("Do", scheduledDate, today) : "Do date"}
              onPress={openDatePicker}
              onClear={scheduledDate ? () => setScheduledDate(null) : undefined}
            />
            <Chip
              size="md"
              icon="flag"
              tone={dueDate && dueDate < today ? "error" : "streak"}
              filled={!!dueDate}
              label={dueDate ? dayLabel("Due", dueDate, today) : "Due date"}
              onPress={openDueDatePicker}
              onClear={dueDate ? () => setDueDate(null) : undefined}
            />
            <Chip
              size="md"
              icon="link"
              tone="neutral"
              filled={!!dependsOnTaskId}
              label={dependsOnTaskId ? `After “${getDependencyTaskName()}”` : "Depends on"}
              onPress={openDependencyPicker}
              onClear={dependsOnTaskId ? () => setDependsOnTaskId(null) : undefined}
              style={styles.depChip}
            />
            <Chip
              size="md"
              icon="repeat"
              tone="habit"
              filled={!!repeat}
              label={repeat ? ruleLabel(repeat) : "Repeat"}
              onPress={openRepeatPicker}
              onClear={repeat ? () => setRepeat(null) : undefined}
            />
          </View>
        )}

        {isTask && !isDoneTask && repeat?.type === "weekdays" && (
          <View style={styles.weekdays}>
            {WEEKDAY_INITIALS.map((initial, day) => {
              const on = repeat.days.includes(day);
              return (
                <PressableScale
                  key={day}
                  onPress={() => toggleWeekday(day)}
                  style={[
                    styles.weekday,
                    { backgroundColor: on ? colors.habit : colors.surfaceSunken },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={ruleLabel({ type: "weekdays", days: [day] })}
                >
                  <ThemedText
                    type="calloutMedium"
                    style={{ color: on ? colors.onPrimary : colors.textSecondary }}
                  >
                    {initial}
                  </ThemedText>
                </PressableScale>
              );
            })}
          </View>
        )}

        {isTask && !isDoneTask && repeat?.type === "monthday" && (
          <View style={styles.monthday}>
            <PressableScale
              onPress={() => stepMonthDay(-1)}
              style={[styles.step, { backgroundColor: colors.surfaceSunken }]}
              accessibilityLabel="Earlier day of the month"
            >
              <Icon name="minus" size={16} color={colors.text} />
            </PressableScale>
            <ThemedText type="calloutMedium">
              The {ordinal(repeat.day)} of each month
            </ThemedText>
            <PressableScale
              onPress={() => stepMonthDay(1)}
              style={[styles.step, { backgroundColor: colors.surfaceSunken }]}
              accessibilityLabel="Later day of the month"
            >
              <Icon name="plus" size={16} color={colors.text} />
            </PressableScale>
          </View>
        )}

        {isTask && !isDoneTask && scheduledDate === today && (
          <ScheduleOptions
            duration={duration}
            onDurationChange={setDuration}
            choice={slotChoice}
            onChoiceChange={setSlotChoice}
            suggestions={suggestions}
          />
        )}

        {!isTask && (
          <View style={styles.habitDays}>
            <View style={[styles.segment, { backgroundColor: colors.surfaceSunken }]}>
              {(["build", "avoid"] as const).map((kind) => {
                const active = habitKind === kind;
                return (
                  <PressableScale
                    key={kind}
                    onPress={() => setHabitKind(kind)}
                    haptics="selection"
                    style={[
                      styles.segmentItem,
                      active && { backgroundColor: colors.surfaceElevated },
                    ]}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                  >
                    <Icon
                      name={kind === "build" ? "check" : "x"}
                      size={16}
                      color={active ? colors.habit : colors.textTertiary}
                      weight={active ? "bold" : "regular"}
                    />
                    <ThemedText type="calloutMedium" tone={active ? "text" : "textTertiary"}>
                      {kind === "build" ? "Do it" : "Avoid it"}
                    </ThemedText>
                  </PressableScale>
                );
              })}
            </View>
            <ThemedText type="captionMedium" tone="textSecondary" style={styles.hint}>
              {habitKind === "avoid" ? "Counts" : "Due"}{" "}
              {dueLabel(habitDaysLabel(serializeHabitDays(habitDays)))}
            </ThemedText>
            <View style={styles.weekdays}>
              {WEEKDAY_INITIALS.map((initial, day) => {
                const on = habitDays.includes(day);
                return (
                  <PressableScale
                    key={day}
                    onPress={() => toggleHabitDay(day)}
                    style={[
                      styles.weekday,
                      { backgroundColor: on ? colors.habit : colors.surfaceSunken },
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={ruleLabel({ type: "weekdays", days: [day] })}
                  >
                    <ThemedText
                      type="calloutMedium"
                      style={{ color: on ? colors.onPrimary : colors.textSecondary }}
                    >
                      {initial}
                    </ThemedText>
                  </PressableScale>
                );
              })}
            </View>
            {(mode === "add" || habitKind === "avoid") && (
              <ThemedText type="caption" tone="textTertiary" style={styles.hint}>
                {habitKind === "avoid"
                  ? "Each day it counts is a win unless you tap it to say you slipped."
                  : "Habits show up in Today on the days they’re due and build a streak. You can still check one off on other days."}
              </ThemedText>
            )}
          </View>
        )}
      </ScrollView>

      <View
        style={[
          styles.footer,
          overflowing && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
        ]}
      >
        {lastAdded && (
          <Animated.View
            key={lastAdded}
            entering={FadeIn.duration(200)}
            exiting={FadeOut.duration(150)}
            style={[styles.lastAdded, { backgroundColor: colors.habitSoft }]}
          >
            <Icon name="checkCircle" size={16} color={colors.habit} weight="fill" />
            <ThemedText type="calloutMedium" style={[styles.flex, { color: colors.habit }]} numberOfLines={2}>
              {lastAdded}
            </ThemedText>
          </Animated.View>
        )}

        <Button
          title={mode === "add" ? `Add ${noun}` : "Save changes"}
          icon={mode === "add" ? "plus" : "check"}
          onPress={handleSave}
          haptics="medium"
          disabled={!title.trim()}
        />

        {mode === "edit" && (
          <Button
            title={`Delete ${noun}`}
            icon="trash"
            variant="ghost"
            size="md"
            onPress={handleDelete}
            style={styles.delete}
          />
        )}
      </View>
    </Sheet>
  );
}

// "every day", "on weekdays", "Mon–Thu"
function dueLabel(label: string) {
  if (label === "Every day") return "every day";
  if (label === "Weekdays" || label === "Weekends") return `on ${label.toLowerCase()}`;
  return label;
}

// "Do today", "Due Friday", "Do Oct 30"
function dayLabel(prefix: string, date: string, today: string) {
  const day = formatRelativeDay(date, today);
  return `${prefix} ${day === "Today" || day === "Tomorrow" ? day.toLowerCase() : day}`;
}

const styles = StyleSheet.create({
  body: { flexGrow: 0 },
  content: { paddingHorizontal: 20, paddingBottom: 4, gap: 16 },
  footer: { paddingHorizontal: 20, paddingTop: 12, gap: 12 },
  segment: {
    flexDirection: "row",
    borderRadius: Radius.pill,
    padding: 4,
  },
  segmentItem: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 38,
    borderRadius: Radius.pill,
  },
  inputs: {
    borderRadius: Radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  titleInput: {
    ...Type.bodyMedium,
    fontSize: 19,
    lineHeight: undefined,
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  inputDivider: { height: StyleSheet.hairlineWidth, marginHorizontal: 16 },
  notesRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 13,
    paddingBottom: 6,
  },
  notesInput: {
    ...Type.callout,
    lineHeight: undefined,
    flex: 1,
    minHeight: 56,
    paddingTop: 0,
    textAlignVertical: "top",
  },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  weekdays: { flexDirection: "row", justifyContent: "space-between" },
  weekday: {
    width: 40,
    height: 40,
    borderRadius: Radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  monthday: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  step: {
    width: 40,
    height: 40,
    borderRadius: Radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  depChip: { maxWidth: "100%" },
  hint: { paddingHorizontal: 4 },
  habitDays: { gap: 10 },
  lastAdded: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: Radius.md,
  },
  flex: { flex: 1 },
  delete: { alignSelf: "center" },
});
