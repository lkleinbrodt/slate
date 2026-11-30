import { addDays } from "./dates";
import { listHabitDays } from "./repo";

const MAX_STREAK_LOOKBACK_DAYS = 365;

/**
 * A habit's streak, walked forward day by day through its history.
 *
 * - A due day done, or a bonus day (done on a day it wasn't due): +1.
 * - A due day missed doesn't add, and stays `pending` until the next due day. A bonus
 *   day before then makes it up, as if it had been done.
 * - A missed day nobody made up is a miss. One is forgiven; two in a row (counting due
 *   days only) end the streak. "Never miss twice."
 * - Days with no history row (not due, not done; before the habit existed) change nothing.
 */
export interface StreakState {
  streak: number;
  /** Missed due days in a row that weren't made up. 2 or more = the streak ended. */
  misses: number;
  /** The last due day was missed and can still be made up before the next one. */
  pending: boolean;
}

export const NEW_STREAK: StreakState = { streak: 0, misses: 0, pending: false };

/** One day forward. */
export function stepStreak(state: StreakState, due: boolean, done: boolean): StreakState {
  let { streak, misses, pending } = state;
  if (due) {
    // Reaching the next due day settles a missed one that wasn't made up
    if (pending) {
      misses += 1;
      pending = false;
      if (misses >= 2) streak = 0;
    }
    if (done) {
      streak += 1;
      misses = 0;
    } else {
      pending = true;
    }
  } else if (done) {
    streak += 1;
    if (pending) {
      // Made up: the missed day counts as kept
      pending = false;
      misses = 0;
    }
  }
  return { streak, misses, pending };
}

/** Days in date order. */
export function streakFromDays(days: { due: boolean; completed: boolean }[]): StreakState {
  return days.reduce((s, d) => stepStreak(s, d.due, d.completed), NEW_STREAK);
}

/**
 * Streak state through *yesterday*, per habit.
 *
 * Today is excluded on purpose: it lives in habit_completions until rollover, and an
 * unfinished today shouldn't break the streak. Callers fold today in with
 * `displayStreak` / `streakHint`.
 */
export async function calculateBaseStreaks(
  habitIds: string[],
  today: string
): Promise<Record<string, StreakState>> {
  const streaks: Record<string, StreakState> = {};
  for (const id of habitIds) streaks[id] = NEW_STREAK;
  if (habitIds.length === 0) return streaks;

  const rows = await listHabitDays(addDays(today, -MAX_STREAK_LOOKBACK_DAYS), addDays(today, -1));
  const byHabit = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!(row.habitId in streaks)) continue;
    if (!byHabit.has(row.habitId)) byHabit.set(row.habitId, []);
    byHabit.get(row.habitId)!.push(row);
  }
  for (const [id, days] of byHabit) {
    days.sort((a, b) => a.date.localeCompare(b.date));
    streaks[id] = streakFromDays(days);
  }
  return streaks;
}

/** The streak to show today. */
export const displayStreak = (
  base: StreakState | undefined,
  dueToday: boolean,
  doneToday: boolean
) => stepStreak(base ?? NEW_STREAK, dueToday, doneToday).streak;

/**
 * A nudge for a habit not yet done today, or null.
 * - "dont-miss": the one forgiven miss is used up, so missing today ends the streak.
 * - "make-up": not due today, but the last due day was missed; doing it today makes up
 *   for it.
 */
export function streakHint(
  base: StreakState | undefined,
  dueToday: boolean,
  doneToday: boolean
): "dont-miss" | "make-up" | null {
  const state = base ?? NEW_STREAK;
  if (doneToday) return null;
  if (dueToday) {
    const after = stepStreak(state, true, false);
    return after.streak > 0 && after.misses === 1 ? "dont-miss" : null;
  }
  return state.pending && state.streak > 0 ? "make-up" : null;
}
