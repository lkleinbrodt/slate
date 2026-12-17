/**
 * When the Perfect Day moment plays (issue #7). The "A perfect day" card on Today shows
 * whenever every habit due today is done; the moment (a haptic and a short burst) plays
 * only when the day *becomes* perfect because a habit was checked off, once per day.
 */

/** app_settings key: the last logical day the moment played, YYYY-MM-DD */
export const PERFECT_DAY_CELEBRATED_KEY = "perfect_day_celebrated";

export interface HabitDayState {
  /** Logical day, YYYY-MM-DD */
  date: string;
  isPerfect: boolean;
  /** How many of the habits due today are done */
  done: number;
}

/**
 * True when going from `prev` to `next` should play the moment:
 * - the same day (a new day starting perfect, e.g. only habits to avoid, doesn't count)
 * - it wasn't perfect and now is
 * - because one more habit got done (deleting the last unchecked habit doesn't count)
 * - and the moment hasn't already played today (un-check and re-check, or a relaunch)
 */
export function isPerfectDayMoment(
  prev: HabitDayState,
  next: HabitDayState,
  celebratedFor: string | null
): boolean {
  return (
    prev.date === next.date &&
    !prev.isPerfect &&
    next.isPerfect &&
    next.done > prev.done &&
    celebratedFor !== next.date
  );
}
