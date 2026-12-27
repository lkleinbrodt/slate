# Slate

Personal local-first iOS to-do + habit app (Expo SDK 58, expo-router, drizzle over
expo-sqlite). No backend and no env vars; the one secret is an OpenRouter key in the phone's
Keychain (voice). Read `README.md` (concepts, shipping) and `docs/architecture.md` (layout,
day/rollover logic, migrations) before changing logic.

**Voice** (plan the day by talking to a character through Threepio, the voice service on
chewy at `~/Projects/threepio`): `docs/voice.md` has the plan, what's built, and a handoff
for the next step. Code is under `lib/voice/`.

**Claude connector** (Claude reads Slate through an MCP server on chewy, `server/`):
`docs/claude.md`. The phone pushes a snapshot; the snapshot shape lives in
`lib/logic/mirror.ts` and `server/slate_mcp/views.py`, so change both together.

**Verification**: `npm test` covers logic (`tests/`) and what the screens show and save
(`tests/ui/`, React Native Testing Library on the real stores and schema). Neither sees looks,
gestures or animation: for UI-heavy changes, offer a simulator
walkthrough (skill `simulator-check`, project-local).

## Commands (chewy)

```bash
npm ci
npm test               # everything below, in-memory better-sqlite3 (no device needed)
npm run test:logic -- rollover   # logic only; the word picks the files to run
npm run test:ui        # component tests (jest); the first run takes ~30 s to compile
(cd server && uv run pytest)     # MCP server, against tests/fixtures (what the phone sends)
npx tsc --noEmit && npm run lint
npm run update -- "what changed"   # OTA to channel `production`
```

## Git

`main` is protected on GitHub: every change goes through a PR. Branch from a freshly
fetched `origin/main`, open a PR, and merge with a merge commit (not squash) when Landon
says so. Then `git fetch && git merge --ff-only origin/main` locally.

## Shipping

- **JS/TS-only change → OTA**, from chewy: `npm run update -- "msg"`. The script refuses to
  run off `main` or with a dirty tree (the update bundles the working tree). Phone gets it
  on relaunch, or Settings → Developer → Check for updates. Publishing is outward-facing:
  ask before running it unless Landon asked for the ship. The script skips EAS's project
  fingerprint (`@expo/fingerprint` 0.15 crashes on the light/dark/tinted icon); that's fine,
  `runtimeVersion` decides which builds get an update.
- **Native change** (native module, icon/splash, app.json native config) → bump `version`
  in `app.json` (runtimeVersion policy is `appVersion`, so OTAs only reach builds of the
  same version) and rebuild on the Mac **airlandon**. Builds, Xcode and Apple credentials
  can't be done here; hand Landon the command. See user skill `expo-eas-linux`.
- **Xcode 27 needs Expo SDK 58+** (upgraded 2026-12-23, version 1.2.0): older SDKs build but
  quit at launch. `react-native-worklets` is pinned to the version SDK 58 expects; a newer one
  breaks the build.
- **A simulator build pushes to the real Claude mirror** (`lib/services/mirror.ts`) as soon as
  it opens, replacing the phone's snapshot. Block or change the sync URL before opening one.
- Never edit a shipped migration in `lib/db/migrations.ts`; append a new one.
