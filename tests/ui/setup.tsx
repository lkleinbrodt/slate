/* Stand-ins for the native and gesture pieces a screen needs to render in Node */

jest.mock("react-native-reanimated", () => {
  const mock = require("react-native-reanimated/mock");
  // The library's mock leaves this one out
  return Object.assign(mock, { useFrameCallback: () => ({ setActive: () => {}, isActive: false }) });
});
jest.mock("react-native-safe-area-context", () => require("react-native-safe-area-context/jest/mock").default);
jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn(async () => {}),
  notificationAsync: jest.fn(async () => {}),
  selectionAsync: jest.fn(async () => {}),
  ImpactFeedbackStyle: {},
  NotificationFeedbackType: {},
}));
jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), push: jest.fn(), setParams: jest.fn() }),
  useLocalSearchParams: () => ({}),
}));
// Sheets render their content in place; showing one is recorded so a test can open it
jest.mock("react-native-actions-sheet", () => {
  const { ScrollView, View } = require("react-native");
  return {
    __esModule: true,
    default: ({ children }: { children: unknown }) => require("react").createElement(View, null, children),
    ScrollView,
    SheetManager: { show: jest.fn(), hide: jest.fn() },
  };
});

// Gesture callbacks aren't compiled to worklets here, which gesture-handler warns about on
// every render. Drop that one message (and the app's rollover log lines), nothing else.
const { error } = console;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes("callbacks in the gesture are worklets")) error(...args);
};
console.log = () => {};
