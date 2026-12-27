import {
  appSettings,
  habitCompletions,
  habitHistory,
  habits,
  taskHistory,
  tasks,
  voiceSessions,
} from "@/lib/db/schema";
import { and, count, desc, eq, gte, lte, notInArray, sql } from "drizzle-orm";

import { db } from "@/lib/db/connection";
import { nextOccurrence, parseRule } from "@/lib/logic/repeat";
import { type HabitKind, metHabitIds, tappedFor } from "@/lib/logic/habits";
import { isDueOn } from "@/lib/logic/habitDays";
import { nowISO, toLocalDate } from "@/lib/logic/dates";
import { randomUUID } from "expo-crypto";

// ====== Settings ======
export const getSetting = async (key: string): Promise<string | null> => {
  const result = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, key))
    .limit(1);
  return result[0]?.value ?? null;
};
export const setSetting = async (key: string, value: string): Promise<void> => {
  await db.insert(appSettings).values({ key, value }).onConflictDoUpdate({
    target: appSettings.key,
    set: { value },
  });
};

// ====== Tasks ======
export const listAllTasks = () =>
  db.select().from(tasks).where(eq(tasks.status, "open"));
// Today = open tasks whose do-date is today (or earlier, in case a past date
// slipped through without being rolled over) + tasks completed today.
export const listTodayTasks = (date: string) =>
  db
    .select()
    .from(tasks)
    .where(
      sql`(
        (status = 'open' AND scheduled_for <= ${date})
        OR (status = 'done' AND (scheduled_for = ${date} OR completed_date = ${date}))
      )`
    )
    // Due soonest first (undated last), then oldest: the order Today shows
    .orderBy(sql`due_date IS NULL`, tasks.dueDate, tasks.createdAt);
// Tasks finished on or after a day (YYYY-MM-DD), for the Claude mirror (lib/logic/mirror.ts)
export const listTasksCompletedSince = (date: string) =>
  db
    .select()
    .from(tasks)
    .where(and(eq(tasks.status, "done"), gte(tasks.completedDate, date)));
export const getTask = (id: string) =>
  db.select().from(tasks).where(eq(tasks.id, id)).get();

export const createTask = async (data: {
  title: string;
  notes?: string;
  dueDate?: string;
  scheduledFor?: string;
  dependsOn?: string;
  repeatRule?: string;
  durationMin?: number;
  startTime?: string;
}) => {
  const now = nowISO();
  const newTask = {
    id: randomUUID(),
    title: data.title,
    notes: data.notes ?? null,
    dueDate: data.dueDate ?? null,
    scheduledFor: data.scheduledFor ?? null,
    dependsOnTaskId: data.dependsOn ?? null,
    repeatRule: data.repeatRule ?? null,
    nextTaskId: null,
    durationMin: data.durationMin ?? null,
    startTime: data.startTime ?? null,
    calendarEventId: null,
    createdAt: now,
    updatedAt: now,
    status: "open" as const,
    completedAt: null,
    completedDate: null,
  };
  await db.insert(tasks).values(newTask);
  return newTask;
};

export const updateTask = async (
  id: string,
  data: Partial<Omit<Task, "id" | "createdAt" | "updatedAt">>
) => {
  await db
    .update(tasks)
    .set({ ...data, updatedAt: nowISO() })
    .where(eq(tasks.id, id));
  return getTask(id);
};

// A time slot belongs to its day, so moving a task to another day drops it
export const planTaskFor = (id: string, date: string | null) =>
  updateTask(id, { scheduledFor: date, startTime: null });
export const skipTaskForToday = (id: string, tomorrowDate: string) =>
  updateTask(id, { scheduledFor: tomorrowDate, startTime: null });

// Tasks with an event in the "Slate" calendar (lib/services/calendarSync.ts)
export const listTasksWithEvents = () =>
  db.select().from(tasks).where(sql`calendar_event_id IS NOT NULL`);
/** Open tasks with a time slot on `today` or later */
export const listOpenSlotsFrom = (today: string) =>
  db
    .select()
    .from(tasks)
    .where(sql`status = 'open' AND start_time IS NOT NULL AND scheduled_for >= ${today}`);
