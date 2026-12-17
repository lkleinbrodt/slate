import assert from "assert";

import { isPerfectDayMoment } from "@/lib/logic/perfectDay";

const DAY = "2024-08-12";
const state = (done: number, isPerfect: boolean, date = DAY) => ({ date, isPerfect, done });

export async function run() {
  // Checking off the last habit plays it
  assert.strictEqual(isPerfectDayMoment(state(2, false), state(3, true), null), true);
  assert.strictEqual(isPerfectDayMoment(state(2, false), state(3, true), "2024-08-11"), true, "yesterday's doesn't count");

  // Once a day: not after an un-check and re-check, or a relaunch
  assert.strictEqual(isPerfectDayMoment(state(2, false), state(3, true), DAY), false);

  // Not on launch / while it stays perfect
  assert.strictEqual(isPerfectDayMoment(state(3, true), state(3, true), null), false);

  // Not when the day becomes perfect by deleting the last unchecked habit
  assert.strictEqual(isPerfectDayMoment(state(2, false), state(2, true), null), false);

  // Not when a new day starts perfect (only habits to avoid)
  assert.strictEqual(isPerfectDayMoment(state(1, false), state(1, true, "2024-08-13"), null), false);
  assert.strictEqual(isPerfectDayMoment(state(0, false), state(2, true, "2024-08-13"), null), false);

  // Un-checking doesn't play it
  assert.strictEqual(isPerfectDayMoment(state(3, true), state(2, false), null), false);
}
