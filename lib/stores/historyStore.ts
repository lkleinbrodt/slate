import * as repo from "@/lib/logic/repo";

import { addDays } from "@/lib/logic/dates";
import { calculateBaseStreaks, displayStreak } from "@/lib/logic/streaks";
import { create } from "zustand";
import { habitMet } from "@/lib/logic/habits";
import { useAppStore } from "./appStore";
import { useTimeStore } from "./timeStore";

interface HistoryState {
  loading: boolean;
  hasLoaded: boolean;
  calendarData: Record<
    string,
    {
      isPerfectDay: boolean;
      tasksCompleted: number;
      habitsCompleted: number;
      habitsTotal: number;
    }
  >;
  overallStats: {
    tasksCompleted7d: number;
    perfectDays: number;
    currentStreaks: Record<string, { streak: number; title: string }>;
  };

  // Actions
  loadInitialData: () => Promise<void>;
  loadCalendarData: (month: string) => Promise<void>;
  /** Check a habit off (or undo it) on any day up to today, then refresh. */
  setHabitDone: (habitId: string, date: string, done: boolean) => Promise<void>;
}

export const useHistoryStore = create<HistoryState>((set, get) => ({
  loading: false,
  hasLoaded: false,
  calendarData: {},
  overallStats: {
    tasksCompleted7d: 0,
    perfectDays: 0,
    currentStreaks: {},
  },

  loadInitialData: async () => {
    set({ loading: true });
    try {
      // Last 7 days = 6 finalized days from history + today's live data
      const today = useTimeStore.getState().getCurrentDate();
      const windowStart = addDays(today, -6);
      const yesterday = addDays(today, -1);

      const [pastTasksCompleted, pastHabitRows, todaySnapshot] =
        await Promise.all([
          repo.countCompletedTaskHistory(windowStart, yesterday),
          repo.listHabitHistory(windowStart, yesterday),
          repo.getDaySnapshot(today, today),
        ]);

      const tasksCompleted7d =
        pastTasksCompleted +
        todaySnapshot.tasks.filter((t) => t.isCompleted).length;

      // Group by date and count perfect days (every habit due that day done)
      const habitDataByDate: Record<string, { isDue: boolean; isCompleted: boolean }[]> = {};
      pastHabitRows.forEach((record) => {
        if (!habitDataByDate[record.date]) habitDataByDate[record.date] = [];
        habitDataByDate[record.date].push({ isDue: record.due, isCompleted: record.completed });
      });

      const perfectDays =
        Object.values(habitDataByDate).filter(repo.isPerfectDay).length +
        (todaySnapshot.isPerfectDay ? 1 : 0);

      // Current streaks: finalized streak through yesterday, +1 if done today
      const baseStreaks = await calculateBaseStreaks(
        todaySnapshot.habits.map((h) => h.habit.id),
        today
      );
      const currentStreaks: Record<string, { streak: number; title: string }> =
        {};
      for (const { habit, isCompleted, isDue } of todaySnapshot.habits) {
        currentStreaks[habit.id] = {
          streak: displayStreak(baseStreaks[habit.id], isDue, isCompleted),
          title: habit.title,
        };
      }

      set({
        overallStats: {
          tasksCompleted7d,
          perfectDays,
          currentStreaks,
        },
        loading: false,
        hasLoaded: true,
      });
    } catch (error) {
      console.error("Failed to load initial history data:", error);
      set({
        loading: false,
        overallStats: {
          tasksCompleted7d: 0,
          perfectDays: 0,
          currentStreaks: {},
        },
      });
    }
  },

  loadCalendarData: async (month: string) => {
    try {
      // Load calendar data for the month
      const startOfMonth = `${month}-01`;
      const endOfMonth = `${month}-31`;
      const today = useTimeStore.getState().getCurrentDate();
      const isTodayInMonth =
        today >= startOfMonth && today <= endOfMonth;

      // Load history data for the month
      const [habitData, taskData] = await Promise.all([
        repo.listHabitHistory(startOfMonth, endOfMonth),
        repo.listTaskHistory(startOfMonth, endOfMonth),
      ]);

      // Process data into calendar format
      const calendarData: Record<
        string,
        {
          isPerfectDay: boolean;
          tasksCompleted: number;
          habitsCompleted: number;
          habitsTotal: number;
        }
      > = {};

      // Group by date. A bonus day (done when not due) adds to the day's ring like any
      // other habit done; Perfect Day only looks at the habits that were due.
      const habitByDate: Record<string, { isDue: boolean; isCompleted: boolean }[]> = {};
      const taskByDate: Record<string, boolean[]> = {};

      habitData.forEach((record) => {
        if (!habitByDate[record.date]) habitByDate[record.date] = [];
        habitByDate[record.date].push({ isDue: record.due, isCompleted: record.completed });
      });

      taskData.forEach((record) => {
        if (!taskByDate[record.date]) taskByDate[record.date] = [];
        taskByDate[record.date].push(record.completed);
      });

      // If today is in this month, merge today's live data
      if (isTodayInMonth) {
        const todaySnapshot = await repo.getDaySnapshot(today, today);
        // Habits not due today only count once done
        const todayHabits = todaySnapshot.habits.filter((h) => h.isDue || h.isCompleted);
        const todayHabitsCompleted = todayHabits.filter((h) => h.isCompleted).length;
        const todayTasksCompleted = todaySnapshot.tasks.filter(
          (t) => t.isCompleted
        ).length;

        // Override today's data with live data (this ensures today shows current progress)
        calendarData[today] = {
          isPerfectDay: todaySnapshot.isPerfectDay,
          tasksCompleted: todayTasksCompleted,
          habitsCompleted: todayHabitsCompleted,
          habitsTotal: todayHabits.length,
        };
      }

      // Calculate metrics for each date (excluding today if it was already set)
      const dates = new Set([
        ...Object.keys(habitByDate),
        ...Object.keys(taskByDate),
      ]);
      dates.forEach((date) => {
        // Skip today if we already set it from live data
        if (date === today && isTodayInMonth) return;

        const habits = (habitByDate[date] ?? []).filter((h) => h.isDue || h.isCompleted);
        const habitsCompleted = habits.filter((h) => h.isCompleted).length;
        const totalHabits = habits.length;
        const isPerfectDay = repo.isPerfectDay(habits);

        calendarData[date] = {
          isPerfectDay,
          tasksCompleted: taskByDate[date]?.filter(Boolean).length || 0,
          habitsCompleted,
          habitsTotal: totalHabits,
        };
      });

      set({ calendarData: { ...get().calendarData, ...calendarData } });
    } catch (error) {
      console.error("Failed to load calendar data:", error);
    }
  },

  setHabitDone: async (habitId, date, done) => {
    const today = useTimeStore.getState().getCurrentDate();
    const app = useAppStore.getState();
    if (date >= today) {
      // Today is live data: go through the Today toggle (reminders, optimistic UI)
      const habit = app.activeHabits.find((h) => h.id === habitId);
      const tapped = app.todaysHabitCompletions.some((c) => c.habitId === habitId);
      if (habit && habitMet(habit, tapped) !== done) app.toggleHabit(habitId);
    } else {
      await repo.setPastHabitDone(habitId, date, done);
      // Streaks on Today count back from yesterday
      await app.refreshData();
    }
    await Promise.all([get().loadInitialData(), get().loadCalendarData(date.slice(0, 7))]);
  },
}));
