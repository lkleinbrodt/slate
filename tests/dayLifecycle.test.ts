// Whole-app journeys: the real stores, rollover, history and calendar sync against one
// SQLite database, with the clock moved by hand the way days pass on the phone.
import assert from "node:assert/strict";
import { mock } from "node:test";

import { db } from "@/lib/db/connection";
import { tasks } from "@/lib/db/schema";
import * as repo from "@/lib/logic/repo";
import { processRollover } from "@/lib/logic/rollover";
import { syncTask } from "@/lib/services/calendarSync";
import { useAppStore } from "@/lib/stores/appStore";
import { useHistoryStore } from "@/lib/stores/historyStore";
import { useSettingsStore } from "@/lib/stores/settings";
import { useTimeStore } from "@/lib/stores/timeStore";
import { AppState } from "react-native";
import { eq } from "drizzle-orm";

import { insertHabit, insertTask } from "./helpers";
import { fake } from "./mocks/calendar";
import { resetDatabase } from "./mocks/db-connection";
import { resetStorage } from "./mocks/kv-store";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const app = () => useAppStore.getState();
const at = (local: string) => mock.timers.setTime(new Date(local).getTime());
const foreground = async () => {
  await Promise.all((AppState as unknown as { emit: (s: string) => unknown[] }).emit("active"));
  await settle();
};
const task = (id: string) => db.select().from(tasks).where(eq(tasks.id, id)).get()!;

/** Launches the app at a local time; returns what stops it */
async function launch(local: string) {
  at(local);
  const stop = await useTimeStore.getState().initialize();
  await app().init();
  return stop;
}

function reset() {
  resetDatabase();
  resetStorage();
  fake.reset();
  useSettingsStore.setState({ dayStart: "04:00" });
}

export async function run() {
  const journeys = [
    testWeekWithTheAppLeftOpen,
    testLateNightCountsForTheDayBefore,
    testAwayForDays,
    testRedoingADayAfterFlyingWest,
    testUndoingInTheSecondGo,
    testMovingTheDayStartLater,
    testDaylightSaving,
    testUndoRemovesNextOnesCalendarEvent,
    testHistoryScreenNumbers,
    testFixingYesterdayFromHistory,
  ];
  for (const journey of journeys) {
    // Only the Date: timers stay real, so awaits behave
    mock.timers.enable({ apis: ["Date"], now: new Date("2024-07-01T09:00:00").getTime() });
    reset();
    try {
      await journey();
    } finally {
      mock.timers.reset();
    }
  }
}

// The app is never closed, just backgrounded overnight. Every morning it must notice the
// new day, carry open work on and start the habits over ("Tuesday forever").
async function testWeekWithTheAppLeftOpen() {
  const stop = await launch("2024-07-01T09:00:00"); // a Monday
  try {
    await app().createHabit({ title: "Read" });
    const read = app().activeHabits[0].id;
    const call = await app().createTask({ title: "Call the bank", scheduledFor: "2024-07-01" });
    const water = await app().createTask({ title: "Water plants", repeatRule: "every:2" });
    app().toggleHabit(read);
    app().toggleTask(water.id);
    await settle();

    at("2024-07-02T08:00:00");
    await foreground();
    assert.equal(app().getTodayDate(), "2024-07-02");
    assert.deepEqual(app().todayTasks.map((t) => t.id), [call.id], "yesterday's done task is gone, the open one came along");
    assert.deepEqual(app().todaysHabitCompletions, [], "habits start over");
    assert.equal(app().habitBaseStreaks[read].streak, 1);
    app().toggleHabit(read);
    app().toggleTask(call.id);
    await settle();

    at("2024-07-03T08:00:00");
    await foreground();
    assert.deepEqual(app().todayTasks.map((t) => t.title), ["Water plants"], "the next one is back two days later");
    assert.equal(app().habitBaseStreaks[read].streak, 2);

    const monday = await repo.getDaySnapshot("2024-07-01", "2024-07-03");
    assert.deepEqual(
      monday.tasks.map((t) => [t.task.title, t.isCompleted]).sort(),
      [["Call the bank", false], ["Water plants", true]]
    );
    assert.equal(monday.isPerfectDay, true);
  } finally {
    stop();
  }
}

