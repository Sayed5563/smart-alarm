# Focus Tracker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Focus side to the Timer tab: activities with daily goals or limits, study cycles (50/10) that wait for a tap after each break, and time that survives the app being closed.

**Architecture:** All timing is computed from timestamps kept in the persisted zustand store. Nothing ticks in the background. A pure module (`utils/focus.ts`) does the arithmetic and the catch-up after the app was closed. A small service books Capacitor local notifications in a reserved id range. The UI sits on the existing Timer route behind a segmented switch.

**Tech Stack:** React 18 + TypeScript, zustand (`persist`), Tailwind, Vitest + Testing Library, `@capacitor/local-notifications`.

**Spec:** `docs/superpowers/specs/2026-12-04-focus-tracker-design.md` (read it with this plan; it holds the reasons).

## Global Constraints

- No new dependencies. No new Android/Java code.
- Bottom tabs stay at 3: Alarms · Focus · Settings. The route stays `timer` (`#/timer`).
- Focus notification ids: `2_000_000_000 + 0..99` only. Nothing else may use that range.
- Channels: `focus` (importance 3, default sound) and `focus_quiet` (importance 2, silent).
- Defaults: Study = goal 300 min, cycles `{ focusMin: 50, breakMin: 10, longBreakMin: 20, longEvery: 4 }`; Reading = goal 60 min; Play = limit 60 min; `dayStartHour = 4`.
- Forgotten clock: check every 2 h (`CHECK_EVERY_MS = 7_200_000`), grace 15 min (`CHECK_GRACE_MS = 900_000`).
- Keep `spans` for 90 days.
- Break, paused and break-overtime time is never counted. Only one run at a time.
- Match the existing UI: `components/ui` (`Button`, `Segmented`, `Sheet`), the app tokens (`bg-tile`, `text-muted`, `accent`, `rounded-card`), the timer ring style in `TimerPage.tsx`. Follow the house rules of the `design-taste-frontend` app-screen guidance: no gradients, no emoji, no shadows at rest.
- Version → 1.10.0 in `package.json` and `src/version.ts`.

## Review Focus

1. **A block that ended while the app was killed for hours.** The counted time must equal exactly the block length. The break-over overtime is measured from the break's end. (Task 1 test `advance: block and break both ended while closed`.)
2. **Studying across 4:00 AM.** Time is split at the boundary for free clocks. A block counts for the day it started. Yesterday's dots don't change when the setting changes later. (Task 1 tests `split at day start`, `span keeps its day after dayStartHour changes`.)
3. **The alarm scheduler cancelling Focus notifications, or treating them as alarms firing.** (Task 3 tests.)
4. **Starting Play while Study runs.** The Study span closes at that moment, and no minute is counted twice. (Task 2 test `start another activity closes the current span`.)
5. **Old saved data without a `focus` key** must load with the defaults and must not crash or wipe alarms. (Task 2 test `merge: old storage gets default activities`.)

---

### Task 1: Types and pure focus logic

**Files:**
- Modify: `src/types/index.ts` (append the types)
- Create: `src/utils/focus.ts`
- Test: `src/test/focus.test.ts`

**Interfaces:**
- Produces (types, exported from `@/types`):
  ```ts
  type FocusCycles = { focusMin: number; breakMin: number; longBreakMin: number; longEvery: number };
  type FocusActivity = { id: ID; name: string; color: string; type: 'goal' | 'limit';
    dailyMinutes: number; cycles: FocusCycles | null; createdAt: number; archived?: boolean };
  type FocusSpan = { activityId: ID; start: number; end: number; day: string };
  type FocusRun = { activityId: ID; phase: 'focus' | 'break' | 'free' | 'paused';
    phaseStart: number; phaseEndsAt: number | null; block: number;
    pausedFrom?: 'focus' | 'free'; pausedRemainingMs?: number; lastCheckIn: number };
  type FocusDay = { day: string; targets: Record<ID, number> };
  type FocusState = { activities: FocusActivity[]; spans: FocusSpan[]; run: FocusRun | null;
    days: FocusDay[]; blocksDone: Record<string, number>; // day → blocks done that day
    dayStartHour: number; side: 'focus' | 'timer' };
  ```
- Produces (functions, from `@/utils/focus`):
  - `CHECK_EVERY_MS`, `CHECK_GRACE_MS`, `defaultFocusState(now: number): FocusState`
  - `dayKey(ts: number, dayStartHour: number): string`: `'YYYY-MM-DD'` of `ts - dayStartHour h`, local time
  - `closeSpan(activityId, start, end, dayStartHour): FocusSpan[]`: splits at each day boundary
  - `countedMs(s: FocusState, activityId: ID, day: string, now: number): number`
  - `remainingMs(activity: FocusActivity, counted: number): number`: `dailyMinutes*60000 - counted` (negative = over or extra)
  - `advance(s: FocusState, now: number): { state: FocusState; stoppedAt?: number }`: catch-up
  - `streak(s: FocusState, activityId: ID, today: string): number`
  - `targetFor(s: FocusState, activityId: ID, day: string): number`: minutes, from the nearest `days` snapshot at or before `day`, falling back to the current `dailyMinutes`

