import assert from "assert";
import Database from "better-sqlite3";

import * as repo from "@/lib/logic/repo";
import { type RepeatRule, firstOccurrence, nextOccurrence, parseRule, ruleLabel, serializeRule } from "@/lib/logic/repeat";
import { calculateBaseStreaks } from "@/lib/logic/streaks";
import { MIGRATIONS } from "@/lib/db/migrations";
import { tasks, voiceSessions } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { applyMigrations, db, resetDatabase } from "./mocks/db-connection";
import {
  completeHabitOn,
  insertHabit,
  insertHabitHistory,
  insertTask,
} from "./helpers";

export async function run() {
  await testTodayListUsesLogicalCompletionDay();
  await testTodayListIncludesStalePastDoDates();
  await testTodayListOrder();
  await testHistoryRangesAreInclusive();
  await testPastDaySnapshotReadsBooleans();
  await testBaseStreaks();
  await testFixingYesterdayRestoresStreak();
  await testAvoidHabits();
  await testMigrationBackfillsCompletedDate();
  await testVoiceSessionRoundTripsJSON();
  await testUnfinishedVoiceSessionIsNewestOpen();
  await testRepeatingTaskSpawnsNextAfterCompletion();
  await testUndoRepeatingTaskRemovesNext();
  await testMissedRepeatingTaskIsOverdue();
  await testFixedDayRepeatRules();
  testFirstOccurrence();
}

async function testTodayListUsesLogicalCompletionDay() {
  resetDatabase();
  const today = "2024-07-10";

  const doneToday = await insertTask({
    scheduledFor: today,
    status: "done",
    // Late evening in the US is already tomorrow in UTC
    completedAt: "2024-07-11T03:00:00.000Z",
    completedDate: today,
  });
  const doneYesterday = await insertTask({
    scheduledFor: "2024-07-09",
    status: "done",
    completedAt: "2024-07-09T18:00:00.000Z",
    completedDate: "2024-07-09",
  });
  const openToday = await insertTask({ scheduledFor: today });
  const deleted = await insertTask({ scheduledFor: today, status: "archived" });

  const ids = (await repo.listTodayTasks(today)).map((t) => t.id).sort();
  assert.deepStrictEqual(ids, [doneToday.id, openToday.id].sort());
  assert(!ids.includes(doneYesterday.id));
  assert(!ids.includes(deleted.id));
}

async function testTodayListIncludesStalePastDoDates() {
  resetDatabase();
  const today = "2024-07-10";
  const stale = await insertTask({ scheduledFor: "2024-07-01" });
  const future = await insertTask({ scheduledFor: "2024-07-11" });

  const ids = (await repo.listTodayTasks(today)).map((t) => t.id);
  assert(ids.includes(stale.id), "open tasks with past do-dates show in Today");
  assert(!ids.includes(future.id));
}

async function testPastDaySnapshotReadsBooleans() {
  resetDatabase();
  const habit = await insertHabit();
  await insertHabitHistory(habit.id, "2024-07-01", true);

  const snapshot = await repo.getDaySnapshot("2024-07-01", "2024-07-10");
  assert.strictEqual(snapshot.habits.length, 1);
  assert.strictEqual(snapshot.habits[0].isCompleted, true);
  assert.strictEqual(snapshot.isPerfectDay, true);
}

async function testTodayListOrder() {
  resetDatabase();
  const today = "2024-07-10";
  const at = (d: string) => `2024-07-0${d}T08:00:00.000Z`;
  await insertTask({ title: "Undated, newer", scheduledFor: today, createdAt: at("5") });
  await insertTask({ title: "Undated, older", scheduledFor: today, createdAt: at("2") });
  await insertTask({ title: "Due later", scheduledFor: today, dueDate: "2024-07-20", createdAt: at("1") });
  await insertTask({ title: "Overdue", scheduledFor: today, dueDate: "2024-07-08", createdAt: at("6") });

  const list = await repo.listTodayTasks(today);
  assert.deepStrictEqual(
    list.map((t) => t.title),
    ["Overdue", "Due later", "Undated, older", "Undated, newer"]
  );
}

