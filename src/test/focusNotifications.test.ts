import { afterEach, describe, expect, it, vi } from 'vitest';

const ln = vi.hoisted(() => ({
  pending: [] as { id: number }[],
  listeners: new Map<string, (x: unknown) => void>(),
  calls: [] as string[],
}));

vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    requestPermissions: vi.fn(async () => ({ display: 'granted' })),
    createChannel: vi.fn(async () => {}),
    getPending: vi.fn(async () => {
      ln.calls.push('getPending');
      return { notifications: ln.pending };
    }),
    cancel: vi.fn(async () => {
      ln.calls.push('cancel');
    }),
    schedule: vi.fn(async () => {
      ln.calls.push('schedule');
      return { notifications: [] };
    }),
    addListener: vi.fn(async (name: string, cb: (x: unknown) => void) => {
      ln.listeners.set(name, cb);
      return { remove: async () => {} };
    }),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: { addListener: vi.fn(async () => ({ remove: async () => {} })) },
}));

vi.mock('@/services/nativeAlarm', () => ({
  AlarmClock: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    cancelAll: vi.fn(async () => {}),
    schedule: vi.fn(async () => {}),
    consumePendingActions: vi.fn(async () => ({ actions: [] })),
    canScheduleExactAlarms: vi.fn(async () => ({ granted: true })),
    hasSound: vi.fn(async () => ({ exists: true })),
    saveSound: vi.fn(async () => {}),
  },
}));

import { LocalNotifications } from '@capacitor/local-notifications';
import { FOCUS_ID_BASE, isFocusNotifId, plannedFocusNotifications, FocusNotifications } from '@/services/focusNotifications';
import { nativeAlarmScheduler } from '@/services/nativeAlarmScheduler';
import { defaultFocusState } from '@/utils/focus';
import { formatAlarmTime } from '@/utils/time';
import { DEFAULT_SETTINGS } from '@/data/defaults';
import type { FocusRun, FocusState } from '@/types';

const MIN = 60000;
const now = new Date(2026, 11, 4, 10, 0).getTime();

function withRun(run: FocusRun | null, over: Partial<FocusState> = {}): FocusState {
  return { ...defaultFocusState(now - 86400000), run, ...over };
}

afterEach(() => {
  nativeAlarmScheduler.stop();
  nativeAlarmScheduler.onFocusTap(null);
  vi.useRealTimers();
  vi.clearAllMocks();
  ln.pending = [];
  ln.calls = [];
});

describe('focus notification ids', () => {
  it('reserves 2_000_000_000 + 0..99', () => {
    expect(FOCUS_ID_BASE).toBe(2_000_000_000);
    expect(isFocusNotifId(FOCUS_ID_BASE)).toBe(true);
    expect(isFocusNotifId(FOCUS_ID_BASE + 99)).toBe(true);
    expect(isFocusNotifId(FOCUS_ID_BASE + 100)).toBe(false);
    expect(isFocusNotifId(1_999_999_999)).toBe(false);
    expect(isFocusNotifId(5)).toBe(false);
  });
});

