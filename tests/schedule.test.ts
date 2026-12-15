import assert from "assert";
import { eq } from "drizzle-orm";

import { db } from "@/lib/db/connection";
import { resetDatabase } from "./mocks/db-connection";
import { resetStorage } from "./mocks/kv-store";
import { alarms, fake } from "./mocks/calendar";
import { tasks } from "@/lib/db/schema";
import {
  DEFAULT_SCHEDULE,
  dateAt,
  fitCandidates,
  freeGaps,
  minutesOnDay,
  planTasks,
  reflowPlan,
  refitPlan,
  slotMissed,
  suggestSlots,
  taskInterval,
  toHHmm,
  toMinutes,
  workBlock,
} from "@/lib/logic/schedule";
import { loadDayEvents, parseCalendarModes, reconcile, syncTask } from "@/lib/services/calendarSync";
import { processRollover, storage } from "@/lib/logic/rollover";
import { useAppStore } from "@/lib/stores/appStore";
import { useTimeStore } from "@/lib/stores/timeStore";
import { insertTask } from "./helpers";

// 2024-08-12 is a Monday, 2024-08-17 a Saturday
const MONDAY = "2024-08-12";
const SATURDAY = "2024-08-17";
const h = (hhmm: string) => toMinutes(hhmm);

export async function run() {
  testWorkBlockOnWeekdaysOnly();
  testGapsSkipWorkAndEvents();
  testGapsStartAfterNow();
  testSuggestionsComeFromDifferentGaps();
  testPlanFillsGapsInOrder();
  testReflowPushesLaterTasksDown();
  testReflowSwapsAndUndoes();
  testReflowGoesAroundEventsAndOutOfDay();
  testDraggingNeverLosesTasks();
  testRefitMovesPastSlotsForward();
  testWallClockConversions();
  testFitCandidatesIncludeMissedSlots();
  await testFitReschedulesMissedSlots();
  await testFitWhenNothingFits();
  await testScheduleWritesEvent();
  await testMovingDayClearsSlotAndEvent();
  await testDoneTaskEventIsTicked();
  await testReconcilePullsMovesAndDeletes();
  await testRolloverDropsSlotAndReconcileRemovesEvent();
  await testNoAccessKeepsSlotsInSlate();
  await testDayEventsExcludeSlateCalendar();
  await testCalendarModes();
}

