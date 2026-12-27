// Today and the Slate as you use them: what a tap changes on screen and in the database
import { act, fireEvent, screen } from "@testing-library/react-native";
import { SheetManager } from "react-native-actions-sheet";

import SlateScreen from "@/app/(tabs)/slate";
import TodayScreen from "@/app/(tabs)/today";
import * as repo from "@/lib/logic/repo";
import { processRollover } from "@/lib/logic/rollover";
import { useTimeStore } from "@/lib/stores/timeStore";

import { app, chooseInMenu, freshApp, settle, show, TODAY } from "./helpers";

beforeEach(freshApp);
afterEach(() => jest.useRealTimers());

test("a day from open to all done", async () => {
  await app().createHabit({ title: "Read" });
  await app().createHabit({ title: "No soda", kind: "avoid" });
  await app().createTask({ title: "Buy milk", scheduledFor: TODAY });
  await show(<TodayScreen />);
  await settle();
  expect(screen.getByText("Wednesday")).toBeTruthy();
  expect(screen.getByText(/1 task to go/)).toBeTruthy();
  expect(screen.getByText("1 of 2")).toBeTruthy(); // the habit to avoid starts kept
  expect(screen.queryByText("A perfect day")).toBeNull();

  await fireEvent.press(screen.getByLabelText("Complete Buy milk"));
  await settle(1000);
  expect(screen.getByLabelText("Complete Buy milk")).toBeChecked();
  expect(screen.getByText(/Just habits left/)).toBeTruthy();

  await fireEvent.press(screen.getByLabelText("Read"));
  await settle(1000);
  expect(screen.getByText("A perfect day")).toBeTruthy();
  expect(screen.getByText(/All done for today/)).toBeTruthy();

  // Owning up to a slip takes the perfect day back
  await fireEvent.press(screen.getByLabelText("No soda"));
  await settle(1000);
  expect(screen.getByText("Slipped today")).toBeTruthy();
  expect(screen.queryByText("A perfect day")).toBeNull();

  // It was all saved, not just drawn
  const saved = await repo.getDaySnapshot(TODAY, TODAY);
  expect(saved.tasks.map((t) => t.isCompleted)).toEqual([true]);
  expect(saved.habits.map((h) => [h.habit.title, h.isCompleted])).toEqual([["Read", true], ["No soda", false]]);
});

test("unticking a task ticked by mistake", async () => {
  await app().createTask({ title: "Buy milk", scheduledFor: TODAY });
  await show(<TodayScreen />);
  await settle();
  await fireEvent.press(screen.getByLabelText("Complete Buy milk"));
  await settle(1000);
  await fireEvent.press(screen.getByLabelText("Complete Buy milk"));
  await settle(1000);
  expect(screen.getByLabelText("Complete Buy milk")).not.toBeChecked();
  expect((await repo.listTodayTasks(TODAY))[0]).toMatchObject({ status: "open", completedDate: null });
});

test("a new day while Today is on screen", async () => {
  await processRollover(TODAY);
  await app().createHabit({ title: "Read" });
  await app().createTask({ title: "Buy milk", scheduledFor: TODAY });
  await app().createTask({ title: "Call mom", scheduledFor: TODAY });
  await show(<TodayScreen />);
  await settle();
  await fireEvent.press(screen.getByLabelText("Complete Buy milk"));
  await fireEvent.press(screen.getByLabelText("Read"));
  await settle(1000);

  jest.setSystemTime(new Date("2024-07-04T07:00:00"));
  await act(() => useTimeStore.getState().checkAndUpdateIfNeeded());
  await settle();
  expect(screen.getByText("Thursday")).toBeTruthy();
  expect(screen.queryByText("Buy milk")).toBeNull();
  expect(screen.getByText("Call mom")).toBeTruthy();
  expect(screen.getByLabelText("Read")).not.toBeChecked();
  expect(screen.getByText("1 day")).toBeTruthy(); // the streak so far
});

test("a task whose time went by says so; snoozing moves it to tomorrow without the time", async () => {
  const task = await app().createTask({ title: "Dentist forms", scheduledFor: TODAY, startTime: "08:00", durationMin: 30 });
  await show(<TodayScreen />);
  await settle();
  expect(screen.getByText(/^Missed/)).toBeTruthy(); // it's 10:00
  chooseInMenu("Snooze until tomorrow");
  await fireEvent.press(screen.getByLabelText("More actions"));
  await settle(1000);
  expect(screen.getByText("A clear day")).toBeTruthy();
  expect(await repo.getTask(task.id)).toMatchObject({ scheduledFor: "2024-07-04", startTime: null });
});

test("a habit not due today is a bonus: offered, but not counted", async () => {
  await app().createHabit({ title: "Read" });
  await app().createHabit({ title: "Gym", days: "1,5" }); // Mon, Fri
  await app().createHabit({ title: "No soda", kind: "avoid", days: "6" });
  await show(<TodayScreen />);
  await settle();
  expect(screen.getByText("0 of 1")).toBeTruthy();
  expect(screen.queryByText("No soda")).toBeNull();
  await fireEvent.press(screen.getByLabelText("Gym, not due today"));
  await settle(1000);
  expect(screen.getByLabelText("Gym, not due today")).toBeChecked();
  expect(screen.getByText("0 of 1")).toBeTruthy();
  await fireEvent.press(screen.getByLabelText("Read"));
  await settle(1000);
  expect(screen.getByText("A perfect day")).toBeTruthy();
});

test("the Slate: pull a task into Today, keep repeating ones apart until their day", async () => {
  const someday = await app().createTask({ title: "Paint fence" });
  await app().createTask({ title: "Water plants", repeatRule: "every:3", scheduledFor: "2024-07-05" });
  await show(<SlateScreen />);
  await settle();
  expect(screen.getByText("1 open task")).toBeTruthy();
  expect(screen.queryByText("Water plants")).toBeNull();
  await fireEvent.press(screen.getByLabelText("Recurring tasks, 1"));
  expect(screen.getByText("Water plants")).toBeTruthy();
  expect(screen.getByText("Every 3 days")).toBeTruthy();

  await fireEvent.press(screen.getByLabelText("Do it today"));
  await settle(1000);
  expect(app().todayTasks.map((t) => t.id)).toEqual([someday.id]);
  expect(screen.getByLabelText("Snooze until tomorrow")).toBeTruthy();

  // Tapping a task opens it to edit
  await fireEvent.press(screen.getByText("Paint fence"));
  expect(SheetManager.show).toHaveBeenCalledWith("add-edit-modal", {
    payload: { mode: "edit", type: "task", itemId: someday.id },
  });
});
