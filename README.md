# Slate

A personal, local-first iOS to-do + habit app (Expo / React Native, SQLite on device).

## Concepts

- **Slate** – every pending task. Tasks can have a **do date** (the day you plan to
  work on it) and/or a **due date** (the deadline). Both are optional.
- **Today** – tasks whose do date is today, plus anything completed today. Each morning
  you pick tasks from the Slate, which sets their do date to today.
- **Rollover** – when a new day starts (default 4:00 AM, so late nights count as the
  previous day):
  - unfinished Today tasks carry over to the new day
  - open tasks that are due or overdue are pulled into Today
  - yesterday is written to history
- From Today you can **snooze** a task to tomorrow or **send it back to the Slate**.
- **Time slots** – a task for today can get a start time and a length. Adding one to
  Today puts it in the next free time; "Fit these in" places all the rest, on a timeline
  where you can hold and drag a task to move it (the others get pushed out of its way). Slate plans
  only inside your plannable hours (8 AM–10 PM), never in the weekday work block (9–3;
  tap it on Today to take the day off), and around your calendar's events. Slots show up
  as events in a "Slate" calendar, with an alert when it's time to start; moving or
  deleting one in Calendar updates the task. Each of your calendars can be Busy (blocks
  time), Just to see (shown dashed, Slate plans over it) or Hidden, in Settings → Schedule.
- **Habits** – things you keep doing, every day or on set days (gym Mon/Wed/Fri). They
  appear in Today on the days they're due; on other days you can still log one as a
  bonus day. Streaks forgive one missed due day but not two in a row, and a bonus day
  can make up a miss. A **Perfect Day** is one where every habit due that day was
  completed. A habit is either one to **do** (tap it when done) or one to **avoid**
  ("no carbs"): that counts as kept each day unless you tap it to say you slipped.
- **History** – calendar of past days (habits/tasks completed, perfect days) and streaks.
- **Widget** – Home Screen (medium) and Lock Screen (ring, rectangle, inline) widget
  showing what's left today. Display only; tapping it opens the app, and its "+"
  opens the add sheet. A "New Task" control (iOS 18: Control Center, Lock Screen
  corners, Action Button) does the same.
- **Notifications** – morning "plan your day", habit reminders during a configurable
  window (only while habits are incomplete), and an evening review.

## Development

```bash
npm install
npm start          # Expo dev server
npm test           # logic tests against an in-memory SQLite DB
npm run lint
npx tsc --noEmit
npm run update -- "what changed"   # publish an OTA update (EAS, iOS; from main, clean tree)
```

## Shipping

Slate is only for personal installs, so there is one update channel: `production`.
Every build listens to it (EAS builds via `eas.json`, local builds via
`updates.requestHeaders` in `app.json`), and `npm run update` publishes to it.

- **JS-only changes**: `npm run update -- "..."`, then Settings → Developer →
  Check for updates (or relaunch the app twice).
- **Native changes** (new native module, icon, splash, app config): bump `version`
  in `app.json` and install a new build. The runtime version follows `version`,
  so updates only reach builds made from the same version.

Settings → Developer shows the version, runtime, channel and which update is running.

See [docs/architecture.md](docs/architecture.md) for how the code is organized and how
the day logic works.