// `date` is the app's logical day (respecting day start), not the UTC date.
// A repeating task spawns its next instance, due that many days after `date`
// (not after the day it was planned for, so a late or early finish shifts the
// rhythm). If it isn't done by then it carries over and shows as overdue.
export const completeTask = async (id: string, date: string) => {
  db.transaction((tx) => {
    const now = nowISO();
    const task = tx.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!task) return;
    let nextTaskId = task.nextTaskId;
    const rule = parseRule(task.repeatRule);
    if (rule && !nextTaskId) {
      const nextDate = nextOccurrence(rule, date, task.dueDate ?? task.scheduledFor);
      nextTaskId = randomUUID();
      tx.insert(tasks)
        .values({
          id: nextTaskId,
          title: task.title,
          notes: task.notes,
          scheduledFor: nextDate,
          dueDate: nextDate,
          repeatRule: task.repeatRule,
          durationMin: task.durationMin,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    tx.update(tasks)
      .set({
        status: "done",
        completedAt: now,
        completedDate: date,
        nextTaskId,
        updatedAt: now,
      })
      .where(eq(tasks.id, id))
      .run();
  });
  return getTask(id);
};
export const undoCompleteTask = async (id: string) => {
  db.transaction((tx) => {
    const task = tx.select().from(tasks).where(eq(tasks.id, id)).get();
    // Drop the spawned instance unless it's already done. One with an event in Calendar
    // is archived instead, so the calendar sync still knows which event to remove.
    if (task?.nextTaskId) {
      tx.update(tasks)
        .set({ status: "archived", updatedAt: nowISO() })
        .where(
          and(
            eq(tasks.id, task.nextTaskId),
            eq(tasks.status, "open"),
            sql`calendar_event_id IS NOT NULL`
          )
        )
        .run();
      tx.delete(tasks)
        .where(and(eq(tasks.id, task.nextTaskId), eq(tasks.status, "open")))
        .run();
    }
    tx.update(tasks)
      .set({
        status: "open",
        completedAt: null,
        completedDate: null,
        nextTaskId: null,
        updatedAt: nowISO(),
      })
      .where(eq(tasks.id, id))
      .run();
  });
  return getTask(id);
};

// Soft delete/archival for tasks
export const deleteTask = (id: string) =>
  updateTask(id, { status: "archived" });

// ====== Habits ======
export const listActiveHabits = () =>
  db.select().from(habits).where(eq(habits.isActive, true));
export const getHabit = (id: string) =>
  db.select().from(habits).where(eq(habits.id, id)).get();

export const createHabit = async (data: {
  title: string;
  notes?: string;
  kind?: HabitKind;
  /** habitDays.serializeHabitDays; null/undefined = every day */
  days?: string | null;
}) => {
  const now = nowISO();
  const newHabit = {
    id: randomUUID(),
    title: data.title,
    notes: data.notes ?? null,
    kind: data.kind ?? "build",
    days: data.days ?? null,
    createdAt: now,
    updatedAt: now,
    isActive: true,
  };
  await db.insert(habits).values(newHabit);
  return newHabit;
};

export const updateHabit = async (
  id: string,
  data: Partial<Omit<Habit, "id" | "createdAt" | "updatedAt">>
) => {
  await db
    .update(habits)
    .set({ ...data, updatedAt: nowISO() })
    .where(eq(habits.id, id));
  return getHabit(id);
};

export const getHabitCompletionsForDate = (date: string) =>
  db.select().from(habitCompletions).where(eq(habitCompletions.date, date));

export const completeHabitToday = async (habitId: string, date: string) => {
  const newCompletion = {
    id: randomUUID(),
    habitId,
    date,
    completedAt: nowISO(),
  };
  await db.insert(habitCompletions).values(newCompletion).onConflictDoNothing();
  return newCompletion;
};

export const undoHabitToday = (habitId: string, date: string) =>
  db
    .delete(habitCompletions)
    .where(
      and(
        eq(habitCompletions.habitId, habitId),
        eq(habitCompletions.date, date)
      )
    );

/**
 * Fix a habit on a day that has already rolled over (e.g. forgot to check it off
 * yesterday, or log a bonus day). History is what History and streaks read for past
 * days; the completion row (the tap; for a habit to avoid, the slip) is kept in step
 * so the two never disagree. `done` = the day was a win, for either kind.
 *
 * A day without a history row wasn't a due day (rollover writes every due one), so a
 * new row is a bonus day, which only a "do it" habit has; undoing a bonus day removes
 * its row again.
 */
export const setPastHabitDone = (habitId: string, date: string, done: boolean) =>
  db.transaction((tx) => {
    const habit = tx.select().from(habits).where(eq(habits.id, habitId)).get();
    const kind = habit?.kind ?? "build";
    const tapped = tappedFor({ kind }, done);
    const existing = tx
      .select()
      .from(habitHistory)
      .where(and(eq(habitHistory.habitId, habitId), eq(habitHistory.date, date)))
      .get();
    if (existing) {
      if (!done && !existing.due) {
        tx.delete(habitHistory).where(eq(habitHistory.id, existing.id)).run();
      } else {
        tx.update(habitHistory)
          .set({ completed: done })
          .where(eq(habitHistory.id, existing.id))
          .run();
      }
    } else if (done && kind === "build") {
      tx.insert(habitHistory)
        .values({ id: randomUUID(), date, habitId, completed: true, due: false })
        .run();
    } else {
      return; // nothing to record: not due that day
    }
    if (tapped) {
      tx.insert(habitCompletions)
        .values({ id: randomUUID(), habitId, date, completedAt: nowISO() })
        .onConflictDoNothing()
        .run();
    } else {
      tx.delete(habitCompletions)
        .where(
          and(eq(habitCompletions.habitId, habitId), eq(habitCompletions.date, date))
        )
        .run();
    }
  });

// Soft delete/deactivate for habits
export const deleteHabit = (id: string) => updateHabit(id, { isActive: false });

// ====== History ======
export const getDayHabitsHistory = (date: string) =>
  db
    .select()
    .from(habitHistory)
    .leftJoin(habits, eq(habitHistory.habitId, habits.id))
    .where(eq(habitHistory.date, date));
export const getDayTasksHistory = (date: string) =>
  db
    .select()
    .from(taskHistory)
    .leftJoin(tasks, eq(taskHistory.taskId, tasks.id))
    .where(eq(taskHistory.date, date));

// History rows between two days, both inclusive (History's calendar and stats)
export const listHabitHistory = (from: string, to: string) =>
  db
    .select()
    .from(habitHistory)
    .where(and(gte(habitHistory.date, from), lte(habitHistory.date, to)));
export const listTaskHistory = (from: string, to: string) =>
  db
    .select()
    .from(taskHistory)
    .where(and(gte(taskHistory.date, from), lte(taskHistory.date, to)));
export const countCompletedTaskHistory = async (from: string, to: string) => {
  const [row] = await db
    .select({ count: count() })
    .from(taskHistory)
    .where(
      and(gte(taskHistory.date, from), lte(taskHistory.date, to), eq(taskHistory.completed, true))
    );
  return row?.count ?? 0;
};
/** (habit, day) pairs completed between two days, both inclusive (streaks) */
export const listCompletedHabitDays = (from: string, to: string) =>
  db
    .select({ habitId: habitHistory.habitId, date: habitHistory.date })
    .from(habitHistory)
    .where(
      and(eq(habitHistory.completed, true), gte(habitHistory.date, from), lte(habitHistory.date, to))
    );

/** Every history row between two days, both inclusive, for streaks */
export const listHabitDays = (from: string, to: string) =>
  db
    .select({
      habitId: habitHistory.habitId,
      date: habitHistory.date,
      due: habitHistory.due,
      completed: habitHistory.completed,
    })
    .from(habitHistory)
    .where(and(gte(habitHistory.date, from), lte(habitHistory.date, to)));

// ====== Voice sessions ======
// One row per voice call (docs/voice.md). The JSON columns are opaque here; the voice
// store knows their shapes.
export const createVoiceSession = async (data: {
  mode: VoiceSession["mode"];
  date: string;
  character: string | null;
  snapshot: unknown;
}) => {
  const now = nowISO();
  const row: VoiceSession = {
    id: randomUUID(),
    mode: data.mode,
    date: data.date,
    startedAt: now,
    updatedAt: now,
    character: data.character,
    callId: null,
    status: "calling",
    error: null,
    snapshot: data.snapshot,
    transcript: null,
    proposal: null,
    applied: null,
  };
  await db.insert(voiceSessions).values(row);
  return row;
};

export const getVoiceSession = (id: string) =>
  db.select().from(voiceSessions).where(eq(voiceSessions.id, id)).get();

export const updateVoiceSession = async (
  id: string,
  data: Partial<Omit<VoiceSession, "id" | "mode" | "startedAt" | "updatedAt">>
) => {
  await db
    .update(voiceSessions)
    .set({ ...data, updatedAt: nowISO() })
    .where(eq(voiceSessions.id, id));
  return getVoiceSession(id);
};

/** The newest session not yet applied or discarded: what to pick up after a crash. */
export const getUnfinishedVoiceSession = () =>
  db
    .select()
    .from(voiceSessions)
    .where(notInArray(voiceSessions.status, ["applied", "discarded"]))
    .orderBy(desc(voiceSessions.startedAt))
    .limit(1)
    .get();

// ====== Unified Day Snapshot ======
/**
 * Unified interface for a day's snapshot - works for both today (live data) and history (immutable data)
 */
export interface DaySnapshotTask {
  task: Task;
  isCompleted: boolean;
  isPlanned: boolean;
}

export interface DaySnapshotHabit {
  habit: Habit;
  isCompleted: boolean;
  /** false: a day it wasn't due (done = a bonus day). Doesn't count toward Perfect Day. */
  isDue: boolean;
}

export interface DaySnapshot {
  date: string;
  tasks: DaySnapshotTask[];
  habits: DaySnapshotHabit[];
  isPerfectDay: boolean;
}

/** Every habit due that day done (bonus days don't count either way) */
export const isPerfectDay = (habits: { isDue: boolean; isCompleted: boolean }[]) => {
  const due = habits.filter((h) => h.isDue);
  return due.length > 0 && due.every((h) => h.isCompleted);
};

/**
 * Get a unified snapshot of a day's state.
 * - If date === today: Queries live tables (tasks, habit_completions)
 * - If date < today: Queries history tables (task_history, habit_history)
 * Returns the same interface for both, making the UI agnostic to data source.
 * 
 * @param date - The date to get snapshot for (YYYY-MM-DD)
 * @param today - The current date (YYYY-MM-DD) - pass this to determine if querying live vs history
 */
export async function getDaySnapshot(
  date: string,
  today: string
): Promise<DaySnapshot> {
  const isToday = date === today;

  if (isToday) {
    // Query live data for today
    const [todayTasks, activeHabits, habitCompletions] = await Promise.all([
      listTodayTasks(date),
      listActiveHabits(),
      getHabitCompletionsForDate(date),
    ]);

    // Which habits are a win so far (a habit to avoid is, until it's tapped)
    const metIds = metHabitIds(
      activeHabits,
      habitCompletions.map((c) => c.habitId)
    );

    // Transform tasks to unified format
    const snapshotTasks: DaySnapshotTask[] = todayTasks.map((task) => ({
      task,
      isCompleted: task.status === "done",
      isPlanned: true, // All tasks in listTodayTasks are planned
    }));

    // A habit to avoid on a day it isn't due means nothing that day, so it's left out;
    // a "do it" one stays, to be done as a bonus
    const snapshotHabits: DaySnapshotHabit[] = activeHabits
      .filter((habit) => habit.kind === "build" || isDueOn(habit, date))
      .map((habit) => ({
        habit,
        isCompleted: metIds.has(habit.id),
        isDue: isDueOn(habit, date),
      }));

    return {
      date,
      tasks: snapshotTasks,
      habits: snapshotHabits,
      isPerfectDay: isPerfectDay(snapshotHabits),
    };
  } else {
    // Query history data for past dates
    const [historyTasks, historyHabits, activeHabits] = await Promise.all([
      getDayTasksHistory(date),
      getDayHabitsHistory(date),
      listActiveHabits(),
    ]);

    // Transform history tasks to unified format
    const snapshotTasks: DaySnapshotTask[] = historyTasks
      .filter((row) => row.tasks !== null) // Filter out deleted tasks
      .map((row) => ({
        task: row.tasks!,
        isCompleted: row.task_history.completed,
        isPlanned: row.task_history.planned,
      }));

    // History rows (due days, and bonus days), then active habits that existed but
    // weren't due, so a bonus day can still be logged from the day's sheet
    const snapshotHabits: DaySnapshotHabit[] = historyHabits
      .filter((row) => row.habits !== null) // Filter out deleted habits
      .map((row) => ({
        habit: row.habits!,
        isCompleted: row.habit_history.completed,
        isDue: row.habit_history.due,
      }));
    const recorded = new Set(historyHabits.map((row) => row.habit_history.habitId));
    for (const habit of activeHabits) {
      if (recorded.has(habit.id) || toLocalDate(habit.createdAt) > date) continue;
      if (habit.kind !== "build") continue; // no bonus days for a habit to avoid
      if (isDueOn(habit, date)) continue; // due but unrecorded: before rollover tracked it
      snapshotHabits.push({ habit, isCompleted: false, isDue: false });
    }

    return {
      date,
      tasks: snapshotTasks,
      habits: snapshotHabits,
      isPerfectDay: isPerfectDay(snapshotHabits),
    };
  }
}

// ====== Types ======
export type Task = import("@/lib/db/schema").Task;
export type Habit = import("@/lib/db/schema").Habit;
export type HabitCompletion = import("@/lib/db/schema").HabitCompletion;
export type VoiceSession = import("@/lib/db/schema").VoiceSession;
