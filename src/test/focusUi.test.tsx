import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useStore } from '@/store/useStore';
import { defaultFocusState } from '@/utils/focus';
import { fmtClock, fmtLeft } from '@/components/focus/format';
import { TimerPage } from '@/pages/TimerPage';

const MIN = 60000;
const at = (h: number, m = 0) => new Date(2026, 11, 4, h, m).getTime();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(10));
  useStore.setState({ focus: defaultFocusState(at(9)), timerEndsAt: null, timerDurationMs: null, lastToast: null });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('focus format', () => {
  it('fmtLeft reads as hours and minutes', () => {
    expect(fmtLeft(170 * MIN)).toBe('2h 50m');
    expect(fmtLeft(40 * MIN)).toBe('40m');
    expect(fmtLeft(300 * MIN)).toBe('5h');
    expect(fmtLeft(0)).toBe('0m');
    expect(fmtLeft(-40 * MIN)).toBe('+40m');
  });
  it('fmtClock reads as a clock', () => {
    expect(fmtClock(32 * MIN + 14000)).toBe('32:14');
    expect(fmtClock(62 * MIN + 5000)).toBe('1:02:05');
    expect(fmtClock(-(3 * MIN + 20000))).toBe('+3:20');
    expect(fmtClock(0)).toBe('0:00');
  });
});

describe('Focus side', () => {
  it('Today offers the first block, and starting it shows the running screen', () => {
    render(<TimerPage />);
    fireEvent.click(screen.getByText('Start block 1 · 50 min'));
    expect(useStore.getState().focus.run).toMatchObject({ activityId: 'focus-study', phase: 'focus' });
    expect(screen.getByText('End block')).toBeInTheDocument();
    expect(screen.getByRole('timer')).toHaveTextContent('50:00');
  });

  it('other activities have a named play button', () => {
    render(<TimerPage />);
    expect(screen.getByText('1h left of 1h goal')).toBeInTheDocument();
    expect(screen.getByText('1h left of 1h limit')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start Reading' }));
    expect(useStore.getState().focus.run).toMatchObject({ activityId: 'focus-reading', phase: 'free' });
    expect(screen.getByText('Stop')).toBeInTheDocument();
  });

  it('switching to Timer shows the presets and remembers the side', () => {
    render(<TimerPage />);
    fireEvent.click(screen.getByRole('radio', { name: 'Timer' }));
    expect(screen.getByText('Custom')).toBeInTheDocument();
    expect(useStore.getState().focus.side).toBe('timer');
  });

  it('a break past its end shows the overtime and the next block', () => {
    useStore.getState().focusStart('focus-study');
    vi.setSystemTime(at(11, 3) + 20000); // block ended 10:50, break ended 11:00
    render(<TimerPage />);
    expect(screen.getByRole('timer')).toHaveTextContent('+3:20');
    expect(screen.getByText('Start block 2 · 50 min')).toBeInTheDocument();
    fireEvent.click(screen.getByText('+5 min break'));
    expect(screen.getByRole('timer')).toHaveTextContent('5:00');
  });

  it('a block auto-ends on screen at its end', () => {
    render(<TimerPage />);
    fireEvent.click(screen.getByText('Start block 1 · 50 min'));
    act(() => {
      vi.setSystemTime(at(10, 50) + 1000);
      vi.advanceTimersByTime(300);
    });
    expect(useStore.getState().focus.run?.phase).toBe('break');
    expect(screen.getByText('Start block 2 · 50 min')).toBeInTheDocument();
  });

  it('meeting a goal on screen shows the toast once', () => {
    const f = useStore.getState().focus;
    useStore.setState({
      focus: { ...f, spans: [{ activityId: 'focus-reading', start: at(5), end: at(5, 59), day: '2026-12-04' }] },
    });
    render(<TimerPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Start Reading' }));
    act(() => {
      vi.setSystemTime(at(10, 1) + 1000);
      vi.advanceTimersByTime(300);
    });
    expect(useStore.getState().lastToast?.message).toBe('Reading goal done for today');
    useStore.setState({ lastToast: null });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(useStore.getState().lastToast).toBeNull();
  });
});
