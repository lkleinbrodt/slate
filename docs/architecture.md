# Architecture

Single-user iOS app. No backend: all data lives in SQLite on the device.

## Stack

Expo SDK 54 (expo-router tabs), React Native 0.81, zustand, drizzle-orm over
expo-sqlite, dayjs, react-native-reanimated, expo-notifications. OTA updates via
EAS (`runtimeVersion` policy `appVersion`).

## Layout

```
app/                 screens: (tabs)/today, slate, history, settings; index redirects to Today; _layout boots the app
components/          UI; ui/ (design-system primitives), planner/ (Today + Slate sections), history/,
                     schedule/ (time slot options, the "set a time" and "Fit these in" sheets)
constants/theme.ts   design tokens: colors (light/dark), type, spacing, radii, shadows, motion
sheets.tsx           action-sheet registry: add/edit, date picker, dependency picker, day details
lib/db/              schema.ts (drizzle), migrations.ts, connection.ts
lib/logic/           repo.ts (all queries), rollover.ts, streaks.ts, dates.ts, schedule.ts (time slots, pure)
lib/stores/          appStore (tasks/habits), timeStore (current day), settings, historyStore,
                     calendarStore (calendar access, today's events)
lib/services/        notifications.ts, widget.ts (writes the widget snapshot),
                     calendar.ts (expo-calendar), calendarSync.ts (slots <-> the "Slate" calendar)
targets/widget/      iOS widget extension (SwiftUI), via @bacons/apple-targets
tests/               logic tests; scripts/run-tests.js is a tiny TS runner with module mocks
```

## Design

The look comes from the app icon: a sandstone tile with a sunrise pressed into it.
Light mode is warm sand, dark mode is slate at dusk. One bold accent (sunrise,
`primary`) marks actions and tasks; sage (`habit`) marks habits; amber (`streak`)
marks streaks. Headings are Fraunces, everything else DM Sans. Screens sit on a
faint paper grain (`components/ui/Screen`).

- Read colors with `useTheme()` and text styles via `<ThemedText type=... tone=...>`;
  avoid hard-coded colors so both themes keep working.
- Icons are Phosphor, registered one by one in `components/ui/Icon.tsx` (importing
  the package index would bundle all ~1,500).
- Empty-state art (`components/ui/Illustration.tsx`) is simple placeholder SVG.
- In dev builds, Settings → Developer → "Load demo data" fills the database
  (`lib/dev/seed.ts`), replacing all tasks, habits and history.

## Data model

| Table | Purpose |
|---|---|
| `tasks` | `status` open/done/archived (delete = archive). `scheduled_for` = do date, `due_date`, `completed_at` (UTC timestamp), `completed_date` (logical day, see below), `depends_on_task_id` (informational link only), `start_time` (HH:mm on the do date) / `duration_min` / `calendar_event_id` (time slots, below) |
| `habits` | `is_active` (delete = deactivate), `kind` build/avoid (below); `days`: weekdays it's due (`1,3,5`), null = every day |
| `habit_completions` | one row per habit per day tapped (done, or for an avoid habit, slipped); the live state for today |
| `habit_history` / `task_history` | per-day record written by rollover; what History reads for past days. `habit_history.due` = it was due that day (false = a bonus day) |
| `app_settings` | key/value settings |

`last_processed_date` (the last day rollover finalized) lives in `expo-sqlite/kv-store`.

**Repeating tasks**: `tasks.repeat_rule`, a string parsed by `lib/logic/repeat.ts`:
`every:N` (N days after the day it was *done*, so an extra rest day shifts the rhythm),
`weeks:N` (every N weeks from the day it was *meant for*, so the weekday stays put and a
turn missed entirely is skipped), `weekdays:2,4` (fixed days of the week, 0 = Sunday) or `monthday:30` (clamped to the last
day of short months). Set from the Repeat chip in the add/edit sheet. Completing one
(`repo.completeTask`) spawns the next instance with `scheduled_for` and `due_date` set to
the next occurrence and records it in `next_task_id`; undo deletes that spawn. Fixed-day
rules look past the later of the completion day and the instance's due date. If an
instance isn't done on its day, rollover carries it forward and its older due date shows
it as "Overdue"; the next one is only created once it's done, so misses never pile up.
Deleting an open instance ends the series. The Slate tab's collapsed "Recurring tasks"
section (`components/planner/RecurringSection.tsx`) lists each series by its one open
instance; tap one to edit the rule or delete it.

**Habits to avoid**: `habits.kind = 'avoid'` (e.g. "no carbs") flips what a tap means:
the day is a win unless it's tapped. `lib/logic/habits.ts` (`habitMet`, `metHabitIds`)
turns taps into wins, and everything that counts habits goes through it (Today, Perfect
Day, rollover, widget, reminders, voice, fixing a past day). `habit_history.completed`
and streaks mean "a win" for both kinds, so they need no special case. Switching a
habit's kind clears today's tap, since it would now mean the opposite.

### Migrations

`lib/db/migrations.ts` is an ordered list tracked with `PRAGMA user_version`; each runs
in a transaction with its version bump. Never edit a shipped migration: append a new
one. Tests run the same migrations against better-sqlite3.

