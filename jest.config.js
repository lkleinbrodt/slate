// Component tests (tests/ui): the real screens on the real stores and SQLite schema, with
// the same stand-ins for native pieces as the logic tests (scripts/run-tests.js).
// They render in Node, so they check what's on screen and what a tap does, not looks,
// gestures or animation; those still need the simulator.
const path = require("node:path");

process.env.TZ = process.env.TZ || "America/Los_Angeles";

// The app has no babel.config.js (Metro falls back to babel-preset-expo), so name it here
const expoPreset = require.resolve("babel-preset-expo", { paths: [require.resolve("expo/package.json")] });

// npm nests expo-modules-core inside expo; other Expo packages import it from the top level
const modulesCore = path.dirname(
  require.resolve("expo-modules-core/package.json", { paths: [path.dirname(require.resolve("expo/package.json"))] })
);

module.exports = {
  preset: "jest-expo/ios",
  // Picks the reanimated and worklets files that run without the native modules
  resolver: "react-native-reanimated/jest/resolver.js",
  transform: {
    "\\.[jt]sx?$": [
      "babel-jest",
      { presets: [expoPreset], caller: { name: "metro", bundler: "metro", platform: "ios" } },
    ],
    // Assets, as the preset does it
    "^.+\\.(bmp|gif|jpg|jpeg|png|psd|svg|webp|ttf|otf|xcassets)$": require.resolve(
      "jest-expo/src/preset/assetFileTransformer.js"
    ),
  },
  testMatch: ["<rootDir>/tests/ui/**/*.test.tsx"],
  setupFiles: [
    "<rootDir>/node_modules/react-native-gesture-handler/jestSetup.js",
    "<rootDir>/tests/ui/setup.tsx",
  ],
  moduleNameMapper: {
    // gesture-handler's hookup to the UI thread; its web version does nothing
    "/installUIRuntimeBindings$":
      "<rootDir>/node_modules/react-native-gesture-handler/src/handlers/gestures/installUIRuntimeBindings.web.ts",
    "^expo-modules-core$": modulesCore,
    "^expo-modules-core/(.*)$": `${modulesCore}/$1`,
    // Its package.json "exports" hides these paths; Metro reads them from disk anyway
    "^phosphor-react-native/lib/(.*)$": "<rootDir>/node_modules/phosphor-react-native/lib/$1",
    "^expo-sqlite/kv-store$": "<rootDir>/tests/mocks/kv-store.ts",
    "^expo-crypto$": "<rootDir>/tests/mocks/expo-crypto.ts",
    "^@/lib/db/connection$": "<rootDir>/tests/mocks/db-connection.ts",
    "^@/lib/services/notifications$": "<rootDir>/tests/mocks/notifications.ts",
    "^@/lib/services/calendar$": "<rootDir>/tests/mocks/calendar.ts",
    "^@/lib/voice/call$": "<rootDir>/tests/mocks/voice-call.ts",
    "^@/lib/voice/secrets$": "<rootDir>/tests/mocks/voice-secrets.ts",
    "^@/assets/(.*)$": "<rootDir>/tests/ui/asset.ts",
    "^@/(.*)$": "<rootDir>/$1",
  },
};
