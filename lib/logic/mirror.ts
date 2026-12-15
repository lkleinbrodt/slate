import * as repo from "@/lib/logic/repo";

import { addDays } from "@/lib/logic/dates";
import { calculateBaseStreaks, displayStreak } from "@/lib/logic/streaks";
import { habitDaysLabel, isDueOn } from "@/lib/logic/habitDays";
import { metHabitIds } from "@/lib/logic/habits";
import { parseRule, ruleLabel } from "@/lib/logic/repeat";

// What Slate sends to the MCP server on chewy so Claude can read it (docs/claude.md).
// The server (server/slate_mcp/views.py) reads this shape; keep the two in step and bump
// the version on a breaking change.
export const MIRROR_SNAPSHOT_VERSION = 1;

// How far back finished tasks and habit days go
export const MIRROR_DONE_DAYS = 30;
export const MIRROR_HABIT_DAYS = 14;

export interface MirrorTask {
  id: string;
  title: string;
  notes: string | null;
  status: "open" | "done";
  // The day it's planned for (scheduled_for); null = on the Slate (backlog)
  doDate: string | null;
  startTime: string | null;
  durationMin: number | null;
  dueDate: string | null;
  // "Every week on Monday", or null
  repeat: string | null;
  // Title of the open task this one waits on, or null
  waitingOn: string | null;
  completedDate: string | null;
}

export interface MirrorHabit {
  id: string;
  title: string;
  notes: string | null;
  kind: "build" | "avoid";
  days: string;
  dueToday: boolean;
  // A win today so far (done, or for "avoid", not slipped)
  metToday: boolean;
  streak: number;
  // Days before today, oldest first
  recent: { date: string; due: boolean; met: boolean }[];
}

export interface MirrorSnapshot {
  version: typeof MIRROR_SNAPSHOT_VERSION;
  generatedAt: string;
  // IANA zone, so the server can tell what day it is for Landon
  timezone: string;
  dayStart: string;
  // Slate's logical day when this was made
  today: string;
  tasks: MirrorTask[];
  habits: MirrorHabit[];
}

export async function buildMirrorSnapshot(input: {
  today: string;
  dayStart: string;
  timezone: string;
  now: Date;
}): Promise<MirrorSnapshot> {
  const { today } = input;
  const [open, done, activeHabits, completions, history] = await Promise.all([
    repo.listAllTasks(),
    repo.listTasksCompletedSince(addDays(today, -MIRROR_DONE_DAYS)),
    repo.listActiveHabits(),
    repo.getHabitCompletionsForDate(today),
    repo.listHabitHistory(addDays(today, -MIRROR_HABIT_DAYS), addDays(today, -1)),
  ]);
  const baseStreaks = await calculateBaseStreaks(
    activeHabits.map((h) => h.id),
    today
  );

  const openTitles = new Map(open.map((t) => [t.id, t.title]));
  const toTask = (t: repo.Task): MirrorTask => {
    const rule = parseRule(t.repeatRule);
    return {
      id: t.id,
      title: t.title,
      notes: t.notes,
      status: t.status === "done" ? "done" : "open",
      doDate: t.scheduledFor,
      startTime: t.startTime,
      durationMin: t.durationMin,
      dueDate: t.dueDate,
      repeat: rule ? ruleLabel(rule) : null,
      waitingOn: (t.dependsOnTaskId && openTitles.get(t.dependsOnTaskId)) || null,
      completedDate: t.completedDate,
    };
  };

  const met = metHabitIds(
    activeHabits,
    completions.map((c) => c.habitId)
  );
  const historyByHabit = new Map<string, MirrorHabit["recent"]>();
  for (const row of [...history].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!historyByHabit.has(row.habitId)) historyByHabit.set(row.habitId, []);
    historyByHabit.get(row.habitId)!.push({ date: row.date, due: row.due, met: row.completed });
  }

  return {
    version: MIRROR_SNAPSHOT_VERSION,
    generatedAt: input.now.toISOString(),
    timezone: input.timezone,
    dayStart: input.dayStart,
    today,
    tasks: [...open, ...done].map(toTask),
    habits: activeHabits.map((h) => {
      const dueToday = isDueOn(h, today);
      return {
        id: h.id,
        title: h.title,
        notes: h.notes,
        kind: h.kind,
        days: habitDaysLabel(h.days),
        dueToday,
        metToday: met.has(h.id),
        streak: displayStreak(baseStreaks[h.id], dueToday, met.has(h.id)),
        recent: historyByHabit.get(h.id) ?? [],
      };
    }),
  };
}
