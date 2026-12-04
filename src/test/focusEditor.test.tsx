import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useStore } from '@/store/useStore';
import { defaultFocusState } from '@/utils/focus';
import { TimerPage } from '@/pages/TimerPage';
import { Settings } from '@/pages/Settings';
import { APP_VERSION } from '@/version';

const MIN = 60000;
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(4, 10));
  useStore.setState({ focus: defaultFocusState(at(1, 9)), timerEndsAt: null, timerDurationMs: null, lastToast: null });
});
afterEach(() => {
  vi.useRealTimers();
});

const press = (name: string, n = 1) => {
  for (let i = 0; i < n; i++) fireEvent.click(screen.getByRole('button', { name }));
};

describe('activity editor', () => {
  it('adds Gym as a 30 minute limit', () => {
    render(<TimerPage />);
    fireEvent.click(screen.getByText('+ Add activity'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Gym' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Limit' }));
    press('Less time', 2); // 60 -> 30
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Gym' })).toBeInTheDocument();
    expect(screen.getByText('30m left of 30m limit')).toBeInTheDocument();
    const gym = useStore.getState().focus.activities.find((a) => a.name === 'Gym')!;
    expect(gym).toMatchObject({ type: 'limit', dailyMinutes: 30, cycles: null });
  });

  it('keeps Save off until there is a name', () => {
    render(<TimerPage />);
    fireEvent.click(screen.getByText('+ Add activity'));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  ' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Art' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('editing Study to 4h leaves yesterday alone (250 of 300 stays unmet, not met against 240)', () => {
    const f = useStore.getState().focus;
    useStore.setState({
      focus: {
        ...f,
        spans: [{ activityId: 'focus-study', start: at(3, 9), end: at(3, 9) + 250 * MIN, day: '2026-12-03' }],
        days: [{ day: '2026-12-03', targets: { 'focus-study': 300 } }],
      },
    });
    render(<TimerPage />);
    const row = () => screen.getByLabelText(/^Study: met/);
    expect(row()).toHaveAttribute('aria-label', 'Study: met 0 of last 7 days');
    fireEvent.click(screen.getByRole('button', { name: 'Study' }));
    press('Less time', 4); // 5h -> 4h
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useStore.getState().focus.activities[0].dailyMinutes).toBe(240);
    expect(row()).toHaveAttribute('aria-label', 'Study: met 0 of last 7 days');
  });

  it('archiving removes the row but keeps its spans', () => {
    const f = useStore.getState().focus;
    useStore.setState({
      focus: { ...f, spans: [{ activityId: 'focus-reading', start: at(3, 9), end: at(3, 10), day: '2026-12-03' }] },
    });
    render(<TimerPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Reading' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dlg = screen.getByRole('dialog', { name: /Delete/ });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('button', { name: 'Reading' })).toBeNull();
    expect(useStore.getState().focus.activities.find((a) => a.id === 'focus-reading')?.archived).toBe(true);
    expect(useStore.getState().focus.spans).toHaveLength(1);
  });

  it('turning cycles on uses 50/10', () => {
    render(<TimerPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Reading' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Focus blocks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(useStore.getState().focus.activities.find((a) => a.id === 'focus-reading')!.cycles).toEqual({
      focusMin: 50,
      breakMin: 10,
      longBreakMin: 20,
      longEvery: 4,
    });
  });
});

describe('archiving the running activity', () => {
  it('ends its run first and keeps the time', () => {
    useStore.getState().focusStart('focus-reading');
    vi.setSystemTime(at(4, 10, 20));
    useStore.getState().focusArchiveActivity('focus-reading');
    const f = useStore.getState().focus;
    expect(f.run).toBeNull();
    expect(f.spans).toHaveLength(1);
    expect(f.spans[0].end - f.spans[0].start).toBe(20 * MIN);
    expect(f.activities.find((a) => a.id === 'focus-reading')?.archived).toBe(true);
  });
});

describe('week dots', () => {
  it('fills met goal days and kept limit days; skips days before creation', () => {
    const f = useStore.getState().focus;
    useStore.setState({
      focus: {
        ...f,
        activities: f.activities.map((a) => ({ ...a, createdAt: at(2, 9) })),
        spans: [
          { activityId: 'focus-reading', start: at(2, 9), end: at(2, 9) + 60 * MIN, day: '2026-12-02' },
          { activityId: 'focus-play', start: at(3, 9), end: at(3, 9) + 90 * MIN, day: '2026-12-03' },
        ],
      },
    });
    render(<TimerPage />);
    expect(screen.getByLabelText('Reading: met 1 of last 7 days')).toBeInTheDocument();
    // Play: kept on 12-02 and today (0 min), over on 12-03
    expect(screen.getByLabelText('Play: kept 2 of last 7 days')).toBeInTheDocument();
  });
});

describe('new day setting and version', () => {
  it('sets the new-day hour from Advanced settings', () => {
    render(<Settings view="advanced" />);
    fireEvent.change(screen.getByLabelText('New day starts at'), { target: { value: '6' } });
    expect(useStore.getState().focus.dayStartHour).toBe(6);
  });
  it('is 1.10.0', () => {
    expect(APP_VERSION).toBe('1.10.0');
  });
});