async function testHistoryRangesAreInclusive() {
  resetDatabase();
  const habit = await insertHabit();
  for (const [d, done] of [["2024-07-01", true], ["2024-07-02", false], ["2024-07-03", true], ["2024-07-04", true]] as const) {
    await insertHabitHistory(habit.id, d, done);
  }
  const rows = await repo.listHabitHistory("2024-07-01", "2024-07-03");
  assert.deepStrictEqual(rows.map((r) => r.date).sort(), ["2024-07-01", "2024-07-02", "2024-07-03"]);
  const done = await repo.listCompletedHabitDays("2024-07-02", "2024-07-04");
  assert.deepStrictEqual(done.map((r) => r.date).sort(), ["2024-07-03", "2024-07-04"]);
}

async function testBaseStreaks() {
  resetDatabase();
  const today = "2024-07-10";
  const steady = await insertHabit();
  const broken = await insertHabit();
  const fresh = await insertHabit();

  for (const d of ["2024-07-07", "2024-07-08", "2024-07-09"]) {
    await insertHabitHistory(steady.id, d, true);
  }
  await insertHabitHistory(broken.id, "2024-07-08", true);
  await insertHabitHistory(broken.id, "2024-07-09", false);
  // Completions for today live in habit_completions, not history
  await completeHabitOn(fresh.id, today);

  const streaks = await calculateBaseStreaks(
    [steady.id, broken.id, fresh.id],
    today
  );
  // One miss is forgiven: "broken" keeps its 1, with yesterday's miss still pending
  assert.deepStrictEqual(streaks, {
    [steady.id]: { streak: 3, misses: 0, pending: false },
    [broken.id]: { streak: 1, misses: 0, pending: true },
    [fresh.id]: { streak: 0, misses: 0, pending: false },
  });
}

async function testFixingYesterdayRestoresStreak() {
  resetDatabase();
  const today = "2024-07-10";
  const habit = await insertHabit();
  await insertHabitHistory(habit.id, "2024-07-08", true);
  // Forgot to check it off yesterday: rollover wrote it as missed
  await insertHabitHistory(habit.id, "2024-07-09", false);
  const streak = async () => (await calculateBaseStreaks([habit.id], today))[habit.id].streak;
  assert.strictEqual(await streak(), 1, "the miss doesn't add");

  await repo.setPastHabitDone(habit.id, "2024-07-09", true);
  assert.strictEqual(await streak(), 2);
  const snap = await repo.getDaySnapshot("2024-07-09", today);
  assert.deepStrictEqual(snap.habits.map((h) => h.isCompleted), [true]);
  assert.strictEqual(snap.isPerfectDay, true);
  assert.strictEqual((await repo.getHabitCompletionsForDate("2024-07-09")).length, 1);
  // Doing it twice is harmless
  await repo.setPastHabitDone(habit.id, "2024-07-09", true);
  assert.strictEqual((await repo.getDaySnapshot("2024-07-09", today)).habits.length, 1);

  // And it can be undone
  await repo.setPastHabitDone(habit.id, "2024-07-09", false);
  assert.strictEqual(await streak(), 1);
  assert.strictEqual((await repo.getHabitCompletionsForDate("2024-07-09")).length, 0);
}

async function testAvoidHabits() {
  resetDatabase();
  const today = "2024-07-10";
  const yesterday = "2024-07-09";
  const noCarbs = await insertHabit({ kind: "avoid" });
  const read = await insertHabit();
  await completeHabitOn(read.id, today);

  // Today: untouched = kept, so with Read done it's a perfect day
  let snap = await repo.getDaySnapshot(today, today);
  const met = (s: repo.DaySnapshot, id: string) => s.habits.find((h) => h.habit.id === id)!.isCompleted;
  assert.strictEqual(met(snap, noCarbs.id), true);
  assert.strictEqual(snap.isPerfectDay, true);
  // Tapping it = a slip
  await repo.completeHabitToday(noCarbs.id, today);
  snap = await repo.getDaySnapshot(today, today);
  assert.strictEqual(met(snap, noCarbs.id), false);
  assert.strictEqual(snap.isPerfectDay, false);

  // Fixing a past day speaks in wins: "not a win" records the slip, "a win" removes it
  await insertHabitHistory(noCarbs.id, yesterday, true);
  await repo.setPastHabitDone(noCarbs.id, yesterday, false);
  assert.strictEqual((await repo.getHabitCompletionsForDate(yesterday)).length, 1);
  assert.strictEqual(met(await repo.getDaySnapshot(yesterday, today), noCarbs.id), false);
  await repo.setPastHabitDone(noCarbs.id, yesterday, true);
  assert.strictEqual((await repo.getHabitCompletionsForDate(yesterday)).length, 0);
  assert.strictEqual(met(await repo.getDaySnapshot(yesterday, today), noCarbs.id), true);
}

