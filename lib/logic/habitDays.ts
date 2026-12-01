import { fromLocalDate } from "./dates";

/**
 * Which days of the week a habit is due. Stored on the habit as "1,2,3,4"
 * (0 = Sunday, like repeat rules); null means every day.
 *
 * On a day it isn't due a habit can still be done: a bonus day. It counts toward the
 * streak but not toward the day's count, the progress ring or Perfect Day.
 */
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

/** The weekdays a habit is due, sorted; every day when unset or unreadable */
export function parseHabitDays(value: string | null | undefined): number[] {
  if (!value) return ALL_DAYS;
  const days = [...new Set(value.split(",").map(Number))]
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    .sort((a, b) => a - b);
  return days.length ? days : ALL_DAYS;
}

/** null for every day (and for no days, which the picker doesn't allow) */
export function serializeHabitDays(days: number[]): string | null {
  const unique = [...new Set(days)].sort((a, b) => a - b);
  if (unique.length === 0 || unique.length === 7) return null;
  return unique.join(",");
}

export function isDueOn(habit: { days?: string | null }, date: string): boolean {
  if (!habit.days) return true;
  return parseHabitDays(habit.days).includes(fromLocalDate(date).day());
}

const NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Every day", "Weekdays", "Mon–Thu", "Mon/Wed/Fri" */
export function habitDaysLabel(value: string | null | undefined): string {
  const days = parseHabitDays(value);
  const key = days.join(",");
  if (days.length === 7) return "Every day";
  if (key === "1,2,3,4,5") return "Weekdays";
  if (key === "0,6") return "Weekends";
  // A run of three or more days in one week reads better as a range
  const isRun = days.length >= 3 && days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  if (isRun) return `${NAMES[days[0]]}–${NAMES[days[days.length - 1]]}`;
  return days.map((d) => NAMES[d]).join("/");
}
