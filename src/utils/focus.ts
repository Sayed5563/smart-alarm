import type { FocusActivity, FocusSpan, FocusState, ID } from '@/types';

const MIN = 60000;
const HOUR = 3600000;

/** A free clock asks "still reading?" this often. */
export const CHECK_EVERY_MS = 2 * HOUR;
/** How long after a check-in point the app may stay unopened before the clock stops. */
export const CHECK_GRACE_MS = 15 * MIN;

export function defaultFocusState(now: number): FocusState {
  return {
    activities: [
      {
        id: 'focus-study',
        name: 'Study',
        color: '#e07a36',
        type: 'goal',
        dailyMinutes: 300,
        cycles: { focusMin: 50, breakMin: 10, longBreakMin: 20, longEvery: 4 },
        createdAt: now,
      },
      { id: 'focus-reading', name: 'Reading', color: '#35b96b', type: 'goal', dailyMinutes: 60, cycles: null, createdAt: now },
      { id: 'focus-play', name: 'Play', color: '#6b8bd6', type: 'limit', dailyMinutes: 60, cycles: null, createdAt: now },
    ],
    spans: [],
    run: null,
    days: [],
    blocksDone: {},
    dayStartHour: 4,
    side: 'focus',
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' of the local time `dayStartHour` hours before `ts`. */
export function dayKey(ts: number, dayStartHour: number): string {
  const d = new Date(ts - dayStartHour * HOUR);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Blocks of `activityId` done on `day`. */
export function blocksOn(s: Pick<FocusState, 'blocksDone'>, day: string, activityId: ID): number {
  return s.blocksDone[day]?.[activityId] ?? 0;
}

/** `blocksDone` with one more block of `activityId` on `day`. */
export function addBlock(blocksDone: FocusState['blocksDone'], day: string, activityId: ID): FocusState['blocksDone'] {
  return { ...blocksDone, [day]: { ...blocksDone[day], [activityId]: (blocksDone[day]?.[activityId] ?? 0) + 1 } };
}

/** Splits [start, end] at every day boundary. */
export function closeSpan(activityId: ID, start: number, end: number, dayStartHour: number): FocusSpan[] {
  const out: FocusSpan[] = [];
  let from = start;
  while (from < end) {
    const d = new Date(from - dayStartHour * HOUR);
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() + dayStartHour * HOUR;
    const to = Math.min(end, next);
    out.push({ activityId, start: from, end: to, day: dayKey(from, dayStartHour) });
    from = to;
  }
  return out;
}

function closedMs(s: FocusState, activityId: ID, day: string): number {
  return s.spans.reduce((sum, sp) => (sp.activityId === activityId && sp.day === day ? sum + sp.end - sp.start : sum), 0);
}

/** Closed spans for the day plus the open focus/free phase up to `now`. */
export function countedMs(s: FocusState, activityId: ID, day: string, now: number): number {
  let total = closedMs(s, activityId, day);
  const r = s.run;
  if (r && r.activityId === activityId) {
    if (r.phase === 'focus') {
      const end = Math.min(now, r.phaseEndsAt ?? now);
      if (dayKey(r.phaseStart, s.dayStartHour) === day && end > r.phaseStart) total += end - r.phaseStart;
    } else if (r.phase === 'free') {
      for (const sp of closeSpan(activityId, r.phaseStart, now, s.dayStartHour)) {
        if (sp.day === day) total += sp.end - sp.start;
      }
    }
  }
  return total;
}

/** Negative means over the limit, or extra time past a goal. */
export function remainingMs(activity: FocusActivity, counted: number): number {
  return activity.dailyMinutes * MIN - counted;
}

/** Catch-up after the app was closed: only focus -> break happens on its own. */
export function advance(s: FocusState, now: number): { state: FocusState; stoppedAt?: number } {
  const r = s.run;
  if (!r) return { state: s };

  if (r.phase === 'focus' && r.phaseEndsAt !== null && now >= r.phaseEndsAt) {
    const cycles = s.activities.find((a) => a.id === r.activityId)?.cycles;
    if (!cycles) return { state: s };
    const day = dayKey(r.phaseStart, s.dayStartHour);
    const n = blocksOn(s, day, r.activityId) + 1;
    const brk = n % cycles.longEvery === 0 ? cycles.longBreakMin : cycles.breakMin;
    return {
      state: {
        ...s,
        spans: [...s.spans, { activityId: r.activityId, start: r.phaseStart, end: r.phaseEndsAt, day }],
        blocksDone: addBlock(s.blocksDone, day, r.activityId),
        run: { ...r, phase: 'break', phaseStart: r.phaseEndsAt, phaseEndsAt: r.phaseEndsAt + brk * MIN },
      },
    };
  }

  if (r.phase === 'free' && now >= r.lastCheckIn + CHECK_EVERY_MS + CHECK_GRACE_MS) {
    const stoppedAt = r.lastCheckIn + CHECK_EVERY_MS;
    return {
      state: { ...s, spans: [...s.spans, ...closeSpan(r.activityId, r.phaseStart, stoppedAt, s.dayStartHour)], run: null },
      stoppedAt,
    };
  }

  return { state: s };
}

function prevDay(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  const p = new Date(y, m - 1, d - 1);
  return `${p.getFullYear()}-${pad(p.getMonth() + 1)}-${pad(p.getDate())}`;
}

/** Minutes for `day`: nearest snapshot at or before it, else the current dailyMinutes. */
export function targetFor(s: FocusState, activityId: ID, day: string): number {
  let best: { day: string; min: number } | null = null;
  for (const d of s.days) {
    const min = d.targets[activityId];
    if (d.day <= day && min !== undefined && (!best || d.day > best.day)) best = { day: d.day, min };
  }
  return best ? best.min : (s.activities.find((a) => a.id === activityId)?.dailyMinutes ?? 0);
}

/**
 * Consecutive completed days ending yesterday, plus today when it is already met.
 * Only closed spans are counted. Days before the activity existed are never counted.
 */
export function streak(s: FocusState, activityId: ID, today: string): number {
  const a = s.activities.find((x) => x.id === activityId);
  if (!a) return 0;
  const first = dayKey(a.createdAt, s.dayStartHour);
  const met = (day: string) => {
    const counted = closedMs(s, activityId, day);
    const target = targetFor(s, activityId, day) * MIN;
    return a.type === 'goal' ? counted >= target : counted <= target;
  };
  let n = met(today) ? 1 : 0;
  for (let day = prevDay(today); day >= first && met(day); day = prevDay(day)) n++;
  return n;
}
