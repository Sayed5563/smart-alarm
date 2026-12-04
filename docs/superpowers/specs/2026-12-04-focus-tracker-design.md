# Focus tracker (study cycles + daily goals and limits) — design

Date: 2026-12-04 · App version at start: v1.9.2

## Why

The user wants to study every day in fixed focus/break cycles (e.g. 50 min
study, 10 min break) toward a daily target (e.g. 5 h), and see the time left
go down. They should be able to leave the app and carry on later without
losing anything. Other personal activities get the same tracking: some are
things to do *more* of (Reading, a goal) and some are things to do *less* of
(Play, a limit).

**Success:** opening the app on any day shows how much is left for each
activity, and one tap starts the next study block. Time is never lost when
the app is closed or killed, and is never counted twice.

## Goals

- Activities, each with a name, a colour, a type (**Goal** or **Limit**) and
  a daily amount in minutes.
- **Study** runs in cycles: focus block → break → (waits for tap) → next
  block. Only focus time counts toward the goal.
- Other activities run as a plain clock (start / pause / stop). Cycles can be
  turned on for any activity.
- The daily totals reset at a chosen hour each day.
- Notifications reach the user with the app closed: block over, break over,
  limit reached.
- Progress over time: a streak and the last 7 days.

## Non-goals

- No live ticking notification in the shade (that is approach 3, a possible
  later add-on).
- No different goals per weekday.
- No sync, accounts, or export.
- No app blocking or "lock the phone while studying".

## Anti-goals (a failure even if it works)

- Breaks or a forgotten running clock counting as study time.
- Two activities counting the same minutes.
- A full-screen alarm every 50 minutes. Focus alerts stay soft.
- Any regression in the alarms. The alarm scheduler's notification cleanup
  must not delete Focus notifications, and Focus must not delete alarm ones.

## Approaches considered

1. **Timestamps + scheduled local notifications (chosen).** The store keeps
   when things started. Elapsed time is computed from timestamps, so closing
   or killing the app loses nothing. Alerts are `LocalNotifications` booked
   ahead of time. No new Android code. Trade-off: no live countdown in the
   notification shade.
2. Same as 1, but block end and break end ring through the native
   `AlarmService`. Rejected: a full alarm every 50 min goes against the calm
   intent.
3. A native foreground service with an ongoing ticking notification.
   Rejected for now: new Java code in the area that caused the v1.4.x
   Stop/Snooze bugs. It can be added later on top of 1.

## What the user decided

- Focus lives **inside the Timer tab**. The tab is renamed **Focus** and has a
  segmented **Focus / Timer** switch at the top that remembers the last side
  used. Bottom tabs stay at 3: Alarms · Focus · Settings.
- Activity types: Goal (reach at least X) and Limit (stay under X). Defaults:
  Study = Goal 5 h with cycles, Reading = Goal 1 h, Play = Limit 1 h.