describe('plannedFocusNotifications', () => {
  it('a focus block books "Break time" at phaseEndsAt', () => {
    const end = now + 40 * MIN;
    const s = withRun({
      activityId: 'focus-study',
      phase: 'focus',
      phaseStart: now - 10 * MIN,
      phaseEndsAt: end,
      block: 1,
      lastCheckIn: now - 10 * MIN,
    });
    const back = new Date(end + 10 * MIN);
    const out = plannedFocusNotifications(s, now, true);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: FOCUS_ID_BASE,
      title: 'Break time',
      body: `Block 1 done. Back at ${formatAlarmTime(back.getHours(), back.getMinutes(), true)}.`,
      channelId: 'focus',
      extra: { focus: true },
    });
    expect(out[0].schedule?.at?.getTime()).toBe(end);
  });

  it('"Back at" follows the 12h setting and the long break', () => {
    const end = now + 40 * MIN;
    const s = withRun(
      { activityId: 'focus-study', phase: 'focus', phaseStart: now - 10 * MIN, phaseEndsAt: end, block: 4, lastCheckIn: now },
      { blocksDone: { '2026-12-04': { 'focus-study': 3 } } },
    );
    const back = new Date(end + 20 * MIN);
    const [n] = plannedFocusNotifications(s, now, false);
    expect(n.body).toBe(`Block 4 done. Back at ${formatAlarmTime(back.getHours(), back.getMinutes(), false)}.`);
  });

  it('a break books "Break over" at phaseEndsAt', () => {
    const end = now + 5 * MIN;
    const s = withRun(
      { activityId: 'focus-study', phase: 'break', phaseStart: now - 5 * MIN, phaseEndsAt: end, block: 1, lastCheckIn: now },
      { blocksDone: { '2026-12-04': { 'focus-study': 1 } } },
    );
    const out = plannedFocusNotifications(s, now, true);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: FOCUS_ID_BASE + 1, title: 'Break over', body: 'Ready for block 2?', channelId: 'focus', extra: { focus: true } });
    expect(out[0].schedule?.at?.getTime()).toBe(end);
  });

  it('"Break over" names the next block the way the screen does: blocks of this activity today + 1', () => {
    const end = now + 5 * MIN;
    // block 1 was started, then another block was finished early; the screen says "Start block 3".
    const s = withRun(
      { activityId: 'focus-study', phase: 'break', phaseStart: now - 5 * MIN, phaseEndsAt: end, block: 1, lastCheckIn: now },
      { blocksDone: { '2026-12-04': { 'focus-study': 2, other: 5 } } },
    );
    const [n] = plannedFocusNotifications(s, now, true);
    expect(n.body).toBe('Ready for block 3?');
  });

  it('a limit activity on a free clock books the limit and the check-in', () => {
    const s = withRun(
      { activityId: 'focus-play', phase: 'free', phaseStart: now, phaseEndsAt: null, block: 0, lastCheckIn: now },
      { spans: [{ activityId: 'focus-play', start: now - 60 * MIN, end: now - 15 * MIN, day: '2026-12-04' }] },
    );
    const out = plannedFocusNotifications(s, now, true);
    const limit = out.find((n) => n.id === FOCUS_ID_BASE + 2);
    const check = out.find((n) => n.id === FOCUS_ID_BASE + 3);
    expect(out).toHaveLength(2);
    expect(limit).toMatchObject({ title: 'Play: 1h limit reached', channelId: 'focus_quiet', extra: { focus: true } });
    expect(limit?.schedule?.at?.getTime()).toBe(now + 15 * MIN);
    expect(check).toMatchObject({ title: 'Still play?', body: 'Open the app to keep counting.', channelId: 'focus', extra: { focus: true } });
    expect(check?.schedule?.at?.getTime()).toBe(now + 2 * 60 * MIN);
  });

  it('a limit already passed books no limit notification', () => {
    const s = withRun(
      { activityId: 'focus-play', phase: 'free', phaseStart: now, phaseEndsAt: null, block: 0, lastCheckIn: now },
      { spans: [{ activityId: 'focus-play', start: now - 80 * MIN, end: now - 10 * MIN, day: '2026-12-04' }] },
    );
    const out = plannedFocusNotifications(s, now, true);
    expect(out.map((n) => n.id)).toEqual([FOCUS_ID_BASE + 3]);
  });

  it('formats a limit in minutes', () => {
    const s = withRun(
      { activityId: 'focus-play', phase: 'free', phaseStart: now, phaseEndsAt: null, block: 0, lastCheckIn: now },
      { activities: defaultFocusState(now).activities.map((a) => (a.id === 'focus-play' ? { ...a, dailyMinutes: 45 } : a)) },
    );
    expect(plannedFocusNotifications(s, now, true).find((n) => n.id === FOCUS_ID_BASE + 2)?.title).toBe('Play: 45m limit reached');
  });

  it('books nothing in the past', () => {
    const s = withRun({ activityId: 'focus-study', phase: 'focus', phaseStart: now - 60 * MIN, phaseEndsAt: now - MIN, block: 1, lastCheckIn: now });
    expect(plannedFocusNotifications(s, now, true)).toEqual([]);
  });

  it('paused or no run books nothing', () => {
    expect(plannedFocusNotifications(withRun(null), now, true)).toEqual([]);
    const paused = withRun({
      activityId: 'focus-study',
      phase: 'paused',
      pausedFrom: 'focus',
      pausedRemainingMs: 20 * MIN,
      phaseStart: now,
      phaseEndsAt: null,
      block: 1,
      lastCheckIn: now,
    });
    expect(plannedFocusNotifications(paused, now, true)).toEqual([]);
  });
});

describe('alarm scheduler and focus notifications', () => {
  it('reschedule leaves focus notifications alone', async () => {
    ln.pending = [{ id: 5 }, { id: FOCUS_ID_BASE + 1 }];
    nativeAlarmScheduler.configure(
      () => ({ alarms: [], settings: DEFAULT_SETTINGS, activeAlarmIds: null, timerEndsAt: Date.now() + 3600_000 }),
      () => {},
    );
    await (nativeAlarmScheduler as unknown as { reschedule(): Promise<void> }).reschedule();
    expect(LocalNotifications.cancel).toHaveBeenCalledTimes(1);
    expect(LocalNotifications.cancel).toHaveBeenCalledWith({ notifications: [{ id: 5 }] });
  });

  it('a focus notification is never treated as an alarm firing', async () => {
    const onDue = vi.fn();
    nativeAlarmScheduler.configure(
      () => ({ alarms: [], settings: DEFAULT_SETTINGS, activeAlarmIds: null, timerEndsAt: null }),
      onDue,
    );
    await nativeAlarmScheduler.start();
    const n = { id: FOCUS_ID_BASE, title: 'Break time', body: '', extra: { focus: true } };
    ln.listeners.get('localNotificationReceived')?.(n);
    ln.listeners.get('localNotificationActionPerformed')?.({ actionId: 'tap', notification: n });
    expect(onDue).not.toHaveBeenCalled();
    nativeAlarmScheduler.stop();
  });
});

