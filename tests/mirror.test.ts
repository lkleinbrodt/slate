import assert from "assert";

import { buildMirrorSnapshot, MIRROR_SNAPSHOT_VERSION } from "@/lib/logic/mirror";
import { resetDatabase } from "./mocks/db-connection";
import { completeHabitOn, insertHabit, insertHabitHistory, insertTask } from "./helpers";

const TODAY = "2024-08-10";

export async function run() {
  await testTasks();
  await testHabits();
}

const build = () =>
  buildMirrorSnapshot({
    today: TODAY,
    dayStart: "04:00",
    timezone: "America/Los_Angeles",
    now: new Date("2024-08-10T16:00:00.000Z"),
  });

async function testTasks() {
  resetDatabase();
  const blocker = await insertTask({ title: "Get the forms", scheduledFor: TODAY });
  await insertTask({
    title: "File taxes",
    dueDate: "2024-08-15",
    dependsOnTaskId: blocker.id,
    repeatRule: "weeks:1",
  });
  await insertTask({ title: "Done lately", status: "done", completedDate: "2024-08-01" });
  await insertTask({ title: "Done long ago", status: "done", completedDate: "2024-06-01" });
  await insertTask({ title: "Archived", status: "archived" });

  const s = await build();
  assert.strictEqual(s.version, MIRROR_SNAPSHOT_VERSION);
  assert.strictEqual(s.today, TODAY);
  assert.strictEqual(s.timezone, "America/Los_Angeles");
  assert.strictEqual(s.generatedAt, "2024-08-10T16:00:00.000Z");
  assert.deepStrictEqual(
    s.tasks.map((t) => t.title).sort(),
    ["Done lately", "File taxes", "Get the forms"],
    "open tasks plus the last 30 days of done ones; nothing archived"
  );
  const taxes = s.tasks.find((t) => t.title === "File taxes")!;
  assert.strictEqual(taxes.waitingOn, "Get the forms");
  assert.strictEqual(taxes.doDate, null);
  assert.strictEqual(taxes.dueDate, "2024-08-15");
  assert.ok(taxes.repeat, "repeat rule is described in words");
  assert.strictEqual(s.tasks.find((t) => t.title === "Get the forms")!.doDate, TODAY);
  assert.strictEqual(s.tasks.find((t) => t.title === "Done lately")!.status, "done");
  console.log("  ✓ mirror: tasks");
}

async function testHabits() {
  resetDatabase();
  const meditate = await insertHabit({ title: "Meditate" });
  const sugar = await insertHabit({ title: "No sugar", kind: "avoid" });
  await insertHabitHistory(meditate.id, "2024-08-08", true);
  await insertHabitHistory(meditate.id, "2024-08-09", true);
  await insertHabitHistory(sugar.id, "2024-07-01", true); // outside the window
  await completeHabitOn(meditate.id, TODAY);

  const s = await build();
  const m = s.habits.find((h) => h.title === "Meditate")!;
  assert.strictEqual(m.dueToday, true);
  assert.strictEqual(m.metToday, true);
  assert.strictEqual(m.streak, 3);
  assert.deepStrictEqual(m.recent, [
    { date: "2024-08-08", due: true, met: true },
    { date: "2024-08-09", due: true, met: true },
  ]);
  const n = s.habits.find((h) => h.title === "No sugar")!;
  assert.strictEqual(n.kind, "avoid");
  assert.strictEqual(n.metToday, true, "an avoid habit not tapped is a win");
  assert.deepStrictEqual(n.recent, [], "only the last two weeks");
  console.log("  ✓ mirror: habits");
}
