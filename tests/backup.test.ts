import assert from "assert";

import { db } from "@/lib/db/connection";
import { LATEST_SCHEMA_VERSION } from "@/lib/db/migrations";
import { appSettings, habitCompletions, habits, tasks, voiceSessions } from "@/lib/db/schema";
import {
  BackupError,
  backupFileName,
  buildBackup,
  parseBackup,
  restoreBackup,
  summarize,
} from "@/lib/logic/backup";
import { storage } from "@/lib/logic/rollover";
import { resetDatabase } from "./mocks/db-connection";
import { resetStorage } from "./mocks/kv-store";
import { insertHabit, insertTask } from "./helpers";
import { fake } from "./mocks/calendar";
import { reconcile, resyncAfterRestore } from "@/lib/services/calendarSync";

export async function run() {
  await testRoundTrip();
  await testRestoreReplacesEverything();
  await testBadRowRollsBack();
  testRejectsWhatIsNotABackup();
  await testOlderBackupImports();
  await testRestoreOnAnotherPhoneKeepsSlots();
}

async function seed() {
  resetDatabase();
  resetStorage();
  await insertTask({ id: "t1", title: "Call dentist", status: "done", completedDate: "2024-08-12" });
  await insertTask({ id: "t2", title: "Taxes", durationMin: 90, startTime: "17:00" });
  await insertHabit({ id: "h1", title: "Walk Poppy", kind: "avoid", days: "1,3,5", isActive: false });
  await db.insert(habitCompletions).values({
    id: "c1", habitId: "h1", date: "2024-08-12", completedAt: "2024-08-12T18:00:00.000Z",
  });
  await db.insert(appSettings).values({ key: "day_start", value: "04:00" });
  await db.insert(voiceSessions).values({
    id: "v1", mode: "plan_day", date: "2024-08-12", startedAt: "2024-08-12T08:00:00.000Z",
    updatedAt: "2024-08-12T08:05:00.000Z", status: "applied", snapshot: { tasks: 2 }, transcript: [{ who: "me" }],
  });
  await storage.setItem("last_processed_date", "2024-08-11");
}

// Export, wipe, import: everything comes back exactly, including booleans, JSON columns
// and the separate last_processed_date
async function testRoundTrip() {
  await seed();
  const before = await buildBackup(new Date("2024-08-12T20:00:00Z"));
  assert.strictEqual(before.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.strictEqual(backupFileName(before), "slate-backup-2024-08-12.json");
  assert.deepStrictEqual(summarize(before), { tasks: 2, habits: 1, exportedAt: "2024-08-12T20:00:00.000Z" });

  const text = JSON.stringify(before);
  resetDatabase();
  resetStorage();
  await restoreBackup(parseBackup(text));

  const after = await buildBackup(new Date("2024-08-12T20:00:00Z"));
  assert.deepStrictEqual(after, before);
  const habit = db.select().from(habits).all()[0];
  assert.strictEqual(habit.isActive, false);
  assert.strictEqual(habit.kind, "avoid");
  assert.deepStrictEqual(db.select().from(voiceSessions).all()[0].snapshot, { tasks: 2 });
  assert.strictEqual(await storage.getItem("last_processed_date"), "2024-08-11");
}

// Rows added since the export are gone after the import
async function testRestoreReplacesEverything() {
  await seed();
  const backup = await buildBackup();
  await insertTask({ id: "t3", title: "Added later" });
  await restoreBackup(backup);
  assert.deepStrictEqual(db.select().from(tasks).all().map((t) => t.id).sort(), ["t1", "t2"]);
}

// A broken row (missing a required column) changes nothing
async function testBadRowRollsBack() {
  await seed();
  const backup = await buildBackup();
  backup.tables.tasks.push({ id: "bad" }); // no title, createdAt, updatedAt
  backup.lastProcessedDate = "2030-01-01";
  await assert.rejects(() => restoreBackup(backup));
  assert.deepStrictEqual(db.select().from(tasks).all().map((t) => t.id).sort(), ["t1", "t2"]);
  assert.strictEqual(db.select().from(voiceSessions).all().length, 1);
  assert.strictEqual(await storage.getItem("last_processed_date"), "2024-08-11");
}

function testRejectsWhatIsNotABackup() {
  const bad = (text: string, pattern: RegExp) =>
    assert.throws(() => parseBackup(text), (e: unknown) => e instanceof BackupError && pattern.test(e.message));
  bad("not json", /valid JSON/);
  bad(JSON.stringify({ hello: 1 }), /isn't a Slate backup/);
  bad(JSON.stringify({ app: "slate", format: 2, schemaVersion: 1, tables: {} }), /format 2/);
  bad(
    JSON.stringify({ app: "slate", format: 1, schemaVersion: LATEST_SCHEMA_VERSION + 1, tables: {} }),
    /newer version/
  );
  bad(JSON.stringify({ app: "slate", format: 1, schemaVersion: 1, tables: { tasks: "x" } }), /tasks/);
}

// A backup from an older Slate: columns added since take their defaults, tables added
// since are empty
async function testOlderBackupImports() {
  resetDatabase();
  resetStorage();
  const old = {
    app: "slate",
    format: 1,
    schemaVersion: 2,
    exportedAt: "2024-01-01T00:00:00.000Z",
    lastProcessedDate: null,
    tables: {
      tasks: [{ id: "o1", title: "Old task", createdAt: "x", updatedAt: "x", status: "open" }],
      habits: [{ id: "oh", title: "Old habit", isActive: true, createdAt: "x", updatedAt: "x" }],
      habitCompletions: [],
      habitHistory: [{ id: "hh", date: "2024-01-01", habitId: "oh", completed: true }],
      taskHistory: [],
      appSettings: [],
    },
  };
  await restoreBackup(parseBackup(JSON.stringify(old)));
  const habit = db.select().from(habits).all()[0];
  assert.strictEqual(habit.kind, "build");
  assert.strictEqual(habit.days, null);
  assert.strictEqual(db.select().from(tasks).all()[0].repeatRule, null);
  assert.strictEqual(await storage.getItem("last_processed_date"), null);
}

// Restored on another phone: the backup's event ids point at nothing there. Without the
// resync, the first reconcile read that as "deleted in Calendar" and took the time away.
async function testRestoreOnAnotherPhoneKeepsSlots() {
  resetDatabase();
  resetStorage();
  fake.reset();
  const today = "2024-08-12";
  await insertTask({ id: "slot", title: "Dentist", scheduledFor: today, startTime: "16:00", durationMin: 45, calendarEventId: "old-phone-1" });
  await insertTask({ id: "later", title: "Taxes", scheduledFor: "2024-08-14", startTime: "09:30", calendarEventId: "old-phone-2" });
  await insertTask({ id: "past", title: "Old", scheduledFor: "2024-08-01", startTime: "10:00", calendarEventId: "old-phone-3" });
  const backup = await buildBackup();

  resetDatabase();
  await restoreBackup(backup); // the new phone's calendar is empty
  await resyncAfterRestore(today);
  await reconcile(today);

  const byId = Object.fromEntries(db.select().from(tasks).all().map((t) => [t.id, t]));
  assert.strictEqual(byId.slot.startTime, "16:00", "today's slot survives");
  assert.strictEqual(byId.later.startTime, "09:30", "a later slot survives");
  for (const id of ["slot", "later"]) {
    assert.ok(fake.slate.has(byId[id].calendarEventId!), `${id} has a real event again`);
  }
  assert.strictEqual(fake.slate.get(byId.slot.calendarEventId!)!.title, "Dentist");
  assert.strictEqual(fake.slate.size, 2, "past days are left alone");
}