- When a **limit** is reached: a **quiet notification** ("Play: 1h limit
  reached"). The clock keeps running, turns red and shows the overtime
  (`+12:05`).
- When a **break** ends, the next block **waits for a tap**: a soft sound plus
  a notification ("Break over, ready for block 3?"). Until the tap, the break
  shows as running over (`+3:20`, red). That time counts as nothing.
- Screens as in the approved mockups
  (`.superpowers/brainstorm/427-1796393203/content/focus-layout.html`, option B):
  - **Today:** a Study tile with a ring (time left, "2h 10m of 5h · 2 blocks
    done", the streak) and a "Start block 3 · 50 min" button; then one row
    per other activity with a bar, "40m left of 1h goal" / "15m left of 1h
    limit" and a play button; then "+ Add activity".
  - **Running block:** a large ring with the block countdown, "break at
    15:40", today's total with a bar, and Pause / End block.
  - **Break over:** red `+3:20`, "Start block 4 · 50 min", "+5 min break",
    "Done for now".
  - **Limit passed:** a red ring and `+12:05`, Pause / Stop.

## Design

### Data (in `useStore`, persisted, added to `partialize` and `merge`)

```ts
type FocusActivity = {
  id: ID; name: string; color: string;        // one of a small fixed palette
  type: 'goal' | 'limit'; dailyMinutes: number;
  cycles: null | { focusMin: number; breakMin: number; longBreakMin: number; longEvery: number };
  archived?: boolean;                          // deleting keeps its past history
};
type FocusSpan = { activityId: ID; start: number; end: number };  // counted time only
type FocusRun = {                              // the one thing running now, or null
  activityId: ID;
  phase: 'focus' | 'break' | 'free' | 'paused';  // free = plain clock, no cycles
  phaseStart: number;                          // epoch ms
  phaseEndsAt: number | null;                  // block or break end; null for free
  block: number;                               // 1-based block number today
  pausedFrom?: 'focus' | 'free';               // only while paused
  pausedRemainingMs?: number;                  // only while paused mid-block
};
type FocusDay = { day: string; targets: Record<ID, number> };  // snapshot per day
focus: { activities: FocusActivity[]; spans: FocusSpan[]; run: FocusRun | null;
         dayStartHour: number; lastSide: 'focus' | 'timer' }
```

- **Counted time = spans** (closed periods) plus the open period of a running
  `focus` or `free` phase. `break` and `paused` are never counted.
- A focus block's span is closed at `phaseEndsAt`, not at the time the app
  next opens. A block that ended while the app was closed counts exactly its
  length. The app catches up when it next opens: it closes the block and
  moves `run` to `break` with `phaseStart = old phaseEndsAt`. If the break has
  also ended, it shows the "break over" state with the overtime measured from
  the break's end.
- A `free` clock (Reading, Play) has no end. Its span is closed on pause or
  stop.
- **One run at a time.** Starting another activity closes the current span
  first (a block ends early; a free clock stops).
- **Day bucket:** a span belongs to the day of `start` shifted back by
  `dayStartHour` (default **4**). A span that crosses the day boundary is
  split in two at that moment.
- `spans` older than 90 days are dropped on load.

### Forgotten clock (user's decision: ask, then stop)

- A free clock (no cycles) has a check-in point: `checkAt = lastCheckIn +
  2h`, where `lastCheckIn` starts at `phaseStart` (add `lastCheckIn: number`
  to `FocusRun`).
- At `checkAt` a notification asks "Still reading?" (on the `focus` channel).
- Opening the app (or tapping the notification) within 15 min of `checkAt`
  sets `lastCheckIn = now` and the clock carries on. The next check is 2h
  later.
- If the app is not opened by `checkAt + 15 min`, `advance()` stops the run
  and closes its span **at `checkAt`**. The unanswered 15 min and everything
  after don't count. The next time the app opens, a toast says so ("Reading
  stopped at 21:40, no reply").
- Study blocks don't need this because they end by themselves.

### Cycle rules (designer's calls, from the review)

- **End block** closes the span now. The block counts as done and moves to its
  break as normal (a long break if it was the 4th).
- **Done for now** closes any span and sets `run = null`. The block number
  for today is kept, so the next start says "block 4".
- **Block number and the long-break count** = blocks done *today*. Both reset
  at the new-day hour. A block that crosses the boundary counts for the day
  it started.
- **Pause** works on focus blocks and free clocks only, not on breaks. It
  stores `pausedFrom` and, for a block, `pausedRemainingMs`. Resume continues
  the same block. No notification is booked while paused.
- **Past days are fixed.** Each span also stores its `day` key when it is
  written, so changing the new-day hour only affects days from then on. The
  first open of each day stores a `FocusDay` snapshot of every activity's
  target, so editing a goal or a limit doesn't rewrite the past. Days with no
  snapshot (the app was never opened) use the nearest earlier snapshot.
- **Streak:** goal = days in a row with the goal met. Limit = days in a row
  kept under the limit, where a day with no use counts as kept. Both count
  only from the day the activity was created.

### Logic (`src/utils/focus.ts`, pure functions, unit-tested)

- `countedMs(spans, run, activityId, dayKey, now)`
- `remaining(activity, counted)` → positive = left, negative = overtime
  (limit) or done (goal)
- `advance(run, now)` → the run after catching up on any phase ends that
  passed while the app was closed (the source of truth on reopen)
- `streak(activity, spans, today)` → consecutive days with a goal met, or a
  limit kept, ending yesterday or today
- `dayKey(ts, dayStartHour)`

### Notifications (`src/services/focusNotifications.ts`)

- On every change to `focus.run` (and on app start), cancel and rebook only
  Focus notifications. They use a reserved id range, **2_000_000_000 +
  0..99**, which the alarm scheduler never uses.
- **Required change in `nativeAlarmScheduler.reschedule()`**: it currently
  cancels *all* pending local notifications. It must skip ids in the Focus
  range.
- Booked notifications:
  - running focus block → "Break time" at `phaseEndsAt` (soft sound)
  - running break → "Break over, ready for block N?" at `phaseEndsAt` (soft
    sound)
  - running limit activity → "Play: 1h limit reached" at the moment the
    remaining time hits 0, only if it is still in the future (silent)
  - running free clock → "Still reading?" at `checkAt`
- Channel `focus`: importance DEFAULT (3), the system's default notification
  sound, no pop-up banner. Limit notifications use a second channel,
  `focus_quiet`: importance LOW (2), silent. Android can't change a channel's
  importance once it has been created, so these must be right in the first
  release.
- On the web (PWA), there are only in-app state changes and no background
  notifications. This is acceptable.
- Tapping a notification opens the app on the Focus side.

### Screens

- `TimerPage.tsx` gets the Focus / Timer segmented control (existing
  `Segmented` from `components/ui`). The existing timer UI moves unchanged
  under "Timer". The nav label and `timer.title` become "Focus". The route
  stays `timer` (`#/timer`) so old links work.
- New `components/focus/`: `FocusToday`, `FocusRunning`, `ActivityEditor`
  (a `Sheet`: name, colour, Goal/Limit, daily amount, cycles on/off with
  focus/break lengths).
- **Goal reached:** the ring fills, the tile shows "Done for today ✓" and a
  toast. Starting more is still allowed (extra time is shown, e.g. "+40m").
- **This week:** under the activity list, a 7-day row per goal activity (a
  filled dot = met). This is the "track myself" view. Builder's choice on the
  exact form within the app's existing style.
- **Settings:** "New day starts at" (hour) under Settings → Advanced.

### Study defaults (builder may not change without asking)

Focus 50, break 10, long break 20 after every 4 blocks. The +5 min break
button extends the current break's `phaseEndsAt` and rebooks its
notification.

## Left to the builder

- Component split, file names inside `components/focus/`, and i18n keys.
- Exact colours of the activity palette (existing app tokens only).
- The animation of the ring and the goal-reached moment (follow the existing
  timer ring).
- Store migration: bump the persist `version` if needed; old data must load
  with the default activities.

## Testing

- Unit tests for `utils/focus.ts`: day split at `dayStartHour`, `advance`
  across a closed app (block ended, break ended, a forgotten free clock
  stopped at `checkAt`), one run at a time, a goal
  met, limit overtime, the streak.
- A test that `nativeAlarmScheduler` leaves Focus-range notifications alone.
- On device: start a block, kill the app, wait for "Break time", reopen, and
  check the counted time equals exactly the block length.