// Checking things off at 1 AM belongs to the evening before, even with the app reopened
async function testLateNightCountsForTheDayBefore() {
  const stop = await launch("2024-07-01T22:00:00");
  try {
    await app().createHabit({ title: "Stretch" });
    const stretch = app().activeHabits[0].id;
    const dishes = await app().createTask({ title: "Dishes", scheduledFor: "2024-07-01" });

    at("2024-07-02T01:30:00");
    await foreground();
    assert.equal(app().getTodayDate(), "2024-07-01");
    app().toggleTask(dishes.id);
    app().toggleHabit(stretch);
    await settle();

    at("2024-07-02T04:00:00");
    await foreground();
    assert.equal(app().getTodayDate(), "2024-07-02");
    assert.deepEqual(app().todayTasks, []);
    const day = await repo.getDaySnapshot("2024-07-01", "2024-07-02");
    assert.equal(day.isPerfectDay, true);
    assert.deepEqual(day.tasks.map((t) => t.isCompleted), [true]);
  } finally {
    stop();
  }
}

// Phone off for a long weekend: each missed day is recorded, due things wait on Today
async function testAwayForDays() {
  (await launch("2024-07-04T09:00:00"))();
  await app().createHabit({ title: "Gym", days: "1,3,5" }); // Mon, Wed, Fri
  await app().createHabit({ title: "No soda", kind: "avoid" });
  const [gym, soda] = app().activeHabits;
  const timed = await app().createTask({
    title: "Dentist forms", scheduledFor: "2024-07-04", startTime: "15:00", durationMin: 30,
  });
  const dueSunday = await app().createTask({ title: "Rent", dueDate: "2024-07-07" });
  const later = await app().createTask({ title: "Book flights", scheduledFor: "2024-07-10", dueDate: "2024-07-06" });
  const future = await app().createTask({ title: "Party", scheduledFor: "2024-07-12" });
  assert.deepEqual(app().todayTasks.map((t) => t.id), [timed.id]);

  (await launch("2024-07-08T09:00:00"))(); // Monday
  assert.deepEqual(app().todayTasks.map((t) => t.title), ["Book flights", "Rent", "Dentist forms"]);
  assert.equal(task(timed.id).startTime, null, "a slot belongs to its day");
  assert.equal(task(later.id).scheduledFor, "2024-07-08");
  assert.equal(task(dueSunday.id).scheduledFor, "2024-07-08");
  assert.equal(task(future.id).scheduledFor, "2024-07-12", "not due yet, so left alone");

  const rows = await repo.listHabitHistory("2024-07-01", "2024-07-08");
  assert.deepEqual(rows.filter((r) => r.habitId === gym.id).map((r) => [r.date, r.completed]), [["2024-07-05", false]]);
  assert.deepEqual(
    rows.filter((r) => r.habitId === soda.id).map((r) => [r.date, r.completed]),
    [["2024-07-04", true], ["2024-07-05", true], ["2024-07-06", true], ["2024-07-07", true]]
  );
}

// Day rolls over, then the phone lands back in the day before. What gets done in that
// second go at the day has to reach History and the streak.
async function testRedoingADayAfterFlyingWest() {
  const habit = await insertHabit({ title: "Read", createdAt: "2024-06-01T12:00:00.000Z" });
  const errand = await insertTask({ title: "Errand", scheduledFor: "2024-07-10" });
  const avoid = await insertHabit({ title: "No soda", kind: "avoid", createdAt: "2024-06-01T12:00:00.000Z" });
  await processRollover("2024-07-10");
  await processRollover("2024-07-11"); // records the 10th: nothing done
  await processRollover("2024-07-10"); // landed further west
  await repo.completeHabitToday(habit.id, "2024-07-10");
  await repo.completeHabitToday(avoid.id, "2024-07-10"); // slipped
  await repo.completeTask(errand.id, "2024-07-10");
  await processRollover("2024-07-11");

  const day = await repo.getDaySnapshot("2024-07-10", "2024-07-11");
  assert.deepEqual(day.tasks.map((t) => [t.task.title, t.isCompleted]), [["Errand", true]]);
  assert.deepEqual(
    day.habits.map((h) => [h.habit.title, h.isCompleted]).sort(),
    [["No soda", false], ["Read", true]]
  );
}