async function testMigrationBackfillsCompletedDate() {
  // Simulate an install created before migration tracking (user_version 0)
  const legacy = new Database(":memory:");
  legacy.exec(MIGRATIONS[0].sql);
  legacy.exec(`
    INSERT INTO tasks (id, title, scheduled_for, completed_at, created_at, updated_at, status)
    VALUES
      ('planned', 'a', '2024-07-01', '2024-07-02T03:00:00.000Z', 'x', 'x', 'done'),
      ('open', 'b', '2024-07-01', NULL, 'x', 'x', 'open');
    INSERT INTO habits (id, title, created_at, updated_at) VALUES ('h', 'Read', 'x', 'x');
  `);

  applyMigrations(legacy);

  const rows = legacy
    .prepare("SELECT id, completed_date FROM tasks ORDER BY id")
    .all() as { id: string; completed_date: string | null }[];
  assert.deepStrictEqual(rows, [
    { id: "open", completed_date: null },
    { id: "planned", completed_date: "2024-07-01" },
  ]);
  // Habits from before avoid-habits existed are the "do it" kind
  assert.strictEqual(
    (legacy.prepare("SELECT kind FROM habits").get() as { kind: string }).kind,
    "build"
  );
  assert.strictEqual(
    legacy.pragma("user_version", { simple: true }),
    MIGRATIONS[MIGRATIONS.length - 1].version
  );
}

async function testVoiceSessionRoundTripsJSON() {
  resetDatabase();
  const snapshot = { date: "2024-07-10", today: [{ ref: "t1", title: "Write the report" }] };
  const created = await repo.createVoiceSession({ mode: "plan_day", date: "2024-07-10", character: "elle", snapshot });
  assert.strictEqual(created.status, "calling");

  const transcript = [{ role: "user", text: "Hi", at: "2024-07-10T15:00:00Z" }];
  await repo.updateVoiceSession(created.id, { callId: "c1", status: "ended", transcript });
  const row = await repo.getVoiceSession(created.id);
  assert(row);
  assert.strictEqual(row.callId, "c1");
  assert.strictEqual(row.status, "ended");
  assert.deepStrictEqual(row.snapshot, snapshot);
  assert.deepStrictEqual(row.transcript, transcript);
  assert.strictEqual(row.proposal, null);
  assert.strictEqual(row.startedAt, created.startedAt);
}

async function testUnfinishedVoiceSessionIsNewestOpen() {
  resetDatabase();
  assert.strictEqual(await repo.getUnfinishedVoiceSession(), undefined);

  const make = async (startedAt: string, status: repo.VoiceSession["status"]) => {
    const s = await repo.createVoiceSession({ mode: "plan_day", date: startedAt.slice(0, 10), character: null, snapshot: {} });
    await db.update(voiceSessions).set({ startedAt, status }).where(eq(voiceSessions.id, s.id));
    return s.id;
  };
  await make("2024-07-08T15:00:00.000Z", "proposed");
  const newestOpen = await make("2024-07-09T15:00:00.000Z", "failed");
  await make("2024-07-10T15:00:00.000Z", "applied");
  await make("2024-07-10T16:00:00.000Z", "discarded");

  assert.strictEqual((await repo.getUnfinishedVoiceSession())?.id, newestOpen);
}

async function testRepeatingTaskSpawnsNextAfterCompletion() {
  resetDatabase();
  const gym = await insertTask({
    title: "Gym",
    scheduledFor: "2024-07-10",
    repeatRule: "every:2",
  });
  // Finished a day late: the next one counts from the day it was done
  await repo.completeTask(gym.id, "2024-07-11");

  const all = await db.select().from(tasks);
  const next = all.find((t) => t.id !== gym.id);
  assert(next, "completing a repeating task should spawn the next one");
  assert.strictEqual(next.title, "Gym");
  assert.strictEqual(next.status, "open");
  assert.strictEqual(next.scheduledFor, "2024-07-13");
  assert.strictEqual(next.dueDate, "2024-07-13");
  assert.strictEqual(next.repeatRule, "every:2");
  assert.strictEqual((await repo.getTask(gym.id))?.nextTaskId, next.id);

  // Completing again (e.g. a double tap) must not spawn a second one
  await repo.completeTask(gym.id, "2024-07-11");
  assert.strictEqual((await db.select().from(tasks)).length, 2);
}

