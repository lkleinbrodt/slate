import { AppState, Platform } from "react-native";
import { create } from "zustand";

import { buildMirrorSnapshot } from "@/lib/logic/mirror";
import { useAppStore } from "@/lib/stores/appStore";
import { useSettingsStore } from "@/lib/stores/settings";
import { useTimeStore } from "@/lib/stores/timeStore";

// Sends Slate's tasks and habits to the MCP server on chewy, over Tailscale, so Claude can
// read them (docs/claude.md). Fire and forget: if chewy is unreachable the next change or
// the next time the app opens tries again.

// Edits come in bursts; one push a few seconds after the last
const DEBOUNCE_MS = 3000;
const TIMEOUT_MS = 15000;

interface MirrorStatus {
  syncing: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
}

export const useMirrorStatus = create<MirrorStatus>(() => ({
  syncing: false,
  lastSyncAt: null,
  lastError: null,
}));

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Push now. Resolves either way; the outcome lands in useMirrorStatus. */
export async function syncMirrorNow(): Promise<void> {
  const { claudeSyncUrl, dayStart } = useSettingsStore.getState();
  if (!claudeSyncUrl) return;
  if (!useAppStore.getState().isInitialized) return;
  useMirrorStatus.setState({ syncing: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const snapshot = await buildMirrorSnapshot({
      today: useTimeStore.getState().getCurrentDate(),
      dayStart,
      timezone: localTimeZone(),
      now: new Date(),
    });
    const res = await fetch(`${claudeSyncUrl.replace(/\/+$/, "")}/snapshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(snapshot),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Server said ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    useMirrorStatus.setState({ syncing: false, lastSyncAt: snapshot.generatedAt, lastError: null });
  } catch (err) {
    const message =
      err instanceof Error && err.name === "AbortError"
        ? "Timed out. Is the phone on Tailscale?"
        : err instanceof Error
        ? err.message
        : String(err);
    useMirrorStatus.setState({ syncing: false, lastError: message });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keep the server's copy current: push after any change to the data, and whenever the
 * app comes to the foreground. Call once after the app store is initialized; returns an
 * unsubscribe function.
 */
export function startMirrorSync(): () => void {
  if (Platform.OS !== "ios") return () => {};

  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void syncMirrorNow(), DEBOUNCE_MS);
  };

  // Every refresh replaces these arrays, so any change to tasks or habits lands here
  const unsubscribeApp = useAppStore.subscribe((state, prev) => {
    if (
      state.todayTasks !== prev.todayTasks ||
      state.slateTasks !== prev.slateTasks ||
      state.activeHabits !== prev.activeHabits ||
      state.todaysHabitCompletions !== prev.todaysHabitCompletions
    ) {
      schedule();
    }
  });
  const unsubscribeSettings = useSettingsStore.subscribe((state, prev) => {
    if (state.claudeSyncUrl !== prev.claudeSyncUrl || state.dayStart !== prev.dayStart) schedule();
  });
  const appState = AppState.addEventListener("change", (next) => {
    if (next === "active") schedule();
  });

  schedule();

  return () => {
    clearTimeout(timer);
    unsubscribeApp();
    unsubscribeSettings();
    appState.remove();
  };
}