## Day logic

- **Logical day**: `getToday(dayStart)`. Before the day start (04:00, not user-editable)
  it is still the previous day. All day-keyed columns store this `YYYY-MM-DD` value.
  Never derive a day from a UTC timestamp.
- **timeStore** owns `currentDate`. On launch it runs rollover; while running it
  re-checks on foreground and every minute, and on a change it runs rollover and then
  refreshes the app store.
- **Rollover** (`processRollover`) walks each unprocessed day up to today. For each day,
  in a single synchronous transaction, it:
  1. writes habit history (active habits that existed and were due that day, plus any
     completed; a completed one that wasn't due is a bonus day, `due = 0`)
  2. writes task history (planned tasks, plus unplanned tasks completed that day)
  3. carries unfinished tasks to the next day
  4. on the final day only, pulls in open tasks due on or before it

  Runs are serialized, and re-running a day is harmless.
  If the day goes *backwards* (flying west across the day start, clock set back), open
  tasks already carried to the later day come back to today (slots cleared) and
  `last_processed_date` resets to today, so the next forward run finalizes it.
- **Today list** = open tasks with `scheduled_for <= today` + done tasks whose do date
  or `completed_date` is today. Ordered like the Slate: due soonest first (so overdue on
  top), undated last, then oldest (`repo.listTodayTasks`, `planOrder` in the section).
- **Due dates**: tasks due on or before today join Today at rollover and on
  create/edit. Moving one out of Today sticks until the next morning.
- **Past do dates** are clamped to today on create/edit; rollover never revisits past days.
- **Habits on set days** (`lib/logic/habitDays.ts`): a habit is due on its `days`. On
  other days Today lists it under "Not due today", where it can still be done as a
  bonus day (a "do it" habit only: a habit to avoid simply isn't shown or recorded on a
  day it isn't due). Only habits due that day count toward the Habits count, the header ring,
  Perfect Day, the widget, reminders and voice planning. A habit's `days` only shape
  days from then on: history keeps its own `due`.
- **Streaks** (`lib/logic/streaks.ts`) walk `habit_history` forward to yesterday, then
  fold today in (today isn't in history until it rolls over). A due day done or a bonus
  day adds 1. A missed due day adds nothing and stays pending until the next due day; a
  bonus day before then makes it up. One unmade miss is forgiven, two in a row (due days
  only) end the streak ("never miss twice"). When the forgiven miss is used up, a due
  habit's tile says "Don't miss today"; a habit not due today with a pending miss says
  "Make up a missed day".
- **Fixing a past day**: tapping a habit in History's day sheet (or "Yesterday" on
  Today's Habits header) flips it with `repo.setPastHabitDone`, which updates that
  day's `habit_history` row and keeps `habit_completions` in step; streaks and Perfect
  Days follow. Habits that weren't due that day show under the due ones and can be
  logged as a bonus day (a new `due = 0` row; undoing it deletes the row). Tasks in that
  sheet stay read-only.

## Time slots and the calendar

A task for today can have a slot: `start_time` on its do date plus `duration_min` (null
= 30). A slot belongs to its day, so anything that moves the do date clears it: snooze,
back to the Slate, editing the date, and rollover (carry-over and the due pull-in).

- **Suggestions** (`lib/logic/schedule.ts`, pure): free gaps are the plannable window
  (default 08:00–22:00) minus the work block, calendar events, other tasks' slots and
  the time already past, rounded to 5 minutes. The work block is 09:00–15:00 on weekdays
  unless today is marked off (`schedule_work_day_off`, set by tapping the block on
  Today). Landon's work calendar can't be read (Outlook, locked to 365), so the block
  stands in for it. These rules only limit suggestions: "Pick a time…" can go anywhere.
- **Adding a task for today** offers "How long" and "When today" (next free slot by
  default, one in a later gap, pick a time, or no time). "Set a time" in a task's menu
  opens the same choices. "Fit these in" places every open task without a slot, and
  every open one whose slot is already over (planned but missed: `fitCandidates`), overdue
  and due first then oldest, each in the earliest gap that fits, for review on a timeline
  (`components/schedule/PlanTimeline.tsx`). Done tasks and slots still to come stay put;
  the button shows whenever there's something to place. Hold a task and drag it to move it (quarter
  hours, anywhere up to midnight; the timeline scrolls at its edges and grows as you go).
  The others are pushed out of its way as you drag (`reflowPlan`): any that now overlap
  slide to the next free time at or after their old start, in order, so dropping 5–6 on
  4–5 swaps them; one pushed past the plannable window drops to "Doesn't fit today".
  Previews always start from the arrangement before the drag, so dragging back undoes
  pushes. Plan blocks render in a fixed order: moving a view among its siblings
  mid-drag cancels the touch.
- **Today's tasks** have two views (List | Day in the Tasks header; List on each launch).
  **List** is every task in one list: no time, then by time (a time chip; "Missed" once
  its slot is over and it's still open), done ones at the bottom. Holding a row zooms the
  screen into the day's calendar (an overlay drawn from the section, pinned to the
  screen, taking no touches: the finger stays with the row's gesture). The task starts at
  its time, or now for one without, and moves with the finger from there (`anchor` on
  `PlanTimeline`); letting go sets the time and zooms back out, letting go above the
  calendar leaves it as it was. **Day** is the tasks without a time over the calendar
  itself: hold a timed task to move it, or carry a row onto the calendar. Today doesn't
  reflow: a dropped task can overlap and takes a lane. Day view goes back to the current
  hour when the app returns from the background. Edge scrolling uses the visible part of
  the screen (not under the tab bar), the frame callbacks behind it run only during a
  drag, and a cancelled drag doesn't move anything.
- **Calendar** (`lib/services/calendarSync.ts`): iOS Calendar is the record of events;
  Slate keeps no copy. It reads every calendar except its own for Today's timeline and
  writes slots into a "Slate" calendar it creates (on the default calendar's account,
  so iCloud). `syncTask` writes after each store action that can change a slot, title
  or status (done tasks get a ✓). Each open slot's event has an alert at its start, the
  task's reminder; a finished task's alert is removed. expo-calendar replaces an event's
  alerts on every save, so iOS's default alerts never apply and one added by hand in
  Calendar is lost on the next sync. `reconcile` runs on Today's open, a new day and each
  foreground: it pulls moves and deletions made in Calendar into tasks and removes
  events whose task lost its slot. Finished tasks and past days keep their blocks as a
  record. Without calendar access slots still work inside Slate.
- **Calendar modes** (Settings → Schedule, per calendar; `calendar_modes` setting, JSON by
  calendar id, only non-defaults stored): **Busy** (default, also for calendars added
  later) blocks time; **Just to see** shows its events dashed on Today and in "Fit these
  in" but Slate plans over them (e.g. "Erin's Classes", someone else's schedule kept for
  reference); **Hidden** leaves them out. `DayEvent.busy` carries it; only busy events go
  into the free gaps.
- Tests use a fake of `lib/services/calendar.ts` (`tests/mocks/calendar.ts`).

## Notifications

- "Plan your day" and "Night review": `DAILY` triggers with static text.
- Habit reminders: one-shot `DATE` triggers as many days ahead as fit under the cap
  (iOS caps pending notifications at 64), every N hours inside the configured window.
  Days with no habit due get none, and today's are skipped once every habit due today
  is done.
- Rescheduled on launch, foreground, settings changes, and when a habit is
  toggled, created or deleted. Reschedules run one at a time (each cancels and
  re-adds over many awaits, so overlapping runs could leave stale reminders).

## Widget

One WidgetKit widget, "Today", in four sizes: Lock Screen circle (habit ring),
rectangle (counts + one pending habit and one pending task), the inline line above
the clock, and a medium Home Screen widget (ring + up to four rows). Display only.

Quick add: `slate://add` (`app/add.tsx`) lands on Today with the add sheet open. The
medium widget's "+" links to it, and an iOS 18 control ("New Task", for Control
Center, the Lock Screen corners and the Action Button) opens it through
`targets/widget/_shared/NewTaskIntent.swift`, which apple-targets compiles into the
app as well. Custom-scheme `OpenURLIntent` is unreliable on devices, so the intent
opens the app and calls `openURL` itself.

- The widget can't open SQLite or run rollover. The app writes a JSON snapshot to
  the App Group `group.com.lkleinbrodt.slate` (UserDefaults key `widgetSnapshot`)
  and reloads the widget. `lib/services/widget.ts` does this whenever the app
  store's Today data or the day start changes (debounced).
- The snapshot (`lib/logic/widget.ts`, decoded by `targets/widget/Snapshot.swift`;
  keep them in sync) holds `today` and `next`: what Today will be after the next
  rollover (all habits undone; unfinished tasks plus tasks planned for or due by
  the new day). The widget switches to `next` at `rolloverAt` by itself, so it's
  right at 4 AM without the app running.
- When more items are pending than fit, the timeline rotates through them every
  15 minutes (WidgetKit won't go much below ~5 minutes, and the times aren't exact).
  Rotation slots are absolute, so a reload doesn't restart from the top.
- Swift, colors (`expo-target.config.js`, mirrored from `constants/theme.ts`),
  entitlements and the App Group are native: changing them needs a new build.
  Headings use the system serif (New York), not Fraunces; bundling fonts into the
  extension wasn't worth it.
- The app targets iOS 17 (`expo-build-properties` in `app.json`). apple-targets'
  `ExtensionStorage` pod needs iOS 16.4+; below that, autolinking silently skips
  it and every snapshot write becomes a no-op (the widget stays on "Open Slate").
- Previews for every family and state are in `targets/widget/Previews.swift`
  (Xcode canvas, SlateWidget scheme).

## State conventions

- The repo layer is the only place with queries. Store actions write, then
  `refreshData()`, which drops out-of-order results.
- Task and habit toggles are optimistic: update state, persist in the background,
  revert on error.
- In drizzle `update().set()`, `undefined` means "leave unchanged"; pass `null` to
  clear a field.
