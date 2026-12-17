/**
 * Back up and restore everything Slate keeps (issue #9): every table plus
 * `last_processed_date`, which lives in the separate kv-store database.
 *
 * The file is plain JSON. `schemaVersion` is the database's migration version
 * when it was written, so a file from an older Slate still imports (columns it
 * lacks take their defaults) and a file from a newer Slate is refused.
 */
import { db } from "@/lib/db/connection";
import { LATEST_SCHEMA_VERSION } from "@/lib/db/migrations";
import {
  appSettings,
  habitCompletions,
  habitHistory,
  habits,
  taskHistory,
  tasks,
  voiceSessions,
} from "@/lib/db/schema";
import { storage } from "@/lib/logic/rollover";

export const BACKUP_FORMAT = 1;

/** The tables, in an order where nothing refers to a row inserted later */
const TABLES = {
  tasks,
  habits,
  habitCompletions,
  habitHistory,
  taskHistory,
  appSettings,
  voiceSessions,
} as const;
type TableName = keyof typeof TABLES;
const TABLE_NAMES = Object.keys(TABLES) as TableName[];

export interface Backup {
  app: "slate";
  format: number;
  schemaVersion: number;
  exportedAt: string;
  lastProcessedDate: string | null;
  tables: Record<TableName, Record<string, unknown>[]>;
}

export async function buildBackup(now = new Date()): Promise<Backup> {
  const tables = {} as Backup["tables"];
  for (const name of TABLE_NAMES) {
    tables[name] = db.select().from(TABLES[name]).all() as Record<string, unknown>[];
  }
  return {
    app: "slate",
    format: BACKUP_FORMAT,
    schemaVersion: LATEST_SCHEMA_VERSION,
    exportedAt: now.toISOString(),
    lastProcessedDate: await storage.getItem("last_processed_date"),
    tables,
  };
}

/** "slate-backup-2026-12-17.json" */
export const backupFileName = (backup: Backup) =>
  `slate-backup-${backup.exportedAt.slice(0, 10)}.json`;

/** Row counts for the confirmation prompt */
export function summarize(backup: Backup) {
  return {
    tasks: backup.tables.tasks.length,
    habits: backup.tables.habits.length,
    exportedAt: backup.exportedAt,
  };
}

export class BackupError extends Error {}

/** Reads a backup file's text, or throws a BackupError that says what's wrong with it */
export function parseBackup(text: string): Backup {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new BackupError("That file isn't a Slate backup (it isn't valid JSON).");
  }
  const b = data as Partial<Backup> | null;
  if (!b || typeof b !== "object" || b.app !== "slate" || typeof b.tables !== "object" || !b.tables) {
    throw new BackupError("That file isn't a Slate backup.");
  }
  if (b.format !== BACKUP_FORMAT) {
    throw new BackupError(`This backup uses format ${b.format}, which this Slate can't read.`);
  }
  if (typeof b.schemaVersion !== "number" || b.schemaVersion > LATEST_SCHEMA_VERSION) {
    throw new BackupError("This backup was made by a newer version of Slate. Update the app first.");
  }
  for (const name of TABLE_NAMES) {
    const rows = (b.tables as Record<string, unknown>)[name];
    // A table added after this backup was made is simply empty in it
    if (rows === undefined) {
      (b.tables as Record<string, unknown>)[name] = [];
      continue;
    }
    if (!Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object")) {
      throw new BackupError(`The backup's ${name} aren't readable.`);
    }
  }
  return b as Backup;
}

const CHUNK = 50;

/**
 * Replaces everything in the database with the backup, in one transaction: if any row
 * fails, nothing changes. Then sets `last_processed_date` (a separate store, so it comes
 * after the commit). The app has to reload its state afterwards.
 */
export async function restoreBackup(backup: Backup): Promise<void> {
  db.transaction((tx) => {
    for (const name of TABLE_NAMES) tx.delete(TABLES[name]).run();
    for (const name of TABLE_NAMES) {
      const rows = backup.tables[name];
      for (let i = 0; i < rows.length; i += CHUNK) {
        // Rows come straight from the file. A row missing a required column fails
        // its NOT NULL constraint, which rolls the whole restore back
        tx.insert(TABLES[name])
          .values(rows.slice(i, i + CHUNK) as never)
          .run();
      }
    }
  });
  if (backup.lastProcessedDate) {
    await storage.setItem("last_processed_date", backup.lastProcessedDate);
  } else {
    await storage.removeItem("last_processed_date");
  }
}
