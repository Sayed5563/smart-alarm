import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore, mergePersisted } from '@/store/useStore';
import { countedMs, dayKey, defaultFocusState, streak, targetFor, CHECK_EVERY_MS } from '@/utils/focus';
import { formatAlarmTime } from '@/utils/time';
import type { FocusActivity } from '@/types';

const MIN = 60000;
const at = (h: number, m = 0) => new Date(2026, 11, 4, h, m).getTime();
const setNow = (t: number) => vi.setSystemTime(t);
const focus = () => useStore.getState().focus;
const A = () => useStore.getState();
const DAY = 86400000;
const clock = (ts: number) => {
  const d = new Date(ts);
  return formatAlarmTime(d.getHours(), d.getMinutes(), useStore.getState().settings.hour24);
};
const lang: FocusActivity = {
  id: 'lang',
  name: 'Language',
  color: '#6b8bd6',
  type: 'goal',
  dailyMinutes: 60,
  cycles: { focusMin: 25, breakMin: 5, longBreakMin: 15, longEvery: 2 },
  createdAt: 0,
};

beforeEach(() => {
  vi.useFakeTimers();
  setNow(at(9));
  useStore.setState({ focus: defaultFocusState(at(9)), lastToast: null });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('focus store', () => {
  it('start another activity closes the current span and counts the block, no break', () => {
    setNow(at(10));
    A().focusStart('focus-study');
    expect(focus().run).toMatchObject({ activityId: 'focus-study', phase: 'focus', block: 1 });
    setNow(at(10, 20));
    A().focusStart('focus-play');
    expect(focus().spans).toEqual([
      { activityId: 'focus-study', start: at(10), end: at(10, 20), day: '2026-12-04' },
    ]);
    expect(focus().run).toMatchObject({ activityId: 'focus-play', phase: 'free', phaseStart: at(10, 20), phaseEndsAt: null });
    expect(focus().blocksDone).toEqual({ '2026-12-04': { 'focus-study': 1 } });
  });

  it('starting the running activity is a no-op', () => {
    setNow(at(10));
    A().focusStart('focus-play');
    setNow(at(10, 5));
    A().focusStart('focus-play');
    expect(focus().run?.phaseStart).toBe(at(10));
    expect(focus().spans).toHaveLength(0);
  });

  it('pause excludes paused time', () => {
    setNow(at(10));
    A().focusStart('focus-reading');
    setNow(at(10, 10));
    A().focusPause();
    expect(focus().run?.phase).toBe('paused');
    expect(focus().run?.pausedFrom).toBe('free');
    setNow(at(10, 30));
    A().focusResume();
    expect(focus().run).toMatchObject({ phase: 'free', phaseStart: at(10, 30) });
    setNow(at(10, 40));
    expect(countedMs(focus(), 'focus-reading', dayKey(at(10, 40), 4), at(10, 40))).toBe(20 * MIN);
  });

  it('pause and resume a focus block keeps the remaining time', () => {
    setNow(at(10));
    A().focusStart('focus-study');
    setNow(at(10, 20));
    A().focusPause();
    expect(focus().run?.pausedRemainingMs).toBe(30 * MIN);
    setNow(at(11));
    A().focusResume();
    expect(focus().run).toMatchObject({ phase: 'focus', phaseStart: at(11), phaseEndsAt: at(11, 30) });
  });

  it('end block early goes to break and counts the block', () => {
    setNow(at(10));
    A().focusStart('focus-study');
    setNow(at(10, 30));
    A().focusEndBlock();
    expect(focus().blocksDone['2026-12-04']).toEqual({ 'focus-study': 1 });
    expect(focus().spans).toEqual([{ activityId: 'focus-study', start: at(10), end: at(10, 30), day: '2026-12-04' }]);
    expect(focus().run).toMatchObject({ phase: 'break', phaseStart: at(10, 30), phaseEndsAt: at(10, 40), block: 1 });
  });

  it('4th block gets the long break, next block is +1', () => {
    useStore.setState({ focus: { ...defaultFocusState(at(9)), blocksDone: { '2026-12-04': { 'focus-study': 3 } } } });
    setNow(at(10));
    A().focusStart('focus-study');
    expect(focus().run?.block).toBe(4);
    setNow(at(10, 50));
    A().focusEndBlock();
    expect(focus().run?.phaseEndsAt).toBe(at(10, 50) + 20 * MIN);
    setNow(at(11));
    A().focusStartNextBlock();
    expect(focus().run).toMatchObject({ phase: 'focus', block: 5, phaseStart: at(11), phaseEndsAt: at(11, 50) });
  });

  it('extend break adds 5 min to phaseEndsAt, from now if already over', () => {
    setNow(at(10));
    A().focusStart('focus-study');
    setNow(at(10, 50));
    A().focusEndBlock();
    A().focusExtendBreak(5);
    expect(focus().run?.phaseEndsAt).toBe(at(11) + 5 * MIN);
    setNow(at(11, 30));
    A().focusExtendBreak(5);
    expect(focus().run?.phaseEndsAt).toBe(at(11, 35));
  });

  it('done closes the open span and clears the run', () => {
    setNow(at(10));
    A().focusStart('focus-play');
    setNow(at(10, 15));
    A().focusDone();
    expect(focus().run).toBeNull();
    expect(focus().spans).toEqual([{ activityId: 'focus-play', start: at(10), end: at(10, 15), day: '2026-12-04' }]);
  });

  it('wake only moves lastCheckIn for a free clock', () => {
    setNow(at(10));
    A().focusStart('focus-play');
    setNow(at(11));
    A().focusWake();
    expect(focus().run?.lastCheckIn).toBe(at(11));
    A().focusDone();
    A().focusStart('focus-study');
    setNow(at(11, 10));
    A().focusWake();
    expect(focus().run?.lastCheckIn).toBe(at(11));
  });

  it('wake within the grace period checks in, so the minutes after the check-in point count', () => {
    setNow(at(10));
    A().focusStart('focus-reading');
    setNow(at(12, 10)); // "Still reading?" went off at 12:00, opened 10 min later
    expect(A().focusWake()).toBeUndefined();
    expect(focus().run).toMatchObject({ phase: 'free', lastCheckIn: at(12, 10) });
    setNow(at(12, 40));
    A().focusDone();
    expect(countedMs(focus(), 'focus-reading', '2026-12-04', at(12, 40))).toBe(160 * MIN);
    expect(A().lastToast).toBeNull();
  });

  it('wake after the grace period stops the clock at the check-in point and toasts once', () => {
    setNow(at(10));
    A().focusStart('focus-reading');
    setNow(at(12, 20));
    expect(A().focusWake()).toBe(at(12));
    expect(focus().run).toBeNull();
    expect(countedMs(focus(), 'focus-reading', '2026-12-04', at(12, 20))).toBe(120 * MIN);
    expect(A().lastToast?.message).toBe(`Reading stopped at ${clock(at(12))}, no reply`);
    useStore.setState({ lastToast: null });
    expect(A().focusWake()).toBeUndefined();
    expect(A().lastToast).toBeNull();
  });

  it('any action that stops a forgotten clock still says so', () => {
    setNow(at(10));
    A().focusStart('focus-reading');
    setNow(at(12, 30));
    A().focusPause();
    expect(focus().run).toBeNull();
    expect(A().lastToast?.message).toBe(`Reading stopped at ${clock(at(12))}, no reply`);
  });

  it('catch-up stops a forgotten clock and returns stoppedAt', () => {
    setNow(at(10));
    A().focusStart('focus-reading');
    setNow(at(10) + CHECK_EVERY_MS + 20 * MIN);
    const stoppedAt = A().focusCatchUp();
    expect(stoppedAt).toBe(at(10) + CHECK_EVERY_MS);
    expect(focus().run).toBeNull();
    expect(focus().spans).toEqual([
      { activityId: 'focus-reading', start: at(10), end: at(10) + CHECK_EVERY_MS, day: '2026-12-04' },
    ]);
  });

  it('catch-up turns an elapsed block into a break', () => {
    setNow(at(10));
    A().focusStart('focus-study');
    setNow(at(10, 55));
    expect(A().focusCatchUp()).toBeUndefined();
    expect(focus().run?.phase).toBe('break');
    expect(focus().blocksDone['2026-12-04']).toEqual({ 'focus-study': 1 });
  });

  it('catch-up writes today snapshot once and prunes spans, days and blocks older than 90 days', () => {
    setNow(at(10));
    const old = { activityId: 'focus-play', start: at(10) - 100 * 86400000, end: at(10) - 100 * 86400000 + MIN, day: '2026-08-26' };
    const recent = { activityId: 'focus-play', start: at(10) - 86400000, end: at(10) - 86400000 + MIN, day: '2026-12-03' };
    useStore.setState({
      focus: {
        ...defaultFocusState(at(9)),
        spans: [old, recent],
        days: [
          { day: '2026-08-26', targets: { 'focus-play': 30 } },
          { day: '2026-12-03', targets: { 'focus-play': 45 } },
        ],
        blocksDone: { '2026-08-26': { 'focus-study': 2 }, '2026-12-03': { 'focus-study': 1 } },
      },
    });
    A().focusCatchUp();
    A().focusCatchUp();
    expect(focus().days).toEqual([
      { day: '2026-12-03', targets: { 'focus-play': 45 } },
      { day: '2026-12-04', targets: { 'focus-study': 300, 'focus-reading': 60, 'focus-play': 60 } },
    ]);
    expect(focus().spans).toEqual([recent]);
    expect(focus().blocksDone).toEqual({ '2026-12-03': { 'focus-study': 1 } });
  });

  it('each cycles activity has its own block count and long-break timing', () => {
    useStore.setState({
      focus: { ...defaultFocusState(at(9)), activities: [...defaultFocusState(at(9)).activities, lang], blocksDone: { '2026-12-04': { 'focus-study': 3 } } },
    });
    setNow(at(10));
    A().focusStart('lang');
    expect(focus().run?.block).toBe(1);
    setNow(at(10, 25));
    A().focusEndBlock();
    // Language's 1st block: short break, although Study already did 3 today.
    expect(focus().run?.phaseEndsAt).toBe(at(10, 30));
    expect(focus().blocksDone['2026-12-04']).toEqual({ 'focus-study': 3, lang: 1 });
    setNow(at(10, 30));
    A().focusStartNextBlock();
    expect(focus().run?.block).toBe(2);
    setNow(at(10, 56));
    A().focusCatchUp();
    // Language's 2nd block: its long break (every 2).
    expect(focus().run).toMatchObject({ phase: 'break', phaseEndsAt: at(10, 55) + 15 * MIN });
    expect(focus().blocksDone['2026-12-04']).toEqual({ 'focus-study': 3, lang: 2 });
    A().focusStart('focus-study');
    expect(focus().run?.block).toBe(4);
  });

  it("editing a target today updates today's snapshot, so the day is judged by it later", () => {
    setNow(at(10));
    A().focusCatchUp();
    A().focusSaveActivity({ ...focus().activities[1], dailyMinutes: 30 });
    expect(focus().days.find((d) => d.day === '2026-12-04')?.targets['focus-reading']).toBe(30);
    useStore.setState({
      focus: { ...focus(), spans: [{ activityId: 'focus-reading', start: at(10), end: at(10, 40), day: '2026-12-04' }] },
    });
    setNow(at(10) + DAY);
    A().focusCatchUp();
    expect(targetFor(focus(), 'focus-reading', '2026-12-04')).toBe(30);
    expect(streak(focus(), 'focus-reading', '2026-12-05')).toBe(1);
  });

  it("a new activity, or a first edit before any snapshot, writes today's targets", () => {
    setNow(at(10));
    A().focusSaveActivity({ ...lang, cycles: null, dailyMinutes: 10 });
    expect(focus().days).toEqual([
      { day: '2026-12-04', targets: { 'focus-study': 300, 'focus-reading': 60, 'focus-play': 60, lang: 10 } },
    ]);
  });

  it('actions settle a stale run first', () => {
    setNow(at(10));
    A().focusStart('focus-study');
    setNow(at(12));
    A().focusStart('focus-play');
    expect(focus().spans).toEqual([{ activityId: 'focus-study', start: at(10), end: at(10, 50), day: '2026-12-04' }]);
    expect(focus().blocksDone['2026-12-04']).toEqual({ 'focus-study': 1 });
    expect(focus().run).toMatchObject({ activityId: 'focus-play', phase: 'free' });
  });

  it('activity and settings actions', () => {
    const a = { ...focus().activities[2], name: 'Games', dailyMinutes: 45 };
    A().focusSaveActivity(a);
    expect(focus().activities[2].name).toBe('Games');
    const n = { id: 'x', name: 'New', color: '#fff', type: 'goal' as const, dailyMinutes: 10, cycles: null, createdAt: 1 };
    A().focusSaveActivity(n);
    expect(focus().activities).toHaveLength(4);
    A().focusArchiveActivity('x');
    expect(focus().activities[3].archived).toBe(true);
    A().focusSetDayStart(6);
    expect(focus().dayStartHour).toBe(6);
    A().focusSetDayStart(22);
    expect(focus().dayStartHour).toBe(22);
    A().focusSetDayStart(30);
    expect(focus().dayStartHour).toBe(23);
    A().focusSetSide('timer');
    expect(focus().side).toBe('timer');
  });
});

describe('focus merge', () => {
  const merged = (persisted: unknown) => mergePersisted(persisted, useStore.getState());

  it('old storage gets default activities', () => {
    const m = merged({ alarms: [], timerEndsAt: 123 });
    expect(m.focus.activities.map((a) => a.id)).toEqual(['focus-study', 'focus-reading', 'focus-play']);
    expect(m.focus.run).toBeNull();
    expect(m.alarms).toEqual([]);
    expect(m.timerEndsAt).toBe(123);
  });

  it('a persisted focus keeps its activities and side defaults to focus', () => {
    const f = defaultFocusState(1);
    const { side: _side, ...rest } = f;
    const m = merged({ focus: { ...rest, activities: [f.activities[0]], run: null } });
    expect(m.focus.activities).toHaveLength(1);
    expect(m.focus.side).toBe('focus');
  });

  it('a persisted side is kept', () => {
    const m = merged({ focus: { ...defaultFocusState(1), side: 'timer' } });
    expect(m.focus.side).toBe('timer');
  });

  it('dayStartHour is clamped to 0-23, and a bad one is 4', () => {
    expect(merged({ focus: { ...defaultFocusState(1), dayStartHour: 99 } }).focus.dayStartHour).toBe(23);
    expect(merged({ focus: { ...defaultFocusState(1), dayStartHour: -2 } }).focus.dayStartHour).toBe(0);
    expect(merged({ focus: { ...defaultFocusState(1), dayStartHour: 5.6 } }).focus.dayStartHour).toBe(6);
    expect(merged({ focus: { ...defaultFocusState(1), dayStartHour: null } }).focus.dayStartHour).toBe(4);
    expect(merged({ focus: { ...defaultFocusState(1), dayStartHour: Infinity } }).focus.dayStartHour).toBe(4);
  });

  it('blocksDone keeps the per-activity shape and drops the old per-day number', () => {
    const blocksDone = { '2026-12-03': 2, '2026-12-04': { 'focus-study': 1, bad: 'x' } };
    expect(merged({ focus: { ...defaultFocusState(1), blocksDone } }).focus.blocksDone).toEqual({ '2026-12-04': { 'focus-study': 1 } });
  });

  it('a malformed focus falls back to defaults', () => {
    expect(merged({ focus: { activities: 'nope' } }).focus.activities).toHaveLength(3);
  });
});