- [ ] **Step 1: Write the failing tests** in `src/test/focus.test.ts`. Use local-time `new Date(2026, 11, 4, h, m).getTime()` values. Tests:
  - `dayKey`: 03:59 on Dec 5 with hour 4 → `'2026-12-04'`; 04:00 → `'2026-12-05'`.
  - `split at day start`: `closeSpan('r', Dec4 23:00, Dec5 05:00, 4)` → two spans: 23:00–04:00 day `'2026-12-04'`, 04:00–05:00 day `'2026-12-05'`.
  - `countedMs` counts closed spans plus the open `focus`/`free` phase up to `now`. With `phase: 'break'` or `'paused'`, the open part is 0.
  - `advance: block ended while closed`: run `focus` from 10:00, `phaseEndsAt` 10:50, now 10:55 → a span 10:00–10:50 is added, `blocksDone[day] = 1`, run becomes `break` with `phaseStart` 10:50 and `phaseEndsAt` 11:00.
  - `advance: block and break both ended while closed`: same, now 14:00 → run `break`, `phaseEndsAt` 11:00 (stays; the UI shows overtime `now - phaseEndsAt`). Counted time is exactly 50 min.
  - `advance: the 4th block goes to a long break`: `blocksDone` 3 before → break of 20 min.
  - `advance: forgotten free clock`: `free` from 20:00, `lastCheckIn` 20:00, now 22:20 → a span 20:00–22:00, `run = null`, `stoppedAt` = 22:00. Now 22:10 → unchanged (still in grace).
  - `span keeps its day after dayStartHour changes`: a span stored with `day '2026-12-04'` is counted for that day even if `dayStartHour` changes to 0.
  - `remainingMs`: goal 60 min, counted 20 min → 40 min; limit 60, counted 72 → −12 min.
  - `streak`: goal met on Dec 1–3, not Dec 4 (today, not over) → 3. Limit with no use on Dec 2 → that day counts as kept. Days before `createdAt` are not counted.
  - `targetFor` uses the snapshot, not the edited `dailyMinutes`.

- [ ] **Step 2: Run** `npx vitest run src/test/focus.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement** the types and `src/utils/focus.ts`. `advance` loops, because a closed app may have passed several phase ends, but a break never rolls into the next block. Only `focus → break` happens automatically:
  ```
  if run.phase==='focus' && now>=phaseEndsAt: close span [phaseStart, phaseEndsAt] (day = dayKey(phaseStart));
      blocksDone[day]++ ; n = blocksDone[day]; brk = n % longEvery===0 ? longBreakMin : breakMin
      run = {..., phase:'break', phaseStart: phaseEndsAt, phaseEndsAt: phaseEndsAt + brk min}
  if run.phase==='free' && now >= lastCheckIn + CHECK_EVERY_MS + CHECK_GRACE_MS:
      at = lastCheckIn + CHECK_EVERY_MS; close span(s) [phaseStart, at]; run=null; stoppedAt=at
  ```
  A focus block's span uses `day = dayKey(start)` with no split. Free clocks use `closeSpan` (split). `defaultFocusState` makes the three default activities (colours: `#e07a36` Study, `#35b96b` Reading, `#6b8bd6` Play).

- [ ] **Step 4: Run** `npx vitest run src/test/focus.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(focus): types and pure timing logic`.

### Task 2: Store slice and actions

**Files:**
- Modify: `src/store/useStore.ts` (state, actions, `partialize`, `merge`)
- Test: `src/test/focusStore.test.ts`

**Interfaces:**
- Consumes: everything from Task 1.
- Produces, on `StoreState`:
  - `focus: FocusState`
  - `focusStart(activityId: ID): void`: if another run exists, close its open span at `now` (a block ended early counts as done and is *not* followed by a break, because the user switched away). New run: activity with cycles → `focus` for `focusMin`, `block = (blocksDone[today] ?? 0) + 1`. Otherwise `free`. `lastCheckIn = now`.
  - `focusPause(): void` / `focusResume(): void`: only for `focus`/`free`. Pause closes the open span and stores `pausedFrom` (+ `pausedRemainingMs`). Resume restores the phase with a fresh `phaseStart = now` (and `phaseEndsAt = now + pausedRemainingMs`).
  - `focusEndBlock(): void`: closes the span at now, `blocksDone++`, goes to a break (long on the 4th).
  - `focusStartNextBlock(): void`: from `break` → `focus` for `focusMin`, block +1.
  - `focusExtendBreak(min: number): void`: `phaseEndsAt = max(phaseEndsAt, now) + min`.
  - `focusDone(): void`: closes any open span, `run = null`.
  - `focusCheckIn(): void`: `lastCheckIn = now` (a no-op unless `free`).
  - `focusCatchUp(): number | undefined`: applies `advance`, writes the `FocusDay` snapshot for today if missing, prunes spans older than 90 days, and returns `stoppedAt`.
  - `focusSaveActivity(a: FocusActivity): void`, `focusArchiveActivity(id: ID): void`, `focusSetDayStart(h: number): void`, `focusSetSide(side: 'focus' | 'timer'): void`