// The reverse: ticked in the first go, unticked in the second. A task not planned for the
// day and a bonus habit have no reason to be in its history any more.
async function testUndoingInTheSecondGo() {
  const adhoc = await insertTask({ title: "Adhoc", scheduledFor: null });
  const planned = await insertTask({ title: "Planned", scheduledFor: "2024-07-10" });
  const postponed = await insertTask({ title: "Postponed", scheduledFor: "2024-07-10" });
  const kept = await insertTask({ title: "Kept", scheduledFor: null });
  const createdAt = "2024-06-01T12:00:00.000Z";
  const daily = await insertHabit({ title: "Read", createdAt });
  const bonus = await insertHabit({ title: "Gym", days: "1", createdAt }); // the 10th is a Wednesday
  const ids = [adhoc.id, planned.id, postponed.id];
  await processRollover("2024-07-10");
  for (const id of [...ids, kept.id]) await repo.completeTask(id, "2024-07-10");
  for (const h of [daily, bonus]) await repo.completeHabitToday(h.id, "2024-07-10");
  await processRollover("2024-07-11");
  await processRollover("2024-07-10");
  for (const id of ids) await repo.undoCompleteTask(id);
  await repo.planTaskFor(postponed.id, "2024-07-20");
  for (const h of [daily, bonus]) await repo.undoHabitToday(h.id, "2024-07-10");
  await processRollover("2024-07-11");

  const day = await repo.getDaySnapshot("2024-07-10", "2024-07-11");
  assert.deepEqual(
    day.tasks.map((t) => [t.task.title, t.isCompleted]).sort(),
    [["Kept", true], ["Planned", false], ["Postponed", false]]
  );
  const habits = await repo.listHabitHistory("2024-07-10", "2024-07-10");
  assert.deepEqual(habits.map((h) => [h.habitId, h.completed]), [[daily.id, false]]);
}

// The same thing without a plane: at 4:30 AM the day start is moved from 4:00 to 6:00
async function testMovingTheDayStartLater() {
  const stop = await launch("2024-07-01T21:00:00");
  try {
    await app().createHabit({ title: "Read" });
    const read = app().activeHabits[0].id;
    const chore = await app().createTask({ title: "Laundry", scheduledFor: "2024-07-01" });

    at("2024-07-02T04:30:00");
    await foreground();
    assert.equal(app().getTodayDate(), "2024-07-02");

    useSettingsStore.setState({ dayStart: "06:00" });
    await settle();
    assert.equal(app().getTodayDate(), "2024-07-01");
    assert.deepEqual(app().todayTasks.map((t) => t.id), [chore.id], "still on Today");
    app().toggleHabit(read);
    await settle();

    at("2024-07-02T09:00:00");
    await foreground();
    assert.equal(app().habitBaseStreaks[read].streak, 1, "done before the new day start, so it counts");
  } finally {
    stop();
  }
}

// Both clock changes: no day skipped or finalized twice (needs a zone with DST to bite;
// npm test runs in Landon's)
async function testDaylightSaving() {
  for (const [before, days] of [
    ["2024-03-08", ["2024-03-08", "2024-03-09", "2024-03-10", "2024-03-11"]],
    ["2024-11-01", ["2024-11-01", "2024-11-02", "2024-11-03", "2024-11-04"]],
  ] as const) {
    reset();
    const habit = await insertHabit({ createdAt: "2024-01-01T12:00:00.000Z" });
    const open = await insertTask({ scheduledFor: before });
    const stop = await launch(`${before}T09:00:00`);
    try {
      for (const day of days) {
        at(`${day}T03:59:00`);
        await foreground();
        assert.notEqual(app().getTodayDate(), day, `${day} hasn't started at 3:59`);
        at(`${day}T04:00:00`);
        await foreground();
        assert.equal(app().getTodayDate(), day);
        assert.equal(task(open.id).scheduledFor, day);
      }
      const rows = await repo.listHabitHistory("2024-01-01", "2024-12-31");
      assert.deepEqual(rows.filter((r) => r.habitId === habit.id && r.date >= before).map((r) => r.date), days.slice(0, -1));
    } finally {
      stop();
    }
  }
}

