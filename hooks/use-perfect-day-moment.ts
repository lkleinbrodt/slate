import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";

import { getSetting, setSetting } from "@/lib/logic/repo";
import { PERFECT_DAY_CELEBRATED_KEY, isPerfectDayMoment } from "@/lib/logic/perfectDay";

/** How long the burst stays mounted; its animation is shorter */
const BURST_MS = 1400;

/**
 * Watches today's habits and plays the Perfect Day moment when the last one is checked
 * off (lib/logic/perfectDay.ts): a success haptic, and `burst` turns into a fresh number
 * for about a second for the card's burst to play. Null otherwise.
 */
export function usePerfectDayMoment(date: string, isPerfect: boolean, done: number) {
  const [burst, setBurst] = useState<number | null>(null);
  const prev = useRef({ date, isPerfect, done });
  // undefined until read from settings; nothing plays before then
  const celebratedFor = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    getSetting(PERFECT_DAY_CELEBRATED_KEY)
      .then((v) => {
        celebratedFor.current = v;
      })
      .catch(() => {
        celebratedFor.current = null;
      });
  }, []);

  useEffect(() => {
    const from = prev.current;
    const next = { date, isPerfect, done };
    prev.current = next;
    if (celebratedFor.current === undefined) return;
    if (!isPerfectDayMoment(from, next, celebratedFor.current)) return;

    celebratedFor.current = date;
    setSetting(PERFECT_DAY_CELEBRATED_KEY, date).catch(() => {});
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    setBurst(Date.now());
  }, [date, isPerfect, done]);

  useEffect(() => {
    if (burst === null) return;
    const t = setTimeout(() => setBurst(null), BURST_MS);
    return () => clearTimeout(t);
  }, [burst]);

  return burst;
}
