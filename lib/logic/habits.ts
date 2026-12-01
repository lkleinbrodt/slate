// Two kinds of habit share one table and one tap:
// - build ("meditate"): a day is a win once you tap it done.
// - avoid ("no carbs"): a day is a win unless you tap it to say you slipped.
// A habit_completions row is the tap either way; whether the day was a win (what Today,
// Perfect Days, habit_history and streaks count) goes through these helpers.

export type HabitKind = "build" | "avoid";

type HasKind = { kind: HabitKind };

/** Was the day a win, given whether the habit was tapped that day? */
export const habitMet = (habit: HasKind, tapped: boolean): boolean =>
  habit.kind === "avoid" ? !tapped : tapped;

/** The tap that gives `met`: the inverse of habitMet. */
export const tappedFor = (habit: HasKind, met: boolean): boolean =>
  habit.kind === "avoid" ? !met : met;

/** Ids of the habits that are a win, from the ids tapped that day. */
export function metHabitIds<H extends HasKind & { id: string }>(
  habits: H[],
  tappedIds: Iterable<string>
): Set<string> {
  const tapped = new Set(tappedIds);
  return new Set(habits.filter((h) => habitMet(h, tapped.has(h.id))).map((h) => h.id));
}