- [ ] **Step 1: Write the failing tests** (`useStore.setState` to seed, `vi.setSystemTime` for `now`):
  - `start another activity closes the current span`: Study `focus` from 10:00, start Play at 10:20 → Study span 10:00–10:20, run is Play `free` from 10:20, no break.
  - `pause excludes paused time`: free from 10:00, pause 10:10, resume 10:30, now 10:40 → counted 20 min.
  - `end block early goes to break and counts the block`.
  - `extend break adds 5 min to phaseEndsAt, from now if already over`.
  - `catch-up stops a forgotten clock and returns stoppedAt`.
  - `catch-up writes today's snapshot once`.
  - `merge: old storage gets default activities`: `merge` with a persisted object lacking `focus` → three default activities, `run` null, alarms untouched. A persisted `focus` keeps its activities, and `side` defaults to `'focus'` when missing.
- [ ] **Step 2: Run** `npx vitest run src/test/focusStore.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add `focus` to the initial state (`defaultFocusState(Date.now())`), to `partialize` and to `merge`, with a shape check like the other keys. The persist `version` stays 1 (merge handles it).
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(focus): store slice and actions`.

### Task 3: Focus notifications, and protecting them from the alarm scheduler

**Files:**
- Create: `src/services/focusNotifications.ts`
- Modify: `src/services/nativeAlarmScheduler.ts:242-246` (the cancel in `reschedule`), `src/services/index.ts` (export)
- Modify: `src/App.tsx` (start the service; run `focusCatchUp` on mount and on `App` `resume`; toast when `stoppedAt` is returned)
- Test: `src/test/focusNotifications.test.ts`

**Interfaces:**
- Consumes: `FocusState`, `remainingMs`, `countedMs`, `dayKey`, `CHECK_EVERY_MS` (Task 1); store actions (Task 2).
- Produces:
  - `FOCUS_ID_BASE = 2_000_000_000`, `isFocusNotifId(id: number): boolean`
  - `plannedFocusNotifications(s: FocusState, now: number): LocalNotificationSchema[]`: pure, tested
  - `focusNotifications.start(getState, subscribe): Promise<void>`: native only (`isNativeApp`). Creates the two channels. On every change to `focus.run` or `focus.activities`, cancels pending ids in the range and books `plannedFocusNotifications`.
- Ids and copy (exact):
  - `+0` block end, channel `focus`: title `"Break time"`, body `"Block {n} done. Back at {HH:MM}."`
  - `+1` break end, channel `focus`: `"Break over"`, `"Ready for block {n+1}?"`
  - `+2` limit hit, channel `focus_quiet`: `"{name}: {limit} limit reached"` (limit formatted like `1h` / `45m`)
  - `+3` check-in, channel `focus`: `"Still {name lower-cased}?"`, `"Open the app to keep counting."`
  - `extra: { focus: true }`. **Never** put `alarmId`/`kind` in `extra` (`fromNotif` would treat it as an alarm firing).

- [ ] **Step 1: Write the failing tests:**
  - `plannedFocusNotifications` for a `focus` run → one id `FOCUS_ID_BASE` at `phaseEndsAt`. For a `break` run → `+1`. For a limit activity running `free` with 15 min left → `+2` at now+15 min, plus `+3` at `lastCheckIn + 2h`. For a limit already passed → no `+2`. For paused or null → `[]`.
  - `reschedule leaves focus notifications alone`: mock `@capacitor/local-notifications` with `getPending` returning ids `[5, FOCUS_ID_BASE + 1]` → `cancel` is called with `[{ id: 5 }]` only.
- [ ] **Step 2: Run** `npx vitest run src/test/focusNotifications.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `reschedule`, filter `pending.notifications` with `!isFocusNotifId(n.id)` before cancelling. Tapping a Focus notification opens the app (the default). In App, set `focusSetSide('focus')` and navigate to `#/timer` when the action's `extra.focus` is true.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(focus): booked notifications in a reserved id range`.

### Task 4: Focus / Timer switch, Today and Running screens