function setToday(date: string) {
  resetDatabase();
  resetStorage();
  fake.reset();
  useTimeStore.setState({ currentDate: date, isInitialized: true });
  useAppStore.setState({ isInitialized: true });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const getTask = (id: string) => db.select().from(tasks).where(eq(tasks.id, id)).get();

function testWorkBlockOnWeekdaysOnly() {
  assert.deepStrictEqual(workBlock(MONDAY, DEFAULT_SCHEDULE), { start: h("09:00"), end: h("15:00") });
  assert.strictEqual(workBlock(SATURDAY, DEFAULT_SCHEDULE), null);
  assert.strictEqual(workBlock(MONDAY, DEFAULT_SCHEDULE, true), null, "a day off has no block");
}

function testGapsSkipWorkAndEvents() {
  const work = workBlock(MONDAY, DEFAULT_SCHEDULE);
  const busy = [{ start: h("16:00"), end: h("17:00") }];
  assert.deepStrictEqual(freeGaps(busy, DEFAULT_SCHEDULE, work), [
    { start: h("08:00"), end: h("09:00") },
    { start: h("15:00"), end: h("16:00") },
    { start: h("17:00"), end: h("22:00") },
  ]);
  // Busy blocks that overlap the work block or each other merge
  const overlapping = [
    { start: h("14:30"), end: h("15:30") },
    { start: h("15:15"), end: h("15:50") },
  ];
  assert.deepStrictEqual(freeGaps(overlapping, DEFAULT_SCHEDULE, work)[1], {
    start: h("15:50"),
    end: h("22:00"),
  });
}

function testGapsStartAfterNow() {
  const gaps = freeGaps([], DEFAULT_SCHEDULE, null, h("15:42"));
  assert.deepStrictEqual(gaps, [{ start: h("15:45"), end: h("22:00") }], "rounded up to 5 minutes");
  assert.deepStrictEqual(freeGaps([], DEFAULT_SCHEDULE, null, h("23:00")), []);
}

function testSuggestionsComeFromDifferentGaps() {
  const gaps = freeGaps([{ start: h("16:00"), end: h("17:00") }], DEFAULT_SCHEDULE, workBlock(MONDAY, DEFAULT_SCHEDULE));
  assert.deepStrictEqual(suggestSlots(30, gaps), [
    { start: h("08:00"), end: h("08:30") },
    { start: h("15:00"), end: h("15:30") },
  ]);
  // 90 minutes only fits after the event
  assert.deepStrictEqual(suggestSlots(90, gaps), [{ start: h("17:00"), end: h("18:30") }]);
}

function testPlanFillsGapsInOrder() {
  const gaps = [
    { start: h("08:00"), end: h("09:00") },
    { start: h("15:00"), end: h("16:00") },
  ];
  const plan = planTasks(
    [
      { id: "a", duration: 45 },
      { id: "b", duration: 30 },
      { id: "c", duration: 15 },
      { id: "d", duration: 120 },
    ],
    gaps
  );
  assert.deepStrictEqual(plan, [
    { id: "a", start: h("08:00"), end: h("08:45") },
    { id: "b", start: h("15:00"), end: h("15:30") },
    { id: "c", start: h("08:45"), end: h("09:00") },
  ], "d fits nowhere and is left out");
}

function testReflowPushesLaterTasksDown() {
  const gaps = [{ start: h("15:00"), end: h("22:00") }];
  const plan = [
    { id: "a", start: h("15:00"), end: h("16:00") },
    { id: "b", start: h("16:00"), end: h("17:00") },
    { id: "c", start: h("17:00"), end: h("18:00") },
    { id: "d", start: h("20:00"), end: h("20:30") },
  ];
  // a dropped on 17:00: c is pushed to 18–19, b (no overlap now) stays, d is clear
  const { placed, unplaced } = reflowPlan(plan, "a", h("17:00"), gaps);
  assert.deepStrictEqual(placed, [
    { id: "b", start: h("16:00"), end: h("17:00") },
    { id: "a", start: h("17:00"), end: h("18:00") },
    { id: "c", start: h("18:00"), end: h("19:00") },
    { id: "d", start: h("20:00"), end: h("20:30") },
  ]);
  assert.deepStrictEqual(unplaced, []);

  // Dropped on 16:30, half over b and c: both slide after it, in order, and push d
  const cascade = reflowPlan(plan, "a", h("16:30"), gaps).placed;
  assert.deepStrictEqual(cascade.map((p) => [p.id, p.start]), [
    ["a", h("16:30")],
    ["b", h("17:30")],
    ["c", h("18:30")],
    ["d", h("20:00")],
  ]);
}

function testReflowSwapsAndUndoes() {
  const gaps = [{ start: h("08:00"), end: h("22:00") }];
  const plan = [
    { id: "a", start: h("16:00"), end: h("17:00") },
    { id: "b", start: h("17:00"), end: h("18:00") },
  ];
  // b dropped on a's place: a takes b's old place
  assert.deepStrictEqual(reflowPlan(plan, "b", h("16:00"), gaps).placed, [
    { id: "b", start: h("16:00"), end: h("17:00") },
    { id: "a", start: h("17:00"), end: h("18:00") },
  ]);
  // Back where it started: nothing moved
  assert.deepStrictEqual(reflowPlan(plan, "b", h("17:00"), gaps).placed, plan);
  // Anywhere, even outside the gaps (like a time picked by hand)
  assert.strictEqual(reflowPlan(plan, "b", h("06:00"), gaps).placed[0].start, h("06:00"));
}

function testReflowGoesAroundEventsAndOutOfDay() {
  // An event 18:00–19:00 and the window ending at 21:00
  const gaps = [
    { start: h("16:00"), end: h("18:00") },
    { start: h("19:00"), end: h("21:00") },
  ];
  const plan = [
    { id: "a", start: h("16:00"), end: h("16:30") },
    { id: "b", start: h("17:00"), end: h("18:00") },
    { id: "c", start: h("19:00"), end: h("21:00") },
  ];
  const { placed, unplaced } = reflowPlan(plan, "a", h("17:15"), gaps);
  assert.deepStrictEqual(placed.map((p) => [p.id, p.start]), [
    ["a", h("17:15")],
    ["b", h("19:00")],
  ], "b skips the event; c can't fit before the window ends");
  assert.deepStrictEqual(unplaced, ["c"]);
}

// Issue #45: a 6–10 PM gap and four 60-minute tasks. Dragging used to push tasks off
// the end of the day and lose them for good, with free time still left.
function testDraggingNeverLosesTasks() {
  const gaps = [{ start: h("18:00"), end: h("22:00") }];
  const tasks = ["a", "b", "c", "d"].map((id) => ({ id, duration: 60 }));
  const now = h("12:00");
  const drag = (plan: { id: string; start: number; end: number }[], id: string, at: string) =>
    refitPlan(reflowPlan(plan, id, h(at), gaps).placed, tasks, gaps, now);

  let plan = refitPlan([], tasks, gaps, now);
  assert.deepStrictEqual(plan.map((p) => [p.id, p.start]), [
    ["a", h("18:00")], ["b", h("19:00")], ["c", h("20:00")], ["d", h("21:00")],
  ]);
  // No task is left out while a free stretch long enough for it is left
  const noneLeftOutWithRoom = (p: typeof plan) => {
    const busy = [...p].sort((x, y) => x.start - y.start);
    let cursor = h("18:00");
    let longest = 0;
    for (const b of busy) { longest = Math.max(longest, b.start - cursor); cursor = Math.max(cursor, b.end); }
    longest = Math.max(longest, h("22:00") - cursor);
    if (p.length < tasks.length) assert.ok(longest < 60, `a task was left out with ${longest} min free`);
  };
  plan = drag(plan, "d", "18:30");
  noneLeftOutWithRoom(plan); // only 18:00–18:30 is left, so one task can't fit
  plan = drag(plan, "d", "21:00");
  noneLeftOutWithRoom(plan); // was: b dropped with 18:00–19:30 empty

  // Overlap-free, inside the gap
  const sorted = [...plan].sort((x, y) => x.start - y.start);
  sorted.forEach((p, i) => {
    assert.ok(p.start >= h("18:00") && p.end <= h("22:00"));
    if (i) assert.ok(sorted[i - 1].end <= p.start, "slots overlap");
  });

  // A pushed task with no room after it takes free time before it
  const { placed, unplaced } = reflowPlan(
    [{ id: "a", start: h("21:00"), end: h("22:00") }, { id: "b", start: h("19:00"), end: h("20:00") }],
    "b", h("21:00"), gaps
  );
  assert.deepStrictEqual(unplaced, []);
  assert.deepStrictEqual(placed.map((p) => [p.id, p.start]), [["a", h("18:00")], ["b", h("21:00")]]);
}

// Issue #46: the sheet left open past a planned slot moves that task forward instead of
// saving a time in the past; slots still to come stay put; removed tasks drop out
function testRefitMovesPastSlotsForward() {
  const gaps = [{ start: h("14:00"), end: h("22:00") }];
  const tasks = [{ id: "a", duration: 30 }, { id: "b", duration: 30 }];
  const plan = [
    { id: "a", start: h("14:00"), end: h("14:30") },
    { id: "b", start: h("20:00"), end: h("20:30") },
    { id: "gone", start: h("16:00"), end: h("16:30") },
  ];
  const later = refitPlan(plan, tasks, [{ start: h("15:05"), end: h("22:00") }], h("15:02"));
  assert.deepStrictEqual(later.map((p) => [p.id, p.start]), [["a", h("15:05")], ["b", h("20:00")]]);
  assert.deepStrictEqual(refitPlan(plan, tasks, gaps, h("13:00")).map((p) => p.id), ["a", "b"]);
}

function testWallClockConversions() {
  const at = dateAt(MONDAY, h("15:10"));
  assert.strictEqual(at.getHours(), 15);
  assert.strictEqual(at.getMinutes(), 10);
  assert.strictEqual(minutesOnDay(at, MONDAY), h("15:10"));
  assert.strictEqual(minutesOnDay(at, "2024-08-13"), 0, "started the day before");
  assert.strictEqual(minutesOnDay(at, "2024-08-11"), 24 * 60, "starts the day after");
}

// "Fit these in" partway through the day: tasks planned but not got to come back
function testFitCandidatesIncludeMissedSlots() {
  const t = (id: string, startTime: string | null, extra: object = {}) => ({
    id,
    status: "open",
    startTime,
    durationMin: 30,
    dueDate: null,
    createdAt: `2024-01-01T08:00:0${id.length}.000Z`,
    ...extra,
  });
  const now = h("13:00");
  const list = [
    t("upcoming", "14:00"),
    t("running", "12:45"),
    t("endsNow", "12:30"),
    t("missed", "09:00", { createdAt: "2024-01-01T07:00:00.000Z" }),
    t("doneMissed", "08:00", { status: "done" }),
    t("untimed", null),
    t("doneUntimed", null, { status: "done" }),
  ];
  assert.strictEqual(slotMissed(list[3], now), true);
  assert.strictEqual(slotMissed(list[2], now), true, "a slot ending right now is over");
  assert.strictEqual(slotMissed(list[1], now), false, "still going");
  assert.strictEqual(slotMissed(list[4], now), false, "done");
  assert.deepStrictEqual(
    fitCandidates(list, now).map((x) => x.id),
    ["missed", "endsNow", "untimed"],
    "missed and untimed open tasks, in plan order; upcoming, running and done stay"
  );
  // Before anything is over, only the untimed one
  assert.deepStrictEqual(fitCandidates(list, h("08:00")).map((x) => x.id), ["untimed"]);
  // Nothing to fit: every open task has a slot still to come
  assert.deepStrictEqual(fitCandidates([list[0], list[4]], now), []);
}

/** What FitSheet does: plan the candidates into the free time from `now`, around every
 * other task's slot, and apply the plan */
async function fitNow(date: string, now: number) {
  await useAppStore.getState().refreshData();
  const today = useAppStore.getState().todayTasks;
  const candidates = fitCandidates(today, now);
  const busy = today
    .filter((t) => !candidates.some((c) => c.id === t.id))
    .flatMap((t) => taskInterval(t) ?? []);
  const gaps = freeGaps(busy, DEFAULT_SCHEDULE, workBlock(date, DEFAULT_SCHEDULE), now);
  const plan = planTasks(
    candidates.map((t) => ({ id: t.id, duration: t.durationMin ?? 30 })),
    gaps
  );
  await useAppStore.getState().applySlots(
    plan.map((p) => ({
      taskId: p.id,
      startTime: toHHmm(p.start),
      durationMin: p.end - p.start,
    }))
  );
  await settle();
  return { candidates: candidates.map((c) => c.id), plan };
}

async function testFitReschedulesMissedSlots() {
  // Saturday, so no work block; it's 13:00
  setToday(SATURDAY);
  const at = (n: number) => `2024-01-0${n}T08:00:00.000Z`;
  const missed = await insertTask({ title: "Missed", scheduledFor: SATURDAY, startTime: "09:00", durationMin: 60, createdAt: at(1) });
  const endsNow = await insertTask({ title: "Ends now", scheduledFor: SATURDAY, startTime: "12:30", durationMin: 30, createdAt: at(2) });
  const untimed = await insertTask({ title: "Untimed", scheduledFor: SATURDAY, createdAt: at(3) });
  const running = await insertTask({ title: "Running", scheduledFor: SATURDAY, startTime: "12:45", durationMin: 30, createdAt: at(4) });
  const upcoming = await insertTask({ title: "Upcoming", scheduledFor: SATURDAY, startTime: "14:00", durationMin: 60, createdAt: at(5) });
  const done = await insertTask({
    title: "Done",
    scheduledFor: SATURDAY,
    startTime: "08:00",
    durationMin: 30,
    status: "done",
    completedDate: SATURDAY,
    completedAt: "2024-08-17T08:30:00.000Z",
    createdAt: at(6),
  });

  const { candidates } = await fitNow(SATURDAY, h("13:00"));
  assert.deepStrictEqual(candidates, [missed.id, endsNow.id, untimed.id]);

  // Free: 13:15–14:00 (after "Running"), then 15:00 on (after "Upcoming").
  // "Missed" (1h) doesn't fit the 45m gap, so it goes at 15:00; "Ends now" takes 13:15;
  // "Untimed" (30m) no longer fits the 15m left before 14:00, so it follows "Missed".
  const slot = async (id: string) => {
    const t = await getTask(id);
    return [t?.startTime, t?.durationMin];
  };
  assert.deepStrictEqual(await slot(missed.id), ["15:00", 60]);
  assert.deepStrictEqual(await slot(endsNow.id), ["13:15", 30]);
  assert.deepStrictEqual(await slot(untimed.id), ["16:00", 30]);
  // Left alone
  assert.deepStrictEqual(await slot(running.id), ["12:45", 30]);
  assert.deepStrictEqual(await slot(upcoming.id), ["14:00", 60]);
  assert.deepStrictEqual(await slot(done.id), ["08:00", 30]);
  assert.strictEqual((await getTask(done.id))?.status, "done");

  // The rescheduled ones moved their calendar events with them
  const event = fake.slate.get((await getTask(missed.id))!.calendarEventId!);
  assert.ok(event);
  assert.strictEqual(minutesOnDay(event.startDate, SATURDAY), h("15:00"));

  // Fitting again right away finds nothing left to do
  await useAppStore.getState().refreshData();
  assert.deepStrictEqual(fitCandidates(useAppStore.getState().todayTasks, h("13:00")), []);
}

async function testFitWhenNothingFits() {
  // 21:50: no 30 minutes left before the window ends at 22:00
  setToday(SATURDAY);
  const missed = await insertTask({ title: "Missed", scheduledFor: SATURDAY, startTime: "18:00", durationMin: 30 });
  const { candidates, plan } = await fitNow(SATURDAY, h("21:50"));
  assert.deepStrictEqual(candidates, [missed.id], "it's still offered");
  assert.deepStrictEqual(plan, [], "but nothing fits");
  assert.strictEqual((await getTask(missed.id))?.startTime, "18:00", "and it keeps its old slot");
}

async function testScheduleWritesEvent() {
  setToday(MONDAY);
  const task = await insertTask({ title: "Budget", scheduledFor: MONDAY });
  await useAppStore.getState().scheduleTask(task.id, "15:10", 90);
  await settle();

  const saved = await getTask(task.id);
  assert.strictEqual(saved?.startTime, "15:10");
  assert.strictEqual(saved?.durationMin, 90);
  const event = fake.slate.get(saved!.calendarEventId!);
  assert.ok(event, "an event in the Slate calendar");
  assert.strictEqual(event.title, "Budget");
  assert.strictEqual(minutesOnDay(event.startDate, MONDAY), h("15:10"));
  assert.strictEqual(minutesOnDay(event.endDate, MONDAY), h("16:40"));
  assert.deepStrictEqual(alarms.get(event.id), [{ relativeOffset: 0 }], "alert at the start");

  // Rescheduling moves the same event
  await useAppStore.getState().scheduleTask(task.id, "18:00", 90);
  await settle();
  const moved = await getTask(task.id);
  assert.strictEqual(moved?.calendarEventId, saved!.calendarEventId);
  assert.strictEqual(fake.slate.size, 1);
  assert.strictEqual(minutesOnDay(fake.slate.get(moved!.calendarEventId!)!.startDate, MONDAY), h("18:00"));

  // Clearing the time removes it
  await useAppStore.getState().scheduleTask(task.id, null);
  await settle();
  assert.strictEqual(fake.slate.size, 0);
  assert.strictEqual((await getTask(task.id))?.calendarEventId, null);
}

async function testMovingDayClearsSlotAndEvent() {
  setToday(MONDAY);
  const snoozed = await insertTask({ scheduledFor: MONDAY });
  const toSlate = await insertTask({ scheduledFor: MONDAY });
  const edited = await insertTask({ scheduledFor: MONDAY });
  const retitled = await insertTask({ scheduledFor: MONDAY });
  for (const t of [snoozed, toSlate, edited, retitled]) {
    await useAppStore.getState().scheduleTask(t.id, "17:00", 30);
  }
  await settle();
  assert.strictEqual(fake.slate.size, 4);

  await useAppStore.getState().skipTaskForToday(snoozed.id);
  await useAppStore.getState().sendTaskBackToSlate(toSlate.id);
  await useAppStore.getState().updateTask(edited.id, { scheduledFor: "2024-08-14" });
  await useAppStore.getState().updateTask(retitled.id, { title: "New name", scheduledFor: MONDAY });
  await settle();

  for (const t of [snoozed, toSlate, edited]) {
    const saved = await getTask(t.id);
    assert.strictEqual(saved?.startTime, null, "a slot belongs to its day");
    assert.strictEqual(saved?.calendarEventId, null);
  }
  const kept = await getTask(retitled.id);
  assert.strictEqual(kept?.startTime, "17:00", "same day keeps the slot");
  assert.strictEqual(fake.slate.size, 1);
  assert.strictEqual(fake.slate.get(kept!.calendarEventId!)!.title, "New name");
}

async function testDoneTaskEventIsTicked() {
  setToday(MONDAY);
  const task = await insertTask({ title: "Call Mom", scheduledFor: MONDAY });
  await useAppStore.getState().scheduleTask(task.id, "17:00", 30);
  await useAppStore.getState().completeTask(task.id);
  await settle();
  const saved = await getTask(task.id);
  assert.strictEqual(fake.slate.get(saved!.calendarEventId!)!.title, "✓ Call Mom");
  assert.deepStrictEqual(alarms.get(saved!.calendarEventId!), [], "no alert once it's done");

  await useAppStore.getState().undoCompleteTask(task.id);
  await settle();
  assert.strictEqual(fake.slate.get(saved!.calendarEventId!)!.title, "Call Mom");
  assert.deepStrictEqual(alarms.get(saved!.calendarEventId!), [{ relativeOffset: 0 }]);
}

async function testReconcilePullsMovesAndDeletes() {
  setToday(MONDAY);
  const dragged = await insertTask({ scheduledFor: MONDAY });
  const removed = await insertTask({ scheduledFor: MONDAY });
  const tomorrow = await insertTask({ scheduledFor: MONDAY });
  await useAppStore.getState().scheduleTask(dragged.id, "17:00", 30);
  await useAppStore.getState().scheduleTask(removed.id, "18:00", 30);
  await useAppStore.getState().scheduleTask(tomorrow.id, "19:00", 30);
  await settle();

  assert.strictEqual(await reconcile(MONDAY), false, "nothing moved yet");

  // In Calendar: drag one later and longer, delete one, move one to tomorrow
  const ev = async (id: string) => fake.slate.get((await getTask(id))!.calendarEventId!)!;
  const e1 = await ev(dragged.id);
  e1.startDate = dateAt(MONDAY, h("19:30"));
  e1.endDate = dateAt(MONDAY, h("20:15"));
  fake.slate.delete((await getTask(removed.id))!.calendarEventId!);
  const e3 = await ev(tomorrow.id);
  e3.startDate = dateAt("2024-08-13", h("08:00"));
  e3.endDate = dateAt("2024-08-13", h("08:30"));

  assert.strictEqual(await reconcile(MONDAY), true);
  const a = await getTask(dragged.id);
  assert.strictEqual(a?.startTime, "19:30");
  assert.strictEqual(a?.durationMin, 45);
  const b = await getTask(removed.id);
  assert.strictEqual(b?.startTime, null);
  assert.strictEqual(b?.calendarEventId, null);
  assert.strictEqual(b?.scheduledFor, MONDAY, "still today, just without a time");
  const c = await getTask(tomorrow.id);
  assert.strictEqual(c?.scheduledFor, "2024-08-13");
  assert.strictEqual(c?.startTime, "08:00");
}

async function testRolloverDropsSlotAndReconcileRemovesEvent() {
  setToday(MONDAY);
  await storage.setItem("last_processed_date", MONDAY);
  const open = await insertTask({ scheduledFor: MONDAY });
  const done = await insertTask({ scheduledFor: MONDAY });
  await useAppStore.getState().scheduleTask(open.id, "17:00", 30);
  await useAppStore.getState().scheduleTask(done.id, "18:00", 30);
  await useAppStore.getState().completeTask(done.id);
  await settle();

  await processRollover("2024-08-13");
  const carried = await getTask(open.id);
  assert.strictEqual(carried?.scheduledFor, "2024-08-13");
  assert.strictEqual(carried?.startTime, null, "yesterday's time doesn't carry");

  await reconcile("2024-08-13");
  assert.strictEqual((await getTask(open.id))?.calendarEventId, null);
  assert.strictEqual(fake.slate.size, 1, "the finished task's block stays as a record");
}

async function testNoAccessKeepsSlotsInSlate() {
  setToday(MONDAY);
  fake.access = "denied";
  const task = await insertTask({ scheduledFor: MONDAY });
  await useAppStore.getState().scheduleTask(task.id, "17:00", 30);
  await syncTask(task.id);
  assert.strictEqual((await getTask(task.id))?.startTime, "17:00");
  assert.strictEqual(fake.slate.size, 0);
  assert.deepStrictEqual(await loadDayEvents(MONDAY), []);
}

async function testDayEventsExcludeSlateCalendar() {
  setToday(MONDAY);
  const task = await insertTask({ scheduledFor: MONDAY });
  await useAppStore.getState().scheduleTask(task.id, "17:00", 30);
  await settle();
  const base = { allDay: false, calendarId: "home", calendarTitle: "Home", color: "#5B7FA8" };
  fake.others = [
    { ...base, id: "dentist", title: "Dentist", startDate: dateAt(MONDAY, h("16:00")), endDate: dateAt(MONDAY, h("16:45")) },
    { ...base, id: "trip", title: "Trip", allDay: true, startDate: dateAt(MONDAY, 0), endDate: dateAt(MONDAY, 24 * 60) },
    { ...base, id: "late", title: "Late show", startDate: dateAt(MONDAY, h("23:00")), endDate: dateAt("2024-08-13", h("01:00")) },
  ];
  const events = await loadDayEvents(MONDAY);
  assert.deepStrictEqual(
    events.map((e) => [e.title, e.start, e.end]),
    [
      ["Trip", 0, 24 * 60],
      ["Dentist", h("16:00"), h("16:45")],
      ["Late show", h("23:00"), 24 * 60],
    ]
  );
}

// A "Just to see" calendar (someone else's schedule) shows but doesn't block time;
// a hidden one is left out; calendars not listed block time as before
async function testCalendarModes() {
  setToday(SATURDAY);
  const at = (hhmm: string) => dateAt(SATURDAY, h(hhmm));
  const ev = (id: string, calendarId: string, from: string, to: string) => ({
    id, title: id, allDay: false, calendarId, calendarTitle: calendarId, color: "#5B7FA8",
    startDate: at(from), endDate: at(to),
  });
  fake.others = [
    ev("dentist", "home", "10:00", "11:00"),
    ev("class", "erin", "12:00", "15:00"),
    ev("secret", "old", "16:00", "17:00"),
  ];
  const modes = parseCalendarModes(JSON.stringify({ erin: "visible", old: "hidden" }));
  const events = await loadDayEvents(SATURDAY, modes);
  assert.deepStrictEqual(events.map((e) => [e.title, e.busy]), [["dentist", true], ["class", false]]);

  const busy = events.filter((e) => e.busy);
  const gaps = freeGaps(busy, DEFAULT_SCHEDULE, workBlock(SATURDAY, DEFAULT_SCHEDULE));
  assert.deepStrictEqual(gaps, [
    { start: h("08:00"), end: h("10:00") },
    { start: h("11:00"), end: h("22:00") },
  ], "Erin's class time stays free to plan");

  assert.deepStrictEqual(parseCalendarModes(null), {});
  assert.deepStrictEqual(parseCalendarModes("not json"), {});
}
