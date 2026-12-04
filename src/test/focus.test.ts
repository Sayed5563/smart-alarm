import { describe, expect, it } from 'vitest';
import {
  advance,
  closeSpan,
  countedMs,
  dayKey,
  defaultFocusState,
  remainingMs,
  streak,
  targetFor,
} from '@/utils/focus';
import type { FocusActivity, FocusRun, FocusState } from '@/types';

const at = (d: number, h: number, m = 0, mo = 11) => new Date(2026, mo, d, h, m).getTime();
const MIN = 60000;

const study: FocusActivity = {
  id: 'study',
  name: 'Study',
  color: '#e07a36',
  type: 'goal',
  dailyMinutes: 60,
  cycles: { focusMin: 50, breakMin: 10, longBreakMin: 20, longEvery: 4 },
  createdAt: at(1, 9, 0, 10),
};

function state(over: Partial<FocusState> = {}): FocusState {
  return { activities: [study], spans: [], run: null, days: [], blocksDone: {}, dayStartHour: 4, side: 'focus', ...over };
}

function focusRun(over: Partial<FocusRun> = {}): FocusRun {
  return { activityId: 'study', phase: 'focus', phaseStart: at(4, 10), phaseEndsAt: at(4, 10, 50), block: 1, lastCheckIn: at(4, 10), ...over };
}

describe('dayKey', () => {
  it('rolls over at the day start hour', () => {
    expect(dayKey(at(5, 3, 59), 4)).toBe('2026-12-04');
    expect(dayKey(at(5, 4, 0), 4)).toBe('2026-12-05');
  });
});

describe('closeSpan', () => {
  it('splits at the day start', () => {
    expect(closeSpan('r', at(4, 23), at(5, 5), 4)).toEqual([
      { activityId: 'r', start: at(4, 23), end: at(5, 4), day: '2026-12-04' },
      { activityId: 'r', start: at(5, 4), end: at(5, 5), day: '2026-12-05' },
    ]);
  });
});

describe('countedMs', () => {
  const spans = [{ activityId: 'study', start: at(4, 8), end: at(4, 9), day: '2026-12-04' }];
  it('counts closed spans plus the open focus phase', () => {
    const s = state({ spans, run: focusRun() });
    expect(countedMs(s, 'study', '2026-12-04', at(4, 10, 20))).toBe(80 * MIN);
  });
  it('counts the open free phase', () => {
    const s = state({ spans, run: focusRun({ phase: 'free', phaseEndsAt: null }) });
    expect(countedMs(s, 'study', '2026-12-04', at(4, 10, 20))).toBe(80 * MIN);
  });
  it('counts nothing open during break or paused', () => {
    for (const phase of ['break', 'paused'] as const) {
      const s = state({ spans, run: focusRun({ phase }) });
      expect(countedMs(s, 'study', '2026-12-04', at(4, 10, 20))).toBe(60 * MIN);
    }
  });
  it('keeps a span on its stored day after dayStartHour changes', () => {
    const s = state({ spans, dayStartHour: 0 });
    expect(countedMs(s, 'study', '2026-12-04', at(4, 12))).toBe(60 * MIN);
  });
});

