import assert from "assert";
import dayjs from "dayjs";
import { and, eq } from "drizzle-orm";

import * as repo from "@/lib/logic/repo";
import { db } from "@/lib/db/connection";
import { habitHistory } from "@/lib/db/schema";
import {
  habitDaysLabel,
  isDueOn,
  parseHabitDays,
  serializeHabitDays,
} from "@/lib/logic/habitDays";
import { nextOccurrence, parseRule, ruleLabel, serializeRule } from "@/lib/logic/repeat";
import { processRollover, storage } from "@/lib/logic/rollover";
import {
  NEW_STREAK,
  calculateBaseStreaks,
  displayStreak,
  streakFromDays,
  streakHint,
} from "@/lib/logic/streaks";
import { buildWidgetSnapshot } from "@/lib/logic/widget";
import { updateHabitRemindersIfNeeded } from "../lib/services/notifications";
import { useSettingsStore } from "@/lib/stores/settings";
import { useTimeStore } from "@/lib/stores/timeStore";
import { completeHabitOn, insertHabit, insertHabitHistory } from "./helpers";
import { resetDatabase } from "./mocks/db-connection";
import { resetScheduled, scheduledIds } from "./mocks/expo-notifications";
import { resetStorage } from "./mocks/kv-store";

// July 2024: the 1st is a Monday
const MON = "2024-07-01";
const TUE = "2024-07-02";
const WED = "2024-07-03";
const THU = "2024-07-04";
const FRI = "2024-07-05";
const MWF = "1,3,5";

export async function run() {
  testDaysFormat();
  testStreakRules();
  testHints();
  await testRolloverRecordsDueAndBonusDays();
  await testBonusDayOnAPastDay();
  await testPerfectDayOnlyCountsDueHabits();
  await testAvoidHabitOnSetDays();
  testWidgetCountsDueHabits();
  await testRemindersOnlyOnDueDays();
  testEveryTwoWeeks();
}

