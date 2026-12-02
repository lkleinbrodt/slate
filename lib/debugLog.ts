import { AppState } from "react-native";
import Storage from "expo-sqlite/kv-store";

// A debug log kept on the phone, so a failure seen away from a computer can be shared
// afterwards (Settings → Developer → Share logs). It keeps every console.log/warn/error and
// anything noted with debugLog.note(), newest last, up to MAX_ENTRIES, and survives a
// restart. No task text or transcripts go in here: log what happened, not what was said.

const STORAGE_KEY = "debug_log";
const MAX_ENTRIES = 600;
const MAX_LINE = 2000;
const SAVE_DELAY_MS = 2000;

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  at: string;
  level: LogLevel;
  text: string;
}

let entries: LogEntry[] = [];
let loaded = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function format(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

function add(level: LogLevel, args: unknown[]) {
  let text = args.map(format).join(" ");
  if (text.length > MAX_LINE) text = `${text.slice(0, MAX_LINE)}…`;
  entries.push({ at: new Date().toISOString(), level, text });
  if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
  scheduleSave();
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void save();
  }, SAVE_DELAY_MS);
}

async function save() {
  // Before the first load, saving would overwrite the earlier sessions' lines
  if (!loaded) return;
  try {
    await Storage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Nowhere to report it: logging the failure would only schedule another save
  }
}

async function load() {
  try {
    const saved = JSON.parse((await Storage.getItem(STORAGE_KEY)) ?? "[]") as LogEntry[];
    // Lines from earlier launches come first
    entries = [...saved, ...entries].slice(-MAX_ENTRIES);
  } catch {
    // A corrupt log isn't worth keeping
  }
  loaded = true;
  await save();
}

export const debugLog = {
  /** Something worth knowing when debugging later. */
  note: (...args: unknown[]) => add("info", args),
  warn: (...args: unknown[]) => add("warn", args),
  error: (...args: unknown[]) => add("error", args),

  entries: (): readonly LogEntry[] => entries,

  /** The log as plain text, oldest first, for the share sheet. */
  text(header: string[] = []): string {
    const lines = entries.map((e) => `${e.at} ${e.level.toUpperCase().padEnd(5)} ${e.text}`);
    return [...header, `${entries.length} log lines`, "", ...lines].join("\n");
  },

  async clear() {
    entries = [];
    await save();
  },
};

let installed = false;

/** Once, at launch: copy console output into the log, load earlier lines, and save on the
 * way to the background (iOS may kill Slate there without warning). */
export function installDebugLog() {
  if (installed) return;
  installed = true;
  for (const [method, level] of [
    ["log", "info"],
    ["info", "info"],
    ["warn", "warn"],
    ["error", "error"],
  ] as const) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      add(level, args);
      original(...args);
    };
  }
  AppState.addEventListener("change", (state) => {
    add("info", [`[app] ${state}`]);
    if (state !== "active") {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = null;
      void save();
    }
  });
  void load();
}

/** For tests. */
export function resetDebugLog() {
  entries = [];
  loaded = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}
