// The push to the MCP server on chewy: what gets sent (a fixture the server's tests read
// too, server/tests/test_phone_contract.py), when, and what a failure does.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { buildMirrorSnapshot } from "@/lib/logic/mirror";
import * as repo from "@/lib/logic/repo";
import { processRollover } from "@/lib/logic/rollover";
import { startMirrorSync, syncMirrorNow, useMirrorStatus } from "@/lib/services/mirror";
import { useAppStore } from "@/lib/stores/appStore";
import { useSettingsStore } from "@/lib/stores/settings";
import { useTimeStore } from "@/lib/stores/timeStore";

import { completeHabitOn, insertHabit, insertTask } from "./helpers";
import { resetDatabase } from "./mocks/db-connection";
import { resetStorage } from "./mocks/kv-store";

const FIXTURE = path.resolve(__dirname, "fixtures/mirror-snapshot.json");

export async function run() {
  await testSnapshotMatchesTheSharedFixture();
  await testPushes();
  await testBurstOfEditsIsOnePush();
}

async function testSnapshotMatchesTheSharedFixture() {
  resetDatabase();
  resetStorage();
  const createdAt = "2024-07-01T15:00:00.000Z";
  await processRollover("2024-07-01"); // a Monday
  await insertHabit({ id: "read", title: "Read", createdAt });
  await insertHabit({ id: "soda", title: "No soda", kind: "avoid", createdAt });
  await insertHabit({ id: "gym", title: "Gym", days: "1,3,5", createdAt });
  await completeHabitOn("read", "2024-07-01");
  await completeHabitOn("gym", "2024-07-01");
  await completeHabitOn("read", "2024-07-02");
  await completeHabitOn("soda", "2024-07-02"); // slipped
  await insertTask({ id: "mom", title: "Call mom", scheduledFor: "2024-07-02" });
  await insertTask({ id: "taxes", title: "File taxes", dueDate: "2024-07-08", dependsOnTaskId: "mom" });
  await insertTask({ id: "paint", title: "Paint café 🎨", notes: "north wall" });
  await insertTask({ id: "water", title: "Water plants", scheduledFor: "2024-07-03", dueDate: "2024-07-03", repeatRule: "every:2" });
  await insertTask({ id: "gone", title: "Deleted", status: "archived" });
  await processRollover("2024-07-03");
  await insertTask({ id: "dentist", title: "Dentist", scheduledFor: "2024-07-03", startTime: "15:00", durationMin: 45 });
  await repo.completeTask("water", "2024-07-03");

  const snapshot = await buildMirrorSnapshot({
    today: "2024-07-03",
    dayStart: "04:00",
    timezone: "America/Los_Angeles",
    now: new Date("2024-07-03T18:30:00.000Z"),
  });
  const ids = new Set(["mom", "taxes", "paint", "water", "dentist"]);
  for (const t of snapshot.tasks) if (!ids.has(t.id)) t.id = "spawned";
  const json = JSON.stringify(snapshot, null, 2) + "\n";
  if (process.env.UPDATE_FIXTURES) fs.writeFileSync(FIXTURE, json);
  assert.equal(
    json,
    fs.readFileSync(FIXTURE, "utf8"),
    "The snapshot changed shape. Update server/slate_mcp/views.py to match, then run: " +
      "UPDATE_FIXTURES=1 npm run test:logic -- mirrorSync, and the server's tests"
  );
}

/** A stand-in for the server that records pushes and answers what it's told to */
async function withServer(fn: (server: { url: string; pushes: { path: string; body: any }[]; status: number }) => Promise<void>) {
  const state = { url: "", pushes: [] as { path: string; body: any }[], status: 200 };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      state.pushes.push({ path: `${req.method} ${req.url}`, body: JSON.parse(body) });
      res.statusCode = state.status;
      res.end(JSON.stringify({ error: "unsupported snapshot version 1" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await fn(state);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    useSettingsStore.setState({ claudeSyncUrl: "" });
  }
}

async function freshApp() {
  resetDatabase();
  resetStorage();
  useTimeStore.setState({ currentDate: "2024-07-03" });
  useMirrorStatus.setState({ syncing: false, lastSyncAt: null, lastError: null });
  await useAppStore.getState().init();
}

async function testPushes() {
  await freshApp();
  await withServer(async (server) => {
    // Turned off (no URL): nothing is sent, nothing is reported as failed
    useSettingsStore.setState({ claudeSyncUrl: "" });
    await syncMirrorNow();
    assert.equal(server.pushes.length, 0);

    useSettingsStore.setState({ claudeSyncUrl: `${server.url}/` }); // typed with a slash
    await useAppStore.getState().createTask({ title: "Pack 🎒", scheduledFor: "2024-07-03" });
    await syncMirrorNow();
    assert.equal(server.pushes[0].path, "POST /snapshot");
    assert.equal(server.pushes[0].body.today, "2024-07-03");
    assert.deepEqual(server.pushes[0].body.tasks.map((t: any) => t.title), ["Pack 🎒"]);
    const { lastSyncAt, lastError } = useMirrorStatus.getState();
    assert.ok(lastSyncAt);
    assert.equal(lastError, null);

    // Refused: Settings can say why, and still shows the last push that worked
    server.status = 400;
    await syncMirrorNow();
    assert.match(useMirrorStatus.getState().lastError!, /400.*unsupported snapshot version/);
    assert.equal(useMirrorStatus.getState().lastSyncAt, lastSyncAt);
    assert.equal(useMirrorStatus.getState().syncing, false);
  });

  // chewy unreachable, then back
  useSettingsStore.setState({ claudeSyncUrl: "http://127.0.0.1:1" });
  await syncMirrorNow();
  assert.ok(useMirrorStatus.getState().lastError);
  assert.equal(useMirrorStatus.getState().syncing, false);
  await withServer(async (server) => {
    useSettingsStore.setState({ claudeSyncUrl: server.url });
    await syncMirrorNow();
    assert.equal(useMirrorStatus.getState().lastError, null);
  });
}

// Checking off a morning's worth of things sends one push, with all of it
async function testBurstOfEditsIsOnePush() {
  await freshApp();
  await withServer(async (server) => {
    useSettingsStore.setState({ claudeSyncUrl: server.url });
    const stop = startMirrorSync();
    try {
      await useAppStore.getState().createHabit({ title: "Read" });
      for (const title of ["a", "b", "c"]) {
        await useAppStore.getState().createTask({ title });
        await new Promise((r) => setTimeout(r, 30)); // tapped one after the other
      }
      useAppStore.getState().toggleHabit(useAppStore.getState().activeHabits[0].id);
      const deadline = Date.now() + 8000;
      while (!server.pushes.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(server.pushes.length, 1);
      assert.equal(server.pushes[0].body.tasks.length, 3);
      assert.equal(server.pushes[0].body.habits[0].metToday, true);
    } finally {
      stop();
    }
  });
}
