// The add/edit sheet: what's typed and tapped is what's saved
import { fireEvent, render, screen } from "@testing-library/react-native";
import { SheetManager } from "react-native-actions-sheet";

import AddEditModal from "@/components/AddEditModal";
import * as repo from "@/lib/logic/repo";

import { answerAlert, app, chooseInMenu, freshApp, settle, TODAY } from "./helpers";

beforeEach(freshApp);
afterEach(() => jest.useRealTimers());

type Payload = NonNullable<React.ComponentProps<typeof AddEditModal>["payload"]>;
async function open(payload: Payload) {
  await render(<AddEditModal sheetId="add-edit-modal" payload={payload} />);
  await settle();
}
const type = (text: string) => fireEvent.changeText(screen.getByPlaceholderText("What needs doing?"), text);

test("adding several in a row: each lands once and the form starts over", async () => {
  await open({ mode: "add" });
  await type("  Paint fence ");
  await fireEvent.changeText(screen.getByPlaceholderText("Add a note"), "north side");
  // Return and the button at once, as a hurried thumb does
  await fireEvent(screen.getByPlaceholderText("What needs doing?"), "submitEditing");
  await fireEvent.press(screen.getByText("Add task"));
  await settle();
  expect(screen.getByText('Added "Paint fence" to the Slate')).toBeTruthy();
  expect(screen.getByPlaceholderText("What needs doing?").props.value).toBe("");
  expect(screen.getByPlaceholderText("Add a note").props.value).toBe("");

  await fireEvent.press(screen.getByText("Add task")); // nothing typed
  await type("   ");
  await fireEvent.press(screen.getByText("Add task"));
  await settle();
  await type("Buy paint");
  await fireEvent.press(screen.getByText("Add task"));
  await settle();
  const saved = await repo.listAllTasks();
  expect(saved.map((t) => [t.title, t.notes])).toEqual([["Paint fence", "north side"], ["Buy paint", null]]);
});

test("adding a task for today without a time", async () => {
  await open({ mode: "add" });
  await type("Buy milk");
  await fireEvent.press(screen.getByText("Today"));
  await settle();
  await fireEvent.press(screen.getByText("No time"));
  await fireEvent.press(screen.getByText("Add task"));
  await settle();
  expect(screen.getByText('Added "Buy milk" to Today')).toBeTruthy();
  expect(app().todayTasks[0]).toMatchObject({ scheduledFor: TODAY, startTime: null });
});

test("a task on certain weekdays starts on the first of them", async () => {
  await open({ mode: "add" });
  await type("Take out bins");
  chooseInMenu("Certain weekdays…");
  await fireEvent.press(screen.getByText("Repeat"));
  // It starts with today's weekday (Wednesday); swap it for Monday and Thursday
  await fireEvent.press(screen.getByLabelText("Every Wed")); // the only one: must stay on
  expect(screen.getByLabelText("Every Wed")).toBeSelected();
  await fireEvent.press(screen.getByLabelText("Every Mon"));
  await fireEvent.press(screen.getByLabelText("Every Thu"));
  await fireEvent.press(screen.getByLabelText("Every Wed"));
  await fireEvent.press(screen.getByText("Add task"));
  await settle();
  expect((await repo.listAllTasks())[0]).toMatchObject({
    repeatRule: "weekdays:1,4", scheduledFor: "2024-07-04", dueDate: "2024-07-04",
  });
});

test("editing: starts from what's saved, and clearing a field clears it", async () => {
  const task = await app().createTask({ title: "File taxes", notes: "ask Sam", dueDate: "2024-07-20" });
  await open({ mode: "edit", type: "task", itemId: task.id });
  expect(screen.getByDisplayValue("File taxes")).toBeTruthy();
  await fireEvent.changeText(screen.getByDisplayValue("ask Sam"), "");
  await fireEvent.press(screen.getByLabelText(/^Clear Due/));
  await fireEvent.press(screen.getByText("Save changes"));
  await settle();
  expect(await repo.getTask(task.id)).toMatchObject({ title: "File taxes", notes: null, dueDate: null, scheduledFor: null });
  expect(SheetManager.hide).toHaveBeenCalledWith("add-edit-modal");
});

test("fixing a typo in a timed task leaves its time alone", async () => {
  const task = await app().createTask({ title: "Dentits", scheduledFor: TODAY, startTime: "15:15", durationMin: 45 });
  await open({ mode: "edit", type: "task", itemId: task.id });
  await type("Dentist");
  await fireEvent.press(screen.getByText("Save changes"));
  await settle();
  expect(await repo.getTask(task.id)).toMatchObject({ title: "Dentist", startTime: "15:15", durationMin: 45, scheduledFor: TODAY });
});

test("a habit to avoid, weekdays only", async () => {
  await open({ mode: "add", type: "habit" });
  await fireEvent.press(screen.getByText("Avoid it"));
  await fireEvent.changeText(screen.getByPlaceholderText("What will you stay away from?"), "No soda");
  await fireEvent.press(screen.getByLabelText("Every Sun"));
  await fireEvent.press(screen.getByLabelText("Every Sat"));
  await fireEvent.press(screen.getByText("Add habit"));
  await settle();
  expect(app().activeHabits[0]).toMatchObject({ title: "No soda", kind: "avoid", days: "1,2,3,4,5" });
});

test("deleting asks first", async () => {
  const task = await app().createTask({ title: "Old idea" });
  await open({ mode: "edit", type: "task", itemId: task.id });
  answerAlert("Cancel");
  await fireEvent.press(screen.getByText("Delete task"));
  await settle();
  expect(app().slateTasks).toHaveLength(1);
  answerAlert("Delete");
  await fireEvent.press(screen.getByText("Delete task"));
  await settle();
  expect(app().slateTasks).toHaveLength(0);
});