// Tick off a repeating task, give tomorrow's one a time, then undo the tick: tomorrow's
// one goes away again, and so must its block in Calendar
async function testUndoRemovesNextOnesCalendarEvent() {
  (await launch("2024-07-01T09:00:00"))();
  const run = await app().createTask({ title: "Run", repeatRule: "every:1" });
  await app().completeTask(run.id);
  const next = task(run.id).nextTaskId!;
  await app().scheduleTask(next, "07:00", 30);
  await syncTask(next);
  assert.equal(fake.slate.size, 1);

  await app().undoCompleteTask(run.id);
  await syncTask(run.id); // waits for the queue
  assert.deepEqual((await repo.listAllTasks()).map((t) => t.id), [run.id], "only the one undone is open");
  assert.equal(fake.slate.size, 0, "no orphan block left in Calendar");
}

async function testHistoryScreenNumbers() {
  const stop = await launch("2024-07-01T09:00:00");
  try {
    await app().createHabit({ title: "Read" });
    const read = app().activeHabits[0].id;
    // Two tasks a day for nine days; the habit every day but the 5th
    for (let d = 1; d <= 9; d++) {
      const day = `2024-07-0${d}`;
      at(`${day}T09:00:00`);
      await foreground();
      for (const n of [1, 2]) {
        const t = await app().createTask({ title: `${d}.${n}`, scheduledFor: day });
        await app().completeTask(t.id);
      }
      if (d !== 5) app().toggleHabit(read);
      await settle();
    }
    const history = useHistoryStore.getState();
    await history.loadInitialData();
    await history.loadCalendarData("2024-07");
    const { overallStats, calendarData } = useHistoryStore.getState();
    assert.equal(overallStats.tasksCompleted7d, 14, "the 3rd to the 9th, today included once");
    assert.equal(overallStats.perfectDays, 6);
    assert.deepEqual(overallStats.currentStreaks[read], { streak: 8, title: "Read" });
    assert.equal(calendarData["2024-07-05"].isPerfectDay, false);
    assert.deepEqual(calendarData["2024-07-09"], {
      isPerfectDay: true, tasksCompleted: 2, habitsCompleted: 1, habitsTotal: 1,
    });
    assert.equal(calendarData["2024-07-10"], undefined);
  } finally {
    stop();
  }
}

// History's day sheet: checking off a forgotten habit updates its streak on Today, and
// doing it for today goes through the same tap as Today's tile
async function testFixingYesterdayFromHistory() {
  const stop = await launch("2024-07-01T09:00:00");
  try {
    await app().createHabit({ title: "Read" });
    await app().createHabit({ title: "No soda", kind: "avoid" });
    const [read, soda] = app().activeHabits.map((h) => h.id);
    at("2024-07-02T09:00:00");
    await foreground();
    const { setHabitDone } = useHistoryStore.getState();

    await setHabitDone(read, "2024-07-01", true);
    assert.equal(app().habitBaseStreaks[read].streak, 1);
    assert.equal(useHistoryStore.getState().calendarData["2024-07-01"].isPerfectDay, true);
    await setHabitDone(soda, "2024-07-01", false); // owned up to a slip
    assert.equal(useHistoryStore.getState().calendarData["2024-07-01"].isPerfectDay, false);

    await setHabitDone(soda, "2024-07-02", true); // already a win: must not tap it
    assert.deepEqual(app().todaysHabitCompletions, []);
    await setHabitDone(soda, "2024-07-02", false);
    assert.deepEqual(app().todaysHabitCompletions.map((c) => c.habitId), [soda]);
  } finally {
    stop();
  }
}
