import { ScrollView, StyleSheet, View } from "react-native";
import React, { useCallback } from "react";

import { HabitStreaksSection } from "@/components/history/HabitStreaksSection";
import { HistoryCalendar } from "@/components/history/HistoryCalendar";
import { HistoryHeader } from "@/components/history/HistoryHeader";
import { Screen } from "@/components/ui/Screen";
import { SheetManager } from "react-native-actions-sheet";
import { useFocusEffect } from "expo-router";
import { useHistoryStore } from "@/lib/stores/historyStore";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTabBarSpace } from "@/components/TabBar";

export default function HistoryScreen() {
  const { hasLoaded, loadInitialData } = useHistoryStore();
  const insets = useSafeAreaInsets();
  const bottomSpace = useTabBarSpace();

  // Tabs stay mounted, so reload whenever the tab is shown to pick up changes
  useFocusEffect(
    useCallback(() => {
      loadInitialData();
    }, [loadInitialData])
  );

  const handleDayPress = (date: string) => {
    SheetManager.show("day-details-sheet", { payload: { date } });
  };

  if (!hasLoaded) {
    return <Screen />;
  }

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={{ paddingTop: insets.top, paddingBottom: bottomSpace }}
      >
        <View style={styles.content}>
          <HistoryHeader />
          <HistoryCalendar onDayPress={handleDayPress} />
          <HabitStreaksSection />
        </View>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 16, gap: 24 },
});