describe('one tap listener for alarms and focus', () => {
  it('routes a focus tap and an alarm tap through the single listener', async () => {
    const onDue = vi.fn();
    const focusTap = vi.fn();
    nativeAlarmScheduler.configure(
      () => ({ alarms: [], settings: DEFAULT_SETTINGS, activeAlarmIds: null, timerEndsAt: null }),
      onDue,
    );
    nativeAlarmScheduler.onFocusTap(focusTap);
    await nativeAlarmScheduler.start();
    const svc = new FocusNotifications();
    await svc.start(() => ({ focus: withRun(null), hour24: true }), () => () => {}, { native: true });

    const registrations = vi
      .mocked(LocalNotifications.addListener)
      .mock.calls.filter(([name]) => name === 'localNotificationActionPerformed');
    expect(registrations).toHaveLength(1);

    const tap = ln.listeners.get('localNotificationActionPerformed')!;
    tap({ actionId: 'tap', notification: { id: FOCUS_ID_BASE, title: '', body: '', extra: { focus: true } } });
    expect(focusTap).toHaveBeenCalledTimes(1);
    expect(onDue).not.toHaveBeenCalled();

    const at = Date.now() + 60_000;
    tap({
      actionId: 'tap',
      notification: { id: 42, title: '', body: '', extra: { alarmId: 'a1', kind: 'pre-alarm', at, firedKey: `a1:pre:${at}` } },
    });
    expect(onDue).toHaveBeenCalledTimes(1);
    expect(onDue).toHaveBeenCalledWith(expect.objectContaining({ alarmId: 'a1', kind: 'pre-alarm' }));
    expect(focusTap).toHaveBeenCalledTimes(1);

    svc.stop();
    nativeAlarmScheduler.stop();
    nativeAlarmScheduler.onFocusTap(null);
  });

  it('keeps a focus tap that arrives before the handler is set', async () => {
    nativeAlarmScheduler.configure(
      () => ({ alarms: [], settings: DEFAULT_SETTINGS, activeAlarmIds: null, timerEndsAt: null }),
      () => {},
    );
    await nativeAlarmScheduler.start();
    ln.listeners.get('localNotificationActionPerformed')!({
      actionId: 'tap',
      notification: { id: FOCUS_ID_BASE + 1, title: '', body: '', extra: { focus: true } },
    });
    const focusTap = vi.fn();
    nativeAlarmScheduler.onFocusTap(focusTap);
    expect(focusTap).toHaveBeenCalledTimes(1);
    nativeAlarmScheduler.stop();
    nativeAlarmScheduler.onFocusTap(null);
  });
});

describe('FocusNotifications rebooking', () => {
  it('cancels only focus ids, then books, never interleaved', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    ln.pending = [{ id: 5 }, { id: FOCUS_ID_BASE }, { id: FOCUS_ID_BASE + 3 }];
    let focus = withRun({ activityId: 'focus-study', phase: 'break', phaseStart: now, phaseEndsAt: now + 10 * MIN, block: 1, lastCheckIn: now });
    let notify = () => {};
    const svc = new FocusNotifications();
    await svc.start(
      () => ({ focus, hour24: true }),
      (cb) => {
        notify = cb;
        return () => {};
      },
      { native: true },
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(LocalNotifications.cancel).toHaveBeenLastCalledWith({ notifications: [{ id: FOCUS_ID_BASE }, { id: FOCUS_ID_BASE + 3 }] });
    expect(LocalNotifications.schedule).toHaveBeenLastCalledWith({
      notifications: [expect.objectContaining({ id: FOCUS_ID_BASE + 1 })],
    });

    ln.calls = [];
    for (let i = 0; i < 5; i++) {
      focus = { ...focus, run: { ...focus.run!, phaseEndsAt: now + (11 + i) * MIN } };
      notify();
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(2000);
    // Debounced into one rebook: getPending, cancel, schedule.
    expect(ln.calls).toEqual(['getPending', 'cancel', 'schedule']);
    expect(LocalNotifications.schedule).toHaveBeenLastCalledWith({
      notifications: [expect.objectContaining({ id: FOCUS_ID_BASE + 1, schedule: expect.objectContaining({ at: new Date(now + 15 * MIN) }) })],
    });
    svc.stop();
  });

  it('does nothing off native', async () => {
    const svc = new FocusNotifications();
    await svc.start(
      () => ({ focus: withRun(null), hour24: true }),
      () => () => {},
      { native: false },
    );
    expect(LocalNotifications.createChannel).not.toHaveBeenCalled();
    expect(LocalNotifications.getPending).not.toHaveBeenCalled();
  });
});
