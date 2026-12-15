import { Alert, Linking, Pressable, StyleSheet, View } from "react-native";
import React from "react";
import dayjs from "dayjs";

import { syncMirrorNow, useMirrorStatus } from "@/lib/services/mirror";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Icon } from "@/components/ui/Icon";
import { Radius } from "@/constants/theme";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { ThemedText } from "@/components/themed-text";
import { useSettingsStore } from "@/lib/stores/settings";
import { useTheme } from "@/hooks/use-theme";

/** Where Slate sends its tasks and habits so Claude can read them, and how that's going
 * (docs/claude.md). */
export function ClaudeSettings() {
  const { colors } = useTheme();
  const url = useSettingsStore((s) => s.claudeSyncUrl);
  const updateUrl = useSettingsStore((s) => s.updateClaudeSyncUrl);
  const { syncing, lastSyncAt, lastError } = useMirrorStatus();

  const editUrl = () =>
    Alert.prompt(
      "Claude sync address",
      "The Slate server on chewy. Your phone reaches it over Tailscale. Leave it empty to stop syncing.",
      async (value) => {
        const next = value.trim().replace(/\/+$/, "");
        if (next && !/^https?:\/\/\S+$/.test(next)) {
          Alert.alert("That's not an address", "It should start with https://");
          return;
        }
        await updateUrl(next);
      },
      "plain-text",
      url,
      "url"
    );

  const status = !url
    ? { text: "Off", tone: colors.textSecondary }
    : lastError
    ? { text: lastError, tone: colors.error }
    : lastSyncAt
    ? { text: `Synced at ${dayjs(lastSyncAt).format("h:mm a")}`, tone: colors.habit }
    : { text: "Not synced yet", tone: colors.textSecondary };

  return (
    <View style={styles.wrap}>
      <SectionHeader title="Claude" />
      <Card padded={false} clip>
        <Pressable onPress={editUrl} style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
          <View style={[styles.rowIcon, { backgroundColor: colors.primarySoft }]}>
            <Icon name="sparkle" size={20} color="primary" weight="duotone" duotoneOpacity={0.35} />
          </View>
          <View style={styles.flex}>
            <ThemedText type="bodySemiBold">Sync to Claude</ThemedText>
            <ThemedText type="caption" tone="textSecondary" numberOfLines={1}>
              {url || "Off"}
            </ThemedText>
          </View>
          <Icon name="pencil" size={18} color="textTertiary" />
        </Pressable>

        {!!url && (
          <>
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <Pressable
              onPress={() => void Linking.openURL(`${url}/setup`)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              <View style={[styles.rowIcon, { backgroundColor: colors.surfaceSunken }]}>
                <Icon name="link" size={20} color="textSecondary" weight="duotone" />
              </View>
              <View style={styles.flex}>
                <ThemedText type="bodySemiBold">Connect Claude</ThemedText>
                <ThemedText type="caption" tone="textSecondary">
                  The address and key to add Slate as a connector
                </ThemedText>
              </View>
            </Pressable>
          </>
        )}

        <View style={[styles.testBox, { backgroundColor: colors.surfaceSunken }]}>
          <ThemedText type="callout" style={{ color: status.tone }}>
            {status.text}
          </ThemedText>
          {!!url && (
            <Button
              title="Sync now"
              icon="link"
              variant="secondary"
              size="md"
              loading={syncing}
              onPress={() => void syncMirrorNow()}
            />
          )}
        </View>
      </Card>
    </View>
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
  testBox: { padding: 16, gap: 12, alignItems: "flex-start" },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 68 },
});