async function testUndoRepeatingTaskRemovesNext() {
  resetDatabase();
  const gym = await insertTask({ scheduledFor: "2024-07-10", repeatRule: "every:2" });
  await repo.completeTask(gym.id, "2024-07-10");
  await repo.undoCompleteTask(gym.id);

  const all = await db.select().from(tasks);
  assert.strictEqual(all.length, 1, "undo should remove the spawned instance");
  assert.strictEqual(all[0].status, "open");
  assert.strictEqual(all[0].nextTaskId, null);

  // A plain task is unaffected
  const plain = await insertTask({ scheduledFor: "2024-07-10" });
  await repo.completeTask(plain.id, "2024-07-10");
  assert.strictEqual((await db.select().from(tasks)).length, 2);
}

async function testMissedRepeatingTaskIsOverdue() {
  resetDatabase();
  const gym = await insertTask({ scheduledFor: "2024-07-10", repeatRule: "every:2" });
  await repo.completeTask(gym.id, "2024-07-10");
  // Day 12 comes and goes without it being done; rollover carries it to day 13
  const next = (await db.select().from(tasks)).find((t) => t.id !== gym.id)!;
  await repo.planTaskFor(next.id, "2024-07-13");

  const today = (await repo.listTodayTasks("2024-07-13")).find((t) => t.id === next.id);
  assert(today, "the carried-over instance should be on Today");
  assert.strictEqual(today.dueDate, "2024-07-12");
}

async function testFixedDayRepeatRules() {
  // 2024-07-09 is a Tuesday
  const tueThu: RepeatRule = { type: "weekdays", days: [2, 4] };
  assert.strictEqual(nextOccurrence(tueThu, "2024-07-09"), "2024-07-11");
  assert.strictEqual(nextOccurrence(tueThu, "2024-07-11"), "2024-07-16");
  // Tuesday's task done late on Wednesday -> Thursday
  assert.strictEqual(nextOccurrence(tueThu, "2024-07-10", "2024-07-09"), "2024-07-11");
  // Thursday's task done early on Wednesday -> next Tuesday, not Thursday again
  assert.strictEqual(nextOccurrence(tueThu, "2024-07-10", "2024-07-11"), "2024-07-16");

  const the30th: RepeatRule = { type: "monthday", day: 30 };
  assert.strictEqual(nextOccurrence(the30th, "2024-01-30"), "2024-02-29");
  assert.strictEqual(nextOccurrence(the30th, "2024-02-29"), "2024-03-30");
  assert.strictEqual(nextOccurrence(the30th, "2024-03-30"), "2024-04-30");
  assert.strictEqual(nextOccurrence(the30th, "2024-12-30"), "2025-01-30");
  assert.strictEqual(nextOccurrence({ type: "monthday", day: 15 }, "2024-07-10"), "2024-07-15");

  assert.deepStrictEqual(parseRule("weekdays:4,2,2"), tueThu);
  assert.strictEqual(parseRule("weekdays:9"), null);
  assert.strictEqual(parseRule("nonsense"), null);
  assert.strictEqual(serializeRule(parseRule("monthday:30")!), "monthday:30");
  assert.strictEqual(ruleLabel(tueThu), "Every Tue/Thu");
  assert.strictEqual(ruleLabel(the30th), "Monthly on the 30th");

  // End to end: finishing the Tuesday instance on Wednesday schedules Thursday
  resetDatabase();
  const t = await insertTask({
    scheduledFor: "2024-07-10",
    dueDate: "2024-07-09",
    repeatRule: "weekdays:2,4",
  });
  await repo.completeTask(t.id, "2024-07-10");
  const next = (await db.select().from(tasks)).find((x) => x.id !== t.id)!;
  assert.strictEqual(next.scheduledFor, "2024-07-11");
  assert.strictEqual(next.repeatRule, "weekdays:2,4");
}

function testFirstOccurrence() {
  // 2024-07-09 is a Tuesday
  const tueThu: RepeatRule = { type: "weekdays", days: [2, 4] };
  assert.strictEqual(firstOccurrence(tueThu, "2024-07-09"), "2024-07-09");
  assert.strictEqual(firstOccurrence(tueThu, "2024-07-10"), "2024-07-11");
  assert.strictEqual(firstOccurrence({ type: "monthday", day: 30 }, "2024-07-10"), "2024-07-30");
  assert.strictEqual(firstOccurrence({ type: "monthday", day: 30 }, "2024-07-30"), "2024-07-30");
  assert.strictEqual(firstOccurrence({ type: "every", days: 2 }, "2024-07-10"), "2024-07-10");
}