describe('advance', () => {
  it('turns an ended block into a break', () => {
    const s = state({ run: focusRun() });
    const { state: n, stoppedAt } = advance(s, at(4, 10, 55));
    expect(stoppedAt).toBeUndefined();
    expect(n.spans).toEqual([{ activityId: 'study', start: at(4, 10), end: at(4, 10, 50), day: '2026-12-04' }]);
    expect(n.blocksDone['2026-12-04']).toEqual({ study: 1 });
    expect(n.run).toMatchObject({ phase: 'break', phaseStart: at(4, 10, 50), phaseEndsAt: at(4, 11) });
    expect(s.spans).toEqual([]);
    expect(s.run?.phase).toBe('focus');
  });
  it('leaves an overdue break as a break', () => {
    const { state: n } = advance(state({ run: focusRun() }), at(4, 14));
    expect(n.run).toMatchObject({ phase: 'break', phaseEndsAt: at(4, 11) });
    expect(countedMs(n, 'study', '2026-12-04', at(4, 14))).toBe(50 * MIN);
  });
  it('sends the 4th block to a long break', () => {
    const s = state({ run: focusRun(), blocksDone: { '2026-12-04': { study: 3 } } });
    const { state: n } = advance(s, at(4, 10, 55));
    expect(n.blocksDone['2026-12-04']).toEqual({ study: 4 });
    expect(n.run?.phaseEndsAt).toBe(at(4, 10, 50) + 20 * MIN);
  });
  it('stops a forgotten free clock at the check-in point', () => {
    const run = focusRun({ phase: 'free', phaseStart: at(4, 20), phaseEndsAt: null, lastCheckIn: at(4, 20) });
    const { state: n, stoppedAt } = advance(state({ run }), at(4, 22, 20));
    expect(n.spans).toEqual([{ activityId: 'study', start: at(4, 20), end: at(4, 22), day: '2026-12-04' }]);
    expect(n.run).toBeNull();
    expect(stoppedAt).toBe(at(4, 22));
  });
  it('leaves a free clock alone during the grace period', () => {
    const run = focusRun({ phase: 'free', phaseStart: at(4, 20), phaseEndsAt: null, lastCheckIn: at(4, 20) });
    const s = state({ run });
    const { state: n, stoppedAt } = advance(s, at(4, 22, 10));
    expect(n).toEqual(s);
    expect(stoppedAt).toBeUndefined();
  });
});

describe('remainingMs', () => {
  it('is the daily amount minus counted time', () => {
    expect(remainingMs(study, 20 * MIN)).toBe(40 * MIN);
    expect(remainingMs({ ...study, type: 'limit' }, 72 * MIN)).toBe(-12 * MIN);
  });
});

describe('streak', () => {
  const day = (d: number) => ({ activityId: 'study', start: at(d, 9), end: at(d, 10), day: `2026-12-0${d}` });
  it('counts consecutive met days up to yesterday', () => {
    const s = state({ spans: [day(1), day(2), day(3)] });
    expect(streak(s, 'study', '2026-12-04')).toBe(3);
  });
  it('adds today when it is already met', () => {
    const s = state({ spans: [day(1), day(2), day(3), day(4)] });
    expect(streak(s, 'study', '2026-12-04')).toBe(4);
  });
  it('counts an unused limit day as kept', () => {
    const limit = { ...study, type: 'limit' as const, createdAt: at(1, 9) };
    const s = state({ activities: [limit], spans: [day(1), day(3)] });
    // Dec 1-3 kept (Dec 2 unused), and today is under the limit so far.
    expect(streak(s, 'study', '2026-12-04')).toBe(4);
  });
  it('ignores days before createdAt', () => {
    const limit = { ...study, type: 'limit' as const, createdAt: at(2, 9) };
    expect(streak(state({ activities: [limit] }), 'study', '2026-12-04')).toBe(3);
  });
  it('stops at the first missed day', () => {
    expect(streak(state({ spans: [day(1), day(3)] }), 'study', '2026-12-04')).toBe(1);
  });
});

describe('targetFor', () => {
  it('uses the snapshot, not the edited dailyMinutes', () => {
    const s = state({ days: [{ day: '2026-12-02', targets: { study: 300 } }] });
    expect(targetFor(s, 'study', '2026-12-03')).toBe(300);
    expect(targetFor(s, 'study', '2026-12-01')).toBe(60);
  });
});

describe('defaultFocusState', () => {
  it('has Study, Reading and Play', () => {
    const d = defaultFocusState(at(4, 9));
    expect(d.activities.map((a) => [a.name, a.type, a.dailyMinutes])).toEqual([
      ['Study', 'goal', 300],
      ['Reading', 'goal', 60],
      ['Play', 'limit', 60],
    ]);
    expect(d.dayStartHour).toBe(4);
  });
});
