import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore, mergePersisted } from '@/store/useStore';
import { countedMs, dayKey, defaultFocusState, CHECK_EVERY_MS } from '@/utils/focus';

const MIN = 60000;
const at = (h: number, m = 0) => new Date(2026, 11, 4, h, m).getTime();
const setNow = (t: number) => vi.setSystemTime(t);
const focus = () => useStore.getState().focus;
const A = () => useStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  setNow(at(9));
  useStore.setState({ focus: defaultFocusState(at(9)) });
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
    expect(focus().blocksDone).toEqual({ '2026-12-04': 1 });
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
    expect(focus().blocksDone['2026-12-04']).toBe(1);
    expect(focus().spans).toEqual([{ activityId: 'focus-study', start: at(10), end: at(10, 30), day: '2026-12-04' }]);
    expect(focus().run).toMatchObject({ phase: 'break', phaseStart: at(10, 30), phaseEndsAt: at(10, 40), block: 1 });
  });

  it('4th block gets the long break, next block is +1', () => {
    useStore.setState({ focus: { ...defaultFocusState(at(9)), blocksDone: { '2026-12-04': 3 } } });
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

  it('check-in only moves lastCheckIn for a free clock', () => {
    setNow(at(10));
    A().focusStart('focus-play');
    setNow(at(11));
    A().focusCheckIn();
    expect(focus().run?.lastCheckIn).toBe(at(11));
    A().focusDone();
    A().focusStart('focus-study');
    setNow(at(11, 10));
    A().focusCheckIn();
    expect(focus().run?.lastCheckIn).toBe(at(11));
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
    expect(focus().blocksDone['2026-12-04']).toBe(1);
  });

  it('catch-up writes today snapshot once and prunes old spans', () => {
    setNow(at(10));
    const old = { activityId: 'focus-play', start: at(10) - 100 * 86400000, end: at(10) - 100 * 86400000 + MIN, day: '2026-08-26' };
    const recent = { activityId: 'focus-play', start: at(10) - 86400000, end: at(10) - 86400000 + MIN, day: '2026-12-03' };
    useStore.setState({ focus: { ...defaultFocusState(at(9)), spans: [old, recent] } });
    A().focusCatchUp();
    A().focusCatchUp();
    expect(focus().days).toEqual([
      { day: '2026-12-04', targets: { 'focus-study': 300, 'focus-reading': 60, 'focus-play': 60 } },
    ]);
    expect(focus().spans).toEqual([recent]);
  });

  it('actions settle a stale run first', () => {
    setNow(at(10));
    A().focusStart('focus-study');
    setNow(at(12));
    A().focusStart('focus-play');
    expect(focus().spans).toEqual([{ activityId: 'focus-study', start: at(10), end: at(10, 50), day: '2026-12-04' }]);
    expect(focus().blocksDone['2026-12-04']).toBe(1);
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

  it('a malformed focus falls back to defaults', () => {
    expect(merged({ focus: { activities: 'nope' } }).focus.activities).toHaveLength(3);
  });
});
