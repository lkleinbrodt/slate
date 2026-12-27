import { Alert, DevSettings, Pressable, Share, StyleSheet, View } from "react-native";
import React, { useState } from "react";
import { File, Paths } from "expo-file-system";
import * as Updates from "expo-updates";
import dayjs from "dayjs";

import {
  BackupError,
  backupFileName,
  buildBackup,
  parseBackup,
  restoreBackup,
  summarize,
} from "@/lib/logic/backup";
import { Card } from "@/components/ui/Card";
import { resyncAfterRestore } from "@/lib/services/calendarSync";
import { useTimeStore } from "@/lib/stores/timeStore";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Radius } from "@/constants/theme";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { ThemedText } from "@/components/themed-text";
import { useTheme } from "@/hooks/use-theme";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Export everything to a JSON file and import one back (issue #9). Everything else in
 * Slate lives only in the phone's database, so this is the backup.
 */
export function DataSettings() {
  const { colors } = useTheme();
  const [busy, setBusy] = useState<"export" | "import" | null>(null);

  const exportData = async () => {
    setBusy("export");
    try {
      const backup = await buildBackup();
      const file = new File(Paths.cache, backupFileName(backup));
      file.create({ overwrite: true });
      file.writeSync(JSON.stringify(backup));
      // The share sheet has Save to Files, AirDrop, Mail and so on
      await Share.share({ url: file.uri, title: backupFileName(backup) });
    } catch (e) {
      Alert.alert("Couldn't export", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const importData = async () => {
    let picked: Awaited<ReturnType<typeof File.pickFileAsync>>;
    try {
      picked = await File.pickFileAsync(undefined, "application/json");
    } catch {
      return; // cancelled
    }
    const file = Array.isArray(picked) ? picked[0] : picked;
    if (!file) return;

    setBusy("import");
    try {
      const backup = parseBackup(await file.text());
      const { tasks, habits, exportedAt } = summarize(backup);
      Alert.alert(
        "Replace everything?",
        `This backup is from ${dayjs(exportedAt).format("MMM D, YYYY [at] h:mm a")}, with ${plural(
          tasks,
          "task"
        )} and ${plural(habits, "habit")}.\n\nEverything in Slate now is replaced by it. Export first if you might want it back.`,
        [
          { text: "Cancel", style: "cancel", onPress: () => setBusy(null) },
          {
            text: "Replace",
            style: "destructive",
            onPress: async () => {
              try {
                await restoreBackup(backup);
              } catch (e) {
                setBusy(null);
                Alert.alert("Couldn't import", `Nothing was changed.\n\n${e instanceof Error ? e.message : e}`);
                return;
              }
              // The backup's calendar event ids may point at nothing on this phone;
              // write the upcoming slots out again before reconcile reads them as deleted
              await resyncAfterRestore(useTimeStore.getState().getCurrentDate()).catch((e) =>
                console.warn("Calendar resync after import failed:", e)
              );
              // Every store, the widget, notifications and the calendar start over from
              // the restored data
              Alert.alert("Imported", "Slate will restart now.", [
                {
                  text: "OK",
                  onPress: () => {
                    if (__DEV__) DevSettings.reload();
                    else Updates.reloadAsync().catch(() => setBusy(null));
                  },
                },
              ]);
            },
          },
        ]
      );
    } catch (e) {
      setBusy(null);
      Alert.alert(
        "Couldn't import",
        e instanceof BackupError ? e.message : `${e instanceof Error ? e.message : e}`
      );
    }
  };

  return (
    <View style={styles.wrap}>
      <SectionHeader title="Your data" />
      <Card padded={false} clip>
        <Row
          icon="export"
          title="Export"
          description="Save everything to a file: tasks, habits and history"
          busy={busy === "export"}
          disabled={!!busy}
          onPress={exportData}
          tint={colors.primary}
          tintSoft={colors.primarySoft}
        />
        <View style={[styles.divider, { backgroundColor: colors.border }]} />
        <Row
          icon="download"
          title="Import"
          description="Replace everything with a backup file"
          busy={busy === "import"}
          disabled={!!busy}
          onPress={importData}
          tint={colors.textSecondary}
          tintSoft={colors.surfaceSunken}
        />
      </Card>
    </View>
  );
}

function Row({
  icon,
  title,
  description,
  busy,
  disabled,
  onPress,
  tint,
  tintSoft,
}: {
  icon: IconName;
  title: string;
  description: string;
  busy: boolean;
  disabled: boolean;
  onPress: () => void;
  tint: string;
  tintSoft: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      style={({ pressed }) => [styles.row, (pressed || busy) && styles.pressed]}
    >
      <View style={[styles.rowIcon, { backgroundColor: tintSoft }]}>
        <Icon name={icon} size={20} color={tint} weight="duotone" duotoneOpacity={0.35} />
      </View>
      <View style={styles.flex}>
        <ThemedText type="bodySemiBold">{busy ? `${title}ing…` : title}</ThemedText>
        <ThemedText type="caption" tone="textSecondary">
          {description}
        </ThemedText>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingVertical: 14,
    paddingHorizontal: 16,
  },
  pressed: { opacity: 0.6 },
  rowIcon: {
    width: 38,
    height: 38,
    borderRadius: Radius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  flex: { flex: 1, gap: 2 },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 68 },
});