**Files:**
- Modify: `src/pages/TimerPage.tsx` (add `Segmented` at the top; the existing body moves unchanged into a `TimerPane` in the same file)
- Modify: `src/i18n/en.ts` (`nav.timer` → `'Focus'`, and new `focus.*` keys)
- Create: `src/components/focus/FocusToday.tsx`, `src/components/focus/FocusRunning.tsx`, `src/components/focus/format.ts` (`fmtLeft(ms): string` → `"2h 50m"`, `"40m"`; `fmtClock(ms): string` → `"32:14"`, `"1:02:05"`; overtime is prefixed `+`)
- Test: `src/test/focusUi.test.tsx`

**Interfaces:**
- Consumes: store `focus` and actions (Task 2), `countedMs`/`remainingMs`/`streak`/`dayKey` (Task 1).
- Produces: `<FocusToday />` and `<FocusRunning />` (no props; read the store).

Screens are as in the spec "Screens" section and the approved mockup (option B):
- **Today:** a Study tile (ring with time left, `"{done} of {goal} · {n} blocks done"`, the streak line `"{n} days in a row"` when ≥ 2, the button `"Start block {n} · {focusMin} min"`, or `"Done for today ✓"` plus extra time when the goal is met). One row per other non-archived activity (colour dot, name, `"{left} left of {total} goal|limit"`, a bar, a play button). Then `"+ Add activity"` (opens the Task 5 editor).
- **Running** (shown instead of Today while `run` is set): a ring and clock. `focus`: countdown, `"break at {HH:MM}"`, Pause, End block. `break`: countdown, then red `+mm:ss` with `"Start block {n+1} · {focusMin} min"`, `"+5 min break"`, `"Done for now"`. `free`: count-up. A limit activity over its limit shows a red ring with `+overtime`, Pause, Stop. `paused`: Resume, Stop. Today's total and a bar are under the ring. Re-render every 250 ms like the timer.
- Opening the screen calls `focusCheckIn()`.
- The moment a goal is first met today (seen on a re-render), show the existing toast `"{name} goal done for today"` once per activity per day.

- [ ] **Step 1: Write the failing tests:** `fmtLeft`/`fmtClock` cases. Rendering `TimerPage` with `side: 'focus'` shows "Start block 1 · 50 min". Clicking it shows "End block". Switching to Timer shows the presets and persists `side: 'timer'`. A break past its end shows `+` and "Start block 2".
- [ ] **Step 2: Run** `npx vitest run src/test/focusUi.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(focus): Focus side of the timer tab`.

### Task 5: Activity editor, week dots, new-day setting, version

**Files:**
- Create: `src/components/focus/ActivityEditor.tsx` (a `Sheet`: name, colour from 6 fixed swatches, Goal/Limit `Segmented`, daily amount in 15-min steps from 15 min to 12 h, a cycles switch with focus/break minutes, Save, and Delete, which archives)
- Create: `src/components/focus/WeekDots.tsx` (the last 7 days per goal activity; a filled dot = target met via `targetFor`. Limit activities: filled = kept)
- Modify: `src/pages/Settings.tsx` (Advanced section: "New day starts at" select, 0–23 → `focusSetDayStart`)
- Modify: `package.json`, `src/version.ts` → `1.10.0`
- Test: `src/test/focusEditor.test.tsx`

**Interfaces:**
- Consumes: `focusSaveActivity`, `focusArchiveActivity`, `focusSetDayStart`, `targetFor` (Tasks 1–2).
- Produces: `<ActivityEditor activity?: FocusActivity open onClose />`, `<WeekDots />` (placed under the list in `FocusToday`).

- [ ] **Step 1: Write the failing tests:** adding "Gym" as a limit of 30 min shows a row "30m left of 30m limit". Editing Study to 4h doesn't change yesterday's dot (seed a snapshot). Archiving removes the row but keeps its spans. An empty name disables Save.
- [ ] **Step 2: Run** `npx vitest run src/test/focusEditor.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npm run typecheck && npm run build`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(focus): activity editor, week dots, new-day hour (v1.10.0)`.

### Task 6: Device check (manual, Android)

- [ ] Build and install (`npx cap sync android`, then the usual Gradle install from `docs/ANDROID.md`).
- [ ] Start a Study block, swipe the app away, and wait for "Break time" (set `focusMin` to 1 in the editor for the test). Reopen: the counted time is exactly 1 min and the break is running.
- [ ] Let the break pass with the app closed: "Break over" arrives with a sound. Reopen: red `+` overtime, and "Start block 2".
- [ ] Set an alarm 2 min out while a block is running. Both fire, and neither cancels the other.
- [ ] Play limit of 15 min (minimum): a silent notification at the limit, and the red overtime in the app.
- [ ] Put the editor values back.