function testDaysFormat() {
  assert.strictEqual(serializeHabitDays([0, 1, 2, 3, 4, 5, 6]), null, "all seven = every day");
  assert.strictEqual(serializeHabitDays([5, 1, 3, 1]), "1,3,5");
  assert.deepStrictEqual(parseHabitDays(null), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepStrictEqual(parseHabitDays("4,1,9"), [1, 4], "out of range dropped");
  assert.strictEqual(habitDaysLabel(null), "Every day");
  assert.strictEqual(habitDaysLabel("1,2,3,4"), "Mon–Thu");
  assert.strictEqual(habitDaysLabel(MWF), "Mon/Wed/Fri");
  assert.strictEqual(habitDaysLabel("1,2,3,4,5"), "Weekdays");
  assert.strictEqual(isDueOn({ days: MWF }, MON), true);
  assert.strictEqual(isDueOn({ days: MWF }, TUE), false);
  assert.strictEqual(isDueOn({ days: null }, TUE), true);
}

// Days are (due, done) pairs in order
const days = (...d: [boolean, boolean][]) => d.map(([due, completed]) => ({ due, completed }));
const DONE: [boolean, boolean] = [true, true];
const MISS: [boolean, boolean] = [true, false];
const BONUS: [boolean, boolean] = [false, true];
const OFF: [boolean, boolean] = [false, false];

function testStreakRules() {
  // Gym MWF: Mon, Wed, skip Fri, make it up Saturday, Mon again
  assert.deepStrictEqual(
    streakFromDays(days(DONE, OFF, DONE, OFF, MISS, BONUS, OFF, DONE)),
    { streak: 4, misses: 0, pending: false }
  );
  // One miss is forgiven, it just doesn't add
  assert.strictEqual(streakFromDays(days(DONE, MISS, DONE)).streak, 2);
  // Two misses in a row (due days only) end it; the next done day starts again
  assert.strictEqual(streakFromDays(days(DONE, DONE, MISS, OFF, MISS, DONE)).streak, 1);
  // ...unless one of them was made up
  assert.strictEqual(streakFromDays(days(DONE, DONE, MISS, BONUS, MISS, DONE)).streak, 4);
  // Off days in between don't matter, bonus days add
  assert.strictEqual(streakFromDays(days(DONE, OFF, OFF, BONUS, DONE)).streak, 3);
  // A make-up covers the latest missed day only; the one before stays a single miss
  assert.strictEqual(streakFromDays(days(DONE, MISS, MISS, BONUS, DONE)).streak, 3);
  // A miss, then a done day, then a miss: not in a row
  assert.strictEqual(streakFromDays(days(DONE, MISS, DONE, MISS, DONE)).streak, 3);
}

function testHints() {
  const missedLast = streakFromDays(days(DONE, DONE, MISS));
  // Not due today: making it up is on offer
  assert.strictEqual(streakHint(missedLast, false, false), "make-up");
  assert.strictEqual(displayStreak(missedLast, false, true), 3, "a make-up adds");
  // Due today: the miss is settled and the forgiven one is used up
  assert.strictEqual(streakHint(missedLast, true, false), "dont-miss");
  assert.strictEqual(streakHint(missedLast, true, true), null);
  assert.strictEqual(displayStreak(missedLast, true, true), 3);
  // Already used and missed again: today's due day ends it
  const twice = streakFromDays(days(DONE, DONE, MISS, MISS));
  assert.strictEqual(displayStreak(twice, true, false), 0);
  assert.strictEqual(displayStreak(twice, true, true), 1);
  // Nothing to protect, nothing to say
  assert.strictEqual(streakHint(NEW_STREAK, true, false), null);
  assert.strictEqual(streakHint(streakFromDays(days(DONE)), true, false), null);
}

async function testRolloverRecordsDueAndBonusDays() {
  resetDatabase();
  resetStorage();
  const gym = await insertHabit({ days: MWF });
  const daily = await insertHabit();
  await completeHabitOn(gym.id, MON);
  await completeHabitOn(gym.id, TUE); // bonus
  await completeHabitOn(daily.id, MON);

  await storage.setItem("last_processed_date", MON);
  await processRollover(FRI); // finalizes Mon to Thu

  const rows = await db.select().from(habitHistory).where(eq(habitHistory.habitId, gym.id));
  const byDate = Object.fromEntries(rows.map((r) => [r.date, [r.due, r.completed]]));
  assert.deepStrictEqual(byDate, {
    [MON]: [true, true],
    [TUE]: [false, true],
    [WED]: [true, false],
    // Thursday: not due, not done, no row
  });
  const dailyRows = await db.select().from(habitHistory).where(eq(habitHistory.habitId, daily.id));
  assert.strictEqual(dailyRows.length, 4, "every day is due for a daily habit");

  // Through Thursday: Mon + Tue bonus = 2, Wednesday's miss still pending
  const streaks = await calculateBaseStreaks([gym.id], FRI);
  assert.deepStrictEqual(streaks[gym.id], { streak: 2, misses: 0, pending: true });
  // Friday is due: missing it would be the second; doing it keeps it going
  assert.strictEqual(streakHint(streaks[gym.id], isDueOn(gym, FRI), false), "dont-miss");
  assert.strictEqual(displayStreak(streaks[gym.id], true, true), 3);
}

async function testBonusDayOnAPastDay() {
  resetDatabase();
  const italian = await insertHabit({ days: "1,2,3,4" });
  const today = "2024-07-08";
  const snapBefore = await repo.getDaySnapshot(FRI, today);
  assert.deepStrictEqual(
    snapBefore.habits.map((h) => [h.isDue, h.isCompleted]),
    [[false, false]],
    "a habit not due that day is offered, unchecked"
  );

  await repo.setPastHabitDone(italian.id, FRI, true);
  const row = await db
    .select()
    .from(habitHistory)
    .where(and(eq(habitHistory.habitId, italian.id), eq(habitHistory.date, FRI)))
    .get();
  assert.strictEqual(row?.due, false, "logged as a bonus day");
  assert.strictEqual((await repo.getDaySnapshot(FRI, today)).isPerfectDay, false);

  await repo.setPastHabitDone(italian.id, FRI, false);
  const gone = await db.select().from(habitHistory).where(eq(habitHistory.habitId, italian.id));
  assert.strictEqual(gone.length, 0, "undoing a bonus day doesn't leave a miss behind");
}

async function testPerfectDayOnlyCountsDueHabits() {
  resetDatabase();
  const daily = await insertHabit();
  const gym = await insertHabit({ days: MWF });
  await insertHabitHistory(daily.id, TUE, true);
  // Today (live): Tuesday, gym not due and not done
  await completeHabitOn(daily.id, TUE);
  const live = await repo.getDaySnapshot(TUE, TUE);
  assert.strictEqual(live.isPerfectDay, true);
  assert.deepStrictEqual(
    live.habits.map((h) => [h.habit.id, h.isDue]),
    [
      [daily.id, true],
      [gym.id, false],
    ]
  );
  // Past: same day from history
  const past = await repo.getDaySnapshot(TUE, WED);
  assert.strictEqual(past.isPerfectDay, true);
}

// "No carbs" on weekdays only: weekends aren't wins, slips or bonus days, just nothing
async function testAvoidHabitOnSetDays() {
  resetDatabase();
  resetStorage();
  const noCarbs = await insertHabit({ kind: "avoid", days: "1,2,3,4,5" });
  const SAT = "2024-07-06";
  const SUN = "2024-07-07";
  await completeHabitOn(noCarbs.id, TUE); // slipped Tuesday
  await completeHabitOn(noCarbs.id, SAT); // a tap on Saturday means nothing

  await storage.setItem("last_processed_date", MON);
  await processRollover("2024-07-08"); // finalizes Mon to Sun

  const rows = await db.select().from(habitHistory).where(eq(habitHistory.habitId, noCarbs.id));
  const byDate = Object.fromEntries(rows.map((r) => [r.date, r.completed]));
  assert.deepStrictEqual(byDate, { [MON]: true, [TUE]: false, [WED]: true, [THU]: true, [FRI]: true });
  // One slip forgiven: Mon, Wed, Thu, Fri
  const streaks = await calculateBaseStreaks([noCarbs.id], "2024-07-08");
  assert.strictEqual(streaks[noCarbs.id].streak, 4);

  // Not shown on a weekend, today or in History, and can't be "fixed" there
  assert.deepStrictEqual((await repo.getDaySnapshot(SUN, SUN)).habits, []);
  assert.deepStrictEqual((await repo.getDaySnapshot(SUN, "2024-07-08")).habits, []);
  await repo.setPastHabitDone(noCarbs.id, SUN, true);
  assert.strictEqual(
    (await db.select().from(habitHistory).where(eq(habitHistory.date, SUN))).length,
    0
  );
}

function testWidgetCountsDueHabits() {
  const habit = (id: string, days: string | null, kind: "build" | "avoid" = "build") => ({
    id,
    title: id,
    notes: null,
    isActive: true,
    kind,
    days,
    createdAt: "2024-01-01T08:00:00.000Z",
    updatedAt: "2024-01-01T08:00:00.000Z",
  });
  const snap = buildWidgetSnapshot({
    today: THU,
    dayStart: "04:00",
    todayTasks: [],
    activeHabits: [habit("daily", null), habit("gym", MWF), habit("no-carbs", "1,2,3,4", "avoid")],
    todaysHabitCompletions: [],
    openTasks: [],
    now: new Date("2024-07-04T12:00:00"),
  });
  assert.deepStrictEqual(snap.today.pendingHabits, ["daily"], "gym isn't due Thursday");
  assert.strictEqual(snap.today.habitsTotal, 2, "daily and no-carbs (kept so far)");
  assert.strictEqual(snap.today.habitsDone, 1);
  assert.deepStrictEqual(snap.next.pendingHabits, ["daily", "gym"], "but is Friday");
  assert.strictEqual(snap.next.habitsTotal, 2, "no-carbs doesn't count Fridays");
}

async function testRemindersOnlyOnDueDays() {
  // Reminders run on the real clock: due only the day after tomorrow's weekday
  const now = dayjs();
  const dueDay = now.add(2, "day").day();
  resetDatabase();
  resetScheduled();
  useTimeStore.setState({ currentDate: now.format("YYYY-MM-DD"), isInitialized: true });
  useSettingsStore.setState({
    notificationPermissionStatus: "granted",
    habitRemindersEnabled: true,
    habitReminderInterval: 4,
    habitReminderStart: "10:00",
    habitReminderEnd: "20:00",
  });
  await insertHabit({ days: String(dueDay) });

  await updateHabitRemindersIfNeeded();
  const dates = scheduledIds()
    .filter((id) => id.startsWith("habit_reminder_"))
    .map((id) => id.slice("habit_reminder_".length, -4));
  assert.ok(dates.length > 0, "the due days get reminders");
  for (const d of dates) assert.strictEqual(dayjs(d).day(), dueDay, `reminder on ${d}`);
}

function testEveryTwoWeeks() {
  const rule = parseRule("weeks:2");
  assert.deepStrictEqual(rule, { type: "weeks", weeks: 2 });
  assert.strictEqual(serializeRule(rule!), "weeks:2");
  assert.strictEqual(ruleLabel(rule!), "Every 2 weeks");
  // On time: two weeks on, same weekday
  assert.strictEqual(nextOccurrence(rule!, FRI, FRI), "2024-07-19");
  // A few days late: still the 19th, the rhythm doesn't shift
  assert.strictEqual(nextOccurrence(rule!, "2024-07-08", FRI), "2024-07-19");
  // A whole turn late: the missed one is skipped
  assert.strictEqual(nextOccurrence(rule!, "2024-07-22", FRI), "2024-08-02");
  // Early: counts from the day it was meant for
  assert.strictEqual(nextOccurrence(rule!, THU, FRI), "2024-07-19");
}
