// Planning the day around the calendar, and fixing a past day from its sheet
import { fireEvent, screen } from "@testing-library/react-native";
import { SheetManager } from "react-native-actions-sheet";

import { DayDetailsModal } from "@/components/history/DayDetailsModal";
import FitSheet from "@/components/schedule/FitSheet";
import * as repo from "@/lib/logic/repo";
import { dateAt, toMinutes } from "@/lib/logic/schedule";
import { useCalendarStore } from "@/lib/stores/calendarStore";

import { completeHabitOn, insertHabit, insertHabitHistory } from "../helpers";
import { fake } from "../mocks/calendar";
import { app, freshApp, settle, show, TODAY } from "./helpers";

beforeEach(freshApp);
afterEach(() => jest.useRealTimers());

test("Fit these in: around work, a meeting and a task that has its time", async () => {
  jest.setSystemTime(new Date(`${TODAY}T17:50:00`));
  fake.others.push({
    id: "dinner", title: "Dinner", startDate: dateAt(TODAY, 19 * 60), endDate: dateAt(TODAY, 20 * 60),
    allDay: false, calendarId: "home", calendarTitle: "Home", color: "#000",
  });
  await useCalendarStore.getState().refresh();
  const kept = await app().createTask({ title: "Call mom", scheduledFor: TODAY, startTime: "20:00", durationMin: 30 });
  const missed = await app().createTask({ title: "Laundry", scheduledFor: TODAY, startTime: "08:00", durationMin: 45 });
  const untimed = await app().createTask({ title: "Email Sam", scheduledFor: TODAY, durationMin: 30 });
  const tooLong = await app().createTask({ title: "Clean garage", scheduledFor: TODAY, durationMin: 240 });

  await show(<FitSheet sheetId="fit-sheet" />);
  await settle();
  expect(screen.getByText(/Clean garage/)).toBeTruthy(); // named as not fitting
  await fireEvent.press(screen.getByText("Schedule 2"));
  await settle();

  expect(SheetManager.hide).toHaveBeenCalledWith("fit-sheet");
  expect((await repo.getTask(kept.id))!.startTime).toBe("20:00");
  expect((await repo.getTask(tooLong.id))!.startTime).toBeNull();
  const taken = [[19 * 60, 20 * 60], [20 * 60, 20 * 60 + 30]];
  for (const { id } of [missed, untimed]) {
    const task = (await repo.getTask(id))!;
    const start = toMinutes(task.startTime!);
    const end = start + task.durationMin!;
    expect(start).toBeGreaterThanOrEqual(17 * 60 + 50);
    for (const [from, to] of taken) expect(end <= from || start >= to).toBe(true);
    taken.push([start, end]);
    expect(fake.slate.get(task.calendarEventId!)?.title).toBe(task.title); // in Calendar too
  }
});

test("a past day's sheet: check off what was forgotten", async () => {
  const createdAt = "2024-06-01T12:00:00.000Z";
  const read = await insertHabit({ title: "Read", createdAt });
  const soda = await insertHabit({ title: "No soda", kind: "avoid", createdAt });
  await insertHabitHistory(read.id, "2024-07-02", false);
  await insertHabitHistory(soda.id, "2024-07-02", false);
  await completeHabitOn(soda.id, "2024-07-02"); // slipped
  await app().refreshData();

  await show(<DayDetailsModal sheetId="day-details-sheet" payload={{ date: "2024-07-02" }} />);
  await settle();
  expect(screen.getByText("0 of 2")).toBeTruthy();
  await fireEvent.press(screen.getByText("Read"));
  await settle();
  expect(screen.getByText("1 of 2")).toBeTruthy();
  expect(app().habitBaseStreaks[read.id].streak).toBe(1);
  await fireEvent.press(screen.getByText("No soda"));
  await settle();
  expect(screen.getByText("A perfect day")).toBeTruthy();
  expect((await repo.getDaySnapshot("2024-07-02", TODAY)).isPerfectDay).toBe(true);
  expect(await repo.getHabitCompletionsForDate("2024-07-02")).toMatchObject([{ habitId: read.id }]);
});
