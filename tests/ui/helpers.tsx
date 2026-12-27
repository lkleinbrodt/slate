import { act, render } from "@testing-library/react-native";
import { ActionSheetIOS, Alert } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import { useAppStore } from "@/lib/stores/appStore";
import { useTimeStore } from "@/lib/stores/timeStore";

import { fake } from "../mocks/calendar";
import { resetDatabase } from "../mocks/db-connection";
import { resetStorage } from "../mocks/kv-store";

export const TODAY = "2024-07-03"; // a Wednesday
export const app = () => useAppStore.getState();

/** An empty Slate on TODAY, set up as if the app had just opened */
export async function freshApp() {
  resetDatabase();
  resetStorage();
  fake.reset();
  jest.clearAllMocks();
  jest.useFakeTimers({ now: new Date(`${TODAY}T10:00:00`), doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] });
  useTimeStore.setState({ currentDate: TODAY });
  await app().init();
}

/** Render inside the root view the app has in app/_layout.tsx, which gestures need */
export const show = (screen: React.ReactElement) => render(<GestureHandlerRootView>{screen}</GestureHandlerRootView>);

/** Let taps finish saving, and rows finish closing and settling */
export const settle = (ms = 0) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
    await new Promise((resolve) => setImmediate(resolve));
  });

/** Pick an option by name in the iOS action sheet that a tap is about to open */
export function chooseInMenu(label: string) {
  jest.spyOn(ActionSheetIOS, "showActionSheetWithOptions").mockImplementationOnce((menu, onPick) => {
    const index = menu.options.indexOf(label);
    if (index < 0) throw new Error(`No "${label}" in ${menu.options.join(", ")}`);
    onPick(index);
  });
}

/** Answer the alert that a tap is about to open */
export function answerAlert(label: string) {
  jest.spyOn(Alert, "alert").mockImplementationOnce((_title, _message, buttons) => {
    buttons!.find((b) => b.text === label)!.onPress?.();
  });
}
